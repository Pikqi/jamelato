// Jedinični test Pad logike (bez DOM-a): node --experimental-strip-types test/pad.test.ts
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
    fail.push(`${name}\n  očekivano: ${e}\n  dobijeno:   ${a}`)
  }
}

const sent: NoteMsg[] = []
let vibes = 0
let t = 1000
const pad = new Pad({ send: (n) => sent.push(n), vibrate: () => vibes++, now: () => t })

// down → note on sa x/y; vibracija odmah
pad.down(1, 0.25, 0.75)
eq('down šalje note on', sent.at(-1), { type: 'note', id: '1', on: true, x: 0.25, y: 0.75, t: 1000, seq: 1 })
eq('down vibrira', vibes, 1)

// dupli down istog pointera se ignoriše
pad.down(1, 0.5, 0.5)
eq('dupli down ne šalje', sent.length, 1)

// move neaktivnog pointera ne šalje
pad.move(2, 0.5, 0.5)
eq('move bez down ne šalje', sent.length, 1)

// move aktivnog → note on update (istom id, novi x/y)
t = 1050
pad.move(1, 0.5, 0.5)
eq('move šalje update', sent.at(-1), { type: 'note', id: '1', on: true, x: 0.5, y: 0.5, t: 1050, seq: 2 })

// up → note off bez x/y
t = 1100
pad.up(1)
eq('up šalje note off', sent.at(-1), { type: 'note', id: '1', on: false, t: 1100, seq: 3 })

// dupli up / move posle up → ništa
pad.up(1)
pad.move(1, 0.9, 0.9)
eq('dupli up i move posle up ne šalju', sent.length, 3)

// clamp van opsega
pad.down(7, 2.5, -1)
eq('clamp na [0,1]', [sent.at(-1)!.x, sent.at(-1)!.y], [1, 0])

// multi-touch: dva prsta istovremeno, nezavisni id-evi
pad.up(7)
const before = sent.length
pad.down(2, 0.1, 0.1)
pad.down(3, 0.8, 0.8)
pad.move(3, 0.85, 0.85)
pad.up(2)
pad.move(3, 0.9, 0.9) // prst 3 i dalje aktivan posle up prsta 2
pad.up(3)
eq(
  'multi-touch sekvence po prstu',
  sent.slice(before).map((n) => `${n.id}:${n.on ? 'on' : 'off'}`),
  ['2:on', '3:on', '3:on', '2:off', '3:on', '3:off'],
)
eq('vibracija na svaki novi dodir', vibes, 4)

// activeIds: lista nota koje su dole — ide u ping heartbeat (held)
eq('activeIds prazan kad nema prstiju', pad.activeIds(), [])
pad.down(11, 0.2, 0.2)
pad.down(12, 0.4, 0.4)
eq('activeIds dva prsta dole', pad.activeIds(), ['11', '12'])
pad.up(11)
eq('activeIds posle up prvog', pad.activeIds(), ['12'])
pad.up(12)
eq('activeIds opet prazan', pad.activeIds(), [])

// seq je monoton čak i kad ZIDNI SAT ide unazad (NTP skok) — t pada, seq raste
t = 900 // sat skočio unazad između događaja
pad.down(21, 0.5, 0.5)
eq('seq raste i kad sat ide unazad', sent.at(-1), { type: 'note', id: '21', on: true, x: 0.5, y: 0.5, t: 900, seq: 16 })

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nsamo ${pass} prošlo`)
process.exit(fail.length === 0 ? 0 : 1)
