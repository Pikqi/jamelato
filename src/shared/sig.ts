// Signalizacioni klijent (faza 2): WebSocket do /sig uz isti prost
// auto-reconnect kao stari WS bus (pokušaj na svakih 2 s).
//
// Uloga signalizacije je samo uspostava i reconnect veze: offer/answer/ICE
// dok kanali ne oglene, posle toga server ne vidi saobraćaj. Pad
// signalizacije dok P2P živi ne dira podatke — pozivaoc (bus/hub) odlučuje
// šta znači "veza gore/dole".

export interface SigMsg {
  type: string
  [key: string]: unknown
}

export class SigClient {
  private ws: WebSocket | null = null
  private closed = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  /** Poziva se na svako (ponovno) otvaranje — tu treba poslati join. */
  onOpen: (() => void) | null = null

  constructor(
    private readonly onMessage: (msg: SigMsg) => void,
    /** Signalizacija pala (i pokušava ponovo sama za 2 s). */
    private readonly onDown: () => void,
  ) {}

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
        // ne-JSON: ignoriši
      }
    }
  }

  /** Svaki ponovni join mora iz novog soketa (server pamti join po soketu). */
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
