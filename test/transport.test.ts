// Unit tests for the shared tempo grid (host transport, wall-clock):
// node --experimental-strip-types test/transport.test.ts
import { BAR_STEPS, clampBpm, Transport } from '../src/host/transport.ts'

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

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
