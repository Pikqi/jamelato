// Drum kit registry — defined once, iterated by the phone UI (kit button,
// pad labels) and the host engine (src/host/drumkits.ts voices per kit).
// Every kit has exactly DRUM_COUNT lanes, so a recorded pattern stays
// valid across a kit switch: only the sound of each lane changes. The
// kit travels as its INDEX in DRUM_KITS (`param` values are numeric) —
// append new kits, never reorder.

export const DRUM_COUNT = 8

export type DrumKitId = 'classic' | '808' | 'rock' | 'lofi'

export interface DrumKit {
  id: DrumKitId
  label: string
  /** Short pad label per lane, in lane order. */
  lanes: readonly string[]
}

export const DRUM_KITS: readonly DrumKit[] = [
  {
    id: 'classic',
    label: 'Classic',
    lanes: ['kick', 'snare', 'hihat', 'open hihat', 'clap', 'high tom', 'low tom', 'cowbell'],
  },
  {
    id: '808',
    label: '808',
    lanes: ['boom', 'snare', 'hat', 'open hat', 'clap', 'conga hi', 'conga lo', 'rim'],
  },
  {
    id: 'rock',
    label: 'Rock',
    lanes: ['kick', 'snare', 'hihat', 'crash', 'sidestick', 'rack tom', 'floor tom', 'ride'],
  },
  {
    id: 'lofi',
    label: 'Lo-fi',
    lanes: ['thud', 'snap', 'tick', 'hiss', 'clank', 'zap', 'boom', 'ring'],
  },
]

export const DEFAULT_KIT = 0

/** The `param` id the phone sends its kit choice under. */
export const KIT_PARAM = 'kit'

/** A received kit value → a valid kit index; anything else (fractional,
 *  out of range, not a number) is the default kit. */
export function kitIndex(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < DRUM_KITS.length ? v : DEFAULT_KIT
}

export function nextKit(i: number): number {
  return (kitIndex(i) + 1) % DRUM_KITS.length
}
