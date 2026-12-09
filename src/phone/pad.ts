// XY pad logic. No DOM — events are fed in by phone.ts, so it is testable
// from plain node. One pointer (finger) = one note id.

import type { NoteMsg } from '../shared/protocol'

export interface PadIO {
  send: (note: NoteMsg) => void
  /** Local acknowledge — vibration, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
  /** Page-level monotonic counter, shared across instrument switches: seq
   *  must never reset while the page lives — after a switch the host's
   *  lastOff tombstone would drop every new note as stale (seq <= last off). */
  nextSeq?: () => number
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)

export class Pad {
  private readonly io: PadIO
  private readonly active = new Set<number>()
  private seqCounter = 0
  private readonly now: () => number

  constructor(io: PadIO) {
    this.io = io
    this.now = io.now ?? (() => Date.now())
  }

  private nextSeq(): number {
    return this.io.nextSeq?.() ?? ++this.seqCounter
  }

  isActive(pointerId: number): boolean {
    return this.active.has(pointerId)
  }

  /** Ids of the currently held notes — goes into the ping heartbeat (the
   *  host uses it to know a voice must stop playing without confirmation). */
  activeIds(): string[] {
    return [...this.active].map(String)
  }

  down(pointerId: number, x: number, y: number): void {
    if (this.active.has(pointerId)) return
    this.active.add(pointerId)
    this.io.vibrate?.()
    this.io.send({ type: 'note', id: String(pointerId), on: true, x: clamp01(x), y: clamp01(y), t: this.now(), seq: this.nextSeq() })
  }

  /** Finger drag: an on:true message with new x/y — the host turns it into a glide. */
  move(pointerId: number, x: number, y: number): void {
    if (!this.active.has(pointerId)) return
    this.io.send({ type: 'note', id: String(pointerId), on: true, x: clamp01(x), y: clamp01(y), t: this.now(), seq: this.nextSeq() })
  }

  up(pointerId: number): void {
    if (!this.active.delete(pointerId)) return
    this.io.send({ type: 'note', id: String(pointerId), on: false, t: this.now(), seq: this.nextSeq() })
  }
}
