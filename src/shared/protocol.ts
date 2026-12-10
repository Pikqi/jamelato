// Wire protocol message types.
// All `t`/`t0`/`t1` fields are Date.now(). Phone and host share the epoch,
// so the only unknown is the device clock offset, which the host
// estimates with Cristian's algorithm over ping/pong pairs.

import { isInstrumentId, type InstrumentId } from './instruments.ts'

export interface HelloMsg {
  type: 'hello'
  name: string
  /** Which instrument this phone plays — the host routes the player's
   *  note messages to the matching engine (src/host/instruments.ts). */
  instrument: InstrumentId
  t: number
  /** Page-level monotonic hello counter (never resets, shared by every
   *  hello of this page load — link-ups, name re-announces, instrument
   *  picks). The hub echoes it in welcome so the phone can tell WHICH
   *  hello a welcome answers. */
  req: number
}

export interface NoteMsg {
  type: 'note'
  id: string
  on: boolean
  /** Only present when on: true; the release message carries none. */
  x?: number
  y?: number
  t: number
  /** Monotonic pad event sequence (increments on every on/move/off,
   *  resets only with the page) — lets the host order messages regardless
   *  of clock quirks (fast taps can share the same ms; an NTP jump back
   *  would break t comparison). */
  seq?: number
}

export interface PingMsg {
  type: 'ping'
  t: number
  /** Ids of notes the phone currently holds (fingers down) — the host
   *  uses them to self-heal a stuck voice: an off lost on any path is
   *  covered by the id disappearing from this list. */
  held?: string[]
}

/** Absolute parameter update for stateful instruments (pedals, mixers) —
 *  latest-wins, no on/off pairing: a lost or stale update is simply
 *  corrected by the next one. `id` is the parameter path (e.g. 'reverb'),
 *  `values` are named numeric fields (wet, decay, ...). */
export interface ParamMsg {
  type: 'param'
  id: string
  values: Record<string, number>
  t: number
  /** Same monotonic counter as notes — latest-wins ordering across the
   *  unordered events channel (a live move must not overwrite a newer
   *  commit that already arrived on ctrl). */
  seq?: number
  /** End-of-gesture repeat over the reliable channel: live updates go on
   *  events (unordered — a lost one is corrected by the next move), but
   *  the FINAL value must not get lost, or the effect stays at a stale
   *  setting until the next touch. */
  commit?: boolean
}

export type ClientMsg =
  | HelloMsg
  | NoteMsg
  | PingMsg
  | ParamMsg
  | DrumLoopMsg
  | BassLoopMsg
  | ChordLoopMsg
  | ShakeLoopMsg
  | GateLoopMsg

/** What the host receives: everything from a phone, with playerId attached. */
export type ToHostMsg = (ClientMsg & { playerId: string }) | ByeMsg

export interface ByeMsg {
  type: 'bye'
  playerId: string
}

export interface PongMsg {
  type: 'pong'
  playerId: string
  t0: number // Date.now() when the ping arrived at the host
  t1: number // Date.now() when the pong was sent
}

/** Sent by the hub (src/host/hub.ts) when a hello arrives — carries the
 *  assigned playerId and the instrument echoed back (confirmed by the
 *  hub, not guessed); the phone itself has no use for it (yet). `req`
 *  echoes the answered hello's counter (absent from a host that predates
 *  the field). */
export interface WelcomeMsg {
  type: 'welcome'
  playerId: string
  instrument: InstrumentId
  req?: number
}

/** The instrument the welcome confirms the phone should play, or null for
 *  "keep what is mounted". A welcome answering an OLDER hello than the
 *  last one sent is stale — the newer hello's own welcome is right behind
 *  it on the ordered ctrl channel — and must not be honored: the
 *  link-up hello still says 'pad' while the player has just picked the
 *  shaker, and the stale answer would yank them back to the pad. Without
 *  an echoed req (a host from before the field) the answer cannot be
 *  correlated, so it is honored: the only legitimate downgrade is the
 *  pedal veto, and an uncorrelated answer may be it. */
export function welcomeConfirmed(
  current: InstrumentId,
  lastHelloReq: number,
  welcome: { instrument: unknown; req?: number },
): InstrumentId | null {
  if (welcome.req !== undefined && welcome.req < lastHelloReq) return null
  return isInstrumentId(welcome.instrument) && welcome.instrument !== current
    ? welcome.instrument
    : null
}

/** Per-link gate for the phone's instrument snapshot. A snapshot carries
 *  loop phases computed on the local grid, so it may only go out once
 *  THIS link's grid is known: the link's first `transport` (after a host
 *  reload the previous grid is stale; a reloaded page has none) and its
 *  first pong (the Cristian offset the grid is evaluated with). Until
 *  then a due snapshot is parked and flushed once, by whichever of the
 *  two arrives last. */
export class SnapshotGate {
  private transportSeen = false
  private pongSeen = false
  private pending = false

  /** Link up: park snapshots until the link's grid is known. */
  linkUp(): void {
    this.transportSeen = false
    this.pongSeen = false
    this.pending = true
  }

  /** A snapshot is due; true = send it now, false = parked. */
  request(): boolean {
    if (this.transportSeen && this.pongSeen) return true
    this.pending = true
    return false
  }

  /** A transport message arrived; true = flush the parked snapshot. */
  transport(): boolean {
    this.transportSeen = true
    return this.flush()
  }

  /** A pong arrived; true = flush the parked snapshot. */
  pong(): boolean {
    this.pongSeen = true
    return this.flush()
  }

  private flush(): boolean {
    if (!this.pending || !this.transportSeen || !this.pongSeen) return false
    this.pending = false
    return true
  }
}

/** Shared tempo grid of the jam, host → phones: one BPM plus a [t, step]
 *  sample of the grid — at host wall-clock time `t` the grid is at
 *  fractional step `step`. That sample plus the phone's Cristian offset
 *  (from its own pings/pongs) is the WHOLE grid: the phone reconstructs
 *  it locally and drives its recording/loop UI without further host
 *  feedback. `outMs` is the host's audio output latency: the phone
 *  evaluates its playhead at (now − outMs) so the display tracks what
 *  is AUDIBLE, not what is scheduled. Sent to a phone on its hello and
 *  broadcast on every BPM change. */
export interface TransportMsg {
  type: 'transport'
  bpm: number
  t: number
  step: number
  outMs: number
}

/** The phone-recorded drum loop, phone → host (ctrl, ordered — the final
 *  pattern must not get lost). The phone records against the shared grid
 *  locally and sends the finished pattern; the host validates it, stores
 *  it and schedules playback on the AudioContext clock. `on: false`
 *  keeps the pattern but stops playback; empty hits drop the loop.
 *  Sent when a recording finishes, on LOOP/CLEAR, and in the
 *  instrument's snapshot (a reconnect or a host reload restores the
 *  loop, phase included). */
export interface DrumLoopMsg {
  type: 'drumloop'
  /** Loop length in bars. */
  bars: number
  /** Grid step (bar boundary) where the pattern's step 0 plays first —
   *  the loop's phase on the shared grid, so players' loops stay
   *  aligned. The scheduler skips steps already in the past. */
  startStep: number
  /** [loopStep, drumIndex] pairs. */
  hits: [number, number][]
  on: boolean
  t: number
}

/** The phone-recorded bass line, phone → host (ctrl, ordered — the final
 * pattern must not get lost). Same contract as `drumloop`, with two extra
 * dimensions a pitched note needs: the pitch (strip index into
 * BASS_NOTES, src/shared/bass.ts) and the gate length in grid steps — the
 * phone quantizes the touch AND the lift to the shared grid, so a recorded
 * note is [step, pitchIndex, lenSteps]. `on: false` keeps the pattern but
 * stops playback; empty hits drop the loop. Sent when a recording
 * finishes, on LOOP/CLEAR, and in the instrument's snapshot. */
export interface BassLoopMsg {
  type: 'bassloop'
  /** Loop length in bars. */
  bars: number
  /** Grid step (bar boundary) where the pattern's step 0 plays first. */
  startStep: number
  /** [loopStep, pitchIndex, lengthSteps] triples. */
  hits: [number, number, number][]
  on: boolean
  t: number
}

/** The phone-recorded piano line, phone → host (ctrl, ordered). The
 *  `bassloop` contract with a chord tile index (CHORDS, src/shared/piano.ts)
 *  in place of the pitch: [step, chordIndex, lenSteps]. In ARP mode the
 *  host runs the arpeggio over each note's whole length. */
export interface ChordLoopMsg {
  type: 'chordloop'
  /** Loop length in bars. */
  bars: number
  /** Grid step (bar boundary) where the pattern's step 0 plays first. */
  startStep: number
  /** [loopStep, chordIndex, lengthSteps] triples. */
  hits: [number, number, number][]
  on: boolean
  t: number
}

/** The phone-recorded shaker envelope, phone → host (ctrl, ordered — the
 *  final pattern must not get lost). Same contract as `drumloop`, but the
 *  take is ANALOG: instead of discrete hits, one energy value 0–1 per 16th
 *  step of the loop — the peak of the phone's live motion energy sampled
 *  in that step. The host validates it, stores it and schedules playback
 *  on the AudioContext clock (each step drives the loop voice's gain and
 *  filter opening for the step's duration). `on: false` keeps the pattern
 *  but stops playback; an empty envelope drops the loop. Sent when a
 *  recording finishes, on LOOP/CLEAR, and in the instrument's snapshot (a
 *  reconnect or a host reload restores the loop, phase included). */
export interface ShakeLoopMsg {
  type: 'shakeloop'
  /** Loop length in bars. */
  bars: number
  /** Grid step (bar boundary) where the pattern's step 0 plays first —
   *  the loop's phase on the shared grid, so players' loops stay
   *  aligned. The scheduler skips steps already in the past. */
  startStep: number
  /** Per-step energy envelope, one value 0–1 per 16th step of the loop
   *  (bars * 16 values): the peak of the live energy each step was
   *  sampled at on the phone. The dynamics ARE the take. */
  env: number[]
  on: boolean
  t: number
}

/** The XY pad's drawn volume gate, phone → host (ctrl, ordered — the
 *  final curve must not get lost). Not recorded: the player DRAWS it on
 *  the phone, one gain value 0–1 per 64th note (GATE_CELLS_PER_BAR per
 *  bar, src/shared/gate.ts). Sent on the end of every drawing gesture, on
 *  LOOP/CLEAR and a bars change, and in the pad's snapshot. While `on`,
 *  the host multiplies the player's pad output by the curve, looped on
 *  the shared grid from `startStep` (a bar boundary, in 16th steps like
 *  the other loops); `on: false` opens the gate fully. */
export interface GateLoopMsg {
  type: 'gateloop'
  /** Loop length in bars (1 | 2 | 4). */
  bars: number
  /** Grid step (bar boundary, 16ths) where the curve's cell 0 plays first. */
  startStep: number
  /** bars * GATE_CELLS_PER_BAR gain values, each 0–1. */
  env: number[]
  on: boolean
  t: number
}

/** Authoritative pedal state, host → the owner phone (ctrl). The HOST owns
 *  the pedal state: pushed on the owner's every link-up (with hello, like
 *  the transport broadcast) and after every HOST-side knob turn so the
 *  phone's knobs follow. The phone applies every knob except the one under
 *  the user's finger. The phone's own changes arrive as ParamMsg and are
 *  NOT echoed back per event — the state push is the only feedback. */
export interface PedalMsg {
  type: 'pedal'
  /** All knobs keyed by knob id (src/shared/pedal.ts). */
  values: Record<string, number>
  t: number
}

export type HostMsg = PongMsg | WelcomeMsg | TransportMsg | PedalMsg

/** What the phone receives: pong, welcome, transport over ctrl. */
export type ToClientMsg = HostMsg

export type AnyMsg = ToHostMsg | HostMsg
