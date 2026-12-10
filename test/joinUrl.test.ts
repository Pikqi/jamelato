// Unit tests for the phone-reachable join origin:
// node --experimental-strip-types test/joinUrl.test.ts
import { isLoopback, joinOrigin } from '../src/shared/joinUrl.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

eq('localhost swapped, port kept', joinOrigin('http://localhost:5173', '192.168.1.20'), 'http://192.168.1.20:5173')
eq('127.0.0.1 swapped', joinOrigin('http://127.0.0.1:5173', '10.0.0.5'), 'http://10.0.0.5:5173')
eq('[::1] swapped', joinOrigin('http://[::1]:5173', '10.0.0.5'), 'http://10.0.0.5:5173')
eq('https protocol kept', joinOrigin('https://localhost:5173', '10.0.0.5'), 'https://10.0.0.5:5173')
eq('default port stays implicit', joinOrigin('http://localhost', '10.0.0.5'), 'http://10.0.0.5')
eq('LAN origin untouched', joinOrigin('http://192.168.1.20:5173', '10.0.0.5'), 'http://192.168.1.20:5173')
eq('public origin untouched', joinOrigin('https://jam.example.org', '10.0.0.5'), 'https://jam.example.org')
eq('no LAN host: loopback passthrough', joinOrigin('http://localhost:5173', null), 'http://localhost:5173')

eq('isLoopback localhost', isLoopback('http://localhost:5173'), true)
eq('isLoopback ::1', isLoopback('http://[::1]:5173'), true)
eq('isLoopback LAN', isLoopback('http://192.168.1.20:5173'), false)

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
