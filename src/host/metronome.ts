// Metronome: pure logic, no DOM or Web Audio — the click is synthesized
// in the engine, scheduling hooks into the lookahead scheduler through
// scheduleWindow(from, to) on the audio clock.
//
// Two clocks: beats live on the audio clock (ctx.currentTime), while the
// tap test compares the finger against the audible moment on the wall
// clock (Date.now()). `start()` captures the epoch (wall − audio) once
// and from then on: beatWallMs = epochMs + beatAudioMs
// (both clocks on the host, same epoch as the phone — see stats.ts).

export interface MetronomeIO {
  /** Audio sat u ms (na hostu: ctx.currentTime * 1000). */
  getAudioNowMs(): number
  /** Zidni sat u ms (Date.now()). */
  getWallNowMs(): number
  /** Škljoca na audio-u: engine klik sinteza. */
  onBeat(audioMs: number, accent: boolean): void
}

export class Metronome {
  private readonly io: MetronomeIO
  readonly bpm: number
  readonly beatsPerBar: number
  private running_ = false
  private startAudioMs = 0
  private epochMs = 0
  private nextBeat = 0
  private beats_ = 0

  constructor(io: MetronomeIO, bpm = 100, beatsPerBar = 4) {
    this.io = io
    this.bpm = bpm
    this.beatsPerBar = beatsPerBar
  }

  get running(): boolean {
    return this.running_
  }

  /** Beat interval u ms (100 BPM → 600 ms). */
  get intervalMs(): number {
    return 60000 / this.bpm
  }

  /** Prvi beat na zidnom satu (posle njega +i·interval); 0 dok ne radi. */
  get beat0WallMs(): number {
    return this.epochMs + this.startAudioMs
  }

  get beats(): number {
    return this.beats_
  }

  start(): void {
    if (this.running_) return
    this.startAudioMs = this.io.getAudioNowMs()
    this.epochMs = this.io.getWallNowMs() - this.startAudioMs
    this.nextBeat = 0
    this.running_ = true
  }

  stop(): void {
    this.running_ = false
  }

  /** Šeduluje sve beat-e unutar [fromMs, toMs) na audio satu. */
  scheduleWindow(fromMs: number, toMs: number): void {
    if (!this.running_) return
    while (this.startAudioMs + this.nextBeat * this.intervalMs < toMs) {
      const t = this.startAudioMs + this.nextBeat * this.intervalMs
      if (t >= fromMs) {
        this.beats_++
        this.io.onBeat(t, this.nextBeat % this.beatsPerBar === 0)
      }
      this.nextBeat++
    }
  }
}
