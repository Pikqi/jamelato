// Shared piano chord set: the diatonic chords of E minor (the key of the
// bass strip), one per phone tile. Both ends agree on this table — the
// phone sends the tile INDEX on the wire (x = index / (CHORD_COUNT - 1),
// like the bass pitch), the host maps it back to the voicing.

export interface Chord {
  label: string
  /** MIDI notes, low to high: a low root, then the close voicing the
   *  arpeggio runs over. */
  notes: readonly number[]
}

export const CHORDS: readonly Chord[] = [
  { label: 'Em', notes: [40, 52, 55, 59] },
  { label: 'G', notes: [43, 55, 59, 62] },
  { label: 'Am', notes: [45, 52, 57, 60] },
  { label: 'C', notes: [48, 55, 60, 64] },
  { label: 'Bm', notes: [47, 54, 59, 62] },
  { label: 'D', notes: [50, 54, 57, 62] },
  { label: 'Em7', notes: [40, 50, 55, 59] },
  { label: 'Cmaj7', notes: [48, 52, 55, 59] },
]

export const CHORD_COUNT = CHORDS.length

/** Host side: x from the note message → chord index (mirrors xToPitch). */
export function xToChord(x: number): number {
  const i = Math.round(x * (CHORD_COUNT - 1))
  return Math.min(CHORD_COUNT - 1, Math.max(0, i))
}
