// Dashboard: list of clients with numeric instrumentation and a
// sparkline, visible without devtools. Rendering is called periodically
// from host.ts (throttled), not on every message — a 150 ms ping must
// not cause 7 reflows per second.

import { DelayStats, OffsetEstimator, sparklinePath } from './stats.ts'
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

  constructor(
    private readonly playersEl: HTMLElement,
    private readonly audioEl: HTMLElement,
    private readonly getAudioState: () => { voices: number; ctx: string; latencyMs: number },
    /** Extra per-player line (WebRTC getStats) or null. */
    private readonly getRtcLine: ((id: string) => string | null) | null = null,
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
      const row = document.createElement('div')
      row.className = 'prow'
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
      const stats = document.createElement('span')
      stats.className = 'pstats'
      stats.textContent = `  (ping: ${p.pings}${
        p.offset.ready
          ? `, rtt: ${p.offset.rttMs.toFixed(0)} ms, offset: ${p.offset.offset.toFixed(1)} ms`
          : ''
      })`
      head.append(stats)
      row.append(head)
      const nums = document.createElement('div')
      nums.className = 'pnums'
      nums.textContent = s
        ? `one-way delay (n=${s.n}):  min ${fmt(s.min)}  ·  med ${fmt(s.med)}  ·  p95 ${fmt(s.p95)}  ·  max ${fmt(s.max)}`
        : 'one-way delay: waiting for the first pong…'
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
      this.playersEl.append(row)
    }
  }
}

function fmt(ms: number): string {
  return `${ms >= 0 ? '' : '−'}${Math.abs(ms).toFixed(1)} ms`
}
