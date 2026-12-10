// Instrumentation: pure logic, no DOM — testable from node.
//
// Clock domain: phone and host both use Date.now() (same epoch), so the
// only seam is the clock difference between devices. Cristian's
// algorithm over a ping/pong pair gives the offset:
//   offset = (t0 + t1)/2 − t_ping,  where (t1 − t0) is the RTT.
// A median of offsets over a sliding window swallows spikes.
//
// One-way delay of a message with t:  delay = t_host_recv − (t + offset).

import { median, Window } from '../shared/clock.ts'

/** p-quantile (0..1); linear interpolation between neighboring samples. */
export function quantile(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN
  const s = [...values].sort((a, b) => a - b)
  const pos = (s.length - 1) * p
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo)
}

export interface DelaySummary {
  n: number
  min: number
  med: number
  p95: number
  max: number
}

/** Per-client one-way delay stats: min/median/p95/max + sparkline. */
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
