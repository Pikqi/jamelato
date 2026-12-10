// Signaling client: WebSocket to /sig with plain auto-reconnect
// (retry every 2 s).
//
// Signaling only sets up and reconnects the P2P connection: offer/answer/
// ICE until the channels are open, after which the server sees no traffic.
// Signaling going down while P2P is alive does not touch data — the caller
// (bus/hub) decides what "connection up/down" means.

export interface SigMsg {
  type: string
  [key: string]: unknown
}

export class SigClient {
  private ws: WebSocket | null = null
  private closed = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  /** Called on every (re)open — this is where join belongs. */
  onOpen: (() => void) | null = null

  private readonly onMessage: (msg: SigMsg) => void
  /** Signaling is down (and retries on its own after 2 s). */
  private readonly onDown: () => void

  constructor(onMessage: (msg: SigMsg) => void, onDown: () => void) {
    this.onMessage = onMessage
    this.onDown = onDown
  }

  connect(): void {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${proto}//${location.host}/sig`)
    this.ws = ws
    ws.onopen = () => this.onOpen?.()
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null
      this.onDown()
      if (!this.closed && this.retryTimer === null) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null
          if (!this.closed) this.connect()
        }, 2000)
      }
    }
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data as string)
        if (typeof msg === 'object' && msg !== null) this.onMessage(msg)
      } catch {
        // not JSON: ignore
      }
    }
  }

  /** Every re-join must go through a fresh socket (the server tracks joins per socket). */
  reconnect(): void {
    this.ws?.close()
  }

  send(msg: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg))
  }

  close(): void {
    this.closed = true
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.ws?.close()
  }
}
