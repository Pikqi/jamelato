// Dashboard (faza 2+3): spisak klijenata sa brojčanom instrumentacijom i
// sparkline-om, vidljivo bez devtools-a. Render se poziva povremeno iz
// host.ts (throttle), ne na svaku poruku — ping svakih 150 ms ne sme
// da pravi reflow 7 puta u sekundi.

import { DelayStats, OffsetEstimator, sparklinePath } from './stats.ts'
import { TapStats, tapHistogram } from './tap.ts'

export interface PlayerInfo {
  id: string
  name: string
  pings: number
  offset: OffsetEstimator
  delay: DelayStats
  taps: TapStats
}

export class Dashboard {
  private readonly players = new Map<string, PlayerInfo>()

  constructor(
    private readonly playersEl: HTMLElement,
    private readonly audioEl: HTMLElement,
    private readonly getAudioState: () => { voices: number; ctx: string; latencyMs: number },
    /** Dodatna linija po igraču (WebRTC getStats, faza 3) ili null. */
    private readonly getRtcLine: ((id: string) => string | null) | null = null,
  ) {}

  upsert(id: string, name: string): PlayerInfo {
    let p = this.players.get(id)
    if (!p) {
      p = { id, name, pings: 0, offset: new OffsetEstimator(), delay: new DelayStats(), taps: new TapStats() }
      this.players.set(id, p)
    }
    p.name = name
    return p
  }

  remove(id: string): void {
    this.players.delete(id)
  }

  get(id: string): PlayerInfo | undefined {
    return this.players.get(id)
  }

  get playerIds(): string[] {
    return [...this.players.keys()]
  }

  render(): void {
    const a = this.getAudioState()
    this.audioEl.textContent =
      `context: ${a.ctx}  ·  aktivni glasovi: ${a.voices}  ·  outputLatency: ${
        Number.isFinite(a.latencyMs) ? a.latencyMs.toFixed(1) + ' ms' : '—'
      }`

    if (this.players.size === 0) {
      this.playersEl.textContent = '(još niko)'
      return
    }
    const svgNS = 'http://www.w3.org/2000/svg'
    this.playersEl.replaceChildren()
    for (const p of this.players.values()) {
      const row = document.createElement('div')
      row.className = 'prow'
      const s = p.delay.summary
      const head = document.createElement('div')
      head.className = 'phead'
      head.textContent = `${p.id} — ${p.name}  (ping: ${p.pings}${
        p.offset.ready
          ? `, rtt: ${p.offset.rttMs.toFixed(0)} ms, ofset: ${p.offset.offset.toFixed(1)} ms`
          : ''
      })`
      row.append(head)
      const nums = document.createElement('div')
      nums.className = 'pnums'
      nums.textContent = s
        ? `one-way delay (n=${s.n}):  min ${fmt(s.min)}  ·  med ${fmt(s.med)}  ·  p95 ${fmt(s.p95)}  ·  max ${fmt(s.max)}`
        : 'one-way delay: čekam prvi pong…'
      row.append(nums)
      const rtc = this.getRtcLine?.(p.id)
      if (rtc) {
        const r = document.createElement('div')
        r.className = 'pnums'
        r.textContent = rtc
        row.append(r)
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
        row.append(svg)
      }
      // tap-test (faza 4): brojevi + histogram raspodele greške
      const ts = p.taps.summary
      if (ts) {
        const tnums = document.createElement('div')
        tnums.className = 'pnums ptaps'
        tnums.textContent =
          `tap-test (n=${ts.n}):  med ${fmt(ts.med)}  ·  |greška| p95 ${fmt(ts.p95abs)}`
        row.append(tnums)
        row.append(tapHistogramSvg(p.taps.values))
      }
      this.playersEl.append(row)
    }
  }
}

/** Histogram greške tap-testa kao SVG bar grafikon (±300 ms, klasa 25 ms). */
function tapHistogramSvg(values: readonly number[]): SVGSVGElement {
  const svgNS = 'http://www.w3.org/2000/svg'
  const W = 160
  const H = 36
  const h = tapHistogram(values)
  const svg = document.createElementNS(svgNS, 'svg')
  svg.classList.add('tapHist')
  svg.setAttribute('width', String(W))
  svg.setAttribute('height', String(H))
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`)
  const max = Math.max(...h.bins, 1)
  const bw = W / h.bins.length
  h.bins.forEach((c, i) => {
    if (c === 0) return
    const rect = document.createElementNS(svgNS, 'rect')
    const bh = (c / max) * (H - 2)
    rect.setAttribute('x', (i * bw).toFixed(1))
    rect.setAttribute('y', (H - bh).toFixed(1))
    rect.setAttribute('width', Math.max(bw - 0.5, 0.5).toFixed(1))
    rect.setAttribute('height', bh.toFixed(1))
    rect.setAttribute('fill', '#8df')
    svg.append(rect)
  })
  // vertikalna linija na nuli (beat) — raspodela greške se centrira oko nje
  const zero = document.createElementNS(svgNS, 'line')
  zero.setAttribute('x1', String(W / 2))
  zero.setAttribute('x2', String(W / 2))
  zero.setAttribute('y1', '0')
  zero.setAttribute('y2', String(H))
  zero.setAttribute('stroke', '#555')
  zero.setAttribute('stroke-width', '0.5')
  svg.append(zero)
  return svg
}

function fmt(ms: number): string {
  return `${ms >= 0 ? '' : '−'}${Math.abs(ms).toFixed(1)} ms`
}
