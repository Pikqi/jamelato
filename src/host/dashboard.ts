// Dashboard: per-player cards — name, instrument, an oscilloscope of the
// player's channel and its mixer (mute/solo, volume, 3-band EQ). Transport diagnostics live in
// #log and the debug handles, not on the cards. Rendering is called
// periodically from host.ts (throttled), not on every message — a 150 ms
// ping must not cause 7 reflows per second. A recorded drum loop adds a
// pattern grid with a playhead: one rAF loop moves only the playhead
// style between renders, and every render() cancels and re-registers
// it, so a DOM rebuild can neither leak nor duplicate the loop.

import { OffsetEstimator } from '../shared/clock.ts'
import { DRUM_COUNT, type LoopView } from './drums.ts'
import { BAR_STEPS } from '../shared/tempo.ts'
import { INSTRUMENT_LABELS, type InstrumentId } from '../shared/instruments'
import type { EqBand, MixView } from './mix.ts'
import { MixStrip } from './mixStrip.ts'

/** Amplitude multiplier of the card oscilloscope — visual only, clamped. */
const SCOPE_GAIN = 3

export interface PlayerInfo {
  id: string
  name: string
  instrument: InstrumentId
  offset: OffsetEstimator
}

export class Dashboard {
  private readonly players = new Map<string, PlayerInfo>()
  /** Playhead elements of the last render — the rAF loop moves only these. */
  private readonly playheads = new Map<string, HTMLElement>()
  /** Mixer controls per player — cached so the 250 ms rebuilds never swap
   *  the element under a pending click or drag (only their state is updated). */
  private readonly controls = new Map<
    string,
    { mute: HTMLButtonElement; solo: HTMLButtonElement; strip: MixStrip }
  >()
  /** Per-card oscilloscopes: the canvas is reused across renders (appending
   *  the same element moves it), so the per-card rAF loop is created once
   *  and cancelled only in remove(). */
  private readonly scopes = new Map<
    string,
    { canvas: HTMLCanvasElement; buf: Float32Array | null; raf: number }
  >()
  private raf = 0
  /** A pointer is down on a card: a rebuild in between would re-parent the
   *  pressed element, and the browser then drops the click (or ends the
   *  native range drag). */
  private pressed = false

  constructor(
    private readonly playersEl: HTMLElement,
    private readonly audioEl: HTMLElement,
    private readonly getAudioState: () => { voices: number; ctx: string; latencyMs: number },
    /** The player's recorded loop (drums) for the live card grid, or null. */
    private readonly getLoop: (id: string) => LoopView | null = () => null,
    /** The player's post-gain analyser for the card oscilloscope, or null. */
    private readonly getAnalyser: (id: string) => AnalyserNode | null = () => null,
    /** Per-card mixer controls, or null to render none. Host-side state
     *  only — the phones are never told. */
    private readonly mix: {
      state: (id: string) => MixView
      toggleMute: (id: string) => void
      toggleSolo: (id: string) => void
      setVolume: (id: string, v: number) => void
      setEq: (id: string, band: EqBand, db: number) => void
    } | null = null,
    /** Per-player ICE-failure flag — drives the card's connection-failed
     *  state (a failed connection must be visible mid-party, not just a
     *  line in the log). */
    private readonly getConnFailed: (id: string) => boolean = () => false,
  ) {
    playersEl.addEventListener('pointerdown', () => { this.pressed = true })
    const release = () => { this.pressed = false }
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
  }

  upsert(id: string, name: string, instrument: InstrumentId): PlayerInfo {
    let p = this.players.get(id)
    if (!p) {
      p = { id, name, instrument, offset: new OffsetEstimator() }
      this.players.set(id, p)
    }
    p.name = name
    p.instrument = instrument
    return p
  }

  remove(id: string): void {
    this.players.delete(id)
    this.controls.get(id)?.strip.destroy()
    this.controls.delete(id)
    const s = this.scopes.get(id)
    if (s) {
      cancelAnimationFrame(s.raf)
      this.scopes.delete(id)
    }
  }

  get(id: string): PlayerInfo | undefined {
    return this.players.get(id)
  }

  get playerIds(): string[] {
    return [...this.players.keys()]
  }

  render(): void {
    if (this.pressed) return
    this.stopPlayhead()
    const a = this.getAudioState()
    this.audioEl.textContent =
      `context: ${a.ctx}  ·  active voices: ${a.voices}  ·  outputLatency: ${
        Number.isFinite(a.latencyMs) ? a.latencyMs.toFixed(1) + ' ms' : '—'
      }`

    if (this.players.size === 0) {
      this.playersEl.textContent = '(nobody yet)'
      return
    }
    this.playersEl.replaceChildren()
    for (const p of this.players.values()) {
      const card = document.createElement('div')
      card.className = 'pcard'
      if (this.mix) {
        const m = this.mix.state(p.id)
        card.classList.toggle('muted', m.muted)
        card.classList.toggle('soloed', m.soloed)
      }
      const failed = this.getConnFailed(p.id)
      if (failed) card.classList.add('conn-failed')
      const head = document.createElement('div')
      head.className = 'phead'
      const who = document.createElement('span')
      who.textContent = `${p.id} — ${p.name}`
      head.append(who)
      const ins = document.createElement('span')
      ins.className = 'pins'
      ins.textContent = ` · ${INSTRUMENT_LABELS[p.instrument]}`
      head.append(ins)
      if (failed) {
        const f = document.createElement('div')
        f.className = 'pfailed'
        f.textContent = 'connection failed — no usable network path; waiting for the phone to reconnect…'
        head.append(f)
      }
      card.append(head)
      if (this.mix) card.append(this.mixControls(p.id))
      card.append(this.scope(p.id))
      const loop = this.getLoop(p.id)
      if (loop) card.append(this.loopGrid(p.id, loop))
      this.playersEl.append(card)
    }
    if (this.playheads.size > 0) this.raf = requestAnimationFrame(this.playheadFrame)
  }

  /** The card's oscilloscope strip: one rAF loop per card touching only
   *  canvas pixels — render() reuses the element, remove() cancels the loop. */
  private scope(id: string): HTMLCanvasElement {
    let s = this.scopes.get(id)
    if (!s) {
      const canvas = document.createElement('canvas')
      canvas.className = 'pscope'
      s = { canvas, buf: null, raf: 0 }
      this.scopes.set(id, s)
      const frame = () => {
        this.drawScope(id, s!)
        s!.raf = requestAnimationFrame(frame)
      }
      s.raf = requestAnimationFrame(frame)
    }
    return s.canvas
  }

  /** Horizontal time-domain waveform of the player's own channel — the
   *  post-gain tap means mute flattens it, doubling as mute feedback. */
  private drawScope(id: string, s: { canvas: HTMLCanvasElement; buf: Float32Array | null }): void {
    const g = s.canvas.getContext('2d')
    if (!g) return
    const wCss = s.canvas.clientWidth
    if (!wCss) return // detached between renders — keep the last frame
    const dpr = window.devicePixelRatio || 1
    const w = Math.round(wCss * dpr)
    const h = Math.round(s.canvas.clientHeight * dpr)
    if (w !== s.canvas.width || h !== s.canvas.height) {
      s.canvas.width = w
      s.canvas.height = h
    }
    g.clearRect(0, 0, w, h)

    // center axis — the line at rest
    g.strokeStyle = '#333'
    g.lineWidth = 1
    g.beginPath()
    g.moveTo(0, h / 2)
    g.lineTo(w, h / 2)
    g.stroke()

    const an = this.getAnalyser(id)
    if (!an) return // no channel yet — the axis alone is the idle state
    if (!s.buf || s.buf.length !== an.fftSize) s.buf = new Float32Array(an.fftSize)
    an.getFloatTimeDomainData(s.buf as Float32Array<ArrayBuffer>)
    const n = s.buf.length
    const half = h / 2 - 2
    g.strokeStyle = '#8f8'
    g.lineWidth = 2
    g.beginPath()
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * w
      // visual gain: a single voice peaks well under full scale — amplify
      // (clamped at the rails) so a playing card visibly dances
      const amp = Math.max(-1, Math.min(1, s.buf[i] * SCOPE_GAIN))
      const y = h / 2 + amp * half
      if (i === 0) g.moveTo(x, y)
      else g.lineTo(x, y)
    }
    g.stroke()
  }

  /** The player's mixer — Mute/Solo pair + volume/EQ strip, one set per
   *  player reused across renders (the card is rebuilt, the controls are
   *  not), with the current state re-applied: the label doubles as the
   *  muted badge. */
  private mixControls(id: string): HTMLElement {
    const mix = this.mix!
    let c = this.controls.get(id)
    if (!c) {
      const mk = (label: string, cls: string, onClick: () => void) => {
        const b = document.createElement('button')
        b.type = 'button'
        b.className = cls
        b.textContent = label
        b.addEventListener('click', onClick)
        return b
      }
      c = {
        mute: mk('Mute', 'pbtn mute', () => mix.toggleMute(id)),
        solo: mk('Solo', 'pbtn solo', () => mix.toggleSolo(id)),
        strip: new MixStrip({
          onVolume: (v) => mix.setVolume(id, v),
          onEq: (band, db) => mix.setEq(id, band, db),
        }),
      }
      this.controls.set(id, c)
    }
    const m = mix.state(id)
    c.mute.textContent = m.muted ? 'Muted' : 'Mute'
    c.mute.classList.toggle('on', m.muted)
    c.solo.classList.toggle('on', m.soloed)
    c.strip.update(m.volume, m.eq)
    const btns = document.createElement('div')
    btns.className = 'pctl'
    btns.append(c.mute, c.solo)
    const wrap = document.createElement('div')
    wrap.append(btns, c.strip.el)
    return wrap
  }

  /** The loop's kit over lanes × 16th steps with hit cells; a playhead
   *  line rides on top at the currently audible step. */
  private loopGrid(playerId: string, loop: LoopView): HTMLElement {
    const steps = loop.bars * BAR_STEPS
    const kit = document.createElement('div')
    kit.className = 'loopkit'
    kit.textContent = `kit: ${loop.kit}`
    const wrap = document.createElement('div')
    wrap.className = 'loopwrap'
    const grid = document.createElement('div')
    grid.className = 'loopgrid'
    grid.style.gridTemplateColumns = `repeat(${steps}, 1fr)`
    for (let lane = 0; lane < DRUM_COUNT; lane++) {
      for (let step = 0; step < steps; step++) {
        const cell = document.createElement('div')
        cell.className = 'loopcell' + (loop.hits.get(step)?.includes(lane) ? ' hit' : '')
        grid.append(cell)
      }
    }
    wrap.append(grid)
    if (loop.on) {
      const line = document.createElement('div')
      line.className = 'loopplay'
      this.setPlayhead(line, loop)
      wrap.append(line)
      this.playheads.set(playerId, line)
    }
    const box = document.createElement('div')
    box.append(kit, wrap)
    return box
  }

  private setPlayhead(el: HTMLElement, loop: LoopView): void {
    if (loop.currentStep === null) {
      el.style.display = 'none'
      return
    }
    el.style.display = 'block'
    el.style.left = `${(loop.currentStep / (loop.bars * BAR_STEPS)) * 100}%`
  }

  /** Moves only the playhead style — no DOM rebuilds per frame. Stopped
   *  and re-registered by render(); without a re-render it keeps moving
   *  the same elements. */
  private readonly playheadFrame = (): void => {
    for (const [id, el] of this.playheads) {
      const loop = this.getLoop(id)
      if (loop) this.setPlayhead(el, loop)
    }
    this.raf = requestAnimationFrame(this.playheadFrame)
  }

  private stopPlayhead(): void {
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
    this.playheads.clear()
  }
}
