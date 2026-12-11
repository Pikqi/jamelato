// The XY pad's tone controls — defined ONCE here: the phone tone panel
// (src/phone/tone.ts) and the host pad engine (src/host/engine.ts) both
// iterate it, like the pedal's knob registry. Values are absolute numbers
// carried in ParamMsg (id 'tone', `values` keyed by knob id); the drag
// math is shared with the pedal knobs (src/shared/pedal.ts). Unlike the
// pedal the PLAYER owns this state: each pad player shapes their own
// synth, and the pad's snapshot re-declares it on every link-up.

import { clampPedalValue, type DialKnob } from './pedal.ts'

/** Oscillator type by `wave` value — index into WAVE_OPTIONS. */
export const WAVE_OSC_TYPES: readonly string[] = ['sawtooth', 'square', 'triangle', 'sine']

/** Panel pages — the phone shows one group at a time. */
export type ToneGroup = 'osc' | 'filter' | 'env' | 'lfo'

export const TONE_GROUPS: readonly { id: ToneGroup; label: string }[] = [
  { id: 'osc', label: 'OSC' },
  { id: 'filter', label: 'FILTER' },
  { id: 'env', label: 'ENV' },
  { id: 'lfo', label: 'LFO' },
]

export interface ToneKnob extends DialKnob {
  /** drag: continuous knob; select: stepped options; toggle: 0/1 switch. */
  kind: 'drag' | 'select' | 'toggle'
  /** The panel page (a `SynthSpec.groups` id). */
  group: string
  /** kind 'select' only: the stepped values with their UI labels. */
  options?: readonly { value: number; label: string }[]
}

/** What the pad's vertical axis drives (`yAxis` values). While Y owns a
 *  parameter, Y replaces that parameter's knob for the player's voices. */
export const Y_AXIS = {
  cutoff: 0,
  resonance: 1,
  lfo: 2,
  volume: 3,
  env: 4,
} as const

/** LFO target (`lfoTarget` values). */
export const LFO_TARGET = { pitch: 0, filter: 1, amp: 2 } as const

const ms = (v: number) => `${Math.round(v * 1000)} ms`
const pct = (v: number) => `${Math.round(v * 100)}%`
const hz = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} kHz` : `${Math.round(v)} Hz`)

export const PAD_TONE: readonly ToneKnob[] = [
  {
    id: 'wave',
    label: 'WAVE',
    kind: 'select',
    group: 'osc',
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
    group: 'osc',
    min: 1,
    max: 4,
    default: 2,
    options: [1, 2, 3, 4].map((o) => ({ value: o, label: `${o} OCT` })),
  },
  { id: 'scale', label: 'SCALE', kind: 'toggle', group: 'osc', min: 0, max: 1, default: 0 },
  { id: 'detune', label: 'DETUNE', kind: 'drag', group: 'osc', min: 0, max: 50, default: 0 },
  // pitch glide time constant between finger positions
  { id: 'glide', label: 'GLIDE', kind: 'drag', group: 'osc', min: 0.005, max: 1, default: 0.03, format: ms },
  {
    id: 'yAxis',
    label: 'Y AXIS',
    kind: 'select',
    group: 'filter',
    min: 0,
    max: 4,
    default: Y_AXIS.cutoff,
    options: [
      { value: Y_AXIS.cutoff, label: 'Y: CUTOFF' },
      { value: Y_AXIS.resonance, label: 'Y: RESO' },
      { value: Y_AXIS.lfo, label: 'Y: LFO' },
      { value: Y_AXIS.volume, label: 'Y: VOLUME' },
      { value: Y_AXIS.env, label: 'Y: ENV' },
    ],
  },
  // the filter cutoff when Y does not drive it
  { id: 'cutoff', label: 'CUTOFF', kind: 'drag', group: 'filter', min: 200, max: 8000, default: 2000, format: hz },
  { id: 'resonance', label: 'RESO', kind: 'drag', group: 'filter', min: 0.5, max: 20, default: 2 },
  // filter envelope: how far each note-on sweeps the cutoff up, and how fast it falls back
  { id: 'envAmt', label: 'ENV AMT', kind: 'drag', group: 'filter', min: 0, max: 1, default: 0, format: pct },
  { id: 'envDecay', label: 'ENV DEC', kind: 'drag', group: 'filter', min: 0.02, max: 2, default: 0.3, format: ms },
  { id: 'attack', label: 'ATTACK', kind: 'drag', group: 'env', min: 0.002, max: 1, default: 0.008, format: ms },
  { id: 'decay', label: 'DECAY', kind: 'drag', group: 'env', min: 0.02, max: 2, default: 0.15, format: ms },
  { id: 'sustain', label: 'SUSTAIN', kind: 'drag', group: 'env', min: 0, max: 1, default: 0.6, format: pct },
  { id: 'release', label: 'RELEASE', kind: 'drag', group: 'env', min: 0.02, max: 2, default: 0.18, format: ms },
  {
    id: 'lfoTarget',
    label: 'TARGET',
    kind: 'select',
    group: 'lfo',
    min: 0,
    max: 2,
    default: LFO_TARGET.filter,
    options: [
      { value: LFO_TARGET.pitch, label: 'PITCH' },
      { value: LFO_TARGET.filter, label: 'FILTER' },
      { value: LFO_TARGET.amp, label: 'VOLUME' },
    ],
  },
  {
    // cycles per bar on the shared tempo grid — the wobble stays in time
    id: 'lfoRate',
    label: 'RATE',
    kind: 'select',
    group: 'lfo',
    min: 1,
    max: 24,
    default: 4,
    options: [
      { value: 1, label: '1/1' },
      { value: 2, label: '1/2' },
      { value: 4, label: '1/4' },
      { value: 6, label: '1/4T' },
      { value: 8, label: '1/8' },
      { value: 12, label: '1/8T' },
      { value: 16, label: '1/16' },
      { value: 24, label: '1/16T' },
    ],
  },
  { id: 'lfoDepth', label: 'DEPTH', kind: 'drag', group: 'lfo', min: 0, max: 1, default: 0, format: pct },
]

/** The knob Y replaces under each `yAxis` mode (volume has no knob). */
export const Y_AXIS_KNOB: Record<number, string | undefined> = {
  [Y_AXIS.cutoff]: 'cutoff',
  [Y_AXIS.resonance]: 'resonance',
  [Y_AXIS.lfo]: 'lfoDepth',
  [Y_AXIS.env]: 'envAmt',
}

export interface TonePreset {
  id: string
  label: string
  /** Applied over the defaults — a preset always yields a complete state. */
  values: Partial<ToneState>
}

export const PAD_PRESETS: readonly TonePreset[] = [
  { id: 'init', label: 'INIT', values: {} },
  {
    id: 'pluck',
    label: 'PLUCK',
    values: { wave: 0, attack: 0.003, decay: 0.25, sustain: 0, release: 0.3, envAmt: 0.7, envDecay: 0.2, resonance: 6, glide: 0.01 },
  },
  {
    id: 'lead',
    label: 'LEAD',
    values: { wave: 1, detune: 12, scale: 1, attack: 0.005, decay: 0.2, sustain: 0.8, release: 0.15, glide: 0.12, lfoTarget: LFO_TARGET.pitch, lfoRate: 24, lfoDepth: 0.15 },
  },
  {
    id: 'pad',
    label: 'PAD',
    values: { wave: 0, detune: 30, attack: 0.6, decay: 0.5, sustain: 0.9, release: 1.5, resonance: 1, glide: 0.2, lfoTarget: LFO_TARGET.filter, lfoRate: 1, lfoDepth: 0.3 },
  },
  {
    id: 'wobble',
    label: 'WOBBLE',
    values: { wave: 0, octaves: 1, resonance: 12, cutoff: 600, yAxis: Y_AXIS.lfo, lfoTarget: LFO_TARGET.filter, lfoRate: 8, lfoDepth: 0.8, sustain: 0.9 },
  },
  {
    id: 'keys',
    label: 'KEYS',
    values: { wave: 2, scale: 1, attack: 0.005, decay: 0.6, sustain: 0.3, release: 0.4, yAxis: Y_AXIS.volume, cutoff: 4000, lfoTarget: LFO_TARGET.amp, lfoRate: 8, lfoDepth: 0.3 },
  },
]

/** A player-owned synth's tone controls: the knob registry, its panel
 *  pages and presets, and the `param` id the phone sends them under. The
 *  phone panel (src/phone/tone.ts) is built from it — the pad and the
 *  piano (src/shared/pianosynth.ts) each declare one. */
export interface SynthSpec {
  paramId: string
  knobs: readonly ToneKnob[]
  groups: readonly { id: string; label: string }[]
  presets: readonly TonePreset[]
  /** The instrument's accent class for the panel. */
  accent: string
  /** The knob a play-area axis drives in place of its dial, if any. */
  axisKnob?: (values: ToneState) => string | undefined
}

export const PAD_SYNTH: SynthSpec = {
  paramId: 'tone',
  knobs: PAD_TONE,
  groups: TONE_GROUPS,
  presets: PAD_PRESETS,
  accent: 'accent-pad',
  axisKnob: (values) => Y_AXIS_KNOB[values.yAxis],
}

/** A preset's complete tone state (defaults + the preset's values). */
export function presetTone(id: string, spec: SynthSpec = PAD_SYNTH): ToneState | undefined {
  const p = spec.presets.find((x) => x.id === id)
  if (!p) return undefined
  const state = defaultTone(spec.knobs)
  applyToneValues(state, p.values as Record<string, number>, spec.knobs)
  return state
}

export function padToneKnob(id: string): ToneKnob | undefined {
  return PAD_TONE.find((k) => k.id === id)
}

export type ToneState = Record<string, number>

export function defaultTone(knobs: readonly ToneKnob[]): ToneState {
  const state: ToneState = {}
  for (const k of knobs) state[k.id] = k.default
  return state
}

export function defaultPadTone(): ToneState {
  return defaultTone(PAD_TONE)
}

/** Applies incoming `values` onto the state: only known knob ids, clamped
 *  (and snapped to `step`) — a hostile or buggy peer must not wedge the
 *  engine. */
export function applyToneValues(state: ToneState, values: Record<string, number>, knobs: readonly ToneKnob[] = PAD_TONE): void {
  for (const k of knobs) {
    const v = values[k.id]
    if (typeof v === 'number') {
      state[k.id] =
        k.kind === 'select'
          ? k.options?.find((o) => o.value === v)?.value ?? k.default
          : clampPedalValue(k, v)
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
