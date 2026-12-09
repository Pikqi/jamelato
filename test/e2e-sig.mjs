// E2E test signalizacije (faza 1): sobe, rutiranje offer/answer/ice,
// odbijanje drugog hosta, javljanje leave, čista mapa soba.
// Samostalan: sam diže signaling.ts na portu 3001.
// Pokretanje: node test/e2e-sig.mjs

import { spawn } from 'node:child_process'

const PORT = 3001
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
const fail = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else fail.push(`${name}${detail ? ' — ' + detail : ''}`)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}

const server = spawn(process.execPath, ['--experimental-strip-types', 'signaling.ts'], {
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (d) => (serverLog += d))
server.stderr.on('data', (d) => (serverLog += d))
await sleep(800)

function wsOpen(name) {
  const ws = new WebSocket(`ws://localhost:${PORT}/sig`)
  const inbox = []
  ws.onmessage = (e) => {
    inbox.push(JSON.parse(e.data))
  }
  const closed = new Promise((r) => (ws.onclose = r))
  const opened = new Promise((r, rej) => {
    ws.onopen = r
    ws.onerror = rej
  })
  return { ws, inbox, opened, closed, name }
}

async function waitFor(inbox, pred, ms = 3000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const m = inbox.find(pred)
    if (m) return m
    await sleep(50)
  }
  return undefined
}

try {
  // --- host join ---
  const host = wsOpen('host')
  await host.opened
  host.ws.send(JSON.stringify({ type: 'join', room: 'TEST', role: 'host' }))
  const joined = await waitFor(host.inbox, (m) => m.type === 'joined')
  check('host: joined sa id "host"', joined?.id === 'host', JSON.stringify(joined))

  // --- telefon join → host dobija peer notifikaciju sa sid ---
  const phone = wsOpen('phone')
  await phone.opened
  phone.ws.send(JSON.stringify({ type: 'join', room: 'test', role: 'phone', sid: 'sid-abc' }))
  const pJoined = await waitFor(phone.inbox, (m) => m.type === 'joined')
  check('telefon: joined sa id "s1" (kod normalizovan na velika slova)', pJoined?.id === 's1', JSON.stringify(pJoined))
  const peer = await waitFor(host.inbox, (m) => m.type === 'peer')
  check('host: peer notifikacija {id:"s1", sid:"sid-abc"}', peer?.id === 's1' && peer?.sid === 'sid-abc', JSON.stringify(peer))

  // --- rutiranje offer/answer/ice u oba smera ---
  phone.ws.send(JSON.stringify({ type: 'offer', to: 'host', sdp: 'v=0 offer' }))
  const offer = await waitFor(host.inbox, (m) => m.type === 'offer')
  check('offer: host prima sa from "s1" i sid', offer?.from === 's1' && offer?.sid === 'sid-abc' && offer?.sdp === 'v=0 offer', JSON.stringify(offer))
  host.ws.send(JSON.stringify({ type: 'answer', to: 's1', sdp: 'v=0 answer' }))
  const answer = await waitFor(phone.inbox, (m) => m.type === 'answer')
  check('answer: telefon prima sa from "host"', answer?.from === 'host' && answer?.sdp === 'v=0 answer', JSON.stringify(answer))
  host.ws.send(JSON.stringify({ type: 'ice', to: 's1', candidate: 'candidate:1 1 UDP 1 127.0.0.1 5000 typ host' }))
  const ice = await waitFor(phone.inbox, (m) => m.type === 'ice')
  check('ice: host → telefon rutiran', ice?.candidate?.includes('typ host'), JSON.stringify(ice))
  phone.ws.send(JSON.stringify({ type: 'ice', to: 'host', candidate: 'candidate:2 1 UDP 1 127.0.0.1 5001 typ host' }))
  const ice2 = await waitFor(host.inbox, (m) => m.type === 'ice')
  check('ice: telefon → host rutiran (from "s1")', ice2?.from === 's1', JSON.stringify(ice2))

  // adresiranje nepostojećeg telefona se tiho ignoriše (nema crash servera)
  host.ws.send(JSON.stringify({ type: 'ice', to: 's99', candidate: 'x' }))
  await sleep(200)
  check('rutiranje na nepostojeći id ne obara server', !server.killed && server.exitCode === null)

  // --- drugi host u istoj sobi: jasno odbijanje ---
  const host2 = wsOpen('host2')
  await host2.opened
  host2.ws.send(JSON.stringify({ type: 'join', room: 'TEST', role: 'host' }))
  const err = await waitFor(host2.inbox, (m) => m.type === 'error')
  check('drugi host: error "soba TEST već ima hosta"', /već ima hosta/.test(String(err?.reason)), JSON.stringify(err))
  await host2.closed
  check('drugi host: socket zatvoren posle odbijanja', true)
  check('prvi host i dalje u sobi (nema leave za njega)', !(await waitFor(host.inbox, (m) => m.type === 'leave' && m.id === 'host', 300)))

  // --- telefon padne → host dobija leave sa sid ---
  phone.ws.close()
  const leave = await waitFor(host.inbox, (m) => m.type === 'leave')
  check('telefon pad: host prima leave {id:"s1", sid}', leave?.id === 's1' && leave?.sid === 'sid-abc', JSON.stringify(leave))

  // --- host padne → nova soba sa istim kodom radi čisto (mapa očišćena) ---
  host.ws.close()
  await sleep(300)
  const host3 = wsOpen('host3')
  await host3.opened
  host3.ws.send(JSON.stringify({ type: 'join', room: 'TEST', role: 'host' }))
  const j3 = await waitFor(host3.inbox, (m) => m.type === 'joined')
  check('posle raspada sobe: novi host može da je otvori', j3?.id === 'host', JSON.stringify(j3))
  host3.ws.close()

  // --- host otišao, telefon u sobi dobija leave za hosta ---
  const host4 = wsOpen('host4')
  await host4.opened
  host4.ws.send(JSON.stringify({ type: 'join', room: 'KRAJ', role: 'host' }))
  await waitFor(host4.inbox, (m) => m.type === 'joined')
  const phone4 = wsOpen('phone4')
  await phone4.opened
  phone4.ws.send(JSON.stringify({ type: 'join', room: 'KRAJ', role: 'phone', sid: 'sid4' }))
  await waitFor(phone4.inbox, (m) => m.type === 'joined')
  host4.ws.close()
  const leaveHost = await waitFor(phone4.inbox, (m) => m.type === 'leave')
  check('host pad: telefon dobija leave {id:"host"}', leaveHost?.id === 'host', JSON.stringify(leaveHost))
  phone4.ws.close()

  // --- neispravan kod sobe ---
  const bad = wsOpen('bad')
  await bad.opened
  bad.ws.send(JSON.stringify({ type: 'join', room: 'X', role: 'phone' }))
  const badErr = await waitFor(bad.inbox, (m) => m.type === 'error')
  check('neispravan kod sobe: error', /neispravan kod/.test(String(badErr?.reason)), JSON.stringify(badErr))
} finally {
  server.kill('SIGTERM')
  await sleep(200)
  if (!server.killed) server.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (prošlo ${pass})`)
if (serverLog.includes('Error')) console.log('\n--- server log (može sadržati bezazlene stvari) ---\n' + serverLog)
process.exit(fail.length === 0 ? 0 : 1)
