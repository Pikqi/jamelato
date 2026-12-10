// Unit tests for the XY pad volume gate (phone drawing logic + host
// validation and scheduler cursor):
// node --experimental-strip-types test/gate.test.ts
import { Gate } from '../src/phone/gate.ts'
import { GateLoops, validGateLoop } from '../src/host/gate.ts'
import { Engine } from '../src/host/engine.ts'
import { AudioHost } from '../src/host/audio.ts'
import { Transport } from '../src/host/transport.ts'
import { FakeContext, fakeAudioHost, tick } from './fakeAudio.ts'
import { GATE_CELLS_PER_BAR } from '../src/shared/gate.ts'
import type { GateLoopMsg } from '../src/shared/protocol.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

// --- phone: drawing ---

const sent: GateLoopMsg[] = []
const tr = { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true }
const gate = new Gate({ send: (m) => sent.push(m), now: () => 1000, transport: tr })

eq('a fresh gate is fully open, 64 cells per bar', [gate.phase, gate.env.length, gate.env.every((v) => v === 1)], ['idle', 2 * GATE_CELLS_PER_BAR, true])
eq('a fresh gate declares nothing on link-up', gate.snapshot(), [])
gate.drawDown(10.6, 0.5)
eq('press sets the cell under the pointer, nothing sent yet', [gate.env[10], sent.length], [0.5, 0])
gate.drawMove(14.2, 0.1)
eq('a drag fills the skipped cells along the line', gate.env.slice(10, 15).map((v) => +v.toFixed(2)), [0.5, 0.4, 0.3, 0.2, 0.1])
gate.drawMove(12, 1.7)
eq('drawing back left overwrites, values clamp to 1', gate.env.slice(12, 15).map((v) => +v.toFixed(2)), [1, 0.55, 0.1])
gate.drawMove(-50, -1)
eq('a drag past the start clamps to cell 0 and value 0', [gate.env[0], gate.env[11] < 1], [0, true])
gate.drawUp()
eq('release sends the curve once and parks it in hold', [sent.length, gate.phase, sent[0].on, sent[0].env.length], [1, 'hold', false, 128])
gate.drawUp()
gate.drawMove(20, 0)
eq('no stroke after release: moves and a second release do nothing', [sent.length, gate.env[20]], [1, 1])
gate.drawDown(500, 0.2)
gate.drawUp()
eq('a press outside the graph is ignored', sent.length, 1)

// --- phone: the looper bar ---

gate.setLoop(true)
eq('LOOP on starts at the next bar boundary', [gate.phase, sent.at(-1)!.on, sent.at(-1)!.startStep], ['loop', true, 16])
gate.drawDown(30, 0.3)
gate.drawUp()
eq('drawing on a playing gate keeps it on, same phase', [sent.at(-1)!.on, sent.at(-1)!.startStep], [true, 16])
const drawn = [...gate.env]
gate.setBars(4)
eq('more bars repeat the drawn curve', [gate.env.length, gate.env.slice(128, 160).join() === drawn.slice(0, 32).join()], [256, true])
eq('a bars change is sent', sent.at(-1)!.bars, 4)
gate.setBars(1)
eq('fewer bars keep the start', gate.env.join() === drawn.slice(0, 64).join(), true)
gate.setBars(3)
eq('an invalid bars value is ignored', gate.bars, 1)
const snap = gate.snapshot()[0]
eq('snapshot re-declares the playing curve', [snap.on, snap.env.length, snap.bars], [true, 64, 1])
const cached = gate.cache()
const restored = new Gate({ send: () => {}, now: () => 1000, transport: tr }, cached)
eq('the cache restores curve, length and phase', [restored.bars, restored.phase, restored.env.join() === gate.env.join()], [1, 'loop', true])
gate.setLoop(false)
eq('LOOP off opens the gate on the host, curve kept', [gate.phase, sent.at(-1)!.on, gate.env[30] < 1], ['hold', false, true])
gate.clear()
eq('CLEAR: flat open curve, loop off, sent', [gate.phase, gate.env.every((v) => v === 1), sent.at(-1)!.on], ['idle', true, false])
eq('a corrupt cache is ignored', new Gate({ send: () => {} }, { bars: 2, env: [0.5], on: true, startStep: 0 }).phase, 'idle')

// --- host: validation ---

const msg = (over: Partial<GateLoopMsg>): GateLoopMsg => ({
  type: 'gateloop', bars: 1, startStep: 16, env: new Array(64).fill(0.5), on: true, t: 0, ...over,
})
eq('valid curve accepted', validGateLoop(msg({})), true)
eq('wrong length rejected', validGateLoop(msg({ env: new Array(63).fill(0.5) })), false)
eq('bars 3 rejected', validGateLoop(msg({ bars: 3, env: new Array(192).fill(0.5) })), false)
eq('out-of-range value rejected', validGateLoop(msg({ env: [...new Array(63).fill(0.5), 1.5] })), false)
eq('NaN rejected', validGateLoop(msg({ env: [...new Array(63).fill(0.5), NaN] })), false)

// --- host: the scheduler cursor (no AudioContext under node) ---

{
  let wall = 1000
  const transport = new Transport(() => wall)
  const loops = new GateLoops(new AudioHost(), transport)
  const stepMs = 150 // 100 bpm
  const at = (step: number) => 1100 + step * stepMs
  wall = at(40)
  loops.setLoop('p1', msg({ startStep: 16 }))
  eq('a new run starts at the current cell, not the old start', loops.debugState('p1')!.nextCell, 160)
  loops.setLoop('p1', msg({ startStep: 64 }))
  eq('a future start waits for it', loops.debugState('p1')!.nextCell, 256)
  ;(loops as unknown as { loops: Map<string, { nextCell: number }> }).loops.get('p1')!.nextCell = 300
  loops.setLoop('p1', msg({ startStep: 64, env: new Array(64).fill(0.2) }))
  eq('an edit of the playing curve keeps the cursor', loops.debugState('p1')!.nextCell, 300)
  loops.setLoop('p1', msg({ startStep: 64, bars: 2, env: new Array(128).fill(0.2) }))
  eq('a new length restarts', loops.debugState('p1')!.nextCell, 256)
  loops.setLoop('p1', msg({ on: false }))
  eq('off is stored', loops.debugState('p1')!.on, false)
  loops.setLoop('p1', msg({ env: [2] }))
  eq('an invalid curve changes nothing', loops.debugState('p1')!.on, false)
  loops.release('p1')
  eq('release drops the curve', loops.debugState('p1'), null)
}

// --- the pad engine routes gateloop to its gate, ignores other loops ---

{
  const engine = new Engine(new AudioHost(), new Transport(() => 1000))
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 0, hits: [[0, 0]], on: true, t: 0 })
  eq('a drum loop is not the pad engine\'s', engine.gate!.debugState('p1'), null)
  engine.setLoop('p1', msg({}))
  eq('gateloop reaches the gate', engine.gate!.debugState('p1')!.on, true)
  engine.releaseAll('p1')
  eq('bye drops the gate', engine.gate!.debugState('p1'), null)
  eq('no transport, no gate (plain engine)', new Engine(new AudioHost()).gate, null)
}


// --- host: a suspended context schedules nothing (no burst on resume) ---

{
  let wall = 1000
  const ctx = new FakeContext()
  const loops = new GateLoops(fakeAudioHost(ctx), new Transport(() => wall))
  const at = (step: number) => 1100 + step * 150
  ctx.state = 'suspended'
  wall = at(16) - 10
  loops.setLoop('p1', msg({ startStep: 16 }))
  tick(loops)
  const node = ctx.of('gain')[0]
  const targets = () => node.gain.events.filter((e) => e[0] === 'target')
  eq('suspended: no gain target scheduled', targets().length, 0)
  eq('suspended: the cursor still follows the grid', loops.debugState('p1')!.nextCell, 68)
  ctx.state = 'running'
  ctx.currentTime = 5
  wall = at(32) - 10
  tick(loops)
  eq('resume: only cells due now (+ late grace) are scheduled', [targets().length, targets().every((e) => e[2] >= 5 - 0.05)], [5, true])
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
