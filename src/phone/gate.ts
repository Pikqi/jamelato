// XY pad volume gate — no DOM (testable from plain node). A gain curve the
// player DRAWS over the loop, one value 0–1 per 64th note
// (GATE_CELLS_PER_BAR per bar); the host multiplies the player's pad
// output by it, looped on the shared grid. Nothing is recorded, so there
// is no wait/rec phase: drawing edits the curve directly, the bars
// selector sets its length at once.
//
//   idle (untouched, gate fully open) → hold (drawn, not playing)
//   hold ↔ loop (LOOP button; on starts at the next bar boundary)
//   any ← clear (CLEAR: flat open curve, loop off)
//
// The curve goes to the host on the END of a drawing gesture (one
// gateloop on ctrl), never per pointer move.

import type { GateLoopMsg } from '../shared/protocol.ts'
import { GATE_CELLS_PER_BAR, GATE_CELLS_PER_STEP } from '../shared/gate.ts'
import { DEFAULT_BPM, STEPS_PER_BEAT } from '../shared/tempo.ts'
import { nextBarStep, type TransportInfo } from './drums.ts'

export interface GateIO {
  send: (msg: GateLoopMsg) => void
  now?: () => number
  /** Latest transport broadcast — live object, read on use. */
  transport?: TransportInfo
  /** Host−phone clock offset in ms (Cristian, from ping/pong). */
  offset?: () => number
}

export type GatePhase = 'idle' | 'hold' | 'loop'

/** Page-level cache so the curve survives an instrument switch and a
 *  reload (the host keeps gating meanwhile). */
export interface GateCache {
  bars: number
  env: number[]
  on: boolean
  startStep: number
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)

export class Gate {
  /** Curve length in bars (1 | 2 | 4). */
  bars = 2
  phase: GatePhase = 'idle'
  loopOn = false
  /** bars * GATE_CELLS_PER_BAR gain values. */
  env: number[]

  private readonly io: GateIO
  private readonly now: () => number
  /** Grid step where the curve's cell 0 plays first (phase anchor). */
  private startStep = 0
  /** The drawing gesture in progress: the last cell and value drawn —
   *  a fast drag skips cells, the gap is filled by interpolation. */
  private stroke: { cell: number; value: number } | null = null

  constructor(io: GateIO, cache?: GateCache) {
    this.io = io
    this.now = io.now ?? (() => Date.now())
    this.env = new Array(this.cells()).fill(1)
    if (cache && (cache.bars === 1 || cache.bars === 2 || cache.bars === 4) && cache.env.length === cache.bars * GATE_CELLS_PER_BAR) {
      this.bars = cache.bars
      this.env = cache.env.map(clamp01)
      this.loopOn = cache.on
      this.startStep = cache.startStep
      this.phase = cache.on ? 'loop' : this.env.some((v) => v < 1) ? 'hold' : 'idle'
    }
  }

  cells(): number {
    return this.bars * GATE_CELLS_PER_BAR
  }

  // --- the shared grid (same math as DrumPads) ---

  private stepMs(): number {
    return 60000 / ((this.io.transport?.bpm ?? DEFAULT_BPM) * STEPS_PER_BEAT)
  }

  /** Fractional grid step (16ths) at local now, evaluated at (now − outMs)
   *  so the playhead tracks the host's AUDIBLE output. */
  gridStep(): number | null {
    const tr = this.io.transport
    if (!tr || !tr.ready) return null
    const offset = this.io.offset?.() ?? 0
    return tr.step + (this.now() + offset - tr.t - tr.outMs) / this.stepMs()
  }

  /** 0..1 playhead position in the curve while looping, -1 otherwise. */
  pos(): number {
    if (this.phase !== 'loop') return -1
    const g = this.gridStep()
    if (g === null) return -1
    const span = this.cells() / GATE_CELLS_PER_STEP
    return (((g - this.startStep) % span) + span) % span / span
  }

  // --- drawing ---

  /** Pointer down at a fractional cell with a value (0 bottom, 1 top). */
  drawDown(cell: number, value: number): void {
    const c = Math.floor(cell)
    if (c < 0 || c >= this.cells()) {
      this.stroke = null
      return
    }
    const v = clamp01(value)
    this.env[c] = v
    this.stroke = { cell: c, value: v }
  }

  /** Pointer drag: every cell between the last point and this one gets
   *  the straight line between them (cells past the ends are clamped). */
  drawMove(cell: number, value: number): void {
    const s = this.stroke
    if (s === null) return
    const c = Math.min(this.cells() - 1, Math.max(0, Math.floor(cell)))
    const v = clamp01(value)
    const span = c - s.cell
    if (span === 0) {
      this.env[c] = v
    } else {
      const dir = Math.sign(span)
      for (let i = 0; i !== span + dir; i += dir) {
        this.env[s.cell + i] = s.value + ((v - s.value) * i) / span
      }
    }
    this.stroke = { cell: c, value: v }
  }

  /** End of the gesture: the curve goes to the host in one message. */
  drawUp(): void {
    if (this.stroke === null) return
    this.stroke = null
    if (this.phase === 'idle') this.phase = 'hold'
    this.sendLoop()
  }

  // --- the looper bar ---

  /** LOOP button: start at the next bar boundary / stop (gate opens). */
  setLoop(on: boolean): void {
    const g = this.gridStep()
    if (g === null) return
    this.loopOn = on
    this.phase = on ? 'loop' : 'hold'
    if (on) this.startStep = nextBarStep(g)
    this.sendLoop()
  }

  /** CLEAR: a flat open curve, loop off. */
  clear(): void {
    this.stroke = null
    this.env = new Array(this.cells()).fill(1)
    this.loopOn = false
    this.phase = 'idle'
    this.sendLoop()
  }

  /** Bars selector: the curve is resized at once — a longer curve repeats
   *  the drawn one, a shorter one keeps its start. */
  setBars(bars: number): void {
    if ((bars !== 1 && bars !== 2 && bars !== 4) || bars === this.bars) return
    const old = this.env
    this.bars = bars
    this.env = Array.from({ length: this.cells() }, (_, i) => old[i % old.length])
    this.stroke = null
    if (this.phase !== 'idle') this.sendLoop()
  }

  // --- messages ---

  private message(startStep: number): GateLoopMsg {
    return {
      type: 'gateloop',
      bars: this.bars,
      startStep,
      env: [...this.env],
      on: this.loopOn,
      t: this.now(),
    }
  }

  private sendLoop(): void {
    this.io.send(this.message(this.startStep))
  }

  cache(): GateCache {
    return { bars: this.bars, env: [...this.env], on: this.loopOn, startStep: this.startStep }
  }

  /** The curve for a link-up (a reconnect or a host reload restores the
   *  gate, phase included — same anchor math as the drums snapshot). */
  snapshot(): GateLoopMsg[] {
    if (this.phase === 'idle') return []
    const g = this.gridStep()
    const span = this.cells() / GATE_CELLS_PER_STEP
    const startStep =
      g === null || !this.loopOn
        ? this.startStep
        : g - ((((g - this.startStep) % span) + span) % span)
    return [this.message(startStep)]
  }
}
