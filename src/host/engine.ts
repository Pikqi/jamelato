// Audio engine for the `pad` instrument. A polyphonic subtractive synth:
// two detunable oscillators → lowpass → ADSR, one voice per note id per
// player. x → pitch (range + optional pentatonic scale from the tone
// settings), y → filter cutoff. Each player shapes their own synth through
// the tone controls (src/shared/padsynth.ts), received as `param` messages:
// wave/detune/resonance/range/scale apply to held voices live, attack and
// release shape the envelope of new voices. Connects into the player's
// channel on the shared AudioHost (src/host/audio.ts) — the mute/solo
// point — through the player's volume gate (src/host/gate.ts) when there
// is a transport.

import { AudioHost } from './audio.ts'
import { GateLoops } from './gate.ts'
import type { Transport } from './transport.ts'
import type { BassLoopMsg, DrumLoopMsg, GateLoopMsg, ParamMsg, ShakeLoopMsg } from '../shared/protocol.ts'
import {
  WAVE_OSC_TYPES,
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

/** The voice's pitch from the stored x under the player's tone settings:
 *  the octave range rescales it, SCALE snaps it to the pentatonic grid. */
function voiceFreq(x: number, tone: ToneState): number {
  const octaves = Math.max(1, Math.round(tone.octaves))
  const f = xToFreq(x, octaves)
  return tone.scale >= 0.5 ? quantizeFreq(f, octaves) : f
}

const DECAY = 0.15 // s
const SUSTAIN = 0.6
const RELEASE = 0.18 // s
const VOICE_GAIN = 0.18
const MAX_VOICES = 24

/** The tone-relevant slice of a voice — structural, so unit tests drive
 *  applyToneToVoice with stub nodes (there is no Web Audio in node). */
interface Param {
  setTargetAtTime(value: number, startTime: number, timeConstant: number): unknown
}

export interface ToneVoice {
  osc: { type: string; frequency: Param; detune: Param }
  osc2: { type: string; frequency: Param; detune: Param }
  filter: { Q: Param }
  x: number
}

/** Applies the player's tone settings to a live voice: wave, symmetric
 *  detune, filter resonance and a re-pitched frequency (RANGE/SCALE
 *  changes re-evaluate the stored x). Attack/release only shape new
 *  voices — an attack already under way cannot be retroactively edited. */
export function applyToneToVoice(v: ToneVoice, tone: ToneState, now: number): void {
  const wave = WAVE_OSC_TYPES[tone.wave] ?? WAVE_OSC_TYPES[0]
  v.osc.type = wave
  v.osc2.type = wave
  v.osc.detune.setTargetAtTime(tone.detune / 2, now, 0.03)
  v.osc2.detune.setTargetAtTime(-tone.detune / 2, now, 0.03)
  v.filter.Q.setTargetAtTime(tone.resonance, now, 0.03)
  const f = voiceFreq(v.x, tone)
  v.osc.frequency.setTargetAtTime(f, now, 0.03)
  v.osc2.frequency.setTargetAtTime(f, now, 0.03)
}

// --- Web Audio part ---

interface Voice {
  player: string
  osc: OscillatorNode
  osc2: OscillatorNode
  filter: BiquadFilterNode
  gain: GainNode
  x: number
}

export class Engine {
  /** playerId:noteId → voice; the Map keeps insertion order (oldest is sacrificed). */
  private readonly voices = new Map<string, Voice>()

  /** Per-player tone settings — defaults until the phone sends `tone`
   *  params; dropped on the player's bye (their snapshot re-declares it). */
  private readonly tones = new Map<string, ToneState>()

  /** Shared per-tab audio — several instrument engines feed one chain. */
  private readonly audio: AudioHost
  /** Per-player volume gates — absent without a transport (unit tests). */
  readonly gate: GateLoops | null

  constructor(audio: AudioHost, transport?: Transport) {
    this.audio = audio
    this.gate = transport ? new GateLoops(audio, transport) : null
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
   *  then apply to every held voice of the player (live). */
  setParam(playerId: string, msg: ParamMsg): void {
    if (msg.id !== 'tone') return
    const tone = this.toneOf(playerId)
    applyToneValues(tone, msg.values)
    const ctx = this.audio.ensure()
    if (!ctx) return
    const now = ctx.currentTime
    for (const v of this.voices.values()) {
      if (v.player === playerId) applyToneToVoice(v, tone, now)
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
    const freq = voiceFreq(x, tone)
    const wave = (WAVE_OSC_TYPES[tone.wave] ?? WAVE_OSC_TYPES[0]) as OscillatorType
    // two oscillators per voice, detuned symmetrically around the pitch;
    // at detune 0 they are identical and sum to the classic single saw
    const osc = ctx.createOscillator()
    const osc2 = ctx.createOscillator()
    osc.type = wave
    osc2.type = wave
    osc.frequency.value = freq
    osc2.frequency.value = freq
    osc.detune.value = tone.detune / 2
    osc2.detune.value = -tone.detune / 2
    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.Q.value = tone.resonance
    filter.frequency.value = yToCutoff(y)
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0, now)
    gain.gain.linearRampToValueAtTime(VOICE_GAIN / 2, now + tone.attack)
    gain.gain.setTargetAtTime((VOICE_GAIN / 2) * SUSTAIN, now + tone.attack, DECAY / 3)
    osc.connect(filter)
    osc2.connect(filter)
    filter.connect(gain).connect(out)
    osc.start(now)
    osc2.start(now)
    this.voices.set(key, { player: playerId, osc, osc2, filter, gain, x })
  }

  /** Finger dragging: pitch glide + new cutoff, without resetting the ADSR. */
  noteMove(playerId: string, id: string, x: number, y: number): void {
    const v = this.voices.get(`${playerId}:${id}`)
    const ctx = this.audio.ensure()
    if (!v || !ctx) return
    const now = ctx.currentTime
    const f = voiceFreq(x, this.toneOf(playerId))
    v.osc.frequency.setTargetAtTime(f, now, 0.03)
    v.osc2.frequency.setTargetAtTime(f, now, 0.03)
    v.filter.frequency.setTargetAtTime(yToCutoff(y), now, 0.03)
    v.x = x
  }

  noteOff(playerId: string, id: string): void {
    this.killVoice(`${playerId}:${id}`)
  }

  /** All of a player's voices, their gate and their tone settings (phone
   *  drop — the snapshot re-declares them on the next link-up), or everything. */
  releaseAll(playerId?: string): void {
    for (const key of [...this.voices.keys()]) {
      if (playerId === undefined || key.startsWith(`${playerId}:`)) this.killVoice(key)
    }
    if (playerId !== undefined) this.tones.delete(playerId)
    this.gate?.release(playerId)
  }

  private killVoice(key: string): void {
    const v = this.voices.get(key)
    const ctx = this.audio.ensure()
    if (!v || !ctx) return
    this.voices.delete(key)
    const release = this.tones.get(v.player)?.release ?? RELEASE
    const now = ctx.currentTime
    try {
      v.gain.gain.cancelScheduledValues(now)
      v.gain.gain.setTargetAtTime(0, now, release / 3)
      v.osc.stop(now + release + 0.05)
      v.osc2.stop(now + release + 0.05)
    } catch {
      // node already torn down — irrelevant
    }
  }
}
