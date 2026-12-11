// E2E test of the PRODUCTION serving path: no vite — the signaling server
// itself serves the built bundle from dist/ (`pnpm start`), which no other
// suite covers. One host + two phones on http://localhost:3001 must reach
// "connected" with two cards on the host (the multi-device case), and the
// fragment-less /play must show the room-code hint.
//
// Standalone: starts the signaling server itself (it serves dist/ on one
// port). Ports are configurable via env so parallel worktrees do not
// fight over the defaults: SIG_PORT (default 3001, pages + signaling
// behind one origin), CDP_BASE (default 9222; one debug port per
// browser, +1 each). dist/ must be built first (`pnpm build`) — the test
// never builds. Ports must be free. Assertions read the rendered DOM.
// Run: node test/e2e-prod.mjs  (CHROME=… for a different binary)

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SIG_PORT = Number(process.env.SIG_PORT) || 3001
const CDP_BASE = Number(process.env.CDP_BASE) || 9222
const BASE = `http://localhost:${SIG_PORT}`
const CHROME = process.env.CHROME ?? 'chromium'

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

for (const [port, name] of [
  [SIG_PORT, 'signaling'],
  [CDP_BASE, 'host CDP'],
  [CDP_BASE + 1, 'phone1 CDP'],
  [CDP_BASE + 2, 'phone2 CDP'],
  [CDP_BASE + 3, 'no-hash phone CDP'],
]) {
  if (!(await portFree(port))) {
    console.log(
      `FAIL  port ${port} (${name}) is busy — kill leftover servers/chromium before running (or set SIG_PORT/CDP_BASE)`,
    )
    process.exit(1)
  }
}

if (!existsSync('dist/play.html')) {
  console.log('FAIL  dist/play.html missing — run pnpm build first')
  process.exit(1)
}

// --- server: signaling, which also serves dist/ in production ---
const sig = spawn(process.execPath, ['--experimental-strip-types', 'src/server/serve.ts'], {
  stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, SIG_PORT: String(SIG_PORT) },
})
async function waitHttp(url, ms = 20000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try {
      if ((await fetch(url)).ok) return true
    } catch {}
    await sleep(300)
  }
  return false
}
if (!(await waitHttp(`${BASE}/host`))) {
  console.log(`FAIL  signaling did not come up on :${SIG_PORT}`)
  sig.kill('SIGKILL')
  process.exit(1)
}

// --- CDP helper: spawn with about:blank, then navigate and wait for the module ourselves ---
async function openPage(url, debugPort) {
  const profile = mkdtempSync(join(tmpdir(), 'elato-prod-'))
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      `--remote-debugging-port=${debugPort}`,
      '--window-size=400,800',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  let target = null
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(300)
    try {
      const list = await (await fetch(`http://localhost:${debugPort}/json/list`)).json()
      target = list.find((t) => t.type === 'page' && t.url === 'about:blank')
    } catch {}
  }
  if (!target) throw new Error(`chromium (${debugPort}) did not open its debug port`)
  const cdp = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    cdp.onopen = resolve
    cdp.onerror = reject
  })
  let id = 0
  const pending = new Map()
  cdp.onmessage = (e) => {
    const m = JSON.parse(String(e.data))
    if (m.id !== undefined && pending.has(m.id)) {
      pending.get(m.id)(m.result ?? m)
      pending.delete(m.id)
    }
  }
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const my = ++id
      pending.set(my, resolve)
      cdp.send(JSON.stringify({ id: my, method, params }))
    })
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    return r.result?.value
  }
  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.navigate', { url })
  for (let i = 0; i < 100; i++) {
    await sleep(200)
    if ((await evalJs('location.href')) === url) break
  }
  for (let i = 0; i < 100; i++) {
    if ((await evalJs('typeof window.__elato')) === 'object') break
    await sleep(200)
  }
  return { chrome, evalJs, send }
}

async function pollText(evalJs, sel, want, ms) {
  let v = ''
  for (let i = 0; i < ms / 300; i++) {
    v = await evalJs(`document.querySelector("${sel}").textContent`)
    if (want(v)) return v
    await sleep(300)
  }
  return v
}

try {
  // --- host tab (served from dist/ by the signaling server) ---
  const host = await openPage(`${BASE}/host`, CDP_BASE)
  const room = await host.evalJs('document.querySelector("#roomCode").textContent')
  check('host: room code shown (6 chars)', /^[A-Z0-9]{6}$/.test(String(room)), String(room))
  const joinUrl = await host.evalJs('document.querySelector("#joinUrl").textContent')
  check('host: join URL with #hash', String(joinUrl).endsWith(`#${room}`), String(joinUrl))
  const homeCta = await host.evalJs(`fetch('/').then((r) => r.text()).then((html) => {
    const a = new DOMParser().parseFromString(html, 'text/html').querySelector('#hostJam')
    return a ? a.textContent + ' -> ' + a.getAttribute('href') : 'missing'
  })`)
  check('home page: "Host A Jam" links to /host', homeCta === 'Host A Jam -> /host', String(homeCta))

  // --- two phones simultaneously: the multi-device field case ---
  const phone1 = await openPage(`${BASE}/play#${room}`, CDP_BASE + 1)
  const phone2 = await openPage(`${BASE}/play#${room}`, CDP_BASE + 2)
  for (const [p, label, name] of [
    [phone1, 'phone1', 'Bojan'],
    [phone2, 'phone2', 'Pera'],
  ]) {
    await p.evalJs(`(function () {
      const el = document.querySelector('#name')
      el.value = '${name}'
      el.dispatchEvent(new Event('change'))
    })()`)
    const status = await pollText(
      p.evalJs,
      '#status',
      (v) => v === 'connected',
      20000,
    )
    check(`${label}: connected (prod bundle, P2P channels up)`, status === 'connected', JSON.stringify(status))
  }

  // both phones on the host: two cards with instruments
  const players = await pollText(
    host.evalJs,
    '#players',
    (v) => /p1 — Bojan · XY pad/.test(v) && /p2 — Pera · XY pad/.test(v),
    20000,
    'cards',
  )
  check(
    'host: both phones on the dashboard with instruments (p1 Bojan, p2 Pera, XY pad)',
    /p1 — Bojan · XY pad/.test(players) && /p2 — Pera · XY pad/.test(players),
    JSON.stringify(players.slice(0, 120)),
  )
  const stillUp = await phone1.evalJs('document.querySelector("#status").textContent')
  check('phone1 still connected after phone2 joined', stillUp === 'connected', JSON.stringify(stillUp))

  // --- fragment-less URL: the status must name the problem, never "connected" ---
  const noHash = await openPage(`${BASE}/play`, CDP_BASE + 3)
  await sleep(2500) // the waitRoom poll re-renders the hint every 2 s
  const hint = await noHash.evalJs('document.querySelector("#status").textContent')
  check(
    'no-hash page: room-code hint in the status',
    /no room code/.test(String(hint)),
    JSON.stringify(hint),
  )
  check(
    'no-hash page: never reaches "connected"',
    String(hint) !== 'connected',
    JSON.stringify(hint),
  )
  noHash.chrome.kill('SIGKILL')

  phone1.chrome.kill('SIGKILL')
  phone2.chrome.kill('SIGKILL')
  host.chrome.kill('SIGKILL')
} finally {
  sig.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
