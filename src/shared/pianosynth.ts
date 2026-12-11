// The piano's tone controls — the FM e-piano voice (src/host/piano.ts)
// as a knob registry, iterated by the phone tone panel (src/phone/tone.ts)
// and the host engine. PLAYER-owned like the pad's tone: param id
// PIANO_TONE_PARAM, live updates on events / commit on ctrl, re-declared
// in the piano's snapshot on every link-up.

import type { SynthSpec, ToneKnob, TonePreset } from './padsynth.ts'

export const PIANO_TONE_PARAM = 'pianotone'

/** Carrier oscillator type by `wave` value. */
export const PIANO_WAVES: readonly OscillatorType[] = ['sine', 'triangle', 'square', 'sawtooth']

const ms = (v: number) => (v >= 1 ? `${v.toFixed(2)} s` : `${Math.round(v * 1000)} ms`)
const pct = (v: number) => `${Math.round(v * 100)}%`
const times = (v: number) => `×${Number(v.toFixed(2))}`
const cents = (v: number) => `${Math.round(v)} ct`

export const PIANO_TONE: readonly ToneKnob[] = [
  {
    // modulator frequency over the note's: whole ratios stay harmonic,
    // 3.5 and up turn bell-like
    id: 'ratio',
    label: 'RATIO',
    kind: 'select',
    group: 'fm',
    min: 0.5,
    max: 7,
    default: 1,
    options: [0.5, 1, 2, 3, 3.5, 5, 7].map((r) => ({ value: r, label: `×${r}` })),
  },
  // FM index at the strike and where it settles (× the note frequency)
  { id: 'bright', label: 'BRIGHT', kind: 'drag', group: 'fm', min: 0, max: 8, default: 2.5, step: 0.05, format: times },
  { id: 'body', label: 'BODY', kind: 'drag', group: 'fm', min: 0, max: 4, default: 0.3, step: 0.05, format: times },
  // time constant of the index falling from BRIGHT to BODY
  { id: 'fmDecay', label: 'FM DEC', kind: 'drag', group: 'fm', min: 0.01, max: 2, default: 0.13, format: ms },
  { id: 'tine', label: 'TINE', kind: 'drag', group: 'tine', min: 0, max: 1, default: 0.25, format: pct },
  { id: 'tinePitch', label: 'PITCH', kind: 'drag', group: 'tine', min: 2, max: 24, default: 14, step: 1, format: times },
  { id: 'tineDecay', label: 'DECAY', kind: 'drag', group: 'tine', min: 0.005, max: 0.5, default: 0.025, format: ms },
  { id: 'attack', label: 'ATTACK', kind: 'drag', group: 'env', min: 0.002, max: 1, default: 0.005, format: ms },
  { id: 'decay', label: 'DECAY', kind: 'drag', group: 'env', min: 0.05, max: 3, default: 0.4, format: ms },
  { id: 'sustain', label: 'SUSTAIN', kind: 'drag', group: 'env', min: 0, max: 1, default: 0.35, format: pct },
  { id: 'release', label: 'RELEASE', kind: 'drag', group: 'env', min: 0.02, max: 3, default: 0.25, format: ms },
  {
    id: 'wave',
    label: 'WAVE',
    kind: 'select',
    group: 'voice',
    min: 0,
    max: 3,
    default: 0,
    options: [
      { value: 0, label: 'SINE' },
      { value: 1, label: 'TRI' },
      { value: 2, label: 'SQR' },
      { value: 3, label: 'SAW' },
    ],
  },
  {
    id: 'octave',
    label: 'OCTAVE',
    kind: 'select',
    group: 'voice',
    min: -1,
    max: 1,
    default: 0,
    options: [
      { value: -1, label: '-1 OCT' },
      { value: 0, label: '0 OCT' },
      { value: 1, label: '+1 OCT' },
    ],
  },
  // spread between the chord's notes (alternating up/down), for width
  { id: 'detune', label: 'DETUNE', kind: 'drag', group: 'voice', min: 0, max: 40, default: 0, format: cents },
]

export const PIANO_TONE_GROUPS: readonly { id: string; label: string }[] = [
  { id: 'fm', label: 'FM' },
  { id: 'tine', label: 'TINE' },
  { id: 'env', label: 'ENV' },
  { id: 'voice', label: 'VOICE' },
]

export const PIANO_PRESETS: readonly TonePreset[] = [
  { id: 'ep', label: 'EP', values: {} },
  {
    id: 'bell',
    label: 'BELL',
    values: { ratio: 3.5, bright: 4, body: 0.8, fmDecay: 0.8, tine: 0, attack: 0.002, decay: 1.6, sustain: 0.05, release: 1.4 },
  },
  {
    id: 'organ',
    label: 'ORGAN',
    values: { ratio: 2, bright: 1, body: 1, fmDecay: 0.01, tine: 0.4, tinePitch: 8, tineDecay: 0.01, attack: 0.01, decay: 0.05, sustain: 1, release: 0.08, detune: 8 },
  },
  {
    id: 'pluck',
    label: 'PLUCK',
    values: { ratio: 1, bright: 6, body: 0, fmDecay: 0.06, tine: 0.6, tinePitch: 7, attack: 0.002, decay: 0.25, sustain: 0, release: 0.15 },
  },
  {
    id: 'synth',
    label: 'SYNTH',
    values: { ratio: 0.5, bright: 1.5, body: 1, fmDecay: 0.3, tine: 0, wave: 3, attack: 0.02, decay: 0.8, sustain: 0.6, release: 0.4, detune: 18 },
  },
]

export const PIANO_SYNTH: SynthSpec = {
  paramId: PIANO_TONE_PARAM,
  knobs: PIANO_TONE,
  groups: PIANO_TONE_GROUPS,
  presets: PIANO_PRESETS,
  accent: 'accent-piano',
}
