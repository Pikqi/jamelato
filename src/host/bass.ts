// Bass engine: a mono synth voice (sub sine + saw an octave up through a
// lowpass) with two jobs, mirroring the drums engine:
//   - free play: note messages play/hold/release live — mono per player,
//     a new note CUTS the previous one (the voice that is cut stays in
//     the held map until its own off arrives; the off of a superseded
//     note releases nothing)
//   - bassloop: the phone-recorded line, stored per player and scheduled
//     on the AudioContext clock — same tick/lookahead/late-grace scheme
//     as the drums, plus the note END (gate length in grid steps)
// A bye drops the player's loop; the pedal FX chain and mute/solo see the
// engine as just another channel input.

import type { BassLoopMsg, DrumLoopMsg } from '../shared/protocol.ts'
import type { InstrumentEngine } from './instruments.ts'
import type { AudioHost } from './audio.ts'
import { BASS_NOTES, midiToFreq, xToPitch } from '../shared/bass.ts'
import { BAR_STEPS } from '../shared/tempo.ts'
import { Transport } from './transport.ts'

const TICK_MS = 60
const LOOKAHEAD_SEC = 0.15
/** Steps this recently past still fire — covers the transport delay
 *  between the phone finishing the recording and the bassloop arriving. */
const LATE_GRACE_SEC = 0.05
/** Sanity cap for a pattern — a buggy phone must not wedge the host. */
const MAX_HITS = 4096
/** Envelope constants (seconds). */
const ATTACK_SEC = 0.006
const RELEASE_SEC = 0.08
/** Mono cut: a superseded voice fades over a few ms — instant, click-free. */
const CUT_SEC = 0.005

/** One live free-play voice (loop notes build the same nodes but schedule
 * their own end and are never tracked). */
interface VoiceNodes {
  amp: GainNode
  oscs: OscillatorNode[]
}

interface Voice extends VoiceNodes {
  /** Note id this voice belongs to — the off of a superseded note is a no-op. */
  id: string
}

interface Loop {
  /** Loop length in grid steps (bars × 16). */
  loopSteps: number
  /** Loop step → [pitch index, length in steps]. */
  hits: Map<number, [number, number]>
  on: boolean
  /** Grid step where playback started — the loop's phase anchor. */
  startStep: number
  /** Next grid step to schedule (catches up without replaying the past). */
  nextStep: number
  /** Notes played (debug/e2e: proves the scheduler actually fires). */
  played: number
}

export class Bass implements InstrumentEngine {
  private readonly audio: AudioHost
  private readonly transport: Transport
  private readonly loops = new Map<string, Loop>()
  /** The live free-play voice per player (mono — one at a time). */
  private readonly voices = new Map<string, Voice>()
  /** Pointers down: `${playerId}:${noteId}` — the held heartbeat releases
   *  these. A cut voice stays listed until its OWN off arrives. */
  private readonly held = new Set<string>()
  private readonly ticker: ReturnType<typeof setInterval>

  constructor(audio: AudioHost, transport: Transport) {
    this.audio = audio
    this.transport = transport
    this.ticker = setInterval(() => this.tick(), TICK_MS)
  }

  activeVoiceCount(): number {
    return this.voices.size
  }

  hasVoice(playerId: string, id: string): boolean {
    return this.held.has(`${playerId}:${id}`)
  }

  activeIds(playerId: string): string[] {
    const prefix = `${playerId}:`
    const out: string[] = []
    for (const key of this.held) {
      if (key.startsWith(prefix)) out.push(key.slice(prefix.length))
    }
    return out
  }

  // --- free play (mono: a new note cuts the previous voice) ---

  /** The phone UI sends no moves, but a move means a re-trigger here. */
  noteMove(playerId: string, id: string, x: number, y: number): void {
    this.noteOn(playerId, id, x, y)
  }

  noteOn(playerId: string, id: string, x: number, y: number): void {
    void y
    const key = `${playerId}:${id}`
    this.held.add(key)
    const ctx = this.audio.ensure()
    if (!ctx) return
    const now = ctx.currentTime
    const current = this.voices.get(playerId)
    if (current) this.fadeOut(current, now, CUT_SEC)
    this.voices.set(playerId, { ...this.buildVoice(playerId, xToPitch(x), now, null), id })
  }

  noteOff(playerId: string, id: string): void {
    this.held.delete(`${playerId}:${id}`)
    const voice = this.voices.get(playerId)
    if (!voice || voice.id !== id) return // superseded by a newer note
    this.voices.delete(playerId)
    const ctx = this.audio.ensure()
    if (ctx) this.fadeOut(voice, ctx.currentTime, RELEASE_SEC)
  }

  /** All of a player's state (held + loop) or everything. */
  releaseAll(playerId?: string): void {
    const ctx = this.audio.ensure()
    if (playerId === undefined) {
      this.held.clear()
      this.loops.clear()
      for (const [id, voice] of this.voices) {
        if (ctx) this.fadeOut(voice, ctx.currentTime, RELEASE_SEC)
        this.voices.delete(id)
      }
      return
    }
    const prefix = `${playerId}:`
    for (const key of [...this.held]) {
      if (key.startsWith(prefix)) this.held.delete(key)
    }
    const voice = this.voices.get(playerId)
    if (voice) {
      this.voices.delete(playerId)
      if (ctx) this.fadeOut(voice, ctx.currentTime, RELEASE_SEC)
    }
    this.loops.delete(playerId)
  }

  // --- the recorded line ---

  /** The phone-recorded line: validate, store, (re)start playback. Rides
   *  the ordered ctrl channel, so the last message wins by arrival. */
  setLoop(playerId: string, msg: DrumLoopMsg | BassLoopMsg): void {
    if (msg.type !== 'bassloop') return
    // parse everything first: a malformed message is dropped whole and
    // never leaves the stored loop half-updated
    if (!Array.isArray(msg.hits) || !Number.isFinite(msg.startStep)) return
    const bars = msg.bars === 1 || msg.bars === 2 || msg.bars === 4 ? msg.bars : 2
    const loopSteps = bars * BAR_STEPS
    const hits = new Map<number, [number, number]>()
    for (const triple of msg.hits.slice(0, MAX_HITS)) {
      if (!Array.isArray(triple)) continue
      const step = Math.min(loopSteps - 1, Math.max(0, Math.round(Number(triple[0]))))
      const pitch = Math.min(BASS_NOTES.length - 1, Math.max(0, Math.round(Number(triple[1]))))
      const len = Math.min(loopSteps - step, Math.max(1, Math.round(Number(triple[2]))))
      if (!Number.isFinite(step) || !Number.isFinite(pitch) || !Number.isFinite(len)) continue
      hits.set(step, [pitch, len])
    }
    const lp = this.loopOf(playerId)
    const wasOn = lp.on
    const prevSteps = lp.loopSteps
    lp.loopSteps = loopSteps
    lp.hits = hits
    lp.on = msg.on === true && hits.size > 0
    if (lp.on) {
      const start = Math.max(0, Math.round(msg.startStep))
      // an edit of the playing loop keeps the scheduler cursor — rewinding
      // it would replay already-scheduled notes; a snapshot's start differs
      // from the stored one by whole cycles and is the same run
      const sameRun = wasOn && loopSteps === prevSteps && start <= lp.nextStep && (start - lp.startStep) % loopSteps === 0
      lp.startStep = start
      if (!sameRun) lp.nextStep = start
    }
  }

  /** E2E/debug probe: the player's loop state (notes = the validated
   *  pattern triples, in loop order). */
  debugState(playerId: string): {
    bars: number
    loopOn: boolean
    recorded: number
    played: number
    notes: [number, number, number][]
  } {
    const lp = this.loopOf(playerId)
    const notes: [number, number, number][] = []
    for (const [step, [pitch, len]] of lp.hits) notes.push([step, pitch, len])
    return {
      bars: lp.loopSteps / BAR_STEPS,
      loopOn: lp.on,
      recorded: lp.hits.size,
      played: lp.played,
      notes,
    }
  }

  private loopOf(playerId: string): Loop {
    let lp = this.loops.get(playerId)
    if (!lp) {
      lp = { loopSteps: 2 * BAR_STEPS, hits: new Map(), on: false, startStep: 0, nextStep: 0, played: 0 }
      this.loops.set(playerId, lp)
    }
    return lp
  }

  /** Grid step → ctx time, computed fresh every tick so the wall clock and
   *  the audio clock never drift apart (same pinning as the drums). */
  private ctxTimeOf(step: number, ctx: AudioContext, wall: number): number {
    return ctx.currentTime + (this.transport.timeOfStep(step) - wall) / 1000
  }

  /** Schedule loop notes a lookahead ahead on the AudioContext clock; steps
   *  already in the past are skipped unless within LATE_GRACE_SEC. */
  private tick(): void {
    if (this.loops.size === 0) return
    const ctx = this.audio.ensure()
    if (!ctx) return
    const now = ctx.currentTime
    const horizon = now + LOOKAHEAD_SEC
    const late = now - LATE_GRACE_SEC
    const wall = this.transport.now()
    const stepSec = this.transport.stepMs / 1000
    // a suspended context has a frozen clock: the cursors still follow the
    // grid, but nothing is scheduled (it would all fire at once on resume)
    const running = ctx.state === 'running'
    for (const [playerId, lp] of this.loops) {
      if (!lp.on || lp.hits.size === 0) continue
      while (this.ctxTimeOf(lp.nextStep, ctx, wall) < horizon) {
        const t = this.ctxTimeOf(lp.nextStep, ctx, wall)
        if (running && t >= late) {
          const step = ((lp.nextStep - lp.startStep) % lp.loopSteps + lp.loopSteps) % lp.loopSteps
          const hit = lp.hits.get(step)
          if (hit) {
            this.buildVoice(playerId, hit[0], t, hit[1] * stepSec)
            lp.played++
          }
        }
        lp.nextStep++
      }
    }
  }

  // --- the synth voice ---

  /** Sub sine + saw an octave up through a lowpass → the player's channel
   *  (mute/solo point). `dur` null = held (free play, released on off);
   *  a number = the whole envelope including release is scheduled now. */
  private buildVoice(playerId: string, pitch: number, at: number, dur: number | null): VoiceNodes {
    const ctx = this.audio.ensure()!
    const out = this.audio.channel(playerId)
    const freq = midiToFreq(BASS_NOTES[pitch])
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0, at)
    amp.gain.linearRampToValueAtTime(0.5, at + ATTACK_SEC)
    const end = dur === null ? Number.POSITIVE_INFINITY : at + dur
    if (dur !== null) {
      amp.gain.setValueAtTime(0.5, end)
      amp.gain.exponentialRampToValueAtTime(0.001, end + RELEASE_SEC)
    }
    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.value = Math.min(1600, Math.max(400, freq * 8))
    filter.Q.value = 0.8
    filter.connect(amp)
    if (out) amp.connect(out)
    const oscs: OscillatorNode[] = []
    const sub = ctx.createOscillator()
    sub.type = 'sine'
    sub.frequency.value = freq
    const subGain = ctx.createGain()
    subGain.gain.value = 0.6
    sub.connect(subGain).connect(filter)
    const saw = ctx.createOscillator()
    saw.type = 'sawtooth'
    saw.frequency.value = freq * 2
    const sawGain = ctx.createGain()
    sawGain.gain.value = 0.25
    saw.connect(sawGain).connect(filter)
    const stopAt = dur === null ? Number.POSITIVE_INFINITY : end + RELEASE_SEC + 0.05
    for (const osc of [sub, saw]) {
      osc.start(at)
      if (Number.isFinite(stopAt)) osc.stop(stopAt)
      oscs.push(osc)
    }
    return { amp, oscs }
  }

  /** Release/fade a live voice and let its oscillators run out. */
  private fadeOut(voice: Voice, at: number, sec: number): void {
    voice.amp.gain.setTargetAtTime(0, at, Math.max(0.001, sec / 3))
    const stopAt = at + sec * 4 + 0.05
    for (const osc of voice.oscs) osc.stop(stopAt)
  }
}
