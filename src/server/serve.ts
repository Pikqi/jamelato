// Jam Elato — production server: the built pages from dist/ plus
// signaling (signaling.ts) behind one origin. In production a TLS reverse
// proxy sits in front (wss required). Dev does not use this file — vite
// serves the pages and attaches the same signaling (vite.config.ts).

import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SIG_PATH, attachSignaling } from './signaling.ts'

// PaaS hosts inject PORT; SIG_PORT is the explicit override (e2e);
// a missing or garbage value falls back to 3001
const PORT = Number(process.env.SIG_PORT ?? process.env.PORT ?? 3001) || 3001
// DIST_DIR lets the unit tests serve a throwaway directory
const DIST = normalize(process.env.DIST_DIR ?? fileURLToPath(new URL('../../dist', import.meta.url)))

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

// ---------- static files from dist/ ----------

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
  if (pathname === '/') pathname = '/index.html'
  if (pathname === '/host') pathname = '/host.html'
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

attachSignaling(server)
server.on('upgrade', (req, socket) => {
  if (new URL(req.url ?? '/', 'http://localhost').pathname !== SIG_PATH) socket.destroy()
})

server.listen(PORT, () => {
  console.log(`[sig] signaling on port ${PORT}: http://localhost:${PORT}/host  (static files from dist/)`)
})
