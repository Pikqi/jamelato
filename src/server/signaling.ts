// Jam Elato — stateless signaling server.
// The only server state is a map of rooms to sockets; everything else
// (who is host, names, slots, playerId) belongs to the clients — the hub
// lives in the host tab (src/host/hub.ts). Once a P2P connection is up,
// the server only ever sees reconnects.
//
// WS protocol:
//   client → server:  join {room, role, sid?, alive?} · offer/answer/ice
//                     {to, ...} · leave
//   server → client:  joined {room, id} · peer {id, sid, alive?} (host only)
//                     · offer/answer/ice {from, ...} · leave {id}
//                     · error {reason} (e.g. room already has a host)
//
// `sid` is the phone's stable id (per page load). The host uses it to
// recognize a phone that dropped and re-joined through signaling while its
// P2P connection was still alive, and to not create a duplicate peer;
// `alive` is the phone's own claim that its P2P link is still up (a phone
// that tore its link down must get a fresh offer, whatever the host thinks).
//
// Only offer/answer/ice are relayed: `peer`/`leave` come from the server
// alone, so a phone cannot spoof them for another phone.
//
// Every socket is pinged (WS ping frame) every SIG_PING_MS; one that has
// sent nothing since the previous ping is dropped. Proxies and PaaS
// routers close idle sockets (~60 s), and the /sig socket is idle for
// the whole jam once P2P is up.
//
// Serves static files from dist/ behind the same origin; in production a
// TLS reverse proxy sits in front (wss required).

import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Socket } from 'node:net'

// PaaS hosts inject PORT; SIG_PORT is the explicit override (dev, e2e);
// a missing or garbage value falls back to 3001
const PORT = Number(process.env.SIG_PORT ?? process.env.PORT ?? 3001) || 3001
// DIST_DIR lets the unit tests serve a throwaway directory
const DIST = normalize(process.env.DIST_DIR ?? fileURLToPath(new URL('../../dist', import.meta.url)))
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** Signaling payloads are a few KB (offers with ICE); anything bigger is
 *  an attack or a bug — a client dribbling data into a never-completing
 *  frame must not grow the buffer without bound. */
const MAX_BUFFER_BYTES = 1024 * 1024
/** A socket that never joins is parked dead weight (slowloris) — drop it. */
const JOIN_TIMEOUT_MS = 10 * 60 * 1000
const PING_MS = Number(process.env.SIG_PING_MS) || 25000
const MAX_PHONES_PER_ROOM = 32
const RELAYED = new Set(['offer', 'answer', 'ice'])

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

// ---------- WebSocket framing (RFC 6455 subset) ----------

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

// ---------- Rooms: the only server-side state ----------

interface Room {
  host: Socket | null
  /** phone socket → {room id, phone sid} */
  phones: Map<Socket, { id: string; sid: string }>
  counter: number
}

const rooms = new Map<string, Room>()
/** socket → its room; the inverse of Room, kept in sync by join/leave paths */
const memberOf = new Map<Socket, { room: Room; code: string }>()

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
  return memberOf.get(socket) ?? null
}

function destroyRoom(code: string, room: Room): void {
  // host is gone — notify phones and drop the room
  for (const [socket] of room.phones) {
    send(socket, { type: 'leave', id: 'host' })
    memberOf.delete(socket)
  }
  if (room.host) memberOf.delete(room.host)
  rooms.delete(code)
  console.log(`[sig] room ${code} gone (host left)`)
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
  if (typeof msg.to !== 'string' || !RELAYED.has(msg.type as string)) return
  // in-room routing: to the host via "host", to a phone via its id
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
  if (room.host !== socket) return // only the host addresses phones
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
  memberOf.delete(socket)
  if (room.phones.size === 0 && room.host === null) rooms.delete(code)
  if (info) send(room.host, { type: 'leave', id: info.id, sid: info.sid })
  console.log(
    `[sig] - phone ${info?.id ?? '?'} left room ${code}  (${room.phones.size} left)`,
  )
}

function joinRoom(socket: Socket, roomCode: string, role: string, sid: string, alive: boolean): void {
  const code = roomCode.toUpperCase()
  if (!/^[A-Z0-9]{4,6}$/.test(code)) {
    send(socket, { type: 'error', reason: `invalid room code: ${JSON.stringify(roomCode)}` })
    socket.destroy()
    return
  }
  let room = rooms.get(code)
  if (role === 'host') {
    if (room?.host && !room.host.destroyed) {
      // a second host is rejected; the room stays intact
      send(socket, { type: 'error', reason: `room ${code} already has a host` })
      socket.destroy()
      return
    }
    if (!room) room = { host: null, phones: new Map(), counter: 0 }
    room.host = socket
    rooms.set(code, room)
    memberOf.set(socket, { room, code })
    send(socket, { type: 'joined', room: code, id: 'host' })
    // phones that joined before the host still need an offer
    for (const info of room.phones.values()) {
      send(socket, { type: 'peer', id: info.id, sid: info.sid })
    }
    console.log(`[sig] + host in room ${code}  (${room.phones.size} phones waiting)`)
  } else {
    if (room && room.phones.size >= MAX_PHONES_PER_ROOM) {
      send(socket, { type: 'error', reason: `room ${code} is full` })
      socket.destroy()
      return
    }
    if (!room) room = { host: null, phones: new Map(), counter: 0 }
    const id = `s${++room.counter}`
    room.phones.set(socket, { id, sid })
    rooms.set(code, room)
    memberOf.set(socket, { room, code })
    send(socket, { type: 'joined', room: code, id })
    send(room.host, { type: 'peer', id, sid, alive })
    console.log(`[sig] + phone ${id} in room ${code} (sid ${sid})`)
  }
}

function handleSocket(socket: Socket): void {
  socket.setNoDelay(true)
  let buffer: Buffer = Buffer.alloc(0)
  let joined = false
  const joinTimer = setTimeout(() => socket.destroy(), JOIN_TIMEOUT_MS)
  joinTimer.unref()
  let heard = true
  const pingTimer = setInterval(() => {
    if (!heard) {
      socket.destroy()
      return
    }
    heard = false
    if (!socket.destroyed) wsSend(socket, 0x9, Buffer.alloc(0))
  }, PING_MS)
  pingTimer.unref()
  socket.on('data', (chunk: Buffer) => {
    heard = true
    buffer = Buffer.concat([buffer, chunk])
    if (buffer.length > MAX_BUFFER_BYTES) {
      socket.destroy()
      return
    }
    const { frames, rest } = parseFrames(buffer)
    buffer = rest
    for (const { opcode, payload } of frames) {
      if (opcode === 0x1) {
        const text = payload.toString()
        if (!joined) {
          const msg = parseJson(text)
          if (msg?.type === 'join' && typeof msg.room === 'string') {
            joined = true
            clearTimeout(joinTimer)
            joinRoom(
              socket,
              msg.room,
              typeof msg.role === 'string' ? msg.role : 'phone',
              typeof msg.sid === 'string' ? msg.sid.slice(0, 64) : '',
              msg.alive === true,
            )
          } else {
            send(socket, { type: 'error', reason: 'first message must be join' })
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
    clearTimeout(joinTimer)
    clearInterval(pingTimer)
    const where = roomOf(socket)
    if (!where) return
    if (where.room.host === socket) destroyRoom(where.code, where.room)
    else phoneGone(where.code, where.room, socket)
  }
  socket.on('close', gone)
  socket.on('error', () => socket.destroy())
}

// ---------- HTTP: static files from dist/ ----------

interface Asset {
  mtimeMs: number
  size: number
  type: string
  etag: string
  raw: Buffer
  br?: Buffer
  gzip?: Buffer
}

/** Files are read, hashed and compressed once; a changed mtime/size (a
 *  rebuild under a running server) invalidates the entry. */
const assets = new Map<string, Asset>()
const COMPRESSIBLE = /^(text\/|application\/json|image\/svg)/

async function loadAsset(file: string): Promise<Asset | null> {
  const st = await stat(file)
  if (!st.isFile()) return null
  const cached = assets.get(file)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached
  const raw = await readFile(file)
  const asset: Asset = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    type: MIME[extname(file)] ?? 'application/octet-stream',
    etag: `"${createHash('sha1').update(raw).digest('base64url')}"`,
    raw,
  }
  assets.set(file, asset)
  return asset
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false
  if (header.trim() === '*') return true
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)
}

async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : 'ok')
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end()
    return
  }
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    res.writeHead(400).end()
    return
  }
  if (pathname === '/' || pathname === '/host') pathname = '/host.html'
  if (pathname === '/play') pathname = '/play.html'

  const file = normalize(join(DIST, pathname))
  if (file !== DIST && !file.startsWith(DIST + sep)) {
    res.writeHead(403).end()
    return
  }
  let asset: Asset | null = null
  try {
    asset = await loadAsset(file)
  } catch {
    // missing file
  }
  if (!asset) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found — run `pnpm build` first')
    return
  }

  // vite hashes everything under /assets/, so those never change in place
  const cacheControl = pathname.startsWith('/assets/')
    ? 'public, max-age=31536000, immutable'
    : 'no-cache'
  const headers: Record<string, string> = {
    'content-type': asset.type,
    'cache-control': cacheControl,
    etag: asset.etag,
    vary: 'accept-encoding',
  }
  if (etagMatches(req.headers['if-none-match'], asset.etag)) {
    res.writeHead(304, headers).end()
    return
  }

  let body = asset.raw
  if (COMPRESSIBLE.test(asset.type)) {
    const accept = String(req.headers['accept-encoding'] ?? '')
    if (/\bbr\b/.test(accept)) {
      body = asset.br ??= brotliCompressSync(asset.raw)
      headers['content-encoding'] = 'br'
    } else if (/\bgzip\b/.test(accept)) {
      body = asset.gzip ??= gzipSync(asset.raw)
      headers['content-encoding'] = 'gzip'
    }
  }
  headers['content-length'] = String(body.length)
  res.writeHead(200, headers)
  res.end(req.method === 'HEAD' ? undefined : body)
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
    `[sig] signaling on port ${PORT}: http://localhost:${PORT}/host  (static files from dist/)`,
  )
})
