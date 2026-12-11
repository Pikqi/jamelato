// Unit tests for the shaker instrument: the phone-side envelope + live
// stream + local looper (Shaker) and the host's pure parts (validation,
// loop step math, storage — no AudioContext under node).
// Run: node --experimental-strip-types test/shaker.test.ts
import { Shaker, type ShakerIO } from '../src/phone/shaker.ts'
import { Shaker as HostShaker, validShakeLoop, loopStepOf, renderBeads, beadWeights } from '../src/host/shaker.ts'
import { AudioHost } from '../src/host/audio.ts'
import { Transport } from '../src/host/transport.ts'
import { FakeContext, fakeAudioHost, tick, type FakeNode } from './fakeAudio.ts'
import type { NoteMsg, ShakeLoopMsg } from '../src/shared/protocol.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

const NOTE = (m: unknown) => m as NoteMsg
const LOOP = (m: unknown) => m as ShakeLoopMsg

// the fake clock and the 60 Hz sensor cadence
let t = 1000
const TICK = 1000 / 60
const mkIO = (): { io: ShakerIO; sent: (NoteMsg | ShakeLoopMsg)[] } => {
  const sent: (NoteMsg | ShakeLoopMsg)[] = []
  const io: ShakerIO = { send: (m) => sent.push(m), now: () => t }
  return { io, sent }
}

// --- the energy envelope ---

{
  const { io, sent } = mkIO()
  const s = new Shaker(io)
  // gravity alone (1 g, constant) at 60 Hz for 2 s: the high-pass drops it
  for (let i = 0; i < 120; i++) {
    t += TICK
    s.pushSample(0, 0, 1, t)
    s.advance()
  }
  eq('gravity is rejected (energy stays silent)', s.energy < 0.01, true)
  eq('a still phone sends nothing', sent.length, 0)
  eq('a still phone holds nothing', s.activeIds(), [])

  // hand tremor: ±0.08 g jitter around gravity stays under the noise gate
  for (let i = 0; i < 60; i++) {
    t += TICK
    s.pushSample(0, 0, i % 2 === 0 ? 1.08 : 0.92, t)
    s.advance()
  }
  eq('hand tremor stays under the noise gate (silent)', [s.energy < 0.01, sent.length], [true, 0])

  // a hard shake: 3 g for 120 ms — the envelope attacks fast
  for (let i = 0; i < 8; i++) {
    t += TICK
    s.pushSample(3, 0, 0, t)
    s.advance()
  }
  const attack = s.energy
  eq('a shake raises the energy well above the floor', attack > 0.3, true)
  // release: motion stops, gravity only — 120 ms later
  for (let i = 0; i < 8; i++) {
    t += TICK
    s.pushSample(0, 0, 1, t)
    s.advance()
  }
  eq('release decays the energy (attack was faster)', s.energy < attack * 0.7, true)
  eq('energy stays within 0..1', s.energy <= 1, true)

  // saturation: a sustained absurd spike saturates below 1
  for (let i = 0; i < 10; i++) {
    t += TICK
    s.pushSample(100, 0, 0, t)
  }
  eq('soft saturation clamps at the asymptote', [s.energy > 0.9, s.energy <= 1], [true, true])
}

// --- the live stream: on at the floor-cross, moves on delta, keepalive,
// --- exactly one off on settle, activeIds exact in both directions

{
  const { io, sent } = mkIO()
  let shared = 0
  io.nextSeq = () => ++shared
  const s = new Shaker(io)

  // settle gravity first, then a 1.6 g shake: dev = 0.6 g, 0.5 g above
  // the noise gate → target energy 0.5, the envelope converges there and the deltas
  // fall under the move filter (no traffic while nothing changes)
  for (let i = 0; i < 60; i++) {
    t += TICK
    s.pushSample(0, 0, 1, t)
    s.advance()
  }
  const settleLen = sent.length
  eq('settled phone: no live traffic', settleLen, 0)

  for (let i = 0; i < 10; i++) {
    t += TICK
    s.pushSample(1.6, 0, 0, t)
    s.advance()
  }
  const onMsg = NOTE(sent.find((m) => NOTE(m).on === true)!)
  eq('shake crosses the floor → note on (id shake)', [onMsg.type, onMsg.id, onMsg.on, onMsg.seq], ['note', 'shake', true, 1])
  eq('live voice on → held for the heartbeat', s.activeIds(), ['shake'])
  eq('converged energy is near the steady target', [s.energy > 0.3, s.energy < 0.55], [true, true])

  // stop feeding samples: within STALE_MS the held magnitude keeps the
  // target — no material delta → no traffic (one tick: the gravity
  // baseline slowly absorbs a constant offset, so it is not steady forever)…
  const beforeQuiet = sent.length
  for (let i = 0; i < 1; i++) {
    t += 33
    s.advance()
  }
  eq('steady energy, no delta → no move', sent.length, beforeQuiet)

  // …but the keepalive re-sends while the voice is on
  let keepalive: NoteMsg | ShakeLoopMsg | null = null
  for (let i = 0; i < 12 && keepalive === null; i++) {
    t += 33
    s.advance()
    const last = sent.at(-1)
    if (last !== undefined && NOTE(last).on === true && sent.length > beforeQuiet) keepalive = last
  }
  eq('keepalive re-sends the current energy while on', [keepalive !== null, keepalive === null ? 0 : (NOTE(keepalive).x ?? 0) > 0.3], [true, true])

  // the held sample goes stale → decay → exactly one off, then silence
  const beforeOff = sent.length
  let offs = 0
  for (let i = 0; i < 60 && offs === 0; i++) {
    t += 33
    s.advance()
    if (sent.length > beforeOff && NOTE(sent.at(-1)!).on === false) offs++
  }
  eq('stale samples → the voice releases (one off)', offs, 1)
  eq('off carries the shared id and a fresh seq', [NOTE(sent.at(-1)!).id, (NOTE(sent.at(-1)!).seq ?? 0) > shared - 1], ['shake', true])
  eq('live voice off → nothing held', s.activeIds(), [])
  const afterOff = sent.length
  for (let i = 0; i < 10; i++) {
    t += 33
    s.advance()
  }
  eq('a released phone stays silent', sent.length, afterOff)
}

// seq comes from io.nextSeq and is shared across instances (page-level)
{
  const { io, sent } = mkIO()
  let shared = 0
  io.nextSeq = () => ++shared
  t = 1000
  const a = new Shaker(io)
  a.tap(t)
  a.advance()
  for (let i = 0; i < 40; i++) {
    t += 33
    a.advance()
  }
  const b = new Shaker(io) // the switch: fresh instance, same page
  t += 33
  b.tap(t)
  b.advance()
  const seqs = sent.map((m) => NOTE(m).seq).filter((v) => v !== undefined)
  eq('the switched instance keeps the page-level seq', seqs[seqs.length - 1] > seqs[0], true)
}

// tap() and a synthetic sensor spike produce the same message flow
{
  const mk = () => {
    const { io, sent } = mkIO()
    const s = new Shaker(io)
    t = 1000
    return { s, sent }
  }
  const byTap = mk()
  byTap.s.tap(t)
  byTap.s.advance()
  const bySpike = mk()
  bySpike.s.pushSample(2.5, 0, 0, t)
  bySpike.s.advance()
  eq('tap and a sensor spike cross the floor identically', [
    NOTE(byTap.sent.at(-1)).on,
    NOTE(byTap.sent.at(-1)).id,
    NOTE(bySpike.sent.at(-1)).on,
    NOTE(bySpike.sent.at(-1)).id,
  ], [true, 'shake', true, 'shake'])
}

// --- the looper: the drum phase machine on the shared grid ---
// grid sample: at wall time 1000 the grid is at step 8 — 120 bpm
// (stepMs = 125), the phone clock is 40 ms behind the host (offset +40)

{
  const { io, sent } = mkIO()
  io.transport = { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true }
  io.offset = () => 40
  t = 1000
  const s = new Shaker(io)
  s.pushSample(0, 0, 1, t) // prime the gravity baseline (a real phone is still at mount)

  s.setBars(1)
  s.setBars(3) // invalid — ignored
  eq('bars setting is local and validated', s.bars, 1)

  s.startRec()
  eq('REC arms instantly (no message)', sent.length, 0)
  eq('armed phase', s.phase, 'wait')
  eq('countdown: seconds until the window opens', Math.round(s.countdownSec()! * 1000) / 1000, 0.96)

  t = 1000 + 8 * 125 // g = 16.32 — just past the boundary
  s.advance()
  eq('window opens on the local clock', s.phase, 'rec')
  eq('countdown is over once the window opens', s.countdownSec(), null)

  // shake through the window: strong in step 0, silent after — the
  // per-step peaks are the take
  t = 1000 + 8.5 * 125 // g = 16.72 → step 0
  s.pushSample(4, 0, 0, t)
  s.advance()
  t = 1000 + 10.5 * 125 // g = 18.52 → step 2 (still loud — decaying)
  s.advance()
  t = 1000 + 23 * 125 // g = 31.12 → step 15 (released, near zero)
  s.advance()
  t = 1000 + 24 * 125 // g = 32.32 — the cycle wraps
  s.advance()
  eq('the recording keeps going after the wrap', s.phase, 'rec')
  const loopMsg = LOOP(sent.at(-1))
  eq('shakeloop sent at the wrap', loopMsg.type, 'shakeloop')
  eq('loop starts at the wrap (seamless phase)', loopMsg.startStep, 32)
  eq('loop bars follow the recording length', loopMsg.bars, 1)
  eq('loop is on', loopMsg.on, true)
  eq('envelope has one value per 16th step', loopMsg.env.length, 16)
  eq('per-step peaks sampled (step 0 shook, silence after step 2)', [
    loopMsg.env[0] > 0.3,
    loopMsg.env[2] > 0.2,
    loopMsg.env[2] > loopMsg.env[15],
    loopMsg.env[15] < 0.05,
    loopMsg.env[1],
  ], [true, true, true, true, 0])

  // overdub: the second pass keeps each step's peak — a shake in step 8
  // adds, the loud step 0 is not lowered by the quiet pass
  t = 1000 + 32.5 * 125 // g = 40.82 → step 8
  s.tap(t)
  s.advance()
  t = 1000 + 40 * 125 // g = 48.32 — the second wrap
  s.advance()
  const dub = LOOP(sent.at(-1))
  eq('overdub sent at the next wrap, same anchor', [dub.startStep, dub.on, s.phase], [32, true, 'rec'])
  eq('overdub merges the peaks', [dub.env[8] > 0.2, dub.env[0] === loopMsg.env[0]], [true, true])
  s.stopRec()
  eq('REC again stops, the loop keeps playing', [s.phase, s.loopOn, LOOP(sent.at(-1)).startStep], ['loop', true, 32])

  // --- LOOP button: hold ↔ loop ---
  t = 1000 + 26 * 125
  s.setLoop(false)
  eq('LOOP off → hold, pattern kept', [s.phase, LOOP(sent.at(-1)).on], ['hold', false])
  eq('hold shows no line', s.pos(), -1)
  s.setLoop(true)
  const onMsg = LOOP(sent.at(-1))
  eq('LOOP on restarts at the next bar boundary', [s.phase, onMsg.on, onMsg.startStep >= 33], ['loop', true, true])

  // --- REC over a playing loop keeps it playing (overdub) ---
  {
    const sent2: (NoteMsg | ShakeLoopMsg)[] = []
    const io2: ShakerIO = {
      send: (m) => sent2.push(m),
      now: () => 1000,
      transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true },
    }
    const p = new Shaker(io2, { bars: 1, env: new Array(16).fill(0.5), on: true, startStep: 32 })
    eq('hydrated loop is playing', [p.phase, p.loopOn], ['loop', true])
    p.startRec()
    eq('REC over a playing loop sends nothing, the loop plays on', [sent2.length, p.loopOn, p.phase], [0, true, 'wait'])
    p.stopRec()
    eq('cancel while armed → still looping, pattern intact', [p.phase, p.loopOn, p.patternEnv().length, sent2.length], ['loop', true, 16, 0])
  }

  // --- REC over a held pattern: it starts with the take; cancel undoes it ---
  s.setLoop(false) // hold
  const holdEnv = s.patternEnv()
  s.startRec()
  eq('REC over a held pattern starts it at the boundary', [s.phase, LOOP(sent.at(-1)).on, LOOP(sent.at(-1)).startStep % 16], ['wait', true, 0])
  s.stopRec()
  eq('cancel while armed → hold, the old pattern survives', [s.phase, s.loopOn, LOOP(sent.at(-1)).on, s.patternEnv()], ['hold', false, false, holdEnv])

  // --- clear ---
  s.clear()
  const clearMsg = LOOP(sent.at(-1))
  eq('clear drops the pattern and tells the host', [s.phase, clearMsg.on, clearMsg.env], ['idle', false, []])
  eq('cache is empty without a pattern', s.cache(), null)

  // --- cache: the envelope survives an instrument switch ---
  t = 1000 + 100 * 125 // reset the fake clock forward: g = 108.32 → window [112, 128)
  s.startRec()
  t = 1000 + 104 * 125 // g = 112.32 — the window opens
  s.tap(t)
  s.advance()
  eq('window opens on the local clock', s.phase, 'rec')
  t = 1000 + 120 * 125 // g = 128.32 — wraps
  s.advance()
  s.stopRec()
  const cached = s.cache()
  eq('cache carries envelope + phase anchor', [cached!.bars, cached!.on, cached!.env.length, cached!.env.some((v) => v > 0)], [1, true, 16, true])
  const s2 = new Shaker(io, cached!)
  eq('a fresh instance hydrates into loop', [s2.phase, s2.loopOn], ['loop', true])
  s2.setLoop(false)
  eq('hydrated instance can stop the host loop', LOOP(sent.at(-1)).on, false)

  // --- snapshot: restores envelope + phase after a reconnect/host reload ---
  t = 1000 + 300 * 125 // deep into a loop whose cycle is 16 steps
  const g = s2.gridStep()!
  const snapMsg = s2.snapshot()[0]
  const span = 16
  eq('snapshot keeps the loop phase (start ≡ original, at/just before now)', ((snapMsg.startStep - 128) % span + span) % span, 0)
  eq('snapshot start is not in the future', snapMsg.startStep <= g, true)
  eq('snapshot carries envelope and state', [snapMsg.on, snapMsg.env.length, snapMsg.env.some((v) => v > 0)], [false, 16, true])
  s2.clear()
  eq('empty pattern → empty snapshot', s2.snapshot(), [])
}

// --- host helpers: validation, loop step math ---

{
  const good: ShakeLoopMsg = { type: 'shakeloop', bars: 2, startStep: 32, env: new Array(32).fill(0.5), on: true, t: 0 }
  eq('valid envelope passes', validShakeLoop(good), true)
  eq('bars outside 1–4 rejected', validShakeLoop({ ...good, bars: 5, env: new Array(80).fill(0.5) }), false)
  eq('env length must match bars*16', validShakeLoop({ ...good, env: new Array(16).fill(0.5) }), false)
  eq('values above 1 rejected', validShakeLoop({ ...good, env: [...good.env.slice(0, 31), 1.5] }), false)
  eq('non-numeric values rejected', validShakeLoop({ ...good, env: [...good.env.slice(0, 31), Number.NaN] }), false)

  eq('loop step wraps the cycle', [loopStepOf(32, 32, 32), loopStepOf(48, 32, 32), loopStepOf(31, 32, 32)], [0, 16, 31])
}

// --- host engine with a fake AudioContext: the loop voice fades on
// --- off/clear, released voices stop and unhook, a suspended clock
// --- schedules nothing ---

{
  let wall = 1000
  const ctx = new FakeContext()
  const engine = new HostShaker(fakeAudioHost(ctx), new Transport(() => wall))
  const at = (step: number) => 1100 + step * 150
  interface FakeVoice { srcs: FakeNode[]; layers: FakeNode[]; bp: FakeNode; gain: FakeNode }
  const player = (id: string) =>
    (engine as unknown as { players: Map<string, { live: { voice: FakeVoice | null }; loop: { voice: FakeVoice | null; nextStep: number } | null }> }).players.get(id)!
  const loopMsg = (over: Partial<ShakeLoopMsg>): ShakeLoopMsg => ({ type: 'shakeloop', bars: 1, startStep: 16, env: new Array(16).fill(0.5), on: true, t: 0, ...over })
  const chain = (v: FakeVoice) => [...v.srcs, ...v.layers, v.bp, v.gain].map((n) => n.disconnected)
  const ALL = (b: boolean) => new Array(8).fill(b)
  const stopped = (v: FakeVoice) => v.srcs.every((s) => s.stoppedAt !== null)

  ctx.state = 'suspended'
  wall = at(16) - 10
  engine.setLoop('s1', loopMsg({}))
  tick(engine)
  eq('suspended: no loop step scheduled', [engine.debugState('s1').played, ctx.of('source').length], [0, 0])
  eq('suspended: the cursor still follows the grid', player('s1').loop!.nextStep, 17)
  ctx.state = 'running'
  ctx.currentTime = 5
  wall = at(32) - 10
  tick(engine)
  eq('resume: only the due step plays', engine.debugState('s1').played, 1)

  const v = player('s1').loop!.voice!
  engine.setLoop('s1', loopMsg({ on: false }))
  eq('LOOP off: queued loop targets cancelled, the voice fades to 0', v.gain.gain.events.slice(-2), [['cancel', 5], ['target', 0, 5, 0.03]])
  engine.setLoop('s1', loopMsg({}))
  wall = at(48) - 10
  tick(engine)
  eq('LOOP on again reuses the voice', [player('s1').loop!.voice === v, v.gain.gain.events.at(-1)![1] > 0], [true, true])
  engine.setLoop('s1', loopMsg({ env: new Array(16).fill(0), on: false }))
  eq('an inaudible take fades the loop voice', v.gain.gain.events.at(-1), ['target', 0, 5, 0.03])
  engine.setLoop('s1', loopMsg({}))
  engine.setLoop('s1', loopMsg({ startStep: 0, env: [], on: false }))
  eq('CLEAR: every bead source stops after the fade', [v.srcs.every((s) => s.stoppedAt !== null && Math.abs(s.stoppedAt - 5.24) < 1e-9), chain(v)], [true, ALL(false)])
  v.srcs[0].onended!()
  eq('CLEAR: the ended source unhooks the whole chain', chain(v), ALL(true))

  engine.noteOn('s2', 'shake', 0.8, 0.5)
  engine.setLoop('s2', loopMsg({}))
  wall = at(64) - 10
  tick(engine)
  const live = player('s2').live.voice!
  const lv = player('s2').loop!.voice!
  engine.releaseAll('s2')
  eq('bye: live and loop sources both stopped', [stopped(live), stopped(lv)], [true, true])
  live.srcs[0].onended!()
  lv.srcs[0].onended!()
  eq('bye: both chains unhooked', [chain(live), chain(lv)], [ALL(true), ALL(true)])

  engine.noteOn('s3', 'shake', 0.8, 0.5)
  const v3 = player('s3').live.voice!
  engine.releaseAll()
  eq('releaseAll(): every source stopped', stopped(v3), true)

  engine.noteOn('s4', 'shake', 1, 0.5)
  const v4 = player('s4').live.voice!
  const lastTarget = (n: FakeNode) => n.gain.events.at(-1)![1]
  eq('full energy: only the dense bead layer sounds', v4.layers.map(lastTarget), [0, 0, 1])
  engine.noteMove('s4', 'shake', 0, 0.5)
  eq('zero energy: the voice gain targets silence', lastTarget(v4.gain), 0)
}

// --- the bead texture (PhISEM): density, normalization ---

{
  let seed = 1
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  const sparse = renderBeads(48000, 1, 30, rand)
  const dense = renderBeads(48000, 1, 900, rand)
  const rms = (b: Float32Array) => Math.sqrt(b.reduce((a, v) => a + v * v, 0) / b.length)
  const quiet = (b: Float32Array) => b.filter((v) => Math.abs(v) < 0.005).length / b.length
  eq('bead loops have the requested length', [sparse.length, dense.length], [48000, 48000])
  const peak = (b: Float32Array) => b.reduce((a, v) => Math.max(a, Math.abs(v)), 0)
  eq('layers are peak-normalized', [Math.abs(peak(sparse) - 0.95) < 1e-6, Math.abs(peak(dense) - 0.95) < 1e-6], [true, true])
  eq('denser layers carry more energy', rms(dense) > rms(sparse) * 2, true)
  eq('sparse beads leave silence between clicks, dense ones fill it', [quiet(sparse) > 0.5, quiet(dense) < 0.2], [true, true])
  eq('samples stay within -1..1', [...sparse, ...dense].every((v) => v >= -1 && v <= 1), true)
  eq('bead weights: sparse at rest, mixed mid-way, dense at full', [beadWeights(0), beadWeights(0.25), beadWeights(1)], [[1, 0, 0], [0.5, 0.5, 0], [0, 0, 1]])
}

// --- host engine state: storage, on/off semantics, release (no audio) ---
// node has no AudioContext — every state path must work without one

{
  const engine = new HostShaker(new AudioHost(), new Transport(() => 1000))
  eq('no voice before any note', [engine.activeVoiceCount(), engine.hasVoice('p1', 'shake')], [0, false])
  engine.noteOn('p1', 'shake', 0.7, 0.5)
  eq('note on registers the live voice (no audio needed)', [engine.activeVoiceCount(), engine.hasVoice('p1', 'shake'), engine.activeIds('p1')], [1, true, ['shake']])
  eq('a foreign id is not the live voice', engine.hasVoice('p1', 'x'), false)
  engine.noteMove('p1', 'shake', 0.2, 0.5)
  engine.noteOff('p1', 'shake')
  eq('note off releases it', [engine.activeVoiceCount(), engine.activeIds('p1')], [0, []])

  engine.setLoop('p1', { type: 'shakeloop', bars: 1, startStep: 16, env: new Array(16).fill(0.5), on: true, t: 0 })
  eq('valid loop stored, playing', engine.debugState('p1'), { bars: 1, loopOn: true, peaks: 16, played: 0, live: false })
  engine.setLoop('p1', { type: 'shakeloop', bars: 9, startStep: 16, env: new Array(16).fill(0.5), on: true, t: 0 })
  eq('invalid loop dropped whole (never clamped into a lying take)', engine.debugState('p1').bars, 1)
  engine.setLoop('p1', { type: 'shakeloop', bars: 1, startStep: 16, env: new Array(16).fill(0.5), on: false, t: 0 })
  eq('on:false keeps the pattern, stops playback', [engine.debugState('p1').loopOn, engine.debugState('p1').peaks], [false, 16])
  engine.setLoop('p1', { type: 'shakeloop', bars: 1, startStep: 16, env: new Array(16).fill(0.5), on: true, t: 0 })
  engine.setLoop('p1', { type: 'shakeloop', bars: 2, startStep: 0, env: [], on: false, t: 0 })
  eq('empty envelope drops the loop (CLEAR)', engine.debugState('p1').peaks, 0)

  engine.setLoop('p2', { type: 'shakeloop', bars: 1, startStep: 16, env: new Array(16).fill(0.5), on: true, t: 0 })
  engine.noteOn('p2', 'shake', 0.9, 0.5)
  engine.releaseAll('p2')
  eq('releaseAll drops the player (live voice + loop)', [engine.debugState('p2'), engine.activeIds('p2')], [{ bars: 0, loopOn: false, peaks: 0, played: 0, live: false }, []])
  engine.setLoop('p3', { type: 'shakeloop', bars: 1, startStep: 16, env: new Array(16).fill(0.5), on: true, t: 0 })
  engine.releaseAll()
  eq('releaseAll without a player clears everything', engine.debugState('p3').peaks, 0)

  // silence decay: no live update for SILENCE_MS → the voice goes idle on
  // its own (the transport died mid-shake; the ctrl off may never come)
  engine.noteOn('p4', 'shake', 0.8, 0.5)
  eq('live voice on before the decay', engine.debugState('p4').live, true)
  const decayed = await new Promise<boolean>((resolve) => {
    const t0 = Date.now()
    const probe = () => {
      if (engine.debugState('p4').live === false) resolve(true)
      else if (Date.now() - t0 > 2000) resolve(false)
      else setTimeout(probe, 50)
    }
    setTimeout(probe, 400)
  })
  eq('silence decay marks the voice idle (no update for ~300 ms)', decayed, true)
  eq('a late update re-awakens the decayed voice (host routes it as noteOn)', (() => {
    engine.noteOn('p4', 'shake', 0.6, 0.5)
    return engine.debugState('p4').live
  })(), true)

  console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
  process.exit(fail.length === 0 ? 0 : 1)
}
