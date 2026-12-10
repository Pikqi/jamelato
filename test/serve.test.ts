// Unit tests for the static serving of signaling.ts: node --experimental-strip-types test/serve.test.ts
// Starts the real server on a free port against a throwaway dist directory.
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { gunzipSync, brotliDecompressSync } from 'node:zlib'

let pass = 0
const fail: string[] = []
function eq(name: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++
  else fail.push(`${name}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`)
}

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
  })

const root = mkdtempSync(join(tmpdir(), 'elato-dist-'))
mkdirSync(join(root, 'dist', 'assets'), { recursive: true })
const html = '<!doctype html><title>x</title>' + '<p>jam</p>'.repeat(200)
const js = 'console.log("hi")\n'.repeat(200)
writeFileSync(join(root, 'dist', 'host.html'), html)
writeFileSync(join(root, 'dist', 'assets', 'app-abc123.js'), js)
writeFileSync(join(root, 'dist', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))
writeFileSync(join(root, 'secret.txt'), 'top secret')

const port = await freePort()
const child = spawn(process.execPath, ['--experimental-strip-types', 'src/server/signaling.ts'], {
  env: { ...process.env, SIG_PORT: String(port), DIST_DIR: join(root, 'dist') },
  stdio: ['ignore', 'pipe', 'inherit'],
})
await new Promise<void>((resolve, reject) => {
  child.once('error', reject)
  child.once('exit', () => reject(new Error('server exited early')))
  child.stdout.on('data', (d) => String(d).includes('signaling on port') && resolve())
})

interface Res {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}
// raw http.request: fetch() would add its own accept-encoding and decode transparently
const get = (path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Res> =>
  new Promise((resolve, reject) => {
    const req = request({ port, path, method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
      )
    })
    req.on('error', reject)
    req.end()
  })

try {
  const health = await get('/healthz')
  eq('healthz: 200', health.status, 200)
  eq('healthz: body ok', health.body.toString(), 'ok')

  const page = await get('/host')
  eq('html: 200', page.status, 200)
  eq('html: revalidates', page.headers['cache-control'], 'no-cache')
  eq('html: identity without accept-encoding', page.body.toString(), html)
  eq('html: no content-encoding', page.headers['content-encoding'], undefined)

  const asset = await get('/assets/app-abc123.js')
  eq('asset: immutable', asset.headers['cache-control'], 'public, max-age=31536000, immutable')

  const etag = String(page.headers.etag)
  eq('etag: present', /^"[\w-]+"$/.test(etag), true)
  const cond = await get('/host', { 'if-none-match': etag })
  eq('304 on matching If-None-Match', cond.status, 304)
  eq('304: empty body', cond.body.length, 0)
  eq('304: keeps the etag', cond.headers.etag, etag)
  eq('weak validator matches', (await get('/host', { 'if-none-match': 'W/' + etag })).status, 304)
  eq('stale etag gets the file', (await get('/host', { 'if-none-match': '"nope"' })).status, 200)

  const gz = await get('/host', { 'accept-encoding': 'gzip' })
  eq('gzip: content-encoding', gz.headers['content-encoding'], 'gzip')
  eq('gzip: roundtrip', gunzipSync(gz.body).toString(), html)
  eq('gzip: smaller', gz.body.length < html.length, true)
  eq('gzip: vary', gz.headers.vary, 'accept-encoding')
  eq('gzip: same etag per file', gz.headers.etag, etag)

  const br = await get('/assets/app-abc123.js', { 'accept-encoding': 'gzip, br' })
  eq('br preferred', br.headers['content-encoding'], 'br')
  eq('br: roundtrip', brotliDecompressSync(br.body).toString(), js)

  const png = await get('/logo.png', { 'accept-encoding': 'gzip, br' })
  eq('binary is not compressed', png.headers['content-encoding'], undefined)
  eq('binary: length', png.body.length, 7)

  const head = await get('/host', { 'accept-encoding': 'gzip' }, 'HEAD')
  eq('HEAD: 200 without body', [head.status, head.body.length], [200, 0])

  eq('missing file: 404', (await get('/nope.js')).status, 404)
  eq('traversal: encoded ..', (await get('/..%2fsecret.txt')).status, 403)
  eq('traversal: dot segments are normalized away, never escape', (await get('/%2e%2e/secret.txt')).status, 404)
  eq('traversal: sibling prefix', (await get('/..%2fdist-evil%2fx')).status, 403)
  eq('bad escape: 400', (await get('/%E0%A4%A')).status, 400)
  eq('POST: 405', (await get('/host', {}, 'POST')).status, 405)
} finally {
  child.kill()
  rmSync(root, { recursive: true, force: true })
}

if (fail.length > 0) {
  console.error('FAIL\n' + fail.join('\n'))
  process.exit(1)
}
console.log(`PASS ${pass}/${pass}`)
