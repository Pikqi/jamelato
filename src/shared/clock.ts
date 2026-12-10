// Cristian clock offset, shared by the host (per-player dashboard) and the
// phone (the tempo grid is evaluated at now − offset). A median over a
// sliding window swallows the asymmetric-WiFi spike a single ping/pong
// pair would turn into a shifted grid.

export function median(values: readonly number[]): number {
  if (values.length === 0) return NaN
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** Sliding window of numbers, last `wins` entries. */
export class Window {
  private readonly buf: number[] = []
  private readonly wins: number

  constructor(wins: number) {
    this.wins = wins
  }

  push(v: number): void {
    this.buf.push(v)
    if (this.buf.length > this.wins) this.buf.shift()
  }

  get values(): readonly number[] {
    return this.buf
  }
}

/** Per-client clock offset estimator (Cristian, median over a window). */
export class OffsetEstimator {
  private readonly win: Window
  private lastRtt = NaN

  constructor(wins = 20) {
    this.win = new Window(wins)
  }

  /** Feed a ping/pong pair; returns the current offset median. */
  observe(tPing: number, t0: number, t1: number): number {
    this.lastRtt = t1 - t0
    this.win.push((t0 + t1) / 2 - tPing)
    return this.offset
  }

  get offset(): number {
    return median(this.win.values)
  }

  get rttMs(): number {
    return this.lastRtt
  }

  get ready(): boolean {
    return this.win.values.length > 0
  }
}

