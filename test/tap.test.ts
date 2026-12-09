// Unit tests for tap.ts and metronome.ts pure logic (no DOM):
// node --experimental-strip-types test/tap.test.ts
import { tapError, TapStats, tapHistogram } from '../src/host/tap.ts'
import { Metronome } from '../src/host/metronome.ts'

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

// --- tapError: folding into (−interval/2, +interval/2] ---
eq('tap exactly on the beat → 0', tapError(1000, 1000, 600), 0)
eq('tap 50 ms after the beat → +50', tapError(1050, 1000, 600), 50)
eq('tap 50 ms before the beat → −50', tapError(1550, 1000, 600), -50)
eq('tap on the next beat → 0', tapError(1600, 1000, 600), 0)
eq('two bars later folds to the nearest beat', tapError(2900, 1000, 600), 100)
eq('tap before the first beat folds', tapError(700, 1000, 600), 300)
eq('negative time works', tapError(-500, -500, 600), 0)
// exactly ±interval/2 falls on the + side (a consistent edge choice)
eq('exactly +interval/2 → +interval/2', tapError(1300, 1000, 600), 300)

// --- TapStats: window, summary ---
{
  const t = new TapStats(5)
  eq('empty summary → null', t.summary, null)
  t.push(-40)
  t.push(60)
  t.push(null) // no offset — ignored
  t.push(NaN) // non-finite — ignored
  const s = t.summary!
  eq('n ignores null/NaN', s.n, 2)
  eq('median of the signed error', s.med, 10)
  eq('p95 of the absolute error (interpolated)', s.p95abs, 59)
  for (let i = 0; i < 10; i++) t.push(100 + i)
  eq('sliding window drops old samples', t.values.length, 5)
  ok('the oldest fell out of the window', t.values[0] !== -40, JSON.stringify(t.values))
}

// --- tapHistogram: ±300 ms / 25 ms bins, range [−300, +300) ---
{
  const h = tapHistogram([0, 10, 275, 300, -300, 301, 500, NaN])
  eq('24 bins of ±300/25', h.bins.length, 24)
  eq('from = −300', h.from, -300)
  eq('bucket = 25', h.bucketMs, 25)
  eq('counts only samples in range', h.count, 4) // 0, 10, 275, −300
  eq('bin for 0 and 10 (idx 12)', [h.bins[12], h.bins[13]], [2, 0])
  eq('edge −300 falls into the first bin', h.bins[0], 1)
  eq('275 falls into the last bin', h.bins[23], 1)
  eq('+300 is out of range (last bin stays 1)', h.bins[23], 1)
  ok('empty histogram', tapHistogram([]).bins.every((b) => b === 0))
}

// --- Metronome: fake clocks, scheduler windows ---
function fakeMetronome(audioStart = 0, wallStart = 5000) {
  let audio = audioStart
  let wall = wallStart
  const beats: Array<[number, boolean]> = []
  const m = new Metronome({
    getAudioNowMs: () => audio,
    getWallNowMs: () => wall,
    onBeat: (ms, accent) => beats.push([ms, accent]),
  })
  return {
    m,
    beats,
    advance: (ms: number) => {
      audio += ms
      wall += ms
    },
  }
}

// 100 BPM → 600 ms interval; beat 0 accented, the rest not (4/4)
{
  const { m, beats } = fakeMetronome(1000, 9000)
  eq('interval for 100 BPM', m.intervalMs, 600)
  ok('not started', !m.running)
  m.start() // startAudio=1000, epoch=9000−1000=8000 → beat0Wall=9000
  eq('beat0 on the wall clock', m.beat0WallMs, 9000)
  m.scheduleWindow(1000, 1250) // beat at 1000 (in the window)
  eq('first beat at start, accented', beats, [[1000, true]])
  m.scheduleWindow(1250, 1300) // nothing new
  eq('no double scheduling', beats, [[1000, true]])
  m.scheduleWindow(1300, 1700) // beat at 1600
  eq('second beat without accent', beats, [[1000, true], [1600, false]])
  m.scheduleWindow(1700, 3600) // beats at 2200, 2800, 3400 (3400 = new accent)
  eq(
    'following beats, accent on the 5th (idx 4)',
    beats,
    [[1000, true], [1600, false], [2200, false], [2800, false], [3400, true]],
  )
  eq('beat counter', m.beats, 5)
  m.stop()
  ok('stop stops', !m.running)
  m.scheduleWindow(3600, 6000)
  eq('no beats after stop()', beats.length, 5)
}

// start in the middle of an open window: the past part is not scheduled
{
  const { m, beats } = fakeMetronome(1500, 8000)
  m.start() // startAudio=1500, in the middle of window [1000,1600) in progress
  m.scheduleWindow(1000, 1600)
  eq('beat only from start, not from window start', beats, [[1500, true]])
}

// restart: a new beat series from the new start
{
  const { m, beats } = fakeMetronome(0, 1000)
  m.start()
  m.scheduleWindow(0, 700) // beats at 0 and 600
  eq('two beats in the first window', beats, [[0, true], [600, false]])
  m.stop()
  m.start() // new series; the fake clock stands still → startAudio is 0 again
  m.scheduleWindow(700, 1400) // 0 and 600 skipped (< from), 1200 fires
  eq('restart begins a new series from start', beats, [
    [0, true],
    [600, false],
    [1200, false],
  ])
}

// clocks move together: the wall-clock beat follows the audio clock
{
  const { m, beats, advance } = fakeMetronome(0, 1000)
  m.start() // beat0Wall = 1000
  advance(250) // both clocks +250
  m.scheduleWindow(250, 1300) // beats at 600 and 1200 (audio clock); beat 0 at
  // time 0 fell out of the window, so the beat at 600 has index 1 (no accent)
  eq('beats in the window', beats, [[600, false], [1200, false]])
  const wallBeat = m.beat0WallMs + beats[0][0]
  ok('wall beat follows audio (epoch + audioMs)', wallBeat === 1000 + 600, `wall=${wallBeat}`)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
