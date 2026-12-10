// Unit tests for the XY pad overlay's pure logic (pitch → note name, grid
// lines, Y label, LFO pulse, trail lifetime):
// node --experimental-strip-types test/padViz.test.ts
import { PadTrails, TRAIL_MS, gridLines, lfoPulse, noteName, padFreq, yAxisLabel } from '../src/phone/padViz.ts'
import { Y_AXIS } from '../src/shared/padsynth.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-6

// pitch: the host's 110 * 2^(octaves * x), SCALE snaps to A minor pentatonic
eq('x=0 is A2', padFreq(0, 2, false), 110)
eq('x=1 over 2 oct is A4', near(padFreq(1, 2, false), 440), true)
eq('x=1 over 3 oct is A5', near(padFreq(1, 3, false), 880), true)
eq('x clamped', padFreq(1.5, 1, false), padFreq(1, 1, false))
eq('scale off is continuous', near(padFreq(0.1, 1, false), 110 * 2 ** 0.1), true)
eq('scale on snaps (1.2 semis → 0)', padFreq(0.1, 1, true), 110)
eq('scale on snaps (2 semis → minor third)', near(padFreq(2 / 12, 1, true), 110 * 2 ** (3 / 12)), true)

eq('note A2', noteName(110), 'A2')
eq('note A4', noteName(440), 'A4')
eq('note C3', noteName(130.81), 'C3')
eq('note D#3 rounds', noteName(156), 'D#3')
eq('scale step names', [0, 3, 5, 7, 10, 12].map((s) => noteName(padFreq(s / 12, 1, true))), ['A2', 'C3', 'D3', 'E3', 'G3', 'A3'])
eq('range follows octaves', noteName(padFreq(1, 4, false)), 'A6')

// grid: octave lines only with SCALE off, every pentatonic step with it on
eq('octaves off 2', gridLines(2, false), [{ x: 0, root: true }, { x: 0.5, root: true }, { x: 1, root: true }])
const on = gridLines(1, true)
eq('scale steps over 1 oct', on.map((l) => Math.round(l.x * 12)), [0, 3, 5, 7, 10, 12])
eq('roots marked', on.map((l) => l.root), [true, false, false, false, false, true])
eq('scale steps over 3 oct', gridLines(3, true).length, 16)

eq('y label cutoff', yAxisLabel(Y_AXIS.cutoff), 'CUTOFF')
eq('y label volume', yAxisLabel(Y_AXIS.volume), 'VOLUME')
eq('y label unknown', yAxisLabel(99), '')

eq('no depth no pulse', lfoPulse(3, 4, 0), 1)
eq('pulse peaks a quarter cycle in', near(lfoPulse(1, 4, 1), 1.18), true)
eq('pulse bar-aligned', near(lfoPulse(16, 4, 1), 1), true)

// trails: a held still finger is static, a lifted one fades then drops
const tr = new PadTrails()
tr.down(1, 0.2, 0.3, 0)
eq('fresh finger static', tr.animating(0), false)
eq('held', tr.held(), true)
tr.move(1, 0.4, 0.3, 10)
eq('moving animates', tr.animating(20), true)
tr.prune(10 + TRAIL_MS + 1)
eq('old points pruned, head stays', tr.fingers.get(1)?.points.length, 1)
eq('settled trail static', tr.animating(10 + TRAIL_MS + 1), false)
tr.move(1, 2, -1, 400)
eq('positions clamped', tr.fingers.get(1)?.points.at(-1), { x: 1, y: 0, t: 400 })
tr.up(1, 500)
eq('lifted fades', tr.animating(500), true)
eq('no longer held', tr.held(), false)
tr.move(1, 0.5, 0.5, 510)
eq('move after lift ignored', tr.fingers.get(1)?.points.length, 2)
tr.prune(500 + TRAIL_MS)
eq('faded finger dropped', tr.fingers.size, 0)
eq('empty static', tr.animating(1000), false)

if (fail.length) {
  console.error(`FAIL ${fail.length}:\n${fail.join('\n')}`)
  process.exit(1)
}
console.log(`PASS ${pass}/${pass}`)
