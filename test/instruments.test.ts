// Unit tests for the instrument registry (host) and id validation (shared):
// node --experimental-strip-types test/instruments.test.ts
import { DEFAULT_INSTRUMENT, isInstrumentId, type InstrumentId } from '../src/shared/instruments.ts'
import { Instruments } from '../src/host/instruments.ts'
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
eq('pad is a known instrument', isInstrumentId('pad'), true)
eq('unknown id is rejected', isInstrumentId('drums'), false)
eq('non-string rejected', isInstrumentId(42), false)
eq('undefined rejected', isInstrumentId(undefined), false)
eq('default instrument is the pad', DEFAULT_INSTRUMENT, 'pad')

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

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
