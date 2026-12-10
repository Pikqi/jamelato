// Audio engine for the `pad` instrument. A polyphonic subtractive synth:
// saw → lowpass → ADSR, one voice per note id per player. x → pitch over
// two octaves, y → filter cutoff. Connects into the player's channel on
// the shared AudioHost (src/host/audio.ts) — the mute/solo point — through
// the player's volume gate (src/host/gate.ts) when there is a transport.

import { AudioHost } from './audio.ts'
import { GateLoops } from './gate.ts'
import type { Transport } from './transport.ts'
import type { BassLoopMsg, DrumLoopMsg, GateLoopMsg, ShakeLoopMsg } from '../shared/protocol.ts'

// --- pure mappings (testable from node) ---

/** x ∈ [0,1] → 110–440 Hz (A2–A4, two octaves, continuous — no quantization). */
export function xToFreq(x: number): number {
  const c = x < 0 ? 0 : x > 1 ? 1 : x
  return 110 * 2 ** (2 * c)
}

/** y ∈ [0,1] (0 = top of the screen) → cutoff 8000–200 Hz: finger up = brighter. */
export function yToCutoff(y: number): number {
  const c = y < 0 ? 0 : y > 1 ? 1 : y
  return 8000 * (200 / 8000) ** c
}

const ATTACK = 0.008 // s
const DECAY = 0.15 // s
const SUSTAIN = 0.6
const RELEASE = 0.18 // s
const VOICE_GAIN = 0.18
const MAX_VOICES = 24

// --- Web Audio part ---

interface Voice {
  osc: OscillatorNode
  filter: BiquadFilterNode
  gain: GainNode
}

export class Engine {
  /** playerId:noteId → voice; the Map keeps insertion order (oldest is sacrificed). */
  private readonly voices = new Map<string, Voice>()

  /** Shared per-tab audio — several instrument engines feed one chain. */
  private readonly audio: AudioHost
  /** Per-player volume gates — absent without a transport (unit tests). */
  readonly gate: GateLoops | null

  constructor(audio: AudioHost, transport?: Transport) {
    this.audio = audio
    this.gate = transport ? new GateLoops(audio, transport) : null
  }

  /** The phone-drawn volume gate; other loop types are not the pad's. */
  setLoop(playerId: string, msg: DrumLoopMsg | BassLoopMsg | ShakeLoopMsg | GateLoopMsg): void {
    if (msg.type === 'gateloop') this.gate?.setLoop(playerId, msg)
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
    const now = ctx.currentTime
    const osc = ctx.createOscillator()
    osc.type = 'sawtooth'
    osc.frequency.value = xToFreq(x)
    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.Q.value = 2
    filter.frequency.value = yToCutoff(y)
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0, now)
    gain.gain.linearRampToValueAtTime(VOICE_GAIN, now + ATTACK)
    gain.gain.setTargetAtTime(VOICE_GAIN * SUSTAIN, now + ATTACK, DECAY / 3)
    osc.connect(filter).connect(gain).connect(out)
    osc.start(now)
    this.voices.set(key, { osc, filter, gain })
  }

  /** Finger dragging: pitch glide + new cutoff, without resetting the ADSR. */
  noteMove(playerId: string, id: string, x: number, y: number): void {
    const v = this.voices.get(`${playerId}:${id}`)
    const ctx = this.audio.ensure()
    if (!v || !ctx) return
    const now = ctx.currentTime
    v.osc.frequency.setTargetAtTime(xToFreq(x), now, 0.03)
    v.filter.frequency.setTargetAtTime(yToCutoff(y), now, 0.03)
  }

  noteOff(playerId: string, id: string): void {
    this.killVoice(`${playerId}:${id}`)
  }

  /** All of a player's voices and their gate (phone drop), or everything. */
  releaseAll(playerId?: string): void {
    for (const key of [...this.voices.keys()]) {
      if (playerId === undefined || key.startsWith(`${playerId}:`)) this.killVoice(key)
    }
    this.gate?.release(playerId)
  }

  private killVoice(key: string): void {
    const v = this.voices.get(key)
    const ctx = this.audio.ensure()
    if (!v || !ctx) return
    this.voices.delete(key)
    const now = ctx.currentTime
    try {
      v.gain.gain.cancelScheduledValues(now)
      v.gain.gain.setTargetAtTime(0, now, RELEASE / 3)
      v.osc.stop(now + RELEASE + 0.05)
    } catch {
      // node already torn down — irrelevant
    }
  }
}
