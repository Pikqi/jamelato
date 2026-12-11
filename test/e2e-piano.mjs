// E2E test of the piano instrument: one headless Chromium as the host,
// one as the phone (?instrument=piano). Checks the full path: hello with
// the instrument id → welcome echo → dashboard label, polyphonic free play
// (two chord tiles held at once are two host voices), the CHORD/ARP row
// (a pick reaches the host as one arp param), the timeline looper (a tap
// sends the whole line in ONE chordloop message, ctrl; LOOP plays it back
// on the AudioContext clock, as an arpeggio in ARP mode), the phone
// reload (cache + snapshot restore loop AND arp settings) and the bye.
//
// The looper runs on the AudioContext clock, so the host chromium runs
// with --autoplay-policy=no-user-gesture-required (currentTime must
// advance without a user gesture). Assertions read the rendered DOM and
// the documented debug handles (window.__elato), not internals.
//
// Standalone: starts signaling + vite itself. Ports are configurable via
// env so parallel worktrees do not fight over the defaults: SIG_PORT
// (default 3001), HTTP_PORT (default 5173, vite), CDP_BASE (default
// 9222; one debug port per browser, +1 each). Ports must be free.
// Run: node test/e2e-piano.mjs  (CHROME=… for a different binary).

import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SIG_PORT = Number(process.env.SIG_PORT) || 3001
const HTTP_PORT = Number(process.env.HTTP_PORT) || 5173
const CDP_BASE = Number(process.env.CDP_BASE) || 9222
const BASE = `http://localhost:${HTTP_PORT}`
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
  [HTTP_PORT, 'vite'],
  [CDP_BASE, 'host CDP'],
  [CDP_BASE + 1, 'phone CDP'],
]) {
  if (!(await portFree(port))) {
    console.log(
      `FAIL  port ${port} (${name}) is busy — kill leftover servers/chromium before running (or set SIG_PORT/HTTP_PORT/CDP_BASE)`,
    )
    process.exit(1)
  }
}

// --- servers ---
const sig = spawn(process.execPath, ['--experimental-strip-types', 'src/server/signaling.ts'], {
  stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, SIG_PORT: String(SIG_PORT) },
})
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(HTTP_PORT), '--strictPort'], {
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
if (!(await waitHttp(`${BASE}/play`))) {
  console.log(`FAIL  vite did not come up on :${HTTP_PORT}`)
  sig.kill('SIGKILL')
  vite.kill('SIGKILL')
  process.exit(1)
}

// --- CDP helper (the mandatory pattern: about:blank → find THAT target →
// navigate → wait for window.__elato) ---
async function openPage(url, debugPort, autoplay) {
  const profile = mkdtempSync(join(tmpdir(), 'elato-'))
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--remote-debugging-port=${debugPort}`,
    '--window-size=400,800',
    `--user-data-dir=${profile}`,
  ]
  if (autoplay) args.push('--autoplay-policy=no-user-gesture-required')
  args.push('about:blank')
  const chrome = spawn(CHROME, args, { stdio: 'ignore' })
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
  for (let i = 0; i < 100; i++) {
    if ((await evalJs('typeof window.__elato')) === 'object') break
    await sleep(200)
  }
  return { chrome, evalJs, send }
}

/** Poll a host-side debug probe until it returns true (or fail). */
async function hostPiano(host, expr, timeoutMs) {
  const t0 = Date.now()
  let v = false
  while (Date.now() - t0 < timeoutMs) {
    v = (await host.evalJs(expr)) === true
    if (v) return true
    await sleep(200)
  }
  return v
}

/** Poll any page until the expression returns truthy (or give up). */
async function pollJs(page, expr, timeoutMs) {
  const t0 = Date.now()
  let v = null
  while (Date.now() - t0 < timeoutMs) {
    v = await page.evalJs(expr)
    if (v) return v
    await sleep(200)
  }
  return v
}

try {
  // --- host tab (autoplay policy: the looper needs a live ctx clock) ---
  const host = await openPage(`${BASE}/host`, CDP_BASE, true)
  const room = await host.evalJs('document.querySelector("#roomCode").textContent')
  check('host: room code shown', /^[A-Z0-9]{6}$/.test(String(room)), String(room))

  // --- phone with the piano preselected from the URL ---
  const phone = await openPage(`${BASE}/play?instrument=piano#${room}`, CDP_BASE + 1, false)
  check('phone: ?instrument= preselects piano', (await phone.evalJs('window.__elato.instrument')) === 'piano')

  // the default name is random — pin it; the suite asserts on it
  await phone.evalJs(`(function () {
    const el = document.querySelector('#name')
    el.value = 'Mika'
    el.dispatchEvent(new Event('change'))
  })()`)

  let hostDom = ''
  for (let i = 0; i < 60; i++) {
    await sleep(300)
    hostDom = await host.evalJs('document.querySelector("#players").textContent')
    if (hostDom.includes('Mika')) break
  }
  check('host: phone on the dashboard as Piano', /p1 — Mika · Piano/.test(hostDom), JSON.stringify(hostDom.slice(0, 80)))
  const statusShown = await phone.evalJs('document.querySelector("#status").textContent')
  check('phone: P2P connected (both data channels up)', statusShown === 'connected', JSON.stringify(String(statusShown)))

  // the piano UI: 8 chord tiles + timeline + looper controls + the ARP row
  const tiles = await phone.evalJs('[...document.querySelectorAll(".piano-key")].map((k) => k.textContent).join(",")')
  check('phone: 8 chord tiles in E minor', tiles === 'Em,G,Am,C,Bm,D,Em7,Cmaj7', JSON.stringify(tiles))
  const uiOk = await phone.evalJs(`(() =>
    document.querySelector('.piano-track') !== null
    && document.querySelector('.piano-rec') !== null
    && document.querySelector('.piano-loop') !== null
    && document.querySelector('.arp-mode').textContent === 'CHR'
    && document.querySelectorAll('.arp-pattern').length === 4
    && [...document.querySelectorAll('.arp-pattern')].every((b) => b.disabled)
  )()`)
  check('phone: timeline, looper and the ARP row (patterns dimmed in CHORD mode)', uiOk === true)

  // --- free play: polyphonic chords ---
  await phone.evalJs('window.__elato.mounted.hit(101, 0)')
  const voiceOn = await hostPiano(host, 'window.__elato.instruments.get("piano").hasVoice("p1", "101")', 3000)
  check('free play: a tile plays on the host (voice on)', voiceOn === true)
  await phone.evalJs('window.__elato.mounted.hit(102, 3)')
  const poly = await hostPiano(host, `(() => {
    const eng = window.__elato.instruments.get("piano")
    return eng.activeVoiceCount() === 2 && eng.activeIds("p1").join(",") === "101,102"
  })()`, 3000)
  check('free play: two tiles held are two voices (polyphonic)', poly === true)
  await phone.evalJs('window.__elato.mounted.lift(101)')
  await phone.evalJs('window.__elato.mounted.lift(102)')
  const voiceOff = await hostPiano(host, 'window.__elato.instruments.get("piano").activeVoiceCount() === 0', 3000)
  check('free play: the lifts release both voices', voiceOff === true)

  // --- the ARP row: a pick reaches the host as the player's arp param ---
  await phone.evalJs('document.querySelector(".arp-mode").click()')
  await phone.evalJs('document.querySelector(".arp-pattern[data-pattern=updown]").click()')
  const arpHost = await hostPiano(host, `(() => {
    const a = window.__elato.instruments.get("piano").debugState("p1").arp
    return a.on === true && a.pattern === "updown" && a.rate === 1
  })()`, 3000)
  check('ARP row: mode + pattern reach the host', arpHost === true)
  const arpUi = await phone.evalJs(`document.querySelector('.arp-mode').textContent === 'ARP'
    && document.querySelector('.arp-pattern[data-pattern=updown]').classList.contains('on')`)
  check('ARP row: the phone shows ARP and the picked pattern', arpUi === true)

  // --- TONE: the panel swaps the timeline; a preset reaches the host ---
  await phone.evalJs('document.querySelector(".piano-tone").click()')
  const toneUi = await phone.evalJs(`(() => ({
    open: document.querySelector('.tone-panel.open') !== null,
    timelineHidden: document.querySelector('.piano-track').offsetParent === null,
    arpShown: document.querySelector('.arp-controls').offsetParent !== null,
    tabs: [...document.querySelectorAll('.tone-tab')].map((b) => b.textContent).join(','),
    presets: [...document.querySelectorAll('.tone-preset')].map((b) => b.textContent).join(','),
  }))()`)
  check(
    'TONE: the panel replaces the timeline, the ARP row stays (4 pages, 5 presets)',
    toneUi.open === true && toneUi.timelineHidden === true && toneUi.arpShown === true
      && toneUi.tabs === 'FM,TINE,ENV,VOICE' && toneUi.presets === 'EP,BELL,ORGAN,PLUCK,SYNTH',
    JSON.stringify(toneUi),
  )
  await phone.evalJs('document.querySelector(".tone-preset[data-preset=bell]").click()')
  const bellHost = await hostPiano(host, 'window.__elato.instruments.get("piano").debugState("p1").tone.ratio === 3.5', 3000)
  check('TONE: a preset reaches the host as the player\'s piano tone', bellHost === true)
  await phone.evalJs('document.querySelector(".piano-tone").click()')
  const toneClosed = await phone.evalJs(`document.querySelector('.tone-panel.open') === null
    && document.querySelector('.piano-track').offsetParent !== null`)
  check('TONE: a second press brings the timeline back', toneClosed === true)

  // --- timeline: a tap sends the whole line; LOOP plays it as an arp ---
  await phone.evalJs('window.__elato.mounted.editDown(0, 2)')
  await phone.evalJs('window.__elato.mounted.editDrag(7)')
  await phone.evalJs('window.__elato.mounted.editUp()')
  const lineHost = await hostPiano(host, `(() => { const s = window.__elato.instruments.get("piano").debugState("p1"); return s.recorded === 1 && JSON.stringify(s.notes) === "[[0,2,8]]" })()`, 3000)
  check('timeline: press + drag sends the chord with its length', lineHost === true)
  const block = await pollJs(phone, 'document.querySelector(".piano-note")?.textContent === "Am"', 3000)
  check('timeline: the block shows the chord name', block === true)
  await phone.evalJs('document.querySelector(".piano-loop").click()')
  const replayed = await hostPiano(host, 'window.__elato.instruments.get("piano").debugState("p1").played >= 4', 10000)
  check('LOOP: the host plays the line as an arpeggio (played grows per arp note)', replayed === true)

  // --- phone reload: cache + snapshot restore the loop AND the arp ---
  await phone.send('Page.reload')
  for (let i = 0; i < 100; i++) {
    await sleep(300)
    if ((await phone.evalJs('typeof window.__elato')) === 'object') break
  }
  const restored = await hostPiano(host, `(() => {
    const s = window.__elato.instruments.get("piano").debugState("p2")
    return s.loopOn === true && JSON.stringify(s.notes) === "[[0,2,8]]" && s.arp.on === true && s.arp.pattern === "updown"
      && s.tone.ratio === 3.5
  })()`, 10000)
  check('phone reload: snapshot restores loop, arp and tone on the new peer (p2)', restored === true)
  const uiKept = await pollJs(phone, `document.querySelectorAll('.piano-note').length === 1 && document.querySelector('.arp-mode').textContent === 'ARP'`, 5000)
  check('phone reload: the cached line and ARP mode redraw on the phone', uiKept === true)

  // --- phone drop → bye → the player's loop and arp are released ---
  phone.chrome.kill('SIGKILL')
  let gone = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    gone = await host.evalJs('document.querySelector("#players").textContent')
    if (gone.includes('(nobody yet)')) break
  }
  check('phone drop: bye → player removed from the dashboard', gone.includes('(nobody yet)'), JSON.stringify(gone.slice(0, 60)))
  const dropped = await hostPiano(host, `(() => { const s = window.__elato.instruments.get("piano").debugState("p2"); return s.recorded === 0 && s.arp.on === false })()`, 5000)
  check('phone drop: loop and arp settings dropped on the host', dropped === true)

  host.chrome.kill('SIGKILL')
} finally {
  sig.kill('SIGKILL')
  vite.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
