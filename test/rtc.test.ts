// Jedinični test rutiranja poruka na kanale (rtc.ts): node --experimental-strip-types test/rtc.test.ts
// note off MORA na reliable ctrl kanal — izgubljen off = zaglavljen glas zauvek.
import { CH_CTRL, CH_EVENTS, channelFor } from '../src/shared/rtc.ts'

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

// note on (pritisak i pomeraj) → events: latencija je poenta
eq('note on → events', channelFor({ type: 'note', on: true, id: '1', x: 0.5, y: 0.5, t: 0 }), CH_EVENTS)
eq('note move (on: true) → events', channelFor({ type: 'note', on: true, id: '1', x: 0.7, y: 0.3, t: 1 }), CH_EVENTS)

// note off → ctrl (reliable): gubitak na events kanalu bi ostavio ton zauvek
eq('note off → ctrl (mora pouzdano)', channelFor({ type: 'note', id: '1', on: false, t: 2 }), CH_CTRL)
eq('note off bez x/y → ctrl', channelFor({ type: 'note', on: false, t: 3 }), CH_CTRL)

// sve ostalo ide na ctrl kao i ranije
eq('hello → ctrl', channelFor({ type: 'hello', name: 'Mika', t: 0 }), CH_CTRL)
eq('ping → ctrl', channelFor({ type: 'ping', t: 0 }), CH_CTRL)
eq('nepoznat tip → ctrl (pouzdano)', channelFor({ type: 'budući-pad' }), CH_CTRL)

if (fail.length > 0) {
  console.error('FAIL\n' + fail.join('\n'))
  process.exit(1)
}
console.log(`PASS ${pass}/${pass}`)
