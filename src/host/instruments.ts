// Host-side instrument registry. Each instrument ships an engine that
// implements InstrumentEngine; host.ts routes every note/bye/held-heartbeat
// action of a player through the engine of the instrument the phone
// declared in hello. The voice lifecycle itself (lastOff tombstone, held
// watchdog, release on bye) is instrument-agnostic and stays in host.ts —
// an engine only owns the sound.

import { DEFAULT_INSTRUMENT, type InstrumentId } from '../shared/instruments.ts'
import { AudioHost } from './audio.ts'
import { Engine } from './engine.ts'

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

  /** Sum over all engines — for the dashboard audio line. */
  totalActiveVoices(): number {
    let n = 0
    for (const e of this.engines.values()) n += e.activeVoiceCount()
    return n
  }
}

/** All instrument engines of this build, wired into the shared audio chain. */
export function createInstruments(audio: AudioHost): Instruments {
  return new Instruments(DEFAULT_INSTRUMENT, [['pad', new Engine(audio)]])
}
