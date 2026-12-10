// Synthesized one-shot voices for every drum kit of the registry
// (src/shared/drumkits.ts) — Web Audio only, no sample files. A voice
// builds its nodes at `at` on the player's channel and lets them end by
// themselves (every source is stopped or decays to silence).

import { DRUM_COUNT, type DrumKitId } from '../shared/drumkits.ts'

/** What a voice plays into: the context, the player's channel and a
 *  shared white-noise buffer. */
export interface DrumSynth {
  ctx: AudioContext
  out: AudioNode
  noise: AudioBuffer
}

export type DrumVoice = (s: DrumSynth, at: number) => void

/** Exponential one-shot envelope on a fresh gain node → dest. */
function env(s: DrumSynth, at: number, peak: number, dur: number, dest: AudioNode = s.out): GainNode {
  const g = s.ctx.createGain()
  g.gain.setValueAtTime(peak, at)
  g.gain.exponentialRampToValueAtTime(0.001, at + dur)
  g.connect(dest)
  return g
}

function noiseSource(s: DrumSynth, at: number): AudioBufferSourceNode {
  const src = s.ctx.createBufferSource()
  src.buffer = s.noise
  src.start(at)
  return src
}

/** Without q the filter keeps the Web Audio default Q (1). */
function filter(s: DrumSynth, type: BiquadFilterType, freq: number, q?: number): BiquadFilterNode {
  const f = s.ctx.createBiquadFilter()
  f.type = type
  f.frequency.value = freq
  if (q !== undefined) f.Q.value = q
  return f
}

/** An oscillator gliding f0 → f1 over `drop` s under an exponential
 *  envelope — kicks, toms, congas, zaps. */
function sweep(
  s: DrumSynth,
  at: number,
  o: { type: OscillatorType; f0: number; f1: number; drop: number; peak: number; dur: number; stop?: number; dest?: AudioNode },
): void {
  const g = env(s, at, o.peak, o.dur, o.dest)
  const osc = s.ctx.createOscillator()
  osc.type = o.type
  osc.frequency.setValueAtTime(o.f0, at)
  osc.frequency.exponentialRampToValueAtTime(o.f1, at + o.drop)
  osc.connect(g)
  osc.start(at)
  osc.stop(at + (o.stop ?? o.dur + 0.02))
}

/** Filtered noise under an exponential envelope — hats, snares, crashes. */
function noiseHit(
  s: DrumSynth,
  at: number,
  o: { type: BiquadFilterType; freq: number; q?: number; peak: number; dur: number },
): void {
  const g = env(s, at, o.peak, o.dur)
  noiseSource(s, at).connect(filter(s, o.type, o.freq, o.q)).connect(g)
}

/** Fixed-pitch square partials through a filter — metallic hats,
 *  cowbells, clanks, rides. */
function partials(
  s: DrumSynth,
  at: number,
  o: { freqs: readonly number[]; type: BiquadFilterType; freq: number; q?: number; peak: number; dur: number; wave?: OscillatorType },
): void {
  const g = env(s, at, o.peak, o.dur)
  const f = filter(s, o.type, o.freq, o.q)
  f.connect(g)
  for (const fr of o.freqs) {
    const osc = s.ctx.createOscillator()
    osc.type = o.wave ?? 'square'
    osc.frequency.value = fr
    osc.connect(f)
    osc.start(at)
    osc.stop(at + o.dur + 0.02)
  }
}

/** Band-passed noise retriggered a few times, then a tail — hand claps. */
function clap(s: DrumSynth, at: number, o: { freq: number; q: number; peak: number; offs: readonly number[]; dur: number }): void {
  const g = env(s, at, o.peak, o.dur)
  g.gain.setValueAtTime(0.15, at)
  for (const off of o.offs) g.gain.setValueAtTime(o.peak, at + off)
  g.gain.exponentialRampToValueAtTime(0.001, at + o.dur)
  noiseSource(s, at).connect(filter(s, 'bandpass', o.freq, o.q)).connect(g)
}

/** The 808's six-square metal cluster (its hat/cymbal oscillator ratios). */
const METAL_808 = [205.3, 304.4, 369.6, 522.7, 540, 800]

const classic: readonly DrumVoice[] = [
  // kick: sine with a pitch drop
  (s, at) => sweep(s, at, { type: 'sine', f0: 150, f1: 45, drop: 0.12, peak: 0.9, dur: 0.3 }),
  // snare: filtered noise + a short body tone
  (s, at) => {
    noiseHit(s, at, { type: 'bandpass', freq: 1800, q: 1, peak: 0.55, dur: 0.18 })
    const body = s.ctx.createOscillator()
    body.type = 'triangle'
    body.frequency.setValueAtTime(185, at)
    const bg = s.ctx.createGain()
    bg.gain.setValueAtTime(0.4, at)
    bg.gain.exponentialRampToValueAtTime(0.001, at + 0.1)
    body.connect(bg).connect(s.out)
    body.start(at)
    body.stop(at + 0.12)
  },
  (s, at) => noiseHit(s, at, { type: 'highpass', freq: 7000, peak: 0.35, dur: 0.06 }),
  (s, at) => noiseHit(s, at, { type: 'highpass', freq: 7000, peak: 0.28, dur: 0.35 }),
  (s, at) => clap(s, at, { freq: 1500, q: 2, peak: 0.5, offs: [0, 0.012, 0.024], dur: 0.12 }),
  (s, at) => sweep(s, at, { type: 'sine', f0: 200, f1: 90, drop: 0.2, peak: 0.7, dur: 0.3, stop: 0.38 }),
  (s, at) => sweep(s, at, { type: 'sine', f0: 130, f1: 60, drop: 0.2, peak: 0.8, dur: 0.35, stop: 0.38 }),
  (s, at) => partials(s, at, { freqs: [540, 800], type: 'bandpass', freq: 800, q: 1, peak: 0.4, dur: 0.25 }),
]

const tr808: readonly DrumVoice[] = [
  // long boomy sine: a fast drop onto a low tail that rings out
  (s, at) => sweep(s, at, { type: 'sine', f0: 120, f1: 48, drop: 0.08, peak: 1, dur: 1.1 }),
  // two body tones + bright snappy noise
  (s, at) => {
    for (const f of [180, 330]) sweep(s, at, { type: 'triangle', f0: f, f1: f * 0.9, drop: 0.05, peak: 0.3, dur: 0.12 })
    noiseHit(s, at, { type: 'highpass', freq: 2500, peak: 0.45, dur: 0.16 })
  },
  (s, at) => partials(s, at, { freqs: METAL_808, type: 'highpass', freq: 7500, peak: 0.3, dur: 0.05 }),
  (s, at) => partials(s, at, { freqs: METAL_808, type: 'highpass', freq: 7000, peak: 0.25, dur: 0.45 }),
  (s, at) => clap(s, at, { freq: 1100, q: 1.5, peak: 0.55, offs: [0, 0.01, 0.02, 0.03], dur: 0.22 }),
  (s, at) => sweep(s, at, { type: 'sine', f0: 390, f1: 340, drop: 0.03, peak: 0.6, dur: 0.18 }),
  (s, at) => sweep(s, at, { type: 'sine', f0: 260, f1: 225, drop: 0.04, peak: 0.65, dur: 0.24 }),
  // rimshot: a clicky triangle over a square, high-passed
  (s, at) => partials(s, at, { freqs: [455, 1700], type: 'highpass', freq: 600, peak: 0.35, dur: 0.035 }),
]

const rock: readonly DrumVoice[] = [
  // punchy kick: body drop + a lowpassed beater click
  (s, at) => {
    sweep(s, at, { type: 'sine', f0: 110, f1: 52, drop: 0.09, peak: 0.95, dur: 0.4 })
    noiseHit(s, at, { type: 'lowpass', freq: 2500, peak: 0.35, dur: 0.02 })
  },
  // fat snare: body tone + wide noise + a long rattle
  (s, at) => {
    sweep(s, at, { type: 'triangle', f0: 220, f1: 180, drop: 0.05, peak: 0.45, dur: 0.12 })
    noiseHit(s, at, { type: 'bandpass', freq: 3000, q: 0.6, peak: 0.5, dur: 0.22 })
    noiseHit(s, at, { type: 'highpass', freq: 5000, peak: 0.2, dur: 0.3 })
  },
  (s, at) => noiseHit(s, at, { type: 'bandpass', freq: 9000, q: 0.8, peak: 0.35, dur: 0.08 }),
  (s, at) => noiseHit(s, at, { type: 'highpass', freq: 4500, peak: 0.35, dur: 1.4 }),
  // sidestick: a wooden click
  (s, at) => {
    sweep(s, at, { type: 'triangle', f0: 820, f1: 760, drop: 0.02, peak: 0.4, dur: 0.05 })
    noiseHit(s, at, { type: 'bandpass', freq: 2000, q: 3, peak: 0.3, dur: 0.03 })
  },
  (s, at) => {
    sweep(s, at, { type: 'sine', f0: 230, f1: 160, drop: 0.25, peak: 0.75, dur: 0.45 })
    noiseHit(s, at, { type: 'bandpass', freq: 1200, q: 1, peak: 0.12, dur: 0.06 })
  },
  (s, at) => {
    sweep(s, at, { type: 'sine', f0: 120, f1: 78, drop: 0.3, peak: 0.85, dur: 0.6 })
    noiseHit(s, at, { type: 'bandpass', freq: 800, q: 1, peak: 0.12, dur: 0.07 })
  },
  // ride: bell partials + a long sizzle
  (s, at) => {
    partials(s, at, { freqs: [1180, 1640, 2370], type: 'bandpass', freq: 3500, q: 0.7, peak: 0.12, dur: 0.9, wave: 'triangle' })
    noiseHit(s, at, { type: 'highpass', freq: 8000, peak: 0.12, dur: 0.9 })
  },
]

const lofi: readonly DrumVoice[] = [
  // a dull square thud through a low lowpass
  (s, at) => {
    const lp = filter(s, 'lowpass', 320)
    lp.connect(s.out)
    sweep(s, at, { type: 'square', f0: 85, f1: 38, drop: 0.1, peak: 0.6, dur: 0.35, dest: lp })
  },
  // narrow, crunchy snap
  (s, at) => {
    noiseHit(s, at, { type: 'bandpass', freq: 900, q: 4, peak: 0.7, dur: 0.12 })
    partials(s, at, { freqs: [160], type: 'lowpass', freq: 1200, peak: 0.2, dur: 0.06 })
  },
  (s, at) => partials(s, at, { freqs: [3100], type: 'highpass', freq: 2000, peak: 0.25, dur: 0.02 }),
  (s, at) => noiseHit(s, at, { type: 'bandpass', freq: 6000, q: 0.5, peak: 0.22, dur: 0.5 }),
  // inharmonic metal clank
  (s, at) => partials(s, at, { freqs: [317, 563, 871], type: 'bandpass', freq: 1200, q: 3, peak: 0.45, dur: 0.3 }),
  // electro zap: a fast sawtooth dive
  (s, at) => sweep(s, at, { type: 'sawtooth', f0: 1600, f1: 80, drop: 0.12, peak: 0.3, dur: 0.15 }),
  // sub boom + rumble
  (s, at) => {
    sweep(s, at, { type: 'sine', f0: 70, f1: 50, drop: 0.3, peak: 0.9, dur: 0.8 })
    noiseHit(s, at, { type: 'lowpass', freq: 200, peak: 0.4, dur: 0.5 })
  },
  // ringing sine partials
  (s, at) => partials(s, at, { freqs: [523, 1177, 1859], type: 'lowpass', freq: 4000, peak: 0.3, dur: 0.6, wave: 'sine' }),
]

/** Voices per kit, in lane order (DRUM_COUNT each). */
export const KIT_VOICES: Record<DrumKitId, readonly DrumVoice[]> = {
  classic,
  '808': tr808,
  rock,
  lofi,
}

/** Plays lane `drum` of a kit; an out-of-range lane is the kit's last. */
export function playVoice(kit: DrumKitId, s: DrumSynth, at: number, drum: number): void {
  const voices = KIT_VOICES[kit]
  voices[Math.min(DRUM_COUNT - 1, Math.max(0, drum))](s, at)
}
