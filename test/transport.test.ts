// Unit tests for the shared tempo grid (host transport, wall-clock):
// node --experimental-strip-types test/transport.test.ts
import { BAR_STEPS, clampBpm, loadStoredBpm, storeBpm, Transport } from '../src/host/transport.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

eq('bar is 16 sixteenth steps', BAR_STEPS, 16)
eq('clamp below minimum', clampBpm(40), 60)
eq('clamp above maximum', clampBpm(300), 180)
eq('clamp rounds', clampBpm(123.6), 124)
eq('clamp NaN falls back to default', clampBpm(NaN), 100)

// steerable wall clock — the grid exists from construction
let t = 0
const tr = new Transport(() => t)
const anchor = 100 // construction: step 0 at wall time 100

eq('default bpm', tr.bpmValue, 100)
eq('step (16th) at 100 bpm is 150 ms', tr.stepMs, 150)
eq('step 0 sits on the anchor', tr.timeOfStep(0), anchor)
eq('step 16 (one bar) at 100 bpm', tr.timeOfStep(16), anchor + 16 * 150)
eq('stepAt is the inverse of timeOfStep', tr.stepAt(anchor + 8 * 150), 8)

// nextBarStep: first bar boundary at or after t
eq('at the anchor keeps the current bar', tr.nextBarStep(anchor), 0)
eq('right after the anchor jumps to the next bar', tr.nextBarStep(anchor + 1), 16)
eq('exactly on a bar boundary keeps it', tr.nextBarStep(tr.timeOfStep(16)), 16)
eq('inside a bar rounds up to the next boundary', tr.nextBarStep(tr.timeOfStep(16) + 200), 32)

// BPM change: the NEXT bar boundary keeps its wall time; spacing changes
// only after it (loops keep their step positions — musical content intact)
t = 100000
const boundary = 672 // nextBarStep(100000) on the old grid
const boundaryTime = tr.timeOfStep(boundary)
eq('boundary before the change', [boundary, boundaryTime], [672, anchor + 672 * 150])
tr.setBpm(120)
eq('bpm changed', tr.bpmValue, 120)
eq('step duration at 120 bpm', tr.stepMs, 125)
eq('bar boundary keeps its wall time', tr.timeOfStep(boundary), boundaryTime)
eq('step spacing after the change', tr.timeOfStep(boundary + 1) - tr.timeOfStep(boundary), 125)
eq('nextBarStep after the change returns the same boundary', tr.nextBarStep(100000), boundary)

// --- persistence: the BPM survives a host tab reload (sessionStorage) ---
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

eq('a fresh tab has no stored bpm', loadStoredBpm(new FakeStore()), null)
eq('no storage at all reads as nothing stored', loadStoredBpm(null), null)
{
  const s = new FakeStore()
  storeBpm(s, 132)
  eq('a stored bpm survives a reload', loadStoredBpm(s), 132)
}
{
  const s = new FakeStore()
  storeBpm(s, 999)
  eq('storing clamps into the range', loadStoredBpm(s), 180)
}
{
  const s = new FakeStore()
  s.setItem('elato-bpm', 'abc')
  eq('a corrupt entry reads as nothing stored', loadStoredBpm(s), null)
}
{
  const s = new FakeStore()
  s.setItem('elato-bpm', '72.4')
  eq('a stored bpm is restored rounded', loadStoredBpm(s), 72)
}
eq('an unavailable storage reads as nothing stored', loadStoredBpm(throwingStore), null)
storeBpm(throwingStore, 120) // storing without available storage must not throw

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
