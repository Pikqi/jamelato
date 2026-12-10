// Unit tests for engine pure logic (no Web Audio):
// node --experimental-strip-types test/engine.test.ts
import { applyToneToVoice, xToFreq, yToCutoff, type ToneVoice } from '../src/host/engine.ts'
import { defaultPadTone } from '../src/shared/padsynth.ts'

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

// --- applyToneToVoice: the tone settings re-shape a live voice ---
{
  const mkParam = () => {
    const calls: number[][] = []
    return { calls, setTargetAtTime: (v: number, t: number, c: number) => calls.push([v, t, c]) }
  }
  const oscD = mkParam()
  const oscF = mkParam()
  const osc2D = mkParam()
  const osc2F = mkParam()
  const q = mkParam()
  const v: ToneVoice = {
    osc: { type: 'sawtooth', detune: oscD, frequency: oscF },
    osc2: { type: 'sawtooth', detune: osc2D, frequency: osc2F },
    filter: { Q: q },
    x: 0.3,
  }
  const tone = defaultPadTone()
  applyToneToVoice(v, tone, 10)
  ok('default tone keeps the saw', v.osc.type === 'sawtooth' && v.osc2.type === 'sawtooth')
  eq('default detune centers both oscs', oscD.calls[0][0], 0)
  eq('default resonance is Q 2', q.calls[0][0], 2)
  eq('default freq is the plain mapping', oscF.calls[0][0], xToFreq(0.3))

  tone.wave = 1
  tone.detune = 10
  tone.resonance = 5
  tone.octaves = 1
  tone.scale = 1
  applyToneToVoice(v, tone, 20)
  ok('wave switches both oscs to square', v.osc.type === 'square' && v.osc2.type === 'square')
  eq('detune is symmetric (+5)', oscD.calls.at(-1)![0], 5)
  eq('detune is symmetric (−5)', osc2D.calls.at(-1)![0], -5)
  eq('resonance applied live', q.calls.at(-1)![0], 5)
  // x=0.3 over 1 octave = +3.6 semis → snaps to C3 (+3)
  const snapped = 110 * 2 ** (3 / 12)
  eq('scale re-quantizes the held pitch', oscF.calls.at(-1)![0], snapped)
  eq('both oscs glide to the same pitch', osc2F.calls.at(-1)![0], snapped)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
