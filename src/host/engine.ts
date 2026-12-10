// Audio engine for the `pad` instrument. A polyphonic subtractive synth:
// two detunable oscillators → lowpass → ADSR → tremolo → volume, one voice
// per note id per player. x → pitch (range + optional pentatonic scale),
// y → whatever the player's Y AXIS mode drives (cutoff, resonance, LFO
// depth, volume or filter-envelope amount). Each player shapes their own
// synth through the tone controls (src/shared/padsynth.ts), received as
// `param` messages and applied to that player's held voices live. One
// tempo-synced LFO per player (all their voices wobble in phase, aligned
// to the bar grid). Connects into the player's channel on the shared
// AudioHost (src/host/audio.ts) — the mute/solo point — through the
// player's volume gate (src/host/gate.ts) when there is a transport.

import { AudioHost } from './audio.ts'
import { GateLoops } from './gate.ts'
import type { Transport } from './transport.ts'
import type { BassLoopMsg, DrumLoopMsg, GateLoopMsg, ParamMsg, ShakeLoopMsg } from '../shared/protocol.ts'
import { BAR_STEPS, DEFAULT_BPM } from '../shared/tempo.ts'
import {
  LFO_TARGET,
  WAVE_OSC_TYPES,
  Y_AXIS,
  applyToneValues,
  defaultPadTone,
  quantizeFreq,
  type ToneState,
} from '../shared/padsynth.ts'

// --- pure mappings (testable from node) ---

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)

/** x ∈ [0,1] → A2 upward over `octaves` octaves (default 2: 110–440 Hz),
 *  continuous — no quantization. */
export function xToFreq(x: number, octaves = 2): number {
  return 110 * 2 ** (octaves * clamp01(x))
}

/** y ∈ [0,1] (0 = top of the screen) → cutoff 8000–200 Hz: finger up = brighter. */
export function yToCutoff(y: number): number {
  const c = clamp01(y)
  return 8000 * (200 / 8000) ** c
}

/** y → filter Q 20 (top) … 0.5 (bottom), exponential like the cutoff. */
export function yToResonance(y: number): number {
  return 0.5 * 40 ** (1 - clamp01(y))
}

/** y → voice volume: top full, bottom silent, squared for an even fade. */
export function yToVolume(y: number): number {
  return (1 - clamp01(y)) ** 2
}

/** y → 0–1 amount (LFO depth, envelope amount): top = 1. */
export function yToAmount(y: number): number {
  return 1 - clamp01(y)
}

/** The voice's pitch from the stored x under the player's tone settings:
 *  the octave range rescales it, SCALE snaps it to the pentatonic grid. */
function voiceFreq(x: number, tone: ToneState): number {
  const octaves = Math.max(1, Math.round(tone.octaves))
  const f = xToFreq(x, octaves)
  return tone.scale >= 0.5 ? quantizeFreq(f, octaves) : f
}

export interface VoiceParams {
  freq: number
  /** Base cutoff — the filter envelope and the LFO ride on top as detune. */
  cutoff: number
  q: number
  vol: number
  envAmt: number
}

/** Everything the voice's x/y decide under the player's tone: Y replaces
 *  the knob of the parameter its mode owns, the rest come from the knobs. */
export function voiceParams(x: number, y: number, tone: ToneState): VoiceParams {
  const mode = tone.yAxis
  return {
    freq: voiceFreq(x, tone),
    cutoff: mode === Y_AXIS.cutoff ? yToCutoff(y) : tone.cutoff,
    q: mode === Y_AXIS.resonance ? yToResonance(y) : tone.resonance,
    vol: mode === Y_AXIS.volume ? yToVolume(y) : 1,
    envAmt: mode === Y_AXIS.env ? yToAmount(y) : tone.envAmt,
  }
}

const ENV_OCTAVES = 4
const ENV_MAX_HZ = 16000

/** Filter-envelope peak in cents above the base cutoff: linear in octaves
 *  (envAmt 1 = +4 oct), capped so the peak stays at or below 16 kHz. */
export function envCents(envAmt: number, baseCutoff: number): number {
  const room = Math.max(0, Math.log2(ENV_MAX_HZ / baseCutoff))
  return 1200 * Math.min(ENV_OCTAVES * clamp01(envAmt), room)
}

/** LFO frequency: `rate` cycles per bar of 4 beats. */
export function lfoHz(rate: number, bpm: number): number {
  return (rate * bpm) / 240
}

/** LFO phase (0–1 cycles) at a grid step — 0 on every bar boundary. */
export function lfoPhase(step: number, rate: number): number {
  const c = (step / BAR_STEPS) * rate
  return ((c % 1) + 1) % 1
}

const LFO_PITCH_CENTS = 100
const LFO_FILTER_CENTS = 2400

export interface LfoDepths {
  /** Vibrato amplitude, cents. */
  pitch: number
  /** Filter wobble amplitude, cents. */
  filter: number
  /** Tremolo depth 0–1 (1 = the gain swings all the way to silence). */
  amp: number
}

/** Per-target LFO amplitudes; `y` is the player's latest finger y, which
 *  replaces the DEPTH knob under Y AXIS = LFO. */
export function lfoDepths(tone: ToneState, y: number): LfoDepths {
  const depth = tone.yAxis === Y_AXIS.lfo ? yToAmount(y) : tone.lfoDepth
  const t = tone.lfoTarget
  return {
    pitch: t === LFO_TARGET.pitch ? depth * LFO_PITCH_CENTS : 0,
    filter: t === LFO_TARGET.filter ? depth * LFO_FILTER_CENTS : 0,
    amp: t === LFO_TARGET.amp ? depth : 0,
  }
}

const RELEASE = 0.18 // s
const VOICE_GAIN = 0.18
const PEAK = VOICE_GAIN / 2
const MAX_VOICES = 24
/** Smoothing of live knob/Y changes. */
const SMOOTH = 0.03
const LFO_SYNC_MS = 250

// --- Web Audio part ---

interface Voice {
  player: string
  osc: OscillatorNode
  osc2: OscillatorNode
  filter: BiquadFilterNode
  /** ADSR. */
  env: GainNode
  /** LFO amp target: intrinsic 1 − depth/2, the LFO adds ±depth/2. */
  trem: GainNode
  /** Y AXIS = VOLUME. */
  vol: GainNode
  x: number
  y: number
  /** ctx time of the note-on — where the attack/decay stand. */
  start: number
}

interface Lfo {
  osc: OscillatorNode | null
  /** Depth stages: LFO (±1) → amplitude in each target's unit. */
  pitch: GainNode
  filter: GainNode
  amp: GainNode
  /** What the running oscillator was built for — rebuilt on a change. */
  sig: string
  /** The player's most recently played/moved y (Y AXIS = LFO depth). */
  y: number
}

/** The ADSR level for a held voice: re-targets the sustain (and a decay
 *  still under way) without a jump, whatever stage the voice is in. */
function scheduleEnvLevel(g: AudioParam, v: Voice, tone: ToneState, now: number): void {
  const attackEnd = v.start + tone.attack
  const level = PEAK * tone.sustain
  g.cancelScheduledValues(now)
  if (now < attackEnd) {
    g.setValueAtTime(PEAK * Math.max(0, (now - v.start) / tone.attack), now)
    g.linearRampToValueAtTime(PEAK, attackEnd)
    g.setTargetAtTime(level, attackEnd, tone.decay / 3)
  } else {
    const inDecay = now < attackEnd + tone.decay
    g.setTargetAtTime(level, now, inDecay ? tone.decay / 3 : SMOOTH)
  }
}

export class Engine {
  /** playerId:noteId → voice; the Map keeps insertion order (oldest is sacrificed). */
  private readonly voices = new Map<string, Voice>()

  /** Per-player tone settings — defaults until the phone sends `tone`
   *  params; dropped on the player's bye (their snapshot re-declares it). */
  private readonly tones = new Map<string, ToneState>()

  private readonly lfos = new Map<string, Lfo>()

  /** Shared per-tab audio — several instrument engines feed one chain. */
  private readonly audio: AudioHost
  private readonly transport: Transport | null
  /** Per-player volume gates — absent without a transport (unit tests). */
  readonly gate: GateLoops | null

  constructor(audio: AudioHost, transport?: Transport) {
    this.audio = audio
    this.transport = transport ?? null
    this.gate = transport ? new GateLoops(audio, transport) : null
    if (transport) {
      // the Transport has no change event: a BPM change is caught by this
      // poll (and by every noteOn/param) and rebuilds the LFOs on the new grid
      const t = setInterval(() => this.syncLfos(), LFO_SYNC_MS)
      ;(t as { unref?: () => void }).unref?.()
    }
  }

  private toneOf(playerId: string): ToneState {
    let tone = this.tones.get(playerId)
    if (tone === undefined) {
      tone = defaultPadTone()
      this.tones.set(playerId, tone)
    }
    return tone
  }

  /** The phone-drawn volume gate; other loop types are not the pad's. */
  setLoop(playerId: string, msg: DrumLoopMsg | BassLoopMsg | ShakeLoopMsg | GateLoopMsg): void {
    if (msg.type === 'gateloop') this.gate?.setLoop(playerId, msg)
  }

  /** Tone control turns from the phone: clamp into the player's state,
   *  then apply to every held voice of the player (live). ENV AMT is the
   *  exception — the sweep is fired at note-on, so a change shapes the
   *  next note (the running sweep is left alone, no jump). */
  setParam(playerId: string, msg: ParamMsg): void {
    if (msg.id !== 'tone') return
    const tone = this.toneOf(playerId)
    applyToneValues(tone, msg.values)
    const ctx = this.audio.ensure()
    if (!ctx) return
    const now = ctx.currentTime
    for (const v of this.voices.values()) {
      if (v.player !== playerId) continue
      const wave = (WAVE_OSC_TYPES[tone.wave] ?? WAVE_OSC_TYPES[0]) as OscillatorType
      if (v.osc.type !== wave) {
        v.osc.type = wave
        v.osc2.type = wave
      }
      v.osc.detune.setTargetAtTime(tone.detune / 2, now, SMOOTH)
      v.osc2.detune.setTargetAtTime(-tone.detune / 2, now, SMOOTH)
      this.applyXY(v, tone, now)
      scheduleEnvLevel(v.env.gain, v, tone, now)
    }
    const lfo = this.lfos.get(playerId)
    if (lfo) {
      this.syncLfo(playerId, lfo, ctx)
      this.applyLfoDepths(playerId, lfo, now)
    }
  }

  /** The player's current tone settings — read-only view for e2e/debug. */
  tone(playerId: string): ToneState | undefined {
    return this.tones.get(playerId)
  }

  activeVoiceCount(): number {
    return this.voices.size
  }

  hasVoice(playerId: string, id: string): boolean {
    return this.voices.has(`${playerId}:${id}`)
  }

  /** Ids of the player's currently held notes — for the held heartbeat
   *  check in host.ts (a voice unconfirmed for 2 s is released: its off was lost). */
  activeIds(playerId: string): string[] {
    const prefix = `${playerId}:`
    const out: string[] = []
    for (const key of this.voices.keys()) {
      if (key.startsWith(prefix)) out.push(key.slice(prefix.length))
    }
    return out
  }

  noteOn(playerId: string, id: string, x: number, y: number): void {
    const ctx = this.audio.ensure()
    const out = this.gate?.input(playerId) ?? this.audio.channel(playerId) ?? this.audio.output
    if (!ctx || !out) return
    const key = `${playerId}:${id}`
    this.killVoice(key) // duplicate on: quick-release the old voice, start a new one
    if (this.voices.size >= MAX_VOICES) {
      const oldest = this.voices.keys().next().value
      if (oldest !== undefined) this.killVoice(oldest)
    }
    const tone = this.toneOf(playerId)
    const now = ctx.currentTime
    const p = voiceParams(x, y, tone)
    const wave = (WAVE_OSC_TYPES[tone.wave] ?? WAVE_OSC_TYPES[0]) as OscillatorType
    // two oscillators per voice, detuned symmetrically around the pitch;
    // at detune 0 they are identical and sum to the classic single saw
    const osc = ctx.createOscillator()
    const osc2 = ctx.createOscillator()
    osc.type = wave
    osc2.type = wave
    osc.frequency.value = p.freq
    osc2.frequency.value = p.freq
    osc.detune.value = tone.detune / 2
    osc2.detune.value = -tone.detune / 2
    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.Q.value = p.q
    filter.frequency.value = p.cutoff
    // the envelope sweeps detune, so Y/CUTOFF keep moving the base under it
    filter.detune.setValueAtTime(envCents(p.envAmt, p.cutoff), now)
    filter.detune.setTargetAtTime(0, now, tone.envDecay / 3)
    const env = ctx.createGain()
    const trem = ctx.createGain()
    const vol = ctx.createGain()
    vol.gain.value = p.vol
    osc.connect(filter)
    osc2.connect(filter)
    filter.connect(env).connect(trem).connect(vol).connect(out)
    const v: Voice = { player: playerId, osc, osc2, filter, env, trem, vol, x, y, start: now }
    env.gain.setValueAtTime(0, now)
    env.gain.linearRampToValueAtTime(PEAK, now + tone.attack)
    env.gain.setTargetAtTime(PEAK * tone.sustain, now + tone.attack, tone.decay / 3)

    const lfo = this.lfoOf(playerId, ctx)
    lfo.y = y
    lfo.pitch.connect(osc.detune)
    lfo.pitch.connect(osc2.detune)
    lfo.filter.connect(filter.detune)
    lfo.amp.connect(trem.gain)
    trem.gain.value = 1 - lfoDepths(tone, y).amp / 2
    osc.onended = () => this.detach(v, lfo)

    osc.start(now)
    osc2.start(now)
    this.voices.set(key, v)
    this.syncLfo(playerId, lfo, ctx)
    this.applyLfoDepths(playerId, lfo, now)
  }

  /** Finger dragging: pitch glide (GLIDE) + the Y target, without
   *  resetting the ADSR. */
  noteMove(playerId: string, id: string, x: number, y: number): void {
    const v = this.voices.get(`${playerId}:${id}`)
    const ctx = this.audio.ensure()
    if (!v || !ctx) return
    const tone = this.toneOf(playerId)
    const now = ctx.currentTime
    v.x = x
    v.y = y
    this.applyXY(v, tone, now)
    const lfo = this.lfos.get(playerId)
    if (lfo && tone.yAxis === Y_AXIS.lfo) {
      lfo.y = y
      this.applyLfoDepths(playerId, lfo, now)
    }
  }

  noteOff(playerId: string, id: string): void {
    this.killVoice(`${playerId}:${id}`)
  }

  /** All of a player's voices, their gate, LFO and tone settings (phone
   *  drop — the snapshot re-declares them on the next link-up), or everything. */
  releaseAll(playerId?: string): void {
    for (const key of [...this.voices.keys()]) {
      if (playerId === undefined || key.startsWith(`${playerId}:`)) this.killVoice(key)
    }
    for (const [pid, lfo] of [...this.lfos]) {
      if (playerId !== undefined && pid !== playerId) continue
      this.lfos.delete(pid)
      try {
        lfo.osc?.stop()
        lfo.osc?.disconnect()
        lfo.pitch.disconnect()
        lfo.filter.disconnect()
        lfo.amp.disconnect()
      } catch {
        // already torn down
      }
    }
    if (playerId !== undefined) this.tones.delete(playerId)
    this.gate?.release(playerId)
  }

  /** Pitch (with GLIDE), base cutoff, Q and volume from the stored x/y. */
  private applyXY(v: Voice, tone: ToneState, now: number): void {
    const p = voiceParams(v.x, v.y, tone)
    v.osc.frequency.setTargetAtTime(p.freq, now, tone.glide)
    v.osc2.frequency.setTargetAtTime(p.freq, now, tone.glide)
    v.filter.frequency.setTargetAtTime(p.cutoff, now, SMOOTH)
    v.filter.Q.setTargetAtTime(p.q, now, SMOOTH)
    v.vol.gain.setTargetAtTime(p.vol, now, SMOOTH)
  }

  private lfoOf(playerId: string, ctx: AudioContext): Lfo {
    let lfo = this.lfos.get(playerId)
    if (!lfo) {
      const mk = () => {
        const g = ctx.createGain()
        g.gain.value = 0
        return g
      }
      lfo = { osc: null, pitch: mk(), filter: mk(), amp: mk(), sig: '', y: 0.5 }
      this.lfos.set(playerId, lfo)
    }
    return lfo
  }

  private syncLfos(): void {
    const ctx = this.audio.ensure()
    if (!ctx) return
    for (const [pid, lfo] of this.lfos) this.syncLfo(pid, lfo, ctx)
  }

  /** (Re)builds the player's LFO oscillator when its rate or the grid
   *  changed. A sine with an explicit start phase (PeriodicWave) lands it
   *  on the bar grid at once instead of waiting for the next boundary. */
  private syncLfo(playerId: string, lfo: Lfo, ctx: AudioContext): void {
    const rate = this.toneOf(playerId).lfoRate
    const t = this.transport
    const bpm = t ? t.bpmValue : DEFAULT_BPM
    const sig = t ? `${rate}:${bpm}:${t.timeOfStep(0)}` : `${rate}`
    if (lfo.osc && lfo.sig === sig) return
    const phase = t ? lfoPhase(t.stepAt(t.now()), rate) : 0
    const a = 2 * Math.PI * phase
    // sin(ωt + a) = sin(a)·cos(ωt) + cos(a)·sin(ωt)
    const wave = ctx.createPeriodicWave([0, Math.sin(a)], [0, Math.cos(a)], { disableNormalization: true })
    const osc = ctx.createOscillator()
    osc.setPeriodicWave(wave)
    osc.frequency.value = lfoHz(rate, bpm)
    osc.connect(lfo.pitch)
    osc.connect(lfo.filter)
    osc.connect(lfo.amp)
    osc.start(ctx.currentTime)
    try {
      lfo.osc?.stop()
      lfo.osc?.disconnect()
    } catch {
      // already stopped
    }
    lfo.osc = osc
    lfo.sig = sig
  }

  private applyLfoDepths(playerId: string, lfo: Lfo, now: number): void {
    const d = lfoDepths(this.toneOf(playerId), lfo.y)
    lfo.pitch.gain.setTargetAtTime(d.pitch, now, SMOOTH)
    lfo.filter.gain.setTargetAtTime(d.filter, now, SMOOTH)
    lfo.amp.gain.setTargetAtTime(d.amp / 2, now, SMOOTH)
    for (const v of this.voices.values()) {
      if (v.player === playerId) v.trem.gain.setTargetAtTime(1 - d.amp / 2, now, SMOOTH)
    }
  }

  /** A stopped voice must not stay referenced by the player's LFO. */
  private detach(v: Voice, lfo: Lfo): void {
    v.vol.disconnect()
    try {
      lfo.pitch.disconnect(v.osc.detune)
      lfo.pitch.disconnect(v.osc2.detune)
      lfo.filter.disconnect(v.filter.detune)
      lfo.amp.disconnect(v.trem.gain)
    } catch {
      // the LFO was torn down first (releaseAll)
    }
  }

  private killVoice(key: string): void {
    const v = this.voices.get(key)
    const ctx = this.audio.ensure()
    if (!v || !ctx) return
    this.voices.delete(key)
    const release = this.tones.get(v.player)?.release ?? RELEASE
    const now = ctx.currentTime
    try {
      v.env.gain.cancelScheduledValues(now)
      v.env.gain.setTargetAtTime(0, now, release / 3)
      v.osc.stop(now + release + 0.05)
      v.osc2.stop(now + release + 0.05)
    } catch {
      // node already torn down
    }
  }
}
