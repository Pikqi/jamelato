// Instrumentation: pure logic, no DOM — testable from node.
//
// Clock domain: phone and host both use Date.now() (same epoch), so the
// only seam is the clock difference between devices. Cristian's
// algorithm over a ping/pong pair gives the offset:
//   offset = (t0 + t1)/2 − t_ping,  where (t1 − t0) is the RTT.
// A median of offsets over a sliding window swallows spikes.
//
// One-way delay of a message with t:  delay = t_host_recv − (t + offset).

export function median(values: readonly number[]): number {
  if (values.length === 0) return NaN
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** p-quantile (0..1); linear interpolation between neighboring samples. */
export function quantile(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN
  const s = [...values].sort((a, b) => a - b)
  const pos = (s.length - 1) * p
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo)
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

/** Estimator ofseta satova po klijentu (Cristian, mediana pre prozora). */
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

export interface DelaySummary {
  n: number
  min: number
  med: number
  p95: number
  max: number
}

/** One-way delay statistika po klijentu: min/mediana/p95/max + sparkline. */
export class DelayStats {
  private readonly win: Window
  private readonly spark: number[] = []
  private readonly sparkWins: number

  constructor(wins = 60, sparkWins = 60) {
    this.win = new Window(wins)
    this.sparkWins = sparkWins
  }

  /** delay in ms; if null (no offset yet), nothing is counted. */
  push(delay: number | null): void {
    if (delay === null || !Number.isFinite(delay)) return
    this.win.push(delay)
    this.spark.push(delay)
    if (this.spark.length > this.sparkWins) this.spark.shift()
  }

  get summary(): DelaySummary | null {
    const v = this.win.values
    if (v.length === 0) return null
    return {
      n: v.length,
      min: Math.min(...v),
      med: median(v),
      p95: quantile(v, 0.95),
      max: Math.max(...v),
    }
  }

  get sparkline(): readonly number[] {
    return this.spark
  }
}

/** SVG polyline putanja za sparkline (w×h px), normalizovana na max. */
export function sparklinePath(values: readonly number[], w = 160, h = 24): string {
  if (values.length < 2) return ''
  const max = Math.max(...values, 1)
  const min = Math.min(...values, 0)
  const span = max - min || 1
  const step = w / (values.length - 1)
  return values
    .map((v, i) => {
      const x = i * step
      const y = h - ((v - min) / span) * h
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join('')
}
