// E2E test of the shaker instrument: one headless Chromium as the host,
// one as the phone (?instrument=shaker). Checks the full path: hello with
// the instrument id → welcome echo → dashboard label, the shared tempo
// broadcast, the ANALOG live path (energy rides NoteMsg — a tap spike
// through the same envelope pipeline as devicemotion), and the looper —
// which runs ENTIRELY on the phone (same contract as the drums): REC at
// the next bar boundary, per-16th peak sampling, one shakeloop message
// with the finished envelope, host-side scheduling on the AudioContext
// clock. Headless chromium has no devicemotion, so the tap fallback IS
// the input under test — first-class by design.
//
// The host chromium runs with --autoplay-policy=no-user-gesture-required
// (the loop scheduler needs a live ctx clock). Assertions read the
// rendered DOM and the documented debug handles (window.__elato), not
// internals.
//
// Standalone: starts signaling + vite itself. Ports are configurable via
// env so parallel worktrees do not fight over the defaults: SIG_PORT
// (default 3001), HTTP_PORT (default 5173, vite), CDP_BASE (default
// 9222; one debug port per browser, +1 each). Ports must be free.
// Run: node test/e2e-shaker.mjs (CHROME=… for a different binary).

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
async function hostShaker(host, expr, timeoutMs) {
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
  check('host: room code shown (6 chars)', /^[A-Z0-9]{6}$/.test(String(room)), String(room))

  // --- phone with the shaker instrument preselected from the URL ---
  const phone = await openPage(`${BASE}/play?instrument=shaker#${room}`, CDP_BASE + 1, false)
  check('phone: ?instrument= preselects shaker', (await phone.evalJs('window.__elato.instrument')) === 'shaker')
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
  check('host: phone on the dashboard as Shaker', /p1 — Mika · Shaker/.test(hostDom), JSON.stringify(hostDom.slice(0, 80)))
  const statusShown = await phone.evalJs('document.querySelector("#status").textContent')
  check('phone: P2P connected (both data channels up)', statusShown === 'connected', JSON.stringify(String(statusShown)))

  // the shaker UI is mounted (trace canvas + looper controls)
  const uiOk = await phone.evalJs(`(() => {
    return document.querySelector('.shaker-trace') !== null
      && document.querySelector('.shaker-rec') !== null
      && document.querySelector('.shaker-loop') !== null
      && document.querySelector('.shaker-clear') !== null
      && document.querySelector('.shaker-bars') !== null
      && document.querySelector('.shaker-countdown') !== null
  })()`)
  check('phone: trace canvas + looper controls mounted', uiOk === true)

  // shared tempo: the phone learns the BPM from the hello reply
  await sleep(1000)
  const bpmShown = await phone.evalJs('document.querySelector("#bpm").textContent')
  check('phone ← transport on hello: default tempo shown', bpmShown === '100bpm', JSON.stringify(String(bpmShown)))

  // The Cristian offset feeds the phone's local grid — a skewed
  // ping/pong pair would shift the whole looper by ~150 ms
  let offset = null
  for (let i = 0; i < 30; i++) {
    if ((await phone.evalJs('window.__pongs ?? 0')) >= 5) {
      offset = await phone.evalJs('window.__elato.offsetMs')
      break
    }
    await sleep(300)
  }
  check(
    'Cristian offset is tight (grid sync: |offset| < 100 ms)',
    typeof offset === 'number' && Math.abs(offset) < 100,
    `${offset} ms`,
  )

  // --- the live path: a tap spike rides NoteMsg and opens the host voice ---
  await phone.evalJs('window.__elato.mounted.tap(Date.now())')
  const liveOn = await hostShaker(host, 'window.__elato.instruments.get("shaker").debugState("p1").live === true', 3000)
  check('tap → live note on the host (voice on)', liveOn === true)
  const heldShown = await pollJs(phone, 'window.__elato.mounted.activeIds().join(",") === "shake"', 1500)
  check('tap → held list sees the shake', heldShown === true, JSON.stringify(heldShown))
  // the spike decays on its own: one off, held back to zero, no stuck hiss
  await sleep(1000)
  const settled = await hostShaker(host, 'window.__elato.instruments.get("shaker").debugState("p1").live === false', 3000)
  check('tap spike decays → the voice releases (no stuck hiss)', settled === true)
  const heldAfter = await pollJs(phone, 'window.__elato.mounted.activeIds().length === 0', 1500)
  check('settled → held list empty', heldAfter === true, JSON.stringify(heldAfter))

  // --- keyboard (headless chromium reports no touch points): SPACE
  // drives the tap fallback — the same envelope pipeline as a touch ---
  const keyHint = await phone.evalJs('document.querySelector(".key-hint")?.textContent')
  check('keyboard: hint that keys play (touch-free machine)', typeof keyHint === 'string' && keyHint.length > 0, JSON.stringify(keyHint ?? null))
  await phone.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))`)
  const keyLive = await hostShaker(host, 'window.__elato.instruments.get("shaker").debugState("p1").live === true', 3000)
  check('keyboard: SPACE taps → the live voice opens on the host', keyLive === true)
  await sleep(1000)
  const keySettled = await hostShaker(host, 'window.__elato.instruments.get("shaker").debugState("p1").live === false', 3000)
  check('keyboard: the tapped spike decays like a touch (no stuck hiss)', keySettled === true)

  // --- looper: 1 bar via the UI select, REC via the real button ---
  await phone.evalJs(`(function () {
    const sel = document.querySelector('.shaker-bars')
    sel.value = '1'
    sel.dispatchEvent(new Event('change'))
  })()`)
  const recLabel0 = await phone.evalJs('document.querySelector(".shaker-rec").textContent')
  await phone.evalJs('document.querySelector(".shaker-rec").click()')
  // the whole recording UI is local: the label answers the press in the
  // same tick, no host round trip (wait is the bar-boundary lead-in)
  const instant = await phone.evalJs(`(() => ({
    label: document.querySelector('.shaker-rec').textContent,
    phase: document.querySelector('.shaker-phase').textContent,
  }))()`)
  check(
    'REC is instant and local (no host round trip)',
    recLabel0 === 'REC' &&
      instant.label === 'RECORDING…' &&
      /^(waiting for the bar…|RECORDING — play!)$/.test(instant.phase),
    JSON.stringify(instant),
  )

  // shake through the recording window by tapping (lead-in ≤ 1 bar at
  // 100 bpm + 1 bar recorded = ~4.8 s from the press): a tap every
  // ~280 ms injects a fresh spike into the same envelope pipeline
  const tapUntil = Date.now() + 9000
  let taps = 0
  while (Date.now() < tapUntil) {
    await phone.evalJs('window.__elato.mounted.tap(Date.now())')
    taps++
    const s = await host.evalJs('window.__elato.instruments.get("shaker").debugState("p1")')
    if (s && s.loopOn === true && s.peaks >= 2) break
    await sleep(280)
  }
  const recState = await host.evalJs('window.__elato.instruments.get("shaker").debugState("p1")')
  check(`host: shakeloop arrived with the envelope (taps: ${taps})`, recState.loopOn === true && recState.peaks >= 2, JSON.stringify(recState))
  const barsShown = await phone.evalJs('document.querySelectorAll(".shaker-envbar").length')
  check('phone: the envelope strip renders one bar per 16th step', barsShown === 16, `bars=${barsShown}`)

  const loopLabel = await pollJs(phone, 'document.querySelector(".shaker-phase").textContent === "LOOP"', 3000)
  check('phone: phase label shows LOOP (local clock)', loopLabel === true)
  const pos1 = await pollJs(phone, 'document.querySelector(".shaker-line").style.display === "block" ? document.querySelector(".shaker-line").style.left : null', 3000)
  await sleep(500)
  const pos2 = await phone.evalJs('document.querySelector(".shaker-line").style.left')
  const moved = typeof pos1 === 'string' && typeof pos2 === 'string'
    && Math.abs(parseFloat(pos2) - parseFloat(pos1)) > 1
  check('phone: playhead line moves through the loop (local)', moved === true, `${pos1} → ${pos2}`)

  // the loop actually replays: played grows by ≥ peaks within ~2 loops
  const playedBefore = recState.played
  const replayed = await hostShaker(host, `window.__elato.instruments.get("shaker").debugState("p1").played >= ${playedBefore + recState.peaks}`, 12000)
  check(`host: the loop replays the envelope (played ${playedBefore} → grows by ${recState.peaks})`, replayed === true)

  // --- REC over a playing loop stops it on the host ---
  await phone.evalJs('document.querySelector(".shaker-rec").click()')
  const recStopped = await hostShaker(host, 'window.__elato.instruments.get("shaker").debugState("p1").loopOn === false', 3000)
  check('REC again stops the host loop from this phone', recStopped === true)
  await phone.evalJs('document.querySelector(".shaker-rec").click()') // cancel
  const holdBack = await pollJs(phone, 'document.querySelector(".shaker-phase").textContent === "recorded — press LOOP"', 3000)
  check('cancel returns to hold with the old pattern', holdBack === true)
  await phone.evalJs('document.querySelector(".shaker-loop").click()') // LOOP back on
  const loopRestored = await hostShaker(host, 'window.__elato.instruments.get("shaker").debugState("p1").loopOn === true', 3000)
  check('LOOP brings the old pattern back', loopRestored === true)

  // --- LOOP off/on via the real button (absolute state over ctrl) ---
  await phone.evalJs('document.querySelector(".shaker-loop").click()')
  const loopOff = await hostShaker(host, 'window.__elato.instruments.get("shaker").debugState("p1").loopOn === false', 3000)
  check('LOOP button stops the loop on the host', loopOff === true)
  const holdLabel = await pollJs(phone, 'document.querySelector(".shaker-phase").textContent === "recorded — press LOOP"', 3000)
  check('phone: stopped loop shows hold (bars stay, no line)', holdLabel === true)
  const playedStop = await host.evalJs('window.__elato.instruments.get("shaker").debugState("p1").played')
  await sleep(1500)
  const playedStill = await host.evalJs('window.__elato.instruments.get("shaker").debugState("p1").played')
  check('loop stopped → the scheduler is silent', playedStill === playedStop, `${playedStop} → ${playedStill}`)
  await phone.evalJs('document.querySelector(".shaker-loop").click()')
  const loopBack = await hostShaker(host, 'window.__elato.instruments.get("shaker").debugState("p1").loopOn === true', 3000)
  check('LOOP button starts the loop again (next bar boundary)', loopBack === true)

  // --- mid-jam instrument switch: the loop KEEPS playing while the
  // player is on another instrument (the phone caches the envelope for
  // the way back) — the switch rides the same path as a first-visit pick.
  const switchTo = async (id) => {
    await phone.evalJs(`(function () {
      document.querySelector('#back').click()
      document.querySelector('.picker-card[data-instrument="${id}"]').click()
    })()`)
  }
  await switchTo('pad')
  const padLabel = await pollJs(host, 'document.querySelector("#players").textContent.includes("p1 — Mika · XY pad")', 5000)
  check('switch: hello re-routes the player (dashboard shows XY pad)', padLabel === true)
  const loopKept = await host.evalJs('window.__elato.instruments.get("shaker").debugState("p1").loopOn === true')
  check('switch: the shaker loop keeps playing on the host (by design)', loopKept === true)
  await switchTo('shaker')
  const backLoop = await pollJs(phone, 'window.__elato.instrument === "shaker" && document.querySelector(".shaker-phase").textContent === "LOOP"', 5000)
  check('switch back: the cached envelope re-mounts into LOOP', backLoop === true)

  // --- phone reload: the envelope cache + snapshot restore the loop ---
  // The reloaded phone is a NEW peer (fresh sid → p2); its shaker cache
  // survives in localStorage and the snapshot re-declares the loop on
  // link-up, so the host resumes the pattern on the new playerId.
  await phone.send('Page.reload')
  for (let i = 0; i < 100; i++) {
    await sleep(300)
    if ((await phone.evalJs('typeof window.__elato')) === 'object') break
  }
  const reloadedLoop = await hostShaker(host, '(() => { const s = window.__elato.instruments.get("shaker").debugState("p2"); return s.loopOn === true && s.peaks >= 2 })()', 10000)
  check('phone reload: snapshot restores the loop on the new peer (p2)', reloadedLoop === true)
  const uiKept = await pollJs(phone, 'document.querySelectorAll(".shaker-envbar").length === 16 && document.querySelector(".shaker-phase").textContent === "LOOP"', 5000)
  check('phone reload: the cached envelope redraws the phone strip', uiKept === true)

  // --- CLEAR: the loop is dropped ---
  await phone.evalJs('document.querySelector(".shaker-clear").click()')
  const cleared = await hostShaker(host, '(() => { const s = window.__elato.instruments.get("shaker").debugState("p2"); return s.loopOn === false && s.peaks === 0 })()', 3000)
  check('CLEAR clears the recorded loop on the host', cleared === true)
  const uiCleared = await pollJs(phone, 'document.querySelector(".shaker-phase").textContent === "nothing recorded"', 3000)
  check('CLEAR empties the phone looper too', uiCleared === true)

  // --- re-record: the drop test below needs a loop that is playing ---
  await phone.evalJs('document.querySelector(".shaker-rec").click()')
  {
    const until = Date.now() + 9000
    while (Date.now() < until) {
      await phone.evalJs('window.__elato.mounted.tap(Date.now())')
      const s = await host.evalJs('window.__elato.instruments.get("shaker").debugState("p2")')
      if (s && s.loopOn === true && s.peaks >= 2) break
      await sleep(280)
    }
    const s = await host.evalJs('window.__elato.instruments.get("shaker").debugState("p2")')
    check('re-record: the loop plays again on the host', s.loopOn === true && s.peaks >= 2, JSON.stringify(s))
  }

  // --- phone drop → bye → the player's loop state is released ---
  // The player is on ANOTHER instrument at the moment of the drop: the
  // bye handler must release on EVERY engine — releasing only the
  // current one used to leave loops playing forever.
  await switchTo('pad')
  const padLabel2 = await pollJs(host, 'document.querySelector("#players").textContent.includes("p2 — Mika · XY pad")', 5000)
  const loopStillOn = await host.evalJs('window.__elato.instruments.get("shaker").debugState("p2").loopOn === true')
  check('drop setup: the player is on the pad, the shaker loop still playing', padLabel2 === true && loopStillOn === true)
  phone.chrome.kill('SIGKILL')
  let gone = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    gone = await host.evalJs('document.querySelector("#players").textContent')
    if (gone.includes('(nobody yet)')) break
  }
  check('phone drop: bye → player removed from the dashboard', gone.includes('(nobody yet)'), JSON.stringify(gone.slice(0, 60)))
  const loopGone = await hostShaker(host, 'window.__elato.instruments.get("shaker").debugState("p2").loopOn === false', 5000)
  check('phone drop: the shaker loop stops (released on every engine, not just the current one)', loopGone === true)
  const liveGone = await host.evalJs('window.__elato.instruments.get("shaker").debugState("p2").live === false')
  check('phone drop: the live voice is released too', liveGone === true)

  host.chrome.kill('SIGKILL')
} finally {
  sig.kill('SIGKILL')
  vite.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
