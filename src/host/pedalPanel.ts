// Host-side pedal mirror: live values of the shared FX chain (whoever
// turned a knob — the owner phone or the host UI) plus host controls. The
// panel re-renders on every state change (the host wiring calls render()
// on each pedal setParam and ownership change; the 250 ms poll is only the
// safety net) and skips a control the host user is currently dragging — a
// phone update must not yank the knob from under the host's finger.
// Each knob renders as an amp-style dial (same geometry as the phone,
// src/shared/pedal.ts); the range input stays in the DOM as the value
// holder — visually hidden, but still the one routing path into onSet.

import { PEDAL_KNOBS, formatPedalValue, knobAngle, knobDragValue, type PedalKnob } from '../shared/pedal.ts'

export interface PedalOwner {
  id: string
  name: string
}

export class PedalPanel {
  private readonly ownerEl: HTMLElement
  private readonly valueEls = new Map<string, HTMLElement>()
  private readonly inputs = new Map<string, HTMLInputElement>()
  private readonly indicators = new Map<string, HTMLElement>()
  private readonly buttons = new Map<string, HTMLButtonElement>()
  private readonly dragging = new Set<string>()
  /** The single live dial drag (host input is one mouse). */
  private drag: { knob: PedalKnob; input: HTMLInputElement; ind: HTMLElement; x0: number; y0: number; v0: number } | null =
    null

  constructor(
    private readonly root: HTMLElement,
    private readonly getOwner: () => PedalOwner | null,
    private readonly getValues: () => Readonly<Record<string, number>>,
    private readonly onSet: (id: string, v: number) => void,
  ) {
    this.ownerEl = document.createElement('div')
    this.ownerEl.className = 'pedal-owner'
    this.root.append(this.ownerEl)

    const rack = document.createElement('div')
    rack.className = 'pedal-knobs'
    this.root.append(rack)

    for (const knob of PEDAL_KNOBS) {
      const cell = document.createElement('div')
      cell.className = 'pedal-knob'
      const label = document.createElement('label')
      label.className = 'pedal-name'
      label.textContent = `${knob.label}:`
      cell.append(label)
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
        cell.append(btn)
      } else {
        const dial = document.createElement('div')
        dial.className = 'pedal-dial'
        const ind = document.createElement('div')
        ind.className = 'pedal-ind'
        dial.append(ind)
        this.indicators.set(knob.id, ind)
        dial.addEventListener('pointerdown', (e) => {
          this.dragging.add(knob.id)
          try {
            dial.setPointerCapture(e.pointerId)
          } catch {
            // pointer already gone — the drag simply ends on the next move
          }
          this.drag = {
            knob,
            input,
            ind,
            x0: e.clientX,
            y0: e.clientY,
            v0: this.getValues()[knob.id] ?? knob.default,
          }
        })
        dial.addEventListener('pointermove', (e) => {
          const d = this.drag
          if (!d || d.knob.id !== knob.id) return
          const v = knobDragValue(d.knob, d.v0, e.clientX - d.x0, e.clientY - d.y0)
          // the input is the router: assigning clamps to its min/max,
          // the input event runs the same onSet path as the phone-driven turn
          d.input.value = String(v)
          d.input.dispatchEvent(new Event('input'))
          d.ind.style.transform = `rotate(${knobAngle(d.knob, Number(d.input.value))}deg)`
        })
        cell.append(dial)

        // value holder + routing input (hidden, see the #pedal CSS in host.html)
        const input = document.createElement('input')
        input.type = 'range'
        input.min = String(knob.min)
        input.max = String(knob.max)
        input.step = String(knob.step ?? (knob.max - knob.min) / 100)
        input.dataset.knob = knob.id
        input.addEventListener('input', () => this.onSet(knob.id, Number(input.value)))
        this.inputs.set(knob.id, input)
        cell.append(input)
      }
      const value = document.createElement('span')
      value.className = 'pedal-v'
      value.dataset.knob = knob.id
      cell.append(value)
      this.valueEls.set(knob.id, value)
      rack.append(cell)
    }
    // pointer capture keeps the drag alive outside the dial — release ends it
    window.addEventListener('pointerup', this.endDrag)
    window.addEventListener('pointercancel', this.endDrag)
  }

  private readonly endDrag = (): void => {
    this.dragging.clear()
    this.drag = null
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
      const ind = this.indicators.get(knob.id)
      if (ind) ind.style.transform = `rotate(${knobAngle(knob, v)}deg)`
      const btn = this.buttons.get(knob.id)
      if (btn) btn.classList.toggle('on', v >= 0.5)
    }
  }
}
