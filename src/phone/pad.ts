// XY pad logika (faza 1). Bez DOM-a — događaje joj predaje phone.ts, pa je
// testabilna iz čistog node-a. Jedan pointer (prst) = jedan note id.
//
// Tap-test režim (faza 4): cio ekran je jedan taster — down šalje note on,
// up šalje note off, move se ignoriše (prst ne svira, tapka uz metronom).
// Protokol se ne menja: i dalje je note on/off par sa preciznim t.

import type { NoteMsg } from '../shared/protocol'

export interface PadIO {
  send: (note: NoteMsg) => void
  /** Lokalni acknowledge — vibracija, ne čeka host. */
  vibrate?: () => void
  now?: () => number
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)

export class Pad {
  private readonly io: PadIO
  private readonly active = new Set<number>()
  private readonly now: () => number
  private tapMode_ = false

  constructor(io: PadIO) {
    this.io = io
    this.now = io.now ?? (() => Date.now())
  }

  isActive(pointerId: number): boolean {
    return this.active.has(pointerId)
  }

  get tapMode(): boolean {
    return this.tapMode_
  }

  setTapMode(on: boolean): void {
    this.tapMode_ = on
  }

  toggleTapMode(): boolean {
    this.tapMode_ = !this.tapMode_
    return this.tapMode_
  }

  down(pointerId: number, x: number, y: number): void {
    if (this.active.has(pointerId)) return
    this.active.add(pointerId)
    this.io.vibrate?.()
    // tap-test: fiksna visina/cutoff — poruka je i dalje note (PLAN.md),
    // host je tretira kao tap dok metronom radi
    const px = this.tapMode_ ? 0.5 : clamp01(x)
    const py = this.tapMode_ ? 0.5 : clamp01(y)
    this.io.send({ type: 'note', id: String(pointerId), on: true, x: px, y: py, t: this.now() })
  }

  /** Povlačenje prsta: poruka on:true sa novim x/y — host od toga pravi glajd. */
  move(pointerId: number, x: number, y: number): void {
    if (this.tapMode_ || !this.active.has(pointerId)) return
    this.io.send({ type: 'note', id: String(pointerId), on: true, x: clamp01(x), y: clamp01(y), t: this.now() })
  }

  up(pointerId: number): void {
    if (!this.active.delete(pointerId)) return
    this.io.send({ type: 'note', id: String(pointerId), on: false, t: this.now() })
  }
}
