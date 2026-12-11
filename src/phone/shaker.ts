// Shaker logic — no DOM (Pad/DrumPads style, testable from plain node). The
// accelerometer is the interface: the phone computes a smoothed motion-energy
// scalar from `devicemotion` samples and streams it to the host at ~30 Hz
// as a `NoteMsg` (id 'shake', x = energy 0–1) — ANALOG, not hit-based: a
// gentle wiggle is a quiet dark hiss, a hard shake a loud bright rattle.
// A tap injects a synthetic acceleration spike into the same pipeline
// (first-class input: works before the motion permission is granted, on
// devices without sensors, and is what e2e drives — headless chromium has
// no devicemotion).
//
// The looper is LOCAL, identical contract to the drums
// (src/phone/drums.ts): the grid comes from the transport broadcast + the
// Cristian offset, REC opens at the next bar boundary, each 16th step
// keeps the PEAK of its recorded and its live energy (an overdub only
// adds), the take cycles until REC is pressed again, and the host only
// learns the envelope (shakeloop, ctrl) at every wrap and on the stop.
// Quantization applies to the recording only — live shakes sound
// immediately, unquantized.
//
// Phase machine (identical to DrumPads):
//   idle → wait (REC armed at the next bar boundary)
//        → rec (cycling; envelope sampled, sent at each wrap)
//        → loop (REC again: envelope sent, the host keeps playing it)
//   loop ↔ hold (LOOP button), hold/idle ← clear

import type { NoteMsg, ShakeLoopMsg } from '../shared/protocol.ts'
import type { HapticsIO } from './haptics.ts'
import { BAR_STEPS, DEFAULT_BPM, STEPS_PER_BEAT } from '../shared/tempo.ts'
import { nextBarStep, type TransportInfo } from './drums.ts'

export interface ShakerIO extends HapticsIO {
  send: (msg: NoteMsg | ShakeLoopMsg) => void
  /** Local acknowledge — vibration on a tap, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
  /** Page-level monotonic seq, shared across instrument switches. */
  nextSeq?: () => number
  /** Latest transport broadcast — live object, read on use. */
  transport?: TransportInfo
  /** Host−phone clock offset in ms (Cristian, from ping/pong). */
  offset?: () => number
}

export type ShakerPhase = 'idle' | 'wait' | 'rec' | 'loop' | 'hold'

/** Page-level cache so the envelope survives an instrument switch (the
 *  host keeps playing the loop meanwhile); a fresh instance must not
 *  clobber a playing loop on its first action. */
export interface ShakerCache {
  bars: number
  env: number[]
  on: boolean
  /** Phase anchor of the playing loop (grid step of the pattern start). */
  startStep: number
}

// --- envelope constants (tunable) ---

/** Noise gate (in g): deviations below it are hand tremor / handling, not
 *  a shake — subtracted before scaling, so a held phone stays silent. */
const NOISE_G = 0.1
/** Acceleration deviation above the gate (in g) that maps to energy 0.5. */
const SENS_G = 0.5
/** Baseline (gravity) tracking window in ms — slower than any shake. */
const BASELINE_MS = 500
/** Envelope attack / release time constants in ms — attack must be faster
 *  than release so a shake cuts through faster than it dies away, and the
 *  release short enough that every stroke reversal articulates its own
 *  "chk" instead of smearing into one wash. */
const ATTACK_MS = 30
const RELEASE_MS = 70
/** Live voice on/off floor and the material-delta filter for moves. */
const FLOOR = 0.04
const DELTA = 0.03
/** While the live voice is on, re-send the current energy at least this
 *  often even without a material change — the host's silence decay ramps
 *  a voice to zero after ~300 ms without an update, and a steady shake
 *  (constant energy, no delta) must keep it alive. */
const KEEPALIVE_MS = 250
/** A held sample older than this is stale: sensors that stop reporting
 *  must not pin the envelope at their last value forever (a stuck hiss
 *  the held heartbeat cannot catch — the phone keeps confirming 'shake');
 *  between stale samples the phone counts as still (gravity). */
const STALE_MS = 250
/** Synthetic tap spike magnitude (g) — one sample through the same
 *  high-pass/rectify/envelope pipeline as sensor data. */
const TAP_G = 2.5

/** Soft saturation: maps a non-negative input to 0..1, asymptote 1. */
function saturate(v: number): number {
  return v / (1 + v)
}

export class Shaker {
  /** Length of the NEXT recording, in bars (1 | 2 | 4) — local only. */
  bars = 2
  /** Length of the recorded loop, in bars (fixed at recording start). */
  patternBars = 2
  phase: ShakerPhase = 'idle'
  loopOn = false

  private readonly io: ShakerIO
  private seqCounter = 0
  private readonly now: () => number
  /** Smoothed motion energy, 0..1 — the live envelope value. */
  private env = 0
  /** Slow moving average of the acceleration magnitude — gravity. */
  private baseline = 1
  /** Last acceleration magnitude seen (held constant between samples so
   *  the envelope releases even when motion events stop arriving). */
  private lastMag = 1
  private lastSampleT = 0
  /** Time of the last REAL sensor/tap sample — a held magnitude older
   *  than STALE_MS no longer speaks for the phone. */
  private lastPushT = 0
  /** The live NoteMsg voice is on (between the floor-crossing on and its
   *  off) — NOT tied to pointer state: the phone is "held" whenever the
   *  live voice is on, which is what the ping heartbeat reports. */
  private liveOn = false
  private lastSentE = 0
  private lastSendT = 0
  /** The committed loop envelope (bars*16 values); null = no pattern. */
  private pattern: number[] | null = null
  /** The envelope being recorded: a copy of `pattern` with the live peaks
   *  merged in, committed at every wrap and when the recording stops. */
  private recEnv: number[] | null = null
  /** Grid step where the recording opens (a bar boundary). */
  private recStartStep = 0
  /** Grid step where the current recording cycle began (congruent with
   *  startStep once the loop plays). */
  private recCycleStart = 0
  /** REC over a held envelope turned the loop on — a cancel while armed
   *  turns it back off. */
  private recStartedLoop = false
  /** Grid step where the pattern's step 0 plays first (phase anchor). */
  private startStep = 0
  /** Loop cycle index already ticked — the haptic fires once per wrap. */
  private lastCycle: number | null = null

  constructor(io: ShakerIO, cache?: ShakerCache) {
    this.io = io
    this.now = io.now ?? (() => Date.now())
    if (cache && cache.env.length > 0) {
      this.patternBars = cache.bars
      this.pattern = [...cache.env]
      this.loopOn = cache.on
      this.startStep = cache.startStep
      this.phase = cache.on ? 'loop' : 'hold'
    }
  }

  /** The live energy 0..1 — the trace on the phone surface. */
  get energy(): number {
    return this.env
  }

  private nextSeq(): number {
    return this.io.nextSeq?.() ?? ++this.seqCounter
  }

  /** Ids of the currently held notes — the ping heartbeat (held). While
   *  the live voice is on the phone is shaking, so 'shake' is held. */
  activeIds(): string[] {
    return this.liveOn ? ['shake'] : []
  }

  // --- the energy envelope ---

  /** One smoothing step of the envelope against the acceleration
   *  magnitude `mag` at time t: high-pass (subtract the gravity baseline,
   *  rectify), soft-saturate, then attack/release smoothing. Returns
   *  false when t is not after the last step (nothing happened). */
  private stepEnvelope(mag: number, t: number): boolean {
    const dt = Math.max(0, t - this.lastSampleT)
    if (t <= this.lastSampleT) return false
    this.lastSampleT = t
    const dev = Math.max(0, mag - this.baseline - NOISE_G)
    const target = saturate(dev / SENS_G)
    const tau = target > this.env ? ATTACK_MS : RELEASE_MS
    this.env += (target - this.env) * Math.min(1, dt / tau)
    if (this.env < 0.0005 && target === 0) this.env = 0
    this.baseline += (mag - this.baseline) * Math.min(1, dt / BASELINE_MS)
    return true
  }

  /** A `devicemotion` sample (acceleration INCLUDING gravity — the
   *  high-pass drops gravity on its own). */
  pushSample(accelX: number, accelY: number, accelZ: number, t: number): void {
    const mag = Math.sqrt(accelX * accelX + accelY * accelY + accelZ * accelZ)
    if (!Number.isFinite(mag)) return
    this.lastMag = mag
    if (this.stepEnvelope(mag, t)) this.lastPushT = t
  }

  /** Tap fallback: a synthetic acceleration spike through the SAME
   *  pipeline as sensor data. The envelope releases on the next ticks,
   *  so the phone (and the host) see a short burst, not a drone. */
  tap(t: number): void {
    this.io.vibrate?.()
    this.pushSample(TAP_G, 0, 0, t)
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

  /** 0..1 position of the playhead (lead-in at 0, the recording window
   *  and the loop cycle sweep), -1 when no line moves. */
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

  /** The envelope for rendering (live: recEnv during recording). */
  patternEnv(): number[] {
    const source = this.recEnv ?? this.pattern
    return source ? [...source] : []
  }

  /** Snapshot of the state for the page-level cache (instrument switch). */
  cache(): ShakerCache | null {
    if (!this.pattern) return null
    return { bars: this.patternBars, env: [...this.pattern], on: this.loopOn, startStep: this.startStep }
  }

  // --- phase machine + live stream (drive from the UI timer, ~30 Hz) ---

  /** REC: arm at the next bar boundary — instant, local. The take
   *  overdubs the existing envelope at its own length (the bars selector
   *  only sizes a take on an empty envelope); a playing loop keeps
   *  playing, a held one starts at the boundary so the player hears what
   *  they record over. */
  startRec(): void {
    const g = this.gridStep()
    if (g === null || this.phase === 'wait' || this.phase === 'rec') return
    if (!this.pattern) this.patternBars = this.bars
    const span = this.loopSteps()
    this.recStartStep = nextBarStep(g)
    this.recStartedLoop = false
    if (this.loopOn) {
      this.recCycleStart = this.startStep + Math.floor((this.recStartStep - this.startStep) / span) * span
    } else {
      this.recCycleStart = this.recStartStep
      if (this.pattern) {
        this.startStep = this.recStartStep
        this.loopOn = true
        this.recStartedLoop = true
        this.sendLoop()
      }
    }
    this.recEnv = this.pattern ? [...this.pattern] : new Array(span).fill(0)
    this.phase = 'wait'
    this.io.haptic?.('rec')
  }

  /** REC while armed: cancel (nothing was recorded). REC while recording:
   *  stop — the take is committed and sent; a take stopped before its
   *  first wrap starts playing at the end of that cycle. */
  stopRec(): void {
    if (this.phase === 'wait') {
      this.recEnv = null
      if (this.recStartedLoop) {
        this.loopOn = false
        this.sendLoop()
      }
      this.phase = this.pattern ? (this.loopOn ? 'loop' : 'hold') : 'idle'
      return
    }
    if (this.phase !== 'rec') return
    const g = this.gridStep()
    if (g !== null) this.syncRec(g)
    this.pattern = this.recEnv
    this.recEnv = null
    if (!this.pattern) {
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
   *  ran out wraps to the next one — the envelope is committed and sent,
   *  the loop plays it from the wrap step on (the same anchor every wrap,
   *  so the host keeps its scheduler cursor). */
  private syncRec(g: number): void {
    if (this.phase === 'wait' && g >= this.recStartStep) this.phase = 'rec'
    if (this.phase !== 'rec') return
    const span = this.loopSteps()
    if (g < this.recCycleStart + span) return
    while (g >= this.recCycleStart + span) this.recCycleStart += span
    this.pattern = this.recEnv ? [...this.recEnv] : null
    if (!this.loopOn) {
      this.loopOn = true
      this.startStep = this.recCycleStart
    }
    this.io.haptic?.('tick')
    this.sendLoop()
  }

  /** Phase transitions, per-step peak sampling and the live note stream —
   *  all on the local clock; called by the UI timer (~30 Hz). */
  advance(): void {
    // the envelope releases even without fresh samples (motion stopped):
    // step it against the last seen magnitude — or gravity, once that
    // sample is stale (dead sensors must not pin a hiss forever)
    const now = this.now()
    if (this.lastSampleT > 0 && now > this.lastSampleT) {
      this.stepEnvelope(now - this.lastPushT > STALE_MS ? 1 : this.lastMag, now)
    }
    // live stream: on at the floor-cross, moves on material delta (plus a
    //  keepalive while on — the host ramps a silent voice to zero), one
    //  off on settle
    const e = this.env
    if (e >= FLOOR) {
      if (!this.liveOn) {
        this.liveOn = true
        this.lastSentE = e
        this.lastSendT = now
        this.sendLive(e)
      } else if (Math.abs(e - this.lastSentE) > DELTA || now - this.lastSendT >= KEEPALIVE_MS) {
        this.lastSentE = e
        this.lastSendT = now
        this.sendLive(e)
      }
    } else if (this.liveOn) {
      this.liveOn = false
      this.io.send({ type: 'note', id: 'shake', on: false, t: now, seq: this.nextSeq() })
    }
    // the recording window on the shared grid
    const g = this.gridStep()
    if (g === null) return
    this.syncRec(g)
    if (this.phase === 'rec' && this.recEnv) {
      // peak energy of the current 16th step
      const step = Math.floor(g - this.recCycleStart)
      if (step >= 0 && step < this.recEnv.length && e > this.recEnv[step]) this.recEnv[step] = e
    }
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
    if (!this.pattern || this.phase === 'wait' || this.phase === 'rec') return
    const g = this.gridStep()
    if (g === null) return
    this.loopOn = on
    this.phase = on ? 'loop' : 'hold'
    if (on) this.startStep = nextBarStep(g)
    this.sendLoop()
  }

  /** CLEAR: cancel any recording, drop the pattern and tell the host. */
  clear(): void {
    this.recEnv = null
    this.pattern = null
    this.loopOn = false
    this.phase = 'idle'
    this.sendLoop()
  }

  /** Length of the NEXT recording (1 | 2 | 4 bars) — local only. */
  setBars(bars: number): void {
    if (bars !== 1 && bars !== 2 && bars !== 4) return
    this.bars = bars
  }

  // --- messages ---

  private sendLive(e: number): void {
    this.io.send({ type: 'note', id: 'shake', on: true, x: e, y: 0.5, t: this.now(), seq: this.nextSeq() })
  }

  private sendLoop(): void {
    const env = this.pattern ? [...this.pattern] : []
    this.io.send({
      type: 'shakeloop',
      bars: env.length > 0 ? this.patternBars : this.bars,
      startStep: this.startStep,
      env,
      on: this.loopOn,
      t: this.now(),
    })
  }

  /** The full looper state for a link-up — one shakeloop message
   *  re-declares envelope + phase + on/off, so a silent reconnect or a
   *  host reload restores the loop. The start step keeps the loop's
   *  PHASE: the first cycle start at or before now that is congruent
   *  with the original one (the host scheduler skips past steps). */
  snapshot(): ShakeLoopMsg[] {
    if (!this.pattern) return []
    const g = this.gridStep()
    const span = this.loopSteps()
    const startStep =
      g === null
        ? this.startStep
        : g - ((((g - this.startStep) % span) + span) % span)
    return [
      {
        type: 'shakeloop',
        bars: this.patternBars,
        startStep,
        env: [...this.pattern],
        on: this.loopOn,
        t: this.now(),
      },
    ]
  }
}
