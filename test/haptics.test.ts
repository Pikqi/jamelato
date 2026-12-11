// Unit tests for the looper haptics: REC arms with a pulse and a
// playing loop ticks at every boundary — reported through io.haptic,
// which the page routes to the shared, feature-detected navigator.vibrate
// helper (a no-op where the API is absent, e.g. iOS Safari).
// Run: node --experimental-strip-types test/haptics.test.ts
import { DrumPads, type TransportInfo } from '../src/phone/drums.ts'
import { Bass } from '../src/phone/bass.ts'
import { Shaker } from '../src/phone/shaker.ts'
import { haptic, type HapticKind } from '../src/phone/haptics.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

interface LooperIO {
  send: () => void
  haptic: (k: HapticKind) => void
  now: () => number
  transport: TransportInfo
  offset: () => number
}

interface Looper {
  advance(): void
  startRec(): void
  stopRec(): void
  setLoop(on: boolean): void
  /** Plays one note into the take (a take with nothing in it stops back
   *  to idle). */
  play(): void
}

/** Drives one looper through REC → recording cycles → loop cycles and
 *  records the haptic kinds it reports. Grid: 120 bpm (a 16th = 125 ms),
 *  the sample (t 1000, step 8); the default 2-bar take opens at step 16
 *  and cycles every 32 steps. */
function drive(name: string, make: (io: LooperIO) => Looper): void {
  const kinds: HapticKind[] = []
  let t = 1000
  const io: LooperIO = {
    send: () => {},
    haptic: (k) => kinds.push(k),
    now: () => t,
    transport: { bpm: 120, t: 1000, step: 8, outMs: 0, ready: true },
    offset: () => 0,
  }
  const looper = make(io)
  const at = (step: number) => {
    t = 1000 + (step - 8) * 125
    looper.advance()
  }
  looper.startRec()
  eq(`${name}: REC arms with a pulse`, kinds, ['rec'])
  at(40) // mid recording cycle
  looper.play()
  eq(`${name}: no tick inside the recording cycle`, kinds, ['rec'])
  at(48) // the recording wraps and keeps going
  eq(`${name}: a tick at every recording wrap`, kinds, ['rec', 'tick'])
  at(64)
  looper.stopRec() // the loop takes over — no boundary yet
  at(72)
  eq(`${name}: stopping the take does not tick`, kinds, ['rec', 'tick'])
  at(80) // cycle wraps
  eq(`${name}: a tick at the loop boundary`, kinds, ['rec', 'tick', 'tick'])
  at(112) // the next wrap
  eq(`${name}: ticks repeat with the loop`, kinds, ['rec', 'tick', 'tick', 'tick'])
  looper.setLoop(false)
  at(120)
  eq(`${name}: no tick while the loop is stopped`, kinds, ['rec', 'tick', 'tick', 'tick'])
}

drive('drums', (io) => {
  const p = new DrumPads(io)
  return Object.assign(p, { play: () => { p.hit(1, 0); p.lift(1) } })
})
drive('bass', (io) => {
  const b = new Bass(io)
  return Object.assign(b, { play: () => { b.hit(1, 0); b.lift(1) } })
})
drive('shaker', (io) => Object.assign(new Shaker(io), { play: () => {} }))

// --- the shared pulse helper is inert without the API (node, iOS) ---
let threw = false
try {
  haptic('rec')
  haptic('tick')
} catch {
  threw = true
}
eq('haptic() survives a missing navigator.vibrate (node, iOS Safari)', threw, false)

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
