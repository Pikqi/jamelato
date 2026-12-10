// Shaker engine: an ANALOG motion instrument — one continuous voice per
// player (looping noise → bandpass → gain, plus a high-passed "seeds hit
// the shell" edge layer that opens on hard shakes), driven by the live
// energy the phone streams as NoteMsg x (id 'shake'). Energy maps to both
// gain and filter opening: a gentle wiggle is a quiet dark hiss, a hard
// shake a loud bright rattle. No hit detection, no per-event envelopes —
// note on/move retarget the voice, note off releases it.
//
// The looper mirrors the drums engine (src/host/drums.ts): the phone
// records against the shared grid locally (peak energy per 16th step)
// and the host only receives the finished pattern (ShakeLoopMsg, ctrl) —
// validate, store per player, schedule playback on the AudioContext
// clock (per-tick grid→ctx conversion, late grace). Loop playback drives
// a SEPARATE voice per player, so live shakes layer over the loop exactly
// like drum free play does.
//
// Two safety nets beyond the generic transport rules:
//   - silence decay: no live update for SILENCE_MS → the live voice's
//     gain ramps to zero on its own (a connection dying mid-shake cannot
//     hang a hiss even if the ctrl off is lost); the 2 s held watchdog
//     in host.ts stays the backstop
//   - the phone re-sends the current energy as a keepalive while the
//     voice is on, so a steady shake (constant energy, no delta) is not
//     mistaken for a dead one

import type { BassLoopMsg, DrumLoopMsg, ShakeLoopMsg } from '../shared/protocol.ts'
import type { InstrumentEngine } from './instruments.ts'
import type { AudioHost } from './audio.ts'
import { BAR_STEPS } from '../shared/tempo.ts'
import { Transport } from './transport.ts'

const TICK_MS = 60
const LOOKAHEAD_SEC = 0.15
/** Steps this recently past still fire — covers the transport delay
 *  between the phone finishing the recording and the shakeloop arriving. */
const LATE_GRACE_SEC = 0.05
/** No live update for this long → the live voice ramps to silence. */
const SILENCE_MS = 300
/** How often the silence check runs. */
const SILENCE_TICK_MS = 100
/** The live voice's last target energy 0..1 — ramp time constants. */
const ATTACK_SEC = 0.025
const RELEASE_SEC = 0.05
/** noteOff fade. */
const OFF_SEC = 0.03
/** A disposed voice's source stops this long after its fade starts. */
const DISPOSE_SEC = OFF_SEC * 8
/** Sanity cap for an envelope — a buggy phone must not wedge the host. */
const MAX_STEPS = 4 * BAR_STEPS

/** Validation for a phone-recorded envelope: bars 1–4, one value per 16th
 *  step, every value a finite 0–1. Invalid messages are dropped whole
 *  (never clamped into a take that lies about what the player played). */
export function validShakeLoop(msg: ShakeLoopMsg): boolean {
  if (msg.type !== 'shakeloop') return false
  const bars = msg.bars
  if (!Number.isInteger(bars) || bars < 1 || bars > 4) return false
  const env = msg.env
  if (!Array.isArray(env) || env.length !== bars * BAR_STEPS || env.length > MAX_STEPS) return false
  for (const v of env) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return false
  }
  return true
}

/** Loop-relative step of an absolute grid step — pure, testable. */
export function loopStepOf(absStep: number, startStep: number, loopSteps: number): number {
  return (((absStep - startStep) % loopSteps) + loopSteps) % loopSteps
}

interface VoiceNodes {
  /** The looping noise source both layers share — runs until disposed. */
  src: AudioBufferSourceNode
  /** Main layer: noise → bandpass → gain → the player's channel. */
  bp: BiquadFilterNode
  gain: GainNode
  /** Edge layer: noise → highpass → gain → the player's channel. */
  hp: BiquadFilterNode
  edgeGain: GainNode
}

interface Voice extends VoiceNodes {
  /** Last target energy — the ramp direction (attack vs release). */
  lastE: number
}

interface LiveVoice {
  /** The phone's live voice is on — feeds hasVoice/activeIds (the held
   *  heartbeat contract), independent of whether audio nodes exist. */
  on: boolean
  /** Date.now() of the last noteOn/noteMove — the silence decay clock. */
  lastUpdate: number
  voice: Voice | null
}

interface Loop {
  /** Loop length in grid steps (bars × 16). */
  loopSteps: number
  /** Per-step energy envelope (bars × 16 values, 0–1). */
  env: number[]
  on: boolean
  /** Grid step where playback started — the loop's phase anchor. */
  startStep: number
  /** Next grid step to schedule (catches up without replaying the past). */
  nextStep: number
  /** Steps with audible energy scheduled (debug/e2e: proves the
   *  scheduler actually fires). */
  played: number
  /** The loop's own voice chain — separate from the live voice, so free
   *  shakes layer over the loop. */
  voice: Voice | null
}

export class Shaker implements InstrumentEngine {
  private readonly audio: AudioHost
  private readonly transport: Transport
  private readonly players = new Map<string, { live: LiveVoice; loop: Loop | null }>()
  private noise: AudioBuffer | null = null
  private readonly ticker: ReturnType<typeof setInterval>
  private readonly silenceTicker: ReturnType<typeof setInterval>

  constructor(audio: AudioHost, transport: Transport) {
    this.audio = audio
    this.transport = transport
    this.ticker = setInterval(() => this.tick(), TICK_MS)
    this.silenceTicker = setInterval(() => this.silenceCheck(), SILENCE_TICK_MS)
  }

  activeVoiceCount(): number {
    let n = 0
    for (const { live } of this.players.values()) if (live.on) n++
    return n
  }

  hasVoice(playerId: string, id: string): boolean {
    return id === 'shake' && (this.players.get(playerId)?.live.on ?? false)
  }

  activeIds(playerId: string): string[] {
    return this.hasVoice(playerId, 'shake') ? ['shake'] : []
  }

  noteOn(playerId: string, id: string, x: number, y: number): void {
    void y
    if (id !== 'shake') return
    const p = this.playerOf(playerId)
    p.live.on = true
    p.live.lastUpdate = Date.now()
    this.retarget(playerId, p.live, Math.min(1, Math.max(0, x)))
  }

  noteMove(playerId: string, id: string, x: number, y: number): void {
    void y
    if (id !== 'shake') return
    const p = this.players.get(playerId)
    if (!p || !p.live.on) return // never saw the on — the tombstone/host already handled it
    p.live.lastUpdate = Date.now()
    this.retarget(playerId, p.live, Math.min(1, Math.max(0, x)))
  }

  noteOff(playerId: string, id: string): void {
    if (id !== 'shake') return
    const p = this.players.get(playerId)
    if (!p) return
    p.live.on = false
    this.fadeOut(p.live.voice)
  }

  /** All of a player's state (live voice + loop) or everything. */
  releaseAll(playerId?: string): void {
    const ids = playerId === undefined ? [...this.players.keys()] : [playerId]
    for (const id of ids) {
      const p = this.players.get(id)
      if (!p) continue
      p.live.on = false
      this.dispose(p.live.voice)
      this.dispose(p.loop?.voice ?? null)
      this.players.delete(id)
    }
  }

  /** The phone-recorded envelope: validate, store, (re)start playback.
   *  Rides the ordered ctrl channel, so the last message wins by
   *  arrival. An empty envelope drops the loop. */
  setLoop(playerId: string, msg: DrumLoopMsg | BassLoopMsg | ShakeLoopMsg): void {
    if (msg.type !== 'shakeloop') return
    const p = this.playerOf(playerId)
    // an empty envelope is the CLEAR message — drop the loop wholesale
    if (Array.isArray(msg.env) && msg.env.length === 0) {
      this.dispose(p.loop?.voice ?? null)
      p.loop = null
      return
    }
    if (!validShakeLoop(msg)) return
    const audible = msg.env.some((v) => v > 0)
    if (!audible && !msg.on) {
      // an empty take: keep nothing, stop playback
      if (p.loop) {
        p.loop.on = false
        this.fadeOut(p.loop.voice)
      }
      return
    }
    const prevVoice = p.loop?.voice ?? null
    p.loop = {
      loopSteps: msg.bars * BAR_STEPS,
      env: [...msg.env],
      on: msg.on === true && audible,
      startStep: Math.max(0, Math.round(msg.startStep)),
      nextStep: Math.max(0, Math.round(msg.startStep)),
      played: 0,
      voice: prevVoice,
    }
    // the loop voice holds whatever gain the scheduler set last — a
    // silent loop must not leave it hissing
    if (!p.loop.on) this.fadeOut(prevVoice)
  }

  /** E2E/debug probe: the player's loop state (peaks = steps with
   *  audible energy, live = the live voice is on). */
  debugState(playerId: string): {
    bars: number
    loopOn: boolean
    peaks: number
    played: number
    live: boolean
  } {
    const p = this.players.get(playerId)
    const lp = p?.loop
    let peaks = 0
    if (lp) for (const v of lp.env) if (v > 0) peaks++
    return {
      bars: lp ? lp.loopSteps / BAR_STEPS : 0,
      loopOn: lp?.on ?? false,
      peaks,
      played: lp?.played ?? 0,
      live: p?.live.on ?? false,
    }
  }

  private playerOf(playerId: string): { live: LiveVoice; loop: Loop | null } {
    let p = this.players.get(playerId)
    if (!p) {
      p = { live: { on: false, lastUpdate: 0, voice: null }, loop: null }
      this.players.set(playerId, p)
    }
    return p
  }

  // --- the live voice ---

  /** Retarget the live voice: gain and filter opening both follow the
   *  energy (quiet = dark/breathy, loud = bright/raspy). */
  private retarget(playerId: string, live: LiveVoice, e: number): void {
    const ctx = this.audio.ensure()
    if (!ctx) return
    const voice = live.voice ?? this.buildVoice(ctx, playerId)
    live.voice = voice
    const now = ctx.currentTime
    const tau = e > voice.lastE ? ATTACK_SEC : RELEASE_SEC
    voice.gain.gain.setTargetAtTime(e * 0.9, now, tau)
    voice.bp.frequency.setTargetAtTime(2000 + e * 3000, now, tau)
    voice.bp.Q.setTargetAtTime(1.5 + e * 3.5, now, tau)
    voice.edgeGain.gain.setTargetAtTime(Math.max(0, (e - 0.6) / 0.4) * 0.5, now, tau)
    voice.lastE = e
  }

  private fadeOut(voice: Voice | null): void {
    if (!voice) return
    const ctx = this.audio.ensure()
    if (!ctx) return
    const now = ctx.currentTime
    // the loop scheduler may have queued targets up to the lookahead —
    // they would re-open the voice after the fade
    for (const g of [voice.gain.gain, voice.edgeGain.gain]) {
      g.cancelScheduledValues(now)
      g.setTargetAtTime(0, now, OFF_SEC)
    }
    voice.lastE = 0
  }

  /** Fade, then stop the looping source and unhook the whole chain — a
   *  voice nobody owns any more must not keep running for the tab's life. */
  private dispose(voice: Voice | null): void {
    if (!voice) return
    this.fadeOut(voice)
    const ctx = this.audio.ensure()
    voice.src.onended = () => {
      for (const node of [voice.src, voice.bp, voice.gain, voice.hp, voice.edgeGain]) node.disconnect()
    }
    voice.src.stop(ctx ? ctx.currentTime + DISPOSE_SEC : 0)
  }

  /** No live update for SILENCE_MS → the voice ramps to zero and goes
   *  idle on its own; a late update simply re-awakens it. */
  private silenceCheck(): void {
    const now = Date.now()
    for (const p of this.players.values()) {
      if (!p.live.on) continue
      if (now - p.live.lastUpdate > SILENCE_MS) {
        p.live.on = false
        this.fadeOut(p.live.voice)
      }
    }
  }

  // --- the recorded loop ---

  /** Grid step → ctx time, computed fresh every tick so the wall clock
   *  and the audio clock never drift apart (same pinning as the drums). */
  private ctxTimeOf(step: number, ctx: AudioContext, wall: number): number {
    return ctx.currentTime + (this.transport.timeOfStep(step) - wall) / 1000
  }

  /** Schedule envelope steps a lookahead ahead on the AudioContext clock;
   *  steps already in the past are skipped unless within LATE_GRACE_SEC. */
  private tick(): void {
    let any = false
    for (const p of this.players.values()) {
      if (p.loop) any = true
    }
    if (!any) return
    const ctx = this.audio.ensure()
    if (!ctx) return
    const now = ctx.currentTime
    const horizon = now + LOOKAHEAD_SEC
    const late = now - LATE_GRACE_SEC
    const wall = this.transport.now()
    // a suspended context has a frozen clock: the cursors still follow the
    // grid, but nothing is scheduled (it would all land at once on resume)
    const running = ctx.state === 'running'
    for (const [playerId, p] of this.players) {
      const lp = p.loop
      if (!lp || !lp.on) continue
      while (this.ctxTimeOf(lp.nextStep, ctx, wall) < horizon) {
        const t = this.ctxTimeOf(lp.nextStep, ctx, wall)
        const step = loopStepOf(lp.nextStep, lp.startStep, lp.loopSteps)
        if (running && t >= late) {
          const e = lp.env[step] ?? 0
          this.retargetLoop(playerId, lp, e, t)
          if (e > 0) lp.played++
        }
        lp.nextStep++
      }
    }
  }

  /** One loop step: the loop voice follows the envelope value for that
   *  step's duration (ramped — an energy contour, not discrete hits). */
  private retargetLoop(playerId: string, lp: Loop, e: number, at: number): void {
    const ctx = this.audio.ensure()
    if (!ctx) return
    const voice = lp.voice ?? this.buildVoice(ctx, playerId)
    lp.voice = voice
    const tau = Math.max(0.01, Math.min(0.04, (this.transport.stepMs / 1000) / 4))
    voice.gain.gain.setTargetAtTime(e * 0.9, at, tau)
    voice.bp.frequency.setTargetAtTime(2000 + e * 3000, at, tau)
    voice.bp.Q.setTargetAtTime(1.5 + e * 3.5, at, tau)
    voice.edgeGain.gain.setTargetAtTime(Math.max(0, (e - 0.6) / 0.4) * 0.5, at, tau)
    voice.lastE = e
  }

  // --- the synth voice (Web Audio only) ---

  private noiseBuffer(ctx: AudioContext): AudioBuffer {
    if (!this.noise) {
      const len = Math.floor(ctx.sampleRate * 2) // 2 s loop, seamless for noise
      const buf = ctx.createBuffer(1, len, ctx.sampleRate)
      const data = buf.getChannelData(0)
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1
      this.noise = buf
    }
    return this.noise
  }

  /** A persistent noise voice → the player's channel (mute/solo point).
   *  Owned by the LiveVoice or the Loop — never connected to the
   *  destination directly. */
  private buildVoice(ctx: AudioContext, playerId: string): Voice {
    const out = this.audio.channel(playerId)
    const src = ctx.createBufferSource()
    src.buffer = this.noiseBuffer(ctx)
    src.loop = true
    src.start()
    const bp = ctx.createBiquadFilter()
    bp.type = 'bandpass'
    bp.frequency.value = 2000
    bp.Q.value = 1.5
    const gain = ctx.createGain()
    gain.gain.value = 0
    src.connect(bp).connect(gain)
    const hp = ctx.createBiquadFilter()
    hp.type = 'highpass'
    hp.frequency.value = 6000
    const edgeGain = ctx.createGain()
    edgeGain.gain.value = 0
    src.connect(hp).connect(edgeGain)
    if (out) {
      gain.connect(out)
      edgeGain.connect(out)
    }
    return { src, bp, gain, hp, edgeGain, lastE: 0 }
  }
}
