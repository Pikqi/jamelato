// Tap test statistics: pure logic, no DOM — testable from node.
// For every note-on while the metronome runs, the host computes the tap
// error against the nearest beat on the wall clock (phone t mapped onto
// the host clock with Cristian's offset), folded into ±interval/2.

import { median, quantile } from './stats.ts'

/**
 * Tap error against the nearest beat in ms, folded into
 * (−interval/2, interval/2]. beat0WallMs is the first beat on the wall
 * clock; the rest are at beat0WallMs + i·intervalMs.
 */
export function tapError(tapWallMs: number, beat0WallMs: number, intervalMs: number): number {
  const phase = (tapWallMs - beat0WallMs) % intervalMs
  const folded = phase < 0 ? phase + intervalMs : phase
  return folded > intervalMs / 2 ? folded - intervalMs : folded
}

export interface TapSummary {
  n: number
  /** Median of the signed error (ms) — a constant shift (e.g. sound card
   *  output latency) shows up here. */
  med: number
  /** p95 of the absolute error (ms) — "how bad the worst is". */
  p95abs: number
}

/** Per-client error distribution: sliding window + histogram bins. */
export class TapStats {
  private readonly errors: number[] = []
  private readonly wins: number

  constructor(wins = 200) {
    this.wins = wins
  }

  /** Error in ms; null/non-finite is ignored (no offset yet etc.). */
  push(err: number | null): void {
    if (err === null || !Number.isFinite(err)) return
    this.errors.push(err)
    if (this.errors.length > this.wins) this.errors.shift()
  }

  get values(): readonly number[] {
    return this.errors
  }

  get summary(): TapSummary | null {
    if (this.errors.length === 0) return null
    const abs = this.errors.map(Math.abs)
    return {
      n: this.errors.length,
      med: median(this.errors),
      p95abs: quantile(abs, 0.95),
    }
  }
}

export interface TapHistogram {
  /** Taps per bin, from `from` (inclusive) in `bucketMs` steps. */
  bins: number[]
  from: number
  bucketMs: number
  /** Total samples in the histogram (can be < values.length if some fall
   *  out of range — ±the interval range is enough here). */
  count: number
}

/**
 * Error histogram: ±halfRangeMs around zero, buckets of bucketMs.
 * Default ±300 ms / 25 ms = 24 bins (half the interval at 100 BPM).
 */
export function tapHistogram(
  values: readonly number[],
  bucketMs = 25,
  halfRangeMs = 300,
): TapHistogram {
  const n = Math.ceil((halfRangeMs * 2) / bucketMs)
  const bins = new Array<number>(n).fill(0)
  let count = 0
  for (const v of values) {
    if (!Number.isFinite(v)) continue
    const idx = Math.floor((v + halfRangeMs) / bucketMs)
    if (idx < 0 || idx >= n) continue
    bins[idx]++
    count++
  }
  return { bins, from: -halfRangeMs, bucketMs, count }
}
