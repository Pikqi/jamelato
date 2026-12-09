// Shared audio context: ONE AudioContext per host tab, created lazily on
// the first note / user gesture (autoplay policy), with a single master
// chain (instrument bus → [FX insert] → compressor → master gain →
// destination). Instrument engines connect their voices into their
// player's channel(playerId) gain node — which feeds the instrument bus —
// never to the destination directly, so the master chain and any effect
// inserted via insertFx() apply to every instrument equally.

export class AudioHost {
  private ctx: AudioContext | null = null
  private master: GainNode | null = null
  private compressor: DynamicsCompressorNode | null = null
  /** Instrument bus: engines connect here; feeds busOut (or the FX chain). */
  private busIn: GainNode | null = null
  /** End of the instrument bus — feeds the compressor. */
  private busOut: GainNode | null = null
  /** Tapped off the master gain (the true final output) for the visualizer. */
  private analyser: AnalyserNode | null = null
  /** Per-player gain nodes feeding busIn — the mute/solo point. */
  private readonly channels = new Map<string, GainNode>()
  /** Per-player analysers tapped off the channel gain (post-mute) — the
   *  card oscilloscopes on the dashboard. */
  private readonly channelAnalysers = new Map<string, AnalyserNode>()
  /** Desired gain per player — remembered so a channel created later (a
   *  player muted before their first sound) is never born audible. */
  private readonly channelGains = new Map<string, number>()

  /** Creates the AudioContext only when needed (first note / gesture). */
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
    this.busIn = ctx.createGain()
    this.busOut = ctx.createGain()
    this.busIn.connect(this.busOut)
    this.busOut.connect(this.compressor).connect(this.master).connect(ctx.destination)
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

  /** The player's own gain node into the instrument bus (the mute/solo
   *  point) — lazily created, null before the first ensure(). Engines route
   *  every per-player sound here instead of `output`; the master chain and
   *  any FX insert still apply to everything. */
  channel(playerId: string): GainNode | null {
    if (!this.ctx || !this.busIn) return null
    let ch = this.channels.get(playerId)
    if (!ch) {
      ch = this.ctx.createGain()
      ch.gain.value = this.channelGains.get(playerId) ?? 1
      ch.connect(this.busIn)
      // a post-gain sink: a muted (or soloed-out) player reads as a flat line
      const an = this.ctx.createAnalyser()
      an.fftSize = 1024
      ch.connect(an)
      this.channelAnalysers.set(playerId, an)
      this.channels.set(playerId, ch)
    }
    return ch
  }

  /** The player's post-gain analyser (dashboard card oscilloscope) —
   *  exists once the channel does, i.e. from the first sound. */
  playerAnalyser(playerId: string): AnalyserNode | null {
    return this.channelAnalysers.get(playerId) ?? null
  }

  /** Sets the player's channel gain (0 = muted) — stored even when the
   *  channel does not exist yet and applied when it is created. */
  setChannelGain(playerId: string, value: number): void {
    this.channelGains.set(playerId, value)
    const ch = this.channels.get(playerId)
    if (ch) ch.gain.value = value
  }

  /** Drops the player's channel (bye) — a rejoining player starts fresh. */
  dropChannel(playerId: string): void {
    const ch = this.channels.get(playerId)
    if (ch) {
      try {
        ch.disconnect()
      } catch {
        // already torn down — irrelevant
      }
      this.channels.delete(playerId)
    }
    const an = this.channelAnalysers.get(playerId)
    if (an) {
      try {
        an.disconnect()
      } catch {
        // already torn down — irrelevant
      }
      this.channelAnalysers.delete(playerId)
    }
    this.channelGains.delete(playerId)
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
    if (!this.busIn || !this.busOut || !this.compressor) return
    try {
      this.busIn.disconnect()
      this.busOut.disconnect()
    } catch {
      // already rewired — irrelevant
    }
    this.busIn.connect(input)
    output.connect(this.busOut)
    this.busOut.connect(this.compressor)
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
