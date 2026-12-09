// Unit tests for message-to-channel routing (rtc.ts): node --experimental-strip-types test/rtc.test.ts
// note off MUST go on the reliable ctrl channel — a lost off = a stuck voice forever.
import { CH_CTRL, CH_EVENTS, ICE_SERVERS, channelFor } from '../src/shared/rtc.ts'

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

// note on (press and move) → events: latency is the point
eq('note on → events', channelFor({ type: 'note', on: true, id: '1', x: 0.5, y: 0.5, t: 0 }), CH_EVENTS)
eq('note move (on: true) → events', channelFor({ type: 'note', on: true, id: '1', x: 0.7, y: 0.3, t: 1 }), CH_EVENTS)

// note off → ctrl (reliable): loss on the events channel would leave a tone forever
eq('note off → ctrl (must be reliable)', channelFor({ type: 'note', id: '1', on: false, t: 2 }), CH_CTRL)
eq('note off without x/y → ctrl', channelFor({ type: 'note', on: false, t: 3 }), CH_CTRL)

// param: live updates → events (a lost one is corrected by the next move);
// commit (final value) → ctrl — a lost commit leaves a stale setting forever
eq('param live update → events', channelFor({ type: 'param', id: 'reverb', values: { wet: 0.4 }, t: 4 }), CH_EVENTS)
eq('param commit → ctrl (must be reliable)', channelFor({ type: 'param', id: 'reverb', values: { wet: 0.5 }, t: 5, commit: true }), CH_CTRL)

// everything else goes to ctrl as before
eq('hello → ctrl', channelFor({ type: 'hello', name: 'Mika', t: 0 }), CH_CTRL)
eq('ping → ctrl', channelFor({ type: 'ping', t: 0 }), CH_CTRL)
// drumloop (the recorded pattern) must be reliable — losing it loses the
// recording; it is rare, so latency is irrelevant
eq('drumloop → ctrl (must be reliable)', channelFor({ type: 'drumloop', bars: 1, startStep: 16, hits: [], on: true, t: 0 }), CH_CTRL)
// pedal state push (host → phone): reliable by design — the phone's knobs
// follow it; a lost push is corrected by the next host turn
eq('pedal state push → ctrl', channelFor({ type: 'pedal', values: { drive: 0.5 }, t: 0 }), CH_CTRL)
eq('unknown type → ctrl (reliable)', channelFor({ type: 'future-drum' }), CH_CTRL)

// ICE config: public STUN must be configured — on guest/isolated WiFi the
// LAN host candidates never connect and srflx is the only fallback path
eq('ICE config: at least two STUN servers', ICE_SERVERS.length >= 2, true)
eq(
  'ICE config: all servers are stun: URLs (no TURN credentials in the bundle)',
  ICE_SERVERS.every((s) => String(s.urls).startsWith('stun:')),
  true,
)

if (fail.length > 0) {
  console.error('FAIL\n' + fail.join('\n'))
  process.exit(1)
}
console.log(`PASS ${pass}/${pass}`)
