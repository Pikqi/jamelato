// Lookahead scheduler: the classic pattern — a ticker looks ~100 ms
// ahead and calls onWindow(from, to) for everything to schedule within
// that window. The metronome hooks in here.
//
// No DOM and no Web Audio dependency: the clock and ticker are injected
// through the IO interface, so the scheduler is testable from plain node.

export interface SchedulerIO {
  /** Monotono vreme u ms (na hostu: ctx.currentTime * 1000). */
  now(): number
  /** Repeats fn every ms; returns a canceler. */
  setTick(ms: number, fn: () => void): () => void
}

export class LookaheadScheduler {
  private readonly io: SchedulerIO
  private readonly lookaheadMs: number
  private readonly tickMs: number
  private readonly onWindow: (fromMs: number, toMs: number) => void
  private next = 0
  private cancel: (() => void) | null = null

  constructor(
    io: SchedulerIO,
    opts: { lookaheadMs?: number; tickMs?: number; onWindow: (fromMs: number, toMs: number) => void },
  ) {
    this.io = io
    this.lookaheadMs = opts.lookaheadMs ?? 100
    this.tickMs = opts.tickMs ?? 25
    this.onWindow = opts.onWindow
  }

  get running(): boolean {
    return this.cancel !== null
  }

  /** Next moment the ticker has not covered yet (ms on the IO clock). */
  get nextAt(): number {
    return this.next
  }

  start(): void {
    if (this.cancel !== null) return
    this.next = this.io.now()
    this.cancel = this.io.setTick(this.tickMs, () => {
      const horizon = this.io.now() + this.lookaheadMs
      if (this.next >= horizon) return // clock stalled / window already covered
      this.onWindow(this.next, horizon)
      this.next = horizon
    })
  }

  stop(): void {
    this.cancel?.()
    this.cancel = null
  }
}
