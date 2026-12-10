// Visual feedback on the XY pad: finger blobs with fading trails, the
// note under each finger, the pitch grid (scale steps or octaves) and a
// label for what Y drives. A canvas over the play area that never takes
// pointers — the Pad logic keeps getting them from `.pad-area`. Frames
// run only while something animates; an idle pad schedules nothing.

import { PAD_TONE, quantizeFreq } from '../shared/padsynth.ts'
import type { TransportInfo } from './drums.ts'

/** The pad's x=0 pitch (A2) — the host's xToFreq base. */
const BASE_HZ = 110
const PENTATONIC = [0, 3, 5, 7, 10]
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

export const TRAIL_MS = 260

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)

/** The pitch the host plays for x under RANGE/SCALE — the same math as
 *  the host engine's voice frequency (host code is not imported here). */
export function padFreq(x: number, octaves: number, scale: boolean): number {
  const oct = Math.max(1, Math.round(octaves))
  const f = BASE_HZ * 2 ** (oct * clamp01(x))
  return scale ? quantizeFreq(f, oct) : f
}

/** Nearest equal-tempered note name with octave (110 Hz → A2). */
export function noteName(freq: number): string {
  const midi = Math.round(69 + 12 * Math.log2(freq / 440))
  return `${NOTE_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`
}

export interface GridLine {
  /** 0–1 across the pad. */
  x: number
  /** An octave root (drawn stronger). */
  root: boolean
}

/** Vertical guide lines: every pentatonic step with SCALE on, only the
 *  octave lines with it off. Both pad edges included. */
export function gridLines(octaves: number, scale: boolean): GridLine[] {
  const span = Math.max(1, Math.round(octaves)) * 12
  const lines: GridLine[] = []
  for (let s = 0; s <= span; s++) {
    const root = s % 12 === 0
    if (root || (scale && PENTATONIC.includes(s % 12))) lines.push({ x: s / span, root })
  }
  return lines
}

/** The Y-axis mode as a short label ("CUTOFF") from the tone registry. */
export function yAxisLabel(yAxis: number): string {
  const opt = PAD_TONE.find((k) => k.id === 'yAxis')?.options?.find((o) => o.value === yAxis)
  return opt ? opt.label.replace(/^Y:\s*/, '') : ''
}

/** Blob scale for the LFO pulse at a grid position (16ths): `lfoRate`
 *  cycles per bar, bar-aligned like the host's LFO. 1 with no depth. */
export function lfoPulse(gridStep: number, lfoRate: number, depth: number): number {
  if (depth <= 0) return 1
  const phase = (gridStep / 16) * lfoRate
  return 1 + 0.18 * depth * Math.sin(2 * Math.PI * phase)
}

interface TrailPoint {
  x: number
  y: number
  t: number
}

interface Finger {
  points: TrailPoint[]
  /** Lift time; null while the finger is down. */
  up: number | null
}

/** Per-pointer trails, pruned by age. A lifted finger fades out, then
 *  drops; `animating` says whether another frame changes the picture. */
export class PadTrails {
  readonly fingers = new Map<number, Finger>()

  down(id: number, x: number, y: number, now: number): void {
    this.fingers.set(id, { points: [{ x: clamp01(x), y: clamp01(y), t: now }], up: null })
  }

  move(id: number, x: number, y: number, now: number): void {
    const f = this.fingers.get(id)
    if (!f || f.up !== null) return
    f.points.push({ x: clamp01(x), y: clamp01(y), t: now })
  }

  up(id: number, now: number): void {
    const f = this.fingers.get(id)
    if (f && f.up === null) f.up = now
  }

  /** Drops trail points older than TRAIL_MS (the head point stays while
   *  the finger is down) and fingers whose fade has finished. */
  prune(now: number): void {
    for (const [id, f] of this.fingers) {
      if (f.up !== null && now - f.up >= TRAIL_MS) {
        this.fingers.delete(id)
        continue
      }
      while (f.points.length > 1 && now - f.points[0].t > TRAIL_MS) f.points.shift()
    }
  }

  /** Whether the drawing still changes over time: a fading finger or a
   *  trail tail still shrinking. A still, held finger is static. */
  animating(now: number): boolean {
    for (const f of this.fingers.values()) {
      if (f.up !== null) return true
      if (f.points.length > 1 && now - f.points[0].t <= TRAIL_MS) return true
    }
    return false
  }

  held(): boolean {
    for (const f of this.fingers.values()) if (f.up === null) return true
    return false
  }
}

export interface PadVizIO {
  /** The live tone value by knob id — re-read every frame. */
  tone: (id: string) => number
  transport?: TransportInfo
  offset?: () => number
  now?: () => number
}

export interface PadViz {
  down(id: number, x: number, y: number): void
  move(id: number, x: number, y: number): void
  up(id: number): void
  /** Cheap check from a timer: redraws once if a tone setting the
   *  overlay shows has changed (the panel edits them live). */
  poke(): void
  destroy(): void
}

/** Mounts the overlay canvas into the play area (which must be a
 *  positioned element). */
export function mountPadViz(area: HTMLElement, io: PadVizIO): PadViz {
  const now = io.now ?? (() => performance.now())
  const trails = new PadTrails()
  const canvas = document.createElement('canvas')
  canvas.className = 'pad-viz'
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;'
  area.prepend(canvas)

  const css = getComputedStyle(area)
  const accent = css.getPropertyValue('--accent').trim() || '#35d0dd'
  const textMute = css.getPropertyValue('--text-mute').trim() || '#888'
  const font = css.getPropertyValue('--font').trim() || 'system-ui, sans-serif'

  const gridStep = (): number | null => {
    const tr = io.transport
    if (!tr || !tr.ready || tr.bpm <= 0) return null
    const stepMs = 60000 / tr.bpm / 4
    return tr.step + (Date.now() + (io.offset?.() ?? 0) - tr.t - tr.outMs) / stepMs
  }
  const pulsing = () => io.tone('lfoDepth') > 0 && gridStep() !== null && trails.held()

  let raf = 0
  let sig = ''
  const settings = () => {
    const octaves = io.tone('octaves')
    const scale = io.tone('scale') >= 0.5
    const yAxis = io.tone('yAxis')
    return { octaves, scale, yAxis, sig: `${octaves}:${scale}:${yAxis}:${area.clientWidth}x${area.clientHeight}` }
  }

  const draw = () => {
    const t = now()
    trails.prune(t)
    const s = settings()
    sig = s.sig
    const w = area.clientWidth
    const h = area.clientHeight
    const dpr = window.devicePixelRatio || 1
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    }
    const g = canvas.getContext('2d')
    if (!g) return
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, h)

    g.fillStyle = accent
    for (const line of gridLines(s.octaves, s.scale)) {
      if (line.x <= 0 || line.x >= 1) continue
      g.globalAlpha = line.root ? (s.scale ? 0.32 : 0.16) : 0.12
      g.fillRect(Math.round(line.x * w), 0, line.root && s.scale ? 2 : 1, h)
    }

    // Y label: a short gradient bar (bright = top = more) + the mode name
    const label = yAxisLabel(s.yAxis)
    if (label) {
      const grad = g.createLinearGradient(0, 8, 0, 44)
      grad.addColorStop(0, accent)
      grad.addColorStop(1, 'transparent')
      g.globalAlpha = 0.7
      g.fillStyle = grad
      g.fillRect(8, 8, 3, 36)
      g.globalAlpha = 1
      g.fillStyle = textMute
      g.font = `600 11px ${font}`
      g.textBaseline = 'top'
      g.textAlign = 'left'
      g.fillText(`▲ ${label}`, 16, 8)
    }

    const step = gridStep()
    const pulse = step === null ? 1 : lfoPulse(step, io.tone('lfoRate'), io.tone('lfoDepth'))
    const baseR = Math.max(18, Math.min(w, h) * 0.06)
    for (const f of trails.fingers.values()) {
      const fade = f.up === null ? 1 : Math.max(0, 1 - (t - f.up) / TRAIL_MS)
      const pts = f.points
      g.strokeStyle = accent
      g.lineCap = 'round'
      for (let i = 1; i < pts.length; i++) {
        const age = clamp01((t - pts[i].t) / TRAIL_MS)
        g.globalAlpha = 0.5 * (1 - age) * fade
        g.lineWidth = baseR * 0.6 * (1 - age) + 1
        g.beginPath()
        g.moveTo(pts[i - 1].x * w, pts[i - 1].y * h)
        g.lineTo(pts[i].x * w, pts[i].y * h)
        g.stroke()
      }
      const head = pts[pts.length - 1]
      const cx = head.x * w
      const cy = head.y * h
      const r = baseR * (f.up === null ? pulse : 1)
      const blob = g.createRadialGradient(cx, cy, 0, cx, cy, r)
      blob.addColorStop(0, accent)
      blob.addColorStop(1, 'transparent')
      g.globalAlpha = 0.85 * fade
      g.fillStyle = blob
      g.beginPath()
      g.arc(cx, cy, r, 0, 2 * Math.PI)
      g.fill()

      const name = noteName(padFreq(head.x, s.octaves, s.scale))
      g.globalAlpha = fade
      g.fillStyle = accent
      g.font = `700 14px ${font}`
      g.textAlign = 'center'
      // above the finger, so the fingertip does not hide it; below near the top edge
      const above = cy - r - 6 > 14
      g.textBaseline = above ? 'bottom' : 'top'
      g.fillText(name, cx, above ? cy - r - 6 : cy + r + 6)
    }
    g.globalAlpha = 1

    if (trails.animating(t) || pulsing()) raf = requestAnimationFrame(frame)
  }
  const frame = () => {
    raf = 0
    draw()
  }
  const request = () => {
    if (!raf) raf = requestAnimationFrame(frame)
  }

  const resize = new ResizeObserver(request)
  resize.observe(area)
  draw()

  return {
    down(id, x, y) {
      trails.down(id, x, y, now())
      request()
    },
    move(id, x, y) {
      trails.move(id, x, y, now())
      request()
    },
    up(id) {
      trails.up(id, now())
      request()
    },
    poke() {
      if (settings().sig !== sig || pulsing()) request()
    },
    destroy() {
      if (raf) cancelAnimationFrame(raf)
      resize.disconnect()
      canvas.remove()
    },
  }
}
