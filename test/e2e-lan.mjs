// E2E test of the LAN tool: two headless Chromium instances drive /lan.html;
// the phone measures RTT and loss on both channels (events = unordered
// maxRetransmits:0, ctrl = ordered reliable) over ICE 'host' candidates
// WITHOUT STUN. Loopback numbers prove the machinery works; real LAN/mDNS
// numbers need two devices on the target WiFi network.
//
// Standalone: starts the signaling server (:3001) and vite (:5173). Ports
// must be free. Run: node test/e2e-lan.mjs

import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = 'http://localhost:5173'
const CHROME = process.env.CHROME ?? 'chromium'
const ROOM = 'LAN' + Math.floor(Math.random() * 90 + 10)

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
for (const port of [3001, 5173, 9222, 9223]) {
  if (!(await portFree(port))) {
    console.log(`FAIL  port ${port} is busy — kill leftover servers/chromium`)
    process.exit(1)
  }
}

const sig = spawn(process.execPath, ['--experimental-strip-types', 'src/server/signaling.ts'], {
  stdio: ['ignore', 'ignore', 'inherit'],
})
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', '5173', '--strictPort'], {
  stdio: ['ignore', 'ignore', 'inherit'],
})
for (let i = 0; i < 60; i++) {
  await sleep(300)
  try {
    if ((await fetch(`${BASE}/lan`)).ok) break
  } catch {}
}

async function openPage(url, debugPort) {
  const profile = mkdtempSync(join(tmpdir(), 'elato-lan-'))
  const chrome = spawn(
    CHROME,
    [
      '--headless=new', '--no-sandbox', '--disable-gpu',
      `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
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
    const r = await send('Runtime.evaluate', { expression, returnByValue: true })
    return r.result?.value
  }
  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.navigate', { url })
  for (let i = 0; i < 100; i++) {
    await sleep(200)
    if ((await evalJs('location.href')) === url) break
  }
  return { chrome, evalJs }
}

function med(v) {
  const s = [...v].sort((a, b) => a - b)
  return s.length % 2 === 1 ? s[s.length >> 1] : (s[s.length >> 1] - 1 + s[s.length >> 1]) / 2
}

try {
  const host = await openPage(`${BASE}/lan?role=host&room=${ROOM}&autostart=1`, 9222)

  // --- channel 1: events (unordered, maxRetransmits: 0) ---
  const phone1 = await openPage(
    `${BASE}/lan?role=phone&room=${ROOM}&channel=events&rate=50&duration=5&autostart=1`,
    9223,
  )
  let lan1 = null
  for (let i = 0; i < 60 && !lan1; i++) {
    await sleep(500)
    lan1 = await phone1.evalJs('window.__lan ?? null')
  }
  if (!lan1) {
    console.log('--- phone log (events) ---')
    console.log(await phone1.evalJs('document.querySelector("#out").textContent.slice(0, 600)'))
    console.log('--- host log (events) ---')
    console.log(await host.evalJs('document.querySelector("#out").textContent.slice(0, 600)'))
  }
  console.log(
    `numbers (events): sent ${lan1?.sent} · received ${lan1?.received} · lost ${lan1?.loss} · rtt median ${lan1 ? med(lan1.rtts).toFixed(2) : '—'} ms`,
  )
  check('events channel: ping flow ran (sent>100)', (lan1?.sent ?? 0) > 100, JSON.stringify(lan1?.sent))
  check(
    'events channel (maxRetransmits:0): loss < 5% on loopback',
    lan1 && lan1.received / Math.max(lan1.sent, 1) > 0.95,
    `received ${lan1?.received}/${lan1?.sent}`,
  )
  check('events channel: rtt median < 50 ms (loopback)', lan1 && med(lan1.rtts) < 50, lan1 ? med(lan1.rtts).toFixed(2) + ' ms' : '—')
  phone1.chrome.kill('SIGKILL')
  await sleep(1500)

  // --- channel 2: ctrl (ordered, reliable) ---
  const phone2 = await openPage(
    `${BASE}/lan?role=phone&room=${ROOM}&channel=ctrl&rate=50&duration=5&autostart=1`,
    9223,
  )
  let lan2 = null
  for (let i = 0; i < 60 && !lan2; i++) {
    await sleep(500)
    lan2 = await phone2.evalJs('window.__lan ?? null')
  }
  console.log(
    `numbers (ctrl):   sent ${lan2?.sent} · received ${lan2?.received} · lost ${lan2?.loss} · rtt median ${lan2 ? med(lan2.rtts).toFixed(2) : '—'} ms`,
  )
  check('ctrl channel: ping flow ran (sent>100)', (lan2?.sent ?? 0) > 100, JSON.stringify(lan2?.sent))
  check(
    'ctrl channel (reliable): zero loss on loopback',
    lan2 && lan2.received === lan2.sent && lan2.sent > 100,
    `received ${lan2?.received}/${lan2?.sent}`,
  )
  check('ctrl channel: rtt median < 50 ms (loopback)', lan2 && med(lan2.rtts) < 50, lan2 ? med(lan2.rtts).toFixed(2) + ' ms' : '—')

  // --- ICE candidates: without STUN only the host type (loopback interface) ---
  const cands = [...new Set([...(lan1?.candidates ?? []), ...(lan2?.candidates ?? [])])]
  console.log('ICE candidates (no STUN):', cands.join(' | ') || '(none)')
  check(
    'ICE without STUN: host candidates present, no srflx/relay',
    cands.some((c) => c.startsWith('ICE host')) && !cands.some((c) => /srflx|relay/.test(c)),
    cands.join(' | '),
  )

  phone2.chrome.kill('SIGKILL')
  host.chrome.kill('SIGKILL')
} finally {
  sig.kill('SIGKILL')
  vite.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
