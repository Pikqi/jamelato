// Lookahead šeduler (faza 2): klasični obrazac — tiker gleda unapred
// ~100 ms i poziva onWindow(from, to) za sve što treba zakazati u tom
// prozoru. Metronom (faza 4) i bubnjevi (kasnije) se nadovezuju ovde.
//
// Bez DOM-a i bez Web Audio zavisnosti: sat i tiker se ubrizgavaju preko
// IO interfejsa, pa je šeduler testabilan iz čistog node-a.

export interface SchedulerIO {
  /** Monotono vreme u ms (na hostu: ctx.currentTime * 1000). */
  now(): number
  /** Ponavlja fn na svakih ms; vraća otkazivač. */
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

  /** Sledeći trenutak koji tiker još nije pokrio (ms na IO satu). */
  get nextAt(): number {
    return this.next
  }

  start(): void {
    if (this.cancel !== null) return
    this.next = this.io.now()
    this.cancel = this.io.setTick(this.tickMs, () => {
      const horizon = this.io.now() + this.lookaheadMs
      if (this.next >= horizon) return // sat stao / prozor već pokriven
      this.onWindow(this.next, horizon)
      this.next = horizon
    })
  }

  stop(): void {
    this.cancel?.()
    this.cancel = null
  }
}
