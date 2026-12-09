// Host tab (faza 2+3): audio motor + instrumentacija.
// - note poruke → engine (polifoni sinti, jedan glas po note id-u)
// - ping → pong sa t0/t1 (Date.now(), ista epoha kao telefon) → Cristianov
//   ofset po igraču; svaka poruka sa t daje one-way delay uzorak
// - dashboard renderuje na 250 ms (ne na svaku poruku)

import { Bus } from '../shared/bus'
import type { HostBus } from './hub'
import type { AnyMsg, ToHostMsg } from '../shared/protocol'
import { Engine } from './engine.ts'
import { Dashboard } from './dashboard.ts'
import { Metronome } from './metronome.ts'
import { tapError } from './tap.ts'
import qrcode from 'qrcode-generator'

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!

const statusEl = $('#status')
const logEl = $('#log')
const audioBtn = $<HTMLButtonElement>('#audioBtn')
const metroBtn = $<HTMLButtonElement>('#metroBtn')

const engine = new Engine()
// hub se dopunjuje posle `new Bus` (dashboard mora postojati pre bus
// callback-a, a getStats linija u dashboardu treba hub — krug se prekida
// sa ovim slotom)
let hubSlot: HostBus | null = null
const dashboard = new Dashboard($('#players'), $('#audioState'), () => ({
  voices: engine.activeVoiceCount(),
  ctx: engine.ctxState,
  latencyMs: engine.outputLatencyMs,
}), (id) => {
  const s = hubSlot?.stats(id)
  if (!s) return null
  return `rtc: ice ${s.ice}  ·  rtt ${s.rttMs === null ? '—' : s.rttMs.toFixed(1) + ' ms'}  ·  poruke ${s.sent}↑/${s.received}↓`
})

function log(msg: unknown): void {
  const line = `${new Date().toLocaleTimeString()} ${JSON.stringify(msg)}\n`
  logEl.textContent = line + logEl.textContent
  if (logEl.textContent.length > 20000) logEl.textContent = logEl.textContent.slice(0, 10000)
}

/** Vreme događaja sa telefona (t) prebačeno na host sat, ili null bez ofseta. */
function onHostClock(playerId: string, t: number): number | null {
  const p = dashboard.get(playerId)
  return p && p.offset.ready ? t + p.offset.offset : null
}

/** Jednostruka kašnjenje poruke sa t: t_recv − (t + ofset). */
function oneWayDelay(playerId: string, t: number): number | null {
  const h = onHostClock(playerId, t)
  return h === null ? null : Date.now() - h
}

/** Poslednji note off po `${playerId}/${noteId}` — telefonov sat t iz poruke
 *  i monatona sekvenca seq (tačan redosled i kad sat skoči unazad ili kad
 *  brz tap ima isti ms za on i off). Pokriva trku kanala: off (ctrl) može
 *  da stigne pre on-a (events). */
const lastOff = new Map<string, { seq?: number; t: number }>()

/** poslednja potvrda da je prst i dalje DOLE po `${playerId}/${noteId}` —
 *  telefon je potvrđuje u svakom ping-u (held lista, 150 ms). Glas bez
 *  potvrde duže od HELD_TIMEOUT_MS je zaglavljen (off se izgubio bilo
 *  kojim putanjom: transport, mid-reconnect drop, reorder) → host ga
 *  sam pušta. Prst koji stvarno drži notu (drone) se potvrđuje stalno. */
const heldSince = new Map<string, number>()
const HELD_TIMEOUT_MS = 2000

/** Revizije ponašanja hosta — prikazuje se u #log pri startu da se tačno
 *  zna koji kod radi na tabu (stari tabovi u dev-u nastavljaju da vrte
 *  stari bundle posle izmena koda dok se ne reloaduju). */
const REV = 'r6: note off→ctrl · tombstone (t/seq) · held sweep · soba u sessionStorage'

// Metronom (faza 4): klikovi se šeduluju kroz lookahead prozor motora;
// beat0WallMs/intervalMs služe za grešku tapa na zidnom satu.
const metronome = new Metronome({
  getAudioNowMs: () => (engine.ensure()?.currentTime ?? 0) * 1000,
  getWallNowMs: () => Date.now(),
  onBeat: (audioMs, accent) => engine.click(audioMs / 1000, accent),
})
engine.onScheduleWindow = (from, to) => metronome.scheduleWindow(from, to)

const bus = new Bus(
  true,
  (raw: AnyMsg) => {
    const msg = raw as ToHostMsg
    switch (msg.type) {
      case 'hello': {
        const p = dashboard.upsert(msg.playerId, msg.name)
        // hello nosi t, pa daje prvi delay uzorak čim ofset postoji
        p.delay.push(oneWayDelay(msg.playerId, msg.t))
        break
      }
      case 'bye': {
        dashboard.remove(msg.playerId)
        engine.releaseAll(msg.playerId)
        for (const k of lastOff.keys()) {
          if (k.startsWith(`${msg.playerId}/`)) lastOff.delete(k)
        }
        for (const k of heldSince.keys()) {
          if (k.startsWith(`${msg.playerId}/`)) heldSince.delete(k)
        }
        break
      }
      case 'ping': {
        const p = dashboard.get(msg.playerId)
        if (p) {
          p.pings++
          const t0 = Date.now()
          const t1 = Date.now()
          bus.send({ type: 'pong', playerId: msg.playerId, t0, t1 })
          p.offset.observe(msg.t, t0, t1)
          p.delay.push(oneWayDelay(msg.playerId, msg.t))
        }
        // held heartbeat: potvrdi držane note i operi zaglavljene glasove
        if (Array.isArray(msg.held)) {
          const now = Date.now()
          for (const id of msg.held) {
            heldSince.set(`${msg.playerId}/${String(id)}`, now)
          }
          for (const id of engine.activeIds(msg.playerId)) {
            const since = heldSince.get(`${msg.playerId}/${id}`) ?? now
            if (now - since > HELD_TIMEOUT_MS) {
              // off se izgubio (bilo kojom putanjom) — telefon kaže da
              // nota nije dole, pa glas puštamo sami
              heldSince.delete(`${msg.playerId}/${id}`)
              engine.noteOff(msg.playerId, id)
              log(`${msg.playerId}/${id}: off nije stigao — sam puštam glas (held > ${HELD_TIMEOUT_MS} ms)`)
            }
          }
        }
        break
      }
      case 'note': {
        const p = dashboard.get(msg.playerId)
        p?.delay.push(oneWayDelay(msg.playerId, msg.t))
        // tap-test (faza 4): svaki note-on dok metronom radi je tap;
        // greška = trenutak prsta (na host satu) − najbliži beat.
        if (msg.on && p && metronome.running) {
          const tapWall = onHostClock(msg.playerId, msg.t)
          if (tapWall !== null) {
            p.taps.push(tapError(tapWall, metronome.beat0WallMs, metronome.intervalMs))
          }
        }
        if (msg.on) {
          if (msg.x === undefined || msg.y === undefined) break
          // trka kanala: note on ide preko events (neuređen kanal), a off
          // preko ctrl — off može da STIGNE PRE on-a (brz tap). Bez ovog
          // pokrivnog: off uradi noteOff na nepostojeći glas (no-op), pa
          // zakasneli on upali glas koji niko više ne gasi — ton zauvek.
          // Poređenje: seq kad ga obje strane nose (monoton, ne zavisi od
          // sata ni od ms rezolucije), inače t. <= : jednakost/off dobija
          // prednost — najgore je ignorisan on (rupa u zvuku), nikad
          // zaglavljen ton.
          const last = lastOff.get(`${msg.playerId}/${msg.id}`)
          const stale =
            last !== undefined &&
            (typeof msg.seq === 'number' && typeof last.seq === 'number'
              ? msg.seq <= last.seq
              : msg.t <= last.t)
          if (stale) break
          heldSince.set(`${msg.playerId}/${msg.id}`, Date.now()) // seed grace
          if (engine.hasVoice(msg.playerId, msg.id)) {
            engine.noteMove(msg.playerId, msg.id, msg.x, msg.y) // prst se povlači — glajd
          } else {
            engine.noteOn(msg.playerId, msg.id, msg.x, msg.y) // novi prst — novi glas
          }
        } else {
          lastOff.set(`${msg.playerId}/${msg.id}`, { seq: msg.seq, t: msg.t })
          heldSince.delete(`${msg.playerId}/${msg.id}`)
          engine.noteOff(msg.playerId, msg.id)
        }
        break
      }
      default:
        log(msg)
    }
  },
  (up) => {
    statusEl.textContent = up ? 'povezan (host)' : 'veza prekinuta — pokušavam ponovo…'
  },
)

// Zvuk se budi prvim klikom na host tabu (browser autoplay politika);
// dalje note poruke svejedno pokušavaju resume.
const unlock = () => {
  engine.resume().then(
    () => {
      audioBtn.textContent = 'zvuk: uključen'
      audioBtn.disabled = true
    },
    () => {
      audioBtn.textContent = 'zvuk: nije uspelo — klik opet'
    },
  )
}
audioBtn.addEventListener('click', unlock)
document.addEventListener('pointerdown', () => engine.resume(), { once: true })

// Metronom prekidač: 4/4 na 100 BPM (PLAN.md); zvuk mora biti budan,
// pa prvo resume pa tek onda start (beat-i počinju od trenutka uključenja).
metroBtn.addEventListener('click', () => {
  engine.resume().then(() => {
    if (metronome.running) metronome.stop()
    else metronome.start()
    metroBtn.textContent = metronome.running
      ? 'metronom: 100 BPM — uključen'
      : 'metronom: isključen'
  })
})

bus.connect()

// --- soba: kod + QR (faza 2) ---
const hub = bus.hub!
hubSlot = hub
hub.setLog((line) => log(line))
$('#roomCode').textContent = hub.roomCode
$('#joinUrl').textContent = hub.joinUrl
const qr = qrcode(0, 'M')
qr.addData(hub.joinUrl)
qr.make()
$('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 1, scalable: true })
$('#qr svg')?.setAttribute('style', 'width:120px;height:120px;background:#fff;padding:4px;border-radius:6px')

// Dashboard osvežavanje: 4×/s je dovoljno za ljudsko oko na ovim brojevima.
setInterval(() => dashboard.render(), 250)
dashboard.render()

// Koja revizija hosta radi na ovom tabu (debug — vidi REV gore).
log(REV)

// Ručka za e2e testove (headless pristup stanju motora i statistike).
export const __elato = { engine, dashboard, bus, hub, metronome }
;(window as unknown as { __elato?: typeof __elato }).__elato = __elato
