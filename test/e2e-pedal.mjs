// E2E test of the pedal instrument: one headless Chromium as the host,
// two as phones (?instrument=pedal). Checks the full path: hello with the
// pedal id → the exclusive-owner welcome echo → the pedal section on the
// host page mirrors the owner's knob turns, the host's own turns are
// pushed back to the owner phone, and a second phone asking for the pedal
// is switched to the default instrument by the welcome.
//
// Standalone: starts vite itself (signaling rides its server on /sig).
// Ports are configurable via env so parallel worktrees do not fight over
// the defaults: HTTP_PORT (default 5173, vite), CDP_BASE (default
// 9222; one debug port per browser, +1 each). Ports must be free.
// Assertions read the rendered DOM.
// Run: node test/e2e-pedal.mjs  (CHROME=… for a different binary)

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
  [CDP_BASE + 1, 'phone1 CDP'],
  [CDP_BASE + 2, 'phone2 CDP'],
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

/** Poll any page until the expression returns the expected value. */
async function pollJs(page, expr, expected, timeoutMs) {
  const t0 = Date.now()
  let v = null
  while (Date.now() - t0 < timeoutMs) {
    v = await page.evalJs(expr)
    if (v === expected) return v
    await sleep(200)
  }
  return v
}

/** Poll a selector's textContent on a page until it matches the regex. */
async function pollText(page, sel, re, timeoutMs) {
  const t0 = Date.now()
  let v = ''
  while (Date.now() - t0 < timeoutMs) {
    v = await page.evalJs(`document.querySelector('${sel}').textContent`)
    if (re.test(v)) return v
    await sleep(200)
  }
  return v
}

try {
  // --- host tab (autoplay: the FX chain builds an AudioContext on the
  // first param — a suspended context must not block node values) ---
  const host = await openPage(`${BASE}/host`, CDP_BASE, true)
  const room = await host.evalJs('document.querySelector("#roomCode").textContent')
  check('host: room code shown', /^[A-Z0-9]{6}$/.test(String(room)), String(room))

  let pedalDom = await host.evalJs('document.querySelector("#pedal").textContent')
  check(
    'host: pedal section renders the knobs, free',
    /pedal: free/.test(pedalDom) && /Drive/.test(pedalDom) && /Bypass/.test(pedalDom),
    JSON.stringify(pedalDom.slice(0, 80)),
  )

  // --- phone1: the pedal owner ---
  const phone1 = await openPage(`${BASE}/play?instrument=pedal#${room}`, CDP_BASE + 1, false)
  check('phone1: ?instrument=pedal preselects the pedal', (await phone1.evalJs('window.__elato.instrument')) === 'pedal')
  await phone1.evalJs(`(function () {
    const el = document.querySelector('#name')
    el.value = 'Mika'
    el.dispatchEvent(new Event('change'))
  })()`)

  let playersDom = ''
  for (let i = 0; i < 60; i++) {
    await sleep(300)
    playersDom = await host.evalJs('document.querySelector("#players").textContent')
    if (/p1 — Mika · Pedal/.test(playersDom)) break
  }
  check('host ← hello: p1 — Mika · Pedal on the dashboard', /p1 — Mika · Pedal/.test(playersDom), JSON.stringify(playersDom.slice(0, 80)))
  let ownerLine = await pollJs(host, 'document.querySelector("#pedal .pedal-owner").textContent', 'pedal: p1 — Mika', 8000)
  check('host: pedal section shows the owner (p1 — Mika)', ownerLine === 'pedal: p1 — Mika', JSON.stringify(String(ownerLine)))

  // --- phone1 turns a knob (vertical drag) → the host mirror follows ---
  const knob = await phone1.evalJs(`(() => {
    const r = document.querySelector('[data-knob="drive"]').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })()`)
  await phone1.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [knob] })
  await sleep(150)
  await phone1.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: knob.x, y: knob.y - 300 }] })
  await sleep(150)
  await phone1.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(400)
  const phoneVal = await phone1.evalJs('document.querySelector(\'[data-knob="drive"] .pedal-val\').textContent')
  check('phone1: knob drag → value shown on the phone (100%)', phoneVal === '100%', JSON.stringify(String(phoneVal)))
  pedalDom = await pollText(host, '#pedal', /Drive:\s*100%/, 6000)
  check(
    'host: pedal mirror shows the owner’s Drive at 100%',
    /Drive:\s*100%/.test(pedalDom),
    JSON.stringify(pedalDom),
  )

  // --- a HORIZONTAL drag turns the knob too (either axis works) ---
  const delayKnob = await phone1.evalJs(`(() => {
    const r = document.querySelector('[data-knob="delay"]').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })()`)
  await phone1.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [delayKnob] })
  await sleep(150)
  await phone1.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: delayKnob.x + 300, y: delayKnob.y }] })
  await sleep(150)
  await phone1.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(400)
  const delayVal = await phone1.evalJs('document.querySelector(\'[data-knob="delay"] .pedal-val\').textContent')
  check('phone1: horizontal drag turns the knob (Delay 100%)', delayVal === '100%', JSON.stringify(String(delayVal)))
  const mirrorDelay = await pollJs(host, 'document.querySelector(\'#pedal .pedal-v[data-knob="delay"]\')?.textContent', '100%', 6000)
  check('host: the mirror follows the horizontal drag (Delay 100%)', mirrorDelay === '100%', JSON.stringify(String(mirrorDelay)))

  // --- a stepped knob (delay Time) snaps to a tempo division ---
  const timeKnob = await phone1.evalJs(`(() => {
    const r = document.querySelector('[data-knob="time"]').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })()`)
  await phone1.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [timeKnob] })
  await sleep(150)
  await phone1.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: timeKnob.x, y: timeKnob.y - 300 }] })
  await sleep(150)
  await phone1.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(400)
  const timeVal = await phone1.evalJs('document.querySelector(\'[data-knob="time"] .pedal-val\').textContent')
  check('phone1: the Time knob snaps to a division (1/2)', timeVal === '1/2', JSON.stringify(String(timeVal)))
  const mirrorTime = await pollJs(host, 'document.querySelector(\'#pedal .pedal-v[data-knob="time"]\')?.textContent', '1/2', 6000)
  check('host: the mirror shows the synced Time (1/2)', mirrorTime === '1/2', JSON.stringify(String(mirrorTime)))

  // --- the host turns a knob → the owner phone follows (state push) ---
  await host.evalJs(`(function () {
    const input = document.querySelector('#pedal input[data-knob="tone"]')
    input.value = '4000'
    input.dispatchEvent(new Event('input'))
  })()`)
  const phoneTone = await pollJs(phone1, 'document.querySelector(\'[data-knob="tone"] .pedal-val\').textContent', '4.0 kHz', 8000)
  check('phone1: host knob turn pushed to the phone (Tone 4.0 kHz)', phoneTone === '4.0 kHz', JSON.stringify(String(phoneTone)))
  const hostTone = await host.evalJs('document.querySelector(\'#pedal .pedal-v[data-knob="tone"]\')?.textContent')
  check('host: its own Tone turn is in the mirror (4.0 kHz)', hostTone === '4.0 kHz', JSON.stringify(String(hostTone)))

  // --- the bypass footswitch (phone1) → host mirror shows it bypassed ---
  await phone1.evalJs('document.querySelector(\'[data-knob="bypass"]\').click()')
  const bypassLine = await pollJs(host, '(() => document.querySelector("#pedal").textContent.includes("bypassed"))()', true, 8000)
  check('host: Bypass footswitch on the phone shows in the mirror (bypassed)', bypassLine === true)

  // --- phone2 asks for the pedal → welcome switches it to the pad ---
  const phone2 = await openPage(`${BASE}/play?instrument=pedal#${room}`, CDP_BASE + 2, false)
  await phone2.evalJs(`(function () {
    const el = document.querySelector('#name')
    el.value = 'Pera'
    el.dispatchEvent(new Event('change'))
  })()`)
  const p2Instrument = await pollJs(phone2, 'window.__elato.instrument', 'pad', 10000)
  check('phone2: welcome forces the default instrument (pad)', p2Instrument === 'pad', JSON.stringify(String(p2Instrument)))
  const p2Note = await phone2.evalJs('document.querySelector("#note").textContent')
  check('phone2: status line explains the switch', /pedal taken — playing XY pad/.test(String(p2Note)), JSON.stringify(String(p2Note)))
  // re-picking clears the note line — so the picker check comes last
  await phone2.evalJs(`(function () {
    document.querySelector('#back').click()
    const current = document.querySelector('.picker-card.picker-current')
    window.__p2Current = current ? current.dataset.instrument : null
    document.querySelector('.picker-card[data-instrument="pad"]').click()
  })()`)
  const p2Current = await phone2.evalJs('window.__p2Current')
  check('phone2: the picker marks the confirmed instrument (pad)', p2Current === 'pad', JSON.stringify(String(p2Current)))
  playersDom = ''
  for (let i = 0; i < 60; i++) {
    await sleep(300)
    playersDom = await host.evalJs('document.querySelector("#players").textContent')
    if (/p2 — Pera · XY pad/.test(playersDom)) break
  }
  check('host: p2 — Pera · XY pad (confirmed, not the requested pedal)', /p2 — Pera · XY pad/.test(playersDom), JSON.stringify(playersDom.slice(0, 120)))
  const ownerStill = await host.evalJs('document.querySelector("#pedal .pedal-owner").textContent')
  check('host: the pedal owner did not change (still p1 — Mika)', ownerStill === 'pedal: p1 — Mika', JSON.stringify(String(ownerStill)))

  // --- the owner drops → the pedal becomes free again ---
  phone1.chrome.kill('SIGKILL')
  const freed = await pollJs(host, 'document.querySelector("#pedal .pedal-owner").textContent', 'pedal: free', 10000)
  check('owner bye: the pedal is free again (pedal: free)', freed === 'pedal: free', JSON.stringify(String(freed)))

  phone2.chrome.kill('SIGKILL')
  host.chrome.kill('SIGKILL')
} finally {
  vite.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (${pass} passed)`)
process.exit(fail.length === 0 ? 0 : 1)
