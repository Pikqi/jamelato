// Unit tests for the mute/solo channel-gain decision (host-side mix):
// node --experimental-strip-types test/mix.test.ts
import { channelGain } from '../src/host/mix.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}

const none = new Set<string>()
const muted = new Set(['a'])
const soloed = new Set(['b'])

// --- no state: everyone audible ---
eq('no mute, no solo → audible', channelGain('a', none, none), 1)

// --- mute ---
eq('muted player → gain 0', channelGain('a', muted, none), 0)
eq('another player is unaffected', channelGain('b', muted, none), 1)

// --- solo: any active solo silences everyone but the soloed players ---
eq('soloed player stays audible', channelGain('b', none, soloed), 1)
eq('non-soloed player goes silent during a solo', channelGain('a', none, soloed), 0)
eq('empty solo set silences nobody', channelGain('a', none, new Set()), 1)

// --- mute wins over solo ---
eq('muted AND soloed → gain 0 (mute wins)', channelGain('a', new Set(['b']), soloed), 0)

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
