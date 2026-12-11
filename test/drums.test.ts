// Unit tests for the drums instrument: the phone-side local looper
// (DrumPads — grid reconstruction, phase machine, pattern, drumloop
// messages) and the host's pure helpers.
// Run: node --experimental-strip-types test/drums.test.ts
import { DrumPads, DRUM_COUNT, nextBarStep } from '../src/phone/drums.ts'
import { Drums, xToDrum } from '../src/host/drums.ts'
import { AudioHost } from '../src/host/audio.ts'
import { Transport } from '../src/host/transport.ts'
import { FakeContext, fakeAudioHost, tick } from './fakeAudio.ts'
import type { DrumLoopMsg, NoteMsg, ParamMsg } from '../src/shared/protocol.ts'
import type { DrumsIO } from '../src/phone/drums.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

// --- shared grid helpers ---

eq('nextBarStep rounds up to bar boundaries', [nextBarStep(0), nextBarStep(0.5), nextBarStep(16), nextBarStep(16.1)], [0, 16, 16, 32])
eq('xToDrum round-trips the phone mapping', [xToDrum(0), xToDrum(0.5), xToDrum(1)], [0, 4, 7])
eq('xToDrum clamps', [xToDrum(-1), xToDrum(2)], [0, 7])

// --- DrumPads: notes (free play) ---

const sent: (NoteMsg | DrumLoopMsg | ParamMsg)[] = []
let vibes = 0
let t = 1000
// the grid sample: at wall time 1000 the grid is at step 8 — 120 bpm
// (stepMs = 125), the phone clock is 40 ms behind the host (offset +40)
const io: DrumsIO = {
  send: (m) => sent.push(m),
  vibrate: () => vibes++,
  now: () => t,
  transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true },
  offset: () => 40,
}
const pads = new DrumPads(io)

pads.hit(1, 0)
eq('hit sends note on (drum 0)', sent.at(-1), {
  type: 'note', id: '1', on: true, x: 0, y: 0.5, t: 1000, seq: 1,
})
eq('hit vibrates', vibes, 1)
pads.hit(2, 99)
eq('drum index clamped from above', (sent.at(-1) as NoteMsg).x, 1)
pads.hit(3, -5)
eq('drum index clamped from below', (sent.at(-1) as NoteMsg).x, 0)
pads.hit(1, 4)
eq('duplicate pointer does not send', sent.length, 3)
eq('activeIds lists held pointers', pads.activeIds(), ['1', '2', '3'])
eq('drumOf maps pointer to drum', [pads.drumOf(2), pads.drumOf(3)], [7, 0])
t = 1050
pads.lift(2)
eq('lift sends note off', sent.at(-1), { type: 'note', id: '2', on: false, t: 1050, seq: 4 })
pads.lift(2)
eq('duplicate lift does not send', sent.length, 4)
eq('activeIds after lift', pads.activeIds(), ['1', '3'])
pads.lift(1)
pads.lift(3)
eq('all lifted', pads.activeIds(), [])
eq('free play records no pattern', pads.patternHits(), [])
eq('no countdown while idle', pads.countdownSec(), null)

// --- DrumPads: the local grid ---

t = 1000
eq('grid step at the sample time (+ Cristian offset)', pads.gridStep(), 8 + 40 / 125)
t = 1000 + 125 // one 16th later
eq('grid step advances with the clock', pads.gridStep(), 9 + 40 / 125)
t = 1000 + 62.5 // half a step — the 40 ms offset shifts it, not just the clock
eq('grid step maps through the Cristian offset', pads.gridStep(), 8.5 + 40 / 125)
io.transport!.outMs = 125 // host output latency: the display tracks the audible grid
eq('grid step compensates the host output latency', pads.gridStep(), 8.5 + (40 - 125) / 125)
io.transport!.outMs = 0
t = 1000

// --- the phase machine: REC → wait → rec → loop, all local ---

const notesBefore = sent.length
pads.setBars(1)
pads.setBars(3) // invalid — ignored
eq('bars setting is local and validated', pads.bars, 1)

pads.startRec()
eq('REC arms instantly (no message)', sent.length, notesBefore)
eq('armed phase', pads.phase, 'wait')
eq('window starts at the next bar boundary', [pads.pos()], [0])
// gridStep = 8 → next boundary 16; window = 16 steps at 120 bpm = 2 s
eq('countdown: seconds until the window opens', pads.countdownSec(), 0.96)
t = 1000 + 4 * 125 // halfway through the lead-in, g = 12.32
eq('countdown ticks down on the local grid', Math.round(pads.countdownSec()! * 1000) / 1000, 0.46)
t = 1000 + 8 * 125 + 10 // just past the boundary, advance() has not run yet
eq('countdown clamps at 0', pads.countdownSec(), 0)
pads.advance()
eq('window opens on the local clock', pads.phase, 'rec')
eq('countdown is over once the window opens', pads.countdownSec(), null)
t = 1000 + 8 * 125 // g = 16

pads.hit(10, 0) // g = 16 → loop step 0
t = 1000 + 8.5 * 125 // g = 16.82 → quantizes up to loop step 1
pads.hit(11, 2)
t = 1000 + 8.1 * 125 // g = 16.42 → quantizes down to loop step 0
pads.hit(12, 4)
t = 1000 + 16 * 125 + 50 // g = 24.72 — still inside the window [16, 32)
eq('live preview grows locally', pads.patternHits().length, 3)

pads.advance()
eq('still recording mid-window', pads.phase, 'rec')
eq('rec position sweeps the window', Math.round(pads.pos() * 100), 54)
eq('nothing sent before the first wrap', sent.length, notesBefore + 3)
t = 1000 + 24 * 125 + 5 // g = 32.36 — the cycle wraps
pads.advance()
eq('the recording keeps going after the wrap', pads.phase, 'rec')
const loopMsg = sent.at(-1) as DrumLoopMsg
eq('drumloop sent at the wrap', loopMsg.type, 'drumloop')
eq('loop starts at the wrap (seamless phase)', loopMsg.startStep, 32)
eq('loop carries the quantized pattern', loopMsg.hits, [[0, 0], [0, 4], [1, 2]])
eq('loop is on', [loopMsg.on, pads.loopOn], [true, true])
eq('loop bars follow the recording length', loopMsg.bars, 1)
eq('rec playhead restarts from the cycle start', Math.round(pads.pos() * 100) / 100, 0.02)

// --- overdub: the second pass records on top while the host plays ---

t = 1000 + 28 * 125 // g = 36.32 → loop step 4
pads.hit(14, 1)
t = 1000 + 24.2 * 125 // g = 32.52 → step 1 already has drum 2
pads.hit(16, 2)
t = 1000 + 24 * 125 // g = 32.32 → step 0 already has drum 0
pads.hit(15, 0)
eq('overdub merges into the existing pattern (no duplicates)', pads.patternHits(), [[0, 0], [0, 4], [1, 2], [4, 1]])
const beforeWrap = sent.length
t = 1000 + 40 * 125 + 5 // g = 48.36 — second wrap
pads.advance()
const dub = sent.at(-1) as DrumLoopMsg
eq('the overdub goes out at the next wrap, same anchor', [sent.length, dub.startStep, dub.hits, dub.on], [beforeWrap + 1, 32, [[0, 0], [0, 4], [1, 2], [4, 1]], true])
t = 1000 + 44 * 125 // g = 52.32 → step 4
pads.hit(17, 6)
pads.stopRec()
const stopMsg = sent.at(-1) as DrumLoopMsg
eq('REC again stops: the take is sent, the loop keeps playing', [pads.phase, stopMsg.on, stopMsg.startStep, stopMsg.hits.length], ['loop', true, 32, 5])
eq('loop playhead follows the cycle', Math.round(pads.pos() * 1000) / 1000, 0.27)
for (const id of [10, 11, 12, 14, 15, 16, 17]) pads.lift(id)

// --- LOOP button: hold ↔ loop ---

t = 1000 + 26 * 125
pads.setLoop(false)
eq('LOOP off → hold, pattern kept', [pads.phase, (sent.at(-1) as DrumLoopMsg).on], ['hold', false])
eq('hold shows no line', pads.pos(), -1)
pads.setLoop(true)
const onMsg = sent.at(-1) as DrumLoopMsg
eq('LOOP on restarts at the next bar boundary', [pads.phase, onMsg.on, onMsg.startStep >= 33], ['loop', true, true])
pads.setLoop(true) // already on — idempotent absolute command
eq('loop idempotent', (sent.at(-1) as DrumLoopMsg).on, true)

// --- cancel: REC while recording keeps the old pattern ---

pads.setLoop(false) // hold
const holdPattern = pads.patternHits().length
pads.setBars(4)
pads.startRec()
const holdStart = sent.at(-1) as DrumLoopMsg
eq('REC over a held pattern starts it at the boundary (hear what you record over)', [pads.phase, holdStart.on, holdStart.startStep % 16, holdStart.startStep > pads.gridStep()!], ['wait', true, 0, true])
eq('the overdub keeps the pattern length, not the selector', [pads.patternBars, pads.viewBars()], [1, 1])
pads.stopRec()
eq('cancel while armed returns to hold, the old pattern survives', [pads.phase, pads.loopOn, (sent.at(-1) as DrumLoopMsg).on, pads.patternHits().length], ['hold', false, false, holdPattern])
pads.setBars(1)

// --- REC over a PLAYING loop keeps it playing (overdub) ---

{
  const m2: (NoteMsg | DrumLoopMsg | ParamMsg)[] = []
  let now = 1000
  const p = new DrumPads(
    { send: (m) => m2.push(m), now: () => now, transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true } },
    { bars: 2, pattern: [[0, 0]], on: true, startStep: 0 },
  )
  eq('hydrated loop is playing', [p.phase, p.loopOn], ['loop', true])
  p.startRec() // g = 8 → opens at 16, mid-cycle of the 32-step loop
  eq('REC over a playing loop sends nothing (the loop keeps playing)', [m2.length, p.loopOn, p.phase], [0, true, 'wait'])
  eq('armed over a playing loop: the playhead keeps moving', p.pos(), 0.25)
  now = 1000 + 8 * 125 // g = 16
  p.advance()
  p.hit(1, 3) // loop step 16
  now = 1000 + 24 * 125 + 5 // g = 32.04 — the loop's own wrap
  p.advance()
  const m = m2.at(-1) as DrumLoopMsg
  eq('first wrap after a mid-cycle start: overdub sent on the loop anchor', [m.startStep, m.hits, m.on], [0, [[0, 0], [16, 3]], true])
  p.stopRec()
  eq('stop keeps the loop playing', [p.phase, p.loopOn], ['loop', true])
}

// --- a take stopped before its first wrap starts at the cycle end ---

{
  const m2: (NoteMsg | DrumLoopMsg | ParamMsg)[] = []
  let now = 1000
  const p = new DrumPads({ send: (m) => m2.push(m), now: () => now, transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true } })
  p.setBars(1)
  p.startRec() // opens at 16
  now = 1000 + 9 * 125 // g = 17
  p.hit(1, 2)
  p.stopRec()
  const m = m2.at(-1) as DrumLoopMsg
  eq('early stop: loop on from the end of the cycle', [p.phase, m.on, m.startStep, m.hits], ['loop', true, 32, [[1, 2]]])
  const q = new DrumPads({ send: (x) => m2.push(x), now: () => now, transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true } })
  const sentBefore = m2.length
  q.startRec()
  q.advance()
  q.stopRec()
  eq('an empty take stops back to idle, nothing sent', [q.phase, q.loopOn, m2.length], ['idle', false, sentBefore])
}

// --- clear ---

pads.clear()
const clearMsg = sent.at(-1) as DrumLoopMsg
eq('clear drops the pattern and tells the host', [pads.phase, clearMsg.on, clearMsg.hits], ['idle', false, []])

// --- cache: the pattern survives an instrument switch ---

pads.startRec() // g = 34 → window [48, 64)
eq('re-arming after clear', pads.phase, 'wait')
t = 1000 + 42 * 125 // g = 50 — the window opens
pads.advance()
eq('window opens on the local clock', pads.phase, 'rec')
pads.hit(30, 5) // loop step 2
t = 1000 + 60 * 125 // g = 68 ≥ 64 — wraps
pads.advance()
pads.stopRec()
const cached = pads.cache()
eq('cache carries pattern + phase anchor', [cached.bars, cached.on, cached.pattern], [1, true, [[2, 5]]])
const pads2 = new DrumPads(io, cached)
eq('a fresh instance hydrates into loop', [pads2.phase, pads2.loopOn], ['loop', true])
pads2.setLoop(false)
eq('hydrated instance can stop the host loop', (sent.at(-1) as DrumLoopMsg).on, false)

// --- snapshot: restores pattern + phase after a reconnect/host reload ---

t = 1000 + 300 * 125 // deep into a loop whose cycle is 16 steps
const g = pads2.gridStep()!
const snap = pads2.snapshot()
eq('snapshot re-declares the kit first', [snap.length, snap[0].type, (snap[0] as ParamMsg).id], [2, 'param', 'kit'])
const snapMsg = snap[1] as DrumLoopMsg
const span = 16
eq('snapshot keeps the loop phase (start ≡ original, at/just before now)', ((snapMsg.startStep - 64) % span + span) % span, 0)
eq('snapshot start is not in the future', snapMsg.startStep <= g, true)
eq('snapshot carries pattern and state', [snapMsg.on, snapMsg.hits], [false, [[2, 5]]])
pads2.clear()
eq('empty pattern → the snapshot carries only the kit', pads2.snapshot().map((m) => m.type), ['param'])

// --- seq via io.nextSeq: page-level, shared with notes ---

{
  const sw: (NoteMsg | DrumLoopMsg | ParamMsg)[] = []
  let sharedSeq = 0
  const mk = () =>
    new DrumPads({
      send: (m) => sw.push(m),
      now: () => 5000,
      nextSeq: () => ++sharedSeq,
      transport: { bpm: 120, t: 5000, step: 8, outMs: 0, ready: true },
    })
  const a = mk()
  a.hit(1, 0)
  a.lift(1)
  const b = mk() // the switch: fresh instance, same page
  b.hit(1, 1)
  eq('switched instance keeps the page-level seq', sw.map((m) => (m as NoteMsg).seq), [1, 2, 3])
  eq('drum count shared by both ends', DRUM_COUNT, 8)
}

// --- timeline taps: toggle a note in the pattern ---

{
  const m: (NoteMsg | DrumLoopMsg | ParamMsg)[] = []
  const tr = { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true }
  const p = new DrumPads({ send: (x) => m.push(x), now: () => 1000, transport: tr })
  p.setBars(1)
  eq('empty timeline shows the bars selector', p.viewBars(), 1)
  p.toggleStep(3.7, 2.2)
  eq('tap adds the note at the floored cell', p.patternHits(), [[3, 2]])
  eq('first tap fixes the pattern length and parks it in hold', [p.patternBars, p.phase, p.loopOn], [1, 'hold', false])
  eq('tap sends the edited pattern', [(m.at(-1) as DrumLoopMsg).hits, (m.at(-1) as DrumLoopMsg).bars], [[[3, 2]], 1])
  p.setBars(4)
  eq('a pattern keeps its own length on screen', p.viewBars(), 1)
  p.toggleStep(3, 5)
  eq('a second drum on the same step stacks', p.patternHits(), [[3, 2], [3, 5]])
  p.toggleStep(3, 2)
  eq('tap on an existing note removes it', p.patternHits(), [[3, 5]])
  const before = m.length
  p.toggleStep(16, 0)
  p.toggleStep(0, 8)
  p.toggleStep(-1, 0)
  eq('taps outside the grid are ignored', [m.length, p.patternHits()], [before, [[3, 5]]])
  p.setLoop(true)
  const start = (m.at(-1) as DrumLoopMsg).startStep
  p.toggleStep(7, 1)
  eq('editing a playing loop keeps it on, same phase', [(m.at(-1) as DrumLoopMsg).on, (m.at(-1) as DrumLoopMsg).startStep], [true, start])
  p.startRec()
  const rec = m.length
  p.toggleStep(9, 1)
  eq('no edits while a take is armed', m.length, rec)
  p.stopRec()
  eq('the pattern is untouched after the cancel', p.patternHits(), [[3, 5], [7, 1]])
  p.toggleStep(3, 5)
  p.toggleStep(7, 1)
  eq('removing the last note clears', [p.phase, p.patternHits(), (m.at(-1) as DrumLoopMsg).hits], ['idle', [], []])
  eq('after a clear the selector drives the timeline again', p.viewBars(), 4)
}

// --- host Drums: loopView (the dashboard card source) ---
// No AudioContext under node — loopView must not need one: it reads the
// same wall-clock grid the scheduler re-pins the ctx to every tick.

{
  let wall = 1000
  const transport = new Transport(() => wall)
  const engine = new Drums(new AudioHost(), transport)
  const anchor = 1100 // transport anchors step 0 at construction + 100 ms
  const stepMs = 150 // 100 bpm, 16ths
  const at = (step: number) => anchor + step * stepMs

  eq('loopView: null without a pattern', engine.loopView('p1'), null)
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 16, hits: [[0, 0], [3, 2]], on: true, t: 0 })
  wall = at(16)
  {
    const v = engine.loopView('p1')!
    eq('loopView: pattern, phase, on', [v.bars, v.startStep, [...v.hits], v.on, v.currentStep], [1, 16, [[0, [0]], [3, [2]]], true, 0])
  }
  wall = at(20.9)
  eq('loopView: audible step follows the grid', engine.loopView('p1')!.currentStep, 4)
  wall = at(33)
  eq('loopView: step wraps the loop cycle', engine.loopView('p1')!.currentStep, 1)
  wall = at(10)
  eq('loopView: before the start step nothing sounds yet', engine.loopView('p1')!.currentStep, null)
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 16, hits: [[0, 0]], on: false, t: 0 })
  wall = at(20)
  {
    const v = engine.loopView('p1')!
    eq('loopView: hold keeps the pattern, nothing audible', [v.bars, v.startStep, [...v.hits], v.on, v.currentStep], [1, 16, [[0, [0]]], false, null])
  }
  engine.setLoop('p1', { type: 'drumloop', bars: 2, startStep: 32, hits: [], on: true, t: 0 })
  eq('loopView: empty pattern drops out of the card', engine.loopView('p1'), null)
  {
    // the scheduler cursor: an edit of the playing loop keeps it, a new run rewinds it
    const cursor = () => (engine as unknown as { loops: Map<string, { nextStep: number }> }).loops.get('p1')!.nextStep
    engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 16, hits: [[0, 0]], on: true, t: 0 })
    const lp = (engine as unknown as { loops: Map<string, { nextStep: number }> }).loops.get('p1')!
    lp.nextStep = 40 // as if the scheduler had run up to step 40
    engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 16, hits: [[0, 0], [4, 1]], on: true, t: 0 })
    eq('edit of the playing loop keeps the scheduler cursor', cursor(), 40)
    engine.setLoop('p1', { type: 'drumloop', bars: 2, startStep: 16, hits: [[0, 0]], on: true, t: 0 })
    eq('a new loop length restarts from the start step', cursor(), 16)
    lp.nextStep = 40
    engine.setLoop('p1', { type: 'drumloop', bars: 2, startStep: 48, hits: [[0, 0]], on: true, t: 0 })
    eq('a new start step restarts from it', cursor(), 48)
    engine.setLoop('p1', { type: 'drumloop', bars: 2, startStep: 48, hits: [[0, 0]], on: false, t: 0 })
    lp.nextStep = 60
    engine.setLoop('p1', { type: 'drumloop', bars: 2, startStep: 48, hits: [[0, 0]], on: true, t: 0 })
    eq('LOOP on after hold restarts from the start step', cursor(), 48)
  }
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 16, hits: [[0, 0]], on: true, t: 0 })
  engine.releaseAll('p1')
  eq('loopView: bye drops the card grid', engine.loopView('p1'), null)
}

// --- phone: a hit in the window's last half step wraps to step 0 ---

{
  const m: (NoteMsg | DrumLoopMsg | ParamMsg)[] = []
  let now = 1000
  const p = new DrumPads({
    send: (msg) => m.push(msg),
    now: () => now,
    transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true },
    offset: () => 0,
  })
  p.setBars(1)
  p.startRec() // window [16, 32)
  now = 1000 + 8 * 125
  p.advance()
  now = 1000 + 23.7 * 125 // g = 31.7 → rounds onto the next cycle
  p.hit(1, 5)
  now = 1000 + 24 * 125
  p.advance()
  eq('last-half-step hit wraps to loop step 0', (m.at(-1) as DrumLoopMsg).hits, [[0, 5]])
  now = 1000 + 39.7 * 125 // g = 47.7 — the next cycle's last half step
  p.hit(2, 1)
  now = 1000 + 40 * 125
  p.advance()
  eq('…on every recording cycle', (m.at(-1) as DrumLoopMsg).hits, [[0, 5], [0, 1]])
}

// --- host Drums with a fake AudioContext: suspended clock, same run,
// --- parse-then-commit ---

{
  let wall = 1000
  const ctx = new FakeContext()
  const engine = new Drums(fakeAudioHost(ctx), new Transport(() => wall))
  const at = (step: number) => 1100 + step * 150
  const cursor = () => (engine as unknown as { loops: Map<string, { nextStep: number }> }).loops.get('p1')!.nextStep

  ctx.state = 'suspended'
  wall = at(16) - 10
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 16, hits: [[0, 0]], on: true, t: 0 })
  tick(engine)
  eq('suspended context: nothing scheduled', [engine.debugState('p1').played, ctx.of('osc').length], [0, 0])
  eq('suspended context: the cursor still follows the grid', cursor(), 17)
  wall = at(32) - 10
  tick(engine)
  ctx.state = 'running'
  ctx.currentTime = 5
  wall = at(48) - 10
  tick(engine)
  eq('resume: only the due step plays, no burst of the missed ones', engine.debugState('p1').played, 1)

  // a snapshot re-declares the run with a start a whole number of cycles later
  const before = engine.debugState('p1').played
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 48, hits: [[0, 0]], on: true, t: 0 })
  eq('a snapshot start whole cycles later is the same run (cursor kept)', cursor(), 49)
  tick(engine)
  eq('the same run does not replay the scheduled hit', engine.debugState('p1').played, before)
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 40, hits: [[0, 0]], on: true, t: 0 })
  eq('a start off the cycle is a new run', cursor(), 40)
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 16, hits: [[0, 0]], on: true, t: 0 })
  ;(engine as unknown as { loops: Map<string, { nextStep: number }> }).loops.get('p1')!.nextStep = 50
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 64, hits: [[0, 0]], on: true, t: 0 })
  eq('a congruent start in the future still waits for it', cursor(), 64)

  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 16, hits: [[0, 0], [4, 1]], on: true, t: 0 })
  engine.setLoop('p1', { type: 'drumloop', bars: 4, startStep: 16, hits: 'junk' as unknown as [number, number][], on: true, t: 0 })
  eq('non-array hits: dropped whole, the loop is untouched', [engine.debugState('p1').bars, engine.debugState('p1').recorded], [1, 2])
  engine.setLoop('p1', { type: 'drumloop', bars: 4, startStep: NaN, hits: [[0, 0]], on: true, t: 0 })
  eq('non-finite start: dropped whole', engine.debugState('p1').bars, 1)
  engine.setLoop('p1', { type: 'drumloop', bars: 2, startStep: 16, hits: [null, [3, 1]] as unknown as [number, number][], on: true, t: 0 })
  eq('a malformed hit is skipped, the rest commits', [engine.debugState('p1').bars, engine.debugState('p1').recorded], [2, 1])
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
