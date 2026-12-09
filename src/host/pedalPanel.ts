// Host-side pedal mirror: live values of the shared FX chain (whoever
// turned a knob — the owner phone or the host UI) plus host controls. The
// panel re-renders on every state change (the host wiring calls render()
// on each pedal setParam and ownership change; the 250 ms poll is only the
// safety net) and skips a control the host user is currently dragging — a
// phone update must not yank the slider from under the host's finger.

import { PEDAL_KNOBS, formatPedalValue } from '../shared/pedal.ts'

export interface PedalOwner {
  id: string
  name: string
}

export class PedalPanel {
  private readonly ownerEl: HTMLElement
  private readonly valueEls = new Map<string, HTMLElement>()
  private readonly inputs = new Map<string, HTMLInputElement>()
  private readonly buttons = new Map<string, HTMLButtonElement>()
  private readonly dragging = new Set<string>()

  constructor(
    private readonly root: HTMLElement,
    private readonly getOwner: () => PedalOwner | null,
    private readonly getValues: () => Readonly<Record<string, number>>,
    private readonly onSet: (id: string, v: number) => void,
  ) {
    this.ownerEl = document.createElement('div')
    this.ownerEl.className = 'pedal-owner'
    this.root.append(this.ownerEl)

    for (const knob of PEDAL_KNOBS) {
      const row = document.createElement('div')
      row.className = 'pedal-row'
      const label = document.createElement('label')
      label.textContent = `${knob.label}:`
      row.append(label)
      if (knob.toggle) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'pbtn pedal-bypass'
        btn.textContent = 'Bypass'
        btn.addEventListener('click', () => {
          const v = (this.getValues()[knob.id] ?? 0) >= 0.5 ? 0 : 1
          this.onSet(knob.id, v)
          this.render()
        })
        this.buttons.set(knob.id, btn)
        row.append(btn)
      } else {
        const input = document.createElement('input')
        input.type = 'range'
        input.min = String(knob.min)
        input.max = String(knob.max)
        input.step = String((knob.max - knob.min) / 100)
        input.dataset.knob = knob.id
        input.addEventListener('input', () => this.onSet(knob.id, Number(input.value)))
        input.addEventListener('pointerdown', () => this.dragging.add(knob.id))
        this.inputs.set(knob.id, input)
        row.append(input)
      }
      const value = document.createElement('span')
      value.className = 'pedal-v'
      value.dataset.knob = knob.id
      row.append(value)
      this.valueEls.set(knob.id, value)
      this.root.append(row)
    }
    // pointer capture keeps the drag alive outside the input — release ends it
    window.addEventListener('pointerup', this.endDrag)
    window.addEventListener('pointercancel', this.endDrag)
  }

  private readonly endDrag = (): void => {
    this.dragging.clear()
  }

  render(): void {
    const owner = this.getOwner()
    this.ownerEl.textContent = owner ? `pedal: ${owner.id} — ${owner.name}` : 'pedal: free'
    const values = this.getValues()
    for (const knob of PEDAL_KNOBS) {
      const v = values[knob.id] ?? knob.default
      const valueEl = this.valueEls.get(knob.id)
      if (valueEl) {
        valueEl.textContent = knob.toggle ? (v >= 0.5 ? 'bypassed' : 'engaged') : formatPedalValue(knob, v)
      }
      if (this.dragging.has(knob.id)) continue
      const input = this.inputs.get(knob.id)
      if (input) input.value = String(v)
      const btn = this.buttons.get(knob.id)
      if (btn) btn.classList.toggle('on', v >= 0.5)
    }
  }
}
