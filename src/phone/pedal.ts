// Pedal phone UI: a shared FX unit — the player turns knobs (Drive, Tone,
// Delay, Reverb) and a Bypass footswitch; the whole jam's audio runs
// through the host-side chain. Unlike note instruments the HOST owns the
// state: knob turns go out as param messages (live updates on events
// while dragging, ONE commit on release over ctrl), the host pushes the
// authoritative state back (PedalMsg) and the knobs follow — except the
// one under the user's finger.

import type { ClientMsg, ParamMsg } from '../shared/protocol'
import { PEDAL_KNOBS, clampPedalValue, formatPedalValue, pedalKnob, type PedalKnob } from '../shared/pedal.ts'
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

/** Drag distance (px) for the knob's full value range — on either axis. */
const DRAG_PX = 250

/** Indicator sweep for a knob value: −135° at min, +135° at max — the
 *  classic amp-knob arc with the gap at the bottom. */
export function knobAngle(knob: PedalKnob, v: number): number {
  const t = (clampPedalValue(knob, v) - knob.min) / (knob.max - knob.min)
  return -135 + 270 * t
}

/** Value after a knob drag of dx/dy pixels: BOTH axes turn the knob —
 *  up and right increase, down and left decrease (whichever the thumb
 *  finds natural). Clamping happens in Pedal.turn like every other path. */
export function knobDragValue(knob: PedalKnob, v0: number, dx: number, dy: number): number {
  return v0 + ((dx - dy) / DRAG_PX) * (knob.max - knob.min)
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
    this.values[id] = clampPedalValue(knob, value)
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

/** Mounts the pedal onto the phone screen: one amp-style knob per effect
 * (rotating indicator, the value in the middle of the dial, drag either
 * axis to turn) and a footswitch for bypass. */
export function mountPedal(root: HTMLElement, io: InstrumentIO): MountedHandle {
  const pedal = new Pedal(io)

  const style = document.createElement('style')
  style.textContent = `
    .pedal { position: absolute; inset: 0; display: flex; flex-wrap: wrap;
      gap: 20px; justify-content: center; align-content: center;
      padding-top: 56px; z-index: 1; }
    .pedal-knob { width: 96px; text-align: center; touch-action: none;
      user-select: none; -webkit-user-select: none; }
    .pedal-dial { position: relative; width: 80px; height: 80px; margin: 0 auto;
      border-radius: 50%; border: 3px solid #0a0a0a;
      background: radial-gradient(circle at 35% 30%, #4d4d4d, #191919 65%);
      box-shadow: 0 4px 8px rgba(0,0,0,.55), inset 0 2px 3px rgba(255,255,255,.18); }
    .pedal-ind { position: absolute; left: 50%; top: 6px; width: 5px; height: 16px;
      margin-left: -2.5px; border-radius: 3px; background: #f5f5f5;
      transform-origin: 50% 34px; box-shadow: 0 0 2px #000; }
    .pedal-val { position: absolute; inset: 0; display: flex; align-items: center;
      justify-content: center; font-size: 11px; color: #bf8; padding-top: 10px;
      font-variant-numeric: tabular-nums; text-shadow: 0 1px 2px #000;
      pointer-events: none; }
    .pedal-name { font-size: 13px; color: #bbb; margin-top: 6px; }
    .pedal-switch { width: 84px; padding: 14px 0; font-size: 13px; color: #ddd;
      background: #262626; border: 1px solid #3a3a3a; border-radius: 10px; }
    .pedal-switch.on { color: #111; background: #e05d5d; border-color: #e05d5d; }
  `
  document.head.append(style)

  const ui = document.createElement('div')
  ui.className = 'pedal'
  root.append(ui)

  const inds = new Map<string, HTMLElement>()
  const vals = new Map<string, HTMLElement>()

  for (const knob of PEDAL_KNOBS) {
    if (knob.toggle) {
      const btn = document.createElement('button')
      btn.className = 'pedal-switch'
      btn.dataset.knob = knob.id
      btn.textContent = knob.label
      btn.addEventListener('click', () => {
        pedal.turn(knob.id, pedal.value(knob.id) >= 0.5 ? 0 : 1, true)
      })
      ui.append(btn)
    } else {
      const el = document.createElement('div')
      el.className = 'pedal-knob'
      el.dataset.knob = knob.id
      const dial = document.createElement('div')
      dial.className = 'pedal-dial'
      const ind = document.createElement('div')
      ind.className = 'pedal-ind'
      const val = document.createElement('div')
      val.className = 'pedal-val'
      dial.append(ind, val)
      const name = document.createElement('div')
      name.className = 'pedal-name'
      name.textContent = knob.label
      el.append(dial, name)
      inds.set(knob.id, ind)
      vals.set(knob.id, val)
      ui.append(el)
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
