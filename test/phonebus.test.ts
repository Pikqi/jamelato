// Unit tests for the phone transport state machine (PhoneBus in
// src/shared/bus.ts) on fake browser APIs:
// node --experimental-strip-types test/phonebus.test.ts
// Covers re-link on a second offer, the host's signaling leave vs a live
// link, and the `alive` claim in join.
import { FakePC, FakeWebSocket, install, settle } from './fakes/rtc.ts'

install('#ROOM42')
const { PhoneBus } = await import('../src/shared/bus.ts')

let pass = 0
const fail: string[] = []
function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

type Phone = InstanceType<typeof PhoneBus>

function makePhone(): { bus: Phone; ws: FakeWebSocket; opens: () => number } {
  let opens = 0
  const bus = new PhoneBus(() => {}, () => {})
  bus.onOpen = () => opens++
  bus.connect()
  const ws = FakeWebSocket.last()
  ws.open()
  ws.deliver({ type: 'joined', room: 'ROOM42', id: 's1' })
  return { bus, ws, opens: () => opens }
}

async function offerAndLink(ws: FakeWebSocket): Promise<FakePC> {
  ws.deliver({ type: 'offer', from: 'host', sdp: 'offer-sdp' })
  await settle()
  const pc = FakePC.last()
  pc.announce('ctrl').open()
  pc.announce('events').open()
  return pc
}

// --- join carries alive: false before any link ---
{
  const { bus, ws } = makePhone()
  eq('first join: alive false', ws.sent[0], { type: 'join', room: 'ROOM42', role: 'phone', sid: ws.sent[0].sid, alive: false })
  bus.close()
}

// --- a second offer while linked: the new link must link up again ---
{
  const { bus, ws, opens } = makePhone()
  const first = await offerAndLink(ws)
  eq('first link-up fires onOpen', opens(), 1)
  eq('answer sent to the host', ws.sent.filter((m) => m.type === 'answer').length, 1)
  await offerAndLink(ws)
  eq('second offer closes the old PC', first.closed, true)
  eq('second link-up fires onOpen again (hello + snapshot)', opens(), 2)
  bus.close()
}

// --- the host's signaling leave does not kill a live link ---
{
  const { bus, ws } = makePhone()
  const pc = await offerAndLink(ws)
  ws.deliver({ type: 'leave', id: 'host' })
  eq('leave while up: PC kept', pc.closed, false)
  eq('leave while up: signaling socket renewed', ws.closed, true)
  bus.close()
}

// --- the re-join after that leave claims alive: true ---
{
  const { bus, ws } = makePhone()
  await offerAndLink(ws)
  ws.deliver({ type: 'leave', id: 'host' })
  await new Promise((r) => setTimeout(r, 2100)) // SigClient retries after 2 s
  const ws2 = FakeWebSocket.last()
  ws2.open()
  eq('re-join while linked: alive true', ws2.sent[0]?.alive, true)
  bus.close()
}

// --- the host's leave during negotiation drops the half-built link ---
{
  const { bus, ws } = makePhone()
  ws.deliver({ type: 'offer', from: 'host', sdp: 'offer-sdp' })
  await settle()
  const pc = FakePC.last()
  ws.deliver({ type: 'leave', id: 'host' })
  eq('leave while negotiating: PC closed', pc.closed, true)
  eq('leave while negotiating: signaling socket renewed', ws.closed, true)
  bus.close()
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL\n${fail.join('\n')}\n(${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
