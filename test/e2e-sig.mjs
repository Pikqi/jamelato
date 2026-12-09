// E2E test for signaling: rooms, offer/answer/ice routing, second-host
// rejection, leave notifications, clean room map.
// Standalone: starts the signaling server itself (port 3001, or SIG_PORT).
// Run: node test/e2e-sig.mjs

import { spawn } from 'node:child_process'
import net from 'node:net'
import { randomBytes } from 'node:crypto'

const PORT = Number(process.env.SIG_PORT) || 3001
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
const fail = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else fail.push(`${name}${detail ? ' — ' + detail : ''}`)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}

async function portFree(port) {
  try {
    await fetch(`http://localhost:${port}/`)
    return false
  } catch {
    return true
  }
}
if (!(await portFree(PORT))) {
  console.log(`FAIL  port ${PORT} (signaling) is busy — kill leftover servers before running (or set SIG_PORT)`)
  process.exit(1)
}

const server = spawn(process.execPath, ['--experimental-strip-types', 'src/server/signaling.ts'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, SIG_PORT: String(PORT) },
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
  check('host: joined with id "host"', joined?.id === 'host', JSON.stringify(joined))

  // --- phone join → host gets a peer notification with sid ---
  const phone = wsOpen('phone')
  await phone.opened
  phone.ws.send(JSON.stringify({ type: 'join', room: 'test', role: 'phone', sid: 'sid-abc' }))
  const pJoined = await waitFor(phone.inbox, (m) => m.type === 'joined')
  check('phone: joined with id "s1" (code normalized to uppercase)', pJoined?.id === 's1', JSON.stringify(pJoined))
  const peer = await waitFor(host.inbox, (m) => m.type === 'peer')
  check('host: peer notification {id:"s1", sid:"sid-abc"}', peer?.id === 's1' && peer?.sid === 'sid-abc', JSON.stringify(peer))

  // --- offer/answer/ice routing both ways ---
  phone.ws.send(JSON.stringify({ type: 'offer', to: 'host', sdp: 'v=0 offer' }))
  const offer = await waitFor(host.inbox, (m) => m.type === 'offer')
  check('offer: host receives with from "s1" and sid', offer?.from === 's1' && offer?.sid === 'sid-abc' && offer?.sdp === 'v=0 offer', JSON.stringify(offer))
  host.ws.send(JSON.stringify({ type: 'answer', to: 's1', sdp: 'v=0 answer' }))
  const answer = await waitFor(phone.inbox, (m) => m.type === 'answer')
  check('answer: phone receives with from "host"', answer?.from === 'host' && answer?.sdp === 'v=0 answer', JSON.stringify(answer))
  host.ws.send(JSON.stringify({ type: 'ice', to: 's1', candidate: 'candidate:1 1 UDP 1 127.0.0.1 5000 typ host' }))
  const ice = await waitFor(phone.inbox, (m) => m.type === 'ice')
  check('ice: host → phone routed', ice?.candidate?.includes('typ host'), JSON.stringify(ice))
  phone.ws.send(JSON.stringify({ type: 'ice', to: 'host', candidate: 'candidate:2 1 UDP 1 127.0.0.1 5001 typ host' }))
  const ice2 = await waitFor(host.inbox, (m) => m.type === 'ice')
  check('ice: phone → host routed (from "s1")', ice2?.from === 's1', JSON.stringify(ice2))

  // addressing a non-existent phone is silently ignored (no server crash)
  host.ws.send(JSON.stringify({ type: 'ice', to: 's99', candidate: 'x' }))
  await sleep(200)
  check('routing to a non-existent id does not kill the server', !server.killed && server.exitCode === null)

  // --- a second host in the same room: explicit rejection ---
  const host2 = wsOpen('host2')
  await host2.opened
  host2.ws.send(JSON.stringify({ type: 'join', room: 'TEST', role: 'host' }))
  const err = await waitFor(host2.inbox, (m) => m.type === 'error')
  check('second host: error "room TEST already has a host"', /already has a host/.test(String(err?.reason)), JSON.stringify(err))
  await host2.closed
  check('second host: socket closed after rejection', true)
  check('first host still in the room (no leave for it)', !(await waitFor(host.inbox, (m) => m.type === 'leave' && m.id === 'host', 300)))

  // --- phone drops → host gets leave with sid ---
  phone.ws.close()
  const leave = await waitFor(host.inbox, (m) => m.type === 'leave')
  check('phone drop: host receives leave {id:"s1", sid}', leave?.id === 's1' && leave?.sid === 'sid-abc', JSON.stringify(leave))

  // --- host drops → a new room with the same code works cleanly (map cleaned) ---
  host.ws.close()
  await sleep(300)
  const host3 = wsOpen('host3')
  await host3.opened
  host3.ws.send(JSON.stringify({ type: 'join', room: 'TEST', role: 'host' }))
  const j3 = await waitFor(host3.inbox, (m) => m.type === 'joined')
  check('after the room fell apart: a new host can open it', j3?.id === 'host', JSON.stringify(j3))
  host3.ws.close()

  // --- host leaves, a phone in the room gets leave for the host ---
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
  check('host drop: phone receives leave {id:"host"}', leaveHost?.id === 'host', JSON.stringify(leaveHost))
  phone4.ws.close()

  // --- invalid room code ---
  const bad = wsOpen('bad')
  await bad.opened
  bad.ws.send(JSON.stringify({ type: 'join', room: 'X', role: 'phone' }))
  const badErr = await waitFor(bad.inbox, (m) => m.type === 'error')
  check('invalid room code: error', /invalid room code/.test(String(badErr?.reason)), JSON.stringify(badErr))

  // --- 6-character room codes (the host generates them now) ---
  const host6 = wsOpen('host6')
  await host6.opened
  host6.ws.send(JSON.stringify({ type: 'join', room: 'abc123', role: 'host' }))
  const j6 = await waitFor(host6.inbox, (m) => m.type === 'joined')
  check('6-char room code: accepted (normalized)', j6?.room === 'ABC123', JSON.stringify(j6))
  host6.ws.close()

  // --- buffer cap: a client dribbling data into a never-completing frame
  //     (the memory-DoS pattern) is destroyed once the buffer passes 1 MB ---
  const sock = net.connect(PORT, 'localhost')
  const closed = new Promise((r) => sock.once('close', r))
  sock.on('error', () => {}) // destroy can surface ECONNRESET — irrelevant here
  const handshake = new Promise((r) => sock.once('data', r))
  sock.write(
    'GET /sig HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  )
  await handshake
  // FIN + text opcode, len marker 126 → claims a 65535-byte frame, then
  // sends far more than the cap (the server must drop, not buffer, it)
  sock.write(Buffer.concat([Buffer.from([0x81, 0x7e, 0xff, 0xff]), Buffer.alloc(1024 * 1024 + 4096)]))
  const closedFast = await Promise.race([closed.then(() => true), sleep(3000).then(() => false)])
  check('oversized buffer: server destroys the socket', closedFast)
  sock.destroy()
} finally {
  server.kill('SIGTERM')
  await sleep(200)
  if (!server.killed) server.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (${pass} passed)`)
if (serverLog.includes('Error')) console.log('\n--- server log (may contain harmless output) ---\n' + serverLog)
process.exit(fail.length === 0 ? 0 : 1)
