// Unit tests for hello/welcome correlation (protocol.ts):
// node --experimental-strip-types test/welcome.test.ts
// A welcome answers a hello; the hub echoes the hello's req. A welcome
// answering an OLDER hello must be ignored — the link-up hello still
// says 'pad' while the player has just picked the shaker, and honoring
// the stale answer would yank them back to the pad.
import { SnapshotGate, welcomeConfirmed } from '../src/shared/protocol.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) {
    pass++
  } else {
    fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
  }
}

// echo of the current hello: same instrument → no change
eq(
  'current answer, same instrument → null',
  welcomeConfirmed('shaker', 2, { instrument: 'shaker', req: 2 }),
  null,
)

// the pedal veto: the answer to the CURRENT hello downgrades → honored
eq(
  'pedal veto on the current hello → switch',
  welcomeConfirmed('pedal', 3, { instrument: 'pad', req: 3 }),
  'pad',
)

// the race: hello 'pad' (req 1) in flight, the player picks the shaker
// (hello req 2), the stale answer 'pad' arrives → ignored
eq(
  'stale answer to an older hello → ignored',
  welcomeConfirmed('shaker', 2, { instrument: 'pad', req: 1 }),
  null,
)
eq(
  'stale answer, same instrument → null',
  welcomeConfirmed('shaker', 2, { instrument: 'shaker', req: 1 }),
  null,
)

// a host from before the req field: no correlation possible → honored
// (the only legitimate downgrade is the pedal veto, this may be it)
eq(
  'uncorrelated answer (old host), differing instrument → honored',
  welcomeConfirmed('pedal', 3, { instrument: 'pad' }),
  'pad',
)
eq(
  'uncorrelated answer (old host), same instrument → null',
  welcomeConfirmed('shaker', 2, { instrument: 'shaker' }),
  null,
)

// a host that does not know the instrument (old build): unknown id →
// falls through to the default on the hub side, echoed as 'pad' — the
// phone honors what the host can actually route to
eq(
  'unknown instrument id → not a switch',
  welcomeConfirmed('shaker', 2, { instrument: 'guitar', req: 2 }),
  null,
)


// --- SnapshotGate: the instrument snapshot waits for the link's grid ---
{
  const g = new SnapshotGate()
  g.linkUp()
  eq('link-up parks the snapshot', g.request(), false)
  eq('transport alone does not flush (no offset yet)', g.transport(), false)
  eq('the first pong after the transport flushes once', g.pong(), true)
  eq('later pongs do not re-send', g.pong(), false)
  eq('a BPM broadcast does not re-send', g.transport(), false)
  eq('a snapshot due on a known grid goes out at once', g.request(), true)

  g.linkUp()
  eq('a new link parks again (the old grid is stale)', g.request(), false)
  eq('pong first, then transport: flushed by the transport', [g.pong(), g.transport()], [false, true])

  g.linkUp()
  g.transport()
  eq('a request while parked folds into the one flush', [g.request(), g.pong(), g.request()], [false, true, true])

  const fresh = new SnapshotGate()
  eq('before any link-up nothing goes out', fresh.request(), false)
}

if (fail.length > 0) {
  console.error('FAIL\n' + fail.join('\n'))
  process.exit(1)
}
console.log(`PASS ${pass}/${pass}`)
