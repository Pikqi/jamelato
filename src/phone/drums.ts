// Drum pads logic — no DOM (Pad style, testable from plain node). One
// pointer (finger) = one note id; x carries the drum index normalized as
// drum / (DRUM_COUNT - 1), y is unused (0.5).
//
// The whole looper is LOCAL: the phone reconstructs the shared tempo
// grid from the transport broadcast ({t, step} + bpm) and its Cristian
// clock offset (from its own pings/pongs — the offset callback), and
// then decides everything itself: when the recording starts (next bar
// boundary), which hits land in the loop (quantized to 16ths at the true
// touch time — more accurate than arrival-time quantization on the
// host), the live preview and the playhead. The host only learns the
// RESULT: a drumloop message at every loop wrap while recording, when the
// recording stops, on LOOP/CLEAR, and in the snapshot.
//
// Recording OVERDUBS: a take starts from the existing pattern (snares
// first, kicks on the next pass) and keeps cycling — at every wrap the
// merged pattern goes to the host, which plays it while the player keeps
// recording on top. Only a second REC press stops it.
//
// The phase state machine (advance() is called by the UI timer, ~50 ms):
//   idle → wait (REC: armed, waiting for the bar boundary)
//        → rec (cycling; hits merged into the pattern, sent at each wrap)
//        → loop (REC again: pattern sent, host keeps playing it)
//   loop ↔ hold (LOOP button: stop/start; the pattern stays)
//   hold/idle ← clear (CLEAR: empty pattern + off)
//
// The kit (src/shared/drumkits.ts) is the player's own setting, like the
// pad's tone: a pick goes out as one `kit` param commit (ctrl), the
// snapshot re-declares it on every link-up and the page cache keeps it
// across switches and reloads. The pattern never changes with the kit.

import type { DrumLoopMsg, NoteMsg, ParamMsg } from '../shared/protocol.ts'
import type { HapticsIO } from './haptics.ts'
import { BAR_STEPS, DEFAULT_BPM, STEPS_PER_BEAT } from '../shared/tempo.ts'
import { DRUM_COUNT, DRUM_KITS, KIT_PARAM, kitIndex, nextKit, type DrumKit } from '../shared/drumkits.ts'

export { DRUM_COUNT }

export interface TransportInfo {
  bpm: number
  /** Host wall clock of the grid sample below; 0 before the first
   *  transport message (ready: false). */
  t: number
  /** Fractional grid step at time t. */
  step: number
  /** Host audio output latency (ms) — the display lags the schedule by
   *  it, so the playhead is evaluated at (now − outMs). */
  outMs: number
  ready: boolean
}

export interface DrumsIO extends HapticsIO {
  send: (msg: NoteMsg | DrumLoopMsg | ParamMsg) => void
  /** Local acknowledge — vibration, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
  /** Page-level monotonic seq, shared across instrument switches. */
  nextSeq?: () => number
  /** Latest transport broadcast — live object, read on use. */
  transport?: TransportInfo
  /** Host−phone clock offset in ms (Cristian, from ping/pong) — 0 until
   *  the first pong; without it the local grid is only as good as the
   *  two clocks' agreement. */
  offset?: () => number
}

export type DrumPhase = 'idle' | 'wait' | 'rec' | 'loop' | 'hold'

/** Page-level cache so the pattern survives an instrument switch: the
 *  host keeps playing the loop while the player is on another
 *  instrument, and a fresh DrumPads must not clobber it with an empty
 *  pattern on the first LOOP press. */
export interface DrumCache {
  bars: number
  pattern: [number, number][]
  on: boolean
  /** Phase anchor of the playing loop (grid step of the pattern start). */
  startStep: number
  /** Kit index in DRUM_KITS (absent in a cache from before kits). */
  kit?: number
}

/** First bar-boundary grid step at or after the fractional step g. */
export function nextBarStep(g: number): number {
  return Math.max(0, Math.ceil(g / BAR_STEPS)) * BAR_STEPS
}

function clonePattern(p: Map<number, number[]>): Map<number, number[]> {
  return new Map([...p].map(([step, drums]) => [step, [...drums]]))
}

export class DrumPads {
  /** Length of the NEXT recording, in bars (1 | 2 | 4) — local only. */
  bars = 2
  /** Length of the recorded loop, in bars (fixed at recording start). */
  patternBars = 2
  phase: DrumPhase = 'idle'
  loopOn = false
  /** Index of the player's kit in DRUM_KITS. */
  kit: number

  private readonly io: DrumsIO
  /** pointerId → drum index. */
  private readonly active = new Map<number, number>()
  private seqCounter = 0
  private readonly now: () => number
  /** The committed loop pattern: loop step → drum indices. */
  private pattern = new Map<number, number[]>()
  /** The pattern being recorded: a copy of `pattern` plus the overdubbed
   *  hits, committed at every wrap and when the recording stops. */
  private recPattern: Map<number, number[]> | null = null
  /** Grid step where the recording opens (a bar boundary). */
  private recStartStep = 0
  /** Grid step where the current recording cycle began (congruent with
   *  startStep once the loop plays). */
  private recCycleStart = 0
  /** REC over a held pattern turned the loop on — a cancel while armed
   *  turns it back off. */
  private recStartedLoop = false
  /** Grid step where the pattern's step 0 plays first (phase anchor). */
  private startStep = 0
  /** Loop cycle index already ticked — the haptic fires once per wrap. */
  private lastCycle: number | null = null

  constructor(io: DrumsIO, cache?: DrumCache) {
    this.io = io
    this.now = io.now ?? (() => Date.now())
    this.kit = kitIndex(cache?.kit)
    if (cache && cache.pattern.length > 0) {
      this.patternBars = cache.bars
      for (const [step, drum] of cache.pattern) {
        const bucket = this.pattern.get(step)
        if (bucket) bucket.push(drum)
        else this.pattern.set(step, [drum])
      }
      this.loopOn = cache.on
      this.startStep = cache.startStep
      this.phase = cache.on ? 'loop' : 'hold'
    }
  }

  private nextSeq(): number {
    return this.io.nextSeq?.() ?? ++this.seqCounter
  }

  /** Ids of the currently held notes — the ping heartbeat (held). */
  activeIds(): string[] {
    return [...this.active.keys()].map(String)
  }

  isDown(pointerId: number): boolean {
    return this.active.has(pointerId)
  }

  /** Drum index of a held pointer — for the UI flash cleanup on lift. */
  drumOf(pointerId: number): number | null {
    return this.active.get(pointerId) ?? null
  }

  // --- the shared grid, reconstructed locally ---

  private stepMs(): number {
    return 60000 / ((this.io.transport?.bpm ?? DEFAULT_BPM) * STEPS_PER_BEAT)
  }

  /** Fractional grid step at local now: the transport sample mapped
   *  through the Cristian offset, evaluated at (now − outMs) so the
   *  playhead and the quantization track the host's AUDIBLE output
   *  (what is audible now was scheduled outMs ago), not the raw
   *  schedule. Null before the first broadcast. */
  gridStep(): number | null {
    const tr = this.io.transport
    if (!tr || !tr.ready) return null
    const offset = this.io.offset?.() ?? 0
    return tr.step + (this.now() + offset - tr.t - tr.outMs) / this.stepMs()
  }

  private loopSteps(): number {
    return this.patternBars * BAR_STEPS
  }

  /** 0..1 position of the line in the current window (lead-in sits at 0,
   *  the recording window and the loop cycle sweep), -1 when no line
   *  moves. Fully local — no host round trip. */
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

  /** Seconds until the recording window opens (the armed countdown),
   *  clamped at 0; null outside the wait phase or without a grid. */
  countdownSec(): number | null {
    if (this.phase !== 'wait') return null
    const g = this.gridStep()
    if (g === null) return null
    return Math.max(0, (this.recStartStep - g) * this.stepMs()) / 1000
  }

  /** The pattern for rendering (live: recPattern during recording). */
  patternHits(): [number, number][] {
    const source = this.recPattern ?? this.pattern
    const out: [number, number][] = []
    for (const [step, bucket] of source) {
      for (const drum of bucket) out.push([step, drum])
    }
    return out
  }

  /** Snapshot of the state for the page-level cache (instrument switch). */
  cache(): DrumCache {
    return {
      bars: this.patternBars,
      pattern: this.patternHits(),
      on: this.loopOn,
      startStep: this.startStep,
      kit: this.kit,
    }
  }

  // --- the kit ---

  kitInfo(): DrumKit {
    return DRUM_KITS[this.kit]
  }

  /** Pick a kit: one commit (ctrl) — a lost final choice would leave the
   *  host on the old sound. */
  setKit(kit: number): void {
    const k = kitIndex(kit)
    if (k === this.kit) return
    this.kit = k
    this.io.send(this.kitMsg())
  }

  /** The KIT button: the next kit of the registry, wrapping around. */
  cycleKit(): void {
    this.setKit(nextKit(this.kit))
  }

  private kitMsg(): ParamMsg {
    return { type: 'param', id: KIT_PARAM, values: { kit: this.kit }, t: this.now(), seq: this.nextSeq(), commit: true }
  }

  // --- phase machine (drive from the UI timer) ---

  /** REC: arm at the next bar boundary — instant, local. The take
   *  overdubs the existing pattern at its own length (the bars selector
   *  only sizes a take on an empty pattern); a playing loop keeps playing,
   *  a held one starts at the boundary so the player hears what they
   *  record over. */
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
    this.recPattern = clonePattern(this.pattern)
    this.phase = 'wait'
    this.io.haptic?.('rec')
  }

  /** REC while armed: cancel (nothing was recorded). REC while recording:
   *  stop — the take is committed and sent; a take stopped before its
   *  first wrap starts playing at the end of that cycle. */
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
    if (g !== null) this.syncRec(g)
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

  /** The armed take opens at its bar boundary; a recording cycle that
   *  ran out wraps to the next one — the merged pattern is committed
   *  and sent, the loop plays it from the wrap step on (the same anchor
   *  every wrap, so the host keeps its scheduler cursor). */
  private syncRec(g: number): void {
    if (this.phase === 'wait' && g >= this.recStartStep) this.phase = 'rec'
    if (this.phase !== 'rec') return
    const span = this.loopSteps()
    if (g < this.recCycleStart + span) return
    while (g >= this.recCycleStart + span) this.recCycleStart += span
    this.pattern = clonePattern(this.recPattern ?? new Map())
    this.io.haptic?.('tick')
    if (this.pattern.size === 0) return
    if (!this.loopOn) {
      this.loopOn = true
      this.startStep = this.recCycleStart
    }
    this.sendLoop()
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
   *  no pattern yet (the first tapped note fixes the length), otherwise
   *  the pattern's own length. */
  viewBars(): number {
    return this.pattern.size === 0 && this.recPattern === null ? this.bars : this.patternBars
  }

  /** Tap on the timeline: adds the note at (step, drum), or removes it if
   *  it is there. Edits the committed pattern, so not while a take is
   *  armed or recording. A playing loop keeps its phase (same startStep);
   *  removing the last note is a CLEAR. */
  toggleStep(step: number, drum: number): void {
    if (this.phase === 'wait' || this.phase === 'rec') return
    const s = Math.floor(step)
    const d = Math.floor(drum)
    const bars = this.viewBars()
    if (s < 0 || s >= bars * BAR_STEPS || d < 0 || d >= DRUM_COUNT) return
    this.patternBars = bars
    const bucket = this.pattern.get(s) ?? []
    const next = bucket.includes(d) ? bucket.filter((x) => x !== d) : [...bucket, d]
    if (next.length > 0) this.pattern.set(s, next)
    else this.pattern.delete(s)
    if (this.pattern.size === 0) {
      this.clear()
      return
    }
    if (this.phase === 'idle') this.phase = 'hold'
    this.io.vibrate?.()
    this.sendLoop()
  }

  /** Length of the NEXT recording (1 | 2 | 4 bars) — local only. */
  setBars(bars: number): void {
    if (bars !== 1 && bars !== 2 && bars !== 4) return
    this.bars = bars
  }

  // --- notes & the loop message ---

  hit(pointerId: number, drum: number): void {
    if (this.active.has(pointerId)) return
    const d = Math.min(DRUM_COUNT - 1, Math.max(0, Math.round(drum)))
    this.active.set(pointerId, d)
    this.io.vibrate?.()
    this.io.send({
      type: 'note',
      id: String(pointerId),
      on: true,
      x: d / (DRUM_COUNT - 1),
      y: 0.5,
      t: this.now(),
      seq: this.nextSeq(),
    })
    // quantize at the true touch time, into the recording cycle
    const g = this.gridStep()
    if (g === null) return
    this.syncRec(g)
    if (this.phase !== 'rec' || this.recPattern === null) return
    // a hit in the cycle's last half step rounds onto the next cycle's
    // first step
    const raw = Math.round(g - this.recCycleStart)
    const step = raw === this.loopSteps() ? 0 : raw
    if (step < 0 || step >= this.loopSteps()) return
    const bucket = this.recPattern.get(step)
    if (!bucket) this.recPattern.set(step, [d])
    else if (!bucket.includes(d)) bucket.push(d)
  }

  lift(pointerId: number): void {
    if (!this.active.delete(pointerId)) return
    this.io.send({ type: 'note', id: String(pointerId), on: false, t: this.now(), seq: this.nextSeq() })
  }

  private sendLoop(): void {
    this.io.send({
      type: 'drumloop',
      bars: this.patternBars,
      startStep: this.startStep,
      hits: this.patternHits(),
      on: this.loopOn,
      t: this.now(),
    })
  }

  /** The full state for a link-up — the kit (fresh seq, or newerParam
   *  drops it as a duplicate) and one drumloop message re-declaring
   *  pattern + phase + on/off, so a silent reconnect or a host reload
   *  restores both. The kit goes first: the restored loop's first hits
   *  already play with it. The start step keeps the loop's PHASE: the
   *  first cycle start at or before now that is congruent with the
   *  original one (the host scheduler skips past steps). */
  snapshot(): (ParamMsg | DrumLoopMsg)[] {
    const kit = this.kitMsg()
    if (this.pattern.size === 0) return [kit]
    const g = this.gridStep()
    const span = this.loopSteps()
    const startStep =
      g === null
        ? this.startStep
        : g - ((((g - this.startStep) % span) + span) % span)
    return [
      kit,
      {
        type: 'drumloop',
        bars: this.patternBars,
        startStep,
        hits: this.patternHits(),
        on: this.loopOn,
        t: this.now(),
      },
    ]
  }
}
