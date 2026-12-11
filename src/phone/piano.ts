// Piano: the shared line looper (src/phone/lineLooper.ts) over the chord
// tiles, sending `chordloop`, plus the player-owned arpeggiator settings
// (src/shared/arp.ts). A settings change is a discrete pick, so it goes
// out as one commit param (ctrl); the snapshot re-declares it ahead of the
// loop so a reconnect or a host reload restores both. The tone panel
// (src/phone/tone.ts over src/shared/pianosynth.ts) is attached by the
// mount; its state leads the snapshot.

import type { ChordLoopMsg, ParamMsg } from '../shared/protocol.ts'
import { CHORD_COUNT } from '../shared/piano.ts'
import { ARP_PARAM_ID, DEFAULT_ARP, arpFromValues, arpToValues, type ArpSettings } from '../shared/arp.ts'
import { LineLooper, type LineCache, type LineIO, type LineLoopFields } from './lineLooper.ts'

export type PianoIO = LineIO<ChordLoopMsg | ParamMsg>

export interface PianoCache extends LineCache {
  arp?: ArpSettings
}

/** The tone controls as far as the snapshot needs them. */
export interface ToneSnapshot {
  snapshot(): ParamMsg[]
}

export class Piano extends LineLooper<ChordLoopMsg | ParamMsg> {
  private arpState: ArpSettings
  private tone: ToneSnapshot | null = null

  constructor(io: PianoIO, cache?: PianoCache) {
    super(io, CHORD_COUNT, cache)
    // the cache comes from localStorage: re-validate it through the wire form
    this.arpState = cache?.arp ? arpFromValues(arpToValues(cache.arp)) : { ...DEFAULT_ARP }
  }

  attachTone(tone: ToneSnapshot): void {
    this.tone = tone
  }

  get arp(): ArpSettings {
    return this.arpState
  }

  /** A pick on the ARP row: applied locally, sent as one commit. */
  setArp(change: Partial<ArpSettings>): void {
    const next = arpFromValues(arpToValues({ ...this.arpState, ...change }), this.arpState)
    if (JSON.stringify(next) === JSON.stringify(this.arpState)) return
    this.arpState = next
    this.io.send(this.arpParam())
  }

  protected loopMsg(fields: LineLoopFields): ChordLoopMsg {
    return { type: 'chordloop', ...fields }
  }

  cache(): PianoCache {
    return { ...super.cache(), arp: { ...this.arpState } }
  }

  /** The tone and arp settings first, then the loop — the host plays the
   *  restored loop with the right sound and mode from its first step. */
  snapshot(): (ChordLoopMsg | ParamMsg)[] {
    return [...(this.tone?.snapshot() ?? []), this.arpParam(), ...super.snapshot()]
  }

  private arpParam(): ParamMsg {
    return {
      type: 'param',
      id: ARP_PARAM_ID,
      values: arpToValues(this.arpState),
      t: this.now(),
      seq: this.nextSeq(),
      commit: true,
    }
  }
}
