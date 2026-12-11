// Unit tests for the AudioHost graph: per-player channel strip (gain →
// 3-band EQ → instrument bus), the master EQ/volume and the FX insert
// point, on the recording Web Audio stub:
// node --experimental-strip-types test/audio.test.ts
import { FakeContext, type FakeNode } from './fakeAudio.ts'

let ctx: FakeContext
;(globalThis as unknown as { AudioContext: unknown }).AudioContext = class {
  constructor() {
    ctx = new FakeContext()
    return ctx
  }
}
const { AudioHost } = await import('../src/host/audio.ts')

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

const lastTarget = (n: FakeNode) => n.gain.events.at(-1)?.[1]

// --- settings made before the context exists are applied at creation ---
const audio = new AudioHost()
audio.setMasterVolume(0.5)
audio.setMasterEq({ low: 4, mid: 0, high: -3 })
audio.setChannelGain('a', 0)
audio.setChannelEq('a', { low: -6, mid: 2, high: 0 })
eq('no channel before the context', audio.channel('a'), null)
audio.ensure()

const busIn = ctx!.of('gain')[1] // master, busIn, busOut — created in that order
const busOut = ctx!.of('gain')[2]
const master = ctx!.of('gain')[0]
const masterEq = ctx!.of('biquad')
const comp = ctx!.of('compressor')[0]
eq('master EQ: low shelf, peak, high shelf', masterEq.map((b) => b.type), ['lowshelf', 'peaking', 'highshelf'])
eq('master EQ born with the stored gains', masterEq.map((b) => b.gain.value), [4, 0, -3])
eq('busOut → master EQ', busOut.connections[0], masterEq[0])
eq('master EQ chained', [masterEq[0].connections[0], masterEq[1].connections[0]], [masterEq[1], masterEq[2]])
eq('master EQ → compressor → master gain', [masterEq[2].connections[0], comp.connections[0]], [comp, master])
eq('master gain born at base × volume', master.gain.value, 0.8 * 0.5)

// --- channel strip ---
const ch = audio.channel('a') as unknown as FakeNode
const bands = ctx!.of('biquad').slice(3)
eq('one strip per player', audio.channel('a') as unknown, ch)
eq('channel born at the stored gain (muted)', ch.gain.value, 0)
eq('channel EQ born with the stored gains', bands.map((b) => b.gain.value), [-6, 2, 0])
eq('gain → EQ', ch.connections[0], bands[0])
eq('EQ → instrument bus', bands[2].connections[0], busIn)
const an = audio.playerAnalyser('a') as unknown as FakeNode
eq('the card analyser taps the end of the strip', bands[2].connections[1], an)

audio.setChannelGain('a', 1.2)
eq('a live fader move ramps the strip gain', lastTarget(ch), 1.2)
audio.setChannelEq('a', { low: 0, mid: 0, high: 9 })
eq('a live EQ move ramps every band', bands.map(lastTarget), [0, 0, 9])
audio.setMasterVolume(1)
eq('a live master move ramps base × volume', lastTarget(master), 0.8)
audio.setMasterEq({ low: 0, mid: 5, high: 0 })
eq('a live master EQ move ramps the bands', masterEq.map(lastTarget), [0, 5, 0])

// --- FX insert keeps the master EQ in the path ---
const fxIn = ctx!.createGain()
const fxOut = ctx!.createGain()
audio.insertFx(fxIn as unknown as AudioNode, fxOut as unknown as AudioNode)
eq('insert: busIn → FX', busIn.connections.at(-1), fxIn)
eq('insert: FX → busOut → master EQ', [fxOut.connections[0], busOut.connections.at(-1)], [busOut, masterEq[0]])

// --- bye ---
audio.dropChannel('a')
eq('drop disconnects the whole strip', [ch, ...bands, an].map((n) => n.disconnected), [true, true, true, true, true])
eq('drop forgets the analyser', audio.playerAnalyser('a'), null)
const fresh = audio.channel('a') as unknown as FakeNode
eq('a rejoining player starts at unity', fresh.gain.value, 1)
eq('… and flat', ctx!.of('biquad').slice(-3).map((b) => b.gain.value), [0, 0, 0])

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
