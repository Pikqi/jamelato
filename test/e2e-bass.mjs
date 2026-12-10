// E2E test of the bass instrument: one headless Chromium as the host,
// one as the phone (?instrument=bass). Checks the full path: hello with
// the instrument id → welcome echo → dashboard label, free play over
// the events channel (mono — a new key CUTS the previous voice, the
// superseded note's off releases nothing), and the timeline looper,
// which is the bass's own editor: a tap toggles a note on the 16th
// grid, a press + drag right sets the gate length and the whole edited
// line goes to the host in ONE bassloop message (ctrl) when the pointer
// is released. The host stores the [step, pitch, len] triples and
// schedules playback on the AudioContext clock, the note end included.
// The pattern survives a phone reload (localStorage cache + the
// link-up snapshot) and a bye drops the player's loop.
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
// Run: node test/e2e-bass.mjs  (CHROME=… for a different binary).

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
async function hostBass(host, expr, timeoutMs) {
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
  // autoplay policy off — the context runs from load, so the
  // click-to-start overlay must lift itself without any interaction
  let overlayGone = false
  for (let i = 0; i < 20 && !overlayGone; i++) {
    await sleep(100)
    overlayGone = (await host.evalJs('document.querySelector("#startOverlay") === null')) === true
  }
  check('host: no start overlay when audio is not blocked', overlayGone)

  // --- phone with the bass instrument preselected from the URL ---
  const phone = await openPage(`${BASE}/play?instrument=bass#${room}`, CDP_BASE + 1, false)
  check('phone: ?instrument= preselects bass', (await phone.evalJs('window.__elato.instrument')) === 'bass')
  check('phone: an explicit ?instrument= skips the first-visit picker', (await phone.evalJs('document.querySelector(".picker") === null')) === true)

  // the default name is random now — pin it to Mika; the suite asserts on it
  await phone.evalJs(`(function () {
    const el = document.querySelector('#name')
    el.value = 'Mika'
    el.dispatchEvent(new Event('change'))
  })()`)

  // hello → dashboard row with the label; phone-side link state
  let hostDom = ''
  for (let i = 0; i < 60; i++) {
    await sleep(300)
    hostDom = await host.evalJs('document.querySelector("#players").textContent')
    if (hostDom.includes('Mika')) break
  }
  check('host: phone on the dashboard as Bass', /p1 — Mika · Bass/.test(hostDom), JSON.stringify(hostDom.slice(0, 80)))
  const statusShown = await phone.evalJs('document.querySelector("#status").textContent')
  check('phone: P2P connected (both data channels up)', statusShown === 'connected', JSON.stringify(String(statusShown)))

  // the bass UI is mounted (pitch keys + timeline + looper controls)
  const uiOk = await phone.evalJs(`(() => {
    const keys = document.querySelectorAll('.bass-key')
    return keys.length === 10
      && document.querySelector('.bass-track') !== null
      && document.querySelector('.bass-rec') !== null
      && document.querySelector('.bass-loop') !== null
      && document.querySelector('.bass-clear') !== null
      && document.querySelector('.bass-bars') !== null
  })()`)
  check('phone: 10 pitch keys + timeline + looper controls mounted', uiOk === true)

  // shared tempo: the phone learns the BPM from the hello reply
  await sleep(1000)
  const bpmShown = await phone.evalJs('document.querySelector("#bpm").textContent')
  check('phone ← transport on hello: default tempo shown', bpmShown === '100bpm', JSON.stringify(String(bpmShown)))

  // --- free play: a pressed key rides the events channel; the engine is
  // mono, a new key CUTS the previous voice and the superseded note's off
  // is a no-op (the cut voice's id no longer matches) ---
  await phone.evalJs('window.__elato.mounted.hit(101, 3)')
  const voiceOn = await hostBass(host, 'window.__elato.instruments.get("bass").hasVoice("p1", "101")', 3000)
  check('free play: a pressed key plays on the host (voice on)', voiceOn === true)
  const heldShown = await phone.evalJs('window.__elato.mounted.activeIds().join(",")')
  check('free play: held list sees the finger down', heldShown === '101', JSON.stringify(heldShown))
  await phone.evalJs('window.__elato.mounted.hit(102, 7)')
  await sleep(400)
  const cutOk = await host.evalJs(`(() => {
    const eng = window.__elato.instruments.get("bass")
    return eng.activeVoiceCount() === 1 && eng.activeIds("p1").join(",") === "101,102"
  })()`)
  check('free play: a second key cuts the first (one live voice, both held)', cutOk === true, JSON.stringify(cutOk))
  await phone.evalJs('window.__elato.mounted.lift(101)')
  await sleep(400)
  const staleOff = await host.evalJs(`(() => {
    const eng = window.__elato.instruments.get("bass")
    return eng.activeIds("p1").join(",") === "102" && eng.hasVoice("p1", "102")
  })()`)
  check('free play: the superseded key lifts to a no-op (the newer voice holds)', staleOff === true, JSON.stringify(staleOff))
  await phone.evalJs('window.__elato.mounted.lift(102)')
  const heldAfter = await pollJs(phone, 'window.__elato.mounted.activeIds().length === 0', 1500)
  check('free play: lift → held list empty', heldAfter === true)
  const voiceOff = await hostBass(host, 'window.__elato.instruments.get("bass").activeVoiceCount() === 0', 3000)
  check('free play: the last lift releases the voice', voiceOff === true)

  // --- timeline tap: toggleStep sends the whole line in one bassloop
  // (ctrl); the host validates and stores the [step, pitch, len] triple
  await phone.evalJs('window.__elato.mounted.toggleStep(0, 3)')
  const tapUi = await pollJs(phone, `(() => {
    const blocks = document.querySelectorAll('.bass-note')
    return blocks.length === 1 && document.querySelector('.bass-phase').textContent === 'recorded — press LOOP'
  })()`, 3000)
  check('timeline tap: the note block appears on the phone (hold phase)', tapUi === true)
  const tapHost = await hostBass(host, `(() => { const s = window.__elato.instruments.get("bass").debugState("p1"); return s.recorded === 1 && s.loopOn === false && JSON.stringify(s.notes) === "[[0,3,1]]" })()`, 3000)
  check('timeline tap: the whole bassloop reaches the host (note stored)', tapHost === true)
  await phone.evalJs('window.__elato.mounted.toggleStep(0, 3)')
  const tapOff = await hostBass(host, 'window.__elato.instruments.get("bass").debugState("p1").recorded === 0', 3000)
  const tapOffUi = await pollJs(phone, `document.querySelectorAll('.bass-note').length === 0 && document.querySelector('.bass-phase').textContent === 'nothing recorded'`, 3000)
  check('timeline tap again: the note toggles off on both ends', tapOff === true && tapOffUi === true)

  // --- press + drag right: the length is set while the gesture runs and
  // the edited line is sent only on release (the host stays untouched
  // mid-gesture) ---
  await phone.evalJs('window.__elato.mounted.editDown(2, 3)')
  const noteW = 'Math.round(document.querySelector(".bass-note").getBoundingClientRect().width)'
  const w1 = await pollJs(phone, `document.querySelectorAll(".bass-note").length === 1 ? ${noteW} : null`, 3000)
  const midHost = await host.evalJs('window.__elato.instruments.get("bass").debugState("p1").recorded')
  check('drag: the press lights the cell locally (host untouched mid-gesture)', w1 !== null && midHost === 0, `w=${w1} recorded=${midHost}`)
  await phone.evalJs('window.__elato.mounted.editDrag(6)')
  const w2 = await pollJs(phone, `(${noteW}) > ${w1}`, 3000)
  check('drag: the block widens live on the phone', w2 === true, `${w1} → not wider`)
  const midHost2 = await host.evalJs('window.__elato.instruments.get("bass").debugState("p1").recorded')
  check('drag: still nothing sent before the release', midHost2 === 0, `recorded=${midHost2}`)
  await phone.evalJs('window.__elato.mounted.editUp()')
  const dragHost = await hostBass(host, `(() => { const s = window.__elato.instruments.get("bass").debugState("p1"); return s.recorded === 1 && JSON.stringify(s.notes) === "[[2,3,5]]" })()`, 3000)
  check('drag release: the line arrives with the gate length (dur)', dragHost === true)

  // --- mono rows: notes never overlap — a tap INSIDE a covering note cuts
  // it short, a tap ON its start step replaces it ---
  await phone.evalJs('window.__elato.mounted.toggleStep(4, 7)')
  const cutShort = await hostBass(host, `(() => { const s = window.__elato.instruments.get("bass").debugState("p1"); return s.recorded === 2 && JSON.stringify(s.notes) === "[[2,3,2],[4,7,1]]" })()`, 3000)
  check('mono: a tap inside a sounding note cuts it short (no overlap)', cutShort === true)
  await phone.evalJs('window.__elato.mounted.toggleStep(2, 9)')
  const replaced = await hostBass(host, `(() => { const s = window.__elato.instruments.get("bass").debugState("p1"); return s.recorded === 2 && JSON.stringify(s.notes) === "[[2,9,1],[4,7,1]]" })()`, 3000)
  check('mono: a second tap on the same step replaces the note', replaced === true)
  const blocks = await pollJs(phone, 'document.querySelectorAll(".bass-note").length === 2', 3000)
  check('mono: the phone timeline shows the two-block line', blocks === true)

  // --- LOOP: the host plays the line back on the AudioContext clock ---
  await phone.evalJs('document.querySelector(".bass-loop").click()')
  const loopOn = await hostBass(host, 'window.__elato.instruments.get("bass").debugState("p1").loopOn === true', 3000)
  check('LOOP button starts the loop on the host', loopOn === true)
  const replayed = await hostBass(host, 'window.__elato.instruments.get("bass").debugState("p1").played >= 2', 10000)
  check('host: the scheduler replays the line (played grows)', replayed === true)
  const loopUi = await pollJs(phone, 'document.querySelector(".bass-phase").textContent === "LOOP"', 3000)
  const pos1 = await pollJs(phone, 'document.querySelector(".bass-line").style.display === "block" ? document.querySelector(".bass-line").style.left : null', 3000)
  await sleep(500)
  const pos2 = await phone.evalJs('document.querySelector(".bass-line").style.left')
  const moved = typeof pos1 === 'string' && typeof pos2 === 'string'
    && Math.abs(parseFloat(pos2) - parseFloat(pos1)) > 1
  check('phone: phase LOOP and the playhead moves through the line', loopUi === true && moved === true, `${pos1} → ${pos2}`)

  // --- phone reload: the pattern cache + snapshot restore the loop ---
  // The reloaded phone is a NEW peer (fresh sid → p2); its bass cache
  // survives in localStorage and the snapshot re-declares pattern +
  // phase on link-up, so the host resumes the line on the new playerId.
  await phone.send('Page.reload')
  for (let i = 0; i < 100; i++) {
    await sleep(300)
    if ((await phone.evalJs('typeof window.__elato')) === 'object') break
  }
  const reloadedLoop = await hostBass(host, `(() => { const s = window.__elato.instruments.get("bass").debugState("p2"); return s.loopOn === true && s.recorded === 2 && JSON.stringify(s.notes) === "[[2,9,1],[4,7,1]]" })()`, 10000)
  check('phone reload: snapshot restores the loop on the new peer (p2)', reloadedLoop === true)
  const uiKept = await pollJs(phone, 'document.querySelectorAll(".bass-note").length === 2 && document.querySelector(".bass-phase").textContent === "LOOP"', 5000)
  check('phone reload: the cached line redraws the phone timeline', uiKept === true)

  // --- phone drop → bye → the player's loop state is released ---
  phone.chrome.kill('SIGKILL')
  let gone = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    gone = await host.evalJs('document.querySelector("#players").textContent')
    if (gone.includes('(nobody yet)')) break
  }
  check('phone drop: bye → player removed from the dashboard', gone.includes('(nobody yet)'), JSON.stringify(gone.slice(0, 60)))
  const loopGone = await hostBass(host, `(() => { const s = window.__elato.instruments.get("bass").debugState("p2"); return s.loopOn === false && s.recorded === 0 })()`, 5000)
  check('phone drop: the bass loop is dropped on the host', loopGone === true)

  host.chrome.kill('SIGKILL')
} finally {
  sig.kill('SIGKILL')
  vite.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
