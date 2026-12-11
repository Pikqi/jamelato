// Unit tests for the drum kits: the shared registry, the host voices per
// kit, the host's per-player kit state (param ordering, bye, loop
// playback re-voiced on a switch) and the phone's kit logic.
// Run: node --experimental-strip-types test/drumkits.test.ts
import { DEFAULT_KIT, DRUM_COUNT, DRUM_KITS, KIT_PARAM, kitIndex, nextKit, type DrumKitId } from '../src/shared/drumkits.ts'
import { KIT_VOICES, playVoice } from '../src/host/drumkits.ts'
import { Drums } from '../src/host/drums.ts'
import { newerParam } from '../src/host/instruments.ts'
import { Transport } from '../src/host/transport.ts'
import { DrumPads, type DrumsIO } from '../src/phone/drums.ts'
import { FakeContext, fakeAudioHost, tick, type FakeNode } from './fakeAudio.ts'
import type { DrumLoopMsg, NoteMsg, ParamMsg } from '../src/shared/protocol.ts'

let pass = 0
const fail: string[] = []
function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

// --- registry ---

eq('at least four kits', DRUM_KITS.length >= 4, true)
eq('kit ids are unique', new Set(DRUM_KITS.map((k) => k.id)).size, DRUM_KITS.length)
eq('the default kit is Classic', DRUM_KITS[DEFAULT_KIT].id, 'classic')
eq('every kit has DRUM_COUNT lanes', DRUM_KITS.map((k) => k.lanes.length), DRUM_KITS.map(() => DRUM_COUNT))
eq('lane labels are short and non-empty', DRUM_KITS.every((k) => k.lanes.every((l) => l.length > 0 && l.length <= 10)), true)
eq('a voice per lane for every kit', DRUM_KITS.map((k) => KIT_VOICES[k.id].length), DRUM_KITS.map(() => DRUM_COUNT))
eq('kitIndex keeps valid indices', DRUM_KITS.map((_, i) => kitIndex(i)), DRUM_KITS.map((_, i) => i))
eq('kitIndex: garbage falls back to the default', [kitIndex(-1), kitIndex(DRUM_KITS.length), kitIndex(1.5), kitIndex(NaN), kitIndex('1'), kitIndex(undefined)], [0, 0, 0, 0, 0, 0])
eq('nextKit cycles and wraps', [nextKit(0), nextKit(DRUM_KITS.length - 1), nextKit(99)], [1, 0, 1])

// --- host voices ---

/** The node graph a voice builds, order-independent — what it sounds like. */
function graph(nodes: FakeNode[]): string[] {
  return nodes
    .map((n) => JSON.stringify([n.kind, n.type, n.gain.events, n.frequency.events, n.frequency.value, n.Q.value, n.startedAt, n.stoppedAt]))
    .sort()
}

function voiceGraph(kit: DrumKitId, lane: number, at = 1): { nodes: FakeNode[] } {
  const ctx = new FakeContext()
  playVoice(kit, { ctx: ctx as unknown as AudioContext, out: ctx.destination as unknown as AudioNode, noise: {} as AudioBuffer }, at, lane)
  return { nodes: ctx.nodes }
}

for (const kit of DRUM_KITS) {
  for (let lane = 0; lane < DRUM_COUNT; lane++) {
    const { nodes } = voiceGraph(kit.id, lane)
    const sources = nodes.filter((n) => n.kind === 'osc' || n.kind === 'source')
    const ok =
      sources.length > 0 &&
      sources.every((n) => n.startedAt === 1) &&
      nodes.filter((n) => n.kind === 'osc').every((n) => n.stoppedAt !== null && n.stoppedAt > 1 && n.stoppedAt < 3) &&
      nodes.filter((n) => n.kind === 'gain').every((n) => n.gain.events.some((e) => e[0] === 'exp' && e[1] === 0.001))
    eq(`${kit.id} lane ${lane}: starts at the hit, every tone stops, every envelope decays`, ok, true)
  }
}
{
  const sigs = DRUM_KITS.map((k) => Array.from({ length: DRUM_COUNT }, (_, l) => graph(voiceGraph(k.id, l).nodes).join()).join('|'))
  eq('every kit sounds different', new Set(sigs).size, DRUM_KITS.length)
}
{
  const kick = voiceGraph('classic', 0).nodes.find((n) => n.kind === 'osc')!
  eq('Classic kick is the original voice', [kick.type, kick.frequency.events, kick.stoppedAt], ['sine', [['set', 150, 1], ['exp', 45, 1.12]], 1.32])
  const boom = voiceGraph('808', 0).nodes.find((n) => n.kind === 'osc')!
  eq('808 kick is long and boomy', boom.stoppedAt! - 1 > 1, true)
}
eq('an out-of-range lane plays the last one', graph(voiceGraph('rock', 42).nodes), graph(voiceGraph('rock', 7).nodes))

// --- host engine: per-player kit state ---

function kitMsg(kit: number, seq: number): ParamMsg {
  return { type: 'param', id: KIT_PARAM, values: { kit }, t: 0, seq, commit: true }
}

{
  let wall = 1000
  const ctx = new FakeContext()
  const engine = new Drums(fakeAudioHost(ctx), new Transport(() => wall))

  eq('a new player plays the default kit', engine.kitOf('p1'), DEFAULT_KIT)
  engine.setParam('p1', kitMsg(1, 1))
  eq('kit param sets the player kit', [engine.kitOf('p1'), engine.kitOf('p2')], [1, 0])
  engine.setParam('p2', kitMsg(3, 2))
  eq('kits are per player', [engine.kitOf('p1'), engine.kitOf('p2')], [1, 3])
  engine.setParam('p1', { type: 'param', id: 'tone', values: { kit: 2 }, t: 0 })
  eq('a param under another id is ignored', engine.kitOf('p1'), 1)
  engine.setParam('p1', kitMsg(99, 3))
  eq('an unknown kit index falls back to the default', engine.kitOf('p1'), DEFAULT_KIT)
  engine.setParam('p1', kitMsg(2, 4))
  eq('debugState names the kit', engine.debugState('p1').kit, 'rock')

  // the host routes params through newerParam (host.ts): a stale or
  // duplicate kit message must not undo a newer choice
  const last = new Map<string, { seq?: number; t: number }>()
  const route = (playerId: string, m: ParamMsg) => {
    const key = `${playerId}/${m.id}`
    if (!newerParam(m, last.get(key))) return
    last.set(key, { seq: m.seq, t: m.t })
    engine.setParam(playerId, m)
  }
  route('p3', kitMsg(1, 10))
  route('p3', kitMsg(2, 12))
  route('p3', kitMsg(1, 11))
  route('p3', kitMsg(3, 12))
  eq('newerParam: an older or equal seq does not overwrite the kit', engine.kitOf('p3'), 2)

  // free play uses the player's kit
  const before = ctx.nodes.length
  engine.noteOn('p2', '1', 0, 0.5)
  eq('free play voices the player kit (Lo-fi thud)', graph(ctx.nodes.slice(before)), graph(voiceGraph('lofi', 0, ctx.currentTime).nodes))

  // loop playback uses the CURRENT kit; a switch re-voices the next hit
  const at = (step: number) => 1100 + step * 150
  wall = at(16) - 10
  engine.setLoop('p1', { type: 'drumloop', bars: 1, startStep: 16, hits: [[0, 0], [1, 0]], on: true, t: 0 })
  const firstOsc = (from: number) => ctx.nodes.slice(from).find((n) => n.kind === 'osc')!.frequency.events[0][1]
  let mark = ctx.nodes.length
  tick(engine)
  eq('loop hit plays with the player kit (Rock kick)', firstOsc(mark), 110)
  engine.setParam('p1', kitMsg(1, 5))
  mark = ctx.nodes.length
  wall = at(17) - 10
  tick(engine)
  eq('after a kit switch the next loop hit plays the new kit (808 boom)', firstOsc(mark), 120)
  eq('the pattern is untouched by the switch', [engine.debugState('p1').recorded, engine.debugState('p1').loopOn], [2, true])
  eq('loopView carries the kit label', engine.loopView('p1')!.kit, '808')

  engine.releaseAll('p1')
  eq('bye drops the kit with the loop', [engine.kitOf('p1'), engine.kitOf('p2')], [DEFAULT_KIT, 3])
  engine.releaseAll()
  eq('releaseAll() drops every kit', engine.kitOf('p2'), DEFAULT_KIT)
}

// --- phone: kit logic, cache and snapshot ---

{
  const sent: (NoteMsg | DrumLoopMsg | ParamMsg)[] = []
  let seq = 0
  const io: DrumsIO = {
    send: (m) => sent.push(m),
    now: () => 5000,
    nextSeq: () => ++seq,
    transport: { bpm: 120, t: 5000, step: 8, outMs: 0, ready: true },
  }
  const pads = new DrumPads(io)
  eq('phone starts on the default kit', [pads.kit, pads.kitInfo().label], [DEFAULT_KIT, 'Classic'])
  pads.cycleKit()
  eq('KIT sends one kit param commit', sent.at(-1), { type: 'param', id: 'kit', values: { kit: 1 }, t: 5000, seq: 1, commit: true })
  eq('the pad labels follow the kit', pads.kitInfo().lanes, DRUM_KITS[1].lanes)
  const n = sent.length
  pads.setKit(1)
  eq('picking the current kit sends nothing', sent.length, n)
  pads.setKit(42)
  eq('a garbage kit picks the default', [pads.kit, (sent.at(-1) as ParamMsg).values], [DEFAULT_KIT, { kit: 0 }])
  for (let i = 0; i < DRUM_KITS.length; i++) pads.cycleKit()
  eq('cycling every kit comes back around', pads.kit, DEFAULT_KIT)
  pads.setKit(3)

  pads.toggleStep(0, 0)
  pads.toggleStep(4, 2)
  const pattern = pads.patternHits()
  pads.cycleKit()
  eq('a kit switch leaves the pattern alone', pads.patternHits(), pattern)
  pads.setKit(2)

  const s1 = pads.snapshot()
  const s2 = pads.snapshot()
  eq('snapshot re-declares the kit first, then the loop', s1.map((m) => m.type), ['param', 'drumloop'])
  eq('snapshot kit value', (s1[0] as ParamMsg).values, { kit: 2 })
  eq('every snapshot takes a fresh seq', (s2[0] as ParamMsg).seq! > (s1[0] as ParamMsg).seq!, true)

  const cache = pads.cache()
  eq('the page cache keeps the kit', cache.kit, 2)
  eq('a remount restores the kit from the cache', new DrumPads(io, cache).kit, 2)
  eq('the kit survives even without a pattern', new DrumPads(io, { bars: 2, pattern: [], on: false, startStep: 0, kit: 3 }).kit, 3)
  eq('a cache from before kits plays the default', new DrumPads(io, { bars: 2, pattern: [], on: false, startStep: 0 }).kit, DEFAULT_KIT)
  eq('a corrupt cached kit plays the default', new DrumPads(io, { bars: 2, pattern: [], on: false, startStep: 0, kit: 7.5 }).kit, DEFAULT_KIT)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
