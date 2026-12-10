// P2P layer: channel configuration and shared helpers for the hub and
// the phone. LAN host candidates (mDNS .local) are the fast path; public
// STUN is configured as a fallback because real networks (guest SSIDs,
// AP/client isolation, blocked multicast) can have no usable host
// candidate at all — without srflx candidates ICE fails silently there.
// Loopback tests never touch the STUN servers; the field does.
//
// Two channels per connection:
//  - ctrl   — ordered + reliable: hello/welcome, ping/pong, state
//  - events — unordered, maxRetransmits: 0: note
//    TCP-style retransmission and head-of-line blocking kill latency; a
//    lost note message is the lesser evil vs delaying everything after it.

/** Phone-side deadline for one connection setup attempt — covers ICE that
 *  neither fails nor completes (no candidates, blocked ports). The host
 *  waits longer for a peer that never spoke (hub.ts). */
export const SETUP_TIMEOUT_MS = 15000

export const CH_CTRL = 'ctrl'
export const CH_EVENTS = 'events'

/** Channel for a message of the given type. Unknown types go to ctrl (reliable).
 *
 *  note on → events (latency); but note off (on: false) → ctrl: an off
 *  lost on the unreliable channel leaves a voice stuck forever (neither
 *  the watchdog nor bye releases it), while an off on the reliable channel
 *  is only delayed by retransmits. A stuck voice is worse than a few ms
 *  of delayed release.
 *
 *  param live updates → events (same latency argument; a lost one is
 *  corrected by the next move), param commit → ctrl (same reliability
 *  argument as note off: the final value must arrive). */
export function channelFor(msg: Record<string, unknown> | null | undefined): string {
  if (msg?.type === 'note' && msg.on !== false) return CH_EVENTS
  if (msg?.type === 'param' && msg.commit !== true) return CH_EVENTS
  return CH_CTRL
}

/** Public STUN fallback (exported for the config test): on a healthy LAN
 *  the mDNS host candidates win and STUN is never contacted; on guest or
 *  isolated networks srflx candidates are the only possible path.
 *  TURN is the last resort for networks where even srflx cannot connect:
 *  injected by vite from TURN_URL (+ TURN_USERNAME/TURN_PASSWORD) — the
 *  typeof guard keeps the node-run unit tests importable (no injection
 *  there). */
const TURN: RTCIceServer | null = typeof __TURN__ === 'undefined' ? null : __TURN__

export const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  ...(TURN ? [TURN] : []),
]

export function newPeerConnection(): RTCPeerConnection {
  return new RTCPeerConnection({ iceServers: ICE_SERVERS })
}

export function createCtrlChannel(pc: RTCPeerConnection): RTCDataChannel {
  return pc.createDataChannel(CH_CTRL) // ordered + reliable is the default
}

export function createEventsChannel(pc: RTCPeerConnection): RTCDataChannel {
  return pc.createDataChannel(CH_EVENTS, { ordered: false, maxRetransmits: 0 })
}

/** Stable per-page-load id — the host uses it to recognize a phone that
 *  lost only its signaling (P2P alive) and not create a duplicate peer. */
export function sessionId(): string {
  const c = globalThis.crypto
  return c?.randomUUID ? c.randomUUID() : 'sid-' + Math.random().toString(36).slice(2)
}

/** Sends JSON on the channel if it is open; otherwise nothing. */
export function trySend(ch: RTCDataChannel | null, msg: unknown): void {
  if (ch && ch.readyState === 'open') {
    try {
      ch.send(JSON.stringify(msg))
    } catch {
      // channel just dropped — the close event handles the rest
    }
  }
}

/** Buffers ICE candidates that arrive before the remote description is set. */
export class IceQueue {
  private queue: RTCIceCandidateInit[] = []
  private applied = false

  /** Called once setRemoteDescription is done. */
  async flushTo(pc: RTCPeerConnection): Promise<void> {
    this.applied = true
    for (const c of this.queue) {
      try {
        await pc.addIceCandidate(c)
      } catch {
        // candidate for an older session — ignore
      }
    }
    this.queue = []
  }

  async add(pc: RTCPeerConnection, c: RTCIceCandidateInit): Promise<void> {
    if (!this.applied) this.queue.push(c)
    else {
      try {
        await pc.addIceCandidate(c)
      } catch {
        // ignore
      }
    }
  }
}
