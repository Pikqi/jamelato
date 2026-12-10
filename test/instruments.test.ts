// Unit tests for the instrument registry (host) and id validation (shared):
// node --experimental-strip-types test/instruments.test.ts
import { DEFAULT_INSTRUMENT, isInstrumentId, type InstrumentId } from '../src/shared/instruments.ts'
import { Instruments, newerParam } from '../src/host/instruments.ts'
import type { InstrumentEngine } from '../src/host/instruments.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

// --- isInstrumentId ---
eq('every registry id validates', ['pad', 'drums', 'pedal', 'bass', 'shaker', 'piano'].map((id) => isInstrumentId(id)), [
  true,
  true,
  true,
  true,
  true,
  true,
])
eq('unknown id is rejected', isInstrumentId('crush'), false)
eq('non-string rejected', isInstrumentId(42), false)
eq('undefined rejected', isInstrumentId(undefined), false)
eq('default instrument is the pad', DEFAULT_INSTRUMENT, 'pad')

// --- newerParam: latest-wins ordering across the two channels ---
eq('first update is always newer', newerParam({ seq: 1, t: 100 }, undefined), true)
eq('higher seq wins (clock lies, seq does not)', newerParam({ seq: 5, t: 50 }, { seq: 4, t: 900 }), true)
eq('lower seq is stale (out-of-order move after the commit)', newerParam({ seq: 3, t: 900 }, { seq: 4, t: 50 }), false)
eq('duplicate seq is stale (a resync with a cached message)', newerParam({ seq: 4, t: 100 }, { seq: 4, t: 50 }), false)
eq('without seq: newer t wins', newerParam({ t: 200 }, { t: 100 }), true)
eq('without seq: older t is stale', newerParam({ t: 100 }, { t: 200 }), false)
eq('without seq: equal t applies (idempotent, no pairing)', newerParam({ t: 100 }, { t: 100 }), true)

// --- Instruments: routing + fallback (fake engines, no Web Audio) ---
const calls: string[] = []
const engine = (tag: string, voices = 0): InstrumentEngine => ({
  noteOn: (p, id) => calls.push(`${tag}:on ${p}/${id}`),
  noteMove: (p, id) => calls.push(`${tag}:move ${p}/${id}`),
  noteOff: (p, id) => calls.push(`${tag}:off ${p}/${id}`),
  releaseAll: (p) => calls.push(`${tag}:releaseAll ${p ?? '*'}`),
  hasVoice: () => false,
  activeIds: () => [],
  activeVoiceCount: () => voices,
})

// the union today is only 'pad' — the second id is a stand-in for the next
// instrument the registry will carry (same trick a new instrument's tests
// will use before its id joins the union)
const padEngine = engine('pad', 2)
const altEngine = engine('alt', 3)
const alt = 'alt' as InstrumentId
const instruments = new Instruments('pad' as InstrumentId, [
  ['pad' as InstrumentId, padEngine],
  [alt, altEngine],
])

eq('known id routes to its engine', instruments.get(alt), altEngine)
eq('undefined routes to the fallback', instruments.get(undefined), padEngine)
eq('unregistered id routes to the fallback', instruments.get('drums' as InstrumentId), padEngine)
eq('totalActiveVoices sums over engines', instruments.totalActiveVoices(), 5)

// routing is by player: hello records the instrument, notes go there
instruments.get(alt).noteOn('p1', 'n1', 0.5, 0.5)
instruments.get(undefined).noteOn('p2', 'n2', 0.5, 0.5)
eq(
  'notes reach the right engines',
  calls,
  ['alt:on p1/n1', 'pad:on p2/n2'],
)

// a disconnect must reach EVERY engine, not just the one the player's
// hello last declared — loops/voices survive an instrument switch
calls.length = 0
instruments.releasePlayer('p1')
eq(
  'releasePlayer reaches every engine (a loop outlives a switch)',
  calls,
  ['pad:releaseAll p1', 'alt:releaseAll p1'],
)

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
