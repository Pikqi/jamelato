// Drum machine engine: 8 synthesized one-shot drums (no sample files)
// and a per-player loop on the shared tempo grid
// (src/host/transport.ts).
//
// All looper TIMING lives on the phone (src/phone/drums.ts): it
// reconstructs the grid locally (transport broadcast + its Cristian
// offset from ping/pong), records hits against it, quantizes to 16ths
// and drives its own UI — the host gets no recording feedback and sends
// none. The host only receives the finished pattern (DrumLoopMsg,
// ctrl):
//   - free play: note messages fire one-shots on arrival (events channel)
//   - drumloop: store the pattern per player; `on` starts playback from
//     `startStep` (a bar boundary on the shared grid — every player's
//     loop stays aligned), `on: false` keeps the pattern silent, empty
//     hits drop it
// The scheduler maps grid steps onto the AudioContext clock per tick —
// the only sample-accurate clock in the system. Loop playback survives
// a phone reconnect (the pattern is host-side); a bye drops the player's
// loop. The loop keeps playing while the player is on another
// instrument — the phone caches its pattern across switches, so
// switching back does not clobber the playing loop.

import type { DrumLoopMsg } from '../shared/protocol.ts'
import type { InstrumentEngine } from './instruments.ts'
import type { AudioHost } from './audio.ts'
import { BAR_STEPS } from '../shared/tempo.ts'
import { Transport } from './transport.ts'

export const DRUM_COUNT = 8

/** Phone sends x = drum / (DRUM_COUNT - 1) → drum index. */
export function xToDrum(x: number): number {
  const i = Math.round(x * (DRUM_COUNT - 1))
  return Math.min(DRUM_COUNT - 1, Math.max(0, i))
}

const TICK_MS = 60
const LOOKAHEAD_SEC = 0.15
/** Steps this recently past still fire — covers the transport delay
 *  between the phone finishing the recording and the drumloop arriving. */
const LATE_GRACE_SEC = 0.05
/** Sanity cap for a pattern — a buggy phone must not wedge the host. */
const MAX_HITS = 4096

/** A player's loop as the dashboard renders it (Drums.loopView). */
export interface LoopView {
  bars: number
  /** Grid step (bar boundary) the pattern's step 0 plays first. */
  startStep: number
  /** Loop step → drum lanes hit there. */
  hits: ReadonlyMap<number, readonly number[]>
  on: boolean
  /** Loop-relative step audible right now — null when nothing sounds
   *  (loop off, or the start step is still in the future). */
  currentStep: number | null
}

interface Loop {
  /** Loop length in grid steps (bars × 16). */
  loopSteps: number
  /** Loop step → drum indices at that step. */
  hits: Map<number, number[]>
  on: boolean
  /** Grid step where playback started — the loop's phase anchor. */
  startStep: number
  /** Next grid step to schedule (catches up without replaying the past). */
  nextStep: number
  /** One-shots played (debug/e2e: proves the scheduler actually fires). */
  played: number
}

export class Drums implements InstrumentEngine {
  private readonly audio: AudioHost
  private readonly transport: Transport
  private readonly loops = new Map<string, Loop>()
  /** Pointers down: `${playerId}:${noteId}` — the held heartbeat releases
   *  these; the drum sound itself is a one-shot that ends on its own. */
  private readonly held = new Set<string>()
  private noise: AudioBuffer | null = null
  private readonly ticker: ReturnType<typeof setInterval>

  constructor(audio: AudioHost, transport: Transport) {
    this.audio = audio
    this.transport = transport
    this.ticker = setInterval(() => this.tick(), TICK_MS)
  }

  activeVoiceCount(): number {
    return this.held.size
  }

  hasVoice(playerId: string, id: string): boolean {
    return this.held.has(`${playerId}:${id}`)
  }

  activeIds(playerId: string): string[] {
    const prefix = `${playerId}:`
    const out: string[] = []
    for (const key of this.held) {
      if (key.startsWith(prefix)) out.push(key.slice(prefix.length))
    }
    return out
  }

  /** One-shot voices end by themselves — off/bye only forgets the pointer. */
  noteOff(playerId: string, id: string): void {
    this.held.delete(`${playerId}:${id}`)
  }

  noteOn(playerId: string, id: string, x: number, y: number): void {
    void y
    const key = `${playerId}:${id}`
    this.held.add(key)
    const ctx = this.audio.ensure()
    const out = this.audio.channel(playerId)
    if (!ctx || !out) return
    this.playAt(playerId, ctx.currentTime, xToDrum(x))
    this.loopOf(playerId).played++
  }

  /** The phone UI sends no moves, but a move means a re-trigger here —
   *  every on-shaped message is a hit, never a glide. */
  noteMove(playerId: string, id: string, x: number, y: number): void {
    this.noteOn(playerId, id, x, y)
  }

  /** All of a player's state (held + loop) or everything. */
  releaseAll(playerId?: string): void {
    if (playerId === undefined) {
      this.held.clear()
      this.loops.clear()
      return
    }
    const prefix = `${playerId}:`
    for (const key of [...this.held]) {
      if (key.startsWith(prefix)) this.held.delete(key)
    }
    this.loops.delete(playerId)
  }

  /** The phone-recorded pattern: validate, store, (re)start playback.
   *  Rides the ordered ctrl channel, so the last message wins by
   *  arrival. */
  setLoop(playerId: string, msg: DrumLoopMsg): void {
    // parse everything first: a malformed message is dropped whole and
    // never leaves the stored loop half-updated
    if (!Array.isArray(msg.hits) || !Number.isFinite(msg.startStep)) return
    const bars = msg.bars === 1 || msg.bars === 2 || msg.bars === 4 ? msg.bars : 2
    const loopSteps = bars * BAR_STEPS
    const hits = new Map<number, number[]>()
    for (const pair of msg.hits.slice(0, MAX_HITS)) {
      if (!Array.isArray(pair)) continue
      const step = Math.min(loopSteps - 1, Math.max(0, Math.round(Number(pair[0]))))
      const drum = Math.min(DRUM_COUNT - 1, Math.max(0, Math.round(Number(pair[1]))))
      if (!Number.isFinite(step) || !Number.isFinite(drum)) continue
      const bucket = hits.get(step)
      if (bucket) bucket.push(drum)
      else hits.set(step, [drum])
    }
    const lp = this.loopOf(playerId)
    const wasOn = lp.on
    const prevSteps = lp.loopSteps
    lp.loopSteps = loopSteps
    lp.hits = hits
    lp.on = msg.on === true && hits.size > 0
    if (lp.on) {
      const start = Math.max(0, Math.round(msg.startStep))
      // an edit of the playing loop keeps the scheduler cursor — rewinding
      // it would replay the hits already scheduled inside the late-grace
      // window; a snapshot's start differs from the stored one by whole
      // cycles and is the same run
      const sameRun = wasOn && loopSteps === prevSteps && start <= lp.nextStep && (start - lp.startStep) % loopSteps === 0
      lp.startStep = start
      if (!sameRun) lp.nextStep = start
    }
  }

  /** The player's loop for the dashboard card, or null without a pattern
   *  (the card degrades to plain stats). currentStep uses the scheduler's
   *  own mapping inverted — the tick re-pins ctx.currentTime to
   *  transport.now() every 60 ms, so the step audible now is the grid at
   *  (now − output latency): no second clock or timer behind it. */
  loopView(playerId: string): LoopView | null {
    const lp = this.loops.get(playerId)
    if (!lp || lp.hits.size === 0) return null
    const out = this.audio.outputLatencyMs
    const step = Math.floor(this.transport.stepAt(this.transport.now() - (Number.isFinite(out) ? out : 0)))
    return {
      bars: lp.loopSteps / BAR_STEPS,
      startStep: lp.startStep,
      hits: lp.hits,
      on: lp.on,
      currentStep:
        lp.on && step >= lp.startStep
          ? ((step - lp.startStep) % lp.loopSteps + lp.loopSteps) % lp.loopSteps
          : null,
    }
  }

  /** E2E/debug probe: the player's loop state. */
  debugState(playerId: string): {
    bars: number
    loopOn: boolean
    recorded: number
    played: number
  } {
    const lp = this.loopOf(playerId)
    let recorded = 0
    for (const bucket of lp.hits.values()) recorded += bucket.length
    return {
      bars: lp.loopSteps / BAR_STEPS,
      loopOn: lp.on,
      recorded,
      played: lp.played,
    }
  }

  private loopOf(playerId: string): Loop {
    let lp = this.loops.get(playerId)
    if (!lp) {
      lp = { loopSteps: 2 * BAR_STEPS, hits: new Map(), on: false, startStep: 0, nextStep: 0, played: 0 }
      this.loops.set(playerId, lp)
    }
    return lp
  }

  /** Grid step → ctx time, computed fresh every tick so the wall clock
   *  and the audio clock never drift apart. */
  private ctxTimeOf(step: number, ctx: AudioContext, wall: number): number {
    return ctx.currentTime + (this.transport.timeOfStep(step) - wall) / 1000
  }

  /** Schedule loop hits a lookahead ahead on the AudioContext clock;
   *  steps already in the past (late loop start after transport delay)
   *  are skipped unless within LATE_GRACE_SEC. */
  private tick(): void {
    if (this.loops.size === 0) return
    const ctx = this.audio.ensure()
    if (!ctx) return
    const now = ctx.currentTime
    const horizon = now + LOOKAHEAD_SEC
    const late = now - LATE_GRACE_SEC
    const wall = this.transport.now()
    // a suspended context has a frozen clock: the cursors still follow the
    // grid, but nothing is scheduled (it would all fire at once on resume)
    const running = ctx.state === 'running'
    for (const [playerId, lp] of this.loops) {
      if (!lp.on || lp.hits.size === 0) continue
      while (this.ctxTimeOf(lp.nextStep, ctx, wall) < horizon) {
        const t = this.ctxTimeOf(lp.nextStep, ctx, wall)
        if (running && t >= late) {
          const step = ((lp.nextStep - lp.startStep) % lp.loopSteps + lp.loopSteps) % lp.loopSteps
          for (const drum of lp.hits.get(step) ?? []) {
            this.playAt(playerId, t, drum)
            lp.played++
          }
        }
        lp.nextStep++
      }
    }
  }

  // --- synthesized one-shot drums (Web Audio only, no samples) ---

  private noiseBuffer(ctx: AudioContext): AudioBuffer {
    if (!this.noise) {
      const buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
      const data = buf.getChannelData(0)
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1
      this.noise = buf
    }
    return this.noise
  }

  /** Exponential one-shot envelope on a fresh gain node → the player's
   *  channel (mute/solo point). */
  private env(at: number, peak: number, dur: number, dest: AudioNode): { ctx: AudioContext; g: GainNode } {
    const ctx = this.audio.ensure()!
    const g = ctx.createGain()
    g.gain.setValueAtTime(peak, at)
    g.gain.exponentialRampToValueAtTime(0.001, at + dur)
    g.connect(dest)
    return { ctx, g }
  }

  private noiseSource(ctx: AudioContext, at: number): AudioBufferSourceNode {
    const src = ctx.createBufferSource()
    src.buffer = this.noiseBuffer(ctx)
    src.start(at)
    return src
  }

  private playAt(playerId: string, at: number, drum: number): void {
    const ctx = this.audio.ensure()
    const out = this.audio.channel(playerId)
    if (!ctx || !out) return
    switch (drum) {
      case 0: {
        // kick: sine with a pitch drop + click transient
        const { g } = this.env(at, 0.9, 0.3, out)
        const osc = ctx.createOscillator()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(150, at)
        osc.frequency.exponentialRampToValueAtTime(45, at + 0.12)
        osc.connect(g)
        osc.start(at)
        osc.stop(at + 0.32)
        break
      }
      case 1: {
        // snare: filtered noise + a short body tone
        const { g } = this.env(at, 0.55, 0.18, out)
        const bp = ctx.createBiquadFilter()
        bp.type = 'bandpass'
        bp.frequency.value = 1800
        bp.Q.value = 1
        this.noiseSource(ctx, at).connect(bp).connect(g)
        const body = ctx.createOscillator()
        body.type = 'triangle'
        body.frequency.setValueAtTime(185, at)
        const bg = ctx.createGain()
        bg.gain.setValueAtTime(0.4, at)
        bg.gain.exponentialRampToValueAtTime(0.001, at + 0.1)
        body.connect(bg).connect(out)
        body.start(at)
        body.stop(at + 0.12)
        break
      }
      case 2:
      case 3: {
        // hi-hat closed / open: high-passed noise, decay length differs
        const dur = drum === 2 ? 0.06 : 0.35
        const { g } = this.env(at, drum === 2 ? 0.35 : 0.28, dur, out)
        const hp = ctx.createBiquadFilter()
        hp.type = 'highpass'
        hp.frequency.value = 7000
        this.noiseSource(ctx, at).connect(hp).connect(g)
        break
      }
      case 4: {
        // clap: band-passed noise with a retriggered envelope
        const { g } = this.env(at, 0.5, 0.12, out)
        g.gain.setValueAtTime(0.15, at)
        for (const off of [0, 0.012, 0.024]) g.gain.setValueAtTime(0.5, at + off)
        g.gain.exponentialRampToValueAtTime(0.001, at + 0.12)
        const bp = ctx.createBiquadFilter()
        bp.type = 'bandpass'
        bp.frequency.value = 1500
        bp.Q.value = 2
        this.noiseSource(ctx, at).connect(bp).connect(g)
        break
      }
      case 5:
      case 6: {
        // toms: pitched sine drops
        const hi = drum === 5
        const { g } = this.env(at, hi ? 0.7 : 0.8, hi ? 0.3 : 0.35, out)
        const osc = ctx.createOscillator()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(hi ? 200 : 130, at)
        osc.frequency.exponentialRampToValueAtTime(hi ? 90 : 60, at + 0.2)
        osc.connect(g)
        osc.start(at)
        osc.stop(at + 0.38)
        break
      }
      default: {
        // cowbell: two detuned squares through a band-pass
        const { g } = this.env(at, 0.4, 0.25, out)
        const bp = ctx.createBiquadFilter()
        bp.type = 'bandpass'
        bp.frequency.value = 800
        bp.Q.value = 1
        bp.connect(g)
        for (const f of [540, 800]) {
          const osc = ctx.createOscillator()
          osc.type = 'square'
          osc.frequency.value = f
          osc.connect(bp)
          osc.start(at)
          osc.stop(at + 0.27)
        }
        break
      }
    }
  }
}
