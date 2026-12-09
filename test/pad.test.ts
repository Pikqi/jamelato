// Unit tests for Pad logic (no DOM): node --experimental-strip-types test/pad.test.ts
import { Pad } from '../src/phone/pad.ts'
import type { NoteMsg } from '../src/shared/protocol'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) {
    pass++
  } else {
    fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
  }
}

const sent: NoteMsg[] = []
let vibes = 0
let t = 1000
const pad = new Pad({ send: (n) => sent.push(n), vibrate: () => vibes++, now: () => t })

// down → note on with x/y; vibration immediately
pad.down(1, 0.25, 0.75)
eq('down sends note on', sent.at(-1), { type: 'note', id: '1', on: true, x: 0.25, y: 0.75, t: 1000, seq: 1 })
eq('down vibrates', vibes, 1)

// duplicate down of the same pointer is ignored
pad.down(1, 0.5, 0.5)
eq('duplicate down does not send', sent.length, 1)

// move of an inactive pointer does not send
pad.move(2, 0.5, 0.5)
eq('move without down does not send', sent.length, 1)

// move of an active pointer → note on update (same id, new x/y)
t = 1050
pad.move(1, 0.5, 0.5)
eq('move sends an update', sent.at(-1), { type: 'note', id: '1', on: true, x: 0.5, y: 0.5, t: 1050, seq: 2 })

// up → note off without x/y
t = 1100
pad.up(1)
eq('up sends note off', sent.at(-1), { type: 'note', id: '1', on: false, t: 1100, seq: 3 })

// duplicate up / move after up → nothing
pad.up(1)
pad.move(1, 0.9, 0.9)
eq('duplicate up and move after up do not send', sent.length, 3)

// clamp out of range
pad.down(7, 2.5, -1)
eq('clamps to [0,1]', [sent.at(-1)!.x, sent.at(-1)!.y], [1, 0])

// multi-touch: two fingers at once, independent ids
pad.up(7)
const before = sent.length
pad.down(2, 0.1, 0.1)
pad.down(3, 0.8, 0.8)
pad.move(3, 0.85, 0.85)
pad.up(2)
pad.move(3, 0.9, 0.9) // finger 3 still active after finger 2 lifted
pad.up(3)
eq(
  'multi-touch sequence per finger',
  sent.slice(before).map((n) => `${n.id}:${n.on ? 'on' : 'off'}`),
  ['2:on', '3:on', '3:on', '2:off', '3:on', '3:off'],
)
eq('vibration on every new touch', vibes, 4)

// activeIds: list of held notes — goes into the ping heartbeat (held)
eq('activeIds empty with no fingers', pad.activeIds(), [])
pad.down(11, 0.2, 0.2)
pad.down(12, 0.4, 0.4)
eq('activeIds two fingers down', pad.activeIds(), ['11', '12'])
pad.up(11)
eq('activeIds after the first up', pad.activeIds(), ['12'])
pad.up(12)
eq('activeIds empty again', pad.activeIds(), [])

// seq is monotonic even when the WALL CLOCK runs backwards (NTP jump) — t falls, seq grows
t = 900 // clock jumped back between events
pad.down(21, 0.5, 0.5)
eq('seq grows even when the clock runs backwards', sent.at(-1), { type: 'note', id: '21', on: true, x: 0.5, y: 0.5, t: 900, seq: 16 })

// io.nextSeq: page-level counter shared across Pad instances (instrument
// switch) — seq must NOT reset with the new instance, or the host's lastOff
// tombstone drops every new note on a reused id as stale
{
  const sw: NoteMsg[] = []
  let sharedSeq = 0
  const mk = () =>
    new Pad({ send: (n) => sw.push(n), now: () => 5000, nextSeq: () => ++sharedSeq })
  const padA = mk()
  padA.down(1, 0.5, 0.5)
  padA.up(1) // off recorded on the host with the current seq
  const padB = mk() // the switch: fresh instance, same page
  padB.down(1, 0.5, 0.5)
  const off = sw[1]
  const on = sw[2]
  eq('switched pad: on carries the shared counter, not a fresh one', [off.seq, on.seq], [2, 3])
  eq(
    'switched pad: new on survives the host lastOff tombstone (seq > off seq)',
    on.seq! > off.seq!,
    true,
  )
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
