// Unit tests for random player names:
// node --experimental-strip-types test/names.test.ts
import { randomPlayerName } from '../src/shared/names.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

// shape: "Amber Otter-37" — adjective + animal + 2-digit number
const NAME = /^[A-Z][a-z]+ [A-Z][a-z]+-\d{2}$/
for (let i = 0; i < 20; i++) {
  const n = randomPlayerName()
  eq(`matches the pattern (${n})`, NAME.test(n), true)
}

// randomness: 20 calls must not land on a single name
const distinct = new Set(Array.from({ length: 20 }, () => randomPlayerName()))
eq(`20 calls give at least 2 distinct names (${distinct.size} seen)`, distinct.size >= 2, true)

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
