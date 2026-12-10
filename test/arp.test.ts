// Unit tests for the piano arpeggiator math (src/shared/arp.ts): note
// order per pattern, the tones a chord runs over, and the param wire form.
// Run: node --experimental-strip-types test/arp.test.ts
import {
  DEFAULT_ARP,
  arpFromValues,
  arpIndex,
  arpToValues,
  arpTones,
  type ArpPattern,
} from '../src/shared/arp.ts'
import { CHORDS, CHORD_COUNT, xToChord } from '../src/shared/piano.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

const seq = (pattern: ArpPattern, n: number, count: number) =>
  [...Array(count).keys()].map((i) => arpIndex(pattern, n, i, null, () => 0))

// --- the chord set ---

eq('eight chord tiles', CHORD_COUNT, 8)
eq('xToChord round-trips the phone mapping', [0, 3, 7].map((i) => xToChord(i / 7)), [0, 3, 7])
eq('xToChord clamps', [xToChord(-1), xToChord(2)], [0, 7])
eq('every chord is a low root plus a three-note voicing', CHORDS.every((c) => c.notes.length === 4), true)

// --- tones ---

eq('one octave: the voicing without the low root', arpTones(CHORDS[0].notes, 1), [52, 55, 59])
eq('two octaves: the voicing repeated an octave up', arpTones(CHORDS[0].notes, 2), [52, 55, 59, 64, 67, 71])

// --- patterns ---

eq('up wraps around', seq('up', 3, 7), [0, 1, 2, 0, 1, 2, 0])
eq('down wraps around', seq('down', 3, 7), [2, 1, 0, 2, 1, 0, 2])
eq('updown turns without repeating the ends', seq('updown', 3, 9), [0, 1, 2, 1, 0, 1, 2, 1, 0])
eq('updown over six tones', seq('updown', 6, 11), [0, 1, 2, 3, 4, 5, 4, 3, 2, 1, 0])
eq('a single tone always plays index 0', ['up', 'down', 'updown', 'random'].map((p) => arpIndex(p as ArpPattern, 1, 5, 0, Math.random)), [0, 0, 0, 0])
{
  let prev: number | null = null
  let repeats = 0
  let outside = 0
  const seen = new Set<number>()
  for (let i = 0; i < 2000; i++) {
    const k = arpIndex('random', 6, i, prev, Math.random)
    if (k === prev) repeats++
    if (k < 0 || k >= 6) outside++
    seen.add(k)
    prev = k
  }
  eq('random never repeats the previous note', repeats, 0)
  eq('random stays inside the tones', outside, 0)
  eq('random reaches every tone', seen.size, 6)
}
eq('random with rnd → 1 still lands inside', arpIndex('random', 3, 0, null, () => 0.9999999), 2)
eq('random skips over prev', [arpIndex('random', 3, 0, 0, () => 0), arpIndex('random', 3, 0, 1, () => 0.6)], [1, 2])

// --- wire form ---

const s = { on: true, pattern: 'updown' as const, rate: 4, octaves: 2 }
eq('settings → values', arpToValues(s), { mode: 1, pattern: 2, rate: 4, octaves: 2 })
eq('values → settings round-trips', arpFromValues(arpToValues(s)), s)
eq('out-of-range fields keep the base value', arpFromValues({ mode: 7, pattern: 9, rate: 3, octaves: 5 }, s), s)
eq('missing fields fall back to the default', arpFromValues({}), DEFAULT_ARP)

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
