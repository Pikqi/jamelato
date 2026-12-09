// E2E test WebRTC transporte (faza 2/3): dva headless Chromium-a — jedan
// otvori /host (hub u tabu), drugi /play#KOD — i proverava celu putanju:
// signalizacija → offer/answer/ICE → data channel-i → hello/welcome →
// note/ping/pong → getStats instrumentacija → bye kad telefon nestane.
//
// Assertion-i čitaju RENDEROVANI DOM host stranice (dashboard, audio state),
// ne interne objekte — to je i poenta e2e: ono što korisnik vidi.
// Telefon se assertuje preko window.__pongs brojača (iz phone.ts).
//
// Samostalan: diže signaling.ts (:3001) i vite (:5173). Portovi moraju biti
// slobodni (nema prethodnih servera/chromium-a na :9222/:9223).
// Pokretanje: node test/e2e-rtc.mjs  (ili CHROME=… za drugi binary)

import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = 'http://localhost:5173'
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
  [3001, 'signalizacija'],
  [5173, 'vite'],
  [9222, 'CDP hosta'],
  [9223, 'CDP telefona'],
]) {
  if (!(await portFree(port))) {
    console.log(
      `FAIL  port ${port} (${name}) je zauzet — ubij prethodne servere/chromium pre pokretanja`,
    )
    process.exit(1)
  }
}

// --- serveri ---
const sig = spawn(process.execPath, ['--experimental-strip-types', 'signaling.ts'], {
  stdio: ['ignore', 'ignore', 'inherit'],
})
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', '5173', '--strictPort'], {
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
  console.log('FAIL  vite se nije digao na :5173')
  sig.kill('SIGKILL')
  vite.kill('SIGKILL')
  process.exit(1)
}

// --- CDP helper: spawn sa about:blank, pa sami navigiramo i čekamo modul ---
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
  for (let i = 0; i < 100; i++) {
    if ((await evalJs('typeof window.__elato')) === 'object') break
    await sleep(200)
  }
  return { chrome, evalJs, send }
}

try {
  // --- host tab ---
  const host = await openPage(`${BASE}/host`, 9222)
  const room = await host.evalJs('document.querySelector("#roomCode").textContent')
  check('host: prikazan kod sobe (4 znaka)', /^[A-Z0-9]{4}$/.test(String(room)), String(room))
  const joinUrl = await host.evalJs('document.querySelector("#joinUrl").textContent')
  check('host: join URL sa #hash-om', String(joinUrl).endsWith(`#${room}`), String(joinUrl))
  check('host: QR nacrtan', (await host.evalJs('document.querySelector("#qr svg") !== null')) === true)

  // --- telefon ---
  const phone = await openPage(`${BASE}/play#${room}`, 9223)

  // hello: red u dashboardu (renderovan DOM, osvežava se na 250 ms)
  let hostDom = ''
  for (let i = 0; i < 60; i++) {
    await sleep(300)
    hostDom = await host.evalJs('document.querySelector("#players").textContent')
    if (hostDom.includes('Mika')) break
  }
  check('host ← hello: telefon na dashboardu sa imenom Mika', hostDom.includes('Mika'), JSON.stringify(hostDom.slice(0, 80)))
  check('playerId dodeljen u hub-u (p1 — Mika)', /p1 — Mika/.test(hostDom), JSON.stringify(hostDom.slice(0, 80)))

  // welcome stigao telefonu (ctrl kanal, oba smera)
  const sawWelcome = await phone.evalJs('/welcome/.test(document.querySelector("#log").textContent)')
  check('telefon ← welcome (playerId kroz ctrl kanal)', sawWelcome === true)

  // ping/pong → Cristianov ofset + one-way delay u dashboardu
  let delayLine = ''
  for (let i = 0; i < 60; i++) {
    await sleep(300)
    hostDom = await host.evalJs('document.querySelector("#players").textContent')
    const m = hostDom.match(/one-way delay \(n=(\d+)\)/)
    if (m && Number(m[1]) > 5) {
      delayLine = m[0]
      break
    }
  }
  check('ping/pong na ctrl: one-way delay statistika živi (n>5)', delayLine !== '', JSON.stringify(hostDom.slice(0, 120)))
  check(
    'Cristianov ofset izmeren (rtt/ofset u redu)',
    /rtt: \d+ ms, ofset: [-\d.]+ ms/.test(hostDom),
    JSON.stringify(hostDom.slice(0, 120)),
  )

  // pong rutiran nazad
  let pongs = 0
  for (let i = 0; i < 30; i++) {
    pongs = await phone.evalJs('window.__pongs ?? 0')
    if (pongs >= 1) break
    await sleep(300)
  }
  check(`telefon prima pong nazad (window.__pongs=${pongs})`, pongs >= 1)

  // --- faza 3: rtc getStats linija (RTT + brojači poruka po kanalima) ---
  let rtcOk = false
  for (let i = 0; i < 20; i++) {
    hostDom = await host.evalJs('document.querySelector("#players").textContent')
    if (/rtc: ice connected\s+·\s+rtt [\d.—]+ ms\s+·\s+poruke \d+↑\/\d+↓/.test(hostDom)) {
      rtcOk = true
      break
    }
    await sleep(500)
  }
  const rtcLine = (hostDom.match(/rtc: [^\n]*/) ?? [''])[0]
  check('getStats na hostu: rtt + poruke po kanalima prikazani', rtcOk, JSON.stringify(rtcLine))

  // --- touch → note → glas u engine-u (kroz events kanal) ---
  await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 100, y: 300 }] })
  await sleep(400)
  const audioHold = await host.evalJs('document.querySelector("#audioState").textContent')
  check('note on: aktivan glas u engine-u (audio state)', /aktivni glasovi: [1-9]/.test(audioHold), JSON.stringify(audioHold))
  await phone.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 250, y: 450 }] })
  await sleep(300)
  await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(400)
  const audioRel = await host.evalJs('document.querySelector("#audioState").textContent')
  check('note off: glas pušten (0 aktivnih)', /aktivni glasovi: 0/.test(audioRel), JSON.stringify(audioRel))

  // --- trka kanala (brz tap): off stigne PRE on-a → ton ne sme da se zaglavi ---
  // note on ide preko events (neuređen), off preko ctrl (reliable) — nezavisni
  // SCTP tokovi, pa kod brzog tapa off može da prestigne on. Host mora na
  // kraju par off+on za isti note id imati 0 aktivnih glasova, redosled bilo koji.
  await phone.evalJs(`(() => {
    const t0 = Date.now()
    window.__elato.bus.send({ type: 'note', id: 'race', on: false, t: t0 + 2 })
    window.__elato.bus.send({ type: 'note', id: 'race', on: true, x: 0.5, y: 0.5, t: t0 })
  })()`)
  await sleep(800)
  const raceState = await host.evalJs('document.querySelector("#audioState").textContent')
  check(
    'trka kanala: off pre on-a → bez zaglavljenog tona (0 aktivnih)',
    /aktivni glasovi: 0/.test(raceState),
    JSON.stringify(raceState),
  )

  // --- held heartbeat: off koji NIKAD ne stigne → host sam pušta ton (~2 s) ---
  // "izgubljen off": note on pođe direktno sa bus-a (nije u pad-u), pa ga
  // held lista u pingovima nikad ne potvrdi — host mora sam da pusti glas.
  await phone.evalJs('window.__elato.bus.send({ type: "note", id: "ghost", on: true, x: 0.3, y: 0.3, t: Date.now() })')
  await sleep(400)
  const ghostOn = await host.evalJs('document.querySelector("#audioState").textContent')
  check('held heartbeat: glas gore (off nije stigao)', /aktivni glasovi: 1/.test(ghostOn), JSON.stringify(ghostOn))
  let healed = ''
  for (let i = 0; i < 20; i++) {
    await sleep(500)
    healed = await host.evalJs('document.querySelector("#audioState").textContent')
    if (/aktivni glasovi: 0/.test(healed)) break
  }
  check(
    'held heartbeat: izgubljen off → host sam pušta glas (≤ ~2.5 s)',
    /aktivni glasovi: 0/.test(healed),
    JSON.stringify(healed),
  )

  // --- held heartbeat: prst stvarno drži notu 3 s → glas NE SME da se pusti ---
  await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 100, y: 300 }] })
  await sleep(300)
  const heldOn = await phone.evalJs('document.querySelector("#held").textContent')
  check('telefon: indikator držanih nota vidi prst dole', /držane note: 1/.test(heldOn), JSON.stringify(heldOn))
  await sleep(2700)
  const droneState = await host.evalJs('document.querySelector("#audioState").textContent')
  check(
    'held heartbeat: drone (prst dole 3 s) i dalje svira',
    /aktivni glasovi: 1/.test(droneState),
    JSON.stringify(droneState),
  )
  await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(400)
  const heldOff = await phone.evalJs('document.querySelector("#held").textContent')
  check('telefon: indikator držanih nota prazan posle touchEnd', /držane note: 0/.test(heldOff), JSON.stringify(heldOff))
  const droneOff = await host.evalJs('document.querySelector("#audioState").textContent')
  check('drone: touchEnd → glas pušten', /aktivni glasovi: 0/.test(droneOff), JSON.stringify(droneOff))

  // --- M5 reconnect proba: pad SAMO signalizacije dok P2P živi ---
  // Telefonu se ubija signalizacioni WS; P2P kanali ostaju. Host mora da
  // prepozna isti sid kad se telefon tiho javi ponovo (~2 s) — NE pravi
  // duplog peer-a, samo preusmeri rutiranje.
  const pongsBefore = await phone.evalJs('window.__pongs ?? 0')
  await phone.evalJs('window.__elato.bus.killSignal()')
  let dedupDom = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    const hostLog = await host.evalJs('document.querySelector("#log").textContent')
    dedupDom = await host.evalJs('document.querySelector("#players").textContent')
    if (hostLog.includes('ponovo kroz signalizaciju') && /p1 — Mika/.test(dedupDom)) break
  }
  const hostLogDedup = await host.evalJs('document.querySelector("#log").textContent')
  check(
    'pad signalizacije: dedup po sid — host ne pravi duplog peer-a (p1 ostaje)',
    hostLogDedup.includes('ponovo kroz signalizaciju') &&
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
    'pad signalizacije: P2P veza neoštećena (pong protok se nastavlja)',
    pongsAfter >= pongsBefore + 3,
    `pongs ${pongsBefore} → ${pongsAfter}`,
  )

  // --- M5 watchdog proba: heartbeat zaćuti → oba watchdog-a (3 s) ---
  // Heartbeat se utišava (bus.send mute) — ni host ni telefon ne dobijaju
  // poruke; oba watchdog-a (3 s tišine) prekidaju vezu: host javlja bye,
  // telefon teardown-uje PC i ide ponovo kroz signalizaciju (novi peer).
  await phone.evalJs('window.__elato.bus.send = function(){}')
  let silent = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    silent = await host.evalJs('document.querySelector("#players").textContent')
    if (silent.includes('(još niko)')) break
  }
  check(
    'watchdog: 3 s tišine → host prekida vezu (bye, dashboard prazan)',
    silent.includes('(još niko)'),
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
    'pad P2P veze: telefon re-signališe → novi peer na dashboardu (p2 — Mika)',
    /p2 — Mika/.test(back) && !/p1 —/.test(back),
    JSON.stringify(back.slice(0, 80)),
  )

  // --- host reload: kod sobe se pamti (sessionStorage) → ista soba ---
  // Reload taba: stari host socket pada (server javlja telefonom leave),
  // novi tab čita KOD iz sessionStorage i javlja se ISTOJ sobi; telefon
  // re-signališe kroz ~2 s i vraća se kao novi peer (p1 — Mika; brojač
  // playerId-a kreće iz početka na svežoj stranici).
  const codeBefore = await host.evalJs('document.querySelector("#roomCode").textContent')
  await host.send('Page.reload')
  let codeAfter = ''
  for (let i = 0; i < 100; i++) {
    await sleep(300)
    if ((await host.evalJs('typeof window.__elato')) !== 'object') continue
    codeAfter = await host.evalJs('document.querySelector("#roomCode").textContent')
    if (codeAfter === codeBefore) break
  }
  check('host reload: isti kod sobe (pamti se po tab-u)', codeAfter === codeBefore, `${codeBefore} → ${codeAfter}`)
  let rejoined = ''
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    rejoined = await host.evalJs('document.querySelector("#players").textContent')
    if (/p1 — Mika/.test(rejoined)) break
  }
  check(
    'host reload: telefon se sam vraća u istu sobu (p1 — Mika)',
    /p1 — Mika/.test(rejoined) && !/p2 —/.test(rejoined),
    JSON.stringify(rejoined.slice(0, 80)),
  )

  // --- bye: telefon nestane → host skida igrača i gasi glasove ---
  phone.chrome.kill('SIGKILL')
  let gone = ''
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    gone = await host.evalJs('document.querySelector("#players").textContent')
    if (gone.includes('(još niko)')) break
  }
  check('pad telefona: host dobio bye, igrač uklonjen', gone.includes('(još niko)'), JSON.stringify(gone.slice(0, 60)))

  host.chrome.kill('SIGKILL')
} finally {
  sig.kill('SIGKILL')
  vite.kill('SIGKILL')
}

console.log(fail.length === 0 ? `\nPASS ${pass}/${pass}` : `\nFAIL: ${fail.join('; ')} (prošlo ${pass})`)
process.exit(fail.length === 0 ? 0 : 1)
