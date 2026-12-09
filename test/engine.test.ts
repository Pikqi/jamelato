// Jedinični test faze 2 (čista logika iz engine/scheduler, bez Web Audio):
// node --experimental-strip-types test/engine.test.ts
import { xToFreq, yToCutoff } from '../src/host/engine.ts'
import { LookaheadScheduler, type SchedulerIO } from '../src/host/scheduler.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  očekivano: ${e}\n  dobijeno:   ${a}`)
}

function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) pass++
  else fail.push(`${name}${detail ? ' — ' + detail : ''}`)
}

// --- xToFreq: dve oktave, sirovo (bez kvantizacije) ---
eq('x=0 → 110 Hz (A2)', xToFreq(0), 110)
eq('x=0.5 → 220 Hz (A3)', xToFreq(0.5), 220)
eq('x=1 → 440 Hz (A4)', xToFreq(1), 440)
ok('x monotono raste', xToFreq(0.3) < xToFreq(0.31) && xToFreq(0.7) < xToFreq(0.71))
ok('x clamp na [0,1]', xToFreq(-0.5) === xToFreq(0) && xToFreq(1.5) === xToFreq(1))

// --- yToCutoff: vrh ekrana otvoren, dno zatvoreno ---
eq('y=0 → 8000 Hz (otvoreno)', yToCutoff(0), 8000)
eq('y=1 → 200 Hz (zatvoreno)', yToCutoff(1), 200)
ok('y monotono pada', yToCutoff(0.2) > yToCutoff(0.21) && yToCutoff(0.8) > yToCutoff(0.81))
ok('y clamp na [0,1]', yToCutoff(-1) === yToCutoff(0) && yToCutoff(2) === yToCutoff(1))

// --- LookaheadScheduler: lažni sat i tiker ---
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

// prozori se ne preklapaju i ne preskaču; horizon = now + 100
{
  const { io, tick } = fakeIO(1000)
  const windows: Array<[number, number]> = []
  const s = new LookaheadScheduler(io, { onWindow: (a, b) => windows.push([a, b]) })
  ok('šeduler nije startovan', !s.running)
  s.start()
  ok('šeduler startovan', s.running)
  tick(25) // now=1025 → prozor [1000, 1125)
  tick(25) // now=1050 → prozor [1125, 1150)
  eq('prva dva prozora', windows, [
    [1000, 1125],
    [1125, 1150],
  ])
  ok('nextAt prati horizont', s.nextAt === 1150)
  s.stop()
  ok('šeduler zaustavljen', !s.running)
  const n = windows.length
  tick(200)
  eq('posle stop() nema prozora', windows.length, n)
}

// restart: next se resetuje na sad
{
  const { io, tick } = fakeIO(500)
  const windows: Array<[number, number]> = []
  const s = new LookaheadScheduler(io, { onWindow: (a, b) => windows.push([a, b]) })
  s.start()
  tick(25)
  s.stop()
  tick(500) // vreme prolazi dok je ugašen
  s.start()
  tick(25)
  eq('restart počinje od novog sada', windows[windows.length - 1], [1025, 1150])
}

// beskoristan tik (sat nije pošao dalje od horizonta) ne prazni prozor duplo
{
  const { io, tick } = fakeIO(0)
  const windows: Array<[number, number]> = []
  const s = new LookaheadScheduler(io, { tickMs: 10, onWindow: (a, b) => windows.push([a, b]) })
  s.start()
  tick(0) // now i dalje 0 → horizon 100, next 0 → prozor [0,100)
  tick(0) // next=100 >= horizon=100 → ništa
  eq('bez napretka sata nema novih prozora', windows, [[0, 100]])
  s.stop()
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nsamo ${pass} prošlo`)
process.exit(fail.length === 0 ? 0 : 1)
