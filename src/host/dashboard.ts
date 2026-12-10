// Dashboard: per-player cards with numeric instrumentation and a
// sparkline, visible without devtools. Rendering is called periodically
// from host.ts (throttled), not on every message — a 150 ms ping must
// not cause 7 reflows per second. A recorded drum loop adds a pattern
// grid with a playhead: one rAF loop moves only the playhead style
// between renders, and every render() cancels and re-registers it, so a
// DOM rebuild can neither leak nor duplicate the loop.

import { DelayStats, OffsetEstimator, sparklinePath } from './stats.ts'
import { DRUM_COUNT, type LoopView } from './drums.ts'
import { BAR_STEPS } from '../shared/tempo.ts'
import { INSTRUMENT_LABELS, type InstrumentId } from '../shared/instruments'

export interface PlayerInfo {
  id: string
  name: string
  instrument: InstrumentId
  pings: number
  offset: OffsetEstimator
  delay: DelayStats
}

export class Dashboard {
  private readonly players = new Map<string, PlayerInfo>()
  /** Playhead elements of the last render — the rAF loop moves only these. */
  private readonly playheads = new Map<string, HTMLElement>()
  /** Mute/Solo buttons per player — cached so the 250 ms rebuilds never
   *  swap the element under a pending click (only their state is updated). */
  private readonly controls = new Map<string, { mute: HTMLButtonElement; solo: HTMLButtonElement }>()
  /** Per-card oscilloscopes: the canvas is reused across renders (appending
   *  the same element moves it), so the per-card rAF loop is created once
   *  and cancelled only in remove(). */
  private readonly scopes = new Map<
    string,
    { canvas: HTMLCanvasElement; buf: Float32Array | null; raf: number }
  >()
  private raf = 0

  constructor(
    private readonly playersEl: HTMLElement,
    private readonly audioEl: HTMLElement,
    private readonly getAudioState: () => { voices: number; ctx: string; latencyMs: number },
    /** Extra per-player line (WebRTC getStats) or null. */
    private readonly getRtcLine: ((id: string) => string | null) | null = null,
    /** The player's recorded loop (drums) for the live card grid, or null. */
    private readonly getLoop: (id: string) => LoopView | null = () => null,
    /** The player's post-gain analyser for the card oscilloscope, or null. */
    private readonly getAnalyser: (id: string) => AnalyserNode | null = () => null,
    /** Per-card mute/solo controls, or null to render none. The buttons are
     *  host-side state only — the phones are never told. */
    private readonly mix: {
      state: (id: string) => { muted: boolean; soloed: boolean }
      toggleMute: (id: string) => void
      toggleSolo: (id: string) => void
    } | null = null,
    /** Per-player ICE-failure flag — drives the card's connection-failed
     *  state (a failed connection must be visible mid-party, not just a
     *  line in the log). */
    private readonly getConnFailed: (id: string) => boolean = () => false,
  ) {}

  upsert(id: string, name: string, instrument: InstrumentId): PlayerInfo {
    let p = this.players.get(id)
    if (!p) {
      p = { id, name, instrument, pings: 0, offset: new OffsetEstimator(), delay: new DelayStats() }
      this.players.set(id, p)
    }
    p.name = name
    p.instrument = instrument
    return p
  }

  remove(id: string): void {
    this.players.delete(id)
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
    const svgNS = 'http://www.w3.org/2000/svg'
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
      const s = p.delay.summary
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
      const stats = document.createElement('span')
      stats.className = 'pstats'
      stats.textContent = `  (ping: ${p.pings}${
        p.offset.ready
          ? `, rtt: ${p.offset.rttMs.toFixed(0)} ms, offset: ${p.offset.offset.toFixed(1)} ms`
          : ''
      })`
      head.append(stats)
      card.append(head)
      const nums = document.createElement('div')
      nums.className = 'pnums'
      nums.textContent = s
        ? `one-way delay (n=${s.n}):  min ${fmt(s.min)}  ·  med ${fmt(s.med)}  ·  p95 ${fmt(s.p95)}  ·  max ${fmt(s.max)}`
        : 'one-way delay: waiting for the first pong…'
      card.append(nums)
      const rtc = this.getRtcLine?.(p.id)
      if (rtc) {
        const r = document.createElement('div')
        r.className = 'pnums'
        r.textContent = rtc
        card.append(r)
      }
      const spark = sparklinePath(p.delay.sparkline)
      if (spark) {
        const svg = document.createElementNS(svgNS, 'svg')
        svg.setAttribute('width', '160')
        svg.setAttribute('height', '24')
        svg.setAttribute('viewBox', '0 0 160 24')
        const poly = document.createElementNS(svgNS, 'path')
        poly.setAttribute('d', spark)
        poly.setAttribute('fill', 'none')
        poly.setAttribute('stroke', '#8f8')
        poly.setAttribute('stroke-width', '1.5')
        svg.append(poly)
        card.append(svg)
      }
      card.append(this.scope(p.id))
      const loop = this.getLoop(p.id)
      if (loop) card.append(this.loopGrid(p.id, loop))
      if (this.mix) card.append(this.mixControls(p.id))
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
    g.lineWidth = 1.5
    g.beginPath()
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * w
      const y = h / 2 + s.buf[i] * half
      if (i === 0) g.moveTo(x, y)
      else g.lineTo(x, y)
    }
    g.stroke()
  }

  /** The player's Mute/Solo button pair — one pair per player, reused
   *  across renders (the card is rebuilt, the buttons are not), with the
   *  current state re-applied: the label doubles as the muted badge. */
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
      }
      this.controls.set(id, c)
    }
    const m = mix.state(id)
    c.mute.textContent = m.muted ? 'Muted' : 'Mute'
    c.mute.classList.toggle('on', m.muted)
    c.solo.classList.toggle('on', m.soloed)
    const wrap = document.createElement('div')
    wrap.className = 'pctl'
    wrap.append(c.mute, c.solo)
    return wrap
  }

  /** Loop lanes × 16th steps with hit cells; a playhead line rides on top
   *  at the currently audible step. */
  private loopGrid(playerId: string, loop: LoopView): HTMLElement {
    const steps = loop.bars * BAR_STEPS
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
    return wrap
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

function fmt(ms: number): string {
  return `${ms >= 0 ? '' : '−'}${Math.abs(ms).toFixed(1)} ms`
}
