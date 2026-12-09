// P2P sloj (faza 2): konfiguracija kanala i zajednički helperi za host
// hub i telefon. Bez STUN/TURN — plan je da ICE 'host' kandidati (mDNS
// .local na LAN-u) prolaze sami; faza 0 (/lan) to meri, fallback na javni
// STUN dolazi samo ako multicast ne prolazi (PLAN-WEBRTC.md, rizici).
//
// Dva kanala po vezi (plan):
//  - ctrl   — ordered + reliable: hello/welcome, ping/pong, state
//  - events — unordered, maxRetransmits: 0: note (i budući pad/step).
//    TCP-style retransmisija i head-of-line blocking su ubica latencije;
//    izgubljena note poruka je manje zlo od kašnjenja svih sledećih.

export const CH_CTRL = 'ctrl'
export const CH_EVENTS = 'events'

/** Kanal za poruku datog tipa. Nepoznato ide na ctrl (pouzdano).
 *
 *  note on → events (latencija); ali note off (on: false) → ctrl: off koji
 *  se izgubi na unreliable kanalu ostavlja glas zaglavljen ZAUVEK (host ga
 *  nit watchdog nit bye ne skida — ping/pong i dalje teče), dok off na
 *  reliable kanalu kasni samo za RTT retransmisije kad ctrl baš gubi
 *  pakete. Zaglavljen ton je veće zlo od par ms odgođenog release-a. */
export function channelFor(msg: Record<string, unknown> | null | undefined): string {
  if (msg?.type === 'note' && msg.on !== false) return CH_EVENTS
  return CH_CTRL
}

/** PC bez servera za pronalaženje adresa — samo LAN host kandidati. */
export function newPeerConnection(): RTCPeerConnection {
  return new RTCPeerConnection({ iceServers: [] })
}

export function createCtrlChannel(pc: RTCPeerConnection): RTCDataChannel {
  return pc.createDataChannel(CH_CTRL) // ordered reliable je default
}

export function createEventsChannel(pc: RTCPeerConnection): RTCDataChannel {
  return pc.createDataChannel(CH_EVENTS, { ordered: false, maxRetransmits: 0 })
}

/** Trajni id telefona po učitavanju stranice — host po njemu prepoznaje
 *  telefon koji je izgubio samo signalizaciju (P2P živi) i ne pravi dupli peer. */
export function sessionId(): string {
  const c = globalThis.crypto
  return c?.randomUUID ? c.randomUUID() : 'sid-' + Math.random().toString(36).slice(2)
}

/** Šalje JSON na kanal ako je otvoren; inače ništa (kao stari WS bus). */
export function trySend(ch: RTCDataChannel | null, msg: unknown): void {
  if (ch && ch.readyState === 'open') {
    try {
      ch.send(JSON.stringify(msg))
    } catch {
      // kančić upravo pao — close event će odraditi ostalo
    }
  }
}

/**
 * Bafer za ICE kandidate koji stignu pre nego što je remote description
 * postavljen (trickle pre nego što je answer/offer sređen).
 */
export class IceQueue {
  private queue: RTCIceCandidateInit[] = []
  private applied = false

  /** Poziva se kad je setRemoteDescription odrađen. */
  async flushTo(pc: RTCPeerConnection): Promise<void> {
    this.applied = true
    for (const c of this.queue) {
      try {
        await pc.addIceCandidate(c)
      } catch {
        // kandidat za stariju sesiju — ignoriši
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
        // ignoriši
      }
    }
  }
}
