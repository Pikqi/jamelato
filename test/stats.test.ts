// Jedinični test faze 3 (čista instrumentacija: Cristian, delay statistika,
// sparkline): node --experimental-strip-types test/stats.test.ts
import {
  DelayStats,
  OffsetEstimator,
  Window,
  median,
  quantile,
  sparklinePath,
} from '../src/host/stats.ts'

let pass = 0
const fail: string[] = []

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fail.push(`${name}\n  očekivano: ${e}\n  dobijeno:   ${a}`)
}
function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) pass++
  else fail.push(`${name}${detail ? ' — ' + detail : ''}`)
}

// --- median / quantile ---
eq('median neparnog', median([3, 1, 2]), 2)
eq('median parnog (prosek srednja dva)', median([4, 1, 3, 2]), 2.5)
ok('median praznog je NaN', Number.isNaN(median([])))
eq('quantile p50 = median', quantile([1, 2, 3, 4], 0.5), 2.5)
eq('quantile p0 = min', quantile([5, 1, 3], 0), 1)
eq('quantile p100 = max', quantile([5, 1, 3], 1), 5)
eq('quantile interpolacija (p95 na 20 uzoraka)', quantile(Array.from({ length: 20 }, (_, i) => i + 1), 0.95), 19.05)

// --- Window: klizni prozor ---
{
  const w = new Window(3)
  w.push(1); w.push(2); w.push(3); w.push(4)
  eq('window zadržava samo poslednja 3', w.values, [2, 3, 4])
}

// --- OffsetEstimator: Cristianov algoritam ---
{
  const off = new OffsetEstimator()
  ok('pre prvog para nema ofset', !off.ready)
  // telefon kasni 100 ms iza hosta: t_ping = t0 − 100 → ofset = host − telefon ≈ +100
  // (jedan par: (1000+1006)/2 − 900 = 103; rtt 6 ms unosi ±3 ms neodređenosti)
  eq('ofset iz jednog para', off.observe(900, 1000, 1006), 103)
}
{
  const off = new OffsetEstimator()
  // rtt 4 ms: t_ping = 950, t0=1000, t1=1004 → (1000+1004)/2 − 950 = 52
  off.observe(950, 1000, 1004)
  eq('ofset sa jednostrukim uzorkom', off.offset, 52)
  eq('rtt poslednjeg para', off.rttMs, 4)
  ok('ofset spreman', off.ready)
  // mediana pre prozora gutne autlajder: 9 uzoraka sa ofsetom 1001, pa divlji skok
  const big = new OffsetEstimator(20)
  for (let i = 0; i < 9; i++) big.observe(1000, 2000, 2002) // ofset = 1001 svaki
  big.observe(99999, 100000, 100002) // autlajder: ofset = 2
  ok('mediana ignoriše autlajder', Math.abs(big.offset - 1001) < 1, `ofset=${big.offset}`)
}

// --- DelayStats: min/med/p95/max + sparkline bafer ---
{
  const d = new DelayStats()
  eq('prazna statistika', d.summary, null)
  d.push(null) // bez ofseta — ne računa se
  eq('null se ne računa', d.summary, null)
  for (let i = 1; i <= 20; i++) d.push(i) // min 1, max 20, mediana 10.5
  const s = d.summary!
  eq('n', s.n, 20)
  eq('min', s.min, 1)
  eq('mediana', s.med, 10.5)
  ok('p95 između 19 i 20', s.p95 > 19 && s.p95 <= 20, `p95=${s.p95}`)
  eq('max', s.max, 20)
  // klizni prozor: 60 novih uzoraka istisne prvih 20
  for (let i = 0; i < 60; i++) d.push(100)
  eq('prozor se klizi (n)', d.summary!.n, 60)
  eq('prozor se klizi (min)', d.summary!.min, 100)
  ok('sparkline pamti istoriju', d.sparkline.length === 60, `len=${d.sparkline.length}`)
}

// --- sparklinePath ---
eq('sparkline treba bar 2 uzorka', sparklinePath([1]), '')
{
  const p = sparklinePath([0, 10, 0], 100, 10)
  ok('sparkline počinje M i ima 3 tačke', p.startsWith('M') && p.split('L').length === 3, p)
  ok('sparkline ide do ivice w', p.includes('100.0,'), p)
  ok('srednji vrh je gore (y≈0)', p.split('L')[0].endsWith(',0.0') || p.includes('50.0,0.0'), p)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nsamo ${pass} prošlo`)
process.exit(fail.length === 0 ? 0 : 1)
