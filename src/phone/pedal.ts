// Pedal phone UI: a shared FX unit — the player turns knobs (grouped by
// effect stage, src/shared/pedal.ts) and a Bypass footswitch; the whole jam's audio runs
// through the host-side chain. Unlike note instruments the HOST owns the
// state: knob turns go out as param messages (live updates on events
// while dragging, ONE commit on release over ctrl), the host pushes the
// authoritative state back (PedalMsg) and the knobs follow — except the
// one under the user's finger.

import type { ClientMsg, ParamMsg } from '../shared/protocol'
import { PEDAL_GROUPS, PEDAL_KNOBS, clampPedalValue, formatPedalValue, knobAngle, knobDragValue, pedalKnob } from '../shared/pedal.ts'
import type { InstrumentIO, MountedHandle } from './instruments'

export interface PedalIO {
  send: (msg: ParamMsg) => void
  /** Local acknowledge — vibration, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
  /** Page-level monotonic counter, shared across instrument switches
   *  (the host orders a late live update against the commit by seq). */
  nextSeq?: () => number
}

export class Pedal {
  private readonly io: PedalIO
  private readonly values: Record<string, number> = {}
  private readonly dragging = new Set<string>()
  private seqCounter = 0
  private readonly now: () => number
  /** Set by mount() — repaints the knobs after every state change. */
  onRender: (() => void) | null = null

  constructor(io: PedalIO) {
    this.io = io
    for (const k of PEDAL_KNOBS) this.values[k.id] = k.default
    this.now = io.now ?? (() => Date.now())
  }

  private nextSeq(): number {
    return this.io.nextSeq?.() ?? ++this.seqCounter
  }

  value(id: string): number {
    return this.values[id]
  }

  isDragging(id: string): boolean {
    return this.dragging.has(id)
  }

  /** A knob turn: live updates while the finger moves (unordered events
   *  channel — a lost one is corrected by the next move), one commit on
   *  release (ctrl — the final value must not get lost). */
  turn(id: string, value: number, commit: boolean): void {
    const knob = pedalKnob(id)
    if (!knob) return
    if (commit) this.dragging.delete(id)
    const v = clampPedalValue(knob, value)
    // a stepped knob holds its value over most of a drag — no repeat sends
    if (!commit && v === this.values[id]) return
    this.values[id] = v
    this.io.send({
      type: 'param',
      id: 'pedal',
      values: { [id]: this.values[id] },
      t: this.now(),
      seq: this.nextSeq(),
      commit,
    })
    this.onRender?.()
  }

  dragStart(id: string): void {
    if (pedalKnob(id)) this.dragging.add(id)
  }

  /** Host state push: apply every knob except one mid-drag — a value from
   *  the network must not yank the knob from under the user's finger. */
  applyRemote(values: Record<string, number>): void {
    for (const k of PEDAL_KNOBS) {
      if (this.dragging.has(k.id)) continue
      const v = values[k.id]
      if (typeof v === 'number') this.values[k.id] = clampPedalValue(k, v)
    }
    this.onRender?.()
  }

  /** An FX unit holds no voices — nothing for the held heartbeat. */
  activeIds(): string[] {
    return []
  }

  /** Empty BY DESIGN: the usual rule is that a stateful instrument
   *  re-declares its state on link-up, but here the HOST owns the pedal
   *  state — a reconnecting phone must not overwrite host (or other
   *  players') values with stale ones. The host re-declares instead
   *  (PedalMsg with hello). */
  snapshot(): ClientMsg[] {
    return []
  }
}

/** Mounts the pedal onto the phone screen: one labeled box per effect
 * stage holding its amp-style knobs (rotating indicator, the value in the
 * middle of the dial, drag either axis to turn), and a bypass footswitch. */
export function mountPedal(root: HTMLElement, io: InstrumentIO): MountedHandle {
  const pedal = new Pedal(io)

  const style = document.createElement('style')
  style.textContent = `
    .pedal { position: absolute; inset: 0; display: flex; flex-wrap: wrap;
      gap: 10px; justify-content: center; align-content: center; overflow-y: auto;
      padding: var(--header-h) var(--edge) var(--edge); z-index: 1; }
    .pedal-stage { display: flex; gap: 8px; padding: 18px 8px 8px; position: relative;
      border: 1px solid var(--border); border-radius: var(--radius); }
    .pedal-stage-name { position: absolute; top: 4px; left: 8px;
      font-size: var(--fs-xs); color: var(--accent); letter-spacing: .1em; }
    .pedal-knob { width: 68px; text-align: center; touch-action: none;
      user-select: none; -webkit-user-select: none; }
    .pedal .dial { --size: 62px; }
    .pedal-switch { width: 84px; height: 56px; align-self: center; }
    .pedal-switch.on { --accent: var(--danger); }
  `
  document.head.append(style)

  const ui = document.createElement('div')
  ui.className = 'pedal accent-pedal'
  root.append(ui)

  const inds = new Map<string, HTMLElement>()
  const vals = new Map<string, HTMLElement>()

  const stages = new Map<string, HTMLElement>()
  for (const g of PEDAL_GROUPS) {
    if (!g.label) continue
    const stage = document.createElement('div')
    stage.className = 'pedal-stage'
    stage.dataset.stage = g.id
    const name = document.createElement('div')
    name.className = 'pedal-stage-name'
    name.textContent = g.label
    stage.append(name)
    stages.set(g.id, stage)
    ui.append(stage)
  }

  for (const knob of PEDAL_KNOBS) {
    const parent = stages.get(knob.group) ?? ui
    if (knob.toggle) {
      const btn = document.createElement('button')
      btn.className = 'ctl pedal-switch'
      btn.dataset.knob = knob.id
      btn.textContent = knob.label
      btn.addEventListener('click', () => {
        pedal.turn(knob.id, pedal.value(knob.id) >= 0.5 ? 0 : 1, true)
      })
      parent.append(btn)
    } else {
      const el = document.createElement('div')
      el.className = 'pedal-knob'
      el.dataset.knob = knob.id
      const dial = document.createElement('div')
      dial.className = 'dial pedal-dial'
      const ind = document.createElement('div')
      ind.className = 'dial-ind pedal-ind'
      const val = document.createElement('div')
      val.className = 'dial-val pedal-val'
      dial.append(ind, val)
      const name = document.createElement('div')
      name.className = 'dial-name pedal-name'
      name.textContent = knob.label
      el.append(dial, name)
      inds.set(knob.id, ind)
      vals.set(knob.id, val)
      parent.append(el)
    }
  }

  const render = () => {
    for (const knob of PEDAL_KNOBS) {
      const v = pedal.value(knob.id)
      const el = ui.querySelector<HTMLElement>(`[data-knob="${knob.id}"]`)
      if (!el) continue
      if (knob.toggle) {
        el.classList.toggle('on', v >= 0.5)
      } else {
        const ind = inds.get(knob.id)
        if (ind) ind.style.transform = `rotate(${knobAngle(knob, v)}deg)`
        const val = vals.get(knob.id)
        if (val) val.textContent = formatPedalValue(knob, v)
      }
    }
  }
  pedal.onRender = render

  // one pointer per knob, several knobs may turn at once (multi-touch)
  const drags = new Map<number, { id: string; x0: number; y0: number; v0: number }>()
  const down = (e: PointerEvent) => {
    const knobEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-knob]')
    if (!knobEl || knobEl.classList.contains('pedal-switch')) return
    const knob = pedalKnob(knobEl.dataset.knob ?? '')
    if (!knob) return
    e.preventDefault()
    try {
      knobEl.setPointerCapture(e.pointerId)
    } catch {
      // pointer already gone — irrelevant
    }
    pedal.dragStart(knob.id)
    drags.set(e.pointerId, { id: knob.id, x0: e.clientX, y0: e.clientY, v0: pedal.value(knob.id) })
    io.vibrate?.()
  }
  const move = (e: PointerEvent) => {
    const d = drags.get(e.pointerId)
    if (!d) return
    const knob = pedalKnob(d.id)!
    pedal.turn(d.id, knobDragValue(knob, d.v0, e.clientX - d.x0, e.clientY - d.y0), false)
  }
  const release = (e: PointerEvent) => {
    const d = drags.get(e.pointerId)
    if (!d) return
    drags.delete(e.pointerId)
    pedal.turn(d.id, pedal.value(d.id), true)
  }

  root.addEventListener('pointerdown', down)
  root.addEventListener('pointermove', move)
  root.addEventListener('pointerup', release)
  root.addEventListener('pointercancel', release)
  render()

  return {
    instance: pedal,
    destroy() {
      pedal.onRender = null
      root.removeEventListener('pointerdown', down)
      root.removeEventListener('pointermove', move)
      root.removeEventListener('pointerup', release)
      root.removeEventListener('pointercancel', release)
      style.remove()
      ui.remove()
    },
  }
}
