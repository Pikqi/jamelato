// Jedinični test faze 4 (čista logika iz tap.ts i metronome.ts, bez DOM-a):
// node --experimental-strip-types test/tap.test.ts
import { tapError, TapStats, tapHistogram } from '../src/host/tap.ts'
import { Metronome } from '../src/host/metronome.ts'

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

// --- tapError: presavijanje u (−interval/2, +interval/2] ---
eq('tap tačno na beat → 0', tapError(1000, 1000, 600), 0)
eq('tap 50 ms posle beat-a → +50', tapError(1050, 1000, 600), 50)
eq('tap 50 ms pre beat-a → −50', tapError(1550, 1000, 600), -50)
eq('tap na sledećem beat-u → 0', tapError(1600, 1000, 600), 0)
eq('dva takta kasnije se presavije na najbliži beat', tapError(2900, 1000, 600), 100)
eq('tap pre prvog beat-a se presavije', tapError(700, 1000, 600), 300)
eq('negativno vreme radi', tapError(-500, -500, 600), 0)
// tačno ±interval/2 pada na +stranu (konzistentan izbor ivice)
eq('tačno +interval/2 → +interval/2', tapError(1300, 1000, 600), 300)

// --- TapStats: prozor, summary ---
{
  const t = new TapStats(5)
  eq('prazan summary → null', t.summary, null)
  t.push(-40)
  t.push(60)
  t.push(null) // nema ofseta — ignoriše se
  t.push(NaN) // ne-konačno — ignoriše se
  const s = t.summary!
  eq('n ignoriše null/NaN', s.n, 2)
  eq('mediana potpisane greške', s.med, 10)
  eq('p95 apsolutne greške (interpolacija)', s.p95abs, 59)
  for (let i = 0; i < 10; i++) t.push(100 + i)
  eq('klizni prozor odseče stare uzorke', t.values.length, 5)
  ok('najstariji je pao iz prozora', t.values[0] !== -40, JSON.stringify(t.values))
}

// --- tapHistogram: klase ±300 ms / 25 ms, opseg [−300, +300) ---
{
  const h = tapHistogram([0, 10, 275, 300, -300, 301, 500, NaN])
  eq('24 klase od ±300/25', h.bins.length, 24)
  eq('from = −300', h.from, -300)
  eq('bucket = 25', h.bucketMs, 25)
  eq('broji samo uzorke u opsegu', h.count, 4) // 0, 10, 275, −300
  eq('klasa za 0 i 10 (idx 12)', [h.bins[12], h.bins[13]], [2, 0])
  eq('ivica −300 pada u prvu klasu', h.bins[0], 1)
  eq('275 pada u poslednju klasu', h.bins[23], 1)
  eq('+300 je van opsega (poslednja klasa ostaje 1)', h.bins[23], 1)
  ok('prazan histogram', tapHistogram([]).bins.every((b) => b === 0))
}

// --- Metronome: lažni satovi, prozori šedulera ---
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

// 100 BPM → interval 600 ms; beat 0 akcenut, ostali ne (4/4)
{
  const { m, beats } = fakeMetronome(1000, 9000)
  eq('interval za 100 BPM', m.intervalMs, 600)
  ok('nije startovan', !m.running)
  m.start() // startAudio=1000, epoch=9000−1000=8000 → beat0Wall=9000
  eq('beat0 na zidnom satu', m.beat0WallMs, 9000)
  m.scheduleWindow(1000, 1250) // beat na 1000 (u prozoru)
  eq('prvi beat na startu, akcenut', beats, [[1000, true]])
  m.scheduleWindow(1250, 1300) // ništa novo
  eq('nema duplog šedulovanja', beats, [[1000, true]])
  m.scheduleWindow(1300, 1700) // beat na 1600
  eq('drugi beat bez akcenta', beats, [[1000, true], [1600, false]])
  m.scheduleWindow(1700, 3600) // beat-i na 2200, 2800, 3400 (3400 = novi akcenut)
  eq(
    'naredni beat-i, akcenut na 5. (idx 4)',
    beats,
    [[1000, true], [1600, false], [2200, false], [2800, false], [3400, true]],
  )
  eq('brojač beat-ova', m.beats, 5)
  m.stop()
  ok('stop zaustavlja', !m.running)
  m.scheduleWindow(3600, 6000)
  eq('posle stop() nema beat-ova', beats.length, 5)
}

// start usred otvorenog prozora: prošli deo prozora se ne šeduluje
{
  const { m, beats } = fakeMetronome(1500, 8000)
  m.start() // startAudio=1500, usred prozora [1000,1600) koji je u toku
  m.scheduleWindow(1000, 1600)
  eq('beat tek od starta, ne od početka prozora', beats, [[1500, true]])
}

// restart: novi niz beat-ova od novog starta
{
  const { m, beats } = fakeMetronome(0, 1000)
  m.start()
  m.scheduleWindow(0, 700) // beat-i na 0 i 600
  eq('dva beat-a u prvom prozoru', beats, [[0, true], [600, false]])
  m.stop()
  m.start() // novi niz; lažni sat stoji → startAudio opet 0
  m.scheduleWindow(700, 1400) // 0 i 600 preskočeni (< from), 1200 se pali
  eq('restart počinje novi niz od starta', beats, [
    [0, true],
    [600, false],
    [1200, false],
  ])
}

// satovi idu zajedno: beat na zidnom satu prati audio sat
{
  const { m, beats, advance } = fakeMetronome(0, 1000)
  m.start() // beat0Wall = 1000
  advance(250) // oba sata +250
  m.scheduleWindow(250, 1300) // beat-i na 600 i 1200 (audio sat); beat 0 na
  // vremenu 0 je ispao iz prozora pa beat na 600 ima indeks 1 (bez akcenta)
  eq('beat-i u prozoru', beats, [[600, false], [1200, false]])
  const wallBeat = m.beat0WallMs + beats[0][0]
  ok('zidni beat prati audio (epoch + audioMs)', wallBeat === 1000 + 600, `wall=${wallBeat}`)
}

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nsamo ${pass} prošlo`)
process.exit(fail.length === 0 ? 0 : 1)
