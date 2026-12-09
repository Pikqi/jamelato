// LAN test (faza 0, PLAN-WEBRTC.md): sirove brojke za go/no-go presudu.
//
//  - RTCPeerConnection BEZ STUN/TURN — da vidimo da ICE 'host' kandidati
//    (mDNS *.local) prolaze sami na ciljnoj mreži; svi kandidati se loguju
//  - ping preko data channel-a (telefon → host → odgovor) na izabranom
//    kanalu: ctrl (ordered/reliable) ili events (unordered, maxRetransmits 0)
//  - RTT uzorci: min/mediana/p95/max + poslato/primljeno (gubitak na
//    unreliable kanalu je vidljiv i merljiv)
//
// Signalizaciju koristi istu kao aplikacija (/sig), ali P2P je potpuno
// istovetan onome u igri: bez servera za adrese, dva kanala po vezi.
// Parametri iz URL-a (?role=phone&room=AB12&channel=events&rate=50&
// duration=10&autostart=1) — za ručno merenje i za e2e test.

import {
  CH_CTRL,
  CH_EVENTS,
  IceQueue,
  createCtrlChannel,
  createEventsChannel,
  newPeerConnection,
  sessionId,
  trySend,
} from '../shared/rtc'
import { SigClient, type SigMsg } from '../shared/sig'

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!
const out = $('#out')
const resultEl = $('#result')
const roleSel = $<HTMLSelectElement>('#role')
const roomEl = $<HTMLInputElement>('#room')
const channelSel = $<HTMLSelectElement>('#channel')
const rateEl = $<HTMLInputElement>('#rate')
const durationEl = $<HTMLInputElement>('#duration')

function log(line: string): void {
  out.textContent = `${new Date().toLocaleTimeString()} ${line}\n${out.textContent}`
  if (out.textContent.length > 20000) out.textContent = out.textContent.slice(0, 10000)
}

const qs = new URLSearchParams(location.search)
if (qs.get('role')) roleSel.value = qs.get('role')!
if (qs.get('room')) roomEl.value = qs.get('room')!
if (qs.get('channel')) channelSel.value = qs.get('channel')!
if (qs.get('rate')) rateEl.value = qs.get('rate')!
if (qs.get('duration')) durationEl.value = qs.get('duration')!

const CODE = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
function newCode(): string {
  let c = ''
  for (let i = 0; i < 4; i++) c += CODE[Math.floor(Math.random() * CODE.length)]
  return c
}
$('#gen').addEventListener('click', () => (roomEl.value = newCode()))

/** Statistika uzoraka — ista logika kao stats.ts, ali lokalna (bez import-a
 *  host modula da stranica ostane samostalna). */
function summary(v: number[]): string {
  if (v.length === 0) return 'nema uzoraka'
  const s = [...v].sort((a, b) => a - b)
  const med = s.length % 2 === 1 ? s[s.length >> 1] : (s[s.length >> 1] - 1 + s[s.length >> 1]) / 2
  const p95 = s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]
  const fmt = (x: number) => `${x.toFixed(2)} ms`
  return `min ${fmt(s[0])} · med ${fmt(med)} · p95 ${fmt(p95)} · max ${fmt(s[s.length - 1])}  (n=${v.length})`
}

interface Peer {
  pc: RTCPeerConnection
  ctrl: RTCDataChannel
  events: RTCDataChannel
  ice: IceQueue
}

export class LanTest {
  private sig = new SigClient(
    (m) => this.onSig(m),
    () => log('signalizacija pala — pokušavam ponovo'),
  )
  private peer: Peer | null = null
  private sid = sessionId()
  private isHost = false
  private runTimer: ReturnType<typeof setInterval> | null = null
  private stopTimer: ReturnType<typeof setTimeout> | null = null
  private sent = 0
  private received = 0
  private rtts: number[] = []
  private hostPings = 0
  private candidates = new Set<string>()

  start(): void {
    const room = roomEl.value.trim().toUpperCase()
    if (!/^[A-Z0-9]{4,6}$/.test(room)) {
      log('neispravan kod sobe')
      return
    }
    this.isHost = roleSel.value === 'host'
    this.sig.onOpen = () => {
      this.sig.send({
        type: 'join',
        room,
        role: this.isHost ? 'host' : 'phone',
        sid: this.sid,
      })
    }
    log(`signalizacija: povezujem se (soba ${room}, ${this.isHost ? 'host' : 'telefon'})`)
    this.sig.connect()
    if (!this.isHost) {
      // telefon meri; host samo odgovara (i loguje kandidate)
    }
  }

  private onSig(m: SigMsg): void {
    switch (m.type) {
      case 'error':
        log(`server: ${String(m.reason)}`)
        return
      case 'offer':
        this.acceptOffer(String(m.sdp))
        return
      case 'answer': {
        const p = this.peer
        if (p && p.pc.signalingState !== 'stable') {
          p.pc
            .setRemoteDescription({ type: 'answer', sdp: String(m.sdp) })
            .then(() => p.ice.flushTo(p.pc))
            .catch((e) => log(`answer greška: ${String(e)}`))
        }
        return
      }
      case 'ice': {
        const p = this.peer
        if (p && m.candidate) void p.ice.add(p.pc, m.candidate as RTCIceCandidateInit)
        return
      }
      case 'peer':
        if (this.isHost) this.makePeer(String(m.id))
        return
      case 'leave':
        log('druga strana je pala — veza prekinuta')
        this.stopRun()
        return
      default:
        return
    }
  }

  private logCandidate(c: RTCIceCandidate): void {
    // faza 0: da li su host kandidati mDNS (*.local)? da li ih ima uopšte?
    const parts = c.candidate.split(' ')
    const typ = parts[parts.length - 1] === 'typ' ? '?' : parts[7] ?? '?'
    const addr = parts[4] ?? '?'
    const line = `ICE ${typ} ${addr}:${parts[5] ?? ''} (${c.protocol})`
    if (!this.candidates.has(line)) {
      this.candidates.add(line)
      log(line)
    }
  }

  /** Host: kanali pravljeni lokalno (createDataChannel), postoje odmah. */
  private wireHost(peer: Peer): void {
    const pc = peer.pc
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.logCandidate(e.candidate)
        this.sig.send({ type: 'ice', to: this.peerSigId, candidate: e.candidate })
      }
    }
    pc.onconnectionstatechange = () => {
      log(`PC: ${pc.connectionState}`)
      if (pc.connectionState === 'failed') this.stopRun()
      if (pc.connectionState === 'connected') log('veza gore — čekam pingove i odgovaram')
    }
    const hook = (label: string, ch: RTCDataChannel) => {
      ch.onmessage = (raw) => this.onChannelMsg(label, ch, raw, peer)
      ch.onopen = () => {
        log(`${label} kanal otvoren`)
        this.maybeStartRun(peer)
      }
    }
    hook(CH_CTRL, peer.ctrl)
    hook(CH_EVENTS, peer.events)
  }

  private peerSigId = ''

  /** Host: napravi peer + offer kad se telefon javi. */
  private makePeer(sigId: string): void {
    this.peerSigId = sigId
    const pc = newPeerConnection()
    const peer: Peer = {
      pc,
      ctrl: createCtrlChannel(pc),
      events: createEventsChannel(pc),
      ice: new IceQueue(),
    }
    this.peer = peer
    this.wireHost(peer)
    log('telefon se javio — pravim offer (bez STUN-a)')
    pc.createOffer()
      .then(async (o) => {
        await pc.setLocalDescription(o)
        this.sig.send({ type: 'offer', to: sigId, sdp: pc.localDescription?.sdp })
      })
      .catch((e) => log(`offer greška: ${String(e)}`))
  }

  /** Telefon: primi offer, odgovori. Kanali se kače tek kad stignu
   *  (ondatachannel) — wire() na njih ne sme da dira pre toga. */
  private acceptOffer(sdp: string): void {
    if (this.peer) {
      try {
        this.peer.pc.close()
      } catch {
        // već zatvoren
      }
    }
    const pc = newPeerConnection()
    const peer: Peer = {
      pc,
      ctrl: null as unknown as RTCDataChannel,
      events: null as unknown as RTCDataChannel,
      ice: new IceQueue(),
    }
    this.peer = peer
    pc.ondatachannel = (e) => {
      if (e.channel.label === CH_CTRL) peer.ctrl = e.channel
      else if (e.channel.label === CH_EVENTS) peer.events = e.channel
      const label = e.channel.label === CH_CTRL ? CH_CTRL : CH_EVENTS
      e.channel.onmessage = (raw) => this.onChannelMsg(label, e.channel, raw, peer)
      e.channel.onopen = () => {
        log(`${label} kanal otvoren`)
        this.maybeStartRun(peer)
      }
    }
    // wire() bez kanala: samo ICE i connection state
    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.logCandidate(ev.candidate)
        this.sig.send({ type: 'ice', to: 'host', candidate: ev.candidate })
      }
    }
    pc.onconnectionstatechange = () => {
      log(`PC: ${pc.connectionState}`)
      if (pc.connectionState === 'failed') this.stopRun()
    }
    pc.setRemoteDescription({ type: 'offer', sdp })
      .then(async () => {
        const a = await pc.createAnswer()
        await pc.setLocalDescription(a)
        this.sig.send({ type: 'answer', to: 'host', sdp: pc.localDescription?.sdp })
        await peer.ice.flushTo(pc)
      })
      .catch((e) => log(`answer greška: ${String(e)}`))
  }

  /** echo (host) / rtt (telefon) po poruci sa kanala; host Echo koristi isti kanal. */
  private onChannelMsg(
    label: string,
    ch: RTCDataChannel,
    raw: MessageEvent,
    _peer: Peer,
  ): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(String(raw.data))
    } catch {
      return
    }
    if (msg.type === 'lanping') {
      this.hostPings++
      // odgovor na istom kanalu, ali sa PROMENJENIM tipom — vraćanje istog
      // tipa pravi beskonačnu ping-pong petlju između strana
      trySend(ch, { ...msg, type: 'lanpong' })
    } else if (msg.type === 'lanpong') {
      const t = msg.t as number
      this.rtts.push(performance.now() - t)
      this.received++
    }
  }

  /** Merenje starta tek kad je izabrani kanal otvoren (a ne na 'connected' —
   *  kanal može da ostane par ms kasnije). */
  private maybeStartRun(peer: Peer): void {
    if (this.isHost) {
      if (peer.pc.connectionState === 'connected') log('veza gore — čekam pingove i odgovaram')
      return
    }
    if (this.runTimer !== null) return
    const ch = channelSel.value === CH_EVENTS ? peer.events : peer.ctrl
    if (!ch || ch.readyState !== 'open') return
    const rate = Math.max(1, Number(rateEl.value) || 50)
    const durationS = Math.max(1, Number(durationEl.value) || 10)
    const channel = channelSel.value
    log(`merim: ${rate} ping/s na ${channel} kanalu, ${durationS} s`)
    this.sent = 0
    this.received = 0
    this.rtts = []
    this.runTimer = setInterval(() => {
      this.sent++
      trySend(ch, { type: 'lanping', t: performance.now() })
    }, 1000 / rate)
    this.stopTimer = setTimeout(() => this.finish(), durationS * 1000)
  }

  private stopRun(): void {
    if (this.runTimer !== null) clearInterval(this.runTimer)
    if (this.stopTimer !== null) clearTimeout(this.stopTimer)
    this.runTimer = null
    this.stopTimer = null
  }

  private finish(): void {
    this.stopRun()
    // grace period: poslednji ping ide u istom ticku u kom ističe trajanje,
    // pa njegov pong stigne par ms kasnije — brojke se zamrzavaju tek kad
    // poruke u letu stignu (reliable kanal garantuje dostavu)
    setTimeout(() => this.report(), 500)
  }

  private report(): void {
    const loss = this.sent - this.received
    const lines = [
      `kanal: ${channelSel.value}  ·  poslato ${this.sent}  ·  primljeno ${this.received}  ·  izgubljeno ${loss}`,
      `rtt: ${summary(this.rtts)}`,
    ]
    resultEl.textContent = lines.join('\n')
    log(`REZULTAT: ${lines.join(' | ')}`)
    // ručka za e2e test (test/e2e-lan.mjs)
    ;(window as unknown as { __lan?: unknown }).__lan = {
      channel: channelSel.value,
      sent: this.sent,
      received: this.received,
      loss,
      rtts: this.rtts,
      candidates: [...this.candidates],
      hostPings: this.hostPings,
    }
  }

  get isHostRunning(): boolean {
    return this.isHost
  }

  /** Za host stranu: rezultat se povlači kad se veza prekine ili ručno. */
  hostResult(): string {
    return `primljenih pingova: ${this.hostPings}  ·  kandidata: ${this.candidates.size}`
  }
}

const test = new LanTest()
;(window as unknown as { __lanTest?: LanTest }).__lanTest = test
$('#start').addEventListener('click', () => test.start())
if (qs.get('autostart') === '1') test.start()
