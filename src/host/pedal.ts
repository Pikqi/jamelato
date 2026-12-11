// Pedal engine: a shared FX unit inserted into the host's master chain —
// everyone's audio runs through it (AudioHost.insertFx). An FX unit holds
// no voices: note/hold/bye actions are no-ops; setParam applies the knob
// values (clamped — src/shared/pedal.ts). The chain is built LAZILY on the
// first setParam (insertFx is lazily callable; the AudioContext does not
// exist in the constructor).
//
// Chain (values in src/shared/pedal.ts — adding an effect = one entry
// there + its wiring here):
//   input ─┬─ bypass ──────────────────────────────────────────────┐
//          └─ drive ─ crush ─ lowpass(tone) ─┬───────────── fxBus ─┤ (dry)
//                       chorus(LFO'd delay) ─┘   ├─ delay ⟲ feedback ─ delayMix ─┤
//                                                └─ convolver(size) ─ revMix ───┤→ output
// Bypass = unity dry path: bypass gain 1, everything else muted. The delay
// time follows the shared tempo grid (Transport BPM, `time` = division).

import type { ParamMsg } from '../shared/protocol.ts'
import { applyPedalValues, defaultPedalState, delaySeconds, pedalKnob } from '../shared/pedal.ts'
import { BPM_MIN, type Transport } from './transport.ts'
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

/** The longest synced delay: the longest division at the slowest tempo. */
const DELAY_MAX_SEC = delaySeconds(pedalKnob('time')!.max, BPM_MIN)
/** Time-knob and BPM changes glide the delay line (tape-style pitch bend)
 *  instead of jumping — a jump clicks. */
const DELAY_GLIDE_SEC = 0.05
const CHORUS_BASE_SEC = 0.012
const CHORUS_RATE_HZ = 0.8
const CHORUS_DEPTH_SEC = 0.004
/** Lowest bit depth at crush 1 — 16 bits is clean, 2 is a square-ish fuzz. */
const CRUSH_MIN_BITS = 2

interface PedalChain {
  ctx: BaseAudioContext
  input: GainNode
  output: GainNode
  shaper: WaveShaperNode
  crusher: WaveShaperNode
  tone: BiquadFilterNode
  chorusMix: GainNode
  chorusDepth: GainNode
  dry: GainNode
  delay: DelayNode
  feedback: GainNode
  delayMix: GainNode
  reverb: ConvolverNode
  reverbMix: GainNode
  bypassGain: GainNode
  /** Last values the curves/impulse were generated for (regen is not free). */
  driveCurve: number
  crushCurve: number
  reverbSize: number
  delaySec: number
}

export class Pedal implements InstrumentEngine {
  private readonly audio: AudioHost
  private readonly transport: Transport
  private readonly values = defaultPedalState()
  private chain: PedalChain | null = null

  constructor(audio: AudioHost, transport: Transport) {
    this.audio = audio
    this.transport = transport
  }

  /** BPM change: re-times the synced delay. */
  syncTempo(): void {
    if (this.chain) this.apply()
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
    const crusher = ctx.createWaveShaper()
    const tone = ctx.createBiquadFilter()
    tone.type = 'lowpass'
    tone.Q.value = 0.7
    const fxBus = ctx.createGain()
    const chorus = ctx.createDelay(CHORUS_BASE_SEC + CHORUS_DEPTH_SEC + 0.01)
    chorus.delayTime.value = CHORUS_BASE_SEC
    const lfo = ctx.createOscillator()
    lfo.frequency.value = CHORUS_RATE_HZ
    const chorusDepth = ctx.createGain()
    const chorusMix = ctx.createGain()
    const dry = ctx.createGain()
    const delay = ctx.createDelay(DELAY_MAX_SEC + 0.1)
    const feedback = ctx.createGain()
    const delayMix = ctx.createGain()
    const reverb = ctx.createConvolver()
    const reverbMix = ctx.createGain()
    const bypassGain = ctx.createGain()
    input.connect(shaper).connect(crusher).connect(tone).connect(fxBus)
    tone.connect(chorus).connect(chorusMix).connect(fxBus)
    lfo.connect(chorusDepth).connect(chorus.delayTime)
    lfo.start()
    fxBus.connect(dry).connect(output)
    fxBus.connect(delay)
    delay.connect(feedback).connect(delay)
    delay.connect(delayMix).connect(output)
    fxBus.connect(reverb).connect(reverbMix).connect(output)
    input.connect(bypassGain).connect(output)
    this.audio.insertFx(input, output)
    this.chain = {
      ctx,
      input,
      output,
      shaper,
      crusher,
      tone,
      chorusMix,
      chorusDepth,
      dry,
      delay,
      feedback,
      delayMix,
      reverb,
      reverbMix,
      bypassGain,
      driveCurve: -1,
      crushCurve: -1,
      reverbSize: -1,
      delaySec: -1,
    }
    return this.chain
  }

  private apply(): void {
    const chain = this.ensureChain()
    if (!chain) return // no Web Audio — values are kept, applied on retry
    const v = this.values
    const bypass = v.bypass >= 0.5
    if (v.drive !== chain.driveCurve) {
      chain.shaper.curve = makeDriveCurve(v.drive)
      chain.driveCurve = v.drive
    }
    if (v.crush !== chain.crushCurve) {
      chain.crusher.curve = makeCrushCurve(v.crush)
      chain.crushCurve = v.crush
    }
    if (v.size !== chain.reverbSize) {
      chain.reverb.buffer = makeImpulse(chain.ctx, v.size)
      chain.reverbSize = v.size
    }
    chain.tone.frequency.value = v.tone
    chain.chorusMix.gain.value = v.chorus * 0.8
    chain.chorusDepth.gain.value = v.chorus * CHORUS_DEPTH_SEC
    const delaySec = delaySeconds(v.time, this.transport.bpmValue)
    if (delaySec !== chain.delaySec) {
      const t = chain.ctx.currentTime
      if (chain.delaySec < 0) chain.delay.delayTime.value = delaySec
      else chain.delay.delayTime.setTargetAtTime(delaySec, t, DELAY_GLIDE_SEC / 3)
      chain.delaySec = delaySec
    }
    chain.feedback.gain.value = v.feedback
    chain.delayMix.gain.value = bypass ? 0 : v.delay
    chain.reverbMix.gain.value = bypass ? 0 : v.reverb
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

/** Bit-depth staircase for the crush knob; null at crush 0 = pass-through.
 *  Bits fall exponentially-ish with the knob (16 → CRUSH_MIN_BITS), so the
 *  first half of the travel is a subtle grit and the end is a fuzz. */
function makeCrushCurve(crush: number): Float32Array<ArrayBuffer> | null {
  if (crush <= 0) return null
  const bits = 16 - (16 - CRUSH_MIN_BITS) * Math.sqrt(crush)
  const levels = Math.pow(2, bits) / 2
  const n = 4096
  const curve = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1
    curve[i] = Math.round(x * levels) / levels
  }
  return curve
}

/** Reverb impulse: decaying stereo noise — no sample files, no deps. */
function makeImpulse(ctx: BaseAudioContext, seconds: number): AudioBuffer {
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
