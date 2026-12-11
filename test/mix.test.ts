// Unit tests for the host-side mixer: the channel-gain decision, MixState
// and the stored master strip:
// node --experimental-strip-types test/mix.test.ts
import {
  EQ_MAX_DB,
  MixState,
  VOLUME_MAX,
  channelGain,
  formatDb,
  formatVolume,
  loadMaster,
  storeMaster,
  type MixStore,
} from '../src/host/mix.ts'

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

// --- volume: scales an audible channel, never revives a silenced one ---
eq('volume scales an audible player', channelGain('a', none, none, 0.5), 0.5)
eq('mute wins over volume', channelGain('a', muted, none, 1.2), 0)
eq('a solo elsewhere wins over volume', channelGain('a', none, soloed, 1.2), 0)

// --- MixState ---
{
  const m = new MixState()
  eq('fresh player: unity, flat, unmuted', m.view('a'), {
    muted: false,
    soloed: false,
    volume: 1,
    eq: { low: 0, mid: 0, high: 0 },
  })
  m.setVolume('a', 0.4)
  eq('setVolume drives the gain', m.gain('a'), 0.4)
  m.setVolume('a', 9)
  eq('volume is clamped to VOLUME_MAX', m.gain('a'), VOLUME_MAX)
  m.setVolume('a', -1)
  eq('volume is clamped to 0', m.gain('a'), 0)
  m.setVolume('a', NaN)
  eq('a NaN volume falls back to unity', m.gain('a'), 1)
  m.setEq('a', 'low', 6)
  m.setEq('a', 'high', -99)
  eq('setEq stores per band, clamped', m.view('a').eq, { low: 6, mid: 0, high: -EQ_MAX_DB })
  eq('another player stays flat', m.view('b').eq, { low: 0, mid: 0, high: 0 })
  const v = m.view('a')
  v.eq.low = 12
  eq('view() returns a copy', m.view('a').eq.low, 6)
  m.setVolume('a', 0.8)
  m.toggleMute('a')
  eq('mute → 0 regardless of volume', m.gain('a'), 0)
  m.toggleMute('a')
  eq('unmute restores the fader volume', m.gain('a'), 0.8)
  m.toggleSolo('b')
  eq('solo b silences a', m.gain('a'), 0)
  m.toggleSolo('a')
  eq('solo is exclusive: soloing a unsolos b', [m.view('a').soloed, m.view('b').soloed], [true, false])
  m.toggleSolo('a')
  eq('Solo on the soloed player clears the solo', m.gain('b'), 1)
  m.toggleMute('a')
  m.drop('a')
  eq('drop forgets everything', m.view('a'), {
    muted: false,
    soloed: false,
    volume: 1,
    eq: { low: 0, mid: 0, high: 0 },
  })
}

// --- readouts ---
eq('formatVolume', [formatVolume(1), formatVolume(0.456), formatVolume(1.5)], ['100%', '46%', '150%'])
eq('formatDb', [formatDb(0), formatDb(3.4), formatDb(-6)], ['0 dB', '+3 dB', '-6 dB'])

// --- master strip storage ---
{
  const mem = new Map<string, string>()
  const store: MixStore = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => void mem.set(k, v),
  }
  eq('nothing stored → unity, flat', loadMaster(store), { volume: 1, eq: { low: 0, mid: 0, high: 0 } })
  eq('no storage → unity, flat', loadMaster(null), { volume: 1, eq: { low: 0, mid: 0, high: 0 } })
  storeMaster(store, { volume: 0.7, eq: { low: 3, mid: -2, high: 5 } })
  eq('round trip', loadMaster(store), { volume: 0.7, eq: { low: 3, mid: -2, high: 5 } })
  mem.set('elato-master', '{"volume": 7, "eq": {"low": "x", "mid": -40}}')
  eq('garbage is clamped / ignored', loadMaster(store), { volume: VOLUME_MAX, eq: { low: 0, mid: -EQ_MAX_DB, high: 0 } })
  mem.set('elato-master', '{not json')
  eq('unparseable → unity, flat', loadMaster(store), { volume: 1, eq: { low: 0, mid: 0, high: 0 } })
  const throwing: MixStore = {
    getItem: () => {
      throw new Error('denied')
    },
    setItem: () => {
      throw new Error('denied')
    },
  }
  storeMaster(throwing, { volume: 1, eq: { low: 0, mid: 0, high: 0 } })
  eq('a throwing store loads unity, flat', loadMaster(throwing).volume, 1)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
