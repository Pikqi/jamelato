// Line looper — the drums architecture (src/phone/drums.ts) plus the two
// dimensions a pitched line needs: a ROW (a bass pitch, a piano chord —
// wire form x = row / (rows - 1)) and LENGTH (the lift is quantized to the
// same 16th grid as the touch, so a recorded note is [step, row, lenSteps]).
// The bass and the piano share it; each subclass only names its row count
// and builds its own loop message.
//
// As with the drums, ALL looper timing is LOCAL: the grid comes from the
// transport broadcast + the Cristian offset, the phase machine runs on the
// UI timer and the host only ever learns the pattern (the loop message,
// ctrl) — at every loop wrap while recording and when the recording stops.
// Recording overdubs the existing line and cycles until REC is pressed
// again, exactly like the drums. The line is MONO, so one recorded step
// holds one note: a later touch at the same quantized step wins, and a
// recorded note cuts short the note it lands in and replaces the notes it
// covers. A key still down when the recording OPENS is part of the take
// from that step (hold the first note, press REC).
//
// Phase machine (identical to DrumPads):
//   idle → wait (REC armed at the next bar boundary)
//        → rec (cycling; touches and lifts merged, sent at each wrap)
//        → loop (REC again: line sent, the host keeps playing it)
//   loop ↔ hold (LOOP button), hold/idle ← clear

import type { NoteMsg } from '../shared/protocol.ts'
import { BAR_STEPS, DEFAULT_BPM, STEPS_PER_BEAT } from '../shared/tempo.ts'
import type { HapticsIO } from './haptics.ts'
import { nextBarStep, type TransportInfo } from './drums.ts'

/** `M` = the messages besides notes the instrument sends (its loop
 *  message, plus any param it owns). */
export interface LineIO<M> extends HapticsIO {
  send: (msg: NoteMsg | M) => void
  /** Local acknowledge — vibration, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
  /** Page-level monotonic seq, shared across instrument switches. */
  nextSeq?: () => number
  /** Latest transport broadcast — live object, read on use. */
  transport?: TransportInfo
  /** Host−phone clock offset in ms (Cristian, from ping/pong). */
  offset?: () => number
}

export type LinePhase = 'idle' | 'wait' | 'rec' | 'loop' | 'hold'

/** Page-level cache so the line survives an instrument switch (the host
 * keeps playing the loop meanwhile); pattern entries are the same
 * [step, row, len] triples as the loop message. */
export interface LineCache {
  bars: number
  pattern: [number, number, number][]
  on: boolean
  /** Phase anchor of the playing loop (grid step of the pattern start). */
  startStep: number
}

/** The fields of a loop message (bassloop, chordloop) — the subclass
 *  adds the type. */
export interface LineLoopFields {
  bars: number
  startStep: number
  hits: [number, number, number][]
  on: boolean
  t: number
}

interface HeldKey {
  pitch: number
  /** Loop step of the note this key is recording, null when none. */
  step: number | null
  /** Pressed in the cycle's last half step: its note starts the NEXT
   *  cycle, so the coming wrap must not end it. */
  nextCycle: boolean
}

/** Puts a mono note into a line: it cuts short the note it starts inside
 *  of and replaces every note that starts under it. */
function placeNote(line: Map<number, [number, number]>, step: number, pitch: number, len: number): void {
  for (const [s0, [p0, l0]] of line) {
    if (s0 < step && s0 + l0 > step) line.set(s0, [p0, step - s0])
    else if (s0 > step && s0 < step + len) line.delete(s0)
  }
  line.set(step, [pitch, len])
}

export abstract class LineLooper<M> {
  /** Length of the NEXT recording, in bars (1 | 2 | 4) — local only. */
  bars = 2
  /** Length of the recorded loop, in bars (fixed at recording start). */
  patternBars = 2
  phase: LinePhase = 'idle'
  loopOn = false

  protected readonly io: LineIO<M>
  /** Rows of the line: the pitch strip / chord tile count. */
  private readonly rows: number
  /** pointerId → the held key and its recorded note (step null when it
   *  records nothing). */
  private readonly active = new Map<number, HeldKey>()
  private seqCounter = 0
  protected readonly now: () => number
  /** The committed line: loop step → [pitch, lenSteps]. */
  private pattern = new Map<number, [number, number]>()
  /** The line being recorded: a copy of `pattern` plus the overdubbed
   * notes, committed at every wrap and when the recording stops. */
  private recPattern: Map<number, [number, number]> | null = null
  /** Grid step where the recording opens (a bar boundary). */
  private recStartStep = 0
  /** Grid step where the current recording cycle began (congruent with
   *  startStep once the loop plays). */
  private recCycleStart = 0
  /** REC over a held line turned the loop on — a cancel while armed
   *  turns it back off. */
  private recStartedLoop = false
  /** Grid step where the pattern's step 0 plays first (phase anchor). */
  private startStep = 0
  /** Loop cycle index already ticked — the haptic fires once per wrap. */
  private lastCycle: number | null = null
  /** The timeline gesture in progress: the note being drawn or resized
   *  (its start step), the pressed cell, and whether a release without a
   *  drag removes it. */
  private edit: { anchor: number; downCell: number; remove: boolean } | null = null

  constructor(io: LineIO<M>, rows: number, cache?: LineCache) {
    this.io = io
    this.rows = rows
    this.now = io.now ?? (() => Date.now())
    if (cache && cache.pattern.length > 0) {
      this.patternBars = cache.bars
      for (const [step, pitch, len] of cache.pattern) {
        this.pattern.set(step, [pitch, len])
      }
      this.loopOn = cache.on
      this.startStep = cache.startStep
      this.phase = cache.on ? 'loop' : 'hold'
    }
  }

  /** The instrument's loop message around the shared fields. */
  protected abstract loopMsg(fields: LineLoopFields): M

  protected nextSeq(): number {
    return this.io.nextSeq?.() ?? ++this.seqCounter
  }

  /** Ids of the currently held notes — the ping heartbeat (held). */
  activeIds(): string[] {
    return [...this.active.keys()].map(String)
  }

  isDown(pointerId: number): boolean {
    return this.active.has(pointerId)
  }

  /** Key of a held pointer — for the UI flash cleanup on lift. */
  pitchOf(pointerId: number): number | null {
    return this.active.get(pointerId)?.pitch ?? null
  }

  // --- the shared grid, reconstructed locally (same math as DrumPads) ---

  private stepMs(): number {
    return 60000 / ((this.io.transport?.bpm ?? DEFAULT_BPM) * STEPS_PER_BEAT)
  }

  /** Fractional grid step at local now, evaluated at (now − outMs) so the
   *  playhead tracks the host's AUDIBLE output. Null before the first
   *  transport broadcast. */
  gridStep(): number | null {
    const tr = this.io.transport
    if (!tr || !tr.ready) return null
    const offset = this.io.offset?.() ?? 0
    return tr.step + (this.now() + offset - tr.t - tr.outMs) / this.stepMs()
  }

  private loopSteps(): number {
    return this.patternBars * BAR_STEPS
  }

  /** 0..1 position of the line in the current window, -1 when it does not
   *  move. Fully local — no host round trip. */
  pos(): number {
    const g = this.gridStep()
    if (g === null) return -1
    if (this.phase === 'wait' && !this.loopOn) return 0
    if (this.phase === 'rec') {
      return Math.min(1, Math.max(0, (g - this.recCycleStart) / this.loopSteps()))
    }
    if (this.loopOn) {
      const span = this.loopSteps()
      return (((g - this.startStep) % span) + span) % span / span
    }
    return -1
  }

  /** Seconds until the recording window opens, clamped at 0; null outside
   *  the wait phase or without a grid. */
  countdownSec(): number | null {
    if (this.phase !== 'wait') return null
    const g = this.gridStep()
    if (g === null) return null
    return Math.max(0, (this.recStartStep - g) * this.stepMs()) / 1000
  }

  /** The line for rendering (live: recPattern during recording). */
  patternNotes(): [number, number, number][] {
    const source = this.recPattern ?? this.pattern
    const out: [number, number, number][] = []
    for (const [step, [pitch, len]] of source) out.push([step, pitch, len])
    return out
  }

  /** Snapshot of the state for the page-level cache (instrument switch). */
  cache(): LineCache {
    return { bars: this.patternBars, pattern: this.patternNotes(), on: this.loopOn, startStep: this.startStep }
  }

  // --- phase machine (drive from the UI timer) ---

  /** REC: arm at the next bar boundary — instant, local. The take
   *  overdubs the existing line at its own length (the bars selector only
   *  sizes a take on an empty line); a playing loop keeps playing, a held
   *  one starts at the boundary so the player hears what they record
   *  over. */
  startRec(): void {
    const g = this.gridStep()
    if (g === null || this.phase === 'wait' || this.phase === 'rec') return
    if (this.pattern.size === 0) this.patternBars = this.bars
    const span = this.loopSteps()
    this.recStartStep = nextBarStep(g)
    this.recStartedLoop = false
    if (this.loopOn) {
      this.recCycleStart = this.startStep + Math.floor((this.recStartStep - this.startStep) / span) * span
    } else {
      this.recCycleStart = this.recStartStep
      if (this.pattern.size > 0) {
        this.startStep = this.recStartStep
        this.loopOn = true
        this.recStartedLoop = true
        this.sendLoop()
      }
    }
    this.recPattern = new Map(this.pattern)
    this.phase = 'wait'
    this.io.haptic?.('rec')
  }

  /** REC while armed: cancel (nothing was recorded). REC while recording:
   *  stop — keys still down end here, the take is committed and sent; a
   *  take stopped before its first wrap starts playing at the end of that
   *  cycle. */
  stopRec(): void {
    if (this.phase === 'wait') {
      this.recPattern = null
      if (this.recStartedLoop) {
        this.loopOn = false
        this.sendLoop()
      }
      this.phase = this.pattern.size > 0 ? (this.loopOn ? 'loop' : 'hold') : 'idle'
      return
    }
    if (this.phase !== 'rec') return
    const g = this.gridStep()
    if (g !== null) {
      this.syncRec(g)
      for (const entry of this.active.values()) this.endHeld(entry, Math.round(g - this.recCycleStart))
    }
    this.pattern = this.recPattern ?? new Map()
    this.recPattern = null
    if (this.pattern.size === 0) {
      this.phase = 'idle'
      return
    }
    if (!this.loopOn) {
      this.loopOn = true
      this.startStep = this.recCycleStart + this.loopSteps()
    }
    this.phase = 'loop'
    this.sendLoop()
  }

  /** The armed take opens at its bar boundary (keys already down join it
   *  there); a recording cycle that ran out wraps to the next one — notes
   *  still held run to the end of the loop, the merged line is committed
   *  and sent, the loop plays it from the wrap step on (the same anchor
   *  every wrap, so the host keeps its scheduler cursor). */
  private syncRec(g: number): void {
    if (this.phase === 'wait' && g >= this.recStartStep) {
      // this also re-pins any stale step a still-held pointer carries
      // from an earlier take
      const step = this.recStartStep - this.recCycleStart
      for (const entry of this.active.values()) {
        if (this.recPattern) placeNote(this.recPattern, step, entry.pitch, 1)
        entry.step = step
        entry.nextCycle = false
      }
      this.phase = 'rec'
    }
    if (this.phase !== 'rec') return
    const span = this.loopSteps()
    if (g < this.recCycleStart + span) return
    for (const entry of this.active.values()) {
      if (entry.nextCycle) entry.nextCycle = false
      else this.endHeld(entry, span)
    }
    while (g >= this.recCycleStart + span) this.recCycleStart += span
    this.pattern = new Map(this.recPattern ?? [])
    this.io.haptic?.('tick')
    if (this.pattern.size === 0) return
    if (!this.loopOn) {
      this.loopOn = true
      this.startStep = this.recCycleStart
    }
    this.sendLoop()
  }

  /** Finalizes a held key's recorded note at loop position `end` (a lift,
   *  the wrap or the stop); the key records nothing more after it. */
  private endHeld(entry: HeldKey, end: number): void {
    if (entry.step === null || this.recPattern === null) return
    const span = this.loopSteps()
    const stop = entry.nextCycle ? end - span : end
    placeNote(this.recPattern, entry.step, entry.pitch, Math.min(span - entry.step, Math.max(1, stop - entry.step)))
    entry.step = null
    entry.nextCycle = false
  }

  /** Phase transitions on the local clock; called by the UI timer. */
  advance(): void {
    const g = this.gridStep()
    if (g === null) return
    this.syncRec(g)
    if (this.phase === 'loop') {
      const cycle = Math.floor((g - this.startStep) / this.loopSteps())
      if (this.lastCycle !== null && cycle > this.lastCycle) this.io.haptic?.('tick')
      this.lastCycle = cycle
    } else {
      this.lastCycle = null
    }
  }

  /** LOOP button: stop (pattern kept, `hold`) / start (at the next bar
   *  boundary). No pattern — nothing to send. */
  setLoop(on: boolean): void {
    if (this.pattern.size === 0 || this.phase === 'wait' || this.phase === 'rec') return
    const g = this.gridStep()
    if (g === null) return
    this.loopOn = on
    this.phase = on ? 'loop' : 'hold'
    if (on) this.startStep = nextBarStep(g)
    this.sendLoop()
  }

  /** CLEAR: cancel any recording, drop the pattern and tell the host. */
  clear(): void {
    this.recPattern = null
    this.pattern = new Map()
    this.loopOn = false
    this.phase = 'idle'
    this.sendLoop()
  }

  /** Bars the timeline shows and a tap edits: the selector while there is
   *  no line yet (the first tapped note fixes the length), otherwise the
   *  line's own length. */
  viewBars(): number {
    return this.pattern.size === 0 && this.recPattern === null ? this.bars : this.patternBars
  }

  /** Timeline gesture, press: on a note of this pitch it arms a removal
   *  (a plain tap) that a drag turns into a resize; anywhere else it adds
   *  a one-step note. The line is mono, so a new note replaces one
   *  starting on the same step and cuts short one still sounding. Not
   *  while a take is armed or recording. Local until editUp. */
  editDown(step: number, pitch: number): void {
    this.edit = null
    if (this.phase === 'wait' || this.phase === 'rec') return
    const s = Math.floor(step)
    const p = Math.floor(pitch)
    const bars = this.viewBars()
    if (s < 0 || s >= bars * BAR_STEPS || p < 0 || p >= this.rows) return
    this.patternBars = bars
    let covering: number | null = null
    for (const [s0, [, len]] of this.pattern) {
      if (s0 <= s && s < s0 + len) covering = s0
    }
    const hit = covering === null ? undefined : this.pattern.get(covering)
    if (covering !== null && hit !== undefined && hit[0] === p) {
      this.edit = { anchor: covering, downCell: s, remove: true }
      return
    }
    if (covering !== null && hit !== undefined && covering < s) this.pattern.set(covering, [hit[0], s - covering])
    this.pattern.set(s, [p, 1])
    this.edit = { anchor: s, downCell: s, remove: false }
    this.io.vibrate?.()
  }

  /** Timeline gesture, drag: the note's end follows the pointer's 16th
   *  column (at least one step, at most up to the next note or the loop
   *  end). Moving off the pressed cell turns a pending removal into a
   *  resize. */
  editDrag(step: number): void {
    const e = this.edit
    if (e === null) return
    const cell = Math.floor(step)
    if (cell === e.downCell && e.remove) return
    const note = this.pattern.get(e.anchor)
    if (note === undefined) return
    e.remove = false
    let limit = this.loopSteps()
    for (const s0 of this.pattern.keys()) {
      if (s0 > e.anchor && s0 < limit) limit = s0
    }
    const len = Math.min(limit - e.anchor, Math.max(1, cell - e.anchor + 1))
    this.pattern.set(e.anchor, [note[0], len])
  }

  /** Timeline gesture, release: a pending removal is applied, then the
   *  edited line goes to the host in one message. A playing loop keeps
   *  its phase (same startStep); removing the last note is a CLEAR. */
  editUp(): void {
    const e = this.edit
    this.edit = null
    if (e === null) return
    if (e.remove) this.pattern.delete(e.anchor)
    if (this.pattern.size === 0) {
      this.clear()
      return
    }
    if (this.phase === 'idle') this.phase = 'hold'
    this.sendLoop()
  }

  /** A tap without a drag: toggles the note at (step, pitch). */
  toggleStep(step: number, pitch: number): void {
    this.editDown(step, pitch)
    this.editUp()
  }

  /** Length of the NEXT recording (1 | 2 | 4 bars) — local only. */
  setBars(bars: number): void {
    if (bars !== 1 && bars !== 2 && bars !== 4) return
    this.bars = bars
  }

  // --- notes & the loop message ---

  /** Key down: free-play note on + (during the window) the note's step
   *  recorded at the true touch time. The length is provisional (1 step)
   *  until the lift quantizes the gate. */
  hit(pointerId: number, pitch: number): void {
    if (this.active.has(pointerId)) return
    const p = Math.min(this.rows - 1, Math.max(0, Math.round(pitch)))
    this.active.set(pointerId, { pitch: p, step: null, nextCycle: false })
    this.io.vibrate?.()
    this.io.send({
      type: 'note',
      id: String(pointerId),
      on: true,
      x: p / (this.rows - 1),
      y: 0.5,
      t: this.now(),
      seq: this.nextSeq(),
    })
    const g = this.gridStep()
    if (g === null) return
    this.syncRec(g)
    if (this.phase !== 'rec' || this.recPattern === null) return
    const entry = this.active.get(pointerId)!
    if (entry.step !== null) return // joined the take at its opening
    const raw = Math.round(g - this.recCycleStart)
    const step = raw === this.loopSteps() ? 0 : raw
    if (step < 0 || step >= this.loopSteps()) return
    placeNote(this.recPattern, step, p, 1)
    entry.step = step
    entry.nextCycle = raw === this.loopSteps()
  }

  /** Key up: note off (ctrl — the invariant) + the gate length finalized
   *  from the quantized lift. After a wrap or the stop (which already
   *  ended a still-held note) only the off is sent. */
  lift(pointerId: number): void {
    const entry = this.active.get(pointerId)
    if (entry === undefined) return
    this.io.send({ type: 'note', id: String(pointerId), on: false, t: this.now(), seq: this.nextSeq() })
    const g = this.gridStep()
    if (g !== null) {
      this.syncRec(g)
      if (this.phase === 'rec') this.endHeld(entry, Math.round(g - this.recCycleStart))
    }
    this.active.delete(pointerId)
  }

  private sendLoop(): void {
    this.io.send(
      this.loopMsg({
        bars: this.patternBars,
        startStep: this.startStep,
        hits: this.patternNotes(),
        on: this.loopOn,
        t: this.now(),
      }),
    )
  }

  /** The full looper state for a link-up — one loop message
   *  re-declares pattern + phase + on/off, so a silent reconnect or a
   *  host reload restores the line, phase included (same anchor math as
   *  the drums snapshot). */
  snapshot(): M[] {
    if (this.pattern.size === 0) return []
    const g = this.gridStep()
    const span = this.loopSteps()
    const startStep =
      g === null
        ? this.startStep
        : g - ((((g - this.startStep) % span) + span) % span)
    return [
      this.loopMsg({
        bars: this.patternBars,
        startStep,
        hits: this.patternNotes(),
        on: this.loopOn,
        t: this.now(),
      }),
    ]
  }
}
