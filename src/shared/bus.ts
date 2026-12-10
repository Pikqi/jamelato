// Transport: same API as a plain message bus —
//   new Bus(isHost, onMessage, onStatus) · onOpen · connect/send/close
// — backed by WebRTC instead of a WebSocket:
//   - signaling (/sig, setup + reconnect only)
//   - P2P data channels: ctrl (ordered/reliable) + events (unordered,
//     maxRetransmits: 0)
//
// The host side of the hub lives in src/host/hub.ts (HostBus); the phone
// is here (PhoneBus) since it has a single connection and nothing to route.

import type { AnyMsg } from './protocol.ts'
import { HostBus } from '../host/hub.ts'
import {
  CH_CTRL,
  IceQueue,
  SETUP_TIMEOUT_MS,
  channelFor,
  newPeerConnection,
  sessionId,
  trySend,
} from './rtc.ts'
import { SigClient, type SigMsg } from './sig.ts'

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
    /** Phone only: stage text for the #status line (where the connection
     *  actually is — a field report becomes a one-line diagnosis). */
    onStage?: (text: string) => void,
  ) {
    this.impl = isHost
      ? new HostBus({ onMessage, onStatus })
      : new PhoneBus(onMessage, onStatus, onStage ?? null)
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
  /** Deadline for the setup (see startPeer) — ICE can hang forever
   *  without ever reaching 'failed'. */
  setupTimer: ReturnType<typeof setTimeout> | null
}

/** A failed setup is retried through signaling at most this many times
 *  (with backoff); a hopeless network must not spin hot. */
const MAX_SETUP_RETRIES = 3
const SETUP_RETRY_MS = [2000, 5000, 10000]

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
  /** Failed setups since the last successful link-up (bounded retry). */
  private setupFails = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /** for e2e/debug: signaling messages from the server (error/…) */
  onSigNote: ((line: string) => void) | null = null

  private readonly onMessage: (msg: AnyMsg) => void
  private readonly onStatus: (up: boolean) => void
  private readonly onStage: ((text: string) => void) | null

  constructor(
    onMessage: (msg: AnyMsg) => void,
    onStatus: (up: boolean) => void,
    onStage: ((text: string) => void) | null = null,
  ) {
    this.onMessage = onMessage
    this.onStatus = onStatus
    this.onStage = onStage
    this.sig = new SigClient(
      (m) => this.onSig(m),
      () => {
        // signaling down — P2P (if alive) is untouched, the server tells
        // the host about the leave; we re-join once the socket is back
      },
    )
    this.sig.onOpen = () => {
      // alive: the host may reuse the existing peer only if the P2P link
      // is still up on this end too (hub.ts onPeer)
      this.sig.send({ type: 'join', room: roomFromHash(), role: 'phone', sid: this.sid, alive: this.up })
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
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.sig.close()
    if (this.peer) {
      this.clearSetupTimer(this.peer)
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
    this.onStage?.('no room code — rescan the host QR')
    this.roomTimer = setTimeout(() => this.waitRoom(), 2000)
  }

  private onSig(m: SigMsg): void {
    switch (m.type) {
      case 'joined':
        // in the room — the host's offer is next; with P2P already alive
        // this is just a silent signaling reconnect, nothing to report
        if (!this.up) this.onStage?.('waiting for the host…')
        return
      case 'offer':
        this.startPeer(String(m.sdp))
        return
      case 'ice': {
        const peer = this.peer
        if (peer && m.candidate) void peer.ice.add(peer.pc, m.candidate as RTCIceCandidateInit)
        return
      }
      case 'leave':
        // the host's SIGNALING socket is gone, which says nothing about the
        // P2P link (an idle proxy timeout, a host-side sig reconnect) — the
        // same reasoning as the hub's handling of a phone leave. A live link
        // stays and the pong watchdog decides; only the room membership is
        // renewed (fresh socket → join, the host dedups by sid). A link
        // still negotiating is dropped: its offerer is gone.
        if (this.up) this.sig.reconnect()
        else this.teardown()
        return
      case 'error':
        this.onSigNote?.(`server: ${String(m.reason)}`)
        this.onStage?.(`server error: ${String(m.reason)}`)
        return
      default:
        return
    }
  }

/** Offer from the host: create the PC, answer, wire both channels. */
  private startPeer(sdp: string): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    // a new offer replaces the link: it must link up (hello + snapshot) again
    this.up = false
    // duplicate offer (host tab reload?) — shut down the old one first
    if (this.peer) {
      this.clearSetupTimer(this.peer)
      this.onStatus(false)
      try {
        this.peer.pc.close()
      } catch {
        // already closed
      }
      this.peer = null
    }
    const pc = newPeerConnection()
    const peer: PeerChannels = { pc, ctrl: null, events: null, ice: new IceQueue(), setupTimer: null }
    this.peer = peer
    this.lastPong = 0
    this.onStage?.('connecting to the host…')
    // ICE can hang forever without ever reaching 'failed' (no usable
    // candidate pair): the setup gets one deadline, then counts as failed
    peer.setupTimer = setTimeout(() => {
      if (this.peer === peer && !this.up) this.failSetup(peer)
    }, SETUP_TIMEOUT_MS)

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
        if (ch.label === 'ctrl' && this.peer === peer) {
          if (this.up) this.teardown()
          else this.failSetup(peer)
        }
      }
      ch.onopen = () => this.maybeLinkUp(peer)
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) this.sig.send({ type: 'ice', to: 'host', candidate: e.candidate })
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState !== 'failed' || this.peer !== peer) return
      if (this.up) this.teardown()
      else this.failSetup(peer)
    }

    pc.setRemoteDescription({ type: 'offer', sdp })
      .then(async () => {
        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        this.sig.send({ type: 'answer', to: 'host', sdp: pc.localDescription?.sdp })
        await peer.ice.flushTo(pc)
      })
      .catch(() => {
        if (this.peer === peer) {
          if (this.up) this.teardown()
          else this.failSetup(peer)
        }
      })
  }

  private clearSetupTimer(peer: PeerChannels): void {
    if (peer.setupTimer !== null) {
      clearTimeout(peer.setupTimer)
      peer.setupTimer = null
    }
  }

  /** Setup failed before the channels ever opened (ICE failed, or the
   *  setup deadline passed): bounded retry through signaling (a new offer)
   *  with backoff. Past the limit the phone stays idle — a hopeless
   *  network must not spin hot, the user has to act (reload, different
   *  WiFi). A link-up resets the counter, so a later mid-jam drop starts
   *  fresh. */
  private failSetup(peer: PeerChannels): void {
    if (this.peer !== peer) return
    this.clearSetupTimer(peer)
    try {
      peer.pc.close()
    } catch {
      // already closed
    }
    this.peer = null
    this.up = false
    this.onStatus(false)
    this.setupFails++
    if (this.setupFails > MAX_SETUP_RETRIES || this.closed) {
      // out of retries — stay idle; the status line tells the user where
      // it is stuck (a reload or another WiFi is the actual fix)
      this.onStage?.(
        'could not reach the host — check the WiFi (guest networks often block direct connections)',
      )
      return
    }
    const delay = SETUP_RETRY_MS[Math.min(this.setupFails - 1, SETUP_RETRY_MS.length - 1)]
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.closed) this.sig.reconnect()
    }, delay)
  }

  private maybeLinkUp(peer: PeerChannels): void {
    // both channels must be up before the first hello/ping
    if (peer.ctrl?.readyState === 'open' && peer.events?.readyState === 'open') {
      this.linkUp(peer)
    }
  }

  private linkUp(peer: PeerChannels): void {
    if (this.up || this.peer !== peer) return
    this.clearSetupTimer(peer)
    this.setupFails = 0 // a mid-jam drop later starts the retry budget fresh
    this.up = true
    this.lastPong = Date.now()
    this.onStatus(true)
    this.onOpen?.() // phone.ts sends hello + the first ping here
  }

  /** Connection down: the PC is not revived — the phone goes through
   *  signaling again (new socket → new join → the host makes a new offer;
   *  ~1–2 s of ICE/DTLS). */
  private teardown(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.peer) {
      this.clearSetupTimer(this.peer)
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
