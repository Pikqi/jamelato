// A mixer strip: vertical volume fader + one vertical fader per EQ band,
// each with a label and a value readout; double-click resets a fader to
// its default. Built once and
// reused (the dashboard rebuilds its cards every 250 ms and re-appends the
// same strip); update() skips the slider under the pointer so a refresh
// never yanks it from the user's hand.

import {
  EQ_BANDS,
  EQ_MAX_DB,
  VOLUME_DEFAULT,
  VOLUME_MAX,
  formatDb,
  formatVolume,
  type Eq,
  type EqBand,
} from './mix.ts'

export interface MixStripHandlers {
  onVolume: (v: number) => void
  onEq: (band: EqBand, db: number) => void
}

interface Slider {
  input: HTMLInputElement
  value: HTMLElement
  format: (v: number) => string
}

export class MixStrip {
  readonly el: HTMLElement
  private readonly sliders = new Map<'volume' | EqBand, Slider>()
  private held: HTMLInputElement | null = null

  constructor(handlers: MixStripHandlers) {
    this.el = document.createElement('div')
    this.el.className = 'mixstrip'
    this.add('volume', 'Vol', 0, VOLUME_MAX, 0.01, VOLUME_DEFAULT, formatVolume, handlers.onVolume)
    for (const b of EQ_BANDS) {
      this.add(b.id, b.label, -EQ_MAX_DB, EQ_MAX_DB, 0.5, 0, formatDb, (v) => handlers.onEq(b.id, v))
    }
    window.addEventListener('pointerup', this.release)
    window.addEventListener('pointercancel', this.release)
  }

  private readonly release = (): void => {
    this.held = null
  }

  destroy(): void {
    window.removeEventListener('pointerup', this.release)
    window.removeEventListener('pointercancel', this.release)
  }

  /** True while the user holds one of the sliders. */
  get dragging(): boolean {
    return this.held !== null
  }

  update(volume: number, eq: Eq): void {
    this.set('volume', volume)
    for (const b of EQ_BANDS) this.set(b.id, eq[b.id])
  }

  private set(key: 'volume' | EqBand, v: number): void {
    const s = this.sliders.get(key)!
    if (s.input !== this.held) s.input.value = String(v)
    s.value.textContent = s.format(Number(s.input.value))
  }

  private add(
    key: 'volume' | EqBand,
    label: string,
    min: number,
    max: number,
    step: number,
    def: number,
    format: (v: number) => string,
    onSet: (v: number) => void,
  ): void {
    const name = document.createElement('label')
    name.className = 'mixname'
    name.textContent = label
    const input = document.createElement('input')
    input.type = 'range'
    input.min = String(min)
    input.max = String(max)
    input.step = String(step)
    input.value = String(def)
    input.dataset.mix = key
    input.setAttribute('aria-label', label)
    const value = document.createElement('span')
    value.className = 'mixval'
    value.dataset.mix = key
    value.textContent = format(def)
    const commit = () => {
      const v = Number(input.value)
      value.textContent = format(v)
      onSet(v)
    }
    input.addEventListener('input', commit)
    input.addEventListener('pointerdown', () => (this.held = input))
    input.addEventListener('dblclick', () => {
      input.value = String(def)
      commit()
    })
    this.sliders.set(key, { input, value, format })
    const col = document.createElement('div')
    col.className = `mixch mix-${key}`
    col.append(name, input, value)
    this.el.append(col)
  }
}
