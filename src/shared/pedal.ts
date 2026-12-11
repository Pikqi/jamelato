// The pedal's effect list — defined ONCE here: the phone knob UI
// (src/phone/pedal.ts), the host engine (src/host/pedal.ts) and the host
// mirror (src/host/pedalPanel.ts) all iterate it. Adding an effect is one
// entry here plus its Web Audio wiring in the engine — no UI edits.
// Knob values are absolute numbers carried in ParamMsg (`values` keyed by
// knob id); `bypass` is a 0/1 footswitch, not a drag knob. Registry order
// is chain order, and `group` is the effect stage the phone rows by.

export type PedalGroup = 'dirt' | 'mod' | 'delay' | 'reverb' | 'switch'

export const PEDAL_GROUPS: readonly { id: PedalGroup; label: string }[] = [
  { id: 'dirt', label: 'DIRT' },
  { id: 'mod', label: 'MOD' },
  { id: 'delay', label: 'DELAY' },
  { id: 'reverb', label: 'REVERB' },
  { id: 'switch', label: '' },
]

/** Tempo-synced delay divisions, in beats — the `time` knob's value is an
 *  index here (append-only: a stored index must keep its meaning). */
export const DELAY_DIVISIONS: readonly { beats: number; label: string }[] = [
  { beats: 0.25, label: '1/16' },
  { beats: 1 / 3, label: '1/8T' },
  { beats: 0.5, label: '1/8' },
  { beats: 0.75, label: '1/8.' },
  { beats: 1, label: '1/4' },
  { beats: 1.5, label: '1/4.' },
  { beats: 2, label: '1/2' },
]

/** Delay time in seconds for a `time` knob value at a BPM. */
export function delaySeconds(time: number, bpm: number): number {
  const i = Math.min(DELAY_DIVISIONS.length - 1, Math.max(0, Math.round(time)))
  return (DELAY_DIVISIONS[i].beats * 60) / bpm
}

/** The dial geometry/clamping contract — shared with the pad tone knobs. */
export interface DialKnob {
  id: string
  label: string
  min: number
  max: number
  default: number
  /** Rendered as an on/off footswitch instead of a turnable knob. */
  toggle?: boolean
  /** Stepped knob: values snap to integer multiples of `step`. */
  step?: number
  /** Value display; raw rounding when omitted. */
  format?: (v: number) => string
}

export interface PedalKnob extends DialKnob {
  group: PedalGroup
}

const pct = (v: number) => `${Math.round(v * 100)}%`
const hz = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} kHz` : `${Math.round(v)} Hz`)
const sec = (v: number) => `${v.toFixed(1)} s`
const division = (v: number) => DELAY_DIVISIONS[Math.round(v)]?.label ?? ''

export const PEDAL_KNOBS: readonly PedalKnob[] = [
  { id: 'drive', label: 'Drive', group: 'dirt', min: 0, max: 1, default: 0, format: pct },
  { id: 'crush', label: 'Crush', group: 'dirt', min: 0, max: 1, default: 0, format: pct },
  { id: 'tone', label: 'Tone', group: 'dirt', min: 200, max: 12000, default: 12000, format: hz },
  { id: 'chorus', label: 'Chorus', group: 'mod', min: 0, max: 1, default: 0, format: pct },
  { id: 'delay', label: 'Delay', group: 'delay', min: 0, max: 1, default: 0, format: pct },
  {
    id: 'time',
    label: 'Time',
    group: 'delay',
    min: 0,
    max: DELAY_DIVISIONS.length - 1,
    default: 2,
    step: 1,
    format: division,
  },
  { id: 'feedback', label: 'Feedback', group: 'delay', min: 0, max: 0.9, default: 0.35, format: pct },
  { id: 'reverb', label: 'Reverb', group: 'reverb', min: 0, max: 1, default: 0, format: pct },
  { id: 'size', label: 'Size', group: 'reverb', min: 0.4, max: 6, default: 1.8, step: 0.1, format: sec },
  { id: 'bypass', label: 'Bypass', group: 'switch', min: 0, max: 1, default: 0, toggle: true },
]

export function pedalKnob(id: string): PedalKnob | undefined {
  return PEDAL_KNOBS.find((k) => k.id === id)
}

/** Clamps to the knob range: ±Infinity to the range ends, NaN (no value at
 *  all) to the default; a stepped knob snaps to its step. */
export function clampPedalValue(knob: DialKnob, v: number): number {
  if (Number.isNaN(v)) return knob.default
  if (!Number.isFinite(v)) return v > 0 ? knob.max : knob.min
  const c = Math.min(knob.max, Math.max(knob.min, v))
  if (!knob.step) return c
  // toFixed strips the float noise of the snap (0.1 * 18 = 1.8000000000000003)
  return Number((Math.round(c / knob.step) * knob.step).toFixed(6))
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
export function formatPedalValue(knob: DialKnob, v: number): string {
  return knob.format ? knob.format(v) : String(Math.round(v))
}

/** Drag distance (px) for a knob's full value range — on either axis. */
const DRAG_PX = 250

/** Indicator sweep for a knob value: −135° at min, +135° at max — the
 *  classic amp-knob arc with the gap at the bottom. Shared by the phone
 *  knob UI and the host panel so both show the same dial. */
export function knobAngle(knob: DialKnob, v: number): number {
  const t = (clampPedalValue(knob, v) - knob.min) / (knob.max - knob.min)
  return -135 + 270 * t
}

/** Value after a knob drag of dx/dy pixels: BOTH axes turn the knob —
 *  up and right increase, down and left decrease (whichever the thumb
 *  finds natural). Clamping happens at the value's consumer. */
export function knobDragValue(knob: DialKnob, v0: number, dx: number, dy: number): number {
  return v0 + ((dx - dy) / DRAG_PX) * (knob.max - knob.min)
}
