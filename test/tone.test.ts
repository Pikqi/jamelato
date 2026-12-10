// Unit tests for the phone-side tone logic (no DOM):
// node --experimental-strip-types test/tone.test.ts
import { Tone, stepStyle, toneGroupKnobs, yOwnedKnob, type ToneCache, type ToneIO } from '../src/phone/tone.ts'
import type { ParamMsg } from '../src/shared/protocol.ts'
import { PAD_TONE, TONE_GROUPS, Y_AXIS, padToneKnob, presetTone } from '../src/shared/padsynth.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) pass++
  else fail.push(`${name}${detail ? ' — ' + detail : ''}`)
}

let t = 1000
const mkIO = (): { io: ToneIO; sent: ParamMsg[] } => {
  const sent: ParamMsg[] = []
  return {
    io: { send: (m) => sent.push(m), now: () => ++t },
    sent,
  }
}

// --- defaults; a turn sends one live or committed param, seq monotonic ---
{
  const { io, sent } = mkIO()
  const tone = new Tone(io)
  eq('wave default', tone.value('wave'), 0)
  eq('octaves default', tone.value('octaves'), 2)
  eq('release default', tone.value('release'), 0.18)

  tone.turn('detune', 12.5, false)
  ok('live update is not a commit', sent[0].commit === false)
  eq('live update carries only the turned knob', sent[0].values, { detune: 12.5 })
  eq('param id is tone', sent[0].id, 'tone')

  tone.turn('detune', 25, true)
  ok('release is a commit', sent[1].commit === true)
  ok('seq is monotonic', sent[1].seq! > sent[0].seq!)
  eq('value clamped into the knob range', tone.value('detune'), 25)
  tone.turn('detune', 999, true)
  eq('out-of-range clamps to max', tone.value('detune'), 50)
}

// --- unknown knob: no message, no crash ---
{
  const { io, sent } = mkIO()
  const tone = new Tone(io)
  tone.turn('nope', 1, true)
  eq('unknown knob sends nothing', sent.length, 0)
}

// --- set(): selects and the scale switch commit in one touch ---
{
  const { io, sent } = mkIO()
  const tone = new Tone(io)
  tone.set('wave', 3)
  eq('select commits its value', tone.value('wave'), 3)
  ok('set is a commit', sent[0].commit === true)
  tone.set('wave', 9)
  eq('off-step select snaps to the nearest step', tone.value('wave'), 3)
  tone.set('scale', 1)
  eq('scale switch flips to 1', tone.value('scale'), 1)
}

// --- snapshot: whole state, committed, fresh seq (survives newerParam) ---
{
  const { io, sent } = mkIO()
  const tone = new Tone(io)
  tone.turn('resonance', 8, true)
  const snap = tone.snapshot()
  eq('one snapshot message', snap.length, 1)
  ok('snapshot is a commit', snap[0].commit === true)
  eq('snapshot carries every knob', Object.keys(snap[0].values).sort(), PAD_TONE.map((k) => k.id).sort())
  eq('snapshot carries the turned value', snap[0].values.resonance, 8)
  ok('snapshot seq is fresh', snap[0].seq! > sent[0].seq!)
  const snap2 = tone.snapshot()
  ok('every snapshot gets a fresh seq', snap2[0].seq! > snap[0].seq!)
}

// --- cache round trip: a new instance restores the values ---
{
  const { io } = mkIO()
  const tone = new Tone(io)
  tone.set('wave', 2)
  tone.turn('attack', 0.4, true)
  const cache: ToneCache = tone.cache()
  const { io: io2 } = mkIO()
  const restored = new Tone(io2, cache)
  eq('cache restores wave', restored.value('wave'), 2)
  eq('cache restores attack', restored.value('attack'), 0.4)
  eq('cache leaves untouched knobs at defaults', restored.value('release'), 0.18)
  // a hostile cache cannot wedge the state either
  const { io: io3 } = mkIO()
  const hostile = new Tone(io3, { values: { wave: 42, detune: -1, junk: 3 } })
  eq('hostile cache: wave → default', hostile.value('wave'), 0)
  eq('hostile cache: detune clamped', hostile.value('detune'), 0)
}

// --- applyPreset: ONE commit with every knob, fresh seq, mark + cache ---
{
  const { io, sent } = mkIO()
  const tone = new Tone(io)
  tone.turn('detune', 40, true)
  ok('unknown preset is refused', tone.applyPreset('nope') === false && sent.length === 1)
  ok('applyPreset reports success', tone.applyPreset('pluck') === true)
  eq('a preset sends exactly one message', sent.length, 2)
  const m = sent[1]
  ok('preset message is a commit', m.commit === true && m.id === 'tone')
  eq('preset message carries every knob', Object.keys(m.values).sort(), PAD_TONE.map((k) => k.id).sort())
  eq('preset message equals presetTone()', m.values, presetTone('pluck'))
  ok('preset seq increases', m.seq! > sent[0].seq!)
  eq('preset resets knobs it does not name (detune → default)', tone.value('detune'), 0)
  eq('preset sets its own values', tone.value('resonance'), 6)
  eq('preset is marked active', [tone.preset, tone.edited], ['pluck', false])
  const c = tone.cache()
  eq('cache carries the preset values', c.values, presetTone('pluck'))
  eq('cache carries the preset mark', [c.preset, c.edited], ['pluck', false])
  tone.turn('cutoff', 3000, false)
  eq('a later knob turn marks the preset edited', [tone.preset, tone.edited], ['pluck', true])
  const restored = new Tone(mkIO().io, tone.cache())
  eq('edited mark survives the cache', [restored.preset, restored.edited], ['pluck', true])
  tone.applyPreset('lead')
  eq('a new preset clears the edited mark', [tone.preset, tone.edited], ['lead', false])
  tone.turn('detune', tone.value('detune'), true)
  eq('a commit without a change (a tap) does not mark edited', tone.edited, false)
  const hostile = new Tone(mkIO().io, { values: {}, preset: 'bogus', edited: true })
  eq('unknown cached preset is dropped', [hostile.preset, hostile.edited], [null, false])
}

// --- reset: back to the registry default in one commit ---
{
  const { io, sent } = mkIO()
  const tone = new Tone(io)
  tone.turn('glide', 0.5, true)
  tone.reset('glide')
  eq('reset restores the default', tone.value('glide'), padToneKnob('glide')!.default)
  ok('reset is one commit', sent.length === 2 && sent[1].commit === true)
  eq('reset carries only that knob', sent[1].values, { glide: padToneKnob('glide')!.default })
  tone.reset('nope')
  eq('reset of an unknown knob sends nothing', sent.length, 2)
}

// --- Y-owned knob: Y replaces the knob named by Y_AXIS_KNOB ---
{
  const tone = new Tone(mkIO().io)
  eq('default Y owns cutoff', tone.yOwned(), 'cutoff')
  tone.set('yAxis', Y_AXIS.lfo)
  eq('Y: LFO owns lfoDepth', tone.yOwned(), 'lfoDepth')
  tone.set('yAxis', Y_AXIS.volume)
  eq('Y: VOLUME owns no knob', tone.yOwned(), undefined)
  eq('yOwnedKnob reads the state', yOwnedKnob({ yAxis: Y_AXIS.resonance }), 'resonance')
}

// --- pages + control styles come from the registry ---
{
  const all = TONE_GROUPS.flatMap((g) => toneGroupKnobs(g.id).map((k) => k.id))
  eq('pages cover every knob exactly once, in registry order per page', all.slice().sort(), PAD_TONE.map((k) => k.id).sort())
  eq('osc page in registry order', toneGroupKnobs('osc').map((k) => k.id), PAD_TONE.filter((k) => k.group === 'osc').map((k) => k.id))
  eq('WAVE is segmented', stepStyle(padToneKnob('wave')!), 'segments')
  eq('TARGET is segmented', stepStyle(padToneKnob('lfoTarget')!), 'segments')
  eq('RATE (8 options) is a select', stepStyle(padToneKnob('lfoRate')!), 'select')
  eq('SCALE is a toggle', stepStyle(padToneKnob('scale')!), 'toggle')
  eq('CUTOFF is a drag knob', stepStyle(padToneKnob('cutoff')!), 'drag')
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
