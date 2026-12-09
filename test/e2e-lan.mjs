// E2E test LAN alata (faza 0): dva headless Chromium-a kroz /lan.html
// telefonom mere RTT i gubitak na oba kanala (events = unordered
// maxRetransmits:0, ctrl = ordered reliable) na ICE 'host' kandidatima
// BEZ STUN-a. Loopback brojke su dokaz da mašinerija radi; prave LAN/mDNS
// brojke traže dva uređaja na ciljnoj WiFi mreži (plan: faza 0 go/no-go).
//
// Samostalan: diže signaling.ts (:3001) i vite (:5173). Portovi moraju
// biti slobodni. Pokretanje: node test/e2e-lan.mjs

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
    console.log(`FAIL  port ${port} je zauzet — ubij prethodne servere/chromium`)
    process.exit(1)
  }
}

const sig = spawn(process.execPath, ['--experimental-strip-types', 'signaling.ts'], {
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
  if (!target) throw new Error(`chromium (${debugPort}) nije otvorio debug port`)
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

  // --- kanal 1: events (unordered, maxRetransmits: 0) ---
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
    console.log('--- telefon log (events) ---')
    console.log(await phone1.evalJs('document.querySelector("#out").textContent.slice(0, 600)'))
    console.log('--- host log (events) ---')
    console.log(await host.evalJs('document.querySelector("#out").textContent.slice(0, 600)'))
  }
  console.log(
    `brojke (events): poslato ${lan1?.sent} · primljeno ${lan1?.received} · izgubljeno ${lan1?.loss} · mediana rtt ${lan1 ? med(lan1.rtts).toFixed(2) : '—'} ms`,
  )
  check('events kanal: ping protok radio (sent>100)', (lan1?.sent ?? 0) > 100, JSON.stringify(lan1?.sent))
  check(
    'events kanal (maxRetransmits:0): gubitak < 5% na loopback-u',
    lan1 && lan1.received / Math.max(lan1.sent, 1) > 0.95,
    `primljeno ${lan1?.received}/${lan1?.sent}`,
  )
  check('events kanal: rtt mediana < 50 ms (loopback)', lan1 && med(lan1.rtts) < 50, lan1 ? med(lan1.rtts).toFixed(2) + ' ms' : '—')
  phone1.chrome.kill('SIGKILL')
  await sleep(1500)

  // --- kanal 2: ctrl (ordered, reliable) ---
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
    `brojke (ctrl):   poslato ${lan2?.sent} · primljeno ${lan2?.received} · izgubljeno ${lan2?.loss} · mediana rtt ${lan2 ? med(lan2.rtts).toFixed(2) : '—'} ms`,
  )
  check('ctrl kanal: ping protok radio (sent>100)', (lan2?.sent ?? 0) > 100, JSON.stringify(lan2?.sent))
  check(
    'ctrl kanal (reliable): gubitak 0 na loopback-u',
    lan2 && lan2.received === lan2.sent && lan2.sent > 100,
    `primljeno ${lan2?.received}/${lan2?.sent}`,
  )
  check('ctrl kanal: rtt mediana < 50 ms (loopback)', lan2 && med(lan2.rtts) < 50, lan2 ? med(lan2.rtts).toFixed(2) + ' ms' : '—')

  // --- ICE kandidati: bez STUN-a samo host tip (loopback interfejs) ---
  const cands = [...new Set([...(lan1?.candidates ?? []), ...(lan2?.candidates ?? [])])]
  console.log('ICE kandidati (bez STUN):', cands.join(' | ') || '(nema)')
  check(
    'ICE bez STUN: ima host kandidata, nema srflx/relay',
    cands.some((c) => c.startsWith('ICE host')) && !cands.some((c) => /srflx|relay/.test(c)),
    cands.join(' | '),
  )

  phone2.chrome.kill('SIGKILL')
  host.chrome.kill('SIGKILL')
} finally {
  sig.kill('SIGKILL')
  vite.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (prošlo ${pass})`)
process.exit(fail.length === 0 ? 0 : 1)
