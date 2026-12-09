// Phone-side instruments. An instrument = pure logic (no DOM, testable
// from node — see pad.ts) + a `mount` that wires pointer events on a root
// element into that logic and returns the live instance for the heartbeat
// (activeIds). phone.ts only picks one and feeds it the bus — adding an
// instrument means: new module + one entry in `phoneInstruments`.

import type { ClientMsg, NoteMsg } from '../shared/protocol'
import type { InstrumentId } from '../shared/instruments'
import { Pad } from './pad'

export interface InstrumentIO {
  send: (note: NoteMsg) => void
  /** Local acknowledge — vibration, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
}

/** What mount returns: the heartbeat source (held note ids), plus an
 *  optional state snapshot for reconnects. */
export interface MountedInstrument {
  /** Ids of the currently held notes — goes into the ping heartbeat (the
   *  host uses it to know a voice must stop playing without confirmation). */
  activeIds(): string[]
  /** Stateful instruments (pedals, mixers): the full current state as
   *  messages to re-send on every link-up, so a silent reconnect (or a
   *  host reload) restores the settings instead of leaving the host at
   *  stale values. Fresh seq on every call — a cached old message would
   *  be dropped as stale by the host. Commit messages (reliable channel)
   *  are the right shape here. */
  snapshot?(): ClientMsg[]
}

export interface PhoneInstrument {
  id: InstrumentId
  /** Wire the instrument's UI onto the root element (the whole screen). */
  mount(root: HTMLElement, io: InstrumentIO): MountedInstrument
}

/** XY pad: the whole screen, one pointer (finger) = one note id. */
const padInstrument: PhoneInstrument = {
  id: 'pad',
  mount(root, io) {
    const pad = new Pad(io)
    const norm = (e: PointerEvent): { x: number; y: number } => {
      const r = root.getBoundingClientRect()
      return {
        x: (e.clientX - r.left) / r.width,
        y: (e.clientY - r.top) / r.height,
      }
    }
    root.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      try {
        root.setPointerCapture(e.pointerId)
      } catch {
        // pointer already gone — irrelevant
      }
      const { x, y } = norm(e)
      pad.down(e.pointerId, x, y)
    })
    root.addEventListener('pointermove', (e) => {
      if (!pad.isActive(e.pointerId)) return
      const { x, y } = norm(e)
      pad.move(e.pointerId, x, y)
    })
    const release = (e: PointerEvent) => pad.up(e.pointerId)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    return pad
  },
}

/** Every phone instrument of this build — Record over InstrumentId makes
 *  the compiler demand an entry when the union grows. */
export const phoneInstruments: Record<InstrumentId, PhoneInstrument> = {
  pad: padInstrument,
}
