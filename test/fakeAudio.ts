// A minimal recording stand-in for the Web Audio API (node has none):
// every node and every AudioParam call is logged, so the host engines'
// scheduling, fades and teardown can be asserted. Not a test file itself
// (no .test.ts suffix) — imported by the engine tests.
import type { AudioHost } from '../src/host/audio.ts'

export type ParamEvent = [string, ...number[]]

export class FakeParam {
  value = 0
  readonly events: ParamEvent[] = []
  setTargetAtTime(v: number, t: number, tau: number): this {
    this.events.push(['target', v, t, tau])
    return this
  }
  setValueAtTime(v: number, t: number): this {
    this.events.push(['set', v, t])
    return this
  }
  linearRampToValueAtTime(v: number, t: number): this {
    this.events.push(['linear', v, t])
    return this
  }
  exponentialRampToValueAtTime(v: number, t: number): this {
    this.events.push(['exp', v, t])
    return this
  }
  cancelScheduledValues(t: number): this {
    this.events.push(['cancel', t])
    return this
  }
}

export class FakeNode {
  readonly kind: string
  disconnected = false
  type = ''
  readonly gain = new FakeParam()
  readonly frequency = new FakeParam()
  readonly Q = new FakeParam()
  readonly detune = new FakeParam()
  readonly threshold = new FakeParam()
  readonly ratio = new FakeParam()
  readonly delayTime = new FakeParam()
  curve: Float32Array | null = null
  oversample = 'none'
  fftSize = 0
  /** Every connect() target, in order — nodes and params alike. */
  readonly connections: unknown[] = []
  periodicWave: { real: number[]; imag: number[] } | null = null
  buffer: unknown = null
  loop = false
  startedAt: number | null = null
  stoppedAt: number | null = null
  onended: (() => void) | null = null
  constructor(kind: string) {
    this.kind = kind
  }
  connect<T>(node: T): T {
    this.connections.push(node)
    return node
  }
  disconnect(target?: unknown): void {
    if (target === undefined) this.disconnected = true
    else {
      const i = this.connections.indexOf(target)
      if (i >= 0) this.connections.splice(i, 1)
    }
  }
  setPeriodicWave(w: { real: number[]; imag: number[] }): void {
    this.periodicWave = w
  }
  start(t = 0): void {
    this.startedAt = t
  }
  stop(t = 0): void {
    this.stoppedAt = t
  }
}

export class FakeContext {
  currentTime = 0
  state: 'running' | 'suspended' | 'closed' = 'running'
  readonly sampleRate = 8000
  readonly destination = new FakeNode('destination')
  readonly nodes: FakeNode[] = []
  private make(kind: string): FakeNode {
    const n = new FakeNode(kind)
    this.nodes.push(n)
    return n
  }
  createGain(): FakeNode {
    return this.make('gain')
  }
  createBiquadFilter(): FakeNode {
    return this.make('biquad')
  }
  createDynamicsCompressor(): FakeNode {
    return this.make('compressor')
  }
  createAnalyser(): FakeNode {
    return this.make('analyser')
  }
  createBufferSource(): FakeNode {
    return this.make('source')
  }
  createWaveShaper(): FakeNode {
    return this.make('shaper')
  }
  createDelay(): FakeNode {
    return this.make('delay')
  }
  createConvolver(): FakeNode {
    return this.make('convolver')
  }
  createOscillator(): FakeNode {
    return this.make('osc')
  }
  createPeriodicWave(real: ArrayLike<number>, imag: ArrayLike<number>): { real: number[]; imag: number[] } {
    return { real: Array.from(real), imag: Array.from(imag) }
  }
  createBuffer(_channels: number, length: number): { getChannelData: () => Float32Array } {
    const data = new Float32Array(length)
    return { getChannelData: () => data }
  }
  of(kind: string): FakeNode[] {
    return this.nodes.filter((n) => n.kind === kind)
  }
}

/** An AudioHost whose context is the fake one (every player shares one
 *  channel node). */
export function fakeAudioHost(ctx: FakeContext): AudioHost {
  const channel = new FakeNode('channel')
  return {
    ensure: () => ctx,
    channel: () => channel,
    output: channel,
    outputLatencyMs: 0,
    insertFx: () => {},
  } as unknown as AudioHost
}

/** Runs an engine's private scheduler tick once. */
export function tick(engine: unknown): void {
  ;(engine as { tick(): void }).tick()
}
