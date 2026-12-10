// Unit tests for the phone-side tone logic (no DOM):
// node --experimental-strip-types test/tone.test.ts
import { Tone, type ToneCache, type ToneIO } from '../src/phone/tone.ts'
import type { ParamMsg } from '../src/shared/protocol.ts'
import { PAD_TONE } from '../src/shared/padsynth.ts'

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

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
