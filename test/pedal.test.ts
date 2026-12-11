// Unit tests for the pedal: knob registry clamping/validation, the
// exclusive-ownership decision, and the phone pedal's param protocol shape.
// node --experimental-strip-types test/pedal.test.ts
import {
  DELAY_DIVISIONS,
  PEDAL_GROUPS,
  PEDAL_KNOBS,
  applyPedalValues,
  delaySeconds,
  clampPedalValue,
  defaultPedalState,
  formatPedalValue,
  knobAngle,
  knobDragValue,
  pedalKnob,
} from '../src/shared/pedal.ts'
import { Pedal as PedalEngine, confirmPedalOwner, loadPedalState, storePedalState } from '../src/host/pedal.ts'
import { Transport } from '../src/host/transport.ts'
import { FakeContext, fakeAudioHost } from './fakeAudio.ts'
import { Pedal } from '../src/phone/pedal.ts'
import type { ParamMsg } from '../src/shared/protocol.ts'
import { channelFor, CH_CTRL, CH_EVENTS } from '../src/shared/rtc.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

// --- knob registry: the shared list both ends iterate ---
eq('nine knobs plus the bypass footswitch, in chain order', PEDAL_KNOBS.map((k) => k.id), [
  'drive',
  'crush',
  'tone',
  'chorus',
  'delay',
  'time',
  'feedback',
  'reverb',
  'size',
  'bypass',
])
eq('every knob sits in a known stage', PEDAL_KNOBS.every((k) => PEDAL_GROUPS.some((g) => g.id === k.group)), true)
eq('pedalKnob finds by id', pedalKnob('drive')?.max, 1)
eq('pedalKnob misses unknown ids', pedalKnob('flanger'), undefined)
eq('bypass is the only toggle', PEDAL_KNOBS.filter((k) => k.toggle).map((k) => k.id), ['bypass'])

// --- clamping/validation ---
eq('in-range value passes through', clampPedalValue(pedalKnob('drive')!, 0.5), 0.5)
eq('above max clamps to max', clampPedalValue(pedalKnob('drive')!, 5), 1)
eq('below min clamps to min', clampPedalValue(pedalKnob('tone')!, 10), 200)
eq('NaN falls back to the default', clampPedalValue(pedalKnob('tone')!, NaN), 12000)
eq('Infinity clamps to max', clampPedalValue(pedalKnob('reverb')!, Infinity), 1)
eq('a stepped knob snaps to its step', clampPedalValue(pedalKnob('time')!, 3.4), 3)
eq('a fractional step snaps without float noise', clampPedalValue(pedalKnob('size')!, 1.7999), 1.8)
eq('a stepped knob still clamps to its range', clampPedalValue(pedalKnob('time')!, 99), DELAY_DIVISIONS.length - 1)

// --- tempo-synced delay ---
eq('the time knob defaults to an eighth note', formatPedalValue(pedalKnob('time')!, pedalKnob('time')!.default), '1/8')
eq('1/8 at 120 BPM = 250 ms', delaySeconds(2, 120), 0.25)
eq('1/4 at 60 BPM = 1 s', delaySeconds(4, 60), 1)
eq('dotted 1/8 at 100 BPM = 450 ms', delaySeconds(3, 100), 0.45)
eq('an out-of-range division clamps to the ends', [delaySeconds(-3, 120), delaySeconds(50, 120)], [0.125, 1])
eq('feedback stays below runaway', pedalKnob('feedback')!.max < 1, true)
eq('size format in seconds', formatPedalValue(pedalKnob('size')!, 2.5), '2.5 s')

// state apply: known knobs clamped, unknown keys and non-numerics ignored
{
  const state = defaultPedalState()
  eq('default state: drive/tone/delay/reverb', [state.drive, state.tone, state.delay, state.reverb], [
    0,
    12000,
    0,
    0,
  ])
  eq('default state: the new knobs are neutral (no crush, no chorus)', [state.crush, state.chorus, state.time, state.feedback, state.size], [
    0,
    0,
    2,
    0.35,
    1.8,
  ])
  applyPedalValues(state, { drive: 3, tone: 900, delay: 0.4, reverb: -2 })
  eq('apply clamps every knob', [state.drive, state.tone, state.delay, state.reverb], [
    1,
    900,
    0.4,
    0,
  ])
  applyPedalValues(state, { drive: NaN, flanger: 5, reverb: 'loud' as unknown as number })
  eq('apply ignores unknown and non-numeric values, non-finite falls back to the default', [
    state.drive,
    (state as Record<string, unknown>).flanger,
    state.reverb,
  ], [0, undefined, 0])
}

// --- value formatting (phone knob text + host mirror text) ---
eq('percent format', formatPedalValue(pedalKnob('drive')!, 0.42), '42%')
eq('kHz format', formatPedalValue(pedalKnob('tone')!, 4000), '4.0 kHz')
eq('Hz format under 1 kHz', formatPedalValue(pedalKnob('tone')!, 900), '900 Hz')

// --- amp-knob geometry (phone): indicator sweep + two-axis drag ---
eq('knob angle sweeps −135° (min) → 0° (mid) → +135° (max)', [
  knobAngle(pedalKnob('drive')!, 0),
  knobAngle(pedalKnob('drive')!, 0.5),
  knobAngle(pedalKnob('drive')!, 1),
], [-135, 0, 135])
eq('knob angle clamps values outside the range', [
  knobAngle(pedalKnob('drive')!, 2),
  knobAngle(pedalKnob('drive')!, -1),
], [135, -135])
eq('the tone knob sweeps its own Hz range', knobAngle(pedalKnob('tone')!, 200), -135)
eq('drag up increases the value', knobDragValue(pedalKnob('drive')!, 0.2, 0, -125), 0.7)
eq('drag down decreases the value', knobDragValue(pedalKnob('drive')!, 0.5, 0, 250), -0.5)
eq('drag right increases the value', knobDragValue(pedalKnob('drive')!, 0.2, 125, 0), 0.7)
eq('drag left decreases the value', knobDragValue(pedalKnob('drive')!, 0.5, -250, 0), -0.5)
eq('both axes combine (up and right at once)', knobDragValue(pedalKnob('drive')!, 0, 125, -125), 1)
eq('the drag maps the tone range (a full 250 px = min → max)', knobDragValue(pedalKnob('tone')!, 200, 250, 0), 12000)

// --- ownership: the pedal is exclusive (confirmPedalOwner, pure) ---
eq('first declarer owns the pedal', confirmPedalOwner(null, 'p1', 'pedal'), {
  owner: 'p1',
  instrument: 'pedal',
})
eq('second declarer gets the default instrument', confirmPedalOwner('p1', 'p2', 'pedal'), {
  owner: 'p1',
  instrument: 'pad',
})
eq('owner re-declaring keeps it (re-hello is idempotent)', confirmPedalOwner('p1', 'p1', 'pedal'), {
  owner: 'p1',
  instrument: 'pedal',
})
eq('owner switching away frees the pedal', confirmPedalOwner('p1', 'p1', 'drums'), {
  owner: null,
  instrument: 'drums',
})
eq('another player switching does not touch the owner', confirmPedalOwner('p1', 'p2', 'drums'), {
  owner: 'p1',
  instrument: 'drums',
})
eq('freed pedal goes to the next declarer', confirmPedalOwner(null, 'p3', 'pedal'), {
  owner: 'p3',
  instrument: 'pedal',
})

// --- phone pedal: param protocol shape + host push handling ---
{
  const sent: ParamMsg[] = []
  let seq = 0
  let t = 1000
  const pedal = new Pedal({ send: (m) => sent.push(m), now: () => t, nextSeq: () => ++seq })

  eq('an FX unit holds no notes (heartbeat)', pedal.activeIds(), [])
  // the pedal's snapshot is empty BY DESIGN — the host owns the state
  eq('snapshot is empty (the host owns the state)', pedal.snapshot(), [])

  pedal.turn('drive', 0.5, false)
  pedal.turn('drive', 0.7, false)
  t = 1050
  pedal.turn('drive', 0.7, true)
  eq('live updates then one commit, seq monotonic', sent, [
    { type: 'param', id: 'pedal', values: { drive: 0.5 }, t: 1000, seq: 1, commit: false },
    { type: 'param', id: 'pedal', values: { drive: 0.7 }, t: 1000, seq: 2, commit: false },
    { type: 'param', id: 'pedal', values: { drive: 0.7 }, t: 1050, seq: 3, commit: true },
  ])
  eq('live update rides events (latency), commit rides ctrl (reliable)', [
    channelFor(sent[0] as unknown as Record<string, unknown>),
    channelFor(sent[2] as unknown as Record<string, unknown>),
  ], [CH_EVENTS, CH_CTRL])

  // clamped before sending — a bad gesture never leaves the knob's range
  pedal.turn('tone', 99999, true)
  eq('turn clamps the outgoing value', sent.at(-1)!.values, { tone: 12000 })
  pedal.turn('flanger', 1, true)
  eq('unknown knob id is ignored', sent.at(-1)!.values, { tone: 12000 })

  // a stepped knob: the drag holds a value — repeats are not re-sent live
  const n0 = sent.length
  pedal.turn('time', 4.1, false)
  pedal.turn('time', 4.3, false)
  pedal.turn('time', 4.6, false)
  eq('stepped knob: only value changes go out live', sent.slice(n0).map((m) => m.values.time), [4, 5])
  pedal.turn('time', 5, true)
  eq('stepped knob: the release commit always goes out', [sent.at(-1)!.values, sent.at(-1)!.commit], [{ time: 5 }, true])

  // host push: every knob except the one mid-drag
  pedal.dragStart('drive')
  pedal.applyRemote({ drive: 0, tone: 4000, delay: 0.6, reverb: 0.2 })
  eq('remote push skips the knob under the finger', [pedal.value('drive'), pedal.value('tone')], [
    0.7,
    4000,
  ])
  pedal.turn('drive', pedal.value('drive'), true) // release
  pedal.applyRemote({ drive: 0.1 })
  eq('remote push applies after the drag ends', pedal.value('drive'), 0.1)
  pedal.applyRemote({ drive: NaN, tone: 1e9 })
  eq('remote push is clamped like a local one (non-finite → default)', [
    pedal.value('drive'),
    pedal.value('tone'),
  ], [0, 12000])

  // the footswitch sends a discrete commit — no live update phase
  const before = sent.length
  pedal.turn('bypass', 1, true)
  eq('bypass toggles as a single commit', [sent.length - before, sent.at(-1)!.values], [
    1,
    { bypass: 1 },
  ])
}

// --- persistence: the host-owned pedal state survives a host reload ---
class FakeStore {
  private readonly map = new Map<string, string>()
  getItem(k: string): string | null {
    return this.map.get(k) ?? null
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v)
  }
}
const throwingStore = {
  getItem: (): string | null => {
    throw new Error('no storage')
  },
  setItem: (): void => {
    throw new Error('no storage')
  },
}

eq('a fresh tab has no stored pedal state', loadPedalState(new FakeStore()), null)
eq('no storage at all reads as nothing stored', loadPedalState(null), null)
{
  const s = new FakeStore()
  const stored = { ...defaultPedalState(), drive: 0.5, tone: 3000, delay: 0.3, reverb: 0.7, time: 4, size: 3.2, bypass: 1 }
  storePedalState(s, stored)
  eq('a stored state survives a reload', loadPedalState(s), stored)
}
{
  const s = new FakeStore()
  s.setItem('elato-pedal', '{"drive": 0.5, "tone": 3000, "delay": 0.3, "reverb": 0.7, "bypass": 0}')
  eq('a state stored before the new knobs loads them at their defaults', loadPedalState(s), {
    ...defaultPedalState(),
    drive: 0.5,
    tone: 3000,
    delay: 0.3,
    reverb: 0.7,
  })
}
{
  const s = new FakeStore()
  s.setItem('elato-pedal', '{"drive": 9, "flanger": 5, "tone": "loud", "reverb": -2}')
  eq('a corrupt entry is filtered to known clamped knobs', loadPedalState(s), { ...defaultPedalState(), drive: 1 })
}
{
  const s = new FakeStore()
  s.setItem('elato-pedal', 'not json')
  eq('unparseable entry reads as nothing stored', loadPedalState(s), null)
  s.setItem('elato-pedal', '42')
  eq('a non-object entry reads as nothing stored', loadPedalState(s), null)
}
eq('an unavailable storage reads as nothing stored', loadPedalState(throwingStore), null)
storePedalState(throwingStore, { drive: 1 }) // storing without available storage must not throw

// --- host engine: the knobs reach the Web Audio chain ---
{
  const ctx = new FakeContext()
  let now = 0
  const transport = new Transport(() => now)
  const engine = new PedalEngine(fakeAudioHost(ctx), transport)
  const set = (values: Record<string, number>) => engine.setParam('p1', { type: 'param', id: 'pedal', values, t: 0 })
  set({ delay: 0.5 })
  const [shaper, crusher] = ctx.of('shaper')
  const [chorus, echo] = ctx.of('delay')
  const lfo = ctx.of('osc')[0]
  const conv = ctx.of('convolver')[0]
  eq('chain built: two shapers, chorus + echo delays, LFO running, convolver loaded', [
    ctx.of('shaper').length,
    ctx.of('delay').length,
    lfo.startedAt,
    conv.buffer !== null,
  ], [2, 2, 0, true])
  eq('crush 0 and drive 0 are clean (no curve)', [shaper.curve, crusher.curve], [null, null])
  eq('the synced delay starts at the default division (1/8 at 100 BPM = 300 ms)', echo.delayTime.value, 0.3)

  set({ crush: 1 })
  const steps = new Set(Array.from(crusher.curve ?? [])).size
  eq('crush 1 quantizes to a coarse staircase (5 levels)', steps, 5)

  set({ chorus: 0.5 })
  const chorusMix = chorus.connections[0] as { gain: { value: number } }
  eq('chorus knob opens the wet mix', chorusMix.gain.value, 0.4)

  set({ time: 4 })
  eq('a time change glides the delay line (no jump)', echo.delayTime.events.at(-1)?.slice(0, 2), ['target', 0.6])

  transport.setBpm(120)
  engine.syncTempo()
  eq('a BPM change re-times the delay (1/4 at 120 = 500 ms)', echo.delayTime.events.at(-1)?.slice(0, 2), ['target', 0.5])

  const buf = conv.buffer
  set({ size: 4 })
  eq('a size change regenerates the impulse', conv.buffer !== buf, true)
  const buf2 = conv.buffer
  set({ drive: 0.2 })
  eq('another knob does not regenerate the impulse', conv.buffer === buf2, true)

  const feedback = echo.connections.find((n) => n !== echo && (n as { connections: unknown[] }).connections.includes(echo)) as
    | { gain: { value: number } }
    | undefined
  set({ feedback: 0.8 })
  eq('feedback knob sets the loop gain', feedback?.gain.value, 0.8)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
