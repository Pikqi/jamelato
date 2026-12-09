// Phone-side instruments. An instrument = pure logic (no DOM, testable
// from node — see pad.ts) + a `mount` that wires pointer events on a root
// element into that logic and returns the live instance for the heartbeat
// (activeIds) plus a teardown for in-session switches. phone.ts only picks
// one and feeds it the bus — adding an instrument means: new module + one
// entry in `phoneInstruments`.

import type { BassLoopMsg, ClientMsg, DrumLoopMsg, NoteMsg, ParamMsg } from '../shared/protocol'
import type { InstrumentId } from '../shared/instruments'
import { BASS_KEY_LABELS } from '../shared/bass'
import { Pad } from './pad'
import { DrumPads, DRUM_LABELS, type DrumCache, type DrumPhase, type TransportInfo } from './drums'
import { Bass, type BassCache, type BassPhase } from './bass'
import { mountPedal } from './pedal.ts'

export interface InstrumentIO {
  send: (msg: NoteMsg | ParamMsg | DrumLoopMsg | BassLoopMsg) => void
  /** Local acknowledge — vibration, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
  /** Page-level monotonic seq, shared by every instrument instance of this
   *  page load — never resets, even across instrument switches (the host's
   *  lastOff tombstone would drop a new note as stale after a reset). */
  nextSeq?: () => number
  /** Latest transport broadcast (host → phone: bpm + grid sample) — live
   *  object; the drums looper reconstructs the grid locally from it. */
  transport?: TransportInfo
  /** Host−phone clock offset in ms (Cristian, from ping/pong). */
  offset?: () => number
}

/** What mount returns: the live instrument plus the wiring teardown for an
 *  in-session switch (phone.ts dropdown). */
export interface MountedHandle {
  instance: MountedInstrument
  /** Remove every DOM listener mount added — a listener left behind keeps
   *  firing into the discarded instance (double note-ons, ghost offs). */
  destroy(): void
}

/** What mount returns: the heartbeat source (held note ids), plus an
 *  optional state snapshot for reconnects. */
export interface MountedInstrument {
  /** Ids of the currently held notes — goes into the ping heartbeat (the
   *  host uses it to know a voice must stop playing without confirmation). */
  activeIds(): string[]
  /** Stateful instruments (pedals, mixers): the full current state as
   *  messages to re-send on every link-up, so a silent reconnect (or a
   *  host reload) restores the settings instead of leaving the host at
   *  stale values. Fresh seq on every call — a cached old message would
   *  be dropped as stale by the host. Commit messages (reliable channel)
   *  are the right shape here. */
  snapshot?(): ClientMsg[]
  /** Host-owned state push (the pedal): apply the host's authoritative
   *  values — a stateful instrument whose state the HOST owns must not
   *  re-declare it in snapshot(); the host pushes instead. */
  applyRemote?(values: Record<string, number>): void
}

export interface PhoneInstrument {
  id: InstrumentId
  /** Wire the instrument's UI onto the root element (the whole screen). */
  mount(root: HTMLElement, io: InstrumentIO): MountedHandle
}

/** XY pad: the whole screen, one pointer (finger) = one note id. */
const padInstrument: PhoneInstrument = {
  id: 'pad',
  mount(root, io) {
    const pad = new Pad(io)
    const norm = (e: PointerEvent): { x: number; y: number } => {
      const r = root.getBoundingClientRect()
      return {
        x: (e.clientX - r.left) / r.width,
        y: (e.clientY - r.top) / r.height,
      }
    }
    const down = (e: PointerEvent) => {
      e.preventDefault()
      try {
        root.setPointerCapture(e.pointerId)
      } catch {
        // pointer already gone — irrelevant
      }
      const { x, y } = norm(e)
      pad.down(e.pointerId, x, y)
    }
    const move = (e: PointerEvent) => {
      if (!pad.isActive(e.pointerId)) return
      const { x, y } = norm(e)
      pad.move(e.pointerId, x, y)
    }
    const release = (e: PointerEvent) => pad.up(e.pointerId)
    root.addEventListener('pointerdown', down)
    root.addEventListener('pointermove', move)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    return {
      instance: pad,
      destroy() {
        root.removeEventListener('pointerdown', down)
        root.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', release)
        window.removeEventListener('pointercancel', release)
      },
    }
  },
}

/** Drum machine: a grid of one-shot pads (free play) + the looper
 *  controls (bars / REC / LOOP / CLEAR) + a live timeline of the
 *  recording. Everything looper-related is computed locally against the
 *  shared grid (reconstructed from the transport broadcast + the
 *  Cristian offset): REC answers instantly, the preview blocks and
 *  the playhead never wait for the host — the host only receives the
 *  finished pattern (drumloop) and plays it back. The pattern survives
 *  an instrument switch through a page-level cache (the host keeps
 *  playing the loop meanwhile). */
const DRUMS_CACHE_KEY = 'elato-drums-cache'

const drumsCache: { state: DrumCache | null } = { state: loadDrumsCache() }

/** The pattern cache also survives a page RELOAD: the reloaded phone
 *  reconnects as a new peer and its snapshot re-declares the loop —
 *  the host resumes it without the player losing the take. localStorage
 *  (not sessionStorage — it proved unreliable across reloads in
 *  headless chromium). startStep is a grid step of the host's session,
 *  so this only lines up while the host tab stays alive. */

function loadDrumsCache(): DrumCache | null {
  try {
    const raw = localStorage.getItem(DRUMS_CACHE_KEY)
    if (raw === null) return null
    const c = JSON.parse(raw) as DrumCache
    return Array.isArray(c.pattern) ? c : null
  } catch {
    return null
  }
}

function saveDrumsCache(cache: DrumCache): void {
  try {
    localStorage.setItem(DRUMS_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // storage unavailable — the pattern just won't survive a reload
  }
}

const drumsInstrument: PhoneInstrument = {
  id: 'drums',
  mount(root, io) {
    const pads = new DrumPads(io, drumsCache.state ?? undefined)

    const style = document.createElement('style')
    style.textContent = `
      .drums { position: absolute; inset: 0; display: flex; flex-direction: column;
        padding-top: 56px; z-index: 1; }
      .drum-controls { display: flex; gap: 8px; padding: 8px 12px; }
      .drum-controls button, .drum-controls select {
        background: #222; color: #eee; border: 1px solid #444; border-radius: 8px;
        padding: 10px 14px; font-size: 14px; }
      .drum-controls button.rec-on { background: #c33; color: #fff; }
      .drum-controls button.loop-on { background: #2a5; color: #111; }
      .drum-timeline { padding: 0 12px; }
      .drum-track { position: relative; height: 104px; background: #161616;
        border: 1px solid #333; border-radius: 8px; overflow: hidden; }
      .drum-hit { position: absolute; border-radius: 2px; }
      .drum-beat { position: absolute; top: 0; bottom: 0; width: 1px;
        background: #262626; }
      .drum-barline { position: absolute; top: 0; bottom: 0; width: 2px;
        background: #3a3a3a; }
      .drum-line { position: absolute; top: 0; bottom: 0; width: 2px;
        background: #fff; z-index: 2; display: none; }
      .drum-phase { font-size: 12px; color: #8cf; padding: 4px 2px; min-height: 20px; }
      .drum-countdown { position: absolute; top: 50%; left: 50%;
        transform: translate(-50%, -50%); font-size: 96px; font-weight: bold;
        color: #fff; z-index: 3; display: none; pointer-events: none;
        font-variant-numeric: tabular-nums; text-shadow: 0 2px 16px rgba(0,0,0,0.8); }
      .drum-grid { flex: 1; display: grid; grid-template-columns: repeat(4, 1fr);
        grid-auto-rows: 1fr; gap: 6px; padding: 0 12px 12px; }
      .drum-pad { background: #1e1e1e; border: 1px solid #333; border-radius: 10px;
        display: flex; align-items: center; justify-content: center; text-align: center;
        font-size: 13px; color: #bbb; touch-action: none; user-select: none;
        -webkit-user-select: none; }
      .drum-pad.hit { background: #3a5; color: #111; }
    `
    document.head.append(style)

    const ui = document.createElement('div')
    ui.className = 'drums'

    const controls = document.createElement('div')
    controls.className = 'drum-controls'
    const barsSel = document.createElement('select')
    barsSel.className = 'drum-bars'
    for (const b of [1, 2, 4]) {
      const opt = document.createElement('option')
      opt.value = String(b)
      opt.textContent = b === 1 ? '1 bar' : `${b} bars`
      barsSel.append(opt)
    }
    barsSel.value = String(pads.bars)
    const recBtn = document.createElement('button')
    recBtn.className = 'drum-rec'
    const loopBtn = document.createElement('button')
    loopBtn.className = 'drum-loop'
    const clearBtn = document.createElement('button')
    clearBtn.className = 'drum-clear'
    clearBtn.textContent = 'CLEAR'
    controls.append(barsSel, recBtn, loopBtn, clearBtn)

    // live timeline: 8 lanes (one per drum), hit blocks as they are
    // recorded, playhead sweeping the window — host truth via drumsstate
    const timeline = document.createElement('div')
    timeline.className = 'drum-timeline'
    const track = document.createElement('div')
    track.className = 'drum-track'
    const line = document.createElement('div')
    line.className = 'drum-line'
    track.append(line)
    const phaseEl = document.createElement('div')
    phaseEl.className = 'drum-phase'
    phaseEl.textContent = 'nothing recorded'
    timeline.append(track, phaseEl)

    const grid = document.createElement('div')
    grid.className = 'drum-grid'
    const padEls: HTMLElement[] = []
    DRUM_LABELS.forEach((label, i) => {
      const pad = document.createElement('div')
      pad.className = 'drum-pad'
      pad.textContent = label
      pad.dataset.drum = String(i)
      grid.append(pad)
      padEls.push(pad)
    })
    // big seconds until the recording window opens — wait phase only;
    // pointer-events: none so free play keeps working under it
    const countdownEl = document.createElement('div')
    countdownEl.className = 'drum-countdown'
    ui.append(controls, timeline, grid, countdownEl)
    root.append(ui)

    const PHASE_TEXT: Record<DrumPhase, string> = {
      idle: 'nothing recorded',
      wait: 'waiting for the bar…',
      rec: 'RECORDING — play!',
      loop: 'LOOP',
      hold: 'recorded — press LOOP',
    }
    let blocksSig = '' // rebuild the hit blocks only when they change

    const render = () => {
      recBtn.textContent = pads.phase === 'wait' || pads.phase === 'rec' ? 'RECORDING…' : 'REC'
      recBtn.classList.toggle('rec-on', pads.phase === 'wait' || pads.phase === 'rec')
      loopBtn.textContent = pads.loopOn ? 'LOOP ●' : 'LOOP'
      loopBtn.classList.toggle('loop-on', pads.loopOn)
      phaseEl.textContent = PHASE_TEXT[pads.phase]
    }

    const rebuildBlocks = (sig: string) => {
      blocksSig = sig
      for (const el of [...track.querySelectorAll('.drum-hit, .drum-beat, .drum-barline')]) {
        el.remove()
      }
      const bars = pads.patternBars
      const steps = bars * 16
      for (let b = 1; b < bars; b++) {
        const el = document.createElement('div')
        el.className = 'drum-barline'
        el.style.left = `${(b / bars) * 100}%`
        track.append(el)
      }
      for (let b = 1; b < steps; b++) {
        if (b % 16 === 0) continue // bar lines are stronger
        const el = document.createElement('div')
        el.className = 'drum-beat'
        el.style.left = `${(b / steps) * 100}%`
        track.append(el)
      }
      for (const [step, drum] of pads.patternHits()) {
        const el = document.createElement('div')
        el.className = 'drum-hit'
        el.style.left = `calc(${(step / steps) * 100}% + 1px)`
        el.style.width = `calc(${100 / steps}% - 2px)`
        el.style.top = `${(drum / DRUM_LABELS.length) * 100 + 4}%`
        el.style.height = `${100 / DRUM_LABELS.length - 8}%`
        el.style.background = `hsl(${drum * 45}, 60%, 55%)`
        track.append(el)
      }
    }

    // The local clock: phase transitions, the playhead, the blocks and
    // the pattern cache all run on this timer — nothing asks the host.
    // The cache write goes through syncCache (reload persistence).
    let cacheSig = '' // touch sessionStorage only when the cache changes
    const syncCache = () => {
      drumsCache.state = pads.cache()
      const raw = JSON.stringify(drumsCache.state)
      if (raw !== cacheSig) {
        cacheSig = raw
        saveDrumsCache(drumsCache.state as DrumCache)
      }
    }
    const lineTimer = setInterval(() => {
      pads.advance()
      syncCache()
      render()
      const hits = pads.patternHits()
      const sig = `${pads.phase}:${pads.patternBars}:${hits.length}`
      if (sig !== blocksSig) rebuildBlocks(sig)
      const pos = pads.pos()
      if (pos >= 0) {
        line.style.display = 'block'
        line.style.left = `${pos * 100}%`
      } else {
        line.style.display = 'none'
      }
      const cd = pads.countdownSec()
      if (cd === null) {
        countdownEl.style.display = 'none'
      } else {
        countdownEl.style.display = 'block'
        countdownEl.textContent = cd.toFixed(2)
      }
    }, 50)

    const down = (e: PointerEvent) => {
      const el = (e.target as HTMLElement | null)?.closest('.drum-pad')
      if (!el) return
      e.preventDefault()
      const drum = Number((el as HTMLElement).dataset.drum)
      pads.hit(e.pointerId, drum)
      el.classList.add('hit')
    }
    const up = (e: PointerEvent) => {
      const d = pads.drumOf(e.pointerId)
      pads.lift(e.pointerId)
      if (d !== null) padEls[d].classList.remove('hit')
    }
    // Every state change also writes the cache synchronously — the 50 ms
    // timer sync can be throttled by the browser, and the cache must not
    // miss the last user action before a reload.
    const onRec = () => {
      if (pads.phase === 'wait' || pads.phase === 'rec') pads.cancelRec()
      else pads.startRec()
      syncCache()
      render()
    }
    const onLoop = () => {
      pads.setLoop(!pads.loopOn)
      syncCache()
      render()
    }
    const onClear = () => {
      pads.clear()
      syncCache()
      render()
    }
    const onBars = () => {
      pads.setBars(Number(barsSel.value))
    }

    grid.addEventListener('pointerdown', down)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    recBtn.addEventListener('click', onRec)
    loopBtn.addEventListener('click', onLoop)
    clearBtn.addEventListener('click', onClear)
    barsSel.addEventListener('change', onBars)
    render()

    return {
      instance: pads,
      destroy() {
        clearInterval(lineTimer)
        syncCache()
        grid.removeEventListener('pointerdown', down)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        recBtn.removeEventListener('click', onRec)
        loopBtn.removeEventListener('click', onLoop)
        clearBtn.removeEventListener('click', onClear)
        barsSel.removeEventListener('change', onBars)
        style.remove()
        ui.remove()
      },
    }
  },
}

/** Bass line looper: a strip of pentatonic keys (free play = mono synth
 *  notes on the host) + the same REC/LOOP/CLEAR looper as the drums. The
 *  timeline shows note blocks whose WIDTH is the gate length (the lift is
 *  quantized too). Everything looper-related is computed locally against
 *  the shared grid; the host only receives the finished line (bassloop).
 *  The pattern survives switches and reloads through the same localStorage
 *  cache pattern as the drums. */
const BASS_CACHE_KEY = 'elato-bass-cache'

const bassCache: { state: BassCache | null } = { state: loadBassCache() }

function loadBassCache(): BassCache | null {
  try {
    const raw = localStorage.getItem(BASS_CACHE_KEY)
    if (raw === null) return null
    const c = JSON.parse(raw) as BassCache
    return Array.isArray(c.pattern) ? c : null
  } catch {
    return null
  }
}

function saveBassCache(cache: BassCache): void {
  try {
    localStorage.setItem(BASS_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // storage unavailable — the line just won't survive a reload
  }
}

const bassInstrument: PhoneInstrument = {
  id: 'bass',
  mount(root, io) {
    const bass = new Bass(io, bassCache.state ?? undefined)

    const style = document.createElement('style')
    style.textContent = `
      .bass { position: absolute; inset: 0; display: flex; flex-direction: column;
        padding-top: 56px; z-index: 1; }
      .bass-controls { display: flex; gap: 8px; padding: 8px 12px; }
      .bass-controls button, .bass-controls select {
        background: #222; color: #eee; border: 1px solid #444; border-radius: 8px;
        padding: 10px 14px; font-size: 14px; }
      .bass-controls button.rec-on { background: #c33; color: #fff; }
      .bass-controls button.loop-on { background: #2a5; color: #111; }
      .bass-timeline { padding: 0 12px; }
      .bass-track { position: relative; height: 56px; background: #161616;
        border: 1px solid #333; border-radius: 8px; overflow: hidden; }
      .bass-note { position: absolute; top: 8px; bottom: 8px; border-radius: 3px;
        background: #d84; }
      .bass-beat { position: absolute; top: 0; bottom: 0; width: 1px;
        background: #262626; }
      .bass-barline { position: absolute; top: 0; bottom: 0; width: 2px;
        background: #3a3a3a; }
      .bass-line { position: absolute; top: 0; bottom: 0; width: 2px;
        background: #fff; z-index: 2; display: none; }
      .bass-phase { font-size: 12px; color: #8cf; padding: 4px 2px; min-height: 20px; }
      .bass-countdown { position: absolute; top: 50%; left: 50%;
        transform: translate(-50%, -50%); font-size: 96px; font-weight: bold;
        color: #fff; z-index: 3; display: none; pointer-events: none;
        font-variant-numeric: tabular-nums; text-shadow: 0 2px 16px rgba(0,0,0,0.8); }
      .bass-keys { flex: 1; display: grid; grid-template-columns: repeat(5, 1fr);
        grid-auto-rows: 1fr; gap: 6px; padding: 0 12px 12px; }
      .bass-key { background: #1e1e1e; border: 1px solid #333; border-radius: 10px;
        display: flex; align-items: center; justify-content: center;
        font-size: 15px; color: #bbb; touch-action: none; user-select: none;
        -webkit-user-select: none; }
      .bass-key.hit { background: #d84; color: #111; }
    `
    document.head.append(style)

    const ui = document.createElement('div')
    ui.className = 'bass'

    const controls = document.createElement('div')
    controls.className = 'bass-controls'
    const barsSel = document.createElement('select')
    barsSel.className = 'bass-bars'
    for (const b of [1, 2, 4]) {
      const opt = document.createElement('option')
      opt.value = String(b)
      opt.textContent = b === 1 ? '1 bar' : `${b} bars`
      barsSel.append(opt)
    }
    barsSel.value = String(bass.bars)
    const recBtn = document.createElement('button')
    recBtn.className = 'bass-rec'
    const loopBtn = document.createElement('button')
    loopBtn.className = 'bass-loop'
    const clearBtn = document.createElement('button')
    clearBtn.className = 'bass-clear'
    clearBtn.textContent = 'CLEAR'
    controls.append(barsSel, recBtn, loopBtn, clearBtn)

    const timeline = document.createElement('div')
    timeline.className = 'bass-timeline'
    const track = document.createElement('div')
    track.className = 'bass-track'
    const line = document.createElement('div')
    line.className = 'bass-line'
    track.append(line)
    const phaseEl = document.createElement('div')
    phaseEl.className = 'bass-phase'
    phaseEl.textContent = 'nothing recorded'
    timeline.append(track, phaseEl)

    // keyboard: high octave on the top row, low on the bottom (E1 at the
    // lower left — the natural playing position for a thumb)
    const keys = document.createElement('div')
    keys.className = 'bass-keys'
    const keyEls: HTMLElement[] = []
    const order = [...Array(BASS_KEY_LABELS.length).keys()]
    for (const i of [...order.slice(5), ...order.slice(0, 5)]) {
      const key = document.createElement('div')
      key.className = 'bass-key'
      key.textContent = BASS_KEY_LABELS[i]
      key.dataset.pitch = String(i)
      keys.append(key)
      keyEls[i] = key
    }
    const countdownEl = document.createElement('div')
    countdownEl.className = 'bass-countdown'
    ui.append(controls, timeline, keys, countdownEl)
    root.append(ui)

    const PHASE_TEXT: Record<BassPhase, string> = {
      idle: 'nothing recorded',
      wait: 'waiting for the bar…',
      rec: 'RECORDING — play!',
      loop: 'LOOP',
      hold: 'recorded — press LOOP',
    }
    let blocksSig = ''

    const render = () => {
      recBtn.textContent = bass.phase === 'wait' || bass.phase === 'rec' ? 'RECORDING…' : 'REC'
      recBtn.classList.toggle('rec-on', bass.phase === 'wait' || bass.phase === 'rec')
      loopBtn.textContent = bass.loopOn ? 'LOOP ●' : 'LOOP'
      loopBtn.classList.toggle('loop-on', bass.loopOn)
      phaseEl.textContent = PHASE_TEXT[bass.phase]
    }

    const rebuildBlocks = (sig: string) => {
      blocksSig = sig
      for (const el of [...track.querySelectorAll('.bass-note, .bass-beat, .bass-barline')]) {
        el.remove()
      }
      const bars = bass.patternBars
      const steps = bars * 16
      for (let b = 1; b < bars; b++) {
        const el = document.createElement('div')
        el.className = 'bass-barline'
        el.style.left = `${(b / bars) * 100}%`
        track.append(el)
      }
      for (let b = 1; b < steps; b++) {
        if (b % 16 === 0) continue // bar lines are stronger
        const el = document.createElement('div')
        el.className = 'bass-beat'
        el.style.left = `${(b / steps) * 100}%`
        track.append(el)
      }
      for (const [step, , len] of bass.patternNotes()) {
        const el = document.createElement('div')
        el.className = 'bass-note'
        el.style.left = `calc(${(step / steps) * 100}% + 1px)`
        el.style.width = `calc(${(len / steps) * 100}% - 2px)`
        track.append(el)
      }
    }

    let cacheSig = ''
    const syncCache = () => {
      bassCache.state = bass.cache()
      const raw = JSON.stringify(bassCache.state)
      if (raw !== cacheSig) {
        cacheSig = raw
        saveBassCache(bassCache.state as BassCache)
      }
    }
    const lineTimer = setInterval(() => {
      bass.advance()
      syncCache()
      render()
      const notes = bass.patternNotes()
      const sig = `${bass.phase}:${bass.patternBars}:${notes.length}`
      if (sig !== blocksSig) rebuildBlocks(sig)
      const pos = bass.pos()
      if (pos >= 0) {
        line.style.display = 'block'
        line.style.left = `${pos * 100}%`
      } else {
        line.style.display = 'none'
      }
      const cd = bass.countdownSec()
      if (cd === null) {
        countdownEl.style.display = 'none'
      } else {
        countdownEl.style.display = 'block'
        countdownEl.textContent = cd.toFixed(2)
      }
    }, 50)

    const down = (e: PointerEvent) => {
      const el = (e.target as HTMLElement | null)?.closest('.bass-key')
      if (!el) return
      e.preventDefault()
      const pitch = Number((el as HTMLElement).dataset.pitch)
      bass.hit(e.pointerId, pitch)
      el.classList.add('hit')
    }
    const up = (e: PointerEvent) => {
      const p = bass.pitchOf(e.pointerId)
      bass.lift(e.pointerId)
      if (p !== null) keyEls[p].classList.remove('hit')
    }
    const onRec = () => {
      if (bass.phase === 'wait' || bass.phase === 'rec') bass.cancelRec()
      else bass.startRec()
      syncCache()
      render()
    }
    const onLoop = () => {
      bass.setLoop(!bass.loopOn)
      syncCache()
      render()
    }
    const onClear = () => {
      bass.clear()
      syncCache()
      render()
    }
    const onBars = () => {
      bass.setBars(Number(barsSel.value))
    }

    keys.addEventListener('pointerdown', down)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    recBtn.addEventListener('click', onRec)
    loopBtn.addEventListener('click', onLoop)
    clearBtn.addEventListener('click', onClear)
    barsSel.addEventListener('change', onBars)
    render()

    return {
      instance: bass,
      destroy() {
        clearInterval(lineTimer)
        syncCache()
        keys.removeEventListener('pointerdown', down)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        recBtn.removeEventListener('click', onRec)
        loopBtn.removeEventListener('click', onLoop)
        clearBtn.removeEventListener('click', onClear)
        barsSel.removeEventListener('change', onBars)
        style.remove()
        ui.remove()
      },
    }
  },
}

/** Every phone instrument of this build — Record over InstrumentId makes
 *  the compiler demand an entry when the union grows. */
export const phoneInstruments: Record<InstrumentId, PhoneInstrument> = {
  pad: padInstrument,
  drums: drumsInstrument,
  pedal: { id: 'pedal', mount: mountPedal },
  bass: bassInstrument,
}
