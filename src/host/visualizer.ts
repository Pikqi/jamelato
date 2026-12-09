// Master-output visualizer: a vertical oscilloscope overlaid on the
// whole host page — the canvas covers the screen (pointer-events: none),
// time flows top→down (the newest sample at the bottom) and the waveform
// is the horizontal displacement of the line running down the middle.
// Fed by the AnalyserNode tapped off the master gain
// (AudioHost.analyserNode) — post-compressor, post-gain, i.e. exactly
// what the speakers get. No library: the AnalyserNode is native Web
// Audio and the drawing is one stroke per frame.

export class Visualizer {
  private readonly ctx2d: CanvasRenderingContext2D | null
  private buf: Float32Array | null = null

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly getAnalyser: () => AnalyserNode | null,
  ) {
    this.ctx2d = canvas.getContext('2d')
    const loop = () => {
      this.draw()
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  }

  private draw(): void {
    const c = this.ctx2d
    if (!c) return
    const dpr = window.devicePixelRatio || 1
    const w = Math.round(this.canvas.clientWidth * dpr)
    const h = Math.round(this.canvas.clientHeight * dpr)
    if (w !== this.canvas.width || h !== this.canvas.height) {
      this.canvas.width = w
      this.canvas.height = h
    }
    c.clearRect(0, 0, w, h)

    // center axis — the line at rest
    c.strokeStyle = '#333'
    c.lineWidth = 1
    c.beginPath()
    c.moveTo(w / 2, 0)
    c.lineTo(w / 2, h)
    c.stroke()

    const an = this.getAnalyser()
    if (!an) return // no AudioContext yet — the axis alone is the idle state
    if (!this.buf || this.buf.length !== an.fftSize) this.buf = new Float32Array(an.fftSize)
    an.getFloatTimeDomainData(this.buf as Float32Array<ArrayBuffer>)
    const n = this.buf.length
    const half = w / 2 - 2
    c.strokeStyle = '#8f8'
    c.lineWidth = 2
    c.beginPath()
    for (let i = 0; i < n; i++) {
      const y = (i / (n - 1)) * h
      const x = w / 2 + this.buf[i] * half
      if (i === 0) c.moveTo(x, y)
      else c.lineTo(x, y)
    }
    c.stroke()
  }
}
