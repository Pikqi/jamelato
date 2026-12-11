// E2E test of the WebRTC transport: two headless Chromium instances — one
// opens /host (hub in the tab), the other /play#CODE — and checks the whole
// path: signaling → offer/answer/ICE → data channels → hello/welcome →
// note/ping/pong → getStats instrumentation → bye when the phone disappears.
//
// Assertions read the RENDERED DOM of the host page (dashboard, audio
// state), not internal objects — that is the point of e2e: what the user
// sees. The phone is asserted via the window.__pongs counter (phone.ts).
//
// Standalone: starts vite itself (signaling rides its server on /sig).
// Ports are configurable via env so parallel worktrees do not fight over
// the defaults: HTTP_PORT (default 5173, vite), CDP_BASE (default 9222;
// one debug port per browser, +1 each). Ports must be free (no leftover
// servers/chromium).
// Run: node test/e2e-rtc.mjs  (or CHROME=… for a different binary)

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
  [CDP_BASE + 2, 'no-hash phone CDP'],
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

// --- CDP helper: spawn with about:blank, then navigate and wait for the module ourselves ---
async function openPage(url, debugPort) {
  const profile = mkdtempSync(join(tmpdir(), 'elato-'))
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

try {
  // --- host tab ---
  const host = await openPage(`${BASE}/host`, CDP_BASE)
  const room = await host.evalJs('document.querySelector("#roomCode").textContent')
  check('host: room code shown (6 chars)', /^[A-Z0-9]{6}$/.test(String(room)), String(room))
  const joinUrl = await host.evalJs('document.querySelector("#joinUrl").textContent')
  check('host: join URL with #hash', String(joinUrl).endsWith(`#${room}`), String(joinUrl))
  check('host: QR drawn', (await host.evalJs('document.querySelector("#qr svg") !== null')) === true)

  // --- click-to-start: autoplay policy keeps the AudioContext suspended
  // until the first user gesture — the overlay says so and lifts on one ---
  check(
    'host: start overlay covers the page before the first interaction',
    (await host.evalJs('document.querySelector("#startOverlay") !== null')) === true,
  )
  await host.evalJs('document.querySelector("#startOverlay").click()')
  await sleep(200)
  check(
    'host: clicking the start overlay lifts it',
    (await host.evalJs('document.querySelector("#startOverlay") === null')) === true,
  )

  // --- phone ---
  const phone = await openPage(`${BASE}/play#${room}`, CDP_BASE + 1)

  // --- first visit (no ?instrument=, fresh profile): the instrument
  // picker — one card per instrument of this build ---
  const pickerInfo = await phone.evalJs(`(() => {
    const cards = [...document.querySelectorAll('.picker-card')]
    return {
      shown: document.querySelector('.picker') !== null,
      count: cards.length,
      labels: cards.map((c) => c.querySelector('.picker-name').textContent),
      hints: cards.every((c) => c.querySelector('.picker-hint').textContent !== ''),
      icons: cards.every((c) => c.querySelector('svg.picker-icon') !== null),
      accents: cards.map((c) => getComputedStyle(c).getPropertyValue('--accent').trim()),
    }
  })()`)
  check(
    'phone: first visit shows the instrument picker (5 cards with hints)',
    pickerInfo.shown === true && pickerInfo.count === 5 && pickerInfo.hints === true,
    JSON.stringify(pickerInfo),
  )
  check(
    'phone: every instrument has a card',
    pickerInfo.labels.join(',') === 'XY pad,Drums,Pedal,Bass,Shaker,Piano',
    JSON.stringify(pickerInfo.labels),
  )
  check(
    'phone: each card has its own icon and accent color',
    pickerInfo.icons === true && new Set(pickerInfo.accents).size === 5,
    JSON.stringify(pickerInfo),
  )
  const currentOnFirstVisit = await phone.evalJs('document.querySelector(".picker-card.picker-current")?.dataset.instrument ?? null')
  check(
    'phone: the default instrument is marked in the first-visit picker',
    currentOnFirstVisit === 'pad',
    JSON.stringify(String(currentOnFirstVisit)),
  )
  const backVisible = `getComputedStyle(document.querySelector('#back')).display !== 'none'`
  check('phone: no back button on the picker', (await phone.evalJs(backVisible)) === false)
  check(
    'phone: the first-visit picker has no way out (nothing to go back to)',
    (await phone.evalJs('document.querySelector(".picker-close") === null')) === true,
  )
  await phone.evalJs(`document.querySelector('.picker-card[data-instrument="pad"]').click()`)
  await sleep(500)
  const picked = await phone.evalJs('window.__elato.instrument')
  check('phone: tapping a card mounts the instrument', picked === 'pad', JSON.stringify(String(picked)))
  check(
    'phone: the picker is gone after the pick',
    (await phone.evalJs('document.querySelector(".picker") === null')) === true,
  )
  check('phone: back button shown inside an instrument', (await phone.evalJs(backVisible)) === true)

  // the default name is random now — pin it to Mika; the suite asserts on it
  await phone.evalJs(`(function () {
    const el = document.querySelector('#name')
    el.value = 'Mika'
    el.dispatchEvent(new Event('change'))
  })()`)

  // hello: a row in the dashboard (rendered DOM, refreshed every 250 ms)
  let hostDom = ''
  for (let i = 0; i < 60; i++) {
    await sleep(300)
    hostDom = await host.evalJs('document.querySelector("#players").textContent')
    if (hostDom.includes('Mika')) break
  }
  check('host ← hello: phone on the dashboard with the name Mika', hostDom.includes('Mika'), JSON.stringify(hostDom.slice(0, 80)))
  check('playerId assigned in the hub (p1 — Mika)', /p1 — Mika/.test(hostDom), JSON.stringify(hostDom.slice(0, 80)))
  check('instrument shown next to the name (p1 — Mika · XY pad)', /p1 — Mika · XY pad/.test(hostDom), JSON.stringify(hostDom.slice(0, 80)))
  check(
    'card: oscilloscope canvas in the player card',
    (await host.evalJs('!!document.querySelector(".pcard canvas.pscope")')) === true,
  )

  // hello/welcome correlation: the hub echoes the hello's req, the phone
  // tracks the counter of the latest hello — the answer must match it
  const corr1 = await phone.evalJs(`(() => ({
    helloReq: window.__elato.helloReq,
    welcomeReq: window.__elato.welcomeReq,
  }))()`)
  check(
    'phone: welcome answers the latest hello (req echoed, matching)',
    typeof corr1.helloReq === 'number' && corr1.helloReq >= 1 && corr1.welcomeReq === corr1.helloReq,
    JSON.stringify(corr1),
  )

  // name edited after connecting → hello re-sent → the dashboard follows
  await phone.evalJs(`(function () {
    const el = document.querySelector('#name')
    el.value = 'Pera'
    el.dispatchEvent(new Event('change'))
  })()`)
  let renamed = ''
  for (let i = 0; i < 20; i++) {
    await sleep(300)
    renamed = await host.evalJs('document.querySelector("#players").textContent')
    if (/p1 — Pera/.test(renamed)) break
  }
  check('name change on the phone re-announces (p1 — Pera · XY pad)', /p1 — Pera · XY pad/.test(renamed), JSON.stringify(renamed.slice(0, 80)))
  // back to Mika — the rest of the suite asserts on that name
  await phone.evalJs(`(function () {
    const el = document.querySelector('#name')
    el.value = 'Mika'
    el.dispatchEvent(new Event('change'))
  })()`)
  for (let i = 0; i < 20; i++) {
    await sleep(300)
    const back = await host.evalJs('document.querySelector("#players").textContent')
    if (/p1 — Mika/.test(back)) break
  }

  // phone-side link state (the phone debug log is gone): 'connected' =
  // both data channels up, the ctrl link the welcome rides on
  const statusShown = await phone.evalJs('document.querySelector("#status").textContent')
  check('phone: P2P connected (both data channels up)', statusShown === 'connected', JSON.stringify(String(statusShown)))

  // ping/pong → Cristian offset (via the debug handle — the cards are
  // trimmed to name/instrument/scope/mix, the diagnostics are not on them)
  let offsetInfo = null
  for (let i = 0; i < 60; i++) {
    offsetInfo = await host.evalJs(`(() => {
      const p = window.__elato.dashboard.get('p1')
      return p && p.offset.ready ? { rttMs: p.offset.rttMs, offsetMs: p.offset.offset } : null
    })()`)
    if (offsetInfo) break
    await sleep(300)
  }
  check(
    'ping/pong on ctrl: Cristian offset measured (host clock sync, via the debug handle)',
    offsetInfo !== null,
    JSON.stringify(offsetInfo),
  )
  hostDom = await host.evalJs('document.querySelector("#players").textContent')
  check(
    'card trimmed: no ping/rtt/delay/ice diagnostics on the player card',
    !/ping:|rtt:|one-way delay|rtc: ice/.test(hostDom),
    JSON.stringify(hostDom.slice(0, 120)),
  )

  // pong routed back
  let pongs = 0
  for (let i = 0; i < 30; i++) {
    pongs = await phone.evalJs('window.__pongs ?? 0')
    if (pongs >= 1) break
    await sleep(300)
  }
  check(`phone receives pong back (window.__pongs=${pongs})`, pongs >= 1)

  // --- rtc getStats (RTT + per-channel message counters, via the debug
  // handle — the hub polls getStats once a second) ---
  let rtcStats = null
  for (let i = 0; i < 20; i++) {
    rtcStats = await host.evalJs('window.__elato.hub.stats("p1")')
    if (rtcStats && rtcStats.ice === 'connected' && rtcStats.rttMs !== null && rtcStats.sent > 0 && rtcStats.received > 0) {
      break
    }
    await sleep(500)
  }
  check(
    'getStats on the host: rtt + per-channel counters alive (via the debug handle)',
    rtcStats !== null && rtcStats.ice === 'connected' && rtcStats.rttMs !== null && rtcStats.sent > 0 && rtcStats.received > 0,
    JSON.stringify(rtcStats),
  )

  // --- visualizer: master-output canvas sized and drawing ---
  const visOk = await host.evalJs(`(() => {
    const c = document.querySelector('#visualizer')
    return !!c && c.width > 0 && c.height > 0
  })()`)
  check('visualizer: master-output canvas on the page, sized', visOk === true)

  // --- touch → note → a voice in the engine (over the events channel) ---
  await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 100, y: 300 }] })
  await sleep(400)
  const audioHold = await host.evalJs('document.querySelector("#audioState").textContent')
  check('note on: an active voice in the engine (audio state)', /active voices: [1-9]/.test(audioHold), JSON.stringify(audioHold))
  await phone.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 250, y: 450 }] })
  await sleep(300)
  await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(400)
  const audioRel = await host.evalJs('document.querySelector("#audioState").textContent')
  check('note off: voice released (0 active)', /active voices: 0/.test(audioRel), JSON.stringify(audioRel))
  // a note has played → the channel exists → the card scope draws (rAF sized it)
  const scopeOk = await host.evalJs(`(() => {
    const c = document.querySelector('.pcard canvas.pscope')
    return !!c && c.width > 0 && c.height > 0
  })()`)
  check('card: oscilloscope sized and drawing after a note (rAF loop alive)', scopeOk === true)

  // --- channel race (fast tap): off arrives BEFORE on → no stuck tone ---
  // note on goes over events (unordered), off over ctrl (reliable) —
  // independent SCTP streams, so on a fast tap the off can overtake the on.
  // After an off+on pair for the same note id the host must end with 0
  // active voices, whatever the order.
  await phone.evalJs(`(() => {
    const t0 = Date.now()
    window.__elato.bus.send({ type: 'note', id: 'race', on: false, t: t0 + 2 })
    window.__elato.bus.send({ type: 'note', id: 'race', on: true, x: 0.5, y: 0.5, t: t0 })
  })()`)
  await sleep(800)
  const raceState = await host.evalJs('document.querySelector("#audioState").textContent')
  check(
    'channel race: off before on → no stuck tone (0 active)',
    /active voices: 0/.test(raceState),
    JSON.stringify(raceState),
  )

  // --- held heartbeat: an off that NEVER arrives → the host releases the tone itself (~2 s) ---
  // "lost off": the note on goes straight from the bus (not held in the
  // pad), so the held list in the pings never confirms it — the host must
  // release the voice on its own.
  await phone.evalJs('window.__elato.bus.send({ type: "note", id: "ghost", on: true, x: 0.3, y: 0.3, t: Date.now() })')
  await sleep(400)
  const ghostOn = await host.evalJs('document.querySelector("#audioState").textContent')
  check('held heartbeat: voice up (the off never arrived)', /active voices: 1/.test(ghostOn), JSON.stringify(ghostOn))
  let healed = ''
  for (let i = 0; i < 20; i++) {
    await sleep(500)
    healed = await host.evalJs('document.querySelector("#audioState").textContent')
    if (/active voices: 0/.test(healed)) break
  }
  check(
    'held heartbeat: lost off → the host releases the voice itself (≤ ~2.5 s)',
    /active voices: 0/.test(healed),
    JSON.stringify(healed),
  )

  // --- held heartbeat: a finger really holding a note for 3 s → the voice must NOT be released ---
  await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 100, y: 300 }] })
  await sleep(300)
  const heldOn = await phone.evalJs('window.__elato.mounted.activeIds().length')
  check('phone: held list sees the finger down', heldOn === 1, JSON.stringify(heldOn))
  await sleep(2700)
  const droneState = await host.evalJs('document.querySelector("#audioState").textContent')
  check(
    'held heartbeat: drone (finger down 3 s) still playing',
    /active voices: 1/.test(droneState),
    JSON.stringify(droneState),
  )
  await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(400)
  const heldOff = await phone.evalJs('window.__elato.mounted.activeIds().length')
  check('phone: held list empty after touchEnd', heldOff === 0, JSON.stringify(heldOff))
  const droneOff = await host.evalJs('document.querySelector("#audioState").textContent')
  check('drone: touchEnd → voice released', /active voices: 0/.test(droneOff), JSON.stringify(droneOff))

  // --- pad tone panel: per-player synth settings ride param messages
  // (id 'tone') — the host engine keeps them per player. The panel swaps
  // the volume gate's screen region (pages + presets + dials), so the pad
  // still plays while the tone is being shaped ---
  await phone.evalJs('document.querySelector(".gate-tone").click()')
  const tonePage = (page) => `(() => {
    const vis = (el) => el.offsetParent !== null
    const p = document.querySelector('.tone-page[data-page="${page}"]')
    return {
      tab: document.querySelector('.tone-tab.on')?.textContent ?? '',
      visible: [...document.querySelectorAll('.tone-panel [data-knob]')].filter(vis).map((e) => e.dataset.knob),
      active: p?.classList.contains('active') ?? false,
    }
  })()`
  const toneOpen = await phone.evalJs(`(() => ({
    open: document.querySelector('.tone-panel.open') !== null,
    gateHidden: document.querySelector('.gate-timeline')?.offsetParent === null,
    tabs: [...document.querySelectorAll('.tone-tab')].map((b) => b.textContent),
    presets: document.querySelectorAll('.tone-preset').length,
    controls: document.querySelectorAll('.tone-panel [data-knob]').length,
    padTop: document.querySelector('.pad-area').getBoundingClientRect().top,
    panelBottom: document.querySelector('.tone-panel').getBoundingClientRect().bottom,
  }))()`)
  const oscPage = await phone.evalJs(tonePage('osc'))
  check(
    'tone: TONE swaps the gate for the tone band (4 pages, 6 presets, 17 controls)',
    toneOpen.open === true &&
      toneOpen.gateHidden === true &&
      toneOpen.tabs.join() === 'OSC,FILTER,ENV,LFO' &&
      toneOpen.presets === 6 &&
      toneOpen.controls === 17 &&
      toneOpen.panelBottom <= toneOpen.padTop,
    JSON.stringify(toneOpen),
  )
  check(
    'tone: one page visible — OSC shows only its 5 controls',
    oscPage.tab === 'OSC' && oscPage.active && oscPage.visible.join() === 'wave,octaves,scale,detune,glide',
    JSON.stringify(oscPage),
  )
  await phone.evalJs(`document.querySelector('.tone-tab[data-page="filter"]').click()`)
  const filterPage = await phone.evalJs(`(() => ({
    ...${tonePage('filter')},
    cutoffY: document.querySelector('.tone-knob[data-knob="cutoff"]').classList.contains('y-owned'),
    cutoffVal: document.querySelector('.tone-knob[data-knob="cutoff"] .tone-val').textContent,
  }))()`)
  check(
    'tone: FILTER page; Y owns CUTOFF (dimmed, labelled Y)',
    filterPage.tab === 'FILTER' &&
      filterPage.visible.join() === 'yAxis,cutoff,resonance,envAmt,envDecay' &&
      filterPage.cutoffY === true &&
      filterPage.cutoffVal === 'Y',
    JSON.stringify(filterPage),
  )
  // the play area below the band stays live — a note plays mid-shaping,
  // and a preset tapped while the finger is down reaches the host
  const playY = Math.round(toneOpen.padTop + 80)
  await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 120, y: playY }] })
  await sleep(400)
  const playInTone = await host.evalJs('document.querySelector("#audioState").textContent')
  check(
    'tone: the pad still plays while the tone band is open',
    /active voices: 1/.test(playInTone),
    JSON.stringify(playInTone),
  )
  await phone.evalJs(`document.querySelector('.tone-preset[data-preset="wobble"]').click()`)
  await sleep(300)
  const toneWobble = await host.evalJs('window.__elato.instruments.get("pad").tone("p1")')
  const stillPlaying = await host.evalJs('document.querySelector("#audioState").textContent')
  check(
    'tone: WOBBLE preset reaches the host engine in full (mid-note)',
    toneWobble?.yAxis === 2 &&
      toneWobble?.lfoDepth === 0.8 &&
      toneWobble?.cutoff === 600 &&
      toneWobble?.octaves === 1 &&
      toneWobble?.detune === 0 &&
      /active voices: 1/.test(stillPlaying),
    JSON.stringify({ toneWobble, stillPlaying }),
  )
  await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(400)
  await phone.evalJs(`document.querySelector('.tone-tab[data-page="lfo"]').click()`)
  const wobblePhone = await phone.evalJs(`(() => ({
    active: document.querySelector('.tone-preset.on')?.dataset.preset ?? null,
    cutoffVal: document.querySelector('.tone-knob[data-knob="cutoff"] .tone-val').textContent,
    depthY: document.querySelector('.tone-knob[data-knob="lfoDepth"]').classList.contains('y-owned'),
    depthVisible: document.querySelector('.tone-knob[data-knob="lfoDepth"]').offsetParent !== null,
  }))()`)
  check(
    'tone: WOBBLE marked active; Y moved to LFO DEPTH, CUTOFF shows 600 Hz',
    wobblePhone.active === 'wobble' && wobblePhone.cutoffVal === '600 Hz' && wobblePhone.depthY && wobblePhone.depthVisible,
    JSON.stringify(wobblePhone),
  )
  await phone.evalJs(`document.querySelector('.tone-tab[data-page="osc"]').click()`)
  await phone.evalJs(`document.querySelector('.tone-seg[data-knob="wave"] [data-value="2"]').click()`)
  await sleep(300)
  const toneWave = await host.evalJs('window.__elato.instruments.get("pad").tone("p1")')
  const wavePhone = await phone.evalJs(`(() => ({
    wave: document.querySelector('.tone-seg[data-knob="wave"] .on')?.textContent ?? '',
    edited: document.querySelector('.tone-preset.edited')?.dataset.preset ?? null,
    active: document.querySelector('.tone-preset.on')?.dataset.preset ?? null,
  }))()`)
  check(
    'tone: WAVE=TRI segment reaches the host; the preset shows as edited',
    toneWave?.wave === 2 && wavePhone.wave === 'TRI' && wavePhone.edited === 'wobble' && wavePhone.active === null,
    JSON.stringify({ wave: toneWave?.wave, wavePhone }),
  )
  // a dial drag (live updates, one commit), then a double tap resets it
  const knobPtr = (id, type, dx) => `(() => {
    const el = document.querySelector('.tone-knob[data-knob="${id}"] .tone-dial')
    const r = el.getBoundingClientRect()
    el.dispatchEvent(new PointerEvent('${type}', { bubbles: true, pointerId: 7,
      clientX: r.left + r.width / 2 + ${dx}, clientY: r.top + r.height / 2 }))
  })()`
  await phone.evalJs(knobPtr('detune', 'pointerdown', 0))
  await phone.evalJs(knobPtr('detune', 'pointermove', 50))
  await phone.evalJs(knobPtr('detune', 'pointermove', 100))
  await phone.evalJs(knobPtr('detune', 'pointerup', 100))
  await sleep(300)
  const toneDrag = await host.evalJs('window.__elato.instruments.get("pad").tone("p1")')
  check('tone: DETUNE drag commits to the host', toneDrag?.detune === 20, JSON.stringify(toneDrag?.detune))
  await sleep(400)
  for (let i = 0; i < 2; i++) {
    await phone.evalJs(knobPtr('detune', 'pointerdown', 0))
    await phone.evalJs(knobPtr('detune', 'pointerup', 0))
  }
  await sleep(300)
  const toneReset = await host.evalJs('window.__elato.instruments.get("pad").tone("p1")')
  const detuneVal = await phone.evalJs(`document.querySelector('.tone-knob[data-knob="detune"] .tone-val').textContent`)
  check(
    'tone: double tap resets DETUNE to its default (host + phone)',
    toneReset?.detune === 0 && detuneVal === '0',
    JSON.stringify({ host: toneReset?.detune, detuneVal }),
  )
  await phone.evalJs(`document.querySelector('.tone-panel [data-knob="scale"]').click()`)
  await sleep(300)
  const toneScale = await host.evalJs('window.__elato.instruments.get("pad").tone("p1")')
  check(
    'tone: SCALE switch commits to the host (pentatonic lock on)',
    toneScale?.scale === 1,
    JSON.stringify(toneScale),
  )
  await phone.evalJs(`document.querySelector('.tone-tab[data-page="env"]').click()`)
  await phone.evalJs('document.querySelector(".gate-tone").click()')
  const toneClosed = await phone.evalJs(`(() => ({
    panel: document.querySelector('.tone-panel.open') === null,
    gateBack: document.querySelector('.gate-timeline')?.offsetParent !== null,
  }))()`)
  check(
    'tone: TONE again restores the volume gate',
    toneClosed.panel === true && toneClosed.gateBack === true,
    JSON.stringify(toneClosed),
  )
  await phone.evalJs('document.querySelector(".gate-tone").click()')
  const toneReopened = await phone.evalJs(tonePage('env'))
  await phone.evalJs('document.querySelector(".gate-tone").click()')
  check('tone: the panel reopens on the last page (ENV)', toneReopened.tab === 'ENV' && toneReopened.active, JSON.stringify(toneReopened))

  // --- back button: reopens the picker over the page (the dropdown is gone) ---
  const backOk = await phone.evalJs(`(() => ({
    back: document.querySelector('#back') !== null,
    noDropdown: document.querySelector('#instrument') === null,
  }))()`)
  check(
    'phone: back button in the header, the dropdown is gone',
    backOk.back === true && backOk.noDropdown === true,
    JSON.stringify(backOk),
  )

  // a finger is down while the switch happens (the back button reopens
  // the picker and re-picking the same pad card still remounts) — the
  // switch must release the held note itself and the remounted pad must
  // keep playing
  await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 100, y: 300 }] })
  await sleep(400)
  await phone.evalJs('document.querySelector("#back").click()')
  const reopened = await phone.evalJs(`(() => ({
    shown: document.querySelector('.picker') !== null,
    current: document.querySelector('.picker-card.picker-current')?.dataset.instrument ?? null,
    nowPlaying: document.querySelector('.picker-card.picker-current .picker-now')?.textContent ?? '',
  }))()`)
  check(
    'phone: back button reopens the picker (current instrument marked)',
    reopened.shown === true && reopened.current === 'pad' && reopened.nowPlaying === 'now playing',
    JSON.stringify(reopened),
  )
  await phone.evalJs(`document.querySelector('.picker-card[data-instrument="pad"]').click()`)
  await sleep(400)
  const switchState = await host.evalJs('document.querySelector("#audioState").textContent')
  const switchHeld = await phone.evalJs('window.__elato.mounted.activeIds().length')
  check(
    'instrument switch: held notes released, none stuck (0 active)',
    /active voices: 0/.test(switchState) && switchHeld === 0,
    JSON.stringify([switchState, switchHeld]),
  )
  await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(300)
  await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 120, y: 320 }] })
  await sleep(400)
  const afterSwitch = await host.evalJs('document.querySelector("#audioState").textContent')
  check('instrument switch: the remounted pad still plays (voice up)', /active voices: [1-9]/.test(afterSwitch), JSON.stringify(afterSwitch))
  await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(400)
  const afterSwitchOff = await host.evalJs('document.querySelector("#audioState").textContent')
  check('instrument switch: the remounted pad releases on touchEnd (0 active)', /active voices: 0/.test(afterSwitchOff), JSON.stringify(afterSwitchOff))

  // --- hello/welcome correlation on a pick of a DIFFERENT instrument:
  // the link-up hello said 'pad'; a welcome answering that OLDER hello
  // must not undo a pick made after it — the shaker must stay mounted
  // once its own hello's welcome has arrived ---
  await phone.evalJs('document.querySelector("#back").click()')
  const shakerCard = await phone.evalJs(`(() => {
    const card = document.querySelector('.picker-card[data-instrument="shaker"]')
    return { hidden: card.hidden, shown: card.getClientRects().length > 0, bass: document.querySelector('.picker-card[data-instrument="bass"]').getClientRects().length > 0 }
  })()`)
  check('phone: the shaker card is hidden in the picker (the others show)', shakerCard.hidden && !shakerCard.shown && shakerCard.bass, JSON.stringify(shakerCard))
  // the hidden card still routes a pick (dev/e2e path)
  await phone.evalJs(`document.querySelector('.picker-card[data-instrument="shaker"]').click()`)
  await sleep(800)
  const corr2 = await phone.evalJs(`(() => ({
    instrument: window.__elato.instrument,
    shakerUi: document.querySelector('.shaker') !== null,
    helloReq: window.__elato.helloReq,
    welcomeReq: window.__elato.welcomeReq,
  }))()`)
  check(
    'phone: a pick survives the welcome round-trip (no yank back to the pad)',
    corr2.instrument === 'shaker' && corr2.shakerUi === true && corr2.welcomeReq === corr2.helloReq,
    JSON.stringify(corr2),
  )
  let shakerDom = ''
  for (let i = 0; i < 20; i++) {
    await sleep(300)
    shakerDom = await host.evalJs('document.querySelector("#players").textContent')
    if (/· Shaker/.test(shakerDom)) break
  }
  check('host: the pick re-routes the player (dashboard shows Shaker)', /p1 — Mika · Shaker/.test(shakerDom), JSON.stringify(shakerDom.slice(0, 80)))
  // the back chip shows the mounted instrument; the mid-jam picker can be
  // left without a pick (no remount — the shaker UI stays the same node)
  await phone.evalJs('window.__shakerNode = document.querySelector(".shaker")')
  const chip = await phone.evalJs(`(() => ({
    cls: document.querySelector('#back').className,
    icon: document.querySelector('#back .picker-icon') !== null,
  }))()`)
  check('phone: the back chip carries the current instrument (shaker icon + accent)', chip.cls === 'accent-shaker' && chip.icon, JSON.stringify(chip))
  await phone.evalJs('document.querySelector("#back").click()')
  const closeLabel = await phone.evalJs('document.querySelector(".picker-close")?.textContent ?? null')
  check('phone: the mid-jam picker offers a way back (Shaker)', closeLabel === 'Shaker', JSON.stringify(closeLabel))
  await phone.evalJs('document.querySelector(".picker-close").click()')
  const closed = await phone.evalJs(`(() => ({
    picker: document.querySelector('.picker') !== null,
    instrument: window.__elato.instrument,
    sameUi: document.querySelector('.shaker') === window.__shakerNode,
    back: getComputedStyle(document.querySelector('#back')).display !== 'none',
  }))()`)
  check(
    'phone: closing the picker keeps the instrument mounted (no remount)',
    !closed.picker && closed.instrument === 'shaker' && closed.sameUi && closed.back,
    JSON.stringify(closed),
  )
  // back to the pad for the sections below
  await phone.evalJs('document.querySelector("#back").click()')
  await phone.evalJs(`document.querySelector('.picker-card[data-instrument="pad"]').click()`)
  await sleep(500)

  // --- mute/solo buttons on the player card (host-side state only) ---
  const mixBtns = await host.evalJs(`(() => {
    const card = document.querySelector('.pcard')
    return !!card && !!card.querySelector('button.mute') && !!card.querySelector('button.solo')
  })()`)
  check('mute/solo: Mute and Solo buttons on the player card', mixBtns === true)
  await host.evalJs(`document.querySelector('.pcard button.mute').click()`)
  let mixedDom = ''
  for (let i = 0; i < 20; i++) {
    await sleep(300)
    mixedDom = await host.evalJs('document.querySelector("#players").textContent')
    if (/Muted/.test(mixedDom)) break
  }
  check(
    'mute: clicking the button marks the card muted (Muted badge)',
    /Muted/.test(mixedDom),
    JSON.stringify(mixedDom.slice(0, 80)),
  )
  await host.evalJs(`document.querySelector('.pcard button.mute').click()`) // back to unmuted
  await sleep(400)

  // a real press held across several 250 ms dashboard rebuilds still clicks
  const muteAt = await host.evalJs(`(() => {
    const b = document.querySelector('.pcard button.mute')
    b.scrollIntoView({ block: 'center' })
    const r = b.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`)
  const mouse = (type) =>
    host.send('Input.dispatchMouseEvent', { type, ...muteAt, button: 'left', clickCount: 1 })
  await mouse('mousePressed')
  await sleep(700)
  await mouse('mouseReleased')
  await sleep(100)
  const slowMute = await host.evalJs(`document.querySelector('.pcard button.mute').textContent`)
  check('mute: a slow press spanning dashboard rebuilds still toggles Mute', slowMute === 'Muted', slowMute)
  await host.evalJs(`document.querySelector('.pcard button.mute').click()`) // back to unmuted

  // --- volume + 3-band EQ strip on the card, and the master strip ---
  const stripKeys = await host.evalJs(`JSON.stringify([
    [...document.querySelectorAll('.pcard input[data-mix]')].map((i) => i.dataset.mix),
    [...document.querySelectorAll('#master input[data-mix]')].map((i) => i.dataset.mix),
  ])`)
  check(
    'mixer: Vol/Low/Mid/High sliders on the card and on the master strip',
    stripKeys === JSON.stringify([['volume', 'low', 'mid', 'high'], ['volume', 'low', 'mid', 'high']]),
    stripKeys,
  )
  await host.evalJs(`(() => {
    for (const [k, v] of [['volume', '0.4'], ['high', '-6']]) {
      const i = document.querySelector('.pcard input[data-mix="' + k + '"]')
      i.value = v
      i.dispatchEvent(new Event('input'))
    }
  })()`)
  await sleep(700) // past a few 250 ms re-renders — the values must stick
  const stripDom = await host.evalJs(`document.querySelector('.pcard .mixstrip').textContent`)
  check(
    'mixer: a volume and an EQ move stick across re-renders',
    /Vol40%/.test(stripDom) && /High-6 dB/.test(stripDom),
    JSON.stringify(stripDom),
  )
  await host.evalJs(`document.querySelector('.pcard button.mute').click()`)
  await sleep(400)
  await host.evalJs(`document.querySelector('.pcard button.mute').click()`)
  await sleep(400)
  const afterMute = await host.evalJs(`document.querySelector('.pcard .mixstrip').textContent`)
  check('mixer: mute/unmute keeps the fader volume', /Vol40%/.test(afterMute), JSON.stringify(afterMute))
  await host.evalJs(`(() => {
    for (const k of ['volume', 'high']) {
      document.querySelector('.pcard input[data-mix="' + k + '"]').dispatchEvent(new MouseEvent('dblclick'))
    }
  })()`)
  await sleep(400)
  const resetDom = await host.evalJs(`document.querySelector('.pcard .mixstrip').textContent`)
  check(
    'mixer: double-click resets a slider (unity, flat)',
    /Vol100%/.test(resetDom) && /High0 dB/.test(resetDom),
    JSON.stringify(resetDom),
  )

  // --- ICE failure surfaced on the card: a failed connection must be
  // visible mid-party — the card shows a persistent connection-failed
  // state until the peer recovers or is dropped. Driven through the hub
  // stats handle (the host reads its ICE state from there); the real
  // connection underneath stays up.
  await host.evalJs('window.__realStats = window.__elato.hub.stats')
  await host.evalJs(`window.__elato.hub.stats = () => ({ rttMs: null, sent: 0, received: 0, ice: 'failed' })`)
  let failedDom = ''
  for (let i = 0; i < 20; i++) {
    await sleep(300)
    failedDom = await host.evalJs('document.querySelector("#players").textContent')
    if (failedDom.includes('connection failed')) break
  }
  check(
    'ice failure: the player card shows a connection-failed state',
    failedDom.includes('connection failed') &&
      (await host.evalJs('document.querySelector(".pcard.conn-failed") !== null')) === true,
    JSON.stringify(failedDom.slice(0, 80)),
  )
  await host.evalJs('window.__elato.hub.stats = window.__realStats')
  let recoveredDom = ''
  for (let i = 0; i < 20; i++) {
    await sleep(300)
    recoveredDom = await host.evalJs('document.querySelector("#players").textContent')
    if (!recoveredDom.includes('connection failed')) break
  }
  check(
    'ice failure: the failed state clears when the connection recovers',
    !recoveredDom.includes('connection failed') &&
      (await host.evalJs('document.querySelector(".pcard.conn-failed") === null')) === true,
    JSON.stringify(recoveredDom.slice(0, 80)),
  )

  // --- reconnect probe: ONLY signaling drops while P2P is alive ---
  // The phone's signaling WS is killed; the P2P channels stay. The host
  // must recognize the same sid when the phone quietly re-joins (~2 s) —
  // it must NOT create a duplicate peer, just switch the routing.
  const pongsBefore = await phone.evalJs('window.__pongs ?? 0')
  await phone.evalJs('window.__elato.bus.killSignal()')
  let dedupDom = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    const hostLog = await host.evalJs('document.querySelector("#log").textContent')
    dedupDom = await host.evalJs('document.querySelector("#players").textContent')
    if (hostLog.includes('back through signaling') && /p1 — Mika/.test(dedupDom)) break
  }
  const hostLogDedup = await host.evalJs('document.querySelector("#log").textContent')
  check(
    'signaling drop: dedup by sid — no duplicate peer on the host (p1 stays)',
    hostLogDedup.includes('back through signaling') &&
      /p1 — Mika/.test(dedupDom) &&
      !/p2 —/.test(dedupDom),
    JSON.stringify(dedupDom.slice(0, 80)),
  )
  let pongsAfter = 0
  for (let i = 0; i < 30; i++) {
    pongsAfter = await phone.evalJs('window.__pongs ?? 0')
    if (pongsAfter >= pongsBefore + 3) break
    await sleep(300)
  }
  check(
    'signaling drop: P2P connection intact (pong flow continues)',
    pongsAfter >= pongsBefore + 3,
    `pongs ${pongsBefore} → ${pongsAfter}`,
  )

  // --- watchdog probe: heartbeat goes silent → both watchdogs (3 s) ---
  // The heartbeat is muted (bus.send stub) — neither host nor phone gets
  // messages; both watchdogs (3 s of silence) break the connection: the
  // host reports bye, the phone tears down the PC and goes through
  // signaling again (a new peer).
  await phone.evalJs('window.__elato.bus.send = function(){}')
  let silent = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    silent = await host.evalJs('document.querySelector("#players").textContent')
    if (silent.includes('(nobody yet)')) break
  }
  check(
    'watchdog: 3 s of silence → the host breaks the connection (bye, dashboard empty)',
    silent.includes('(nobody yet)'),
    JSON.stringify(silent.slice(0, 60)),
  )
  await phone.evalJs('delete window.__elato.bus.send')
  let back = ''
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    back = await host.evalJs('document.querySelector("#players").textContent')
    if (/p2 — Mika/.test(back)) break
  }
  check(
    'P2P drop: the phone re-signals → a new peer on the dashboard (p2 — Mika)',
    /p2 — Mika/.test(back) && !/p1 —/.test(back),
    JSON.stringify(back.slice(0, 80)),
  )

  // --- host reload: the room code is remembered (sessionStorage) → same room ---
  // Tab reload: the old host socket drops (the server tells the phone
  // leave), the new tab reads the CODE from sessionStorage and joins the
  // SAME room; the phone re-signals within ~2 s and comes back as a new
  // peer (p1 — Mika; the playerId counter starts over on a fresh page).
  const codeBefore = await host.evalJs('document.querySelector("#roomCode").textContent')
  await host.send('Page.reload')
  let codeAfter = ''
  for (let i = 0; i < 100; i++) {
    await sleep(300)
    if ((await host.evalJs('typeof window.__elato')) !== 'object') continue
    codeAfter = await host.evalJs('document.querySelector("#roomCode").textContent')
    if (codeAfter === codeBefore) break
  }
  check('host reload: same room code (remembered per tab)', codeAfter === codeBefore, `${codeBefore} → ${codeAfter}`)
  let rejoined = ''
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    rejoined = await host.evalJs('document.querySelector("#players").textContent')
    if (/p1 — Mika/.test(rejoined)) break
  }
  check(
    'host reload: the phone returns to the same room on its own (p1 — Mika)',
    /p1 — Mika/.test(rejoined) && !/p2 —/.test(rejoined),
    JSON.stringify(rejoined.slice(0, 80)),
  )

  // --- phone reload: the remembered name + instrument survive, reconnect as a new peer ---
  // The reload drops the P2P connection (new sid on the fresh page) — the
  // host must clean up the old peer and accept the new one; the name and
  // the instrument choice come back from localStorage.
  await phone.evalJs(`(function () {
    const el = document.querySelector('#name')
    el.value = 'Pera'
    el.dispatchEvent(new Event('change'))
    document.querySelector('#back').click()
    document.querySelector('.picker-card[data-instrument="drums"]').click()
  })()`)
  let renamed2 = ''
  for (let i = 0; i < 20; i++) {
    await sleep(300)
    renamed2 = await host.evalJs('document.querySelector("#players").textContent')
    if (/p1 — Pera/.test(renamed2)) break
  }
  check('phone reload setup: rename reached the dashboard (p1 — Pera)', /p1 — Pera/.test(renamed2), JSON.stringify(renamed2.slice(0, 80)))
  await phone.send('Page.reload')
  for (let i = 0; i < 100; i++) {
    await sleep(300)
    if ((await phone.evalJs('typeof window.__elato')) === 'object') break
  }
  let reloaded = ''
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    reloaded = await host.evalJs('document.querySelector("#players").textContent')
    if (/p2 — Pera/.test(reloaded)) break
  }
  check(
    'phone reload: back as a new peer with the remembered name (p2 — Pera)',
    /p2 — Pera/.test(reloaded) && !/p1 —/.test(reloaded),
    JSON.stringify(reloaded.slice(0, 80)),
  )
  const keptInstrument = await phone.evalJs(`(() => ({
    id: window.__elato.instrument,
    picker: document.querySelector('.picker') !== null,
    back: document.querySelector('#back') !== null,
  }))()`)
  check(
    'phone reload: the remembered instrument comes back (drums, no picker)',
    keptInstrument.id === 'drums' && keptInstrument.picker === false && keptInstrument.back === true,
    JSON.stringify(keptInstrument),
  )

  // --- bye: the phone disappears → the host removes the player and releases voices ---
  phone.chrome.kill('SIGKILL')
  let gone = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    gone = await host.evalJs('document.querySelector("#players").textContent')
    if (gone.includes('(nobody yet)')) break
  }
  check('phone drop: the host got bye, player removed', gone.includes('(nobody yet)'), JSON.stringify(gone.slice(0, 60)))

  // --- no room code in the URL: the status must name the problem ---
  // Without a #CODE there is nothing to connect to — the status must say
  // so (the old build claimed "connection lost", but it never connected)
  // and must never reach "connected".
  const noHash = await openPage(`${BASE}/play`, CDP_BASE + 2)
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

  host.chrome.kill('SIGKILL')
} finally {
  vite.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
