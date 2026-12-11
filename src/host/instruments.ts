// Host-side instrument registry. Each instrument ships an engine that
// implements InstrumentEngine; host.ts routes every note/bye/held-heartbeat
// action of a player through the engine of the instrument the phone
// declared in hello. The voice lifecycle itself (lastOff tombstone, held
// watchdog, release on bye) is instrument-agnostic and stays in host.ts —
// an engine only owns the sound.

import { DEFAULT_INSTRUMENT, type InstrumentId } from '../shared/instruments.ts'
import type { BassLoopMsg, ChordLoopMsg, DrumLoopMsg, GateLoopMsg, ParamMsg, ShakeLoopMsg } from '../shared/protocol.ts'
import { AudioHost } from './audio.ts'
import { Bass } from './bass.ts'
import { Drums, type LoopView } from './drums.ts'
import { Engine } from './engine.ts'
import { Pedal } from './pedal.ts'
import { Piano } from './piano.ts'
import { Shaker } from './shaker.ts'
import { Transport } from './transport.ts'

export interface InstrumentEngine {
  noteOn(playerId: string, id: string, x: number, y: number): void
  noteMove(playerId: string, id: string, x: number, y: number): void
  noteOff(playerId: string, id: string): void
  /** All of the player's voices, or all voices (host shutdown). */
  releaseAll(playerId?: string): void
  hasVoice(playerId: string, id: string): boolean
  /** The player's held note ids — feeds the held heartbeat in host.ts
   *  (a voice unconfirmed for 2 s is released by the host itself). */
  activeIds(playerId: string): string[]
  activeVoiceCount(): number
  /** Optional: absolute parameter updates (stateful instruments — pedals,
   *  mixers). Only messages that pass newerParam() arrive here, in order. */
  setParam?(playerId: string, msg: ParamMsg): void
  /** Optional: a phone-made loop (drums, bass, piano, shaker recorded; the pad's
   *  drawn gate) — the phone works against the shared grid locally and
   *  sends the finished pattern over ctrl; the engine stores it and
   *  schedules playback itself. An engine only handles its own type. */
  setLoop?(playerId: string, msg: DrumLoopMsg | BassLoopMsg | ChordLoopMsg | ShakeLoopMsg | GateLoopMsg): void
  /** Optional: the player's recorded loop for the dashboard card (drums)
   *  — the live pattern + the currently audible step. */
  loopView?(playerId: string): LoopView | null
}

/** Latest-wins ordering for param updates across the two channels: seq
 *  when both sides carry it (monotonic, clock-proof), otherwise t; an
 *  update is newer than the last recorded one → the host applies it.
 *  Unlike notes there is no tie trick: an equal seq is a duplicate
 *  (identical values — dropping it is free). */
export function newerParam(
  next: { seq?: number; t: number },
  last: { seq?: number; t: number } | undefined,
): boolean {
  if (last === undefined) return true
  if (typeof next.seq === 'number' && typeof last.seq === 'number') return next.seq > last.seq
  return next.t >= last.t
}

/** Engines by instrument id. Unknown/missing id → the fallback engine:
 *  an instrument mismatch must degrade the sound, never drop the player. */
export class Instruments {
  private readonly engines = new Map<InstrumentId, InstrumentEngine>()
  private readonly fallback: InstrumentId

  constructor(fallback: InstrumentId, entries: [InstrumentId, InstrumentEngine][]) {
    this.fallback = fallback
    for (const [id, engine] of entries) this.engines.set(id, engine)
  }

  get(id: InstrumentId | undefined): InstrumentEngine {
    return this.engines.get(id ?? this.fallback) ?? this.engines.get(this.fallback)!
  }

  /** A disconnect (bye — explicit or hub-synthesized from a channel close,
   *  ICE failure or the watchdog) must release the player on EVERY engine:
   *  per-player loops and voices survive an instrument switch by design,
   *  so releasing only the engine of the current instrument would leave
   *  them playing forever. */
  releasePlayer(playerId: string): void {
    for (const e of this.engines.values()) e.releaseAll(playerId)
  }

  /** Sum over all engines — for the dashboard audio line. */
  totalActiveVoices(): number {
    let n = 0
    for (const e of this.engines.values()) n += e.activeVoiceCount()
    return n
  }
}

/** All instrument engines of this build, wired into the shared audio chain.
 *  The transport is shared session state (one BPM grid) — the drums looper
 *  schedules on it. */
export function createInstruments(audio: AudioHost, transport: Transport): Instruments {
  return new Instruments(DEFAULT_INSTRUMENT, [
    ['pad', new Engine(audio, transport)],
    ['drums', new Drums(audio, transport)],
    ['pedal', new Pedal(audio, transport)],
    ['bass', new Bass(audio, transport)],
    ['shaker', new Shaker(audio, transport)],
    ['piano', new Piano(audio, transport)],
  ])
}
