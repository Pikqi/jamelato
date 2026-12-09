// XY pad logic. No DOM — events are fed in by phone.ts, so it is testable
// from plain node. One pointer (finger) = one note id.
//
// Tap-test mode: the whole screen is one button — down sends note on,
// up sends note off, move is ignored (the finger does not play, it taps
// along the metronome). The protocol is unchanged: still a note on/off
// pair with a precise t.

import type { NoteMsg } from '../shared/protocol'

export interface PadIO {
  send: (note: NoteMsg) => void
  /** Local acknowledge — vibration, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)

export class Pad {
  private readonly io: PadIO
  private readonly active = new Set<number>()
  private seqCounter = 0
  private readonly now: () => number
  private tapMode_ = false

  constructor(io: PadIO) {
    this.io = io
    this.now = io.now ?? (() => Date.now())
  }

  isActive(pointerId: number): boolean {
    return this.active.has(pointerId)
  }

  /** Ids of the currently held notes — goes into the ping heartbeat (the
   *  host uses it to know a voice must stop playing without confirmation). */
  activeIds(): string[] {
    return [...this.active].map(String)
  }

  get tapMode(): boolean {
    return this.tapMode_
  }

  setTapMode(on: boolean): void {
    this.tapMode_ = on
  }

  toggleTapMode(): boolean {
    this.tapMode_ = !this.tapMode_
    return this.tapMode_
  }

  down(pointerId: number, x: number, y: number): void {
    if (this.active.has(pointerId)) return
    this.active.add(pointerId)
    this.io.vibrate?.()
    // tap test: fixed pitch/cutoff — the message is still a note,
    // the host treats it as a tap while the metronome runs
    const px = this.tapMode_ ? 0.5 : clamp01(x)
    const py = this.tapMode_ ? 0.5 : clamp01(y)
    this.io.send({ type: 'note', id: String(pointerId), on: true, x: px, y: py, t: this.now(), seq: ++this.seqCounter })
  }

  /** Finger drag: an on:true message with new x/y — the host turns it into a glide. */
  move(pointerId: number, x: number, y: number): void {
    if (this.tapMode_ || !this.active.has(pointerId)) return
    this.io.send({ type: 'note', id: String(pointerId), on: true, x: clamp01(x), y: clamp01(y), t: this.now(), seq: ++this.seqCounter })
  }

  up(pointerId: number): void {
    if (!this.active.delete(pointerId)) return
    this.io.send({ type: 'note', id: String(pointerId), on: false, t: this.now(), seq: ++this.seqCounter })
  }
}
