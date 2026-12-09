// Unit tests for engine/scheduler pure logic (no Web Audio):
// node --experimental-strip-types test/engine.test.ts
import { xToFreq, yToCutoff } from '../src/host/engine.ts'
import { LookaheadScheduler, type SchedulerIO } from '../src/host/scheduler.ts'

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

// --- LookaheadScheduler: fake clock and ticker ---
function fakeIO(start = 0): { io: SchedulerIO; tick: (advanceMs: number) => void } {
  let now = start
  const fns: Array<() => void> = []
  const io: SchedulerIO = {
    now: () => now,
    setTick: (_ms, fn) => {
      fns.push(fn)
      return () => {
        const i = fns.indexOf(fn)
        if (i >= 0) fns.splice(i, 1)
      }
    },
  }
  return { io, tick: (advanceMs) => { now += advanceMs; for (const f of [...fns]) f() } }
}

// windows neither overlap nor skip; horizon = now + 100
{
  const { io, tick } = fakeIO(1000)
  const windows: Array<[number, number]> = []
  const s = new LookaheadScheduler(io, { onWindow: (a, b) => windows.push([a, b]) })
  ok('scheduler not started', !s.running)
  s.start()
  ok('scheduler started', s.running)
  tick(25) // now=1025 → window [1000, 1125)
  tick(25) // now=1050 → window [1125, 1150)
  eq('first two windows', windows, [
    [1000, 1125],
    [1125, 1150],
  ])
  ok('nextAt follows the horizon', s.nextAt === 1150)
  s.stop()
  ok('scheduler stopped', !s.running)
  const n = windows.length
  tick(200)
  eq('no windows after stop()', windows.length, n)
}

// restart: next resets to now
{
  const { io, tick } = fakeIO(500)
  const windows: Array<[number, number]> = []
  const s = new LookaheadScheduler(io, { onWindow: (a, b) => windows.push([a, b]) })
  s.start()
  tick(25)
  s.stop()
  tick(500) // time passes while stopped
  s.start()
  tick(25)
  eq('restart begins from the new now', windows[windows.length - 1], [1025, 1150])
}

// a useless tick (clock did not pass the horizon) does not drain the window twice
{
  const { io, tick } = fakeIO(0)
  const windows: Array<[number, number]> = []
  const s = new LookaheadScheduler(io, { tickMs: 10, onWindow: (a, b) => windows.push([a, b]) })
  s.start()
  tick(0) // now still 0 → horizon 100, next 0 → window [0,100)
  tick(0) // next=100 >= horizon=100 → nothing
  eq('no clock progress means no new windows', windows, [[0, 100]])
  s.stop()
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
