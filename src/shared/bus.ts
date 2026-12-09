// Transport: same API as a plain message bus —
//   new Bus(isHost, onMessage, onStatus) · onOpen · connect/send/close
// — backed by WebRTC instead of a WebSocket:
//   - signaling (/sig, setup + reconnect only)
//   - P2P data channels: ctrl (ordered/reliable) + events (unordered,
//     maxRetransmits: 0)
//
// The host side of the hub lives in src/host/hub.ts (HostBus); the phone
// is here (PhoneBus) since it has a single connection and nothing to route.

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

/** Shared shape of both implementations — structure, no inheritance (avoids an import cycle). */
interface BusImpl {
  onOpen: (() => void) | null
  connect(): void
  send(msg: unknown): void
  close(): void
}

/** Room code from the phone's #hash (/play#AB12; the QR carries that URL). */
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

  /** E2E/debug probe (phone): kill ONLY the signaling socket — the P2P
   *  connection stays, and the phone quietly re-joins with the same sid. */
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

// ---------- phone ----------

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
  /** for e2e/debug: signaling messages from the server (error/…) */
  onSigNote: ((line: string) => void) | null = null

  constructor(
    private readonly onMessage: (msg: AnyMsg) => void,
    private readonly onStatus: (up: boolean) => void,
  ) {
    this.sig = new SigClient(
      (m) => this.onSig(m),
      () => {
        // signaling down — P2P (if alive) is untouched, the server tells
        // the host about the leave; we re-join once the socket is back
      },
    )
    this.sig.onOpen = () => {
      this.sig.send({ type: 'join', room: roomFromHash(), role: 'phone', sid: this.sid })
    }
  }

  connect(): void {
    this.waitRoom()
    this.pongTimer = setInterval(() => {
      // the phone pings every 150 ms (phone.ts) — if nothing arrives for
      // 3 s, the connection died silently (suspended tab etc.): instead of
      // waiting for a close event, start over through signaling
      if (this.up && this.lastPong !== 0 && Date.now() - this.lastPong > 3000) {
        this.teardown()
      }
    }, 1000)
  }

  send(msg: unknown): void {
    const peer = this.peer
    if (!peer) return
    const ch = channelFor(msg as Record<string, unknown>) === CH_CTRL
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
        // already closed
      }
      this.peer = null
    }
  }

  /** E2E/debug probe: kill only the signaling (socket close → auto
   *  reconnect in 2 s) — the P2P connection and sid stay; the host dedups by sid. */
  killSignal(): void {
    this.sig.reconnect()
  }

/** Without a room code there is nothing to do — wait for #CODE in the URL. */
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
        // the host is gone — the room is dead, the connection is pointless
        this.teardown()
        return
      case 'error':
        this.onSigNote?.(`signalizacija: ${String(m.reason)}`)
        return
      default:
        return
    }
  }

/** Offer from the host: create the PC, answer, wire both channels. */
  private startPeer(sdp: string): void {
    // duplicate offer (host tab reload?) — shut down the old one first
    if (this.peer) {
      this.onStatus(false)
      try {
        this.peer.pc.close()
      } catch {
        // already closed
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
        // ctrl carries the connection — its end means the jam is over;
        // the events channel is unreliable and not closed separately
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
    // both channels must be up before the first hello/ping
    if (peer.ctrl?.readyState === 'open' && peer.events?.readyState === 'open') {
      this.linkUp(peer)
    }
  }

  private linkUp(peer: PeerChannels): void {
    if (this.up || this.peer !== peer) return
    this.up = true
    this.lastPong = Date.now()
    this.onStatus(true)
    this.onOpen?.() // phone.ts sends hello + the first ping here
  }

  /** Connection down: the PC is not revived — the phone goes through
   *  signaling again (new socket → new join → the host makes a new offer;
   *  ~1–2 s of ICE/DTLS). */
  private teardown(): void {
    if (this.peer) {
      try {
        this.peer.pc.close()
      } catch {
        // already closed
      }
      this.peer = null
    }
    this.up = false
    this.onStatus(false)
    if (!this.closed) this.sig.reconnect() // close → auto-reconnect in 2 s
  }
}
