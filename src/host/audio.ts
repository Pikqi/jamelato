// Shared audio context: ONE AudioContext per host tab, created lazily on
// the first note / user gesture (autoplay policy), with a single master
// chain (compressor → master gain → destination). All instrument engines
// connect into `output` — never to the destination directly, so the master
// gain/compressor applies to every instrument equally.

export class AudioHost {
  private ctx: AudioContext | null = null
  private master: GainNode | null = null
  private compressor: DynamicsCompressorNode | null = null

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
    this.compressor.connect(this.master).connect(ctx.destination)
    return ctx
  }

  async resume(): Promise<void> {
    const ctx = this.ensure()
    if (ctx?.state === 'suspended') await ctx.resume()
  }

  /** Input node for instrument engines — null before the first ensure(). */
  get output(): AudioNode | null {
    return this.compressor
  }

  get ctxState(): string {
    return this.ctx ? this.ctx.state : 'nema context-a'
  }

  get outputLatencyMs(): number {
    const ctx = this.ctx as (AudioContext & { outputLatency?: number }) | null
    return ctx?.outputLatency ? ctx.outputLatency * 1000 : NaN
  }
}
