// Pedal engine: a shared FX unit inserted into the host's master chain —
// everyone's audio runs through it (AudioHost.insertFx). An FX unit holds
// no voices: note/hold/bye actions are no-ops; setParam applies the knob
// values (clamped — src/shared/pedal.ts). The chain is built LAZILY on the
// first setParam (insertFx is lazily callable; the AudioContext does not
// exist in the constructor).
//
// Chain (values in src/shared/pedal.ts — adding an effect = one entry
// there + its wiring here):
//   input ─┬─ bypass ──────────────────────────────┐ (unity when bypassed)
//          └─ shaper(drive) ─ lowpass(tone) ─ fxBus ─┼─ dry ──────────┤
//                                    ├─ delay+feedback ─ delayMix ───┤
//                                    └─ convolver(reverb) ─ revMix ──┤→ output
// Bypass = unity dry path: bypass gain 1, everything else muted.

import type { ParamMsg } from '../shared/protocol.ts'
import { applyPedalValues, defaultPedalState } from '../shared/pedal.ts'
import { DEFAULT_INSTRUMENT, type InstrumentId } from '../shared/instruments.ts'
import type { AudioHost } from './audio.ts'
import type { InstrumentEngine } from './instruments.ts'

/** sessionStorage key for the pedal state — per tab, like the room code
 *  (hub.ts CODE_KEY). */
const PEDAL_KEY = 'elato-pedal'

/** Minimal storage surface — sessionStorage in the tab, a fake in tests. */
export type PedalStore = Pick<Storage, 'getItem' | 'setItem'>

/** The host-owned pedal state of the tab's previous load, or null when
 *  nothing valid is stored. The owner phone's snapshot is empty BY DESIGN,
 *  so a reload has nothing else to restore from. */
export function loadPedalState(store: PedalStore | null): Record<string, number> | null {
  if (store === null) return null
  let raw: string | null = null
  try {
    raw = store.getItem(PEDAL_KEY)
  } catch {
    return null
  }
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  // applyPedalValues keeps only known knobs, clamped — a corrupt or
  // hostile entry cannot wedge the engine
  const state = defaultPedalState()
  applyPedalValues(state, parsed as Record<string, number>)
  return state
}

/** Keeps the stored copy in step with every knob turn, host or phone. */
export function storePedalState(store: PedalStore | null, values: Readonly<Record<string, number>>): void {
  if (store === null) return
  try {
    store.setItem(PEDAL_KEY, JSON.stringify(values))
  } catch {
    // sessionStorage unavailable — the pedal just won't survive a reload
  }
}

/** Pedal ownership, pure — the hub consults it BEFORE echoing the
 *  instrument in welcome, and the hello case in host.ts runs the same
 *  idempotent decision for routing. Rules: the first player whose hello
 *  declares 'pedal' owns it; a second declarer gets the default
 *  instrument instead; the owner re-declaring keeps it; the owner
 *  declaring anything else frees it (and its bye does too). */
export function confirmPedalOwner(
  owner: string | null,
  playerId: string,
  incoming: InstrumentId,
): { owner: string | null; instrument: InstrumentId } {
  if (incoming !== 'pedal') {
    return { owner: owner === playerId ? null : owner, instrument: incoming }
  }
  if (owner === null || owner === playerId) return { owner: playerId, instrument: 'pedal' }
  return { owner, instrument: DEFAULT_INSTRUMENT }
}

const DELAY_SEC = 0.3
const DELAY_FEEDBACK = 0.35
const REVERB_SEC = 1.8

interface PedalChain {
  input: GainNode
  output: GainNode
  shaper: WaveShaperNode
  tone: BiquadFilterNode
  dry: GainNode
  delayMix: GainNode
  reverbMix: GainNode
  bypassGain: GainNode
  /** Last drive value the curve was generated for (curve regen is not free). */
  driveCurve: number
}

export class Pedal implements InstrumentEngine {
  private readonly audio: AudioHost
  private readonly values = defaultPedalState()
  private chain: PedalChain | null = null

  constructor(audio: AudioHost) {
    this.audio = audio
  }

  /** The current knob values — the host mirror and the owner push read it. */
  get state(): Readonly<Record<string, number>> {
    return this.values
  }

  /** Fired after every state change (phone param or host turn) — the host
   *  mirror must refresh immediately, not on the next poll tick. */
  onChange: (() => void) | null = null

  setParam(playerId: string, msg: ParamMsg): void {
    void playerId // an FX unit is shared — the source player is irrelevant here
    applyPedalValues(this.values, msg.values)
    this.apply()
    this.onChange?.()
  }

  /** Lazily builds and inserts the chain on the first state change — never
   *  from the constructor (no AudioContext yet). */
  private ensureChain(): PedalChain | null {
    if (this.chain) return this.chain
    const ctx = this.audio.ensure()
    if (!ctx) return null
    const input = ctx.createGain()
    const output = ctx.createGain()
    const shaper = ctx.createWaveShaper()
    shaper.oversample = '2x'
    const tone = ctx.createBiquadFilter()
    tone.type = 'lowpass'
    tone.Q.value = 0.7
    const fxBus = ctx.createGain()
    const dry = ctx.createGain()
    const delay = ctx.createDelay(DELAY_SEC + 0.1)
    delay.delayTime.value = DELAY_SEC
    const feedback = ctx.createGain()
    feedback.gain.value = DELAY_FEEDBACK
    const delayMix = ctx.createGain()
    const reverb = ctx.createConvolver()
    reverb.buffer = makeImpulse(ctx, REVERB_SEC)
    const reverbMix = ctx.createGain()
    const bypassGain = ctx.createGain()
    input.connect(shaper).connect(tone).connect(fxBus)
    fxBus.connect(dry).connect(output)
    fxBus.connect(delay)
    delay.connect(feedback).connect(delay)
    delay.connect(delayMix).connect(output)
    fxBus.connect(reverb).connect(reverbMix).connect(output)
    input.connect(bypassGain).connect(output)
    this.audio.insertFx(input, output)
    this.chain = {
      input,
      output,
      shaper,
      tone,
      dry,
      delayMix,
      reverbMix,
      bypassGain,
      driveCurve: -1,
    }
    return this.chain
  }

  private apply(): void {
    const chain = this.ensureChain()
    if (!chain) return // no Web Audio — values are kept, applied on retry
    const bypass = this.values.bypass >= 0.5
    if (this.values.drive !== chain.driveCurve) {
      chain.shaper.curve = makeDriveCurve(this.values.drive)
      chain.driveCurve = this.values.drive
    }
    chain.tone.frequency.value = this.values.tone
    chain.delayMix.gain.value = bypass ? 0 : this.values.delay
    chain.reverbMix.gain.value = bypass ? 0 : this.values.reverb
    chain.dry.gain.value = bypass ? 0 : 1
    chain.bypassGain.gain.value = bypass ? 1 : 0
  }

  // An FX unit holds no voices — the whole voice lifecycle is a no-op.

  noteOn(playerId: string, id: string, x: number, y: number): void {
    void playerId, void id, void x, void y
  }

  noteMove(playerId: string, id: string, x: number, y: number): void {
    void playerId, void id, void x, void y
  }

  noteOff(playerId: string, id: string): void {
    void playerId, void id
  }

  releaseAll(playerId?: string): void {
    void playerId
  }

  hasVoice(playerId: string, id: string): boolean {
    void playerId, void id
    return false
  }

  activeIds(playerId: string): string[] {
    void playerId
    return []
  }

  activeVoiceCount(): number {
    return 0
  }
}

/** tanh waveshaping curve for the drive knob; null at drive 0 = pass-through
 *  (a null curve is the WaveShaper's clean mode). Called only when the
 *  drive value changed (curve regen is not free). */
function makeDriveCurve(drive: number): Float32Array<ArrayBuffer> | null {
  if (drive <= 0) return null
  const n = 1024
  const k = 1 + drive * 20
  const norm = Math.tanh(k)
  const curve = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1
    curve[i] = Math.tanh(k * x) / norm
  }
  return curve
}

/** Reverb impulse: decaying stereo noise — no sample files, no deps. */
function makeImpulse(ctx: AudioContext, seconds: number): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds)
  const buf = ctx.createBuffer(2, len, ctx.sampleRate)
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch)
    for (let i = 0; i < len; i++) {
      d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.5)
    }
  }
  return buf
}
