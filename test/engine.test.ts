// Unit tests for the pad engine: pure mappings + the recording Web Audio stub:
// node --experimental-strip-types test/engine.test.ts
import {
  Engine,
  envCents,
  lfoDepths,
  lfoHz,
  lfoPhase,
  voiceParams,
  xToFreq,
  yToAmount,
  yToCutoff,
  yToResonance,
  yToVolume,
} from '../src/host/engine.ts'
import type { Transport } from '../src/host/transport.ts'
import { LFO_TARGET, Y_AXIS, defaultPadTone, quantizeFreq } from '../src/shared/padsynth.ts'
import { FakeContext, fakeAudioHost, type FakeNode, type ParamEvent } from './fakeAudio.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown, eps = 0): void {
  const okEq =
    eps > 0 && typeof expected === 'number' && typeof actual === 'number'
      ? Math.abs(actual - expected) <= eps
      : JSON.stringify(actual) === JSON.stringify(expected)
  if (okEq) pass++
  else fail.push(`${name}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`)
}

function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) pass++
  else fail.push(`${name}${detail ? ' — ' + detail : ''}`)
}

// --- xToFreq: two octaves, raw (no quantization) ---
eq('x=0 → 110 Hz (A2)', xToFreq(0), 110)
eq('x=0.5 → 220 Hz (A3)', xToFreq(0.5), 220)
eq('x=1 → 440 Hz (A4)', xToFreq(1), 440)
ok('x grows monotonically', xToFreq(0.3) < xToFreq(0.31) && xToFreq(0.7) < xToFreq(0.71))
ok('x clamps to [0,1]', xToFreq(-0.5) === xToFreq(0) && xToFreq(1.5) === xToFreq(1))

// --- yToCutoff: top of the screen open, bottom closed ---
eq('y=0 → 8000 Hz (open)', yToCutoff(0), 8000)
eq('y=1 → 200 Hz (closed)', yToCutoff(1), 200)
ok('y falls monotonically', yToCutoff(0.2) > yToCutoff(0.21) && yToCutoff(0.8) > yToCutoff(0.81))
ok('y clamps to [0,1]', yToCutoff(-1) === yToCutoff(0) && yToCutoff(2) === yToCutoff(1))

// --- xToFreq: the octave range rescales x (default stays two octaves) ---
eq('x=0.5, 1 octave → ~155.6 Hz', xToFreq(0.5, 1), 155.5635, 1e-3)
eq('x=1, 4 octaves → 1760 Hz', xToFreq(1, 4), 1760)
eq('x=0.25, 4 octaves → 220 Hz', xToFreq(0.25, 4), 220)

// --- Y mappings: top of the pad = "more" ---
eq('resonance: top → Q 20', yToResonance(0), 20, 1e-9)
eq('resonance: bottom → Q 0.5', yToResonance(1), 0.5, 1e-9)
eq('volume: top → full', yToVolume(0), 1)
eq('volume: bottom → silent', yToVolume(1), 0)
eq('volume: middle → squared fade', yToVolume(0.5), 0.25)
eq('amount: top → 1, bottom → 0', [yToAmount(0), yToAmount(1)], [1, 0])

// --- voiceParams: Y replaces exactly the knob its mode owns ---
{
  const tone = defaultPadTone()
  tone.cutoff = 3000
  tone.resonance = 4
  tone.envAmt = 0.3
  const y = 0.25
  const p0 = voiceParams(0.5, y, tone)
  eq('Y=cutoff: cutoff from y', p0.cutoff, yToCutoff(y))
  eq('Y=cutoff: Q from the knob', p0.q, 4)
  eq('Y=cutoff: full volume', p0.vol, 1)
  eq('Y=cutoff: env amount from the knob', p0.envAmt, 0.3)
  eq('pitch from x under the range', p0.freq, xToFreq(0.5, 2))
  tone.yAxis = Y_AXIS.resonance
  const p1 = voiceParams(0.5, y, tone)
  eq('Y=reso: Q from y', p1.q, yToResonance(y))
  eq('Y=reso: cutoff from the knob', p1.cutoff, 3000)
  tone.yAxis = Y_AXIS.volume
  const p2 = voiceParams(0.5, y, tone)
  eq('Y=volume: volume from y', p2.vol, yToVolume(y))
  eq('Y=volume: cutoff/Q from the knobs', [p2.cutoff, p2.q], [3000, 4])
  tone.yAxis = Y_AXIS.env
  eq('Y=env: env amount from y', voiceParams(0.5, y, tone).envAmt, 0.75)
  tone.yAxis = Y_AXIS.lfo
  const p4 = voiceParams(0.5, y, tone)
  eq('Y=lfo: voice params all from knobs', [p4.cutoff, p4.q, p4.vol, p4.envAmt], [3000, 4, 1, 0.3])
  tone.scale = 1
  eq('SCALE still snaps the pitch', voiceParams(0.3, y, tone).freq, quantizeFreq(xToFreq(0.3, 2), 2))
}

// --- filter envelope depth ---
eq('envAmt 0 → no sweep', envCents(0, 500), 0)
eq('envAmt 1 → +4 octaves', envCents(1, 500), 4800, 1e-9)
eq('envAmt 0.5 → +2 octaves', envCents(0.5, 500), 2400, 1e-9)
eq('sweep capped at 16 kHz', envCents(1, 4000), 2400, 1e-9)
eq('base at the cap → no sweep', envCents(1, 16000), 0)

// --- LFO rate and phase on the bar grid ---
eq('4 cycles/bar at 120 BPM = 2 Hz', lfoHz(4, 120), 2)
eq('1 cycle/bar at 100 BPM', lfoHz(1, 100), 100 / 240, 1e-12)
eq('16 cycles/bar at 60 BPM = 4 Hz', lfoHz(16, 60), 4)
eq('phase 0 on a bar boundary', lfoPhase(32, 1), 0)
eq('half a bar at 1/bar → phase 0.5', lfoPhase(8, 1), 0.5)
eq('a beat at 4/bar → a full cycle', lfoPhase(4, 4), 0)
eq('quarter beat at 4/bar → 0.25', lfoPhase(1, 4), 0.25)
eq('negative steps wrap', lfoPhase(-4, 1), 0.75)

// --- LFO depths per target ---
{
  const tone = defaultPadTone()
  eq('default depth 0 → no effect', lfoDepths(tone, 0), { pitch: 0, filter: 0, amp: 0 })
  tone.lfoDepth = 1
  tone.lfoTarget = LFO_TARGET.pitch
  eq('pitch: ±1 semitone at depth 1', lfoDepths(tone, 0), { pitch: 100, filter: 0, amp: 0 })
  tone.lfoTarget = LFO_TARGET.filter
  eq('filter: ±2 octaves at depth 1', lfoDepths(tone, 0), { pitch: 0, filter: 2400, amp: 0 })
  tone.lfoTarget = LFO_TARGET.amp
  tone.lfoDepth = 0.5
  eq('amp: depth as tremolo', lfoDepths(tone, 0), { pitch: 0, filter: 0, amp: 0.5 })
  tone.yAxis = Y_AXIS.lfo
  eq('Y=lfo: depth from y, knob ignored', lfoDepths(tone, 0.75).amp, 0.25)
}

// --- the engine on the recording Web Audio stub ---
const PEAK = 0.09

interface Rig {
  ctx: FakeContext
  eng: Engine
  set(values: Record<string, number>): void
}

function rig(transport?: Transport): Rig {
  const ctx = new FakeContext()
  const eng = new Engine(fakeAudioHost(ctx), transport)
  return {
    ctx,
    eng,
    set: (values) => eng.setParam('p', { type: 'param', id: 'tone', values } as never),
  }
}

/** The voice nodes of the n-th note-on (creation order in engine.noteOn). */
function voiceNodes(ctx: FakeContext, n = 0) {
  const osc = ctx.of('osc').filter((o) => o.periodicWave === null)
  const gains = ctx.of('gain')
  const g = n === 0 ? 0 : 3 * n + 3 // the player's 3 LFO stages follow the first voice
  return {
    osc: osc[2 * n],
    osc2: osc[2 * n + 1],
    filter: ctx.of('biquad')[n],
    env: gains[g],
    trem: gains[g + 1],
    vol: gains[g + 2],
  }
}

function lfoNodes(ctx: FakeContext) {
  const gains = ctx.of('gain')
  const oscs = ctx.of('osc').filter((o) => o.periodicWave !== null)
  return { pitch: gains[3], filter: gains[4], amp: gains[5], osc: oscs.at(-1)!, all: oscs }
}

const last = (n: FakeNode, param: 'gain' | 'frequency' | 'Q' | 'detune'): ParamEvent | undefined =>
  n[param].events.at(-1)

// ADSR from the decay/sustain knobs
{
  const r = rig()
  r.set({ attack: 0.1, decay: 0.6, sustain: 0.4 })
  r.eng.noteOn('p', 'a', 0.5, 0.5)
  const v = voiceNodes(r.ctx)
  eq('attack ramps to the peak', v.env.gain.events[1], ['linear', PEAK, 0.1])
  eq('decay falls to the SUSTAIN knob with the DECAY knob', v.env.gain.events[2], ['target', PEAK * 0.4, 0.1, 0.6 / 3])
}

// sustain change on a held voice
{
  const r = rig()
  r.eng.noteOn('p', 'a', 0.5, 0.5)
  const v = voiceNodes(r.ctx)
  r.ctx.currentTime = 2
  r.set({ sustain: 0.2 })
  eq('held past decay: glides to the new sustain', last(v.env, 'gain'), ['target', PEAK * 0.2, 2, 0.03])
  ok('held: no jump scheduled', !v.env.gain.events.slice(3).some((e) => e[0] === 'set'))
}
{
  const r = rig()
  r.set({ attack: 0.2, decay: 0.3 })
  r.eng.noteOn('p', 'a', 0.5, 0.5)
  const v = voiceNodes(r.ctx)
  r.ctx.currentTime = 0.1
  r.set({ sustain: 1 })
  const ev = v.env.gain.events.slice(-4)
  eq('mid-attack: re-pinned at the current ramp level', ev[1], ['set', PEAK * 0.5, 0.1])
  eq('mid-attack: the ramp still ends on time', ev[2], ['linear', PEAK, 0.2])
  eq('mid-attack: then decays to the new sustain', ev[3], ['target', PEAK, 0.2, 0.3 / 3])
  r.ctx.currentTime = 0.3
  r.set({ sustain: 0.5 })
  eq('mid-decay: the DECAY time constant', last(v.env, 'gain'), ['target', PEAK * 0.5, 0.3, 0.3 / 3])
}

// glide
{
  const r = rig()
  r.set({ glide: 0.25 })
  r.eng.noteOn('p', 'a', 0, 0.5)
  const v = voiceNodes(r.ctx)
  r.ctx.currentTime = 1
  r.eng.noteMove('p', 'a', 0.5, 0.5)
  eq('move glides with the GLIDE knob', last(v.osc, 'frequency'), ['target', 220, 1, 0.25])
  eq('both oscs glide', last(v.osc2, 'frequency'), ['target', 220, 1, 0.25])
  r.set({ glide: 0.5, octaves: 1 })
  eq('a re-pitch glides too', last(v.osc, 'frequency'), ['target', xToFreq(0.5, 1), 1, 0.5])
}

// filter envelope sweep
{
  const r = rig()
  r.set({ envAmt: 0.5, envDecay: 0.9 })
  r.eng.noteOn('p', 'a', 0.5, 1) // y=1 → base 200 Hz
  const v = voiceNodes(r.ctx)
  eq('base cutoff on frequency', v.filter.frequency.value, 200)
  eq('note-on jumps the detune up', v.filter.detune.events[0], ['set', envCents(0.5, 200), 0])
  eq('and decays back with ENV DEC', v.filter.detune.events[1], ['target', 0, 0, 0.3])
  r.ctx.currentTime = 0.1
  r.eng.noteMove('p', 'a', 0.5, 0)
  eq('Y moves the base during the sweep', last(v.filter, 'frequency'), ['target', 8000, 0.1, 0.03])
  r.set({ envAmt: 1 })
  eq('ENV AMT on a held voice leaves the sweep alone', v.filter.detune.events.length, 2)
}

// Y modes re-evaluated live on a held voice
{
  const r = rig()
  r.set({ cutoff: 1500, resonance: 3 })
  r.eng.noteOn('p', 'a', 0.5, 0.25)
  const v = voiceNodes(r.ctx)
  eq('Y=cutoff ignores the CUTOFF knob', v.filter.frequency.value, yToCutoff(0.25))
  r.set({ yAxis: Y_AXIS.resonance })
  eq('Y→reso: Q follows the held y', last(v.filter, 'Q'), ['target', yToResonance(0.25), 0, 0.03])
  eq('Y→reso: cutoff back to the knob', last(v.filter, 'frequency'), ['target', 1500, 0, 0.03])
  r.set({ resonance: 10 })
  eq('Y=reso ignores the RESO knob', last(v.filter, 'Q'), ['target', yToResonance(0.25), 0, 0.03])
  r.set({ yAxis: Y_AXIS.volume })
  eq('Y→volume: gain follows the held y', last(v.vol, 'gain'), ['target', yToVolume(0.25), 0, 0.03])
  r.eng.noteMove('p', 'a', 0.5, 1)
  eq('Y=volume: bottom silences', last(v.vol, 'gain'), ['target', 0, 0, 0.03])
  r.set({ yAxis: Y_AXIS.cutoff })
  eq('back to cutoff: full volume', last(v.vol, 'gain'), ['target', 1, 0, 0.03])
  eq('back to cutoff: cutoff from y', last(v.filter, 'frequency'), ['target', 200, 0, 0.03])
}
{
  const r = rig()
  r.set({ yAxis: Y_AXIS.env, envDecay: 0.3 })
  r.eng.noteOn('p', 'a', 0.5, 0) // top → full amount
  eq('Y=env: sweep depth from y', voiceNodes(r.ctx).filter.detune.events[0][1], envCents(1, 2000))
  r.set({ yAxis: Y_AXIS.volume })
  r.eng.noteOn('p', 'b', 0.5, 0.5)
  eq('Y=volume: new voice starts at the y level', voiceNodes(r.ctx, 1).vol.gain.value, 0.25)
}

// LFO: one per player, tempo-free in unit tests (DEFAULT_BPM)
{
  const r = rig()
  r.set({ lfoTarget: LFO_TARGET.pitch, lfoDepth: 0.5, lfoRate: 4 })
  r.eng.noteOn('p', 'a', 0.5, 0.5)
  const v = voiceNodes(r.ctx)
  const l = lfoNodes(r.ctx)
  eq('LFO rate at DEFAULT_BPM', l.osc.frequency.value, lfoHz(4, 100))
  ok('LFO is a sine with phase 0 (free)', l.osc.periodicWave!.imag[1] === 1 && l.osc.periodicWave!.real[1] === 0)
  ok('LFO feeds every depth stage', [l.pitch, l.filter, l.amp].every((g) => l.osc.connections.includes(g)))
  ok('pitch stage → both osc detunes', l.pitch.connections.includes(v.osc.detune) && l.pitch.connections.includes(v.osc2.detune))
  ok('filter stage → filter detune', l.filter.connections.includes(v.filter.detune))
  ok('amp stage → the voice tremolo gain', l.amp.connections.includes(v.trem.gain))
  eq('pitch depth 0.5 → ±50 cents', last(l.pitch, 'gain')![1], 50)
  eq('other targets silent', [last(l.filter, 'gain')![1], last(l.amp, 'gain')![1]], [0, 0])

  r.eng.noteOn('p', 'b', 0.2, 0.5)
  eq('second voice shares the LFO', r.ctx.of('osc').filter((o) => o.periodicWave !== null).length, 1)

  r.set({ lfoTarget: LFO_TARGET.amp, lfoDepth: 1 })
  eq('→ amp: tremolo stage ±0.5', last(l.amp, 'gain')![1], 0.5)
  eq('→ amp: held voice trem base 0.5 (full chop)', last(v.trem, 'gain')![1], 0.5)
  eq('→ amp: pitch stage off', last(l.pitch, 'gain')![1], 0)
  r.set({ lfoTarget: LFO_TARGET.filter, lfoDepth: 0.25 })
  eq('→ filter: ±600 cents', last(l.filter, 'gain')![1], 600)
  eq('→ filter: trem back to unity', last(v.trem, 'gain')![1], 1)

  r.set({ lfoRate: 8 })
  const l2 = lfoNodes(r.ctx)
  ok('rate change rebuilds the oscillator', l2.osc !== l.osc && l.osc.stoppedAt !== null)
  eq('new rate', l2.osc.frequency.value, lfoHz(8, 100))
  ok('new oscillator feeds the same stages', l2.osc.connections.includes(l.filter))
  const before = lfoNodes(r.ctx).all.length
  r.set({ detune: 5 })
  eq('unrelated knob keeps the oscillator', lfoNodes(r.ctx).all.length, before)

  r.set({ yAxis: Y_AXIS.lfo })
  r.eng.noteMove('p', 'a', 0.5, 0)
  eq('Y=lfo: top → full depth', last(l.filter, 'gain')![1], 2400)
  r.eng.noteMove('p', 'a', 0.5, 1)
  eq('Y=lfo: bottom → no depth', last(l.filter, 'gain')![1], 0)

  v.osc.onended?.()
  ok('ended voice detached from the LFO', !l.pitch.connections.includes(v.osc.detune) && !l.amp.connections.includes(v.trem.gain))

  r.eng.releaseAll('p')
  ok('releaseAll stops the LFO', l2.osc.stoppedAt !== null && l2.osc.disconnected)
  ok('releaseAll disconnects the depth stages', l.pitch.disconnected && l.filter.disconnected && l.amp.disconnected)
  eq('releaseAll drops the tone', r.eng.tone('p'), undefined)
}

// LFO on the shared grid: phase-aligned, follows BPM changes
{
  let step = 8
  let bpm = 120
  let anchor = 0
  const transport = {
    get bpmValue() {
      return bpm
    },
    now: () => 0,
    stepAt: () => step,
    timeOfStep: (s: number) => anchor + s,
    nextBarStep: () => 0,
  } as unknown as Transport
  const r = rig(transport)
  r.set({ lfoRate: 1 })
  r.eng.noteOn('p', 'a', 0.5, 0.5)
  const l = lfoNodes(r.ctx)
  eq('grid rate', l.osc.frequency.value, lfoHz(1, 120))
  eq('half a bar in → phase π (sin)', l.osc.periodicWave!.real[1], 0, 1e-12)
  eq('half a bar in → phase π (cos)', l.osc.periodicWave!.imag[1], -1, 1e-12)
  bpm = 90
  anchor = 50
  step = 4
  r.eng.noteOn('p', 'b', 0.5, 0.5)
  const l2 = lfoNodes(r.ctx)
  ok('BPM change rebuilds the LFO', l2.osc !== l.osc && l.osc.stoppedAt !== null)
  eq('new BPM rate', l2.osc.frequency.value, lfoHz(1, 90))
  eq('re-phased on the new grid', l2.osc.periodicWave!.real[1], 1, 1e-12)
  r.eng.releaseAll()
}

// voice stealing stays
{
  const r = rig()
  for (let i = 0; i < 25; i++) r.eng.noteOn('p', `n${i}`, 0.5, 0.5)
  eq('MAX_VOICES caps the voices', r.eng.activeVoiceCount(), 24)
  ok('the oldest voice was stolen', !r.eng.hasVoice('p', 'n0') && r.eng.hasVoice('p', 'n24'))
  r.set({ release: 1 })
  r.ctx.currentTime = 3
  r.eng.noteOff('p', 'n24')
  const v = voiceNodes(r.ctx, 24)
  eq('release from the RELEASE knob', last(v.env, 'gain'), ['target', 0, 3, 1 / 3])
  eq('oscs stop after the release', v.osc.stoppedAt, 3 + 1 + 0.05)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
