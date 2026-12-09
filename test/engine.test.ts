// Unit tests for engine pure logic (no Web Audio):
// node --experimental-strip-types test/engine.test.ts
import { xToFreq, yToCutoff } from '../src/host/engine.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) pass++
  else fail.push(`${name}${detail ? ' — ' + detail : ''}`)
}

// --- xToFreq: two octaves, raw (no quantization) ---
eq('x=0 → 110 Hz (A2)', xToFreq(0), 110)
eq('x=0.5 → 220 Hz (A3)', xToFreq(0.5), 220)
eq('x=1 → 440 Hz (A4)', xToFreq(1), 440)
ok('x grows monotonically', xToFreq(0.3) < xToFreq(0.31) && xToFreq(0.7) < xToFreq(0.71))
ok('x clamps to [0,1]', xToFreq(-0.5) === xToFreq(0) && xToFreq(1.5) === xToFreq(1))

// --- yToCutoff: top of the screen open, bottom closed ---
eq('y=0 → 8000 Hz (open)', yToCutoff(0), 8000)
eq('y=1 → 200 Hz (closed)', yToCutoff(1), 200)
ok('y falls monotonically', yToCutoff(0.2) > yToCutoff(0.21) && yToCutoff(0.8) > yToCutoff(0.81))
ok('y clamps to [0,1]', yToCutoff(-1) === yToCutoff(0) && yToCutoff(2) === yToCutoff(1))

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
