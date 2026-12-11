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
// The voice is shaped by the player's tone (src/shared/pianosynth.ts, the
// `pianotone` param): RATIO, BODY, WAVE and DETUNE re-shape held chords
// live; the rest shape new notes, and RELEASE is read at the release.
// A bye drops the player's loop, arp and tone settings.

import type { BassLoopMsg, ChordLoopMsg, DrumLoopMsg, GateLoopMsg, ParamMsg, ShakeLoopMsg } from '../shared/protocol.ts'
import type { InstrumentEngine } from './instruments.ts'
import type { AudioHost } from './audio.ts'
import { CHORDS, xToChord } from '../shared/piano.ts'
import { midiToFreq } from '../shared/bass.ts'
import { ARP_PARAM_ID, DEFAULT_ARP, arpFromValues, arpIndex, arpTones, type ArpSettings } from '../shared/arp.ts'
import { BAR_STEPS } from '../shared/tempo.ts'
import { applyToneValues, defaultTone, type ToneState } from '../shared/padsynth.ts'
import { PIANO_TONE, PIANO_TONE_PARAM, PIANO_WAVES } from '../shared/pianosynth.ts'
import { Transport } from './transport.ts'

const TICK_MS = 60
const LOOKAHEAD_SEC = 0.15
/** Steps this recently past still fire — covers the transport delay. */
const LATE_GRACE_SEC = 0.05
/** Sanity cap for a pattern — a buggy phone must not wedge the host. */
const MAX_HITS = 4096
/** Carrier level per `wave` — the harmonic-rich waves are louder. */
const WAVE_GAIN = [1, 0.9, 0.45, 0.5]
/** The tine's peak at TINE 100%. */
const TINE_GAIN = 0.2
/** Smoothing for live changes on held chords (time constant, s). */
const SMOOTH = 0.03
/** Per-note peak; a single arp note is a bit louder than a chord note. */
const CHORD_NOTE_GAIN = 0.12
const ARP_NOTE_GAIN = 0.18
/** An arp note gates for this share of its step span. */
const ARP_GATE = 0.9

interface VoiceNodes {
  amp: GainNode
  /** Carrier level (WAVE_GAIN) — re-set when WAVE changes. */
  level: GainNode
  oscs: OscillatorNode[]
  /** Per chord note: the parts a live tone change re-shapes. */
  notes: { freq: number; carrier: OscillatorNode; mod: OscillatorNode; depth: GainNode; spread: number }[]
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
  private readonly tones = new Map<string, ToneState>()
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

  /** The player's tone settings (defaults until the phone sends them). */
  toneOf(playerId: string): ToneState {
    let tone = this.tones.get(playerId)
    if (!tone) {
      tone = defaultTone(PIANO_TONE)
      this.tones.set(playerId, tone)
    }
    return tone
  }

  setParam(playerId: string, msg: ParamMsg): void {
    if (msg.id === ARP_PARAM_ID) {
      this.arps.set(playerId, arpFromValues(msg.values, this.arpOf(playerId)))
      return
    }
    if (msg.id !== PIANO_TONE_PARAM) return
    const tone = this.toneOf(playerId)
    applyToneValues(tone, msg.values, PIANO_TONE)
    const ctx = this.audio.ensure()
    if (!ctx) return
    const now = ctx.currentTime
    for (const voice of this.voices.values()) {
      if (voice.playerId !== playerId || !voice.nodes) continue
      voice.nodes.level.gain.setTargetAtTime(WAVE_GAIN[tone.wave] ?? 1, now, SMOOTH)
      for (const n of voice.nodes.notes) {
        n.carrier.type = PIANO_WAVES[tone.wave] ?? 'sine'
        n.carrier.detune.setTargetAtTime(n.spread * tone.detune, now, SMOOTH)
        n.mod.frequency.setTargetAtTime(n.freq * tone.ratio, now, SMOOTH)
        n.depth.gain.setTargetAtTime(n.freq * tone.body, now, SMOOTH)
      }
    }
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
    if (ctx) this.buildVoice(playerId, [first.midi], ARP_NOTE_GAIN, now, this.arpGateSec(arp.rate), first.index)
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
      this.tones.clear()
      return
    }
    const prefix = `${playerId}:`
    for (const key of [...this.voices.keys()]) {
      if (key.startsWith(prefix)) this.stopVoice(key)
    }
    this.loops.delete(playerId)
    this.arps.delete(playerId)
    this.tones.delete(playerId)
  }

  /** A held chord releases; an arp just stops adding notes (the one
   *  ringing has its own scheduled end). */
  private stopVoice(key: string): void {
    const voice = this.voices.get(key)
    if (!voice) return
    this.voices.delete(key)
    const ctx = this.audio.ensure()
    if (ctx && voice.nodes) this.fadeOut(voice.nodes, ctx.currentTime, this.toneOf(voice.playerId).release)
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
    tone: ToneState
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
      tone: { ...this.toneOf(playerId) },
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
          this.buildVoice(playerId, [note.midi], ARP_NOTE_GAIN, t, this.arpGateSec(arp.rate), note.index)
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
      this.buildVoice(playerId, [note.midi], ARP_NOTE_GAIN, t, span * stepSec * ARP_GATE, note.index)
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

  /** FM e-piano under the player's tone: per note a carrier (WAVE) whose
   *  frequency a sine at RATIO × the note modulates — the index falls
   *  from BRIGHT to BODY with FM DEC — plus a short sine "tine" click at
   *  PITCH × the note; all notes share one amp envelope (ATTACK, DECAY
   *  towards SUSTAIN) into the player's channel (mute/solo point). DETUNE
   *  spreads the notes alternately up and down by voicing index
   *  (`spreadFrom` offsets it — an arp note's index in its tones). `dur`
   *  null = held (released by fadeOut); a number schedules the whole
   *  envelope including release. */
  private buildVoice(
    playerId: string,
    midis: readonly number[],
    peak: number,
    at: number,
    dur: number | null,
    spreadFrom = 0,
  ): VoiceNodes {
    const ctx = this.audio.ensure()!
    const tone = this.toneOf(playerId)
    const out = this.audio.channel(playerId)
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0, at)
    amp.gain.linearRampToValueAtTime(peak, at + tone.attack)
    amp.gain.setTargetAtTime(peak * tone.sustain, at + tone.attack, tone.decay)
    if (dur !== null) amp.gain.setTargetAtTime(0, at + dur, tone.release / 3)
    if (out) amp.connect(out)
    const level = ctx.createGain()
    level.gain.value = WAVE_GAIN[tone.wave] ?? 1
    level.connect(amp)
    const oscs: OscillatorNode[] = []
    const notes: VoiceNodes['notes'] = []
    midis.forEach((midi, i) => {
      const f = midiToFreq(midi + 12 * tone.octave)
      const spread = (spreadFrom + i) % 2 === 0 ? 0.5 : -0.5
      const carrier = ctx.createOscillator()
      carrier.type = PIANO_WAVES[tone.wave] ?? 'sine'
      carrier.frequency.value = f
      carrier.detune.value = spread * tone.detune
      const mod = ctx.createOscillator()
      mod.type = 'sine'
      mod.frequency.value = f * tone.ratio
      const depth = ctx.createGain()
      depth.gain.setValueAtTime(f * tone.bright, at)
      depth.gain.setTargetAtTime(f * tone.body, at, tone.fmDecay)
      mod.connect(depth).connect(carrier.frequency)
      carrier.connect(level)
      const tine = ctx.createOscillator()
      tine.type = 'sine'
      tine.frequency.value = f * tone.tinePitch
      const tineGain = ctx.createGain()
      tineGain.gain.setValueAtTime(tone.tine * TINE_GAIN, at)
      tineGain.gain.setTargetAtTime(0, at, tone.tineDecay)
      tine.connect(tineGain).connect(amp)
      oscs.push(carrier, mod, tine)
      notes.push({ freq: f, carrier, mod, depth, spread })
    })
    const stopAt = dur === null ? Number.POSITIVE_INFINITY : at + dur + tone.release * 2 + 0.05
    for (const osc of oscs) {
      osc.start(at)
      if (Number.isFinite(stopAt)) osc.stop(stopAt)
    }
    return { amp, level, oscs, notes }
  }

  /** Release a held chord and let its oscillators run out. */
  private fadeOut(voice: VoiceNodes, at: number, release: number): void {
    voice.amp.gain.setTargetAtTime(0, at, release / 3)
    const stopAt = at + release * 2 + 0.05
    for (const osc of voice.oscs) osc.stop(stopAt)
  }
}
