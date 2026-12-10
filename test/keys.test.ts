// Unit tests for the keyboard bindings (no touchscreen): the pure
// key-mapping tables and lookups the drums/bass/piano/shaker mounts use to
// drive the instruments through the same note flow as a touch.
// Run: node --experimental-strip-types test/keys.test.ts
import {
  BASS_KEYS,
  CHORD_KEYS,
  DRUM_KEYS,
  SHAKER_KEY,
  bassPitchOfKey,
  chordOfKey,
  drumIndexOfKey,
  isShakerKey,
  keyCapLabel,
  keyCuesVisible,
  keyNoteId,
} from '../src/phone/keys.ts'
import { DRUM_COUNT } from '../src/phone/drums.ts'
import { BASS_PITCH_COUNT } from '../src/shared/bass.ts'
import { CHORD_COUNT } from '../src/shared/piano.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

// --- coverage: every drum lane and bass pitch has exactly one key ---

eq('a key per drum lane', DRUM_KEYS.length, DRUM_COUNT)
eq('a key per bass pitch', BASS_KEYS.length, BASS_PITCH_COUNT)
eq('no key maps two drums', new Set(DRUM_KEYS).size, DRUM_KEYS.length)
eq('no key maps two pitches', new Set(BASS_KEYS).size, BASS_KEYS.length)

// --- drums: the 4x2 pad grid, top row Q W E R, bottom row A S D F ---

eq('drum keys in pad order', DRUM_KEYS.map(drumIndexOfKey), [...Array(8).keys()])
eq('drum key lookup is case-insensitive', [drumIndexOfKey('Q'), drumIndexOfKey('F')], [0, 7])
eq('unmapped keys are not drums', [drumIndexOfKey('z'), drumIndexOfKey(' '), drumIndexOfKey('Q!')], [null, null, null])

// --- bass: low octave on Z X C V B, high octave on Q W E R T ---

eq('bass keys low to high', BASS_KEYS.map(bassPitchOfKey), [...Array(10).keys()])
eq('low octave on the bottom row', [bassPitchOfKey('z'), bassPitchOfKey('b')], [0, 4])
eq('high octave on the top row', [bassPitchOfKey('q'), bassPitchOfKey('t')], [5, 9])
eq('bass key lookup is case-insensitive', bassPitchOfKey('T'), 9)
eq('unmapped keys are not pitches', [bassPitchOfKey('a'), bassPitchOfKey('f')], [null, null])

// --- piano: the chord tiles on the drum-pad keys ---

eq('a key per chord tile', CHORD_KEYS.length, CHORD_COUNT)
eq('chord keys in tile order', CHORD_KEYS.map(chordOfKey), [...Array(CHORD_COUNT).keys()])
eq('top row Q..R, bottom row A..F', [chordOfKey('q'), chordOfKey('r'), chordOfKey('a'), chordOfKey('F')], [0, 3, 4, 7])
eq('unmapped keys are not chords', [chordOfKey('z'), chordOfKey('t')], [null, null])

// --- shaker: one key drives the tap fallback ---

eq('space is the shaker key', [isShakerKey(SHAKER_KEY), isShakerKey('q'), isShakerKey('space')], [true, false, false])

// --- note ids: stable, unique, out of any real pointer's range ---

eq('key note ids sit above any pointer id', keyNoteId('q'), 1_000_000)
eq('key note ids are stable', keyNoteId('q'), keyNoteId('q'))
eq('key note ids are case-insensitive', keyNoteId('Q'), keyNoteId('q'))
const ids = [...DRUM_KEYS, ...BASS_KEYS].map(keyNoteId)
eq('every mapped key has its own note id', new Set(ids).size, new Set([...DRUM_KEYS, ...BASS_KEYS]).size)

// --- keycap cues: labels and when they show ---

eq('keycap labels are upper-case, space is spelled out', [keyCapLabel('q'), keyCapLabel(' ')], ['Q', 'Space'])
eq('a fine hovering pointer shows the cues', keyCuesVisible(false, { kind: 'media', fine: true }), true)
eq('a coarse pointer hides them', keyCuesVisible(true, { kind: 'media', fine: false }), false)
eq('a touch hides them', keyCuesVisible(true, { kind: 'pointer', pointerType: 'touch' }), false)
eq('a mouse click changes nothing', [keyCuesVisible(true, { kind: 'pointer', pointerType: 'mouse' }), keyCuesVisible(false, { kind: 'pointer', pointerType: 'mouse' })], [true, false])
eq('a key press brings them back after a touch', keyCuesVisible(false, { kind: 'key' }), true)

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
