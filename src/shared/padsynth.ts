// The XY pad's tone controls — defined ONCE here: the phone tone panel
// (src/phone/tone.ts) and the host pad engine (src/host/engine.ts) both
// iterate it, like the pedal's knob registry. Values are absolute numbers
// carried in ParamMsg (id 'tone', `values` keyed by knob id); the drag
// math is shared with the pedal knobs (src/shared/pedal.ts). Unlike the
// pedal the PLAYER owns this state: each pad player shapes their own
// synth, and the pad's snapshot re-declares it on every link-up.

import type { PedalKnob } from './pedal.ts'

/** Oscillator type by `wave` value — index into WAVE_OPTIONS. */
export const WAVE_OSC_TYPES: readonly string[] = ['sawtooth', 'square', 'triangle', 'sine']

export interface ToneKnob extends PedalKnob {
  /** drag: continuous knob; select: stepped options; toggle: 0/1 switch. */
  kind: 'drag' | 'select' | 'toggle'
  /** kind 'select' only: the stepped values with their UI labels. */
  options?: readonly { value: number; label: string }[]
}

const ms = (v: number) => `${Math.round(v * 1000)} ms`

export const PAD_TONE: readonly ToneKnob[] = [
  {
    id: 'wave',
    label: 'WAVE',
    kind: 'select',
    min: 0,
    max: 3,
    default: 0,
    options: [
      { value: 0, label: 'SAW' },
      { value: 1, label: 'SQR' },
      { value: 2, label: 'TRI' },
      { value: 3, label: 'SINE' },
    ],
  },
  {
    id: 'octaves',
    label: 'RANGE',
    kind: 'select',
    min: 1,
    max: 4,
    default: 2,
    options: [1, 2, 3, 4].map((o) => ({ value: o, label: `${o} OCT` })),
  },
  { id: 'scale', label: 'SCALE', kind: 'toggle', min: 0, max: 1, default: 0 },
  { id: 'detune', label: 'DETUNE', kind: 'drag', min: 0, max: 50, default: 0 },
  { id: 'resonance', label: 'RESO', kind: 'drag', min: 0.5, max: 20, default: 2 },
  { id: 'attack', label: 'ATTACK', kind: 'drag', min: 0.002, max: 1, default: 0.008, format: ms },
  { id: 'release', label: 'RELEASE', kind: 'drag', min: 0.02, max: 2, default: 0.18, format: ms },
]

export function padToneKnob(id: string): ToneKnob | undefined {
  return PAD_TONE.find((k) => k.id === id)
}

export type ToneState = Record<string, number>

export function defaultPadTone(): ToneState {
  const state: ToneState = {}
  for (const k of PAD_TONE) state[k.id] = k.default
  return state
}

/** Applies incoming `values` onto the state: only known knob ids, clamped —
 *  a hostile or buggy peer must not wedge the engine. */
export function applyToneValues(state: ToneState, values: Record<string, number>): void {
  for (const k of PAD_TONE) {
    const v = values[k.id]
    if (typeof v === 'number') {
      state[k.id] =
        k.kind === 'select'
          ? k.options?.find((o) => o.value === v)?.value ?? k.default
          : Math.min(k.max, Math.max(k.min, v))
    }
  }
}

/** The pad's x=0 pitch — A2. */
const TONE_BASE_HZ = 110

/** A minor pentatonic semitone offsets within an octave. */
const PENTATONIC = [0, 3, 5, 7, 10]

/** Snaps a frequency to the A minor pentatonic grid over `octaves`
 *  octaves from A2 — SCALE on turns the pad's continuous pitch into
 *  locked steps, so every player lands on consonant notes. */
export function quantizeFreq(freq: number, octaves: number): number {
  const span = Math.max(1, Math.round(octaves)) * 12
  const semi = Math.min(span, Math.max(0, 12 * Math.log2(freq / TONE_BASE_HZ)))
  let best = 0
  let bestD = Infinity
  for (let s = 0; s <= span; s++) {
    if (s % 12 !== 0 && !PENTATONIC.includes(s % 12)) continue
    const d = Math.abs(s - semi)
    if (d < bestD) {
      bestD = d
      best = s
    }
  }
  return TONE_BASE_HZ * 2 ** (best / 12)
}
