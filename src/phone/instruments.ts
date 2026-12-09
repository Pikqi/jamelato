// Phone-side instruments. An instrument = pure logic (no DOM, testable
// from node — see pad.ts) + a `mount` that wires pointer events on a root
// element into that logic and returns the live instance for the heartbeat
// (activeIds) plus a teardown for in-session switches. phone.ts only picks
// one and feeds it the bus — adding an instrument means: new module + one
// entry in `phoneInstruments`.

import type { ClientMsg, NoteMsg } from '../shared/protocol'
import type { InstrumentId } from '../shared/instruments'
import { Pad } from './pad'

export interface InstrumentIO {
  send: (note: NoteMsg) => void
  /** Local acknowledge — vibration, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
  /** Page-level monotonic seq, shared by every instrument instance of this
   *  page load — never resets, even across instrument switches (the host's
   *  lastOff tombstone would drop a new note as stale after a reset). */
  nextSeq?: () => number
}

/** What mount returns: the live instrument plus the wiring teardown for an
 *  in-session switch (phone.ts dropdown). */
export interface MountedHandle {
  instance: MountedInstrument
  /** Remove every DOM listener mount added — a listener left behind keeps
   *  firing into the discarded instance (double note-ons, ghost offs). */
  destroy(): void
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
  mount(root: HTMLElement, io: InstrumentIO): MountedHandle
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
    const down = (e: PointerEvent) => {
      e.preventDefault()
      try {
        root.setPointerCapture(e.pointerId)
      } catch {
        // pointer already gone — irrelevant
      }
      const { x, y } = norm(e)
      pad.down(e.pointerId, x, y)
    }
    const move = (e: PointerEvent) => {
      if (!pad.isActive(e.pointerId)) return
      const { x, y } = norm(e)
      pad.move(e.pointerId, x, y)
    }
    const release = (e: PointerEvent) => pad.up(e.pointerId)
    root.addEventListener('pointerdown', down)
    root.addEventListener('pointermove', move)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    return {
      instance: pad,
      destroy() {
        root.removeEventListener('pointerdown', down)
        root.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', release)
        window.removeEventListener('pointercancel', release)
      },
    }
  },
}

/** Every phone instrument of this build — Record over InstrumentId makes
 *  the compiler demand an entry when the union grows. */
export const phoneInstruments: Record<InstrumentId, PhoneInstrument> = {
  pad: padInstrument,
}
