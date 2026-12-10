// Unit tests for the pedal: knob registry clamping/validation, the
// exclusive-ownership decision, and the phone pedal's param protocol shape.
// node --experimental-strip-types test/pedal.test.ts
import {
  PEDAL_KNOBS,
  applyPedalValues,
  clampPedalValue,
  defaultPedalState,
  formatPedalValue,
  knobAngle,
  knobDragValue,
  pedalKnob,
} from '../src/shared/pedal.ts'
import { confirmPedalOwner, loadPedalState, storePedalState } from '../src/host/pedal.ts'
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
eq('four knobs plus the bypass footswitch', PEDAL_KNOBS.map((k) => k.id), [
  'drive',
  'tone',
  'delay',
  'reverb',
  'bypass',
])
eq('pedalKnob finds by id', pedalKnob('drive')?.max, 1)
eq('pedalKnob misses unknown ids', pedalKnob('crush'), undefined)
eq('bypass is the only toggle', PEDAL_KNOBS.filter((k) => k.toggle).map((k) => k.id), ['bypass'])

// --- clamping/validation ---
eq('in-range value passes through', clampPedalValue(pedalKnob('drive')!, 0.5), 0.5)
eq('above max clamps to max', clampPedalValue(pedalKnob('drive')!, 5), 1)
eq('below min clamps to min', clampPedalValue(pedalKnob('tone')!, 10), 200)
eq('NaN falls back to the default', clampPedalValue(pedalKnob('tone')!, NaN), 12000)
eq('Infinity clamps to max', clampPedalValue(pedalKnob('reverb')!, Infinity), 1)

// state apply: known knobs clamped, unknown keys and non-numerics ignored
{
  const state = defaultPedalState()
  eq('default state: drive/tone/delay/reverb', [state.drive, state.tone, state.delay, state.reverb], [
    0,
    12000,
    0,
    0,
  ])
  applyPedalValues(state, { drive: 3, tone: 900, delay: 0.4, reverb: -2 })
  eq('apply clamps every knob', [state.drive, state.tone, state.delay, state.reverb], [
    1,
    900,
    0.4,
    0,
  ])
  applyPedalValues(state, { drive: NaN, crush: 5, reverb: 'loud' as unknown as number })
  eq('apply ignores unknown and non-numeric values, non-finite falls back to the default', [
    state.drive,
    (state as Record<string, unknown>).crush,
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
  pedal.turn('crush', 1, true)
  eq('unknown knob id is ignored', sent.at(-1)!.values, { tone: 12000 })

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
  storePedalState(s, { drive: 0.5, tone: 3000, delay: 0.3, reverb: 0.7, bypass: 1 })
  eq('a stored state survives a reload', loadPedalState(s), {
    drive: 0.5,
    tone: 3000,
    delay: 0.3,
    reverb: 0.7,
    bypass: 1,
  })
}
{
  const s = new FakeStore()
  s.setItem('elato-pedal', '{"drive": 9, "crush": 5, "tone": "loud", "reverb": -2}')
  eq('a corrupt entry is filtered to known clamped knobs', loadPedalState(s), {
    drive: 1,
    tone: 12000,
    delay: 0,
    reverb: 0,
    bypass: 0,
  })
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

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
