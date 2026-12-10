// Browser stand-ins for the transport unit tests (hub.test.ts,
// phonebus.test.ts): a WebSocket that records what it sends, an
// RTCPeerConnection whose channels the test opens and closes by hand, and
// a controllable Date.now. install() puts them on globalThis.

export class FakeWebSocket {
  static readonly OPEN = 1
  static all: FakeWebSocket[] = []
  readyState = 0
  sent: Record<string, unknown>[] = []
  closed = false
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null

  readonly url: string

  constructor(url: string) {
    this.url = url
    FakeWebSocket.all.push(this)
  }

  send(text: string): void {
    this.sent.push(JSON.parse(text))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.onclose?.()
  }

  /** Test side: the server accepted the socket. */
  open(): void {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  /** Test side: a message from the server. */
  deliver(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }

  static last(): FakeWebSocket {
    return FakeWebSocket.all[FakeWebSocket.all.length - 1]
  }
}

export class FakeChannel {
  readyState = 'connecting'
  sent: Record<string, unknown>[] = []
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null

  readonly label: string

  constructor(label: string) {
    this.label = label
  }

  send(text: string): void {
    this.sent.push(JSON.parse(text))
  }

  open(): void {
    this.readyState = 'open'
    this.onopen?.()
  }

  close(): void {
    this.readyState = 'closed'
    this.onclose?.()
  }

  receive(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
}

export class FakePC {
  static all: FakePC[] = []
  connectionState = 'new'
  iceConnectionState = 'new'
  signalingState = 'stable'
  localDescription: { type: string; sdp: string } | null = null
  closed = false
  channels: FakeChannel[] = []
  onicecandidate: ((e: { candidate: unknown }) => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  onconnectionstatechange: (() => void) | null = null
  ondatachannel: ((e: { channel: FakeChannel }) => void) | null = null

  constructor() {
    FakePC.all.push(this)
  }

  createDataChannel(label: string): FakeChannel {
    const ch = new FakeChannel(label)
    this.channels.push(ch)
    return ch
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: 'offer', sdp: 'offer-sdp' }
  }

  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: 'answer', sdp: 'answer-sdp' }
  }

  async setLocalDescription(d: { type: string; sdp: string }): Promise<void> {
    this.localDescription = d
    if (d.type === 'offer') this.signalingState = 'have-local-offer'
  }

  async setRemoteDescription(): Promise<void> {}

  async addIceCandidate(): Promise<void> {}

  async getStats(): Promise<Map<string, unknown>> {
    return new Map()
  }

  close(): void {
    this.closed = true
    this.connectionState = 'closed'
  }

  /** Phone side: the host's channels arrive. */
  announce(label: string): FakeChannel {
    const ch = new FakeChannel(label)
    this.channels.push(ch)
    this.ondatachannel?.({ channel: ch })
    return ch
  }

  static last(): FakePC {
    return FakePC.all[FakePC.all.length - 1]
  }
}

export const clock = { now: 1_000_000 }

export function install(hash = ''): void {
  const g = globalThis as Record<string, unknown>
  g.WebSocket = FakeWebSocket
  g.RTCPeerConnection = FakePC
  g.location = { protocol: 'http:', host: 'localhost', origin: 'http://localhost', hash }
  const store = new Map<string, string>()
  g.sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  }
  g.__LAN_HOST__ = null
  Date.now = () => clock.now
}

/** Lets the promise chains (createOffer → setLocalDescription → send) run. */
export const settle = () => new Promise((r) => setTimeout(r, 0))
