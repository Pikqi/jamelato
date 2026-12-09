// Transport (faza 2, WebRTC grana): isti API kao stari WS bus —
//   new Bus(isHost, onMessage, onStatus) · onOpen · connect/send/close
// — ali iza je WebRTC umesto WebSocket-a (PLAN-WEBRTC.md):
//   - signalizacija (/sig, samo uspostava + reconnect)
//   - P2P data channel-i: ctrl (ordered/reliable) + events (unordered,
//     maxRetransmits: 0)
//
// phone.ts, engine.ts, dashboard.ts se ne diraju — razlika je tu.
// Host strana hub logike živi u src/host/hub.ts (HostBus); telefon je
// ovde (PhoneBus) jer je jedna veza i nema šta da rutiira.

import type { AnyMsg } from './protocol'
import { HostBus } from '../host/hub'
import {
  CH_CTRL,
  IceQueue,
  channelFor,
  newPeerConnection,
  sessionId,
  trySend,
} from './rtc'
import { SigClient, type SigMsg } from './sig'

/** Zajednički oblik implementacija — struktura, bez nasleđivanja (nema ciklusa uvoza). */
interface BusImpl {
  onOpen: (() => void) | null
  connect(): void
  send(msg: unknown): void
  close(): void
}

/** Kod sobe iz #hash-a telefona (/play#AB12; QR daje taj URL). */
function roomFromHash(): string {
  return decodeURIComponent(location.hash.replace(/^#/, '')).trim().toUpperCase()
}

export class Bus {
  private readonly impl: BusImpl

  constructor(
    isHost: boolean,
    onMessage: (msg: AnyMsg) => void,
    onStatus: (up: boolean) => void,
  ) {
    this.impl = isHost
      ? new HostBus({ onMessage, onStatus })
      : new PhoneBus(onMessage, onStatus)
  }

  get onOpen(): (() => void) | null {
    return this.impl.onOpen
  }

  set onOpen(fn: (() => void) | null) {
    this.impl.onOpen = fn
  }

  get hub(): HostBus | null {
    return this.impl instanceof HostBus ? this.impl : null
  }

  /** E2E/debug proba (telefon): prekini SAMO signalizacioni socket —
   *  P2P veza ostaje, pa se telefon tiho javlja ponovo istim sid-om. */
  killSignal(): void {
    if (this.impl instanceof PhoneBus) this.impl.killSignal()
  }

  connect(): void {
    this.impl.connect()
  }

  send(msg: unknown): void {
    this.impl.send(msg)
  }

  close(): void {
    this.impl.close()
  }
}

// ---------- telefon ----------

interface PeerChannels {
  pc: RTCPeerConnection
  ctrl: RTCDataChannel | null
  events: RTCDataChannel | null
  ice: IceQueue
}

export class PhoneBus implements BusImpl {
  onOpen: (() => void) | null = null

  private readonly sid = sessionId()
  private readonly sig: SigClient
  private peer: PeerChannels | null = null
  private closed = false
  private up = false
  private roomTimer: ReturnType<typeof setTimeout> | null = null
  private pongTimer: ReturnType<typeof setInterval> | null = null
  private lastPong = 0
  /** za e2e/debug: signalizacione poruke od servera (error/…) */
  onSigNote: ((line: string) => void) | null = null

  constructor(
    private readonly onMessage: (msg: AnyMsg) => void,
    private readonly onStatus: (up: boolean) => void,
  ) {
    this.sig = new SigClient(
      (m) => this.onSig(m),
      () => {
        // signalizacija pala — P2P (ako živi) ne diramo, server će javiti
        // hostu leave; javimo se ponovo kad se socket digne
      },
    )
    this.sig.onOpen = () => {
      this.sig.send({ type: 'join', room: roomFromHash(), role: 'phone', sid: this.sid })
    }
  }

  connect(): void {
    this.waitRoom()
    this.pongTimer = setInterval(() => {
      // telefon kuca ping na 150 ms (phone.ts) — ako ništa ne dolazi
      // 3 s, veza je tiho umrla (tab bio suspendovan i sl.): ne čekamo
      // close event nego idemo iz početka kroz signalizaciju
      if (this.up && this.lastPong !== 0 && Date.now() - this.lastPong > 3000) {
        this.teardown()
      }
    }, 1000)
  }

  send(msg: unknown): void {
    const peer = this.peer
    if (!peer) return
    const ch =
      channelFor((msg as { type?: unknown }).type as string) === CH_CTRL
        ? peer.ctrl
        : peer.events
    trySend(ch, msg)
  }

  close(): void {
    this.closed = true
    if (this.roomTimer !== null) clearTimeout(this.roomTimer)
    if (this.pongTimer !== null) clearInterval(this.pongTimer)
    this.sig.close()
    if (this.peer) {
      try {
        this.peer.pc.close()
      } catch {
        // već zatvoren
      }
      this.peer = null
    }
  }

  /** E2E/debug proba: prekini samo signalizaciju (socket close → auto
   *  reconnect za 2 s) — P2P veza i sid ostaju, host dedupuje po sid-u. */
  killSignal(): void {
    this.sig.reconnect()
  }

  /** Bez koda sobe nema ničega — čekamo da se u URL-u pojavi #KOD. */
  private waitRoom(): void {
    if (this.closed) return
    if (roomFromHash() !== '') {
      this.sig.connect()
      return
    }
    this.onStatus(false)
    this.onSigNote?.('nema koda sobe — otvori /play#KOD sa host QR-a')
    this.roomTimer = setTimeout(() => this.waitRoom(), 2000)
  }

  private onSig(m: SigMsg): void {
    switch (m.type) {
      case 'offer':
        this.startPeer(String(m.sdp))
        return
      case 'ice': {
        const peer = this.peer
        if (peer && m.candidate) void peer.ice.add(peer.pc, m.candidate as RTCIceCandidateInit)
        return
      }
      case 'leave':
        // host je otišao — soba je mrtva, veza nema smisla
        this.teardown()
        return
      case 'error':
        this.onSigNote?.(`signalizacija: ${String(m.reason)}`)
        return
      default:
        return
    }
  }

  /** Offer od hosta: pravi PC, odgovara, veže oba kanala. */
  private startPeer(sdp: string): void {
    // dupli offer (host tab reload?) — isključi starog pre novog
    if (this.peer) {
      this.onStatus(false)
      try {
        this.peer.pc.close()
      } catch {
        // već zatvoren
      }
      this.peer = null
    }
    const pc = newPeerConnection()
    const peer: PeerChannels = { pc, ctrl: null, events: null, ice: new IceQueue() }
    this.peer = peer
    this.lastPong = 0

    pc.ondatachannel = (e) => {
      const ch = e.channel
      if (ch.label !== 'ctrl' && ch.label !== 'events') return
      if (ch.label === 'ctrl') peer.ctrl = ch
      else peer.events = ch
      ch.onmessage = (raw) => {
        if (ch.label === 'ctrl') this.lastPong = Date.now()
        try {
          this.onMessage(JSON.parse(String(raw.data)))
        } catch {
          return
        }
      }
      ch.onclose = () => {
        // ctrl je nosilac veze — njegov kraj znači kraj svirke;
        // events kanal je unreliable i host ga ne zatvara posebno
        if (ch.label === 'ctrl') this.teardown()
      }
      ch.onopen = () => this.maybeLinkUp(peer)
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) this.sig.send({ type: 'ice', to: 'host', candidate: e.candidate })
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') this.teardown()
    }

    pc.setRemoteDescription({ type: 'offer', sdp })
      .then(async () => {
        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        this.sig.send({ type: 'answer', to: 'host', sdp: pc.localDescription?.sdp })
        await peer.ice.flushTo(pc)
      })
      .catch(() => this.teardown())
  }

  private maybeLinkUp(peer: PeerChannels): void {
    // oba kanala moraju biti gore pre prvog hello/ping
    if (peer.ctrl?.readyState === 'open' && peer.events?.readyState === 'open') {
      this.linkUp(peer)
    }
  }

  private linkUp(peer: PeerChannels): void {
    if (this.up || this.peer !== peer) return
    this.up = true
    this.lastPong = Date.now()
    this.onStatus(true)
    this.onOpen?.() // phone.ts ovde šalje hello + prvi ping
  }

  /** Veza pala: PC se ne obnavlja — telefon ide ponovo kroz signalizaciju
   *  (novi socket → novi join → host pravi novi offer; ~1–2 s ICE/DTLS). */
  private teardown(): void {
    if (this.peer) {
      try {
        this.peer.pc.close()
      } catch {
        // već zatvoren
      }
      this.peer = null
    }
    this.up = false
    this.onStatus(false)
    if (!this.closed) this.sig.reconnect() // close → auto-reconnect za 2 s
  }
}
