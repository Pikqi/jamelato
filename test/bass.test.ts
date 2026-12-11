// Unit tests for the bass instrument: the phone-side local looper
// (Bass — grid reconstruction, phase machine, gate lengths, bassloop
// messages) and the host engine's pattern validation.
// Run: node --experimental-strip-types test/bass.test.ts
import { Bass } from '../src/phone/bass.ts'
import type { BassIO } from '../src/phone/bass.ts'
import { Bass as HostBass } from '../src/host/bass.ts'
import { AudioHost } from '../src/host/audio.ts'
import { Transport } from '../src/host/transport.ts'
import { FakeContext, fakeAudioHost, tick } from './fakeAudio.ts'
import { xToPitch, BASS_PITCH_COUNT } from '../src/shared/bass.ts'
import type { BassLoopMsg, NoteMsg } from '../src/shared/protocol.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

// The grid: at phone wall time t the (audible) grid step is
// g(t) = 8 + (t + 40 − 1000)/125 — 120 bpm (stepMs = 125), the sample at
// {t: 1000, step: 8}, the phone clock 40 ms behind the host, outMs = 0.

// --- shared pitch mapping ---

eq('xToPitch round-trips the phone mapping', [xToPitch(0), xToPitch(0.5), xToPitch(1)], [0, 5, 9])
eq('xToPitch clamps', [xToPitch(-1), xToPitch(2)], [0, 9])
eq('pitch count is 10 (two pentatonic octaves)', BASS_PITCH_COUNT, 10)

// --- Bass: free play (notes only, no pattern) ---

const sent: (NoteMsg | BassLoopMsg)[] = []
let vibes = 0
let t = 1000
const io: BassIO = {
  send: (m) => sent.push(m),
  vibrate: () => vibes++,
  now: () => t,
  transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true },
  offset: () => 40,
}
const bass = new Bass(io)

bass.hit(1, 0)
eq('hit sends note on (pitch 0 → x = 0)', sent.at(-1), {
  type: 'note', id: '1', on: true, x: 0, y: 0.5, t: 1000, seq: 1,
})
eq('hit vibrates', vibes, 1)
bass.hit(2, 99)
eq('pitch clamped from above', (sent.at(-1) as NoteMsg).x, 1)
bass.hit(3, -5)
eq('pitch clamped from below', (sent.at(-1) as NoteMsg).x, 0)
bass.hit(1, 4)
eq('duplicate pointer does not send', sent.length, 3)
eq('activeIds lists held pointers', bass.activeIds(), ['1', '2', '3'])
eq('pitchOf maps pointer to key', bass.pitchOf(2), 9)
t = 1050
bass.lift(2)
eq('lift sends note off', sent.at(-1), { type: 'note', id: '2', on: false, t: 1050, seq: 4 })
bass.lift(2)
eq('duplicate lift does not send', sent.length, 4)
bass.lift(1)
bass.lift(3)
eq('all lifted', bass.activeIds(), [])
eq('free play records no pattern', bass.patternNotes(), [])
eq('no countdown while idle', bass.countdownSec(), null)

// --- Bass: the local grid (same math as DrumPads) ---

t = 1000
eq('grid step at the sample time (+ Cristian offset)', bass.gridStep(), 8 + 40 / 125)
io.transport!.outMs = 125
eq('grid step compensates the host output latency', bass.gridStep(), 8 + (40 - 125) / 125)
io.transport!.outMs = 0

// --- the phase machine: REC → wait → rec → loop, gate lengths included ---

const notesBefore = sent.length
bass.setBars(1)
bass.setBars(3) // invalid — ignored
eq('bars setting is local and validated', bass.bars, 1)

bass.startRec() // g = 8.32 → window [16, 32)
eq('REC arms instantly (no message)', sent.length, notesBefore)
eq('armed phase', bass.phase, 'wait')
eq('countdown: seconds until the window opens', bass.countdownSec(), 0.96)
t = 1000 + 4 * 125 // g = 12.32
eq('countdown ticks down on the local grid', Math.round(bass.countdownSec()! * 1000) / 1000, 0.46)

// a key held while the window opens is part of the take from step 0 —
// hold the first note, press REC, and the pattern starts right on the bar
bass.hit(5, 3)
eq('wait-phase touch sends its note', (sent.at(-1) as NoteMsg).on, true)
t = 2010 // g = 16.4 — past the boundary
bass.advance()
eq('window opens on the local clock', bass.phase, 'rec')
eq('countdown is over once the window opens', bass.countdownSec(), null)
eq('a key held into the window is recorded from step 0', bass.patternNotes(), [[0, 3, 1]])
t = 2062.5 // g = 16.82
bass.lift(5) // the lift quantizes onto step 0 → a one-step gate
eq('the held note keeps its gate from the lift', bass.patternNotes(), [[0, 3, 1]])

t = 2000 // g = 16.32 → loop step 0
bass.hit(10, 0)
t = 2250 // g = 18.32
bass.lift(10) // the quantized lift lands two steps after the touch
eq('gate length from the quantized lift', bass.patternNotes(), [[0, 0, 2]])

t = 2250 // g = 18.32 → loop step 2
bass.hit(11, 2)
t = 2062.5 // g = 16.82 — the lift quantizes back onto the touch step
bass.lift(11)
eq('a tap shorter than a step rounds up to 1', bass.patternNotes(), [[0, 0, 2], [2, 2, 1]])

t = 2500 // g = 20.32 → loop step 4 — held across the close
bass.hit(12, 9)
eq('live preview grows locally', bass.patternNotes().length, 3)
t = 3050 // g = 24.72 — still inside the window
eq('still recording mid-window', bass.phase, 'rec')
eq('rec position sweeps the window', Math.round(bass.pos() * 100), 54)

t = 4050 // g = 32.72 — the cycle wraps
bass.advance()
eq('the recording keeps going after the wrap', bass.phase, 'rec')
const loopMsg = sent.at(-1) as BassLoopMsg
eq('bassloop sent at the wrap', loopMsg.type, 'bassloop')
eq('loop starts at the wrap (seamless phase)', loopMsg.startStep, 32)
eq('a note held across the wrap runs to the loop end', loopMsg.hits, [[0, 0, 2], [2, 2, 1], [4, 9, 12]])
eq('loop is on', [loopMsg.on, bass.loopOn], [true, true])
eq('loop bars follow the recording length', loopMsg.bars, 1)
// the held pointer lifts AFTER the wrap — only its off goes out, the
// pattern is untouched
bass.lift(12)
eq('late lift only releases the voice', (sent.at(-1) as NoteMsg).on, false)
eq('late lift does not touch the committed pattern', bass.patternNotes(), [[0, 0, 2], [2, 2, 1], [4, 9, 12]])
// a key pressed in the cycle's last half step starts the NEXT cycle: the
// coming wrap must not stretch it over the whole loop
t = 4050 + 15 * 125 // g = 47.72 → rounds onto the next cycle's step 0
bass.hit(13, 7)
t = 4050 + 15.6 * 125 // g = 48.32 → past the wrap
bass.lift(13)
eq('a last-half-step key wraps to step 0 with its own gate', bass.patternNotes(), [[0, 7, 1], [2, 2, 1], [4, 9, 12]])
bass.stopRec()
eq('REC again stops, the loop keeps playing', [bass.phase, bass.loopOn, (sent.at(-1) as BassLoopMsg).startStep], ['loop', true, 32])

// --- LOOP button: hold ↔ loop ---

t = 4250 // g = 34.32
bass.setLoop(false)
eq('LOOP off → hold, pattern kept', [bass.phase, (sent.at(-1) as BassLoopMsg).on], ['hold', false])
eq('hold shows no line', bass.pos(), -1)
bass.setLoop(true)
const onMsg = sent.at(-1) as BassLoopMsg
eq('LOOP on restarts at the next bar boundary', [bass.phase, onMsg.on, onMsg.startStep >= 35], ['loop', true, true])
bass.setLoop(true) // already on — idempotent absolute command
eq('loop idempotent', (sent.at(-1) as BassLoopMsg).on, true)

// --- REC over a held line: cancel while armed, overdub, stop ---

bass.setLoop(false) // hold
const holdPattern = bass.patternNotes()
bass.startRec() // g = 34.32 → opens at 48
const holdStart = sent.at(-1) as BassLoopMsg
eq('REC over a held line starts it at the boundary', [bass.phase, holdStart.on, holdStart.startStep], ['wait', true, 48])
bass.stopRec()
eq('cancel while armed → hold, line untouched', [bass.phase, bass.loopOn, (sent.at(-1) as BassLoopMsg).on, bass.patternNotes()], ['hold', false, false, holdPattern])
bass.startRec() // opens at 48 again, the loop anchored there
t = 7000 // g = 56.32 → loop step 8
bass.advance()
eq('the overdub opens', bass.phase, 'rec')
bass.hit(20, 3) // lands inside [4, 9, 12] — the pointer stays DOWN through the stop
eq('overdub: a new note cuts short the note it lands in', bass.patternNotes(), [[0, 7, 1], [2, 2, 1], [4, 9, 4], [8, 3, 1]])
t = 7250 // g = 58.32 → loop step 10
bass.stopRec()
const stopMsg = sent.at(-1) as BassLoopMsg
eq('stop: a held key ends at the stop, the loop keeps playing', [bass.phase, bass.loopOn, stopMsg.startStep, stopMsg.hits], ['loop', true, 48, [[0, 7, 1], [2, 2, 1], [4, 9, 4], [8, 3, 2]]])
// the still-held pointer joins the next take where it opens, not at the
// position of the old note
bass.startRec() // g = 58.32 → opens at 64 = the loop's step 0
t = 7960 // g = 64.32 — the take opens, pointer 20 still down
bass.advance()
eq('a key held into the take joins it at the opening step', bass.patternNotes(), [[0, 3, 1], [2, 2, 1], [4, 9, 4], [8, 3, 2]])
t = 8375 // g = 67.32
bass.lift(20)
eq('its lift sets the gate, replacing what it covers', bass.patternNotes(), [[0, 3, 3], [4, 9, 4], [8, 3, 2]])
bass.stopRec()
eq('the pointer lifts clean', bass.activeIds(), [])

// --- REC over a PLAYING loop keeps it playing (overdub) ---

{
  const m2: (NoteMsg | BassLoopMsg)[] = []
  const p = new Bass(
    { send: (m) => m2.push(m), now: () => 1000, transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true } },
    { bars: 1, pattern: [[0, 0, 1]], on: true, startStep: 32 },
  )
  eq('hydrated loop is playing', [p.phase, p.loopOn], ['loop', true])
  p.startRec()
  eq('REC over a playing loop sends nothing, the loop plays on', [m2.length, p.loopOn, p.phase], [0, true, 'wait'])
  p.stopRec()
  eq('cancel while armed → still looping, line intact', [p.phase, p.loopOn, p.patternNotes(), m2.length], ['loop', true, [[0, 0, 1]], 0])
}

// --- clear ---

bass.clear()
const clearMsg = sent.at(-1) as BassLoopMsg
eq('clear drops the pattern and tells the host', [bass.phase, clearMsg.on, clearMsg.hits], ['idle', false, []])

// --- cache: the pattern survives an instrument switch ---

t = 4050 // g = 32.72
bass.startRec() // window [48, 64)
t = 6250 // g = 50.32 — the window opens
bass.advance()
eq('window opens on the local clock', bass.phase, 'rec')
bass.hit(30, 5) // loop step 2
t = 6500 // g = 52.32
bass.lift(30) // len = 2
t = 8000 // g = 64.32 — wraps
bass.advance()
bass.stopRec()
const cached = bass.cache()
eq('cache carries pattern + phase anchor', [cached.bars, cached.on, cached.pattern], [1, true, [[2, 5, 2]]])
const bass2 = new Bass(io, cached)
eq('a fresh instance hydrates into loop', [bass2.phase, bass2.loopOn], ['loop', true])
bass2.setLoop(false)
eq('hydrated instance can stop the host loop', (sent.at(-1) as BassLoopMsg).on, false)

// --- snapshot: restores pattern + phase after a reconnect/host reload ---

t = 38500 // g = 308.32 — deep into a loop whose cycle is 16 steps
const g = bass2.gridStep()!
const snap = bass2.snapshot()
const snapMsg = snap[0]
const span = 16
eq('snapshot keeps the loop phase (start ≡ original, at/just before now)', ((snapMsg.startStep - 64) % span + span) % span, 0)
eq('snapshot start is not in the future', snapMsg.startStep <= g, true)
eq('snapshot carries pattern and state', [snapMsg.on, snapMsg.hits], [false, [[2, 5, 2]]])
bass2.clear()
eq('empty pattern → empty snapshot', bass2.snapshot(), [])

// --- seq via io.nextSeq: page-level, shared with notes ---

{
  const sw: (NoteMsg | BassLoopMsg)[] = []
  let sharedSeq = 0
  const mk = () =>
    new Bass({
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
}

// --- timeline taps: toggle a note in the line ---

{
  const m: (NoteMsg | BassLoopMsg)[] = []
  const tr = { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true }
  const p = new Bass({ send: (x) => m.push(x), now: () => 1000, transport: tr })
  p.setBars(1)
  eq('empty timeline shows the bars selector', p.viewBars(), 1)
  p.toggleStep(3.7, 2.4)
  eq('tap adds a one-step note at the floored cell', p.patternNotes(), [[3, 2, 1]])
  eq('first tap fixes the length and parks it in hold', [p.patternBars, p.phase, p.loopOn], [1, 'hold', false])
  eq('tap sends the edited line', (m.at(-1) as BassLoopMsg).hits, [[3, 2, 1]])
  p.toggleStep(3, 5)
  eq('mono: another pitch on the same step replaces the note', p.patternNotes(), [[3, 5, 1]])
  p.toggleStep(3, 5)
  eq('tap on the note removes it — last note clears', [p.patternNotes(), p.phase], [[], 'idle'])
  p.toggleStep(0, 1)
  p.toggleStep(4, 1)
  // a long recorded note: a tap inside it with its own pitch removes it,
  // another pitch cuts it short
  ;(p as unknown as { pattern: Map<number, [number, number]> }).pattern.set(8, [6, 6])
  p.toggleStep(10, 6)
  eq('tap inside a long note of the same pitch removes it', p.patternNotes(), [[0, 1, 1], [4, 1, 1]])
  ;(p as unknown as { pattern: Map<number, [number, number]> }).pattern.set(8, [6, 6])
  p.toggleStep(11, 3)
  eq('another pitch inside a long note cuts it short', p.patternNotes(), [[0, 1, 1], [4, 1, 1], [8, 6, 3], [11, 3, 1]])
  const before = m.length
  p.toggleStep(16, 0)
  p.toggleStep(0, BASS_PITCH_COUNT)
  p.toggleStep(0, -1)
  eq('taps outside the grid are ignored', m.length, before)
  p.setLoop(true)
  const start = (m.at(-1) as BassLoopMsg).startStep
  p.toggleStep(14, 0)
  eq('editing a playing loop keeps it on, same phase', [(m.at(-1) as BassLoopMsg).on, (m.at(-1) as BassLoopMsg).startStep], [true, start])
  p.startRec()
  const rec = m.length
  p.toggleStep(2, 2)
  eq('no edits while a take is armed', m.length, rec)
  p.stopRec()
  eq('the line is untouched after the cancel', p.patternNotes().length, 5)
}

// --- timeline drag: press + drag right sets the note length ---

{
  const m: (NoteMsg | BassLoopMsg)[] = []
  const tr = { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true }
  const p = new Bass({ send: (x) => m.push(x), now: () => 1000, transport: tr })
  p.setBars(1)
  p.editDown(2.5, 4)
  eq('press adds a one-step note, nothing sent yet', [p.patternNotes(), m.length], [[[2, 4, 1]], 0])
  p.editDrag(3.2)
  p.editDrag(5.9)
  eq('drag right stretches it to the pointer column', p.patternNotes(), [[2, 4, 4]])
  p.editDrag(0.5)
  eq('drag left of the start keeps one step', p.patternNotes(), [[2, 4, 1]])
  p.editDrag(30)
  eq('drag past the loop end clamps to it', p.patternNotes(), [[2, 4, 14]])
  p.editDrag(6)
  p.editUp()
  eq('release sends the line once', [m.length, (m.at(-1) as BassLoopMsg).hits], [1, [[2, 4, 5]]])
  p.editDown(10, 1)
  p.editDrag(15)
  p.editUp()
  p.editDown(4, 4) // inside the first note, same pitch
  p.editDrag(12)
  p.editUp()
  eq('dragging an existing note resizes it, up to the next note', p.patternNotes(), [[2, 4, 8], [10, 1, 6]])
  p.editDown(11, 1)
  p.editDrag(11.8) // still the pressed cell: a tap
  p.editUp()
  eq('a tap without leaving the cell removes the note', p.patternNotes(), [[2, 4, 8]])
  p.startRec()
  const rec = m.length
  p.editDown(0, 0)
  p.editDrag(5)
  p.editUp()
  eq('no gesture while a take is armed', m.length, rec)
  p.stopRec()
}

// --- host Bass: pattern validation + held contract (no AudioContext
// under node — the voice is a no-op, the bookkeeping must still hold) ---

{
  let wall = 1000
  const transport = new Transport(() => wall)
  const engine = new HostBass(new AudioHost(), transport)

  eq('debugState: empty without a pattern', engine.debugState('p1').recorded, 0)
  engine.setLoop('p1', {
    type: 'bassloop', bars: 3, startStep: 16,
    hits: [[0, 0, 2], [18, 99, -5], [1, 0, 99], [-4, 1, 1]],
    on: true, t: 0,
  })
  {
    const s = engine.debugState('p1')
    // bars 3 invalid → 2 (32 steps); pitch 99 → 9, len -5 → 1; len 99
    // clamped to the loop end; step -4 clamps to 0 and (last write wins)
    // replaces the first note there
    eq('bars clamped to 2, three steps stored', [s.bars, s.recorded, s.loopOn, s.played], [2, 3, true, 0])
    eq('pitch/length/step clamped into the pattern', s.notes, [[0, 1, 1], [18, 9, 1], [1, 0, 31]])
  }
  engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 16, hits: [[0, 0, 1]], on: false, t: 0 })
  eq('on: false keeps the pattern, stops playback', [engine.debugState('p1').loopOn, engine.debugState('p1').recorded], [false, 1])
  engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 16, hits: [], on: true, t: 0 })
  eq('empty pattern drops the loop', engine.debugState('p1').recorded, 0)
  {
    // the scheduler cursor: an edit of the playing loop keeps it, a new run rewinds it
    engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 16, hits: [[0, 0, 1]], on: true, t: 0 })
    const lp = (engine as unknown as { loops: Map<string, { nextStep: number }> }).loops.get('p1')!
    lp.nextStep = 40
    engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 16, hits: [[0, 0, 1], [4, 2, 1]], on: true, t: 0 })
    eq('edit of the playing loop keeps the scheduler cursor', lp.nextStep, 40)
    engine.setLoop('p1', { type: 'bassloop', bars: 2, startStep: 16, hits: [[0, 0, 1]], on: true, t: 0 })
    eq('a new loop length restarts from the start step', lp.nextStep, 16)
    lp.nextStep = 40
    engine.setLoop('p1', { type: 'bassloop', bars: 2, startStep: 48, hits: [[0, 0, 1]], on: true, t: 0 })
    eq('a new start step restarts from it', lp.nextStep, 48)
  }

  engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 16, hits: [[0, 0, 1]], on: true, t: 0 })
  engine.releaseAll('p1')
  eq('bye drops the loop state', engine.debugState('p1').recorded, 0)

  // the held contract (hasVoice/activeIds) must hold even without a
  // context — the heartbeat relies on it
  engine.noteOn('p1', '7', 0.3, 0.5)
  eq('noteOn without ctx still registers the held id', [engine.hasVoice('p1', '7'), engine.activeIds('p1')], [true, ['7']])
  engine.noteOff('p1', '7')
  eq('noteOff clears the held id', engine.hasVoice('p1', '7'), false)
}


// --- host Bass with a fake AudioContext: suspended clock, same run,
// --- parse-then-commit ---

{
  let wall = 1000
  const ctx = new FakeContext()
  const engine = new HostBass(fakeAudioHost(ctx), new Transport(() => wall))
  const at = (step: number) => 1100 + step * 150
  const cursor = () => (engine as unknown as { loops: Map<string, { nextStep: number }> }).loops.get('p1')!.nextStep

  ctx.state = 'suspended'
  wall = at(16) - 10
  engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 16, hits: [[0, 0, 1]], on: true, t: 0 })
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

  const before = engine.debugState('p1').played
  engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 48, hits: [[0, 0, 1]], on: true, t: 0 })
  eq('a snapshot start whole cycles later is the same run (cursor kept)', cursor(), 49)
  tick(engine)
  eq('the same run does not replay the scheduled note', engine.debugState('p1').played, before)
  engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 40, hits: [[0, 0, 1]], on: true, t: 0 })
  eq('a start off the cycle is a new run', cursor(), 40)

  engine.setLoop('p1', { type: 'bassloop', bars: 1, startStep: 16, hits: [[0, 0, 1], [4, 1, 2]], on: true, t: 0 })
  engine.setLoop('p1', { type: 'bassloop', bars: 4, startStep: 16, hits: { length: 1 } as unknown as [number, number, number][], on: true, t: 0 })
  eq('non-array hits: dropped whole, the loop is untouched', [engine.debugState('p1').bars, engine.debugState('p1').recorded], [1, 2])
  engine.setLoop('p1', { type: 'bassloop', bars: 4, startStep: Infinity, hits: [[0, 0, 1]], on: true, t: 0 })
  eq('non-finite start: dropped whole', engine.debugState('p1').bars, 1)
  engine.setLoop('p1', { type: 'bassloop', bars: 2, startStep: 16, hits: [7, [3, 1, 1]] as unknown as [number, number, number][], on: true, t: 0 })
  eq('a malformed note is skipped, the rest commits', [engine.debugState('p1').bars, engine.debugState('p1').notes], [2, [[3, 1, 1]]])
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
