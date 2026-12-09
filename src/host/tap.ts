// Tap-test statistika (faza 4), čista logika bez DOM-a — testabilna iz
// node-a. Host za svaki note-on dok metronom radi računa grešku tapa
// protiv najbližeg beat-a na zidnom satu (telefonsko t prebačeno na host
// sat Cristianovim ofsetom), presavijenu u ±interval/2.

import { median, quantile } from './stats.ts'

/**
 * Greška tapa protiv najbližeg beat-a u ms, presavijena u
 * (−interval/2, interval/2]. beat0WallMs je prvi beat na zidnom satu,
 * ostali su na beat0WallMs + i·intervalMs.
 */
export function tapError(tapWallMs: number, beat0WallMs: number, intervalMs: number): number {
  const phase = (tapWallMs - beat0WallMs) % intervalMs
  const folded = phase < 0 ? phase + intervalMs : phase
  return folded > intervalMs / 2 ? folded - intervalMs : folded
}

export interface TapSummary {
  n: number
  /** Mediana potpisane greške (ms) — konstantan šift (npr. izlazna
   *  latencija zvučne kartice) se vidi ovde. */
  med: number
  /** p95 apsolutne greške (ms) — "koliko najgore kasni". */
  p95abs: number
}

/** Raspodela greške po klijentu: klizni prozor + histogram po klasicama. */
export class TapStats {
  private readonly errors: number[] = []
  private readonly wins: number

  constructor(wins = 200) {
    this.wins = wins
  }

  /** Greška u ms; null/ne-konačno se ignoriše (nema još ofseta itd.). */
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
  /** Broj tapova po klasi, od `from` (uključivo) u koracima `bucketMs`. */
  bins: number[]
  from: number
  bucketMs: number
  /** Ukupno uzoraka u histogramu (može biti < values.length ako neko
   *  padne van opsega — za POC je ±raspon intervala dovoljan). */
  count: number
}

/**
 * Histogram grešaka: ±halfRangeMs oko nule, klase po bucketMs.
 * Podrazumevano ±300 ms / 25 ms = 24 klase (pola intervala na 100 BPM).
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
