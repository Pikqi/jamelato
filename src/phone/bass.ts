// Bass line looper: the shared line looper (src/phone/lineLooper.ts) over
// the pentatonic pitch strip, sending `bassloop`.

import type { BassLoopMsg } from '../shared/protocol.ts'
import { BASS_PITCH_COUNT } from '../shared/bass.ts'
import { LineLooper, type LineCache, type LineIO, type LineLoopFields } from './lineLooper.ts'

export type BassIO = LineIO<BassLoopMsg>

export class Bass extends LineLooper<BassLoopMsg> {
  constructor(io: BassIO, cache?: LineCache) {
    super(io, BASS_PITCH_COUNT, cache)
  }

  protected loopMsg(fields: LineLoopFields): BassLoopMsg {
    return { type: 'bassloop', ...fields }
  }
}
