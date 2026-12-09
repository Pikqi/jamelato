// The pedal's effect list — defined ONCE here: the phone knob UI
// (src/phone/pedal.ts), the host engine (src/host/pedal.ts) and the host
// mirror (src/host/pedalPanel.ts) all iterate it. Adding an effect is one
// entry here plus its Web Audio wiring in the engine — no UI edits.
// Knob values are absolute numbers carried in ParamMsg (`values` keyed by
// knob id); `bypass` is a 0/1 footswitch, not a drag knob.

export interface PedalKnob {
  id: string
  label: string
  min: number
  max: number
  default: number
  /** Rendered as an on/off footswitch instead of a turnable knob. */
  toggle?: boolean
  /** Value display; raw rounding when omitted. */
  format?: (v: number) => string
}

const pct = (v: number) => `${Math.round(v * 100)}%`
const hz = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} kHz` : `${Math.round(v)} Hz`)

export const PEDAL_KNOBS: readonly PedalKnob[] = [
  { id: 'drive', label: 'Drive', min: 0, max: 1, default: 0, format: pct },
  { id: 'tone', label: 'Tone', min: 200, max: 12000, default: 12000, format: hz },
  { id: 'delay', label: 'Delay', min: 0, max: 1, default: 0, format: pct },
  { id: 'reverb', label: 'Reverb', min: 0, max: 1, default: 0, format: pct },
  { id: 'bypass', label: 'Bypass', min: 0, max: 1, default: 0, toggle: true },
]

export function pedalKnob(id: string): PedalKnob | undefined {
  return PEDAL_KNOBS.find((k) => k.id === id)
}

/** Clamps to the knob range: ±Infinity to the range ends, NaN (no value at
 *  all) to the default. */
export function clampPedalValue(knob: PedalKnob, v: number): number {
  if (Number.isNaN(v)) return knob.default
  if (!Number.isFinite(v)) return v > 0 ? knob.max : knob.min
  return Math.min(knob.max, Math.max(knob.min, v))
}

/** The pedal state — all knobs at their defaults. */
export function defaultPedalState(): Record<string, number> {
  const state: Record<string, number> = {}
  for (const k of PEDAL_KNOBS) state[k.id] = k.default
  return state
}

/** Applies an incoming `values` record onto the state: only known knob
 *  ids, clamped — a hostile or buggy peer must not wedge the engine. */
export function applyPedalValues(state: Record<string, number>, values: Record<string, number>): void {
  for (const k of PEDAL_KNOBS) {
    const v = values[k.id]
    if (typeof v === 'number') state[k.id] = clampPedalValue(k, v)
  }
}

/** Text a UI shows for a knob value. */
export function formatPedalValue(knob: PedalKnob, v: number): string {
  return knob.format ? knob.format(v) : String(Math.round(v))
}

/** Drag distance (px) for a knob's full value range — on either axis. */
const DRAG_PX = 250

/** Indicator sweep for a knob value: −135° at min, +135° at max — the
 *  classic amp-knob arc with the gap at the bottom. Shared by the phone
 *  knob UI and the host panel so both show the same dial. */
export function knobAngle(knob: PedalKnob, v: number): number {
  const t = (clampPedalValue(knob, v) - knob.min) / (knob.max - knob.min)
  return -135 + 270 * t
}

/** Value after a knob drag of dx/dy pixels: BOTH axes turn the knob —
 *  up and right increase, down and left decrease (whichever the thumb
 *  finds natural). Clamping happens at the value's consumer. */
export function knobDragValue(knob: PedalKnob, v0: number, dx: number, dy: number): number {
  return v0 + ((dx - dy) / DRAG_PX) * (knob.max - knob.min)
}
