// Host tab: audio host + instrument registry + instrumentation.
// - hello records the player's instrument; note/bye/held-heartbeat
//   actions route to that instrument's engine
// - note messages → engine (polyphonic synth, one voice per note id)
// - ping → pong with t0/t1 (Date.now(), same epoch as the phone) →
//   Cristian's clock offset per player; every message with t yields a
//   one-way delay sample
// - dashboard renders at 250 ms (not on every message)

import { Bus } from '../shared/bus'
import { isLoopback } from '../shared/joinUrl'
import { keepScreenAwake } from '../shared/wakeLock'
import type { HostBus } from './hub'
import type { AnyMsg, ToHostMsg } from '../shared/protocol'
import { DEFAULT_INSTRUMENT, isInstrumentId, type InstrumentId } from '../shared/instruments'
import { AudioHost } from './audio.ts'
import { createInstruments, newerParam, type InstrumentEngine } from './instruments.ts'
import { Pedal, confirmPedalOwner, loadPedalState, storePedalState } from './pedal.ts'
import { PedalPanel } from './pedalPanel.ts'
import { channelGain } from './mix.ts'
import { clampBpm, loadStoredBpm, storeBpm, Transport } from './transport.ts'
import { Dashboard } from './dashboard.ts'
import { Visualizer } from './visualizer.ts'
import qrcode from 'qrcode-generator'

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!

const statusEl = $('#status')
const logEl = $('#log')
const bpmVal = $('#bpmVal')

// sessionStorage guarded like the room code (hub.ts): a RELOAD keeps this
// tab's tempo and pedal state, a NEW tab starts fresh.
let sessionStore: Storage | null = null
try {
  sessionStore = sessionStorage
} catch {
  sessionStore = null
}

const audio = new AudioHost()
const transport = new Transport()
// restore the BPM before any phone re-links — phones get the grid in the
// transport message on hello
{
  const storedBpm = loadStoredBpm(sessionStore)
  if (storedBpm !== null) {
    transport.setBpm(storedBpm)
    bpmVal.textContent = String(storedBpm)
  }
}
const instruments = createInstruments(audio, transport)
// the pedal engine is registered under 'pedal' in createInstruments — the
// concrete type is needed here for the state (the mirror + the owner push)
const pedal = instruments.get('pedal') as Pedal
// host-owned state, restored before any phone re-links (the hello push
// reads pedal.state) — same path as a host-side knob turn
{
  const storedPedal = loadPedalState(sessionStore)
  if (storedPedal !== null) {
    pedal.setParam('host', { type: 'param', id: 'pedal', values: storedPedal, t: Date.now() })
  }
}
new Visualizer(document.querySelector<HTMLCanvasElement>('#visualizer')!, () => audio.analyserNode())
/** PlayerId → instrument declared in hello (routing key for note messages). */
const playerInstrument = new Map<string, InstrumentId>()

/** The pedal is exclusive: the first player whose hello declares it owns
 *  it; the hub consults this BEFORE echoing the instrument in welcome (the
 *  phone honors the answer), and the hello case below runs the same
 *  idempotent decision for routing. Freed by the owner's bye or by the
 *  owner switching to another instrument. */
let pedalOwner: string | null = null

const decideInstrument = (playerId: string, incoming: InstrumentId): InstrumentId => {
  const d = confirmPedalOwner(pedalOwner, playerId, incoming)
  pedalOwner = d.owner
  return d.instrument
}

/** The HOST owns the pedal state: push it to the owner phone — on every
 *  link-up (with hello) and after every HOST-side knob turn, so the phone's
 *  knobs follow (the phone's own turns are not echoed back per event). */
const pushPedalState = (playerId: string): void => {
  bus.send({ type: 'pedal', values: { ...pedal.state }, t: Date.now(), playerId })
}

// Host-side mute/solo (no protocol change — the phones are not told): a
// muted player keeps playing into a 0-gain channel, so the voice lifecycle
// and the held watchdog are untouched. Solo is exclusive: at most one
// soloed player, and mute wins over solo.
const muted = new Set<string>()
const soloed = new Set<string>()

/** Pushes the mix decision into every known player's channel gain. The
 *  AudioHost remembers a gain even for a channel that does not exist yet,
 *  so a channel is never born audible against the current state. */
function applyMix(): void {
  for (const id of dashboard.playerIds) {
    audio.setChannelGain(id, channelGain(id, muted, soloed))
  }
}

// the hub is attached after `new Bus` (the dashboard must exist before the
// bus callbacks, but its getStats line needs the hub — the cycle is broken
// with this slot)
let hubSlot: HostBus | null = null
const dashboard = new Dashboard($('#players'), $('#audioState'), () => ({
  voices: instruments.totalActiveVoices(),
  ctx: audio.ctxState,
  latencyMs: audio.outputLatencyMs,
}), (id) => {
  const s = hubSlot?.stats(id)
  if (!s) return null
  return `rtc: ice ${s.ice}  ·  rtt ${s.rttMs === null ? '—' : s.rttMs.toFixed(1) + ' ms'}  ·  msgs ${s.sent}↑/${s.received}↓`
}, (id) => instruments.get('drums').loopView?.(id) ?? null, (id) => audio.playerAnalyser(id), {
  state: (id) => ({ muted: muted.has(id), soloed: soloed.has(id) }),
  toggleMute: (id) => {
    if (muted.has(id)) muted.delete(id)
    else muted.add(id)
    applyMix()
    dashboard.render()
  },
  // exclusive: soloing one player unsolos the other; clicking Solo on the
  // soloed player clears the solo
  toggleSolo: (id) => {
    if (soloed.has(id)) soloed.clear()
    else {
      soloed.clear()
      soloed.add(id)
    }
    applyMix()
    dashboard.render()
  },
}, (id) => hubSlot?.stats(id)?.ice === 'failed')

function log(msg: unknown): void {
  const line = `${new Date().toLocaleTimeString()} ${JSON.stringify(msg)}\n`
  logEl.textContent = line + logEl.textContent
  if (logEl.textContent.length > 20000) logEl.textContent = logEl.textContent.slice(0, 10000)
}

/** Engine of the player's instrument — notes routed before hello (or with
 *  an unknown id) land on the default instrument instead of being dropped. */
function engineFor(playerId: string): InstrumentEngine {
  return instruments.get(playerInstrument.get(playerId))
}

/** Event time from the phone (t) mapped onto the host clock, or null without an offset. */
function onHostClock(playerId: string, t: number): number | null {
  const p = dashboard.get(playerId)
  return p && p.offset.ready ? t + p.offset.offset : null
}

/** One-way message delay for t: t_recv − (t + offset). */
function oneWayDelay(playerId: string, t: number): number | null {
  const h = onHostClock(playerId, t)
  return h === null ? null : Date.now() - h
}

/** Last note off per `${playerId}/${noteId}` — the phone's t from the
 *  message and the monotonic seq (correct ordering even when the clock
 *  jumps back or a fast tap shares the same ms for on and off). Covers the
 *  channel race: an off (ctrl) can arrive before its on (events). */
const lastOff = new Map<string, { seq?: number; t: number }>()

/** Latest applied param per `${playerId}/${paramId}` — latest-wins across
 *  the two channels: live updates race on events, the commit rides ctrl;
 *  a delayed move after the commit must not overwrite it (newerParam). */
const lastParam = new Map<string, { seq?: number; t: number }>()

/** Last confirmation that the finger is still DOWN for `${playerId}/${noteId}` —
 *  the phone confirms it in every ping (held list, 150 ms). A voice
 *  unconfirmed for longer than HELD_TIMEOUT_MS is stuck (the off was lost
 *  somewhere: transport, mid-reconnect drop, reorder) → the host releases
 *  it itself. A finger actually holding a note (drone) keeps confirming. */
const heldSince = new Map<string, number>()
const HELD_TIMEOUT_MS = 2000

const bus = new Bus(
  true,
  (raw: AnyMsg) => {
    const msg = raw as ToHostMsg
    switch (msg.type) {
      case 'hello': {
        const declared = isInstrumentId(msg.instrument) ? msg.instrument : DEFAULT_INSTRUMENT
        const instrument = decideInstrument(msg.playerId, declared)
        playerInstrument.set(msg.playerId, instrument)
        const p = dashboard.upsert(msg.playerId, msg.name, instrument)
        // a player joining while someone is soloed starts silent — the
        // gain is remembered for the channel their first note creates
        applyMix()
        // the phone reconstructs the tempo grid locally from this sample
        // (+ its own Cristian offset) and never asks again — recording
        // and loop UI run entirely on the phone. outMs aligns its
        // playhead with the audible output.
        const t = Date.now()
        bus.send({
          type: 'transport',
          bpm: transport.bpmValue,
          t,
          step: transport.stepAt(t),
          outMs: outMs(),
          playerId: msg.playerId,
        })
        // the pedal phone's snapshot is empty by design — the host owns
        // the state, so the host re-declares it on every link-up
        if (instrument === 'pedal') pushPedalState(msg.playerId)
        pedalPanel.render() // ownership may have changed — never wait for the poll tick
        // hello carries t, giving the first delay sample once an offset exists
        p.delay.push(oneWayDelay(msg.playerId, msg.t))
        break
      }
      case 'bye': {
        dashboard.remove(msg.playerId)
        // every engine, not just the current one: a recorded loop keeps
        // playing while the player is on another instrument, so a bye
        // routed through engineFor would leave it running forever
        instruments.releasePlayer(msg.playerId)
        playerInstrument.delete(msg.playerId)
        if (pedalOwner === msg.playerId) {
          pedalOwner = null
          pedalPanel.render()
        }
        muted.delete(msg.playerId)
        soloed.delete(msg.playerId)
        audio.dropChannel(msg.playerId)
        for (const k of lastOff.keys()) {
          if (k.startsWith(`${msg.playerId}/`)) lastOff.delete(k)
        }
        for (const k of lastParam.keys()) {
          if (k.startsWith(`${msg.playerId}/`)) lastParam.delete(k)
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
        // held heartbeat: confirm held notes and release stuck voices
        if (Array.isArray(msg.held)) {
          const engine = engineFor(msg.playerId)
          const now = Date.now()
          for (const id of msg.held) {
            heldSince.set(`${msg.playerId}/${String(id)}`, now)
          }
          for (const id of engine.activeIds(msg.playerId)) {
            const since = heldSince.get(`${msg.playerId}/${id}`) ?? now
            if (now - since > HELD_TIMEOUT_MS) {
              // the off was lost (any path) — the phone says the note is
              // not held, so release the voice ourselves
              heldSince.delete(`${msg.playerId}/${id}`)
              engine.noteOff(msg.playerId, id)
              log(`${msg.playerId}/${id}: off never arrived — releasing the voice myself (held > ${HELD_TIMEOUT_MS} ms)`)
            }
          }
        }
        break
      }
      case 'note': {
        const p = dashboard.get(msg.playerId)
        p?.delay.push(oneWayDelay(msg.playerId, msg.t))
        const engine = engineFor(msg.playerId)
        if (msg.on) {
          if (msg.x === undefined || msg.y === undefined) break
          // channel race: note on goes over events (unordered), off over
          // ctrl — an off can ARRIVE BEFORE its on (fast tap). Without
          // this guard: the off noteOffs a non-existent voice (no-op),
          // then the late on starts a voice nobody ever stops — a stuck
          // tone. Comparison: seq when both sides carry it (monotonic,
          // independent of clock and ms resolution), otherwise t.
          // <=: a tie favors the off — an ignored on (hole in the sound)
          // is the worst case, never a stuck tone.
          const last = lastOff.get(`${msg.playerId}/${msg.id}`)
          const stale =
            last !== undefined &&
            (typeof msg.seq === 'number' && typeof last.seq === 'number'
              ? msg.seq <= last.seq
              : msg.t <= last.t)
          if (stale) break
          heldSince.set(`${msg.playerId}/${msg.id}`, Date.now()) // grace seed
          if (engine.hasVoice(msg.playerId, msg.id)) {
            engine.noteMove(msg.playerId, msg.id, msg.x, msg.y) // finger dragging — glide
          } else {
            engine.noteOn(msg.playerId, msg.id, msg.x, msg.y) // new finger — new voice
          }
        } else {
          lastOff.set(`${msg.playerId}/${msg.id}`, { seq: msg.seq, t: msg.t })
          heldSince.delete(`${msg.playerId}/${msg.id}`)
          engine.noteOff(msg.playerId, msg.id)
        }
        break
      }
      case 'param': {
        const p = dashboard.get(msg.playerId)
        p?.delay.push(oneWayDelay(msg.playerId, msg.t))
        const engine = engineFor(msg.playerId)
        if (!engine.setParam) break
        const key = `${msg.playerId}/${msg.id}`
        if (!newerParam({ seq: msg.seq, t: msg.t }, lastParam.get(key))) break
        lastParam.set(key, { seq: msg.seq, t: msg.t })
        engine.setParam(msg.playerId, msg)
        break
      }
      case 'drumloop': {
        const p = dashboard.get(msg.playerId)
        p?.delay.push(oneWayDelay(msg.playerId, msg.t))
        // rides the ordered ctrl channel — last message wins by arrival
        engineFor(msg.playerId).setLoop?.(msg.playerId, msg)
        break
      }
      case 'bassloop': {
        const p = dashboard.get(msg.playerId)
        p?.delay.push(oneWayDelay(msg.playerId, msg.t))
        // rides the ordered ctrl channel — last message wins by arrival
        engineFor(msg.playerId).setLoop?.(msg.playerId, msg)
        break
      }
      case 'shakeloop':
      case 'gateloop': {
        const p = dashboard.get(msg.playerId)
        p?.delay.push(oneWayDelay(msg.playerId, msg.t))
        // rides the ordered ctrl channel — last message wins by arrival
        engineFor(msg.playerId).setLoop?.(msg.playerId, msg)
        break
      }
      default:
        log(msg)
    }
  },
  (up) => {
    statusEl.textContent = up ? 'connected (host)' : 'connection lost — reconnecting…'
  },
)
// the hub consults the veto on every hello — BEFORE echoing welcome (the
// answer must match the routing below; set before connect, a phone may be
// waiting in the room from before a host reload)
bus.hub!.confirmInstrument = decideInstrument

// Host-side pedal mirror + controls: rendered on every state change and
// ownership change (the 250 ms poll below is only the safety net); a host
// turn is applied as a virtual player's param and pushed to the owner phone.
const pedalPanel = new PedalPanel(
  $('#pedal'),
  () => {
    if (pedalOwner === null) return null
    const p = dashboard.get(pedalOwner)
    return p ? { id: p.id, name: p.name } : null
  },
  () => pedal.state,
  (id, v) => {
    pedal.setParam('host', { type: 'param', id: 'pedal', values: { [id]: v }, t: Date.now() })
    if (pedalOwner !== null) pushPedalState(pedalOwner)
  },
)
// onChange fires after every state change (phone param or host turn) — the
// mirror refreshes and the stored copy stays in step
pedal.onChange = () => {
  pedalPanel.render()
  storePedalState(sessionStore, pedal.state)
}

// Audio unlocks on the first user gesture anywhere in the page (browser
// autoplay policy — any tap, touch or keypress counts); note messages
// still create the context lazily (AudioHost.ensure). #startOverlay tells
// the user the same thing: it covers the page while the context is
// suspended and lifts on the first gesture — or right away when the
// context runs already (a browser/flag that does not block audio).
const startEl = $('#startOverlay')
const hideStart = () => startEl.remove()
void audio.resume().then(() => {
  if (audio.ctxState === 'running') hideStart()
})
for (const ev of ['pointerdown', 'keydown', 'touchstart', 'click'] as const) {
  document.addEventListener(
    ev,
    () => {
      void audio.resume()
      hideStart()
    },
    { once: true },
  )
}

// The host screen must stay on: a display sleep silences the whole jam.
keepScreenAwake()

/** Host audio output latency (ms, 0 when the browser does not report it)
 *  — broadcast with the grid so the phone playhead shows what is
 *  audible, not what is scheduled. */
const outMs = () => {
  const v = audio.outputLatencyMs
  return Number.isFinite(v) ? v : 0
}

// Shared tempo: one BPM for the whole jam. The broadcast carries the
// whole grid (bpm + a [t, step] sample) — the phones re-anchor locally
// and the running loops keep their musical positions on the host.
const nudgeBpm = (delta: number): void => {
  const v = clampBpm(transport.bpmValue + delta)
  bpmVal.textContent = String(v)
  const t = Date.now()
  transport.setBpm(v)
  storeBpm(sessionStore, v)
  bus.send({ type: 'transport', bpm: v, t, step: transport.stepAt(t), outMs: outMs() })
}
$('#bpmUp').addEventListener('click', () => nudgeBpm(5))
$('#bpmDown').addEventListener('click', () => nudgeBpm(-5))

bus.connect()

// --- room: code + QR ---
const hub = bus.hub!
hubSlot = hub
hub.setLog((line) => log(line))
$('#roomCode').textContent = hub.roomCode
$('#joinUrl').textContent = hub.joinUrl
if (isLoopback(hub.joinUrl)) {
  log('phones cannot reach localhost — open this page via your LAN IP instead')
}
const qr = qrcode(0, 'M')
qr.addData(hub.joinUrl)
qr.make()
$('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 1, scalable: true })
$('#qr svg')?.setAttribute('style', 'width:176px;height:176px;background:#fff;padding:8px;border-radius:10px')

// Dashboard refresh: 4x per second is enough for the human eye here.
setInterval(() => {
  dashboard.render()
  pedalPanel.render()
}, 250)
dashboard.render()
pedalPanel.render()

// Handle for e2e tests (headless access to engine state and stats).
export const __elato = { audio, instruments, dashboard, bus, hub }
;(window as unknown as { __elato?: typeof __elato }).__elato = __elato
