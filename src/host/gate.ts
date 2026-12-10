// The XY pad's volume gate, host side: one gain node per player between
// the pad voices and the player's channel. While the phone-drawn curve
// (GateLoopMsg) is on, the node's gain follows it cell by cell (64ths),
// scheduled on the AudioContext clock against the shared grid exactly
// like the recorded loops (per-tick grid→ctx conversion, lookahead,
// late grace); off, the gate is fully open.

import type { GateLoopMsg } from '../shared/protocol.ts'
import { GATE_CELLS_PER_BAR, GATE_CELLS_PER_STEP } from '../shared/gate.ts'
import type { AudioHost } from './audio.ts'
import { Transport } from './transport.ts'

const TICK_MS = 60
const LOOKAHEAD_SEC = 0.15
/** Cells this recently past still get scheduled. */
const LATE_GRACE_SEC = 0.05
/** Ramp back to fully open when the gate turns off. */
const OPEN_SEC = 0.02

/** A phone-drawn curve is valid with bars 1, 2 or 4, one value per cell,
 *  every value a finite 0–1 — anything else is dropped whole. */
export function validGateLoop(msg: GateLoopMsg): boolean {
  if (msg.type !== 'gateloop') return false
  if (msg.bars !== 1 && msg.bars !== 2 && msg.bars !== 4) return false
  const env = msg.env
  if (!Array.isArray(env) || env.length !== msg.bars * GATE_CELLS_PER_BAR) return false
  for (const v of env) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return false
  }
  return true
}

interface GateLoop {
  env: number[]
  on: boolean
  /** Grid step (16ths) of the curve's cell 0. */
  startStep: number
  /** Next absolute cell to schedule (startStep * GATE_CELLS_PER_STEP + n). */
  nextCell: number
}

export class GateLoops {
  private readonly loops = new Map<string, GateLoop>()
  private readonly nodes = new Map<string, GainNode>()
  private readonly ticker: ReturnType<typeof setInterval>
  private readonly audio: AudioHost
  private readonly transport: Transport

  constructor(audio: AudioHost, transport: Transport) {
    this.audio = audio
    this.transport = transport
    this.ticker = setInterval(() => this.tick(), TICK_MS)
    ;(this.ticker as { unref?: () => void }).unref?.()
  }

  /** The node pad voices connect to (→ the player's channel); null
   *  before the audio context exists. */
  input(playerId: string): AudioNode | null {
    const ctx = this.audio.ensure()
    const out = this.audio.channel(playerId) ?? this.audio.output
    if (!ctx || !out) return null
    let node = this.nodes.get(playerId)
    if (!node) {
      node = ctx.createGain()
      node.connect(out)
      this.nodes.set(playerId, node)
    }
    return node
  }

  setLoop(playerId: string, msg: GateLoopMsg): void {
    if (!validGateLoop(msg)) return
    const prev = this.loops.get(playerId)
    const start = Math.max(0, Math.round(msg.startStep))
    const on = msg.on === true
    // an edit of the playing curve (same run: start + length) keeps the
    // scheduler cursor; a new run starts at the current cell, not at a
    // start step that may lie far in the past
    const sameRun = prev !== undefined && prev.on && on && prev.startStep === start && prev.env.length === msg.env.length
    const nowCell = Math.floor(this.transport.stepAt(this.transport.now()) * GATE_CELLS_PER_STEP)
    this.loops.set(playerId, {
      env: [...msg.env],
      on,
      startStep: start,
      nextCell: sameRun ? prev.nextCell : Math.max(start * GATE_CELLS_PER_STEP, nowCell),
    })
    if (!on) this.open(playerId)
  }

  /** The player left: drop the curve and the node. */
  release(playerId?: string): void {
    for (const id of [...this.nodes.keys()]) {
      if (playerId !== undefined && id !== playerId) continue
      try {
        this.nodes.get(id)?.disconnect()
      } catch {
        // already torn down — irrelevant
      }
      this.nodes.delete(id)
    }
    if (playerId === undefined) this.loops.clear()
    else this.loops.delete(playerId)
  }

  /** E2E/debug probe. */
  debugState(playerId: string): { bars: number; on: boolean; nextCell: number } | null {
    const lp = this.loops.get(playerId)
    if (!lp) return null
    return { bars: lp.env.length / GATE_CELLS_PER_BAR, on: lp.on, nextCell: lp.nextCell }
  }

  private open(playerId: string): void {
    const node = this.nodes.get(playerId)
    const ctx = this.audio.ensure()
    if (!node || !ctx) return
    node.gain.cancelScheduledValues(ctx.currentTime)
    node.gain.setTargetAtTime(1, ctx.currentTime, OPEN_SEC)
  }

  private tick(): void {
    if (this.loops.size === 0) return
    const ctx = this.audio.ensure()
    if (!ctx) return
    const now = ctx.currentTime
    const horizon = now + LOOKAHEAD_SEC
    const late = now - LATE_GRACE_SEC
    const wall = this.transport.now()
    const cellSec = this.transport.stepMs / 1000 / GATE_CELLS_PER_STEP
    const tau = Math.max(0.003, cellSec / 3)
    // a suspended context has a frozen clock: the cursors still follow the
    // grid, but nothing is scheduled (it would all land at once on resume)
    const running = ctx.state === 'running'
    const timeOf = (cell: number) => now + (this.transport.timeOfStep(cell / GATE_CELLS_PER_STEP) - wall) / 1000
    for (const [playerId, lp] of this.loops) {
      if (!lp.on) continue
      const node = this.input(playerId) as GainNode | null
      if (!node) continue
      const len = lp.env.length
      const first = lp.startStep * GATE_CELLS_PER_STEP
      while (timeOf(lp.nextCell) < horizon) {
        const t = timeOf(lp.nextCell)
        if (running && t >= late) {
          const cell = (((lp.nextCell - first) % len) + len) % len
          node.gain.setTargetAtTime(lp.env[cell], t, tau)
        }
        lp.nextCell++
      }
    }
  }
}
