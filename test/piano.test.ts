// Unit tests for the piano: the phone side (Piano — chord tiles on the
// shared line looper, chordloop messages, the arp param and snapshot) and
// the host engine (polyphonic chords, arp on held tiles and in the loop,
// pattern validation, release).
// Run: node --experimental-strip-types test/piano.test.ts
import { Piano, type PianoIO } from '../src/phone/piano.ts'
import { Piano as HostPiano } from '../src/host/piano.ts'
import { AudioHost } from '../src/host/audio.ts'
import { Transport } from '../src/host/transport.ts'
import { FakeContext, fakeAudioHost, tick, type FakeNode } from './fakeAudio.ts'
import { midiToFreq } from '../src/shared/bass.ts'
import type { ChordLoopMsg, NoteMsg, ParamMsg } from '../src/shared/protocol.ts'
import { Tone } from '../src/phone/tone.ts'
import { PIANO_PRESETS, PIANO_SYNTH, PIANO_TONE, PIANO_TONE_GROUPS } from '../src/shared/pianosynth.ts'
import { defaultTone, presetTone } from '../src/shared/padsynth.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

// --- phone Piano: chord tiles + the line looper ---

// the grid: g(t) = 8 + (t + 40 − 1000)/125 (120 bpm, phone 40 ms behind)
const sent: (NoteMsg | ChordLoopMsg | ParamMsg)[] = []
let t = 1000
let seqN = 0
const io: PianoIO = {
  send: (m) => sent.push(m),
  now: () => t,
  nextSeq: () => ++seqN,
  transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true },
  offset: () => 40,
}
const piano = new Piano(io)

piano.hit(1, 3)
eq('hit sends note on (chord 3 → x = 3/7)', sent.at(-1), { type: 'note', id: '1', on: true, x: 3 / 7, y: 0.5, t: 1000, seq: 1 })
piano.hit(2, 99)
eq('chord clamped to the last tile', (sent.at(-1) as NoteMsg).x, 1)
eq('two tiles held at once', piano.activeIds(), ['1', '2'])
piano.lift(1)
eq('lift sends note off', sent.at(-1), { type: 'note', id: '1', on: false, t: 1000, seq: 3 })
piano.lift(2)

sent.length = 0
piano.startRec() // g = 8.32 → 2 bars: window [16, 48)
t = 2000 // g = 16.32 → loop step 0
piano.advance()
piano.hit(5, 2)
t = 2500 // g = 20.32 — held 4 steps
piano.lift(5)
t = 6050 // g = 48.72 — the cycle wraps, the recording keeps going
piano.advance()
eq('the wrap sends the take as one chordloop', sent.at(-1), {
  type: 'chordloop', bars: 2, startStep: 48, hits: [[0, 2, 4]], on: true, t: 6050,
})
eq('the recording cycles on', piano.phase, 'rec')
piano.stopRec()
eq('REC again stops it, same start', [piano.phase, (sent.at(-1) as ChordLoopMsg).startStep], ['loop', 48])

piano.toggleStep(8, 6)
eq('a timeline tap sends the whole line, same start', sent.at(-1), {
  type: 'chordloop', bars: 2, startStep: 48, hits: [[0, 2, 4], [8, 6, 1]], on: true, t: 6050,
})

// --- phone Piano: the arp settings ---

sent.length = 0
piano.setArp({ on: true, rate: 4 })
eq('an arp pick sends one commit param', sent, [
  { type: 'param', id: 'arp', values: { mode: 1, pattern: 0, rate: 4, octaves: 1 }, t: 6050, seq: seqN, commit: true },
])
piano.setArp({ on: true })
eq('an unchanged pick sends nothing', sent.length, 1)
piano.setArp({ rate: 3 })
eq('an invalid rate is ignored', [sent.length, piano.arp.rate], [1, 4])
{
  const snap = piano.snapshot()
  eq('snapshot: the arp param first, then the loop', snap.map((m) => m.type), ['param', 'chordloop'])
  const p = snap[0] as ParamMsg
  eq('snapshot param is a commit with a fresh seq', [p.values.mode, p.commit, p.seq], [1, true, seqN])
}
{
  const cache = piano.cache()
  eq('the cache carries line and arp', [cache.pattern, cache.arp], [[[0, 2, 4], [8, 6, 1]], { on: true, pattern: 'up', rate: 4, octaves: 1 }])
  const restored = new Piano(io, cache)
  eq('a restored piano keeps line and arp', [restored.patternNotes(), restored.arp.rate, restored.phase], [[[0, 2, 4], [8, 6, 1]], 4, 'loop'])
  const bad = new Piano(io, { ...cache, arp: { on: true, pattern: 'sideways' as 'up', rate: 9, octaves: 1 } })
  eq('a corrupt cached arp is re-validated', [bad.arp.pattern, bad.arp.rate], ['up', 1])
}
{
  const fresh = new Piano(io)
  eq('without a line the snapshot still declares the arp', fresh.snapshot().map((m) => m.type), ['param'])
}

// --- host Piano with a fake AudioContext ---

// the grid: Transport anchor = construction wall + 100, default 100 bpm →
// step s at wall 1100 + 150 s; ctx time = currentTime + (wall(s) − wall)/1000
const carriers = (ctx: FakeContext): FakeNode[] => ctx.of('osc').filter((_, i) => i % 3 === 0)
const freqs = (nodes: FakeNode[]) => nodes.map((n) => Math.round(n.frequency.value * 100) / 100)
const hz = (midis: number[]) => midis.map((m) => Math.round(midiToFreq(m) * 100) / 100)

{
  let wall = 1000
  const ctx = new FakeContext()
  const engine = new HostPiano(fakeAudioHost(ctx), new Transport(() => wall), () => 0)
  const at = (step: number) => 1100 + step * 150

  engine.noteOn('p1', '1', 0, 0.5)
  eq('CHORD: one carrier per chord note (Em)', freqs(carriers(ctx)), hz([40, 52, 55, 59]))
  eq('each carrier is frequency-modulated', ctx.of('osc')[1].connections.length, 1)
  engine.noteOn('p1', '2', 1 / 7, 0.5)
  eq('polyphonic: a second tile is a second voice', [engine.activeVoiceCount(), engine.activeIds('p1')], [2, ['1', '2']])
  engine.noteMove('p1', '2', 1 / 7, 0.5)
  eq('a move on the same chord does not re-trigger', carriers(ctx).length, 8)
  engine.noteOff('p1', '1')
  eq('noteOff releases only its own voice', [engine.hasVoice('p1', '1'), engine.hasVoice('p1', '2')], [false, true])
  const amp = ctx.of('gain')[0]
  eq('the released chord fades out', amp.gain.events.at(-1)?.[0], 'target')
  engine.releaseAll('p1')
  eq('releaseAll drops every voice', engine.activeVoiceCount(), 0)

  // ARP on a held tile: first note at once, the next ones on the grid
  ctx.nodes.length = 0
  engine.setParam('p1', { type: 'param', id: 'arp', values: { mode: 1, pattern: 0, rate: 1, octaves: 1 }, t: 0, commit: true })
  eq('setParam stores the arp', engine.debugState('p1').arp, { on: true, pattern: 'up', rate: 1, octaves: 1 })
  wall = at(40) + 75 // step 40.5
  engine.noteOn('p1', '3', 0, 0.5)
  eq('ARP: the first note sounds at once, alone', freqs(carriers(ctx)), hz([52]))
  tick(engine) // step 41 is 75 ms ahead — inside the lookahead
  eq('ARP: the next note lands on the grid', freqs(carriers(ctx)), hz([52, 55]))
  eq('ARP: on the step time', carriers(ctx)[1].startedAt, 0.075)
  wall = at(41) + 75
  tick(engine)
  eq('ARP: up keeps climbing', freqs(carriers(ctx)), hz([52, 55, 59]))
  engine.noteOff('p1', '3')
  wall = at(42) + 75
  tick(engine)
  eq('ARP: the lift stops the arp', carriers(ctx).length, 3)

  // ARP in the loop: a note of length 8 at rate 2 → 4 arp notes
  ctx.nodes.length = 0
  engine.setParam('p1', { type: 'param', id: 'arp', values: { mode: 1, pattern: 1, rate: 2, octaves: 1 }, t: 0, commit: true })
  wall = at(16) - 10
  engine.setLoop('p1', { type: 'chordloop', bars: 1, startStep: 16, hits: [[0, 0, 8]], on: true, t: 0 })
  const arpSteps: number[] = []
  for (let s = 16; s < 32; s++) {
    wall = at(s) - 10
    const before = engine.debugState('p1').played
    tick(engine)
    if (engine.debugState('p1').played > before) arpSteps.push(s - 16)
  }
  eq('loop ARP: a note on every second step of the length', arpSteps, [0, 2, 4, 6])
  eq('loop ARP: down over the voicing', freqs(carriers(ctx)), hz([59, 55, 52, 59]))

  // CHORD mode in the loop: one chord per note
  ctx.nodes.length = 0
  engine.setParam('p1', { type: 'param', id: 'arp', values: { mode: 0 }, t: 0, commit: true })
  for (let s = 32; s < 48; s++) {
    wall = at(s) - 10
    tick(engine)
  }
  eq('loop CHORD: the whole voicing once per cycle', freqs(carriers(ctx)), hz([40, 52, 55, 59]))
  eq('the arp settings are kept on a mode switch', engine.debugState('p1').arp.rate, 2)

  engine.releaseAll('p1')
  eq('bye drops loop and arp settings', [engine.debugState('p1').recorded, engine.debugState('p1').arp.on], [0, false])
}

{
  // validation, cursor and the held contract — no context needed
  const engine = new HostPiano(new AudioHost(), new Transport())
  engine.setLoop('p1', {
    type: 'chordloop', bars: 3, startStep: 16,
    hits: [[0, 0, 2], [18, 99, -5], [1, 0, 99], [-4, 1, 1]],
    on: true, t: 0,
  })
  {
    const s = engine.debugState('p1')
    eq('bars clamped to 2, three steps stored', [s.bars, s.recorded, s.loopOn], [2, 3, true])
    eq('chord/length/step clamped into the pattern', s.notes, [[0, 1, 1], [18, 7, 1], [1, 0, 31]])
  }
  engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 16, hits: [[0, 0, 1]], on: true, t: 0 })
  eq('a bassloop is not the piano\'s', engine.debugState('p1').bars, 2)
  engine.setLoop('p1', { type: 'chordloop', bars: 1, startStep: 16, hits: [[0, 0, 1]], on: true, t: 0 })
  const lp = (engine as unknown as { loops: Map<string, { nextStep: number }> }).loops.get('p1')!
  lp.nextStep = 40
  engine.setLoop('p1', { type: 'chordloop', bars: 1, startStep: 16, hits: [[0, 0, 1], [4, 2, 1]], on: true, t: 0 })
  eq('edit of the playing loop keeps the scheduler cursor', lp.nextStep, 40)
  engine.setLoop('p1', { type: 'chordloop', bars: 2, startStep: 16, hits: [[0, 0, 1]], on: true, t: 0 })
  eq('a new loop length restarts from the start step', lp.nextStep, 16)
  engine.setLoop('p1', { type: 'chordloop', bars: 1, startStep: 16, hits: [], on: true, t: 0 })
  eq('empty pattern drops the loop', engine.debugState('p1').recorded, 0)
  engine.setParam('p1', { type: 'param', id: 'tone', values: { mode: 1 }, t: 0 })
  eq('a foreign param id is ignored', engine.debugState('p1').arp.on, false)

  engine.noteOn('p1', '7', 0.3, 0.5)
  eq('noteOn without ctx still registers the held id', [engine.hasVoice('p1', '7'), engine.activeIds('p1')], [true, ['7']])
  engine.noteOff('p1', '7')
  eq('noteOff clears the held id', engine.hasVoice('p1', '7'), false)
}

// --- the piano tone: registry, phone Tone over PIANO_SYNTH, snapshot ---

{
  eq('every piano knob sits on a page', PIANO_TONE.every((k) => PIANO_TONE_GROUPS.some((g) => g.id === k.group)), true)
  eq('every page has a knob', PIANO_TONE_GROUPS.every((g) => PIANO_TONE.some((k) => k.group === g.id)), true)
  eq('the EP preset is the defaults', presetTone('ep', PIANO_SYNTH), defaultTone(PIANO_TONE))
  for (const p of PIANO_PRESETS) {
    eq(`preset ${p.id} uses known ids`, Object.keys(p.values).every((id) => PIANO_TONE.some((k) => k.id === id)), true)
  }

  const out: ParamMsg[] = []
  const tone = new Tone({ send: (m) => out.push(m), now: () => 1 }, undefined, PIANO_SYNTH)
  tone.turn('bright', 99, true)
  eq('a piano knob turn rides the pianotone param, clamped', [out[0].id, out[0].values], ['pianotone', { bright: 8 }])
  tone.turn('tinePitch', 9.4, true)
  eq('a stepped knob snaps', tone.value('tinePitch'), 9)
  tone.set('ratio', 3.3)
  eq('RATIO snaps to its nearest option', tone.value('ratio'), 3.5)
  tone.applyPreset('bell')
  eq('a preset sends the whole state in one commit', [out.at(-1)!.commit, Object.keys(out.at(-1)!.values).length], [true, PIANO_TONE.length])
  eq('an unknown pad preset is not a piano preset', tone.applyPreset('wobble'), false)

  const p = new Piano(io)
  p.attachTone(tone)
  eq('snapshot: tone, arp, then nothing (no line)', p.snapshot().map((m) => (m.type === 'param' ? m.id : m.type)), ['pianotone', 'arp'])
}

// --- the host voice under the player's tone ---

{
  const ctx = new FakeContext()
  const engine = new HostPiano(fakeAudioHost(ctx), new Transport(() => 1000), () => 0)
  const tone = (values: Record<string, number>) =>
    engine.setParam('p1', { type: 'param', id: 'pianotone', values, t: 0, commit: true })

  engine.noteOn('p1', '1', 0, 0.5)
  {
    const [carrier, mod, tine] = ctx.of('osc')
    const depth = ctx.of('gain')[2]
    eq('defaults: the classic EP voice', [carrier.type, mod.frequency.value === carrier.frequency.value, Math.round(tine.frequency.value / carrier.frequency.value)], ['sine', true, 14])
    eq('defaults: index 2.5 → 0.3 over 0.13 s', [depth.gain.events[0][1] / carrier.frequency.value, depth.gain.events[1][1] / carrier.frequency.value, depth.gain.events[1][3]], [2.5, 0.3, 0.13])
  }
  engine.releaseAll('p1')

  ctx.nodes.length = 0
  tone({ ratio: 3.5, bright: 4, wave: 3, octave: 1, detune: 20, tine: 0, attack: 0.1, sustain: 0.5 })
  engine.noteOn('p1', '2', 0, 0.5)
  const carriers0 = carriers(ctx)
  eq('OCTAVE shifts the voicing', freqs(carriers0), hz([52, 64, 67, 71]))
  eq('WAVE sets the carrier type', carriers0.map((c) => c.type), ['sawtooth', 'sawtooth', 'sawtooth', 'sawtooth'])
  eq('DETUNE spreads the notes alternately', carriers0.map((c) => c.detune.value), [10, -10, 10, -10])
  eq('RATIO sets the modulator', Math.round((ctx.of('osc')[1].frequency.value / carriers0[0].frequency.value) * 1000) / 1000, 3.5)
  const amp = ctx.of('gain')[0]
  eq('ATTACK and SUSTAIN shape the envelope', [amp.gain.events[1], amp.gain.events[2][1]], [['linear', 0.12, 0.1], 0.06])
  eq('TINE 0 silences the click', ctx.of('gain')[3].gain.events[0][1], 0)

  // a live change re-shapes the held chord
  tone({ wave: 0, ratio: 2, body: 1, detune: 0 })
  eq('live WAVE on the held chord', carriers0[0].type, 'sine')
  eq('live RATIO on the held chord', ctx.of('osc')[1].frequency.events.at(-1)?.[1], carriers0[0].frequency.value * 2)
  eq('live BODY on the held chord', ctx.of('gain')[2].gain.events.at(-1)?.[1], carriers0[0].frequency.value)
  eq('live DETUNE on the held chord', carriers0[1].detune.events.at(-1)?.[1], -0)

  tone({ release: 1.5 })
  engine.noteOff('p1', '2')
  eq('RELEASE is read at the release', amp.gain.events.at(-1)?.[3], 0.5)
  eq('debugState carries the tone', engine.debugState('p1').tone.release, 1.5)
  tone({ attack: 99, nope: 1 })
  eq('tone values are clamped, unknown ids dropped', [engine.debugState('p1').tone.attack, 'nope' in engine.debugState('p1').tone], [1, false])
  engine.releaseAll('p1')
  eq('bye drops the tone', engine.debugState('p1').tone.release, 0.25)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
