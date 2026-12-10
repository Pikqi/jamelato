// Unit tests for the host hub (src/host/hub.ts) on fake browser APIs:
// node --experimental-strip-types test/hub.test.ts
// Covers the setup deadline of the watchdog, the sid dedup (reuse only a
// live link) and signaling routing after a re-join.
import { FakePC, FakeWebSocket, clock, install, settle } from './fakes/rtc.ts'

install()
const { HostBus } = await import('../src/host/hub.ts')
const { SETUP_TIMEOUT_MS } = await import('../src/shared/rtc.ts')

let pass = 0
const fail: string[] = []
function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

type Msg = Record<string, unknown>
type Hub = InstanceType<typeof HostBus>

function makeHub(): { hub: Hub; ws: FakeWebSocket; got: Msg[] } {
  const got: Msg[] = []
  const hub = new HostBus({ onMessage: (m) => got.push(m as unknown as Msg), onStatus: () => {} })
  hub.connect()
  const ws = FakeWebSocket.last()
  ws.open()
  ws.deliver({ type: 'joined', room: hub.roomCode, id: 'host' })
  return { hub, ws, got }
}

const watchdog = (hub: Hub) => (hub as unknown as { watchdog(): void }).watchdog()
const byes = (got: Msg[]) => got.filter((m) => m.type === 'bye').map((m) => m.playerId)
const sentTo = (ws: FakeWebSocket, type: string) =>
  ws.sent.filter((m) => m.type === type).map((m) => m.to)

/** A peer that completed setup: both channels open, the phone said hello. */
function linkUp(pc: FakePC): void {
  const [ctrl, events] = pc.channels
  ctrl.open()
  events.open()
  ctrl.receive({ type: 'hello', name: 'A', instrument: 'pad', req: 1 })
}

// --- watchdog: a negotiating peer gets the setup deadline, not 3 s ---
{
  const { hub, ws, got } = makeHub()
  ws.deliver({ type: 'peer', id: 's1', sid: 'A', alive: false })
  await settle()
  eq('offer sent to the phone', sentTo(ws, 'offer'), ['s1'])
  clock.now += 5000
  watchdog(hub)
  eq('negotiating peer survives 5 s of silence', hub.peerCount, 1)
  clock.now += SETUP_TIMEOUT_MS - 5000 + 500
  watchdog(hub)
  eq('negotiating peer survives the phone setup deadline', hub.peerCount, 1)
  clock.now += 3000
  watchdog(hub)
  eq('peer that never spoke dropped past the host setup deadline', byes(got), ['p1'])
  hub.close()
}

// --- watchdog: after the first message the 3 s heartbeat rule applies ---
{
  const { hub, ws, got } = makeHub()
  ws.deliver({ type: 'peer', id: 's1', sid: 'A', alive: false })
  await settle()
  clock.now += 10000
  linkUp(FakePC.last())
  eq('welcome answers the hello', FakePC.last().channels[0].sent[0]?.type, 'welcome')
  clock.now += 2500
  watchdog(hub)
  eq('linked peer survives 2.5 s', byes(got), [])
  clock.now += 1000
  watchdog(hub)
  eq('linked peer dropped after 3 s of silence', byes(got), ['p1'])
  hub.close()
}

// --- sid dedup: a silent signaling reconnect reuses the live peer ---
{
  const { hub, ws, got } = makeHub()
  ws.deliver({ type: 'peer', id: 's1', sid: 'A', alive: false })
  await settle()
  const pc = FakePC.last()
  linkUp(pc)
  const pcs = FakePC.all.length
  ws.deliver({ type: 'leave', id: 's1', sid: 'A' })
  ws.deliver({ type: 'peer', id: 's2', sid: 'A', alive: true })
  await settle()
  eq('alive re-join: no new peer connection', FakePC.all.length, pcs)
  eq('alive re-join: no bye', byes(got), [])
  eq('alive re-join: no new offer', sentTo(ws, 'offer'), ['s1'])
  pc.onicecandidate?.({ candidate: { candidate: 'c1' } })
  eq('ICE after the re-join goes to the new signaling id', sentTo(ws, 'ice'), ['s2'])
  hub.close()
}

// --- sid dedup: the phone tore its link down (alive false) while the host
//     still sees an open ctrl — must get a fresh offer, not silence ---
{
  const { hub, ws, got } = makeHub()
  ws.deliver({ type: 'peer', id: 's1', sid: 'A', alive: false })
  await settle()
  const old = FakePC.last()
  linkUp(old)
  ws.deliver({ type: 'peer', id: 's2', sid: 'A', alive: false })
  await settle()
  eq('dead-on-the-phone re-join: old peer gets bye', byes(got), ['p1'])
  eq('dead-on-the-phone re-join: old PC closed', old.closed, true)
  eq('dead-on-the-phone re-join: fresh offer to the new id', sentTo(ws, 'offer'), ['s1', 's2'])
  eq('dead-on-the-phone re-join: one peer left', hub.peerCount, 1)
  hub.close()
}

// --- sid dedup: the phone claims alive but the host's ctrl never opened ---
{
  const { hub, ws, got } = makeHub()
  ws.deliver({ type: 'peer', id: 's1', sid: 'A', alive: false })
  await settle()
  ws.deliver({ type: 'peer', id: 's2', sid: 'A', alive: true })
  await settle()
  eq('re-join of an unopened peer: bye + fresh offer', [byes(got), sentTo(ws, 'offer')], [['p1'], ['s1', 's2']])
  hub.close()
}

// --- the offer goes to the CURRENT signaling id even if the phone
//     re-joined while the offer was being created ---
{
  const { hub, ws } = makeHub()
  ws.deliver({ type: 'peer', id: 's1', sid: 'A', alive: false })
  const peers = (hub as unknown as { bySid: Map<string, { sigId: string }> }).bySid
  peers.get('A')!.sigId = 's9'
  await settle()
  eq('offer uses peer.sigId at send time', sentTo(ws, 'offer'), ['s9'])
  hub.close()
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL\n${fail.join('\n')}\n(${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
