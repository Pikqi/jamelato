// Unit tests for instrumentation pure logic (Cristian offset, delay stats,
// sparkline): node --experimental-strip-types test/stats.test.ts
import { DelayStats, quantile, sparklinePath } from '../src/host/stats.ts'
import { OffsetEstimator, Window, median } from '../src/shared/clock.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  expected: ${e}\n  actual:   ${a}`)
}
function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) pass++
  else fail.push(`${name}${detail ? ' — ' + detail : ''}`)
}

// --- median / quantile ---
eq('median of odd count', median([3, 1, 2]), 2)
eq('median of even count (mean of the middle two)', median([4, 1, 3, 2]), 2.5)
ok('median of empty is NaN', Number.isNaN(median([])))
eq('quantile p50 = median', quantile([1, 2, 3, 4], 0.5), 2.5)
eq('quantile p0 = min', quantile([5, 1, 3], 0), 1)
eq('quantile p100 = max', quantile([5, 1, 3], 1), 5)
eq('quantile interpolation (p95 over 20 samples)', quantile(Array.from({ length: 20 }, (_, i) => i + 1), 0.95), 19.05)

// --- Window: sliding window ---
{
  const w = new Window(3)
  w.push(1); w.push(2); w.push(3); w.push(4)
  eq('window keeps only the last 3', w.values, [2, 3, 4])
}

// --- OffsetEstimator: Cristian's algorithm ---
{
  const off = new OffsetEstimator()
  ok('no offset before the first pair', !off.ready)
  // phone lags 100 ms behind the host: t_ping = t0 − 100 → offset = host − phone ≈ +100
  // (one pair: (1000+1006)/2 − 900 = 103; rtt 6 ms adds ±3 ms of uncertainty)
  eq('offset from a single pair', off.observe(900, 1000, 1006), 103)
}
{
  const off = new OffsetEstimator()
  // rtt 4 ms: t_ping = 950, t0=1000, t1=1004 → (1000+1004)/2 − 950 = 52
  off.observe(950, 1000, 1004)
  eq('offset with a single sample', off.offset, 52)
  eq('rtt of the last pair', off.rttMs, 4)
  ok('offset ready', off.ready)
  // median over the window swallows an outlier: 9 samples with offset 1001, then a wild jump
  const big = new OffsetEstimator(20)
  for (let i = 0; i < 9; i++) big.observe(1000, 2000, 2002) // offset = 1001 each
  big.observe(99999, 100000, 100002) // outlier: offset = 2
  ok('median ignores the outlier', Math.abs(big.offset - 1001) < 1, `offset=${big.offset}`)
}

// --- phone side: the sample midpoint is the send/receive midpoint ---
{
  // host clock +100 ms; ping sent at 1000, pong received at 1020 (rtt 20),
  // host stamped t0 = t1 = 1110 → offset = 1110 − 1010 = 100
  const est = new OffsetEstimator(15)
  const pair = (sent: number, recv: number, host: number) =>
    est.observe((sent + recv) / 2, host, host)
  for (let i = 0; i < 9; i++) pair(1000 + i * 1000, 1020 + i * 1000, 1110 + i * 1000)
  eq('steady link', est.offset, 100)
  // one asymmetric spike: the pong comes back 200 ms late
  est.observe((20000 + 20220) / 2, 20110, 20110)
  eq('a late pong does not move the offset', est.offset, 100)
  // a real clock step wins once most of the window carries it
  for (let i = 0; i < 15; i++) est.observe(30000 + i * 1000 + 10, 30110 + i * 1000 + 50, 30110 + i * 1000 + 50)
  eq('a sustained shift is followed', est.offset, 150)
}

// --- DelayStats: min/med/p95/max + sparkline buffer ---
{
  const d = new DelayStats()
  eq('empty stats', d.summary, null)
  d.push(null) // no offset — does not count
  eq('null does not count', d.summary, null)
  for (let i = 1; i <= 20; i++) d.push(i) // min 1, max 20, median 10.5
  const s = d.summary!
  eq('n', s.n, 20)
  eq('min', s.min, 1)
  eq('median', s.med, 10.5)
  ok('p95 between 19 and 20', s.p95 > 19 && s.p95 <= 20, `p95=${s.p95}`)
  eq('max', s.max, 20)
  // sliding window: 60 new samples push out the first 20
  for (let i = 0; i < 60; i++) d.push(100)
  eq('window slides (n)', d.summary!.n, 60)
  eq('window slides (min)', d.summary!.min, 100)
  ok('sparkline keeps history', d.sparkline.length === 60, `len=${d.sparkline.length}`)
}

// --- sparklinePath ---
eq('sparkline needs at least 2 samples', sparklinePath([1]), '')
{
  const p = sparklinePath([0, 10, 0], 100, 10)
  ok('sparkline starts with M and has 3 points', p.startsWith('M') && p.split('L').length === 3, p)
  ok('sparkline reaches the w edge', p.includes('100.0,'), p)
  ok('middle peak is at the top (y≈0)', p.split('L')[0].endsWith(',0.0') || p.includes('50.0,0.0'), p)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
