// Shared tempo grid of the jam in WALL-CLOCK time: one BPM, a 16th-note
// grid anchored at page load. The phones reconstruct it locally from a
// transport broadcast (bpm + a [t, step] sample + their Cristian clock
// offset from ping/pong) and drive their whole recording/loop UI from
// it — no per-event host feedback. The host maps grid steps onto the
// AudioContext clock only for loop playback, per tick (src/host/drums.ts),
// so the two clocks never drift apart.
//
// The clock is injected — unit tests steer it (test/transport.test.ts).

import { BAR_STEPS, DEFAULT_BPM, STEPS_PER_BEAT } from '../shared/tempo.ts'

export { BAR_STEPS, STEPS_PER_BEAT }

export const BPM_MIN = 60
export const BPM_MAX = 180

export function clampBpm(bpm: number): number {
  if (!Number.isFinite(bpm)) return DEFAULT_BPM
  return Math.min(BPM_MAX, Math.max(BPM_MIN, Math.round(bpm)))
}

/** sessionStorage key for the jam's BPM — per tab, like the room code
 *  (hub.ts CODE_KEY). */
const BPM_KEY = 'elato-bpm'

/** Minimal storage surface — sessionStorage in the tab, a fake in tests. */
export type BpmStore = Pick<Storage, 'getItem' | 'setItem'>

/** The BPM of the tab's previous load, or null when nothing valid is
 *  stored (a fresh tab, unavailable storage, a corrupt entry). */
export function loadStoredBpm(store: BpmStore | null): number | null {
  if (store === null) return null
  let raw: string | null = null
  try {
    raw = store.getItem(BPM_KEY)
  } catch {
    return null
  }
  if (raw === null) return null
  const v = Number(raw)
  return Number.isFinite(v) ? clampBpm(v) : null
}

/** Keeps the stored copy in step with every BPM change. */
export function storeBpm(store: BpmStore | null, bpm: number): void {
  if (store === null) return
  try {
    store.setItem(BPM_KEY, String(clampBpm(bpm)))
  } catch {
    // sessionStorage unavailable — the BPM just won't survive a reload
  }
}

export class Transport {
  private readonly nowFn: () => number
  private bpm = DEFAULT_BPM
  /** Wall clock (ms) of grid step 0 — the grid exists from page load. */
  private anchor: number

  constructor(now: () => number = () => Date.now()) {
    this.nowFn = now
    this.anchor = now() + 100 // step 0 just after construction
  }

  get bpmValue(): number {
    return this.bpm
  }

  /** Grid step (16th) duration in ms at the current BPM. */
  get stepMs(): number {
    return 60000 / (this.bpm * STEPS_PER_BEAT)
  }

  now(): number {
    return this.nowFn()
  }

  /** Wall clock (ms) of a grid step (index counted from the anchor). */
  timeOfStep(step: number): number {
    return this.anchor + step * this.stepMs
  }

  /** Fractional grid step at wall-clock time t. */
  stepAt(t: number): number {
    return (t - this.anchor) / this.stepMs
  }

  /** BPM change: re-anchor so the NEXT bar boundary keeps its wall time —
   *  loops keep their step positions (musical content intact), only the
   *  spacing after the boundary changes. */
  setBpm(bpm: number): void {
    const next = clampBpm(bpm)
    const boundary = this.nextBarStep(this.nowFn())
    const boundaryTime = this.timeOfStep(boundary)
    this.bpm = next
    this.anchor = boundaryTime - boundary * this.stepMs
  }

  /** First bar-boundary step at or after t — recordings and loops start
   *  here, which is what keeps every player's loop aligned. */
  nextBarStep(t: number): number {
    const step = Math.ceil((t - this.anchor) / this.stepMs)
    return Math.max(0, Math.ceil(step / BAR_STEPS)) * BAR_STEPS
  }
}
