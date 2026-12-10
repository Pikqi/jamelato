// Piano engine: an FM electric-piano voice playing the shared chord set
// (src/shared/piano.ts), in one of two player-chosen modes (the `arp`
// param, src/shared/arp.ts):
//   - CHORD: a tile plays its whole voicing at once
//   - ARP: the voicing's notes one after another on the shared grid,
//     one every `rate` steps, in the chosen pattern
// It has the bass engine's two jobs:
//   - free play: note messages play/hold/release live — POLYPHONIC, every
//     held tile is its own voice; a held ARP tile sounds its first note at
//     once and the scheduler adds the next ones on the grid until the off
//   - chordloop: the phone-recorded line, stored per player and scheduled
//     on the AudioContext clock (the bass scheme: tick/lookahead/late
//     grace, same-run edits keep the cursor); an ARP note runs its
//     arpeggio over its whole length
// A bye drops the player's loop and arp settings.

import type { BassLoopMsg, ChordLoopMsg, DrumLoopMsg, GateLoopMsg, ParamMsg, ShakeLoopMsg } from '../shared/protocol.ts'
import type { InstrumentEngine } from './instruments.ts'
import type { AudioHost } from './audio.ts'
import { CHORDS, xToChord } from '../shared/piano.ts'
import { midiToFreq } from '../shared/bass.ts'
import { ARP_PARAM_ID, DEFAULT_ARP, arpFromValues, arpIndex, arpTones, type ArpSettings } from '../shared/arp.ts'
import { BAR_STEPS } from '../shared/tempo.ts'
import { Transport } from './transport.ts'

const TICK_MS = 60
const LOOKAHEAD_SEC = 0.15
/** Steps this recently past still fire — covers the transport delay. */
const LATE_GRACE_SEC = 0.05
/** Sanity cap for a pattern — a buggy phone must not wedge the host. */
const MAX_HITS = 4096
/** Envelope (seconds): a fast attack, a decay towards a sustain level. */
const ATTACK_SEC = 0.005
const DECAY_TAU = 0.4
const SUSTAIN = 0.35
const RELEASE_SEC = 0.25
/** Per-note peak; a single arp note is a bit louder than a chord note. */
const CHORD_NOTE_GAIN = 0.12
const ARP_NOTE_GAIN = 0.18
/** An arp note gates for this share of its step span. */
const ARP_GATE = 0.9

interface VoiceNodes {
  amp: GainNode
  oscs: OscillatorNode[]
}

/** One held tile. `nodes` is the held chord (CHORD mode); an ARP tile
 *  carries the cursor of its next grid note instead. Registered even
 *  without an AudioContext — the held heartbeat relies on it. */
interface LiveVoice {
  playerId: string
  chord: number
  nodes: VoiceNodes | null
  arp: { nextStep: number; i: number; prev: number | null } | null
}

interface Loop {
  /** Loop length in grid steps (bars × 16). */
  loopSteps: number
  /** Loop step → [chord index, length in steps]. */
  hits: Map<number, [number, number]>
  on: boolean
  /** Grid step where playback started — the loop's phase anchor. */
  startStep: number
  /** Next grid step to schedule (catches up without replaying the past). */
  nextStep: number
  /** The last random arp pick — `random` never repeats it. */
  prevArp: number | null
  /** Note events played (debug/e2e: proves the scheduler fires). */
  played: number
}

export class Piano implements InstrumentEngine {
  private readonly audio: AudioHost
  private readonly transport: Transport
  private readonly loops = new Map<string, Loop>()
  private readonly arps = new Map<string, ArpSettings>()
  /** Held tiles: `${playerId}:${noteId}`. */
  private readonly voices = new Map<string, LiveVoice>()
  private readonly rnd: () => number
  private readonly ticker: ReturnType<typeof setInterval>

  constructor(audio: AudioHost, transport: Transport, rnd: () => number = Math.random) {
    this.audio = audio
    this.transport = transport
    this.rnd = rnd
    this.ticker = setInterval(() => this.tick(), TICK_MS)
  }

  activeVoiceCount(): number {
    return this.voices.size
  }

  hasVoice(playerId: string, id: string): boolean {
    return this.voices.has(`${playerId}:${id}`)
  }

  activeIds(playerId: string): string[] {
    const prefix = `${playerId}:`
    const out: string[] = []
    for (const key of this.voices.keys()) {
      if (key.startsWith(prefix)) out.push(key.slice(prefix.length))
    }
    return out
  }

  /** The player's arp settings (debug/e2e and the scheduler). */
  arpOf(playerId: string): ArpSettings {
    return this.arps.get(playerId) ?? DEFAULT_ARP
  }

  setParam(playerId: string, msg: ParamMsg): void {
    if (msg.id !== ARP_PARAM_ID) return
    this.arps.set(playerId, arpFromValues(msg.values, this.arpOf(playerId)))
  }

  // --- free play (polyphonic: one voice per held tile) ---

  noteOn(playerId: string, id: string, x: number, y: number): void {
    void y
    const key = `${playerId}:${id}`
    this.stopVoice(key)
    const chord = xToChord(x)
    const voice: LiveVoice = { playerId, chord, nodes: null, arp: null }
    this.voices.set(key, voice)
    const ctx = this.audio.ensure()
    const now = ctx?.currentTime ?? 0
    const arp = this.arpOf(playerId)
    if (!arp.on) {
      if (ctx) voice.nodes = this.buildVoice(playerId, CHORDS[chord].notes, CHORD_NOTE_GAIN, now, null)
      return
    }
    // the first arp note sounds at once; the next ones land on the grid
    const step = this.transport.stepAt(this.transport.now())
    voice.arp = { nextStep: (Math.floor(step / arp.rate) + 1) * arp.rate, i: 1, prev: null }
    const first = this.arpNote(arp, chord, 0, null)
    voice.arp.prev = first.index
    if (ctx) this.buildVoice(playerId, [first.midi], ARP_NOTE_GAIN, now, this.arpGateSec(arp.rate))
  }

  /** The phone UI sends no moves; a move onto another chord re-triggers. */
  noteMove(playerId: string, id: string, x: number, y: number): void {
    const voice = this.voices.get(`${playerId}:${id}`)
    if (voice && voice.chord === xToChord(x)) return
    this.noteOn(playerId, id, x, y)
  }

  noteOff(playerId: string, id: string): void {
    this.stopVoice(`${playerId}:${id}`)
  }

  /** All of a player's state (held + loop + arp) or everything. */
  releaseAll(playerId?: string): void {
    if (playerId === undefined) {
      for (const key of [...this.voices.keys()]) this.stopVoice(key)
      this.loops.clear()
      this.arps.clear()
      return
    }
    const prefix = `${playerId}:`
    for (const key of [...this.voices.keys()]) {
      if (key.startsWith(prefix)) this.stopVoice(key)
    }
    this.loops.delete(playerId)
    this.arps.delete(playerId)
  }

  /** A held chord releases; an arp just stops adding notes (the one
   *  ringing has its own scheduled end). */
  private stopVoice(key: string): void {
    const voice = this.voices.get(key)
    if (!voice) return
    this.voices.delete(key)
    const ctx = this.audio.ensure()
    if (ctx && voice.nodes) this.fadeOut(voice.nodes, ctx.currentTime)
  }

  // --- the recorded line ---

  /** The phone-recorded line: validate, store, (re)start playback. Rides
   *  the ordered ctrl channel, so the last message wins by arrival. */
  setLoop(playerId: string, msg: DrumLoopMsg | BassLoopMsg | ChordLoopMsg | ShakeLoopMsg | GateLoopMsg): void {
    if (msg.type !== 'chordloop') return
    // parse everything first: a malformed message is dropped whole and
    // never leaves the stored loop half-updated
    if (!Array.isArray(msg.hits) || !Number.isFinite(msg.startStep)) return
    const bars = msg.bars === 1 || msg.bars === 2 || msg.bars === 4 ? msg.bars : 2
    const loopSteps = bars * BAR_STEPS
    const hits = new Map<number, [number, number]>()
    for (const triple of msg.hits.slice(0, MAX_HITS)) {
      if (!Array.isArray(triple)) continue
      const step = Math.min(loopSteps - 1, Math.max(0, Math.round(Number(triple[0]))))
      const chord = Math.min(CHORDS.length - 1, Math.max(0, Math.round(Number(triple[1]))))
      const len = Math.min(loopSteps - step, Math.max(1, Math.round(Number(triple[2]))))
      if (!Number.isFinite(step) || !Number.isFinite(chord) || !Number.isFinite(len)) continue
      hits.set(step, [chord, len])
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
    arp: ArpSettings
  } {
    const lp = this.loopOf(playerId)
    const notes: [number, number, number][] = []
    for (const [step, [chord, len]] of lp.hits) notes.push([step, chord, len])
    return {
      bars: lp.loopSteps / BAR_STEPS,
      loopOn: lp.on,
      recorded: lp.hits.size,
      played: lp.played,
      notes,
      arp: this.arpOf(playerId),
    }
  }

  private loopOf(playerId: string): Loop {
    let lp = this.loops.get(playerId)
    if (!lp) {
      lp = { loopSteps: 2 * BAR_STEPS, hits: new Map(), on: false, startStep: 0, nextStep: 0, prevArp: null, played: 0 }
      this.loops.set(playerId, lp)
    }
    return lp
  }

  /** Grid step → ctx time, computed fresh every tick so the wall clock and
   *  the audio clock never drift apart (same pinning as the drums). */
  private ctxTimeOf(step: number, ctx: AudioContext, wall: number): number {
    return ctx.currentTime + (this.transport.timeOfStep(step) - wall) / 1000
  }

  /** Schedule loop steps and held arp notes a lookahead ahead on the
   *  AudioContext clock; steps already in the past are skipped unless
   *  within LATE_GRACE_SEC. */
  private tick(): void {
    if (this.loops.size === 0 && this.voices.size === 0) return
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
      const arp = this.arpOf(playerId)
      while (this.ctxTimeOf(lp.nextStep, ctx, wall) < horizon) {
        const t = this.ctxTimeOf(lp.nextStep, ctx, wall)
        if (running && t >= late) {
          const step = ((lp.nextStep - lp.startStep) % lp.loopSteps + lp.loopSteps) % lp.loopSteps
          this.playLoopStep(playerId, lp, arp, step, t, stepSec)
        }
        lp.nextStep++
      }
    }
    for (const voice of this.voices.values()) {
      const cur = voice.arp
      if (!cur) continue
      const playerId = voice.playerId
      const arp = this.arpOf(playerId)
      while (this.ctxTimeOf(cur.nextStep, ctx, wall) < horizon) {
        const t = this.ctxTimeOf(cur.nextStep, ctx, wall)
        if (running && t >= late) {
          const note = this.arpNote(arp, voice.chord, cur.i, cur.prev)
          this.buildVoice(playerId, [note.midi], ARP_NOTE_GAIN, t, this.arpGateSec(arp.rate))
          cur.prev = note.index
          cur.i++
        }
        cur.nextStep += arp.rate
      }
    }
  }

  /** One loop step: CHORD mode starts a chord on its note's first step;
   *  ARP mode plays an arp note on every `rate`-th step inside a note. */
  private playLoopStep(playerId: string, lp: Loop, arp: ArpSettings, step: number, t: number, stepSec: number): void {
    if (!arp.on) {
      const hit = lp.hits.get(step)
      if (!hit) return
      this.buildVoice(playerId, CHORDS[hit[0]].notes, CHORD_NOTE_GAIN, t, hit[1] * stepSec)
      lp.played++
      return
    }
    for (const [start, [chord, len]] of lp.hits) {
      if (step < start || step >= start + len) continue
      const offset = step - start
      if (offset % arp.rate !== 0) return
      const note = this.arpNote(arp, chord, offset / arp.rate, lp.prevArp)
      lp.prevArp = note.index
      const span = Math.min(arp.rate, start + len - step)
      this.buildVoice(playerId, [note.midi], ARP_NOTE_GAIN, t, span * stepSec * ARP_GATE)
      lp.played++
      return
    }
  }

  private arpNote(arp: ArpSettings, chord: number, i: number, prev: number | null): { midi: number; index: number } {
    const tones = arpTones(CHORDS[chord].notes, arp.octaves)
    const index = arpIndex(arp.pattern, tones.length, i, prev, this.rnd)
    return { midi: tones[index], index }
  }

  private arpGateSec(rate: number): number {
    return (rate * this.transport.stepMs * ARP_GATE) / 1000
  }

  // --- the synth voice ---

  /** FM e-piano: per note a sine carrier whose frequency a ratio-1 sine
   *  modulates (the index decays from bright to mellow) plus a short
   *  ratio-14 "tine" click; all notes share one amp envelope into the
   *  player's channel (mute/solo point). `dur` null = held (released by
   *  fadeOut); a number schedules the whole envelope including release. */
  private buildVoice(playerId: string, notes: readonly number[], peak: number, at: number, dur: number | null): VoiceNodes {
    const ctx = this.audio.ensure()!
    const out = this.audio.channel(playerId)
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0, at)
    amp.gain.linearRampToValueAtTime(peak, at + ATTACK_SEC)
    amp.gain.setTargetAtTime(peak * SUSTAIN, at + ATTACK_SEC, DECAY_TAU)
    if (dur !== null) amp.gain.setTargetAtTime(0, at + dur, RELEASE_SEC / 3)
    if (out) amp.connect(out)
    const oscs: OscillatorNode[] = []
    for (const midi of notes) {
      const f = midiToFreq(midi)
      const carrier = ctx.createOscillator()
      carrier.type = 'sine'
      carrier.frequency.value = f
      const mod = ctx.createOscillator()
      mod.type = 'sine'
      mod.frequency.value = f
      const depth = ctx.createGain()
      depth.gain.setValueAtTime(f * 2.5, at)
      depth.gain.setTargetAtTime(f * 0.3, at, 0.13)
      mod.connect(depth).connect(carrier.frequency)
      carrier.connect(amp)
      const tine = ctx.createOscillator()
      tine.type = 'sine'
      tine.frequency.value = f * 14
      const tineGain = ctx.createGain()
      tineGain.gain.setValueAtTime(0.05, at)
      tineGain.gain.setTargetAtTime(0, at, 0.025)
      tine.connect(tineGain).connect(amp)
      oscs.push(carrier, mod, tine)
    }
    const stopAt = dur === null ? Number.POSITIVE_INFINITY : at + dur + RELEASE_SEC * 2 + 0.05
    for (const osc of oscs) {
      osc.start(at)
      if (Number.isFinite(stopAt)) osc.stop(stopAt)
    }
    return { amp, oscs }
  }

  /** Release a held chord and let its oscillators run out. */
  private fadeOut(voice: VoiceNodes, at: number): void {
    voice.amp.gain.setTargetAtTime(0, at, RELEASE_SEC / 3)
    const stopAt = at + RELEASE_SEC * 2 + 0.05
    for (const osc of voice.oscs) osc.stop(stopAt)
  }
}
