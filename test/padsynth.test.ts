// Unit tests for the pad tone registry (pure logic, no Web Audio):
// node --experimental-strip-types test/padsynth.test.ts
import {
  PAD_PRESETS,
  PAD_TONE,
  TONE_GROUPS,
  Y_AXIS_KNOB,
  applyToneValues,
  defaultPadTone,
  padToneKnob,
  presetTone,
  quantizeFreq,
} from '../src/shared/padsynth.ts'
import { MAX_PARAMS } from '../src/shared/validate.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown, eps = 1e-9): void {
  const close = (a: number, b: number) => Math.abs(a - b) <= eps
  const okEq =
    typeof expected === 'number' && typeof actual === 'number'
      ? close(actual, expected)
      : JSON.stringify(actual) === JSON.stringify(expected)
  if (okEq) pass++
  else fail.push(`${name}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`)
}

function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) pass++
  else fail.push(`${name}${detail ? ' — ' + detail : ''}`)
}

// --- defaultPadTone: one entry per knob, at its default ---
{
  const d = defaultPadTone()
  eq('wave default 0 (saw)', d.wave, 0)
  eq('octaves default 2', d.octaves, 2)
  eq('scale default off', d.scale, 0)
  eq('detune default 0', d.detune, 0)
  eq('resonance default 2', d.resonance, 2)
  eq('attack default 8 ms', d.attack, 0.008)
  eq('release default 180 ms', d.release, 0.18)
  ok('padToneKnob finds every id', ['wave', 'octaves', 'scale', 'detune', 'resonance', 'attack', 'release'].every((id) => padToneKnob(id) !== undefined))
}

// --- applyToneValues: known ids only, clamped; selects snap to a step ---
{
  const s = defaultPadTone()
  applyToneValues(s, { detune: 999, resonance: -5, attack: 0.5 })
  eq('detune clamps to 50', s.detune, 50)
  eq('resonance clamps to 0.5', s.resonance, 0.5)
  eq('attack applied', s.attack, 0.5)
  applyToneValues(s, { wave: 2, octaves: 4 })
  eq('wave snaps to a step', s.wave, 2)
  eq('octaves snaps to a step', s.octaves, 4)
  const before = JSON.stringify(s)
  applyToneValues(s, {})
  eq('empty values change nothing', JSON.stringify(s), before)
  applyToneValues(s, { wave: 7, octaves: 9, nope: 1 })
  eq('unknown wave → default', s.wave, 0)
  eq('unknown octaves → default', s.octaves, 2)
  ok('unknown keys ignored', !('nope' in s))
}

// --- quantizeFreq: A minor pentatonic over N octaves from A2 ---
{
  eq('A2 stays A2', quantizeFreq(110, 2), 110)
  eq('A4 stays A4', quantizeFreq(440, 2), 440)
  eq('C3 (in scale) stays', quantizeFreq(130.81, 2), 130.8128, 1e-3)
  eq('F3 snaps down to E3', quantizeFreq(174.61, 2), 164.8138, 1e-3) // +8 semis → 7
  eq('between A and C: below mid → A2', quantizeFreq(118, 2), 110, 1e-6) // +1.44 semis
  eq('between A and C: above mid → C3', quantizeFreq(122, 2), 130.8128, 1e-3) // +1.82 semis
  eq('top clamps to the range end', quantizeFreq(1000, 1), 220) // 1 octave → A3 max
  ok('G3 (+10) is in scale', Math.abs(quantizeFreq(196, 2) - 195.9977) < 1e-3)
  ok('no pitch outside the grid', (() => {
    for (let f = 100; f <= 1800; f += 7) {
      const q = quantizeFreq(f, 2)
      const semi = 12 * Math.log2(q / 110)
      if (semi < -1e-9 || semi > 24 + 1e-9) return false
      if (semi % 12 !== 0 && ![0, 3, 5, 7, 10].includes(((semi % 12) + 12) % 12)) return false
      if (Math.abs(semi - Math.round(semi)) > 1e-9) return false
    }
    return true
  })())
}

// --- registry shape: groups, Y-axis mapping, presets ---
{
  ok('every knob sits on a panel page', PAD_TONE.every((k) => TONE_GROUPS.some((g) => g.id === k.group)))
  ok('every page has a knob', TONE_GROUPS.every((g) => PAD_TONE.some((k) => k.group === g.id)))
  ok('a full snapshot fits the validator cap', PAD_TONE.length <= MAX_PARAMS)
  ok('Y-axis knobs exist', Object.values(Y_AXIS_KNOB).every((id) => id === undefined || padToneKnob(id) !== undefined))
  ok('every yAxis option is mapped or volume', (padToneKnob('yAxis')?.options ?? []).every((o) => o.value === 3 || Y_AXIS_KNOB[o.value] !== undefined))
  eq('init preset equals the defaults', presetTone('init'), defaultPadTone())
  eq('unknown preset', presetTone('nope'), undefined)
  for (const p of PAD_PRESETS) {
    const t = presetTone(p.id)!
    ok(`preset ${p.id} is complete`, PAD_TONE.every((k) => typeof t[k.id] === 'number'))
    ok(`preset ${p.id} uses known ids`, Object.keys(p.values).every((id) => padToneKnob(id) !== undefined))
    ok(`preset ${p.id} values survive clamping`, Object.entries(p.values).every(([id, v]) => t[id] === v))
  }
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
