// Shared bass pitch strip: E minor pentatonic over two octaves, rooted at
// E1 (MIDI 28). Both ends agree on these MIDI notes — the phone sends the
// strip INDEX on the wire (x = index / (BASS_PITCH_COUNT - 1), like the
// drum index), the host maps it back and turns it into a frequency.

export const BASS_PITCH_COUNT = 10

/** MIDI notes of the strip, low to high: E G A B D, two octaves. */
export const BASS_NOTES: readonly number[] = [28, 31, 33, 35, 38, 40, 43, 45, 47, 50]

/** Key labels for the phone keyboard (low to high). */
export const BASS_KEY_LABELS: readonly string[] = ['E1', 'G1', 'A1', 'B1', 'D2', 'E2', 'G2', 'A2', 'B2', 'D3']

/** Host side: x from the note message → strip index (mirrors xToDrum). */
export function xToPitch(x: number): number {
  const i = Math.round(x * (BASS_PITCH_COUNT - 1))
  return Math.min(BASS_PITCH_COUNT - 1, Math.max(0, i))
}

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}
