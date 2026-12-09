// Audio engine. One AudioContext in the host tab, a polyphonic
// subtractive synth: saw → lowpass → ADSR, one voice per note id per
// player. x → pitch over two octaves, y → filter cutoff.
// The lookahead scheduler starts with the context; the metronome hooks
// into onScheduleWindow, and its click is synthesized by Engine.click().

import { LookaheadScheduler, type SchedulerIO } from './scheduler.ts'

// --- pure mappings (testable from node) ---

/** x ∈ [0,1] → 110–440 Hz (A2–A4, dve oktave, sirovo — bez kvantizacije). */
export function xToFreq(x: number): number {
  const c = x < 0 ? 0 : x > 1 ? 1 : x
  return 110 * 2 ** (2 * c)
}

/** y ∈ [0,1] (0 = vrh ekrana) → cutoff 8000–200 Hz: prst gore = svjetlije. */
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
  private ctx: AudioContext | null = null
  private master: GainNode | null = null
  private compressor: DynamicsCompressorNode | null = null
  private scheduler: LookaheadScheduler | null = null
  /** playerId:noteId → voice; the Map keeps insertion order (oldest is sacrificed). */
  private readonly voices = new Map<string, Voice>()
  /** Hook: schedule what is needed within [fromMs, toMs) on the audio clock. */
  onScheduleWindow: ((fromMs: number, toMs: number) => void) | null = null

  /** Creates the AudioContext only when needed (first note / gesture) and starts the scheduler. */
  ensure(): AudioContext | null {
    if (this.ctx) return this.ctx
    try {
      this.ctx = new AudioContext({ latencyHint: 'interactive' })
    } catch {
      return null // no Web Audio — the host cannot work without it
    }
    const ctx = this.ctx
    this.compressor = ctx.createDynamicsCompressor()
    this.compressor.threshold.value = -12
    this.compressor.ratio.value = 8
    this.master = ctx.createGain()
    this.master.gain.value = 0.8
    this.compressor.connect(this.master).connect(ctx.destination)
    const io: SchedulerIO = {
      now: () => ctx.currentTime * 1000,
      setTick: (ms, fn) => {
        const h = setInterval(fn, ms)
        return () => clearInterval(h)
      },
    }
    this.scheduler = new LookaheadScheduler(io, {
      lookaheadMs: 100,
      tickMs: 25,
      onWindow: (from, to) => this.onScheduleWindow?.(from, to),
    })
    this.scheduler.start()
    return ctx
  }

  async resume(): Promise<void> {
    const ctx = this.ensure()
    if (ctx?.state === 'suspended') await ctx.resume()
  }

  get ctxState(): string {
    return this.ctx ? this.ctx.state : 'nema context-a'
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 0
  }

  get outputLatencyMs(): number {
    const ctx = this.ctx as (AudioContext & { outputLatency?: number }) | null
    return ctx?.outputLatency ? ctx.outputLatency * 1000 : NaN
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
    const ctx = this.ensure()
    if (!ctx || !this.compressor) return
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
    osc.connect(filter).connect(gain).connect(this.compressor)
    osc.start(now)
    this.voices.set(key, { osc, filter, gain })
  }

  /** Finger dragging: pitch glide + new cutoff, without resetting the ADSR. */
  noteMove(playerId: string, id: string, x: number, y: number): void {
    const v = this.voices.get(`${playerId}:${id}`)
    if (!v || !this.ctx) return
    const now = this.ctx.currentTime
    v.osc.frequency.setTargetAtTime(xToFreq(x), now, 0.03)
    v.filter.frequency.setTargetAtTime(yToCutoff(y), now, 0.03)
  }

  noteOff(playerId: string, id: string): void {
    this.killVoice(`${playerId}:${id}`)
  }

  /** All of a player's voices (phone drop) or all voices. */
  releaseAll(playerId?: string): void {
    for (const key of [...this.voices.keys()]) {
      if (playerId === undefined || key.startsWith(`${playerId}:`)) this.killVoice(key)
    }
  }

  /** Metronome click: a short square blip at audio time atSec (in s);
   *  the accent (first in the bar) is higher and louder. */
  click(atSec: number, accent = false): void {
    const ctx = this.ensure()
    if (!ctx || !this.compressor) return
    const t = Math.max(atSec, ctx.currentTime + 0.001)
    const osc = ctx.createOscillator()
    osc.type = 'square'
    osc.frequency.value = accent ? 1500 : 1000
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(accent ? 0.4 : 0.25, t)
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.05)
    osc.connect(gain).connect(this.compressor)
    osc.start(t)
    osc.stop(t + 0.06)
  }

  private killVoice(key: string): void {
    const v = this.voices.get(key)
    if (!v || !this.ctx) return
    this.voices.delete(key)
    const now = this.ctx.currentTime
    try {
      v.gain.gain.cancelScheduledValues(now)
      v.gain.gain.setTargetAtTime(0, now, RELEASE / 3)
      v.osc.stop(now + RELEASE + 0.05)
    } catch {
      // node already torn down — irrelevant
    }
  }
}
