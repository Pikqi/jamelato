// Phone-side instruments. An instrument = pure logic (no DOM, testable
// from node — see pad.ts) + a `mount` that wires pointer events on a root
// element into that logic and returns the live instance for the heartbeat
// (activeIds) plus a teardown for in-session switches. phone.ts only picks
// one and feeds it the bus — adding an instrument means: new module + one
// entry in `phoneInstruments`.

import type {
  BassLoopMsg,
  ChordLoopMsg,
  ClientMsg,
  DrumLoopMsg,
  GateLoopMsg,
  NoteMsg,
  ParamMsg,
  ShakeLoopMsg,
} from '../shared/protocol'
import type { InstrumentId } from '../shared/instruments'
import { BASS_KEY_LABELS } from '../shared/bass'
import { CHORDS, CHORD_COUNT } from '../shared/piano'
import { ARP_PATTERNS, ARP_RATES, type ArpPattern, type ArpSettings } from '../shared/arp'
import type { HapticsIO } from './haptics'
import { Pad } from './pad'
import { Gate, type GateCache, type GatePhase } from './gate'
import { GATE_CELLS_PER_BAR } from '../shared/gate'
import { DrumPads, DRUM_COUNT, type DrumCache, type DrumPhase, type TransportInfo } from './drums'
import { Bass } from './bass'
import type { LineCache, LinePhase } from './lineLooper'
import { Piano, type PianoCache } from './piano'
import { Shaker, type ShakerCache, type ShakerPhase } from './shaker'
import { mountPedal } from './pedal.ts'
import { mountTonePanel, type Tone } from './tone.ts'
import { PIANO_SYNTH } from '../shared/pianosynth.ts'
import { mountPadViz } from './padViz.ts'
import {
  BASS_KEYS,
  CHORD_KEYS,
  DRUM_KEYS,
  SHAKER_KEY,
  bassPitchOfKey,
  chordOfKey,
  drumIndexOfKey,
  hasTouchscreen,
  isShakerKey,
  keyNoteId,
} from './keys.ts'
import { keycap, mountKeyCues } from './keyCues.ts'

export interface InstrumentIO extends HapticsIO {
  send: (msg: NoteMsg | ParamMsg | DrumLoopMsg | BassLoopMsg | ChordLoopMsg | ShakeLoopMsg | GateLoopMsg) => void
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
 *  in-session switch (phone.ts picker). */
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

/** Key events a binding must ignore: auto-repeat, modifier chords and
 *  typing into a form field (the name input in the header). */
function keyEventBindable(e: KeyboardEvent): boolean {
  if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return false
  return !(
    e.target instanceof HTMLInputElement ||
    e.target instanceof HTMLTextAreaElement ||
    e.target instanceof HTMLSelectElement
  )
}

/** The looper control bar shared by every looper: bars select, REC, LOOP,
 *  CLEAR. Each control also carries a `<prefix>-…` class, the handle the
 *  e2e suites select by. */
function buildLooperControls(prefix: string, bars: number) {
  const controls = document.createElement('div')
  controls.className = `looper-controls ${prefix}-controls`
  const barsSel = document.createElement('select')
  barsSel.className = `ctl ${prefix}-bars`
  for (const b of [1, 2, 4]) {
    const opt = document.createElement('option')
    opt.value = String(b)
    opt.textContent = b === 1 ? '1 bar' : `${b} bars`
    barsSel.append(opt)
  }
  barsSel.value = String(bars)
  const button = (name: string, label: string) => {
    const btn = document.createElement('button')
    btn.className = `ctl ${prefix}-${name}`
    btn.textContent = label
    return btn
  }
  const recBtn = button('rec', 'REC')
  const loopBtn = button('loop', 'LOOP')
  const clearBtn = button('clear', 'CLEAR')
  controls.append(barsSel, recBtn, loopBtn, clearBtn)
  return { controls, barsSel, recBtn, loopBtn, clearBtn }
}

/** The bars select sizes only a take on an empty looper: an overdub keeps
 *  the pattern's length, so while a pattern exists or a take runs the
 *  select shows that length and is locked. */
function syncBarsSelect(sel: HTMLSelectElement, locked: boolean, bars: number): void {
  if (sel.disabled !== locked) sel.disabled = locked
  if (sel.value !== String(bars)) sel.value = String(bars)
}

/** The looper timeline: the track (with the playhead line) over the phase
 *  text. */
function buildLooperTimeline(prefix: string) {
  const timeline = document.createElement('div')
  timeline.className = `looper-timeline ${prefix}-timeline`
  const track = document.createElement('div')
  track.className = `looper-track ${prefix}-track`
  const line = document.createElement('div')
  line.className = `looper-line ${prefix}-line`
  track.append(line)
  const phaseEl = document.createElement('div')
  phaseEl.className = `looper-phase ${prefix}-phase`
  timeline.append(track, phaseEl)
  return { timeline, track, line, phaseEl }
}

/** Big seconds until the recording window opens — wait phase only;
 *  pointer-events: none so free play keeps working under it. */
function buildCountdown(prefix: string): HTMLElement {
  const el = document.createElement('div')
  el.className = `looper-countdown ${prefix}-countdown`
  return el
}

/** A design token (play.html :root, or an accent class) for canvas drawing. */
function cssVar(el: Element, name: string): string {
  return getComputedStyle(el).getPropertyValue(name).trim()
}

/** Redraws the bar and 16th lines on a track for a window of `bars`. */
function drawLooperGrid(track: HTMLElement, bars: number): void {
  for (const el of [...track.querySelectorAll('.looper-beat, .looper-barline')]) el.remove()
  const steps = bars * 16
  for (let b = 1; b < bars; b++) {
    const el = document.createElement('div')
    el.className = 'looper-barline'
    el.style.left = `${(b / bars) * 100}%`
    track.append(el)
  }
  for (let s = 1; s < steps; s++) {
    if (s % 16 === 0) continue // bar lines are stronger
    const el = document.createElement('div')
    el.className = 'looper-beat'
    el.style.left = `${(s / steps) * 100}%`
    track.append(el)
  }
}

/** XY pad: a play area (one pointer = one note id) under a drawable
 *  volume gate — the looper bar (REC disabled: the gate is drawn, not
 *  recorded) and a graph of the gain curve at 64ths; touching and
 *  dragging on the graph draws the line. The curve survives switches and
 *  reloads through a localStorage cache, like the loops. */
const GATE_CACHE_KEY = 'elato-gate-cache'

const gateCache: { state: GateCache | null } = { state: loadGateCache() }

function loadGateCache(): GateCache | null {
  try {
    const raw = localStorage.getItem(GATE_CACHE_KEY)
    if (raw === null) return null
    const c = JSON.parse(raw) as GateCache
    return Array.isArray(c.env) ? c : null
  } catch {
    return null
  }
}

function saveGateCache(cache: GateCache): void {
  try {
    localStorage.setItem(GATE_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // storage unavailable — the curve just won't survive a reload
  }
}

const padInstrument: PhoneInstrument = {
  id: 'pad',
  mount(root, io) {
    const pad = new Pad(io)
    const gate = new Gate(io, gateCache.state ?? undefined)
    // the tone panel takes the gate timeline's place while open (onTone
    // swaps the two views) — the play area below stays live either way
    const { tone, panel } = mountTonePanel(root, io)

    const style = document.createElement('style')
    style.textContent = `
      .gate { position: absolute; top: var(--header-h); left: 0; right: 0; z-index: 1; }
      .gate-track { height: var(--gate-h); cursor: crosshair; }
      .gate-graph { position: absolute; inset: 0; width: 100%; height: 100%; }
      .pad-area { position: absolute; top: var(--play-top); left: var(--edge);
        right: var(--edge); bottom: var(--edge); touch-action: none; }
    `
    document.head.append(style)

    const ui = document.createElement('div')
    ui.className = 'gate accent-pad'
    const { controls, barsSel, recBtn, loopBtn, clearBtn } = buildLooperControls('gate', gate.bars)
    recBtn.disabled = true
    const toneBtn = document.createElement('button')
    toneBtn.className = 'ctl gate-tone'
    toneBtn.textContent = 'TONE'
    controls.append(toneBtn)

    const { timeline, track, line, phaseEl } = buildLooperTimeline('gate')
    const canvas = document.createElement('canvas')
    canvas.className = 'gate-graph'
    track.prepend(canvas)
    ui.append(controls, timeline)

    const area = document.createElement('div')
    area.className = 'pad-area surface accent-pad'
    root.append(ui, area)
    const viz = mountPadViz(area, {
      tone: (id) => tone.value(id),
      transport: io.transport,
      offset: io.offset,
    })

    const PHASE_TEXT: Record<GatePhase, string> = {
      idle: 'volume gate open — draw on it',
      hold: 'gate drawn — press LOOP',
      loop: 'GATE LOOP',
    }
    const render = () => {
      loopBtn.textContent = gate.loopOn ? 'LOOP ●' : 'LOOP'
      loopBtn.classList.toggle('loop-on', gate.loopOn)
      phaseEl.textContent = PHASE_TEXT[gate.phase]
    }

    // the graph: bar and beat lines, the curve as a filled line (top =
    // full volume, bottom = silence)
    const colors = { bg: cssVar(ui, '--surface'), beat: cssVar(ui, '--surface-3'), accent: cssVar(ui, '--accent') }
    const draw = () => {
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      const dpr = window.devicePixelRatio || 1
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr)
        canvas.height = Math.round(h * dpr)
      }
      const g = canvas.getContext('2d')
      if (!g) return
      g.setTransform(dpr, 0, 0, dpr, 0, 0)
      g.fillStyle = colors.bg
      g.fillRect(0, 0, w, h)
      const beats = gate.bars * 4
      for (let b = 1; b < beats; b++) {
        g.fillStyle = b % 4 === 0 ? '#3a3a3a' : colors.beat
        g.fillRect(Math.round((b / beats) * w), 0, b % 4 === 0 ? 2 : 1, h)
      }
      const env = gate.env
      const cw = w / env.length
      const inset = 3 // keep the line off the border at 0 and 1
      const yOf = (v: number) => inset + (1 - v) * (h - 2 * inset)
      // one point per cell centre, held flat to both edges
      const trace = () => {
        g.lineTo(0, yOf(env[0]))
        for (let i = 0; i < env.length; i++) g.lineTo((i + 0.5) * cw, yOf(env[i]))
        g.lineTo(w, yOf(env[env.length - 1]))
      }
      g.beginPath()
      g.moveTo(0, h)
      trace()
      g.lineTo(w, h)
      g.closePath()
      g.fillStyle = colors.accent
      g.globalAlpha = 0.18
      g.fill()
      g.globalAlpha = 1
      g.beginPath()
      g.moveTo(0, yOf(env[0]))
      trace()
      g.lineJoin = 'round'
      g.strokeStyle = colors.accent
      g.lineWidth = 2
      g.stroke()
    }

    let cacheSig = ''
    const syncCache = () => {
      gateCache.state = gate.cache()
      const raw = JSON.stringify(gateCache.state)
      if (raw !== cacheSig) {
        cacheSig = raw
        saveGateCache(gateCache.state as GateCache)
      }
    }
    let drawSig = ''
    const lineTimer = setInterval(() => {
      syncCache()
      render()
      viz.poke()
      const sig = `${canvas.clientWidth}x${canvas.clientHeight}:${gate.env.join(',')}`
      if (sig !== drawSig) {
        drawSig = sig
        draw()
      }
      const pos = gate.pos()
      if (pos >= 0) {
        line.style.display = 'block'
        line.style.left = `${pos * 100}%`
      } else {
        line.style.display = 'none'
      }
    }, 50)

    // drawing on the graph: cell from x (64ths), value from y
    const cellAt = (e: PointerEvent) => {
      const r = track.getBoundingClientRect()
      return {
        cell: ((e.clientX - r.left) / r.width) * gate.bars * GATE_CELLS_PER_BAR,
        value: 1 - (e.clientY - r.top) / r.height,
      }
    }
    let drawPointer: number | null = null
    const onGraphDown = (e: PointerEvent) => {
      if (drawPointer !== null) return
      e.preventDefault()
      drawPointer = e.pointerId
      track.setPointerCapture(e.pointerId)
      const { cell, value } = cellAt(e)
      gate.drawDown(cell, value)
      draw()
    }
    const onGraphMove = (e: PointerEvent) => {
      if (e.pointerId !== drawPointer) return
      const { cell, value } = cellAt(e)
      gate.drawMove(cell, value)
      draw()
    }
    const onGraphUp = (e: PointerEvent) => {
      if (e.pointerId !== drawPointer) return
      drawPointer = null
      gate.drawUp()
      syncCache()
      render()
    }
    const onLoop = () => {
      gate.setLoop(!gate.loopOn)
      syncCache()
      render()
    }
    const onClear = () => {
      gate.clear()
      syncCache()
      render()
      draw()
    }
    const onBars = () => {
      gate.setBars(Number(barsSel.value))
      syncCache()
      draw()
    }
    const onTone = () => {
      // either the tone panel or the volume gate — never both; the play
      // area below stays live either way, so tone can be shaped mid-play
      if (panel.isOpen()) {
        panel.close()
        timeline.style.display = ''
        toneBtn.classList.remove('on')
      } else {
        timeline.style.display = 'none'
        panel.open()
        toneBtn.classList.add('on')
      }
    }

    // the play area: x/y normalized to it, not to the screen
    const norm = (e: PointerEvent): { x: number; y: number } => {
      const r = area.getBoundingClientRect()
      return {
        x: (e.clientX - r.left) / r.width,
        y: (e.clientY - r.top) / r.height,
      }
    }
    const down = (e: PointerEvent) => {
      e.preventDefault()
      try {
        area.setPointerCapture(e.pointerId)
      } catch {
        // pointer already gone — irrelevant
      }
      const { x, y } = norm(e)
      pad.down(e.pointerId, x, y)
      if (pad.isActive(e.pointerId)) viz.down(e.pointerId, x, y)
    }
    const move = (e: PointerEvent) => {
      if (!pad.isActive(e.pointerId)) return
      const { x, y } = norm(e)
      pad.move(e.pointerId, x, y)
      viz.move(e.pointerId, x, y)
    }
    const release = (e: PointerEvent) => {
      pad.up(e.pointerId)
      viz.up(e.pointerId)
    }

    area.addEventListener('pointerdown', down)
    area.addEventListener('pointermove', move)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    track.addEventListener('pointerdown', onGraphDown)
    track.addEventListener('pointermove', onGraphMove)
    track.addEventListener('pointerup', onGraphUp)
    track.addEventListener('pointercancel', onGraphUp)
    loopBtn.addEventListener('click', onLoop)
    clearBtn.addEventListener('click', onClear)
    barsSel.addEventListener('change', onBars)
    toneBtn.addEventListener('click', onTone)
    render()
    draw()

    // the heartbeat reads the pad's held notes; a link-up re-declares the
    // tone settings and the gate curve (reconnect / host reload)
    const instance: MountedInstrument & { pad: Pad; gate: Gate; tone: Tone } = {
      pad,
      gate,
      tone,
      activeIds: () => pad.activeIds(),
      snapshot: () => [...tone.snapshot(), ...gate.snapshot()],
    }
    return {
      instance,
      destroy() {
        clearInterval(lineTimer)
        syncCache()
        area.removeEventListener('pointerdown', down)
        area.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', release)
        window.removeEventListener('pointercancel', release)
        track.removeEventListener('pointerdown', onGraphDown)
        track.removeEventListener('pointermove', onGraphMove)
        track.removeEventListener('pointerup', onGraphUp)
        track.removeEventListener('pointercancel', onGraphUp)
        loopBtn.removeEventListener('click', onLoop)
        clearBtn.removeEventListener('click', onClear)
        barsSel.removeEventListener('change', onBars)
        toneBtn.removeEventListener('click', onTone)
        panel.destroy()
        viz.destroy()
        style.remove()
        ui.remove()
        area.remove()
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
      /* alternate shading marks the 8 drum lanes a tap lands in */
      .drum-track { background: repeating-linear-gradient(var(--surface) 0 12.5%, #1c1c1c 12.5% 25%); }
      .drum-hit { position: absolute; border-radius: 2px; }
      .drum-grid { grid-template-columns: repeat(4, 1fr); }
    `
    document.head.append(style)

    const ui = document.createElement('div')
    ui.className = 'instrument accent-drums drums'
    const { controls, barsSel, recBtn, loopBtn, clearBtn } = buildLooperControls('drum', pads.bars)
    // the kit picker: one compact button in the looper bar, cycling the
    // registry — the pads and the timeline keep all their room
    const kitBtn = document.createElement('button')
    kitBtn.className = 'ctl drum-kit'
    controls.append(kitBtn)

    // live timeline: 8 lanes (one per drum), hit blocks as they are
    // recorded, playhead sweeping the window
    const { timeline, track, line, phaseEl } = buildLooperTimeline('drum')

    const grid = document.createElement('div')
    grid.className = 'play-grid drum-grid'
    const padEls: HTMLElement[] = []
    const padLabels: HTMLElement[] = []
    for (let i = 0; i < DRUM_COUNT; i++) {
      const pad = document.createElement('div')
      pad.className = 'play-tile drum-pad'
      pad.dataset.drum = String(i)
      // the label sits in its own node — the keycap cue is a sibling the
      // kit relabel must not wipe
      const label = document.createElement('span')
      label.className = 'drum-label'
      pad.append(label)
      grid.append(pad)
      padEls.push(pad)
      padLabels.push(label)
    }
    const countdownEl = buildCountdown('drum')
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
      const kit = pads.kitInfo()
      kitBtn.textContent = kit.label
      kitBtn.setAttribute('aria-label', `Drum kit: ${kit.label} (tap for the next kit)`)
      kit.lanes.forEach((name, i) => {
        if (padLabels[i].textContent !== name) padLabels[i].textContent = name
      })
      recBtn.textContent = pads.phase === 'wait' || pads.phase === 'rec' ? 'RECORDING…' : 'REC'
      recBtn.classList.toggle('rec-on', pads.phase === 'wait' || pads.phase === 'rec')
      loopBtn.textContent = pads.loopOn ? 'LOOP ●' : 'LOOP'
      loopBtn.classList.toggle('loop-on', pads.loopOn)
      phaseEl.textContent = PHASE_TEXT[pads.phase]
      const drumsBusy = pads.phase !== 'idle'
      syncBarsSelect(barsSel, drumsBusy, drumsBusy ? pads.patternBars : pads.bars)
    }

    const rebuildBlocks = (sig: string) => {
      blocksSig = sig
      for (const el of [...track.querySelectorAll('.drum-hit')]) el.remove()
      const bars = pads.viewBars()
      const steps = bars * 16
      drawLooperGrid(track, bars)
      for (const [step, drum] of pads.patternHits()) {
        const el = document.createElement('div')
        el.className = 'drum-hit'
        el.style.left = `calc(${(step / steps) * 100}% + 1px)`
        el.style.width = `calc(${100 / steps}% - 2px)`
        el.style.top = `${(drum / DRUM_COUNT) * 100 + 4}%`
        el.style.height = `${100 / DRUM_COUNT - 8}%`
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
      const sig = `${pads.phase}:${pads.viewBars()}:${pads.patternHits().join(';')}`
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
    // a tap on the timeline toggles the note under it — the cell is the
    // 16th column × drum lane the blocks are drawn in
    const onTrack = (e: PointerEvent) => {
      e.preventDefault()
      const r = track.getBoundingClientRect()
      const steps = pads.viewBars() * 16
      pads.toggleStep(
        ((e.clientX - r.left) / r.width) * steps,
        ((e.clientY - r.top) / r.height) * DRUM_COUNT,
      )
      syncCache()
      render()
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
      if (pads.phase === 'wait' || pads.phase === 'rec') pads.stopRec()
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
    const onKit = () => {
      pads.cycleKit()
      syncCache()
      render()
    }

    grid.addEventListener('pointerdown', down)
    track.addEventListener('pointerdown', onTrack)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    recBtn.addEventListener('click', onRec)
    loopBtn.addEventListener('click', onLoop)
    clearBtn.addEventListener('click', onClear)
    barsSel.addEventListener('change', onBars)
    kitBtn.addEventListener('click', onKit)
    // keyboard (touch-free machines): keys ride the same hit/lift flow
    // as a finger — a synthetic pointer id no touch can reach
    const onKeyHit = (e: KeyboardEvent) => {
      if (!keyEventBindable(e)) return
      const drum = drumIndexOfKey(e.key)
      if (drum === null) return
      e.preventDefault()
      pads.hit(keyNoteId(e.key), drum)
      padEls[drum].classList.add('hit')
    }
    const onKeyLift = (e: KeyboardEvent) => {
      const drum = drumIndexOfKey(e.key)
      if (drum === null) return
      const id = keyNoteId(e.key)
      if (!pads.isDown(id)) return
      pads.lift(id)
      padEls[drum].classList.remove('hit')
    }
    let removeKeyHint: (() => void) | null = null
    if (!hasTouchscreen()) {
      window.addEventListener('keydown', onKeyHit)
      window.addEventListener('keyup', onKeyLift)
      removeKeyHint = mountKeyCues(
        padEls.map((el, i) => [el, DRUM_KEYS[i]] as const),
        'press the key on a pad to play it',
      )
    }
    render()

    return {
      instance: pads,
      destroy() {
        clearInterval(lineTimer)
        syncCache()
        grid.removeEventListener('pointerdown', down)
        track.removeEventListener('pointerdown', onTrack)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        recBtn.removeEventListener('click', onRec)
        loopBtn.removeEventListener('click', onLoop)
        clearBtn.removeEventListener('click', onClear)
        barsSel.removeEventListener('change', onBars)
        kitBtn.removeEventListener('click', onKit)
        window.removeEventListener('keydown', onKeyHit)
        window.removeEventListener('keyup', onKeyLift)
        removeKeyHint?.()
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

const bassCache: { state: LineCache | null } = { state: loadLineCache(BASS_CACHE_KEY) }

function loadLineCache<C extends LineCache>(key: string): C | null {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return null
    const c = JSON.parse(raw) as C
    return Array.isArray(c.pattern) ? c : null
  } catch {
    return null
  }
}

function saveLineCache(key: string, cache: LineCache): void {
  try {
    localStorage.setItem(key, JSON.stringify(cache))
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
      /* alternate shading marks the 10 pitch rows a tap lands in */
      .bass-track { background: repeating-linear-gradient(var(--surface) 0 10%, #1c1c1c 10% 20%); }
      .bass-note { position: absolute; border-radius: 3px; background: var(--accent); }
      .bass-keys { grid-template-columns: repeat(5, 1fr); }
    `
    document.head.append(style)

    const ui = document.createElement('div')
    ui.className = 'instrument accent-bass bass'
    const { controls, barsSel, recBtn, loopBtn, clearBtn } = buildLooperControls('bass', bass.bars)
    const { timeline, track, line, phaseEl } = buildLooperTimeline('bass')

    // keyboard: high octave on the top row, low on the bottom (E1 at the
    // lower left — the natural playing position for a thumb)
    const keys = document.createElement('div')
    keys.className = 'play-grid bass-keys'
    const keyEls: HTMLElement[] = []
    const order = [...Array(BASS_KEY_LABELS.length).keys()]
    for (const i of [...order.slice(5), ...order.slice(0, 5)]) {
      const key = document.createElement('div')
      key.className = 'play-tile bass-key'
      key.textContent = BASS_KEY_LABELS[i]
      key.dataset.pitch = String(i)
      keys.append(key)
      keyEls[i] = key
    }
    const countdownEl = buildCountdown('bass')
    ui.append(controls, timeline, keys, countdownEl)
    root.append(ui)

    const PHASE_TEXT: Record<LinePhase, string> = {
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
      const bassBusy = bass.phase !== 'idle'
      syncBarsSelect(barsSel, bassBusy, bassBusy ? bass.patternBars : bass.bars)
    }

    const rebuildBlocks = (sig: string) => {
      blocksSig = sig
      for (const el of [...track.querySelectorAll('.bass-note')]) el.remove()
      const bars = bass.viewBars()
      const steps = bars * 16
      drawLooperGrid(track, bars)
      // pitch rows: high on top, like the keyboard below
      const rows = BASS_KEY_LABELS.length
      for (const [step, pitch, len] of bass.patternNotes()) {
        const el = document.createElement('div')
        el.className = 'bass-note'
        el.style.left = `calc(${(step / steps) * 100}% + 1px)`
        el.style.width = `calc(${(len / steps) * 100}% - 2px)`
        el.style.top = `calc(${((rows - 1 - pitch) / rows) * 100}% + 1px)`
        el.style.height = `calc(${100 / rows}% - 2px)`
        track.append(el)
      }
    }

    let cacheSig = ''
    const syncCache = () => {
      bassCache.state = bass.cache()
      const raw = JSON.stringify(bassCache.state)
      if (raw !== cacheSig) {
        cacheSig = raw
        saveLineCache(BASS_CACHE_KEY, bassCache.state as LineCache)
      }
    }
    const lineTimer = setInterval(() => {
      bass.advance()
      syncCache()
      render()
      const sig = `${bass.phase}:${bass.viewBars()}:${bass.patternNotes().join(';')}`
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
    // timeline gesture: press on a cell (16th column × pitch row, row 0 =
    // the highest key) adds a note or arms removing the one there; a drag
    // to the right sets its length; the release sends the edited line
    const trackStep = (e: PointerEvent) => {
      const r = track.getBoundingClientRect()
      return ((e.clientX - r.left) / r.width) * bass.viewBars() * 16
    }
    let editPointer: number | null = null
    const onTrackDown = (e: PointerEvent) => {
      if (editPointer !== null) return
      e.preventDefault()
      const r = track.getBoundingClientRect()
      const rows = BASS_KEY_LABELS.length
      editPointer = e.pointerId
      track.setPointerCapture(e.pointerId)
      bass.editDown(trackStep(e), rows - 1 - Math.floor(((e.clientY - r.top) / r.height) * rows))
    }
    const onTrackMove = (e: PointerEvent) => {
      if (e.pointerId === editPointer) bass.editDrag(trackStep(e))
    }
    const onTrackUp = (e: PointerEvent) => {
      if (e.pointerId !== editPointer) return
      editPointer = null
      bass.editUp()
      syncCache()
      render()
    }
    const up = (e: PointerEvent) => {
      const p = bass.pitchOf(e.pointerId)
      bass.lift(e.pointerId)
      if (p !== null) keyEls[p].classList.remove('hit')
    }
    const onRec = () => {
      if (bass.phase === 'wait' || bass.phase === 'rec') bass.stopRec()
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
    track.addEventListener('pointerdown', onTrackDown)
    track.addEventListener('pointermove', onTrackMove)
    track.addEventListener('pointerup', onTrackUp)
    track.addEventListener('pointercancel', onTrackUp)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    recBtn.addEventListener('click', onRec)
    loopBtn.addEventListener('click', onLoop)
    clearBtn.addEventListener('click', onClear)
    barsSel.addEventListener('change', onBars)
    // keyboard (touch-free machines): keys ride the same hit/lift flow
    // as a finger — a synthetic pointer id no touch can reach
    const onKeyHit = (e: KeyboardEvent) => {
      if (!keyEventBindable(e)) return
      const pitch = bassPitchOfKey(e.key)
      if (pitch === null) return
      e.preventDefault()
      bass.hit(keyNoteId(e.key), pitch)
      keyEls[pitch].classList.add('hit')
    }
    const onKeyLift = (e: KeyboardEvent) => {
      const pitch = bassPitchOfKey(e.key)
      if (pitch === null) return
      const id = keyNoteId(e.key)
      if (!bass.isDown(id)) return
      bass.lift(id)
      keyEls[pitch].classList.remove('hit')
    }
    let removeKeyHint: (() => void) | null = null
    if (!hasTouchscreen()) {
      window.addEventListener('keydown', onKeyHit)
      window.addEventListener('keyup', onKeyLift)
      removeKeyHint = mountKeyCues(
        keyEls.map((el, i) => [el, BASS_KEYS[i]] as const),
        'press the key on a pitch to play it',
      )
    }
    render()

    return {
      instance: bass,
      destroy() {
        clearInterval(lineTimer)
        syncCache()
        keys.removeEventListener('pointerdown', down)
        track.removeEventListener('pointerdown', onTrackDown)
        track.removeEventListener('pointermove', onTrackMove)
        track.removeEventListener('pointerup', onTrackUp)
        track.removeEventListener('pointercancel', onTrackUp)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        recBtn.removeEventListener('click', onRec)
        loopBtn.removeEventListener('click', onLoop)
        clearBtn.removeEventListener('click', onClear)
        barsSel.removeEventListener('change', onBars)
        window.removeEventListener('keydown', onKeyHit)
        window.removeEventListener('keyup', onKeyLift)
        removeKeyHint?.()
        style.remove()
        ui.remove()
      },
    }
  },
}

/** Piano: a grid of chord tiles in E minor (free play = polyphonic
 *  e-piano chords on the host) over the same REC/LOOP/CLEAR line looper
 *  as the bass — one chord per timeline row, block width = length — plus
 *  the ARP row: CHORD/ARP mode, pattern, rate and octaves, player-owned
 *  settings sent as one commit param per pick. The TONE button swaps the
 *  timeline for the synth's tone panel (presets + knobs), the tiles and
 *  the ARP row stay live. The line and the settings survive switches and
 *  reloads through the localStorage caches. */
const PIANO_CACHE_KEY = 'elato-piano-cache'

const pianoCache: { state: PianoCache | null } = { state: loadLineCache<PianoCache>(PIANO_CACHE_KEY) }

const ARP_PATTERN_LABELS: Record<ArpPattern, string> = { up: '↑', down: '↓', updown: '↕', random: '?' }
const ARP_RATE_LABELS: Record<number, string> = { 1: '1/16', 2: '1/8', 4: '1/4' }

const pianoInstrument: PhoneInstrument = {
  id: 'piano',
  mount(root, io) {
    const piano = new Piano(io, pianoCache.state ?? undefined)

    const style = document.createElement('style')
    style.textContent = `
      /* alternate shading marks the 8 chord rows a tap lands in */
      .piano-track { background: repeating-linear-gradient(var(--surface) 0 12.5%, #1c1c1c 12.5% 25%); }
      .piano-note {
        position: absolute; border-radius: 3px; background: var(--accent);
        color: #111; font-size: 9px; line-height: 1; padding-left: 2px;
        overflow: hidden; white-space: nowrap; display: flex; align-items: center;
      }
      .piano-keys { grid-template-columns: repeat(4, 1fr); }
      .arp-controls > .arp-pattern { flex: 0 0 auto; min-width: 36px; }
    `
    document.head.append(style)

    const ui = document.createElement('div')
    ui.className = 'instrument accent-piano piano'
    const { controls, barsSel, recBtn, loopBtn, clearBtn } = buildLooperControls('piano', piano.bars)
    const { timeline, track, line, phaseEl } = buildLooperTimeline('piano')
    const toneBtn = document.createElement('button')
    toneBtn.className = 'ctl piano-tone'
    toneBtn.textContent = 'TONE'
    controls.append(toneBtn)

    // the ARP row: mode toggle, pattern picks, rate, octaves
    const arpRow = document.createElement('div')
    arpRow.className = 'looper-controls arp-controls'
    const arpBtn = document.createElement('button')
    arpBtn.className = 'ctl arp-mode'
    const patternBtns = ARP_PATTERNS.map((p) => {
      const btn = document.createElement('button')
      btn.className = 'ctl arp-pattern'
      btn.textContent = ARP_PATTERN_LABELS[p]
      btn.dataset.pattern = p
      return btn
    })
    const rateSel = document.createElement('select')
    rateSel.className = 'ctl arp-rate'
    for (const r of ARP_RATES) {
      const opt = document.createElement('option')
      opt.value = String(r)
      opt.textContent = ARP_RATE_LABELS[r]
      rateSel.append(opt)
    }
    const octBtn = document.createElement('button')
    octBtn.className = 'ctl arp-octaves'
    arpRow.append(arpBtn, ...patternBtns, rateSel, octBtn)

    const keys = document.createElement('div')
    keys.className = 'play-grid piano-keys'
    const keyEls: HTMLElement[] = []
    CHORDS.forEach((chord, i) => {
      const key = document.createElement('div')
      key.className = 'play-tile piano-key'
      key.textContent = chord.label
      key.dataset.chord = String(i)
      keys.append(key)
      keyEls[i] = key
    })
    const countdownEl = buildCountdown('piano')
    ui.append(controls, timeline, arpRow, keys, countdownEl)
    root.append(ui)
    // either the tone panel or the timeline — never both
    const { tone, panel } = mountTonePanel(root, io, { spec: PIANO_SYNTH, before: timeline })
    piano.attachTone(tone)

    const PHASE_TEXT: Record<LinePhase, string> = {
      idle: 'nothing recorded',
      wait: 'waiting for the bar…',
      rec: 'RECORDING — play!',
      loop: 'LOOP',
      hold: 'recorded — press LOOP',
    }
    let blocksSig = ''

    const render = () => {
      recBtn.textContent = piano.phase === 'wait' || piano.phase === 'rec' ? 'RECORDING…' : 'REC'
      recBtn.classList.toggle('rec-on', piano.phase === 'wait' || piano.phase === 'rec')
      loopBtn.textContent = piano.loopOn ? 'LOOP ●' : 'LOOP'
      loopBtn.classList.toggle('loop-on', piano.loopOn)
      phaseEl.textContent = PHASE_TEXT[piano.phase]
      const pianoBusy = piano.phase !== 'idle'
      syncBarsSelect(barsSel, pianoBusy, pianoBusy ? piano.patternBars : piano.bars)
      const arp = piano.arp
      arpBtn.textContent = arp.on ? 'ARP' : 'CHR'
      arpBtn.classList.toggle('on', arp.on)
      for (const btn of patternBtns) {
        btn.classList.toggle('on', arp.on && btn.dataset.pattern === arp.pattern)
        btn.disabled = !arp.on
      }
      rateSel.value = String(arp.rate)
      rateSel.disabled = !arp.on
      octBtn.textContent = `${arp.octaves} oct`
      octBtn.disabled = !arp.on
    }

    const rebuildBlocks = (sig: string) => {
      blocksSig = sig
      for (const el of [...track.querySelectorAll('.piano-note')]) el.remove()
      const bars = piano.viewBars()
      const steps = bars * 16
      drawLooperGrid(track, bars)
      // chord rows top to bottom in tile order (Em on top)
      const rows = CHORD_COUNT
      for (const [step, chord, len] of piano.patternNotes()) {
        const el = document.createElement('div')
        el.className = 'piano-note'
        el.textContent = CHORDS[chord].label
        el.style.left = `calc(${(step / steps) * 100}% + 1px)`
        el.style.width = `calc(${(len / steps) * 100}% - 2px)`
        el.style.top = `calc(${(chord / rows) * 100}% + 1px)`
        el.style.height = `calc(${100 / rows}% - 2px)`
        track.append(el)
      }
    }

    let cacheSig = ''
    const syncCache = () => {
      pianoCache.state = piano.cache()
      const raw = JSON.stringify(pianoCache.state)
      if (raw !== cacheSig) {
        cacheSig = raw
        saveLineCache(PIANO_CACHE_KEY, pianoCache.state)
      }
    }
    const lineTimer = setInterval(() => {
      piano.advance()
      syncCache()
      render()
      const sig = `${piano.phase}:${piano.viewBars()}:${piano.patternNotes().join(';')}`
      if (sig !== blocksSig) rebuildBlocks(sig)
      const pos = piano.pos()
      if (pos >= 0) {
        line.style.display = 'block'
        line.style.left = `${pos * 100}%`
      } else {
        line.style.display = 'none'
      }
      const cd = piano.countdownSec()
      if (cd === null) {
        countdownEl.style.display = 'none'
      } else {
        countdownEl.style.display = 'block'
        countdownEl.textContent = cd.toFixed(2)
      }
    }, 50)

    const down = (e: PointerEvent) => {
      const el = (e.target as HTMLElement | null)?.closest('.piano-key')
      if (!el) return
      e.preventDefault()
      const chord = Number((el as HTMLElement).dataset.chord)
      piano.hit(e.pointerId, chord)
      el.classList.add('hit')
    }
    // timeline gesture: press on a cell (16th column × chord row) adds a
    // chord or arms removing the one there; a drag to the right sets its
    // length; the release sends the edited line
    const trackStep = (e: PointerEvent) => {
      const r = track.getBoundingClientRect()
      return ((e.clientX - r.left) / r.width) * piano.viewBars() * 16
    }
    let editPointer: number | null = null
    const onTrackDown = (e: PointerEvent) => {
      if (editPointer !== null) return
      e.preventDefault()
      const r = track.getBoundingClientRect()
      editPointer = e.pointerId
      track.setPointerCapture(e.pointerId)
      piano.editDown(trackStep(e), Math.floor(((e.clientY - r.top) / r.height) * CHORD_COUNT))
    }
    const onTrackMove = (e: PointerEvent) => {
      if (e.pointerId === editPointer) piano.editDrag(trackStep(e))
    }
    const onTrackUp = (e: PointerEvent) => {
      if (e.pointerId !== editPointer) return
      editPointer = null
      piano.editUp()
      syncCache()
      render()
    }
    const up = (e: PointerEvent) => {
      const c = piano.pitchOf(e.pointerId)
      piano.lift(e.pointerId)
      if (c !== null) keyEls[c].classList.remove('hit')
    }
    const onRec = () => {
      if (piano.phase === 'wait' || piano.phase === 'rec') piano.stopRec()
      else piano.startRec()
      syncCache()
      render()
    }
    const onLoop = () => {
      piano.setLoop(!piano.loopOn)
      syncCache()
      render()
    }
    const onClear = () => {
      piano.clear()
      syncCache()
      render()
    }
    const onBars = () => {
      piano.setBars(Number(barsSel.value))
    }
    const onArpPick = (change: Partial<ArpSettings>) => {
      piano.setArp(change)
      syncCache()
      render()
    }
    const onArpMode = () => onArpPick({ on: !piano.arp.on })
    const onPattern = (e: Event) => {
      const p = (e.currentTarget as HTMLElement).dataset.pattern as ArpPattern
      onArpPick({ pattern: p })
    }
    const onRate = () => onArpPick({ rate: Number(rateSel.value) })
    const onOctaves = () => onArpPick({ octaves: piano.arp.octaves === 1 ? 2 : 1 })
    const onTone = () => {
      if (panel.isOpen()) {
        panel.close()
        timeline.style.display = ''
        toneBtn.classList.remove('on')
      } else {
        timeline.style.display = 'none'
        panel.open()
        toneBtn.classList.add('on')
      }
    }

    keys.addEventListener('pointerdown', down)
    track.addEventListener('pointerdown', onTrackDown)
    track.addEventListener('pointermove', onTrackMove)
    track.addEventListener('pointerup', onTrackUp)
    track.addEventListener('pointercancel', onTrackUp)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    recBtn.addEventListener('click', onRec)
    loopBtn.addEventListener('click', onLoop)
    clearBtn.addEventListener('click', onClear)
    barsSel.addEventListener('change', onBars)
    arpBtn.addEventListener('click', onArpMode)
    for (const btn of patternBtns) btn.addEventListener('click', onPattern)
    rateSel.addEventListener('change', onRate)
    octBtn.addEventListener('click', onOctaves)
    toneBtn.addEventListener('click', onTone)
    // keyboard (touch-free machines): keys ride the same hit/lift flow
    // as a finger — a synthetic pointer id no touch can reach
    const onKeyHit = (e: KeyboardEvent) => {
      if (!keyEventBindable(e)) return
      const chord = chordOfKey(e.key)
      if (chord === null) return
      e.preventDefault()
      piano.hit(keyNoteId(e.key), chord)
      keyEls[chord].classList.add('hit')
    }
    const onKeyLift = (e: KeyboardEvent) => {
      const chord = chordOfKey(e.key)
      if (chord === null) return
      const id = keyNoteId(e.key)
      if (!piano.isDown(id)) return
      piano.lift(id)
      keyEls[chord].classList.remove('hit')
    }
    let removeKeyHint: (() => void) | null = null
    if (!hasTouchscreen()) {
      window.addEventListener('keydown', onKeyHit)
      window.addEventListener('keyup', onKeyLift)
      removeKeyHint = mountKeyCues(
        keyEls.map((el, i) => [el, CHORD_KEYS[i]] as const),
        'press the key on a chord to play it',
      )
    }
    render()

    return {
      instance: piano,
      destroy() {
        clearInterval(lineTimer)
        syncCache()
        keys.removeEventListener('pointerdown', down)
        track.removeEventListener('pointerdown', onTrackDown)
        track.removeEventListener('pointermove', onTrackMove)
        track.removeEventListener('pointerup', onTrackUp)
        track.removeEventListener('pointercancel', onTrackUp)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        recBtn.removeEventListener('click', onRec)
        loopBtn.removeEventListener('click', onLoop)
        clearBtn.removeEventListener('click', onClear)
        barsSel.removeEventListener('change', onBars)
        arpBtn.removeEventListener('click', onArpMode)
        for (const btn of patternBtns) btn.removeEventListener('click', onPattern)
        rateSel.removeEventListener('change', onRate)
        octBtn.removeEventListener('click', onOctaves)
        toneBtn.removeEventListener('click', onTone)
        panel.destroy()
        window.removeEventListener('keydown', onKeyHit)
        window.removeEventListener('keyup', onKeyLift)
        removeKeyHint?.()
        style.remove()
        ui.remove()
      },
    }
  },
}

/** Shaker: the accelerometer is the interface — a full-screen surface
 *  showing the live energy trace (canvas) with REC/LOOP/CLEAR looper
 *  controls, exactly the drums contract. Two inputs feed the same
 *  envelope pipeline: `devicemotion` samples and a tap (the fallback —
 *  first-class, not an afterthought: it is what works before the motion
 *  permission is granted, on devices without sensors, and what e2e
 *  drives). On iOS the motion permission must be requested inside a
 *  user gesture — the first pointerdown asks; both inputs stay live
 *  simultaneously, the permission only widens the palette. The envelope
 *  survives switches and reloads through the same localStorage cache
 *  pattern as the drums. */
const SHAKER_CACHE_KEY = 'elato-shaker-cache'

const shakerCache: { state: ShakerCache | null } = { state: loadShakerCache() }

function loadShakerCache(): ShakerCache | null {
  try {
    const raw = localStorage.getItem(SHAKER_CACHE_KEY)
    if (raw === null) return null
    const c = JSON.parse(raw) as ShakerCache
    return Array.isArray(c.env) ? c : null
  } catch {
    return null
  }
}

function saveShakerCache(cache: ShakerCache): void {
  try {
    localStorage.setItem(SHAKER_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // storage unavailable — the envelope just won't survive a reload
  }
}

const shakerInstrument: PhoneInstrument = {
  id: 'shaker',
  mount(root, io) {
    const shaker = new Shaker(io, shakerCache.state ?? undefined)

    const style = document.createElement('style')
    style.textContent = `
      .shaker { touch-action: none; user-select: none; -webkit-user-select: none;
        transition: background 90ms linear; }
      .shaker.flash { background: color-mix(in srgb, var(--accent) 22%, var(--bg)); }
      .shaker-track { height: 64px; cursor: default; }
      .shaker-envbar { position: absolute; bottom: 0; background: var(--accent); }
      .shaker-trace { flex: 1; min-height: 0; margin: 0 var(--edge) var(--edge);
        width: calc(100% - 2 * var(--edge)); }
    `
    document.head.append(style)

    const ui = document.createElement('div')
    ui.className = 'instrument accent-shaker shaker'
    const { controls, barsSel, recBtn, loopBtn, clearBtn } = buildLooperControls('shaker', shaker.bars)

    // loop envelope strip: one bar per 16th step (height = the recorded
    // energy), the playhead sweeping the window during rec/loop
    const { timeline, track, line, phaseEl } = buildLooperTimeline('shaker')

    // scrolling live energy trace, ~2 s window
    const canvas = document.createElement('canvas')
    canvas.className = 'surface shaker-trace'
    const countdownEl = buildCountdown('shaker')
    ui.append(controls, timeline, canvas, countdownEl)
    root.append(ui)

    const PHASE_TEXT: Record<ShakerPhase, string> = {
      idle: 'nothing recorded',
      wait: 'waiting for the bar…',
      rec: 'RECORDING — play!',
      loop: 'LOOP',
      hold: 'recorded — press LOOP',
    }

    const render = () => {
      recBtn.textContent = shaker.phase === 'wait' || shaker.phase === 'rec' ? 'RECORDING…' : 'REC'
      recBtn.classList.toggle('rec-on', shaker.phase === 'wait' || shaker.phase === 'rec')
      loopBtn.textContent = shaker.loopOn ? 'LOOP ●' : 'LOOP'
      loopBtn.classList.toggle('loop-on', shaker.loopOn)
      phaseEl.textContent = PHASE_TEXT[shaker.phase]
      const shakerBusy = shaker.phase !== 'idle'
      syncBarsSelect(barsSel, shakerBusy, shakerBusy ? shaker.patternBars : shaker.bars)
    }

    // envelope bars: rebuilt when the step count changes, heights updated
    // in place every tick (cheap style writes, no DOM churn)
    let barEls: HTMLElement[] = []
    let barsSig = ''
    const rebuildBars = (steps: number) => {
      for (const el of [...track.querySelectorAll('.shaker-envbar')]) el.remove()
      barEls = []
      drawLooperGrid(track, steps / 16)
      for (let s = 0; s < steps; s++) {
        const el = document.createElement('div')
        el.className = 'shaker-envbar'
        el.style.left = `calc(${(s / steps) * 100}% + 1px)`
        el.style.width = `calc(${100 / steps}% - 2px)`
        track.append(el)
        barEls.push(el)
      }
    }

    // live trace ring: [t, energy] pairs, trimmed to the window
    const TRACE_MS = 2000
    const trace: [number, number][] = []
    const traceColor = cssVar(ui, '--accent')
    const drawTrace = () => {
      const r = canvas.getBoundingClientRect()
      const w = Math.max(1, Math.floor(r.width))
      const h = Math.max(1, Math.floor(r.height))
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.clearRect(0, 0, w, h)
      if (trace.length < 2) return
      const tEnd = trace[trace.length - 1][0]
      const tStart = tEnd - TRACE_MS
      ctx.beginPath()
      ctx.lineWidth = 2
      ctx.strokeStyle = traceColor
      let started = false
      for (const [t, e] of trace) {
        const x = ((t - tStart) / TRACE_MS) * w
        const y = h - e * (h - 4) - 2
        if (!started) {
          ctx.moveTo(x, y)
          started = true
        } else ctx.lineTo(x, y)
      }
      ctx.stroke()
    }

    let cacheSig = ''
    const syncCache = () => {
      shakerCache.state = shaker.cache()
      if (shakerCache.state === null) {
        if (cacheSig !== '') {
          cacheSig = ''
          try {
            localStorage.removeItem(SHAKER_CACHE_KEY)
          } catch {
            // storage unavailable — nothing to clean up
          }
        }
        return
      }
      const raw = JSON.stringify(shakerCache.state)
      if (raw !== cacheSig) {
        cacheSig = raw
        saveShakerCache(shakerCache.state)
      }
    }

    // the local clock: envelope steps, phase transitions, the live trace,
    // the playhead and the cache all run on this timer — nothing asks the
    // host (it doubles as the ~30 Hz live stream tick)
    let lastE = 0
    let flashTimer: ReturnType<typeof setTimeout> | null = null
    const tickTimer = setInterval(() => {
      shaker.advance()
      syncCache()
      render()
      const e = shaker.energy
      trace.push([Date.now(), e])
      while (trace.length > 0 && trace[0][0] < Date.now() - TRACE_MS) trace.shift()
      // transient flash on sharp rises — garnish, the curve is the feedback
      if (e - lastE > 0.25 && flashTimer === null) {
        ui.classList.add('flash')
        flashTimer = setTimeout(() => {
          ui.classList.remove('flash')
          flashTimer = null
        }, 120)
      }
      lastE = e
      drawTrace()
      const env = shaker.patternEnv()
      const steps = env.length > 0 ? env.length : shaker.bars * 16
      const sig = `${shaker.phase}:${steps}:${env.length > 0}`
      if (sig !== barsSig) {
        barsSig = sig
        rebuildBars(steps)
      }
      for (let s = 0; s < env.length; s++) {
        const v = Math.max(0, Math.min(1, env[s]))
        barEls[s]?.style.setProperty('height', `${v * 100}%`)
      }
      const pos = shaker.pos()
      if (pos >= 0) {
        line.style.display = 'block'
        line.style.left = `${pos * 100}%`
      } else {
        line.style.display = 'none'
      }
      const cd = shaker.countdownSec()
      if (cd === null) {
        countdownEl.style.display = 'none'
      } else {
        countdownEl.style.display = 'block'
        countdownEl.textContent = cd.toFixed(2)
      }
    }, 33)

    // both inputs feed the same pipeline: motion samples (when the
    // permission allows them) and the tap fallback — always live
    const onMotion = (e: DeviceMotionEvent) => {
      const a = e.accelerationIncludingGravity
      if (!a) return
      shaker.pushSample(a.x ?? 0, a.y ?? 0, a.z ?? 0, Date.now())
    }
    let motionAsked = false
    const requestMotion = () => {
      if (motionAsked) return
      motionAsked = true
      const DME = (
        window as unknown as { DeviceMotionEvent?: { requestPermission?: () => Promise<string> } }
      ).DeviceMotionEvent
      DME?.requestPermission?.().catch(() => {})
    }
    const down = (e: PointerEvent) => {
      // the looper controls are buttons, not taps
      if ((e.target as HTMLElement | null)?.closest('.shaker-controls')) return
      e.preventDefault()
      requestMotion()
      shaker.tap(Date.now())
    }
    const onRec = () => {
      if (shaker.phase === 'wait' || shaker.phase === 'rec') shaker.stopRec()
      else shaker.startRec()
      syncCache()
      render()
    }
    const onLoop = () => {
      shaker.setLoop(!shaker.loopOn)
      syncCache()
      render()
    }
    const onClear = () => {
      shaker.clear()
      syncCache()
      render()
    }
    const onBars = () => {
      shaker.setBars(Number(barsSel.value))
    }

    root.addEventListener('pointerdown', down)
    window.addEventListener('devicemotion', onMotion)
    recBtn.addEventListener('click', onRec)
    loopBtn.addEventListener('click', onLoop)
    clearBtn.addEventListener('click', onClear)
    barsSel.addEventListener('change', onBars)
    // keyboard (touch-free machines): a key drives the tap fallback —
    // the same envelope pipeline as a touch
    const onKeyShake = (e: KeyboardEvent) => {
      if (!keyEventBindable(e) || !isShakerKey(e.key)) return
      e.preventDefault()
      shaker.tap(Date.now())
    }
    let removeKeyHint: (() => void) | null = null
    if (!hasTouchscreen()) {
      window.addEventListener('keydown', onKeyShake)
      removeKeyHint = mountKeyCues([], keycap(SHAKER_KEY), 'shakes')
    }
    render()

    return {
      instance: shaker,
      destroy() {
        clearInterval(tickTimer)
        if (flashTimer !== null) clearTimeout(flashTimer)
        syncCache()
        root.removeEventListener('pointerdown', down)
        window.removeEventListener('devicemotion', onMotion)
        recBtn.removeEventListener('click', onRec)
        loopBtn.removeEventListener('click', onLoop)
        clearBtn.removeEventListener('click', onClear)
        barsSel.removeEventListener('change', onBars)
        window.removeEventListener('keydown', onKeyShake)
        removeKeyHint?.()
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
  shaker: shakerInstrument,
  piano: pianoInstrument,
}
