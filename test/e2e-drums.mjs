// E2E test of the drums instrument: one headless Chromium as the host,
// one as the phone (?instrument=drums). Checks the full path: hello with
// the instrument id → welcome echo → dashboard label, the shared tempo
// broadcast (host BPM input → phone header), free play over the events
// channel, and the looper — which runs ENTIRELY on the phone: it
// reconstructs the grid from the transport broadcast + its Cristian
// offset, answers REC instantly, quantizes hits locally and shows the
// live preview and the playhead without a single host round trip. The
// host learns only the finished pattern (drumloop, ctrl) and plays it
// back on the AudioContext clock — the host-side checks below prove the
// pattern arrived and the scheduler replays it.
//
// The looper runs on the AudioContext clock, so the host chromium runs
// with --autoplay-policy=no-user-gesture-required (currentTime must
// advance without a user gesture). Assertions read the rendered DOM and
// the documented debug handles (window.__elato), not internals.
//
// Standalone: starts vite itself (signaling rides its server on /sig).
// Ports are configurable via env so parallel worktrees do not fight over
// the defaults: HTTP_PORT (default 5173, vite), CDP_BASE (default
// 9222; one debug port per browser, +1 each). Ports must be free.
// Run: node test/e2e-drums.mjs  (CHROME=… for a different binary).

import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  [HTTP_PORT, 'vite'],
  [CDP_BASE, 'host CDP'],
  [CDP_BASE + 1, 'phone CDP'],
]) {
  if (!(await portFree(port))) {
    console.log(
      `FAIL  port ${port} (${name}) is busy — kill leftover servers/chromium before running (or set HTTP_PORT/CDP_BASE)`,
    )
    process.exit(1)
  }
}

// --- servers ---
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(HTTP_PORT), '--strictPort'], {
  stdio: ['ignore', 'ignore', 'inherit'],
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
async function hostDrums(host, expr, timeoutMs) {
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

  // --- phone with the drums instrument preselected from the URL ---
  const phone = await openPage(`${BASE}/play?instrument=drums#${room}`, CDP_BASE + 1, false)
  check('phone: ?instrument= preselects drums', (await phone.evalJs('window.__elato.instrument')) === 'drums')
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
  check('host: phone on the dashboard as Drums', /p1 — Mika · Drums/.test(hostDom), JSON.stringify(hostDom.slice(0, 80)))
  const statusShown = await phone.evalJs('document.querySelector("#status").textContent')
  check('phone: P2P connected (both data channels up)', statusShown === 'connected', JSON.stringify(String(statusShown)))

  // the drum UI is mounted (pads + looper controls)
  const uiOk = await phone.evalJs(`(() => {
    const pads = document.querySelectorAll('.drum-pad')
    return pads.length === 8
      && document.querySelector('.drum-rec') !== null
      && document.querySelector('.drum-loop') !== null
      && document.querySelector('.drum-clear') !== null
      && document.querySelector('.drum-bars') !== null
      && document.querySelector('.drum-countdown') !== null
  })()`)
  check('phone: 8 drum pads + looper controls mounted', uiOk === true)

  // shared tempo: the phone learns the BPM from the hello reply
  await sleep(1000)
  const bpmShown = await phone.evalJs('document.querySelector("#bpm").textContent')
  check('phone ← transport on hello: default tempo shown', bpmShown === '100bpm', JSON.stringify(String(bpmShown)))

  // The Cristian offset feeds the phone's local grid — a skewed
  // ping/pong pair would shift the whole looper by ~150 ms (a full ping
  // interval), visibly out of sync with the host playback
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

  // host BPM buttons → broadcast → the phone header follows (100 + 4×5)
  await host.evalJs(`(function () {
    for (let i = 0; i < 4; i++) document.querySelector('#bpmUp').click()
  })()`)
  let bpmAfter = ''
  for (let i = 0; i < 20; i++) {
    await sleep(300)
    bpmAfter = await phone.evalJs('document.querySelector("#bpm").textContent')
    if (bpmAfter === '120bpm') break
  }
  check('host BPM buttons → transport broadcast → phone header', bpmAfter === '120bpm', JSON.stringify(String(bpmAfter)))

  // --- free play: a hit rides the events channel and plays host-side ---
  await phone.evalJs('window.__elato.mounted.hit(101, 0)')
  await sleep(400)
  const played1 = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1").played')
  check('free play: a hit plays on the host (one-shot fired)', played1 >= 1, `played=${played1}`)
  const heldShown = await phone.evalJs('window.__elato.mounted.activeIds().length')
  check('free play: held list sees the finger down', heldShown === 1, JSON.stringify(heldShown))
  await phone.evalJs('window.__elato.mounted.lift(101)')
  await sleep(400)
  const heldAfter = await phone.evalJs('window.__elato.mounted.activeIds().length')
  check('free play: lift → held list empty', heldAfter === 0, JSON.stringify(heldAfter))

  // --- keyboard (headless chromium reports no touch points): keys ride
  // the same hit/lift flow as a touch — the host cannot tell them apart
  const keyHint = await phone.evalJs('document.querySelector(".key-hint")?.textContent')
  check('keyboard: hint that keys play (touch-free machine)', typeof keyHint === 'string' && keyHint.length > 0, JSON.stringify(keyHint ?? null))
  await phone.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q' }))`)
  await sleep(400)
  const keyPlayed = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1").played')
  check('keyboard: a key press plays on the host like a touch', keyPlayed > played1, `played ${played1} → ${keyPlayed}`)
  const keyHeld = await phone.evalJs(`(() => ({
    held: window.__elato.mounted.activeIds().length,
    flash: document.querySelector('.drum-pad[data-drum="0"]').classList.contains('hit'),
  }))()`)
  check('keyboard: a held key joins the held list and flashes the pad', keyHeld.held === 1 && keyHeld.flash === true, JSON.stringify(keyHeld))
  await phone.evalJs(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'q' }))`)
  await sleep(400)
  const keyUp = await phone.evalJs(`(() => ({
    held: window.__elato.mounted.activeIds().length,
    flash: document.querySelector('.drum-pad[data-drum="0"]').classList.contains('hit'),
  }))()`)
  check('keyboard: key release lifts the note', keyUp.held === 0 && keyUp.flash === false, JSON.stringify(keyUp))

  // --- looper: 1 bar via the UI select, REC via the real button ---
  await phone.evalJs(`(function () {
    const sel = document.querySelector('.drum-bars')
    sel.value = '1'
    sel.dispatchEvent(new Event('change'))
  })()`)
  const recLabel0 = await phone.evalJs('document.querySelector(".drum-rec").textContent')
  await phone.evalJs('document.querySelector(".drum-rec").click()')
  // the whole recording UI is local: the label answers the press in the
  // same tick, no host round trip (wait is the bar-boundary lead-in)
  const instant = await phone.evalJs(`(() => ({
    label: document.querySelector('.drum-rec').textContent,
    phase: document.querySelector('.drum-phase').textContent,
  }))()`)
  check(
    'REC is instant and local (no host round trip)',
    recLabel0 === 'REC' &&
      instant.label === 'RECORDING…' &&
      /^(waiting for the bar…|RECORDING — play!)$/.test(instant.phase),
    JSON.stringify(instant),
  )

  // play over the recording window (lead-in ≤ 1 bar at 120 bpm + 1 bar
  // recorded = ~4 s from the press): a hit every ~300 ms, distinct
  // pointers; the loop breaks when the HOST sees the drumloop message
  const hitUntil = Date.now() + 6000
  let pid = 200
  let liveHits = 0
  let sawLiveBlock = false
  while (Date.now() < hitUntil) {
    await phone.evalJs(`window.__elato.mounted.hit(${pid}, ${pid % 8})`)
    await phone.evalJs(`window.__elato.mounted.lift(${pid})`)
    liveHits++
    pid++
    if (!sawLiveBlock) {
      sawLiveBlock = (await phone.evalJs('document.querySelectorAll(".drum-hit").length')) > 0
    }
    const s = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1")')
    if (s && s.loopOn === true && s.recorded >= 3) break
    await sleep(280)
  }
  check(`host: drumloop arrived with the pattern (hits sent: ${liveHits})`, liveHits >= 3, `liveHits=${liveHits}`)
  check('phone: preview blocks appear live while recording (local)', sawLiveBlock === true)

  // the take keeps cycling after the wrap — only REC again stops it
  const stillRec = await phone.evalJs('document.querySelector(".drum-phase").textContent')
  check('the recording keeps going after the loop wraps', stillRec === 'RECORDING — play!', stillRec)
  await phone.evalJs('document.querySelector(".drum-rec").click()') // stop
  await pollJs(phone, 'document.querySelector(".drum-phase").textContent === "LOOP"', 3000)
  await sleep(400) // the stop's drumloop lands on the host

  // the host now has the loop and plays it back
  const recState = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1")')
  check('host: pattern stored, loop on', recState.loopOn === true && recState.recorded >= 3, JSON.stringify(recState))

  // --- the host card shows the sequence live: a 16-step × 8-lane grid
  // (1 bar) with one marked cell per recorded hit and a playhead ---
  const card = await pollJs(host, `(() => {
    const grid = document.querySelector('#players .loopgrid')
    if (!grid) return null
    return {
      cells: grid.children.length,
      hits: document.querySelectorAll('#players .loopcell.hit').length,
      play: document.querySelector('#players .loopplay') !== null,
      left: document.querySelector('#players .loopplay')?.style.left ?? null,
    }
  })()`, 3000)
  const distinctCells = await host.evalJs(`(() => {
    const s = new Set()
    for (const [step, lanes] of window.__elato.instruments.get("drums").loopView("p1").hits)
      for (const lane of lanes) s.add(step + ":" + lane)
    return s.size
  })()`)
  check(
    'host card: the recorded pattern renders as a live grid with hit cells',
    card && card.cells === 16 * 8 && card.hits === distinctCells && card.play === true,
    `cells=${card?.cells} hits=${card?.hits} distinct=${distinctCells}`,
  )
  await sleep(500)
  const left2 = await host.evalJs('document.querySelector("#players .loopplay")?.style.left')
  check(
    'host card: the playhead tracks the audible step',
    typeof card?.left === 'string' && typeof left2 === 'string' && card.left !== left2,
    `${card?.left} → ${left2}`,
  )

  const loopLabel = await pollJs(phone, 'document.querySelector(".drum-phase").textContent === "LOOP"', 3000)
  check('phone: phase label shows LOOP (local clock)', loopLabel === true)
  const pos1 = await pollJs(phone, 'document.querySelector(".drum-line").style.display === "block" ? document.querySelector(".drum-line").style.left : null', 3000)
  await sleep(500)
  const pos2 = await phone.evalJs('document.querySelector(".drum-line").style.left')
  const moved = typeof pos1 === 'string' && typeof pos2 === 'string'
    && Math.abs(parseFloat(pos2) - parseFloat(pos1)) > 1
  check('phone: playhead line moves through the loop (local)', moved === true, `${pos1} → ${pos2}`)

  // the loop actually replays: played grows by ≥ recorded within ~1.5 loops
  const playedBefore = recState.played
  const replayed = await hostDrums(host, `window.__elato.instruments.get("drums").debugState("p1").played >= ${playedBefore + recState.recorded}`, 6000)
  check(`host: the loop replays the recorded hits (played ${playedBefore} → grows by ${recState.recorded})`, replayed === true)

  // --- overdub: REC over a playing loop records on top while the host
  // keeps playing; the new hits reach the host at the next wrap ---
  const dubBefore = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1")')
  await phone.evalJs('document.querySelector(".drum-rec").click()')
  await pollJs(phone, 'document.querySelector(".drum-phase").textContent === "RECORDING — play!"', 3000)
  const dubMid = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1")')
  check('REC over a playing loop keeps it playing on the host (overdub)',
    dubMid.loopOn === true && dubMid.recorded === dubBefore.recorded, JSON.stringify(dubMid))
  for (let i = 0; i < 4; i++) {
    await phone.evalJs(`window.__elato.mounted.hit(${pid}, ${i * 2 + 1})`)
    await phone.evalJs(`window.__elato.mounted.lift(${pid})`)
    pid++
    await sleep(230)
  }
  const dubbed = await hostDrums(host, `window.__elato.instruments.get("drums").debugState("p1").recorded > ${dubBefore.recorded}`, 4000)
  check('overdub: the merged pattern reaches the host at the wrap', dubbed === true)
  await phone.evalJs('document.querySelector(".drum-rec").click()') // stop
  const dubStopped = await pollJs(phone, 'document.querySelector(".drum-phase").textContent === "LOOP"', 3000)
  const dubStoppedHost = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1").loopOn')
  check('REC again ends the overdub, the loop plays on', dubStopped === true && dubStoppedHost === true)
  await phone.evalJs('document.querySelector(".drum-rec").click()') // arm again for the countdown

  // countdown to the recording start: while armed the phone shows big
  // 2-decimal seconds ticking down until the window opens, hidden in
  // every other phase. A press right before the bar boundary opens the
  // window before two reads fit, so retry the arm (cancel + REC)
  // until a lead-in long enough to observe is caught.
  const cdRead = `(() => {
    const el = document.querySelector('.drum-countdown')
    if (el.style.display !== 'block') return null
    return /^\\d+\\.\\d{2}$/.test(el.textContent) ? el.textContent : null
  })()`
  let cdOk = false
  let cdDetail = ''
  for (let attempt = 0; attempt < 5 && !cdOk; attempt++) {
    const first = await pollJs(phone, cdRead, 1000)
    if (first !== null && Number(first) >= 0.5) {
      await sleep(300)
      const second = await phone.evalJs(cdRead)
      cdOk = second !== null && Number(second) < Number(first)
      cdDetail = `${first} → ${second}`
    }
    if (!cdOk) {
      const ph = await phone.evalJs('document.querySelector(".drum-phase").textContent')
      if (ph === 'waiting for the bar…' || ph === 'RECORDING — play!') {
        await phone.evalJs('document.querySelector(".drum-rec").click()') // cancel this take
        await sleep(150) // the 50 ms UI timer renders the settled phase
      }
      await phone.evalJs('document.querySelector(".drum-rec").click()') // REC (fresh arm)
    }
  }
  check('phone: countdown to the recording start (2 decimals, decreasing)', cdOk === true, cdDetail)
  await phone.evalJs('document.querySelector(".drum-rec").click()') // cancel
  const loopBackUi = await pollJs(phone, 'document.querySelector(".drum-phase").textContent === "LOOP"', 3000)
  const loopBackHost = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1").loopOn')
  check('cancel leaves the old pattern looping', loopBackUi === true && loopBackHost === true)

  // --- LOOP off/on via the real button (absolute state over ctrl) ---
  await phone.evalJs('document.querySelector(".drum-loop").click()')
  const loopOff = await hostDrums(host, 'window.__elato.instruments.get("drums").debugState("p1").loopOn === false', 3000)
  check('LOOP button stops the loop on the host', loopOff === true)
  const holdLabel = await pollJs(phone, 'document.querySelector(".drum-phase").textContent === "recorded — press LOOP"', 3000)
  check('phone: stopped loop shows hold (blocks stay, no line)', holdLabel === true)
  const playedStop = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1").played')
  await sleep(1200)
  const playedStill = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1").played')
  check('loop stopped → the scheduler is silent', playedStill === playedStop, `${playedStop} → ${playedStill}`)
  await phone.evalJs('document.querySelector(".drum-loop").click()')
  const loopBack = await hostDrums(host, 'window.__elato.instruments.get("drums").debugState("p1").loopOn === true', 3000)
  check('LOOP button starts the loop again (next bar boundary)', loopBack === true)

  // --- drum kits: the KIT button cycles the player's kit; the pads
  // relabel, the host voices free play AND the playing loop with it ---
  const padLabels = `[...document.querySelectorAll('.drum-pad .drum-label')].map((el) => el.textContent).join(',')`
  const kit0 = await phone.evalJs(`({ btn: document.querySelector('.drum-kit').textContent, labels: ${padLabels} })`)
  const kitRecorded = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1").recorded')
  check('kit: Classic by default, pads labelled with its lanes',
    kit0.btn === 'Classic' && kit0.labels === 'kick,snare,hihat,open hihat,clap,high tom,low tom,cowbell', JSON.stringify(kit0))
  await phone.evalJs('document.querySelector(".drum-kit").click()')
  const kit1 = await pollJs(phone, `document.querySelector('.drum-kit').textContent === '808' ? { labels: ${padLabels}, caps: document.querySelectorAll('.drum-pad .keycap').length } : null`, 2000)
  check('kit: KIT switches to 808 and relabels the pads (keycaps kept)',
    kit1?.labels === 'boom,snare,hat,open hat,clap,conga hi,conga lo,rim' && kit1?.caps === 8, JSON.stringify(kit1))
  const hostKit = await hostDrums(host, 'window.__elato.instruments.get("drums").debugState("p1").kit === "808"', 3000)
  check('kit: the host keeps the player kit (param commit over ctrl)', hostKit === true)
  const cardKit = await pollJs(host, 'document.querySelector("#players .loopkit")?.textContent === "kit: 808"', 3000)
  check('kit: the host card names the loop kit', cardKit === true)
  {
    const p0 = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1").played')
    const regrown = await hostDrums(host, `(() => { const s = window.__elato.instruments.get("drums").debugState("p1"); return s.loopOn && s.played > ${p0} })()`, 4000)
    const s = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1")')
    check('kit: the loop keeps playing through the switch, pattern untouched', regrown === true && s.recorded === kitRecorded, JSON.stringify(s))
  }
  {
    const p0 = await host.evalJs('window.__elato.instruments.get("drums").debugState("p1").played')
    await phone.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w' }))`)
    await phone.evalJs(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'w' }))`)
    const keyed = await hostDrums(host, `window.__elato.instruments.get("drums").debugState("p1").played > ${p0}`, 2000)
    check('kit: keyboard bindings still play after the switch', keyed === true)
  }

  // --- mid-jam instrument switch: the loop KEEPS playing while the
  // player is on another instrument (the phone caches the pattern for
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
  const loopKept = await host.evalJs('window.__elato.instruments.get("drums").loopView("p1")?.on === true')
  check('switch: the drum loop keeps playing on the host (by design)', loopKept === true)
  await switchTo('drums')
  const backLoop = await pollJs(phone, 'window.__elato.instrument === "drums" && document.querySelector(".drum-phase").textContent === "LOOP"', 5000)
  check('switch back: the cached pattern re-mounts into LOOP', backLoop === true)
  const kitBack = await phone.evalJs('document.querySelector(".drum-kit").textContent')
  check('switch back: the kit survives the instrument switch', kitBack === '808', JSON.stringify(kitBack))

  // --- phone reload: the pattern cache + snapshot restore the loop ---
  // The reloaded phone is a NEW peer (fresh sid → p2); its drums cache
  // survives in sessionStorage and the snapshot re-declares the loop on
  // link-up, so the host resumes the pattern on the new playerId.
  await phone.send('Page.reload')
  for (let i = 0; i < 100; i++) {
    await sleep(300)
    if ((await phone.evalJs('typeof window.__elato')) === 'object') break
  }
  const reloadedLoop = await hostDrums(host, '(() => { const s = window.__elato.instruments.get("drums").debugState("p2"); return s.loopOn === true && s.recorded >= 3 })()', 10000)
  check('phone reload: snapshot restores the loop on the new peer (p2)', reloadedLoop === true)
  const uiKept = await pollJs(phone, 'document.querySelectorAll(".drum-hit").length > 0 && document.querySelector(".drum-phase").textContent === "LOOP"', 5000)
  check('phone reload: the cached pattern redraws the phone timeline', uiKept === true)
  const kitReloaded = await phone.evalJs('document.querySelector(".drum-kit").textContent')
  const hostKitReloaded = await hostDrums(host, 'window.__elato.instruments.get("drums").debugState("p2").kit === "808"', 5000)
  check('phone reload: the kit survives (cache) and the snapshot re-declares it to the host',
    kitReloaded === '808' && hostKitReloaded === true, JSON.stringify(kitReloaded))

  // --- CLEAR: the loop is dropped ---
  await phone.evalJs('document.querySelector(".drum-clear").click()')
  const cleared = await hostDrums(host, '(() => { const s = window.__elato.instruments.get("drums").debugState("p2"); return s.loopOn === false && s.recorded === 0 })()', 3000)
  check('CLEAR clears the recorded loop on the host', cleared === true)
  const uiCleared = await pollJs(phone, 'document.querySelectorAll(".drum-hit").length === 0 && document.querySelector(".drum-phase").textContent === "nothing recorded"', 3000)
  check('CLEAR empties the phone timeline too', uiCleared === true)
  const gridGone = await pollJs(host, 'document.querySelector("#players .loopgrid") === null', 3000)
  check('CLEAR removes the pattern grid from the host card', gridGone === true)

  // --- re-record: the drop test below needs a loop that is playing ---
  await phone.evalJs(`(function () {
    const sel = document.querySelector('.drum-bars')
    sel.value = '1'
    sel.dispatchEvent(new Event('change'))
  })()`)
  await phone.evalJs('document.querySelector(".drum-rec").click()')
  {
    const until = Date.now() + 8000
    let pid = 300
    while (Date.now() < until) {
      await phone.evalJs(`window.__elato.mounted.hit(${pid}, ${pid % 8})`)
      await phone.evalJs(`window.__elato.mounted.lift(${pid})`)
      pid++
      const s = await host.evalJs('window.__elato.instruments.get("drums").debugState("p2")')
      if (s && s.loopOn === true && s.recorded >= 3) break
      await sleep(280)
    }
    const s = await host.evalJs('window.__elato.instruments.get("drums").debugState("p2")')
    check('re-record: the loop plays again on the host', s.loopOn === true && s.recorded >= 3, JSON.stringify(s))
    await phone.evalJs('document.querySelector(".drum-rec").click()') // stop
  }

  // --- phone drop → bye → the player's loop state is released ---
  // The player is on ANOTHER instrument at the moment of the drop: the
  // bye handler must release on EVERY engine — releasing only the
  // current one used to leave this drum loop playing forever.
  await switchTo('pad')
  const padLabel2 = await pollJs(host, 'document.querySelector("#players").textContent.includes("p2 — Mika · XY pad")', 5000)
  const loopStillOn = await host.evalJs('window.__elato.instruments.get("drums").loopView("p2")?.on === true')
  check('drop setup: the player is on the pad, the drum loop still playing', padLabel2 === true && loopStillOn === true)
  phone.chrome.kill('SIGKILL')
  let gone = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    gone = await host.evalJs('document.querySelector("#players").textContent')
    if (gone.includes('(nobody yet)')) break
  }
  check('phone drop: bye → player removed from the dashboard', gone.includes('(nobody yet)'), JSON.stringify(gone.slice(0, 60)))
  const loopGone = await hostDrums(host, 'window.__elato.instruments.get("drums").debugState("p2").loopOn === false', 5000)
  check('phone drop: the drum loop stops (released on every engine, not just the current one)', loopGone === true)
  const viewGone = await host.evalJs('window.__elato.instruments.get("drums").loopView("p2")')
  check('phone drop: the pattern grid is gone from the host', viewGone === null, JSON.stringify(viewGone))

  host.chrome.kill('SIGKILL')
} finally {
  vite.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
