// Hub: one RTCPeerConnection per phone, living in the host tab.
// Signaling is only used to establish the connection (offer/answer/ICE)
// and to recover from drops.
//
//  - assigns a playerId (p1, p2, ...) to each phone as soon as its
//    connection setup starts
//  - forwards every phone message to the host with playerId attached
//  - routes host messages with a playerId to that phone (e.g. pong),
//    otherwise broadcasts
//  - when a connection dies (channel closed, ICE failure, heartbeat
//    silence), reports {"type":"bye","playerId":...} to the host
//  - dedups by sid: a phone that lost only its signaling (P2P alive) gets
//    no new peer — routing just switches to the new socket. The peer is
//    reused only when BOTH ends say the link is up (the phone's `alive`
//    in its join, the host's open ctrl): a phone that tore its link down
//    while the host has not noticed yet would otherwise wait forever for
//    an offer that never comes.
//
// getStats() is polled once per second for RTT and data-channel counters,
// exposed through stats(playerId) for the dashboard.

import type { AnyMsg, ToHostMsg } from '../shared/protocol.ts'
import { DEFAULT_INSTRUMENT, isInstrumentId, type InstrumentId } from '../shared/instruments.ts'
import { SigClient, type SigMsg } from '../shared/sig.ts'
import { joinOrigin } from '../shared/joinUrl.ts'
import {
  CH_CTRL,
  CH_EVENTS,
  IceQueue,
  SETUP_TIMEOUT_MS,
  createCtrlChannel,
  createEventsChannel,
  newPeerConnection,
  trySend,
} from '../shared/rtc.ts'

/** Per-connection snapshot of what getStats() returns. */
export interface RtcStats {
  /** RTT of the selected ICE candidate pair in ms. */
  rttMs: number | null
  /** Data-channel counters: messages sent/received. */
  sent: number
  received: number
  /** ICE connection state, for display. */
  ice: string
}

interface Peer {
  playerId: string
  sid: string
  /** Phone's id in the signaling room (changes when the phone re-joins) */
  sigId: string
  pc: RTCPeerConnection
  ctrl: RTCDataChannel
  events: RTCDataChannel
  ice: IceQueue
  /** Last message from the phone; null until the first one arrives */
  lastSeen: number | null
  createdAt: number
  stats: RtcStats
}

const PING_TIMEOUT_MS = 3000 // phones ping every 150 ms — 3 s of silence is dead
/** A peer still negotiating has sent nothing yet; it must outlive the
 *  phone's own setup deadline, or the host kills setups the phone would
 *  still finish. */
const HOST_SETUP_TIMEOUT_MS = SETUP_TIMEOUT_MS + PING_TIMEOUT_MS

export interface HubIO {
  onMessage: (msg: AnyMsg) => void
  onStatus: (up: boolean) => void
  /** Diagnostics (signaling errors, ICE candidate types...). */
  log?: (line: string) => void
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // no 0O1IL

/** sessionStorage key for the room code — per tab, not global. */
const CODE_KEY = 'elato-room-code'

/** Room code persisted per tab (sessionStorage) so that reloading the
 *  host tab does NOT create a new room — the host re-joins the old code
 *  and the phones find their way back via signaling reconnect (~2 s).
 *  A new tab (fresh sessionStorage) gets a new code. The reload race with
 *  the stale socket (the server still sees the old host) is settled on
 *  the server: "already has a host" error + signaling auto-retry. */
function pickRoomCode(alphabet: string): string {
  let saved: string | null = null
  try {
    saved = sessionStorage.getItem(CODE_KEY)
  } catch {
    saved = null
  }
  if (saved !== null && /^[A-Z0-9]{4,6}$/.test(saved)) return saved
  let code = ''
  // 6 chars from a 31-char alphabet ≈ 887M codes — 4 was brute-forceable
  // over WS joins (a live room is distinguishable by the host-taken error)
  for (let i = 0; i < 6; i++) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)]
  }
  try {
    sessionStorage.setItem(CODE_KEY, code)
  } catch {
    // sessionStorage unavailable — the code just won't survive a reload
  }
  return code
}

export class HostBus {
  /** Room code — generated here, shown as a QR code. */
  readonly roomCode: string
  onOpen: (() => void) | null = null // nothing to do on "open" — reserved for API symmetry
  /** Host-level veto over the instrument declared in hello (set by host.ts
   *  before connect; e.g. the pedal is exclusive — one owner). The returned
   *  id is what the phone must actually play: it is echoed in welcome and
   *  must also drive the host's routing. */
  confirmInstrument: ((playerId: string, instrument: InstrumentId) => InstrumentId) | null = null

  private readonly sig: SigClient
  private readonly peers = new Map<string, Peer>() // playerId → peer
  private readonly bySid = new Map<string, Peer>()
  private readonly bySigId = new Map<string, Peer>()
  private playerCounter = 0
  private closed = false
  private sigUp = false
  private logSink: ((line: string) => void) | null
  private statsTimer: ReturnType<typeof setInterval> | null = null
  private watchdogTimer: ReturnType<typeof setInterval> | null = null

  private readonly io: HubIO

  constructor(io: HubIO) {
    this.io = io
    this.roomCode = pickRoomCode(CODE_ALPHABET)
    this.sig = new SigClient(
      (m) => this.onSig(m),
      () => {
        this.sigUp = false
        this.bySigId.clear()
        this.status()
      },
    )
    this.sig.onOpen = () => this.sigOpen()
    this.logSink = io.log ?? null
  }

  /** Hub diagnostics go to the host tab log (host.ts). */
  setLog(fn: (line: string) => void): void {
    this.logSink = fn
  }

  /** URL for the QR code: the phone reads the room from the #hash. */
  get joinUrl(): string {
    return `${joinOrigin(location.origin, __LAN_HOST__)}/play#${this.roomCode}`
  }

  connect(): void {
    this.sig.connect()
    this.statsTimer = setInterval(() => void this.pollStats(), 1000)
    this.watchdogTimer = setInterval(() => this.watchdog(), 1000)
  }

  send(msg: unknown): void {
    const m = msg as { playerId?: unknown }
    if (typeof m.playerId === 'string') {
      const peer = this.peers.get(m.playerId)
      if (peer) trySend(peer.ctrl, m)
    } else {
      for (const peer of this.peers.values()) trySend(peer.ctrl, m)
    }
  }

  close(): void {
    this.closed = true
    if (this.statsTimer !== null) clearInterval(this.statsTimer)
    if (this.watchdogTimer !== null) clearInterval(this.watchdogTimer)
    this.sig.close()
    for (const p of this.peers.values()) {
      try {
        p.pc.close()
      } catch {
        // already closed
      }
    }
    this.peers.clear()
  }

  /** Latest getStats() snapshot for a player, or null. */
  stats(playerId: string): RtcStats | null {
    return this.peers.get(playerId)?.stats ?? null
  }

  get peerCount(): number {
    return this.peers.size
  }

  // ---------- signaling ----------

  private status(): void {
    // "up" = signaling is alive OR any P2P connection is alive
    // (signaling going down does not stop the jam)
    this.io.onStatus(this.sigUp || this.peers.size > 0)
  }

  private onSig(m: SigMsg): void {
    switch (m.type) {
      case 'joined':
        this.sigUp = true
        this.status()
        return
      case 'error':
        this.logSink?.(`signaling: ${String(m.reason)}`)
        return
      case 'peer':
        this.onPeer(String(m.id), String(m.sid), m.alive === true)
        return
      case 'answer': {
        const peer = this.bySigId.get(String(m.from))
        if (peer && peer.pc.signalingState !== 'stable') {
          peer.pc
            .setRemoteDescription({ type: 'answer', sdp: String(m.sdp) })
            .then(() => peer.ice.flushTo(peer.pc))
            .catch((err) => this.logSink?.(`answer: ${String(err)}`))
        }
        return
      }
      case 'ice': {
        const peer = this.bySigId.get(String(m.from))
        if (peer && m.candidate) void peer.ice.add(peer.pc, m.candidate as RTCIceCandidateInit)
        return
      }
      case 'leave': {
        // the phone's signaling socket dropped, but P2P may be alive (the
        // phone re-joins with the same sid within ~2 s) — only remove the
        // routing; if it is really dead, the watchdog or close event
        // finishes the job
        this.bySigId.delete(String(m.id))
        return
      }
      default:
        return
    }
  }

  /** Signaling (re)opened → join the room. */
  private sigOpen(): void {
    this.sig.send({ type: 'join', room: this.roomCode, role: 'host' })
  }

  private onPeer(sigId: string, sid: string, alive: boolean): void {
    const existing = this.bySid.get(sid)
    if (existing && alive && existing.ctrl.readyState === 'open') {
      // just a silent signaling reconnect — switch the routing
      this.bySigId.delete(existing.sigId)
      existing.sigId = sigId
      this.bySigId.set(sigId, existing)
      this.logSink?.(`${existing.playerId}: back through signaling (connection was not dropped)`)
      return
    }
    if (existing) this.destroy(existing)

    const playerId = `p${++this.playerCounter}`
    const pc = newPeerConnection()
    const peer: Peer = {
      playerId,
      sid,
      sigId,
      pc,
      ctrl: createCtrlChannel(pc),
      events: createEventsChannel(pc),
      ice: new IceQueue(),
      lastSeen: null,
      createdAt: Date.now(),
      stats: { rttMs: null, sent: 0, received: 0, ice: 'new' },
    }
    this.peers.set(playerId, peer)
    this.bySid.set(sid, peer)
    this.bySigId.set(sigId, peer)
    this.logSink?.(`${playerId}: phone checked in (sid ${sid.slice(0, 8)}…) — creating the offer`)

    const onMsg = (raw: MessageEvent) => {
      peer.lastSeen = Date.now()
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(String(raw.data))
      } catch {
        return
      }
      if (typeof msg.type !== 'string') return
      if (msg.type === 'hello') {
        // tell the phone its playerId (welcome) and echo its instrument
        // back (validated — an unknown id degrades to the default, a host
        // veto e.g. the taken pedal downgrades to the confirmed id);
        // the hello's req rides along so the phone can match the answer
        // to the hello it answers (a stale answer must not undo a pick)
        const instrument = isInstrumentId(msg.instrument) ? msg.instrument : DEFAULT_INSTRUMENT
        const confirmed = this.confirmInstrument?.(playerId, instrument) ?? instrument
        trySend(peer.ctrl, {
          type: 'welcome',
          playerId,
          instrument: confirmed,
          req: typeof msg.req === 'number' ? msg.req : undefined,
        })
      }
      this.io.onMessage({ ...msg, playerId } as ToHostMsg)
    }
    peer.ctrl.onmessage = onMsg
    peer.events.onmessage = onMsg

    const dead = () => this.destroy(peer)
    peer.ctrl.onclose = dead
    peer.events.onclose = dead
    pc.onicecandidate = (e) => {
      if (e.candidate) this.sig.send({ type: 'ice', to: peer.sigId, candidate: e.candidate })
    }
    pc.oniceconnectionstatechange = () => {
      peer.stats.ice = pc.iceConnectionState
      if (pc.iceConnectionState === 'failed') {
        // field debugging needs this line: a phone stuck on "connecting…"
        // with no card on the host is almost always this
        this.logSink?.(
          `${peer.playerId}: ICE failed — no usable network path (guest/isolated WiFi often blocks direct connections)`,
        )
        // 'failed' is terminal — nothing can arrive on this PC — but the
        // peer is kept so its dashboard card shows the failed state until
        // the phone re-joins through signaling (same sid → destroy + a
        // fresh peer) or the heartbeat watchdog drops it
      } else if (pc.iceConnectionState === 'closed') dead()
    }

    pc.createOffer()
      .then(async (offer) => {
        await pc.setLocalDescription(offer)
        this.sig.send({ type: 'offer', to: peer.sigId, sdp: pc.localDescription?.sdp })
      })
      .catch((err) => {
        this.logSink?.(`${playerId}: offer failed — ${String(err)}`)
        dead()
      })
    this.status()
  }

  /** Connection died (channel/ICE/watchdog) → bye to the host logic and cleanup. */
  private destroy(peer: Peer): void {
    if (!this.peers.has(peer.playerId)) return
    this.peers.delete(peer.playerId)
    if (this.bySid.get(peer.sid) === peer) this.bySid.delete(peer.sid)
    for (const [id, p] of this.bySigId) if (p === peer) this.bySigId.delete(id)
    peer.ctrl.onclose = null
    peer.events.onclose = null
    try {
      peer.pc.close()
    } catch {
      // already closed
    }
    this.io.onMessage({ type: 'bye', playerId: peer.playerId })
    this.status()
  }

  /** Phones ping every 150 ms (heartbeat); 3 s of silence = dead peer
   *  (also covers a tab that fell asleep without a close event). A peer
   *  that never sent anything is still negotiating and gets the setup
   *  deadline instead. */
  private watchdog(): void {
    const now = Date.now()
    for (const peer of [...this.peers.values()]) {
      if (peer.lastSeen === null) {
        if (now - peer.createdAt > HOST_SETUP_TIMEOUT_MS) {
          this.logSink?.(`${peer.playerId}: connection setup took over ${HOST_SETUP_TIMEOUT_MS} ms — dropping it`)
          this.destroy(peer)
        }
      } else if (now - peer.lastSeen > PING_TIMEOUT_MS) {
        this.logSink?.(`${peer.playerId}: heartbeat silent for over ${PING_TIMEOUT_MS} ms — dropping it`)
        this.destroy(peer)
      }
    }
  }

  // ---------- getStats() polling ----------

  private async pollStats(): Promise<void> {
    for (const peer of this.peers.values()) {
      if (peer.pc.connectionState === 'closed') continue
      try {
        const report = await peer.pc.getStats()
        let rttMs: number | null = null
        let sent = 0
        let received = 0
        report.forEach((r) => {
          const s = r as {
            type: string
            label?: string
            state?: string
            selected?: boolean
            nominated?: boolean
            currentRoundTripTime?: number
            messagesSent?: number
            messagesReceived?: number
          }
          if (s.type === 'candidate-pair' && (s.selected === true || (s.state === 'succeeded' && s.nominated === true))) {
            if (typeof s.currentRoundTripTime === 'number') rttMs = s.currentRoundTripTime * 1000
          }
          if (s.type === 'data-channel' && (s.label === CH_CTRL || s.label === CH_EVENTS)) {
            sent += s.messagesSent ?? 0
            received += s.messagesReceived ?? 0
          }
        })
        peer.stats = { rttMs, sent, received, ice: peer.pc.iceConnectionState }
      } catch {
        // report unavailable (connection is closing) — keep the old one
      }
    }
  }
}
