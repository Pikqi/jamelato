// Jam Elato — WebRTC grana, faza 1: signalizacioni server.
// Bez stanja: jedina struktura je mapa soba → skupovi soketa. Sve ostalo
// (ko je host, imena, slotovi, playerId) je stvar klijenata — hub živi u
// host tabu (src/host/hub.ts). Kad se P2P veza uspostavi, server više ne
// vidi ništa osim reconnect-a.
//
// WS protokol (v. PLAN-WEBRTC.md, proširen adresiranjem jer je topologija
// zvezda sa više telefona):
//   klijent → server:  join {room, role, sid?} · offer/answer/ice {to, ...}
//                      · leave
//   server → klijent:  joined {room, id} · peer {id, sid} (samo host)
//                      · offer/answer/ice {from, ...} · leave {id}
//                      · error {reason} (npr. soba već ima hosta)
//
// `sid` je trajni id telefona (po učitavanju stranice) — host ga koristi
// da prepozna telefon koji se samo prekinuo i tiho ponovo prijavio kroz
// signalizaciju (P2P veza je celo vreme živa) i ne pravi mu dupli peer.
//
// Pokretanje: `node --experimental-strip-types signaling.ts` — servira i
// statiku iz dist/ (prod topologija: statika + signalizacija iza istog
// porekla; u produkciji ispred ovoga stoji TLS reverse proxy, wss obavezan).

import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Socket } from 'node:net'

const PORT = 3001
const DIST = normalize(fileURLToPath(new URL('./dist', import.meta.url)))
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

// ---------- WebSocket protokol (RFC 6455, isti podskup kao u server.ts) ----------

interface RawFrame {
  opcode: number
  payload: Buffer
}

function parseFrames(buf: Buffer): { frames: RawFrame[]; rest: Buffer } {
  const frames: RawFrame[] = []
  let i = 0
  while (i + 2 <= buf.length) {
    const opcode = buf[i] & 0x0f
    const masked = (buf[i + 1] & 0x80) !== 0
    let len = buf[i + 1] & 0x7f
    let off = i + 2
    if (len === 126) {
      if (off + 2 > buf.length) break
      len = buf.readUInt16BE(off)
      off += 2
    } else if (len === 127) {
      if (off + 8 > buf.length) break
      len = Number(buf.readBigUInt64BE(off))
      off += 8
    }
    const maskKey = masked ? buf.subarray(off, off + 4) : undefined
    if (masked) off += 4
    if (off + len > buf.length) break
    const payload = Buffer.from(buf.subarray(off, off + len))
    if (maskKey) for (let j = 0; j < payload.length; j++) payload[j] ^= maskKey[j & 3]
    frames.push({ opcode, payload })
    i = off + len
  }
  return { frames, rest: Buffer.from(buf.subarray(i)) }
}

function wsSend(socket: Socket, opcode: number, payload: Buffer): void {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  socket.write(Buffer.concat([header, payload]))
}

const sendText = (socket: Socket, text: string) => wsSend(socket, 0x1, Buffer.from(text))

// ---------- Sobe: jedino stanje na serveru ----------

interface Room {
  host: Socket | null
  /** telefon → {id u sobi, sid telefona} */
  phones: Map<Socket, { id: string; sid: string }>
  counter: number
}

const rooms = new Map<string, Room>()

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const msg = JSON.parse(text)
    return typeof msg === 'object' && msg !== null && typeof msg.type === 'string'
      ? (msg as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function send(socket: Socket | null | undefined, obj: unknown): void {
  if (socket && !socket.destroyed) sendText(socket, JSON.stringify(obj))
}

function roomOf(socket: Socket): { room: Room; code: string } | null {
  for (const [code, room] of rooms) {
    if (room.host === socket || room.phones.has(socket)) return { room, code }
  }
  return null
}

function destroyRoom(code: string, room: Room): void {
  // host je otišao — zvezda je mrtva; javi telefonima i počisti sobu
  for (const [socket] of room.phones) send(socket, { type: 'leave', id: 'host' })
  rooms.delete(code)
  console.log(`[sig] soba ${code} nestala (host otišao)`)
}

function onMessage(socket: Socket, text: string): void {
  const msg = parseJson(text)
  if (!msg) return
  const where = roomOf(socket)
  if (!where) return
  const { room, code } = where

  if (msg.type === 'leave') {
    if (room.host === socket) destroyRoom(code, room)
    else phoneGone(code, room, socket)
    socket.destroy()
    return
  }
  if (typeof msg.to !== 'string') return
  // rutiranje unutar sobe: hostu na "host", telefonu na njegov id
  if (msg.to === 'host') {
    if (room.host !== null && room.host !== socket) {
      const { id, sid } = room.phones.get(socket) ?? {}
      const fwd: Record<string, unknown> = { ...msg, from: id ?? '' }
      if (sid !== undefined) fwd.sid = sid
      delete fwd.to
      send(room.host, fwd)
    }
    return
  }
  if (room.host !== socket) return // samo host adresira telefone
  for (const [peer, info] of room.phones) {
    if (info.id === msg.to) {
      const fwd: Record<string, unknown> = { ...msg, from: 'host' }
      delete fwd.to
      send(peer, fwd)
      return
    }
  }
}

function phoneGone(code: string, room: Room, socket: Socket): void {
  const info = room.phones.get(socket)
  room.phones.delete(socket)
  if (room.phones.size === 0 && room.host === null) rooms.delete(code)
  if (info) send(room.host, { type: 'leave', id: info.id, sid: info.sid })
  console.log(
    `[sig] - telefon ${info?.id ?? '?'} iz sobe ${code}  (u sobi: ${room.phones.size})`,
  )
}

function joinRoom(socket: Socket, roomCode: string, role: string, sid: string): void {
  const code = roomCode.toUpperCase()
  if (!/^[A-Z0-9]{4,6}$/.test(code)) {
    send(socket, { type: 'error', reason: `neispravan kod sobe: ${JSON.stringify(roomCode)}` })
    socket.destroy()
    return
  }
  let room = rooms.get(code)
  if (role === 'host') {
    if (room?.host && !room.host.destroyed) {
      // dva hosta u istoj sobi: jasno odbijanje, soba ostaje netaknuta
      send(socket, { type: 'error', reason: `soba ${code} već ima hosta` })
      socket.destroy()
      return
    }
    if (!room) room = { host: null, phones: new Map(), counter: 0 }
    room.host = socket
    rooms.set(code, room)
    send(socket, { type: 'joined', room: code, id: 'host' })
    // telefoni koji čekaju u sobi pre hosta trebaju offer i sad
    for (const info of room.phones.values()) {
      send(socket, { type: 'peer', id: info.id, sid: info.sid })
    }
    console.log(`[sig] + host u sobi ${code}  (čeka telefone: ${room.phones.size})`)
  } else {
    if (!room) room = { host: null, phones: new Map(), counter: 0 }
    const id = `s${++room.counter}`
    room.phones.set(socket, { id, sid })
    rooms.set(code, room)
    send(socket, { type: 'joined', room: code, id })
    send(room.host, { type: 'peer', id, sid })
    console.log(`[sig] + telefon ${id} u sobi ${code} (sid ${sid})`)
  }
}

function handleSocket(socket: Socket): void {
  socket.setNoDelay(true)
  let buffer: Buffer = Buffer.alloc(0)
  let joined = false
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    const { frames, rest } = parseFrames(buffer)
    buffer = rest
    for (const { opcode, payload } of frames) {
      if (opcode === 0x1) {
        const text = payload.toString()
        if (!joined) {
          const msg = parseJson(text)
          if (msg?.type === 'join' && typeof msg.room === 'string') {
            joined = true
            joinRoom(
              socket,
              msg.room,
              typeof msg.role === 'string' ? msg.role : 'phone',
              typeof msg.sid === 'string' ? msg.sid.slice(0, 64) : '',
            )
          } else {
            send(socket, { type: 'error', reason: 'prva poruka mora biti join' })
            socket.destroy()
          }
          continue
        }
        onMessage(socket, text)
      } else if (opcode === 0x8) {
        socket.destroy()
      } else if (opcode === 0x9) {
        wsSend(socket, 0xa, payload)
      }
    }
  })

  const gone = () => {
    const where = roomOf(socket)
    if (!where) return
    if (where.room.host === socket) destroyRoom(where.code, where.room)
    else phoneGone(where.code, where.room, socket)
  }
  socket.on('close', gone)
  socket.on('error', () => socket.destroy())
}

// ---------- HTTP: statika iz dist/ (isto kao server.ts) ----------

async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  let pathname = decodeURIComponent(url.pathname)
  if (pathname === '/' || pathname === '/host') pathname = '/host.html'
  if (pathname === '/play') pathname = '/play.html'
  if (pathname === '/lan') pathname = '/lan.html'

  const file = normalize(join(DIST, pathname))
  if (file !== DIST && !file.startsWith(DIST + sep)) {
    res.writeHead(403).end()
    return
  }
  try {
    const data = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' })
    res.end(data)
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('nema fajla — pokreni `pnpm build` prvo')
  }
}

const server = createServer((req, res) => {
  serveStatic(req, res).catch((err) => {
    console.error('[http]', err)
    res.writeHead(500).end()
  })
})

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const sock = socket as Socket
  if (url.pathname !== '/sig') {
    socket.destroy()
    return
  }
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || !/^websocket$/i.test(String(req.headers.upgrade ?? ''))) {
    socket.destroy()
    return
  }
  const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
  sock.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n',
  )
  handleSocket(sock)
})

server.listen(PORT, () => {
  console.log(
    `[sig] signalizacija na portu ${PORT}: http://localhost:${PORT}/host  (statika iz dist/)`,
  )
})
