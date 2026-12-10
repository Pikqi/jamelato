// Line looper — the drums architecture (src/phone/drums.ts) plus the two
// dimensions a pitched line needs: a ROW (a bass pitch, a piano chord —
// wire form x = row / (rows - 1)) and LENGTH (the lift is quantized to the
// same 16th grid as the touch, so a recorded note is [step, row, lenSteps]).
// The bass and the piano share it; each subclass only names its row count
// and builds its own loop message.
//
// As with the drums, ALL looper timing is LOCAL: the grid comes from the
// transport broadcast + the Cristian offset, the phase machine runs on the
// UI timer and the host only ever learns the finished pattern (the loop
// message, ctrl). One recorded step holds one note; a later touch at the
// same quantized step wins. A key still down when the recording window
// OPENS is part of the take from step 0 (hold the first note, press REC).
//
// Phase machine (identical to DrumPads):
//   idle → wait (REC armed at the next bar boundary)
//        → rec (window open, touches and lifts recorded)
//        → loop (window closed, pattern sent; the host takes over
//                seamlessly from the grid step the window ended on)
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
  /** pointerId → { pitch, recorded loop step (null outside the window) }. */
  private readonly active = new Map<number, { pitch: number; step: number | null }>()
  private seqCounter = 0
  protected readonly now: () => number
  /** The committed line: loop step → [pitch, lenSteps]. */
  private pattern = new Map<number, [number, number]>()
  /** The line being recorded (committed to `pattern` when the window
   * closes; a cancel throws it away and keeps the old line). */
  private recPattern: Map<number, [number, number]> | null = null
  private recStartStep = 0
  private recEndStep = 0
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
    if (this.phase === 'wait') return 0
    if (this.phase === 'rec') {
      const span = this.recEndStep - this.recStartStep
      return Math.min(1, Math.max(0, (g - this.recStartStep) / span))
    }
    if (this.phase === 'loop') {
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

  /** REC: arm at the next bar boundary — instant, local. A playing loop
   *  from THIS phone is stopped on the host right away (the new take
   *  replaces it; cancel afterwards leaves it in hold). */
  startRec(): void {
    const g = this.gridStep()
    if (g === null || this.phase === 'wait' || this.phase === 'rec') return
    if (this.loopOn) {
      this.loopOn = false
      this.sendLoop()
    }
    this.patternBars = this.bars
    this.recStartStep = nextBarStep(g)
    this.recEndStep = this.recStartStep + this.bars * BAR_STEPS
    this.recPattern = new Map()
    this.phase = 'wait'
    this.io.haptic?.('rec')
  }

  /** REC while recording: cancel — the old line is untouched. */
  cancelRec(): void {
    if (this.phase !== 'wait' && this.phase !== 'rec') return
    this.recPattern = null
    this.phase = this.pattern.size > 0 ? (this.loopOn ? 'loop' : 'hold') : 'idle'
  }

  /** Phase transitions on the local clock; called by the UI timer. */
  advance(): void {
    const g = this.gridStep()
    if (g === null) return
    if (this.phase === 'wait' && g >= this.recStartStep) {
      // keys already down when the window opens are part of the take from
      // step 0 (hold the first note, press REC, the pattern starts right
      // on the bar) — this also re-pins any stale step a still-held
      // pointer carries from a cancelled take
      for (const entry of this.active.values()) {
        this.recPattern?.set(0, [entry.pitch, 1])
        entry.step = 0
      }
      this.phase = 'rec'
    }
    if (this.phase === 'rec' && g >= this.recEndStep) this.finishRec()
    if (this.phase === 'loop') {
      const cycle = Math.floor((g - this.startStep) / this.loopSteps())
      if (this.lastCycle !== null && cycle > this.lastCycle) this.io.haptic?.('tick')
      this.lastCycle = cycle
    } else {
      this.lastCycle = null
    }
  }

  /** Window closed: notes still held run to the end of the loop, the
   *  pattern is committed and the host is told to start it at the exact
   *  grid step the window ended on — seamless takeover. */
  private finishRec(): void {
    const rec = this.recPattern
    if (rec) {
      for (const entry of this.active.values()) {
        if (entry.step !== null) rec.set(entry.step, [entry.pitch, this.loopSteps() - entry.step])
      }
    }
    this.pattern = rec ?? new Map()
    this.recPattern = null
    this.loopOn = true
    this.phase = 'loop'
    this.startStep = this.recEndStep
    this.sendLoop()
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
    this.active.set(pointerId, { pitch: p, step: null })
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
    if (this.phase !== 'rec') return
    const g = this.gridStep()
    if (g === null) return
    const step = Math.round(g - this.recStartStep)
    if (step < 0 || step >= this.loopSteps()) return
    this.recPattern?.set(step, [p, 1])
    this.active.get(pointerId)!.step = step
  }

  /** Key up: note off (ctrl — the invariant) + the gate length finalized
   *  from the quantized lift. After the window closed (finishRec already
   *  clamped a still-held note) only the off is sent. */
  lift(pointerId: number): void {
    const entry = this.active.get(pointerId)
    if (entry === undefined) return
    this.active.delete(pointerId)
    this.io.send({ type: 'note', id: String(pointerId), on: false, t: this.now(), seq: this.nextSeq() })
    if (entry.step === null || this.phase !== 'rec') return
    const g = this.gridStep()
    if (g === null) return
    const len = Math.round(g - this.recStartStep) - entry.step
    const maxLen = this.loopSteps() - entry.step
    this.recPattern?.set(entry.step, [entry.pitch, Math.min(maxLen, Math.max(1, len))])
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
