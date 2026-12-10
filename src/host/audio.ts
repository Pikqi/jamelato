// Shared audio context: ONE AudioContext per host tab, created lazily on
// the first note / user gesture (autoplay policy), with a single master
// chain (instrument bus → [FX insert] → master EQ → compressor → master
// gain → destination). Instrument engines connect their voices into their
// player's channel(playerId) — gain → 3-band EQ → instrument bus — never
// to the destination directly, so the master chain and any effect
// inserted via insertFx() apply to every instrument equally.

import { EQ_BANDS, VOLUME_DEFAULT, flatEq, type Eq } from './mix.ts'

/** Master gain at unity master volume — headroom under the compressor. */
const MASTER_BASE = 0.8
/** Smoothing of fader/EQ moves (setTargetAtTime τ, s) — no zipper noise. */
const SMOOTH_S = 0.015

/** The EQ_BANDS filters, chained in order (not connected at either end). */
function buildEq(ctx: AudioContext, eq: Eq): BiquadFilterNode[] {
  const bands = EQ_BANDS.map((b) => {
    const f = ctx.createBiquadFilter()
    f.type = b.type
    f.frequency.value = b.freq
    f.Q.value = b.q
    f.gain.value = eq[b.id]
    return f
  })
  for (let i = 1; i < bands.length; i++) bands[i - 1].connect(bands[i])
  return bands
}

function smooth(ctx: AudioContext, p: AudioParam, v: number): void {
  p.setTargetAtTime(v, ctx.currentTime, SMOOTH_S)
}

function applyEq(ctx: AudioContext, bands: readonly BiquadFilterNode[], eq: Eq): void {
  EQ_BANDS.forEach((b, i) => smooth(ctx, bands[i].gain, eq[b.id]))
}

interface Strip {
  /** What engines connect to — the mute/solo/volume point. */
  input: GainNode
  bands: BiquadFilterNode[]
  /** Post-gain, post-EQ tap — the card oscilloscope. */
  analyser: AnalyserNode
}

export class AudioHost {
  private ctx: AudioContext | null = null
  private master: GainNode | null = null
  /** Instrument bus: engines connect here; feeds busOut (or the FX chain). */
  private busIn: GainNode | null = null
  /** End of the instrument bus — feeds the master EQ. */
  private busOut: GainNode | null = null
  /** Tapped off the master gain (the true final output) for the visualizer. */
  private analyser: AnalyserNode | null = null
  /** Master EQ between the instrument bus (post-FX) and the compressor. */
  private masterBands: BiquadFilterNode[] = []
  private masterVolume = VOLUME_DEFAULT
  private masterEq: Eq = flatEq()
  /** Per-player channel strips feeding busIn. */
  private readonly channels = new Map<string, Strip>()
  /** Desired gain/EQ per player — remembered so a channel created later (a
   *  player muted before their first sound) is never born audible. */
  private readonly channelGains = new Map<string, number>()
  private readonly channelEqs = new Map<string, Eq>()

  /** Creates the AudioContext only when needed (first note / gesture). */
  ensure(): AudioContext | null {
    if (this.ctx) return this.ctx
    try {
      this.ctx = new AudioContext({ latencyHint: 'interactive' })
    } catch {
      return null // no Web Audio — the host cannot work without it
    }
    const ctx = this.ctx
    const compressor = ctx.createDynamicsCompressor()
    compressor.threshold.value = -12
    compressor.ratio.value = 8
    this.master = ctx.createGain()
    this.master.gain.value = MASTER_BASE * this.masterVolume
    this.busIn = ctx.createGain()
    this.busOut = ctx.createGain()
    this.masterBands = buildEq(ctx, this.masterEq)
    this.busIn.connect(this.busOut)
    this.busOut.connect(this.masterBands[0])
    this.masterBands[this.masterBands.length - 1]
      .connect(compressor)
      .connect(this.master)
      .connect(ctx.destination)
    // a sink, not part of the chain — post-compressor, post-master-gain
    this.analyser = ctx.createAnalyser()
    this.analyser.fftSize = 2048
    this.master.connect(this.analyser)
    return ctx
  }

  async resume(): Promise<void> {
    const ctx = this.ensure()
    if (ctx?.state === 'suspended') await ctx.resume()
  }

  /** Input node for instrument engines (pre-FX) — null before the first ensure(). */
  get output(): AudioNode | null {
    return this.busIn
  }

  /** The input of the player's channel strip (gain → EQ → instrument bus)
   *  — lazily created, null before the first ensure(). Engines route every
   *  per-player sound here instead of `output`; the master chain and any
   *  FX insert still apply to everything. */
  channel(playerId: string): GainNode | null {
    if (!this.ctx || !this.busIn) return null
    let ch = this.channels.get(playerId)
    if (!ch) {
      const input = this.ctx.createGain()
      input.gain.value = this.channelGains.get(playerId) ?? VOLUME_DEFAULT
      const bands = buildEq(this.ctx, this.channelEqs.get(playerId) ?? flatEq())
      input.connect(bands[0])
      const last = bands[bands.length - 1]
      last.connect(this.busIn)
      // a post-strip sink: a muted (or soloed-out) player reads as a flat line
      const analyser = this.ctx.createAnalyser()
      analyser.fftSize = 1024
      last.connect(analyser)
      ch = { input, bands, analyser }
      this.channels.set(playerId, ch)
    }
    return ch.input
  }

  /** The player's post-strip analyser (dashboard card oscilloscope) —
   *  exists once the channel does, i.e. from the first sound. */
  playerAnalyser(playerId: string): AnalyserNode | null {
    return this.channels.get(playerId)?.analyser ?? null
  }

  /** Sets the player's channel gain (0 = muted) — stored even when the
   *  channel does not exist yet and applied when it is created. */
  setChannelGain(playerId: string, value: number): void {
    this.channelGains.set(playerId, value)
    const ch = this.channels.get(playerId)
    if (ch && this.ctx) smooth(this.ctx, ch.input.gain, value)
  }

  /** Sets the player's EQ (dB per band) — stored like the gain. */
  setChannelEq(playerId: string, eq: Eq): void {
    this.channelEqs.set(playerId, { ...eq })
    const ch = this.channels.get(playerId)
    if (ch && this.ctx) applyEq(this.ctx, ch.bands, eq)
  }

  /** Master fader (1 = unity) — stored before the context exists. */
  setMasterVolume(v: number): void {
    this.masterVolume = v
    if (this.ctx && this.master) smooth(this.ctx, this.master.gain, MASTER_BASE * v)
  }

  setMasterEq(eq: Eq): void {
    this.masterEq = { ...eq }
    if (this.ctx && this.masterBands.length) applyEq(this.ctx, this.masterBands, eq)
  }

  /** Drops the player's channel (bye) — a rejoining player starts fresh. */
  dropChannel(playerId: string): void {
    const ch = this.channels.get(playerId)
    if (ch) {
      for (const n of [ch.input, ...ch.bands, ch.analyser]) {
        try {
          n.disconnect()
        } catch {
          // already torn down — irrelevant
        }
      }
      this.channels.delete(playerId)
    }
    this.channelGains.delete(playerId)
    this.channelEqs.delete(playerId)
  }

  /** Serial FX insert: reroutes the instrument bus through an external
   *  chain — `input` receives everything the engines play, `output` feeds
   *  the master chain. The engine owns dry/wet and bypass inside its
   *  chain (bypass = unity dry path). One insert at a time: a later call
   *  replaces the previous chain — an engine that needs several effects
   *  builds them inside its own chain. Lazily callable: no-op before the
   *  AudioContext exists (call it from the first note/param, not from the
   *  constructor). */
  insertFx(input: AudioNode, output: AudioNode): void {
    if (!this.busIn || !this.busOut || !this.masterBands.length) return
    try {
      this.busIn.disconnect()
      this.busOut.disconnect()
    } catch {
      // already rewired — irrelevant
    }
    this.busIn.connect(input)
    output.connect(this.busOut)
    this.busOut.connect(this.masterBands[0])
  }

  get ctxState(): string {
    return this.ctx ? this.ctx.state : 'nema context-a'
  }

  /** Time-domain samples of the master output for the visualizer —
   *  null before the first ensure(). */
  analyserNode(): AnalyserNode | null {
    return this.analyser
  }

  get outputLatencyMs(): number {
    const ctx = this.ctx as (AudioContext & { outputLatency?: number }) | null
    return ctx?.outputLatency ? ctx.outputLatency * 1000 : NaN
  }
}
