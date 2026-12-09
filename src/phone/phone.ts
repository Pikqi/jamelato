// Faza 1, telefon: cio ekran je XY pad.
// hello + prvi ping na povezivanje, heartbeat ping na ~150 ms (drži WiFi
// radio budnim — glavna protivmera power-save spike-ovima), vibracija na
// svaki dodir kao lokalni acknowledge.

import { Bus } from '../shared/bus'
import { Pad } from './pad'
import type { AnyMsg, NoteMsg } from '../shared/protocol'

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!

const statusEl = $('#status')
const heldEl = $('#held')
const logEl = $('#log')
const nameEl = $<HTMLInputElement>('#name')
const padEl = $('#pad')

function log(dir: string, msg: unknown): void {
  const line = `${new Date().toLocaleTimeString()} ${dir} ${JSON.stringify(msg)}\n`
  logEl.textContent = line + logEl.textContent
  if (logEl.textContent.length > 4000) logEl.textContent = logEl.textContent.slice(0, 2000)
}

const bus = new Bus(
  false,
  (msg: AnyMsg) => {
    if (msg.type === 'pong') {
      // ne u log (plavi ga); brojač za debug/faza 3
      ;(window as unknown as { __pongs?: number }).__pongs =
        ((window as unknown as { __pongs?: number }).__pongs ?? 0) + 1
      return
    }
    log('←', msg)
  },
  (up) => {
    statusEl.textContent = up ? 'povezan' : 'veza prekinuta — pokušavam ponovo…'
  },
)

bus.onOpen = () => {
  bus.send({ type: 'hello', name: nameEl.value, t: Date.now() })
  bus.send({ type: 'ping', t: Date.now() })
}
bus.connect()

// Heartbeat ping na ~150 ms: drži WiFi radio budnim (glavna protivmera
// power-save spike-ovima) i nosi listu držanih nota (held) — host po
// njoj sam leči glas čiji off se izgubi bilo kojim putanjom.
// Držane note se prikazuju i na ekranu (debug): ako ovde ostane notov
// broj > 0 posle podizanja prsta, telefon nije registrovao release event.
setInterval(() => {
  const ids = pad.activeIds()
  bus.send({ type: 'ping', t: Date.now(), held: ids })
  heldEl.textContent = `držane note: ${ids.length}${ids.length > 0 ? ` (${ids.join(', ')})` : ''}`
}, 150)

const pad = new Pad({
  send: (note: NoteMsg) => {
    bus.send(note)
    log('→', note)
  },
  vibrate: () => {
    navigator.vibrate?.(10)
  },
})

function norm(e: PointerEvent): { x: number; y: number } {
  const r = padEl.getBoundingClientRect()
  return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }
}

padEl.addEventListener('pointerdown', (e) => {
  e.preventDefault()
  try {
    padEl.setPointerCapture(e.pointerId)
  } catch {
    // pointer već otišao — nebitno
  }
  const { x, y } = norm(e)
  pad.down(e.pointerId, x, y)
})

padEl.addEventListener('pointermove', (e) => {
  if (!pad.isActive(e.pointerId)) return
  const { x, y } = norm(e)
  pad.move(e.pointerId, x, y)
})

const release = (e: PointerEvent) => pad.up(e.pointerId)
window.addEventListener('pointerup', release)
window.addEventListener('pointercancel', release)

// Tap-test prekidač (faza 4): cio ekran postaje jedan taster —
// down/up šalje note on/off par, move se ignoriše (u pad-u).
const tapBtn = $<HTMLButtonElement>('#tapBtn')
tapBtn.addEventListener('click', () => {
  const on = pad.toggleTapMode()
  tapBtn.textContent = on ? 'tap test: uključen' : 'tap test: isključen'
  tapBtn.classList.toggle('on', on)
})

// Ručka za e2e testove (headless pristup stanju pada).
export const __elato = { pad, bus }
;(window as unknown as { __elato?: typeof __elato }).__elato = __elato
