// Hub (faza 2): logika iz POC server.ts seli u host tab. Jedan
// RTCPeerConnection po telefonu; signalizacija se koristi samo da se
// veza uspostavi (offer/answer/ICE) i kad nešto padne.
//
//  - telefonu dodeljuje playerId (p1, p2, ...) čim krene uspostava veze
//  - sve poruke sa telefona prosleđuje hostu sa ubačenim playerId
//  - poruke hosta sa playerId rutira tom telefonu (npr. pong), inače broadcast
//  - kad veza padne (kanal se zatvorio, ICE fail, heartbeat ćutanje),
//    hostu javlja {"type":"bye","playerId":...} — kao sto je server slao
//  - dedup po sid: telefon koji je izgubio samo signalizaciju (P2P živi)
//    ne dobija novi peer, samo se preusmeri rutiranje za novi soket
//
// Faza 3: getStats() anketiranje (1 Hz) po vezi — RTT para kandidata i
// brojači data kanala — izloženo kroz stats(playerId) za dashboard.

import type { AnyMsg, ToHostMsg } from '../shared/protocol'
import { SigClient, type SigMsg } from '../shared/sig'
import {
  CH_CTRL,
  CH_EVENTS,
  IceQueue,
  channelFor,
  createCtrlChannel,
  createEventsChannel,
  newPeerConnection,
  trySend,
} from '../shared/rtc'

/** Šta host dobija od getStats() po vezi (faza 3). */
export interface RtcStats {
  /** RTT izabranih ICE kandidata u ms (candidate-pair.currentRoundTripTime). */
  rttMs: number | null
  /** Brojači po data kanalu: poslato/primljeno poruka. */
  sent: number
  received: number
  /** ICE stanje veze za prikaz. */
  ice: string
}

interface Peer {
  playerId: string
  sid: string
  /** id telefona u signalizacionoj sobi (menja se kad se telefon javi ponovo) */
  sigId: string
  pc: RTCPeerConnection
  ctrl: RTCDataChannel
  events: RTCDataChannel
  ice: IceQueue
  lastSeen: number
  stats: RtcStats
}

const PING_TIMEOUT_MS = 3000 // telefon kuca ping na 150 ms — 3 s ćutanja = mrtav

export interface HubIO {
  onMessage: (msg: AnyMsg) => void
  onStatus: (up: boolean) => void
  /** Dijagnostika (signalizacione greške, ICE candidate tipovi…). */
  log?: (line: string) => void
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // bez 0O1IL

/** sessionStorage ključ za kod sobe — po tab-u, ne globalno. */
const CODE_KEY = 'elato-room-code'

/** Kod sobe: pamti se po tab-u (sessionStorage) da reload host taba NE
 *  pravi novu sobu — host se javlja starom kodu, a telefoni se kroz
 *  signalizacioni reconnect (~2 s) sami vraćaju u istu sobu. Novi tab
 *  (novi sessionStorage) dobija novi kod. Trka sa starim socket-om na
 *  reloadu (server još vidi starog hosta) rešava se na serveru: error
 *  "već ima hosta" + auto-retry signalizacije na 2 s. */
function pickRoomCode(alphabet: string): string {
  let saved: string | null = null
  try {
    saved = sessionStorage.getItem(CODE_KEY)
  } catch {
    saved = null
  }
  if (saved !== null && /^[A-Z0-9]{4,6}$/.test(saved)) return saved
  let code = ''
  for (let i = 0; i < 4; i++) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)]
  }
  try {
    sessionStorage.setItem(CODE_KEY, code)
  } catch {
    // sessionStorage nedostupan — kod samo neće preživeti reload
  }
  return code
}

export class HostBus {
  /** Kod sobe — host ga generiše i prikazuje kao QR (plan faza 2/5). */
  readonly roomCode: string
  onOpen: (() => void) | null = null // host nema šta da radi na "open" — rezervisano API-ju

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

  constructor(private readonly io: HubIO) {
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

  /** Dijagnostika iz hub-a ide u log host taba (host.ts). */
  setLog(fn: (line: string) => void): void {
    this.logSink = fn
  }

  /** URL koji ide u QR: telefon čita sobu iz #hash-a. */
  get joinUrl(): string {
    return `${location.origin}/play#${this.roomCode}`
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
        // već zatvoren
      }
    }
    this.peers.clear()
  }

  /** Poslednji getStats() snapshot za igrača (faza 3), ili null. */
  stats(playerId: string): RtcStats | null {
    return this.peers.get(playerId)?.stats ?? null
  }

  get peerCount(): number {
    return this.peers.size
  }

  // ---------- signalizacija ----------

  private status(): void {
    // "gore" = signalizacija živi ILI bilo koja P2P veza živi
    // (pad signalizacije ne ubija svirku, plan: rizici)
    this.io.onStatus(this.sigUp || this.peers.size > 0)
  }

  private onSig(m: SigMsg): void {
    switch (m.type) {
      case 'joined':
        this.sigUp = true
        this.status()
        return
      case 'error':
        this.logSink?.(`signalizacija: ${String(m.reason)}`)
        return
      case 'peer':
        this.onPeer(String(m.id), String(m.sid))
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
        // soket telefona je pao, ali P2P možda živi (telefon se javlja ponovo
        // sa istim sid kroz ~2 s) — samo skidamo rutiranje; ako je stvarno
        // mrtav, watchdog (heartbeat) ili close event odrade ostalo
        this.bySigId.delete(String(m.id))
        return
      }
      default:
        return
    }
  }

  /** Signalizacija (re)otvorena → javi se sobi. */
  private sigOpen(): void {
    this.sig.send({ type: 'join', room: this.roomCode, role: 'host' })
  }

  private onPeer(sigId: string, sid: string): void {
    const existing = this.bySid.get(sid)
    if (existing && existing.pc.connectionState !== 'failed') {
      // samo tihi reconnect signalizacije — preusmeri rutiranje
      this.bySigId.delete(existing.sigId)
      existing.sigId = sigId
      this.bySigId.set(sigId, existing)
      this.logSink?.(`${existing.playerId}: ponovo kroz signalizaciju (veza nije prekinuta)`)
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
      lastSeen: Date.now(),
      stats: { rttMs: null, sent: 0, received: 0, ice: 'new' },
    }
    this.peers.set(playerId, peer)
    this.bySid.set(sid, peer)
    this.bySigId.set(sigId, peer)
    this.logSink?.(`${playerId}: telefon se javio (sid ${sid.slice(0, 8)}…) — pravim offer`)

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
        // hub javlja telefonu playerId (welcome, plan protokol)
        trySend(peer.ctrl, { type: 'welcome', playerId })
      }
      this.io.onMessage({ ...msg, playerId } as ToHostMsg)
    }
    peer.ctrl.onmessage = onMsg
    peer.events.onmessage = onMsg

    const dead = () => this.destroy(peer)
    peer.ctrl.onclose = dead
    peer.events.onclose = dead
    pc.onicecandidate = (e) => {
      if (e.candidate) this.sig.send({ type: 'ice', to: sigId, candidate: e.candidate })
    }
    pc.oniceconnectionstatechange = () => {
      peer.stats.ice = pc.iceConnectionState
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') dead()
    }

    pc.createOffer()
      .then(async (offer) => {
        await pc.setLocalDescription(offer)
        this.sig.send({ type: 'offer', to: sigId, sdp: pc.localDescription?.sdp })
      })
      .catch((err) => {
        this.logSink?.(`${playerId}: offer nije uspeo — ${String(err)}`)
        dead()
      })
    this.status()
  }

  /** Veza pala (kanal/ICE/watchdog) → bye ka host logici, počisti sve. */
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
      // već zatvoren
    }
    this.io.onMessage({ type: 'bye', playerId: peer.playerId })
    this.status()
  }

  /** Telefon kuca ping na 150 ms (heartbeat); ćutanje od 3 s = mrtav peer
   *  (i pokriva tab koji je zaspao a da close event nije došao). */
  private watchdog(): void {
    const now = Date.now()
    for (const peer of [...this.peers.values()]) {
      if (now - peer.lastSeen > PING_TIMEOUT_MS) {
        this.logSink?.(`${peer.playerId}: heartbeat ćuti preko ${PING_TIMEOUT_MS} ms — prekidam`)
        this.destroy(peer)
      }
    }
  }

  // ---------- getStats() (faza 3) ----------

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
        // izveštaj nedostupan (veza se baš gasi) — zadrži staro
      }
    }
  }
}
