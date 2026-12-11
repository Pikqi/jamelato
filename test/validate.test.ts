// Unit tests for the host-side message shape validation:
// node --experimental-strip-types test/validate.test.ts
import { MAX_HELD, MAX_ID_LEN, MAX_LOOP_ITEMS, MAX_NAME_LEN, parseToHost } from '../src/shared/validate.ts'

let pass = 0
const fail: string[] = []
function ok(name: string, cond: boolean): void {
  if (cond) pass++
  else fail.push(name)
}
const P = { playerId: 'p1' }
const good = (m: object) => parseToHost({ ...P, ...m }) !== null
const bad = (m: object) => parseToHost({ ...P, ...m }) === null

ok('non-object', parseToHost('x') === null && parseToHost(null) === null && parseToHost(5) === null)
ok('missing playerId', parseToHost({ type: 'ping', t: 1 }) === null)
ok('unknown type', bad({ type: 'nope' }))
ok('missing type', bad({}))
ok('bye', good({ type: 'bye' }))

// hello
ok('hello ok', good({ type: 'hello', name: 'Ana', instrument: 'pad', t: 1, req: 1 }))
ok('hello name not a string', bad({ type: 'hello', name: 5 }) && bad({ type: 'hello', name: null }))
{
  const m = parseToHost({ ...P, type: 'hello', name: 'x'.repeat(500) })
  ok('hello name truncated', m !== null && (m.name as string).length === MAX_NAME_LEN)
}

// ping
ok('ping ok', good({ type: 'ping', t: 1 }) && good({ type: 'ping', t: 1, held: ['1', 'shake'] }))
ok('ping t bad', bad({ type: 'ping', t: '1' }) && bad({ type: 'ping', t: NaN }) && bad({ type: 'ping' }))
ok('ping held not array', bad({ type: 'ping', t: 1, held: 'abc' }) && bad({ type: 'ping', t: 1, held: null }))
ok('ping held non-string id', bad({ type: 'ping', t: 1, held: [1] }) && bad({ type: 'ping', t: 1, held: [null] }))
ok('ping held too many', bad({ type: 'ping', t: 1, held: Array.from({ length: MAX_HELD + 1 }, (_, i) => String(i)) }))
ok('ping held id too long', bad({ type: 'ping', t: 1, held: ['x'.repeat(MAX_ID_LEN + 1)] }))

// note
ok('note on ok', good({ type: 'note', id: '1', on: true, x: 0.5, y: 0.2, t: 1, seq: 3 }))
ok('note off ok (no x/y)', good({ type: 'note', id: '1', on: false, t: 1 }))
ok('note on without x/y', bad({ type: 'note', id: '1', on: true, t: 1 }))
ok('note x/y NaN/string/null', bad({ type: 'note', id: '1', on: true, x: NaN, y: 0, t: 1 }) &&
  bad({ type: 'note', id: '1', on: true, x: '0.5', y: 0, t: 1 }) &&
  bad({ type: 'note', id: '1', on: true, x: 0, y: null, t: 1 }) &&
  bad({ type: 'note', id: '1', on: true, x: Infinity, y: 0, t: 1 }))
ok('note id bad', bad({ type: 'note', id: 1, on: false, t: 1 }) && bad({ type: 'note', id: '', on: false, t: 1 }) &&
  bad({ type: 'note', id: 'x'.repeat(MAX_ID_LEN + 1), on: false, t: 1 }) && good({ type: 'note', id: 'x'.repeat(MAX_ID_LEN), on: false, t: 1 }))
ok('note on not boolean', bad({ type: 'note', id: '1', on: 'yes', t: 1 }) && bad({ type: 'note', id: '1', t: 1 }))
ok('note t bad', bad({ type: 'note', id: '1', on: false, t: 'now' }) && bad({ type: 'note', id: '1', on: false }))
ok('note seq bad', bad({ type: 'note', id: '1', on: false, t: 1, seq: 'a' }) && bad({ type: 'note', id: '1', on: false, t: 1, seq: NaN }))

// param
ok('param ok', good({ type: 'param', id: 'tone', values: { wave: 1, detune: -3.5 }, t: 1, seq: 2, commit: true }))
ok('param values bad', bad({ type: 'param', id: 'tone', values: null, t: 1 }) &&
  bad({ type: 'param', id: 'tone', values: [1], t: 1 }) &&
  bad({ type: 'param', id: 'tone', values: 'x', t: 1 }) &&
  bad({ type: 'param', id: 'tone', t: 1 }))
ok('param value non-finite', bad({ type: 'param', id: 'tone', values: { a: NaN }, t: 1 }) &&
  bad({ type: 'param', id: 'tone', values: { a: '1' }, t: 1 }))
ok('param too many keys', bad({ type: 'param', id: 'tone', t: 1,
  values: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 1])) }))
ok('param id/t bad', bad({ type: 'param', id: 5, values: {}, t: 1 }) && bad({ type: 'param', id: 'tone', values: {}, t: null }))
// the drums kit choice: shape-checked here, an unknown index is the
// engine's business (it falls back to the default kit)
ok('kit param ok', good({ type: 'param', id: 'kit', values: { kit: 2 }, t: 1, seq: 4, commit: true }) &&
  good({ type: 'param', id: 'kit', values: { kit: 99 }, t: 1 }))
ok('kit param garbage', bad({ type: 'param', id: 'kit', values: {}, t: 1 }) &&
  bad({ type: 'param', id: 'kit', values: { wave: 1 }, t: 1 }) &&
  bad({ type: 'param', id: 'kit', values: { kit: '808' }, t: 1 }) &&
  bad({ type: 'param', id: 'kit', values: { kit: null }, t: 1 }) &&
  bad({ type: 'param', id: 'kit', values: { kit: Infinity }, t: 1 }))

// loops
const hdr = { bars: 2, startStep: 16, on: true, t: 1 }
ok('drumloop ok', good({ type: 'drumloop', ...hdr, hits: [[0, 1], [4, 2]] }) && good({ type: 'drumloop', ...hdr, hits: [] }))
ok('drumloop hits bad', bad({ type: 'drumloop', ...hdr, hits: null }) && bad({ type: 'drumloop', ...hdr, hits: 'ab' }) &&
  bad({ type: 'drumloop', ...hdr, hits: [null] }) && bad({ type: 'drumloop', ...hdr, hits: [[0]] }) &&
  bad({ type: 'drumloop', ...hdr, hits: [['a', 1]] }) && bad({ type: 'drumloop', ...hdr, hits: [[NaN, 1]] }) &&
  bad({ type: 'drumloop', ...hdr, hits: [1] }))
ok('drumloop header bad', bad({ type: 'drumloop', ...hdr, bars: '2', hits: [] }) &&
  bad({ type: 'drumloop', ...hdr, startStep: NaN, hits: [] }) && bad({ type: 'drumloop', ...hdr, on: 1, hits: [] }) &&
  bad({ type: 'drumloop', ...hdr, t: undefined, hits: [] }))
ok('drumloop too many hits', bad({ type: 'drumloop', ...hdr, hits: Array.from({ length: MAX_LOOP_ITEMS + 1 }, () => [0, 0]) }))
ok('bassloop ok', good({ type: 'bassloop', ...hdr, hits: [[0, 3, 2]] }))
ok('bassloop triples bad', bad({ type: 'bassloop', ...hdr, hits: [[0, 3]] }) && bad({ type: 'bassloop', ...hdr, hits: [[0, 3, 'x']] }))
ok('chordloop ok', good({ type: 'chordloop', ...hdr, hits: [[0, 5, 8]] }))
ok('chordloop triples bad', bad({ type: 'chordloop', ...hdr, hits: [[0, 5]] }) && bad({ type: 'chordloop', ...hdr, hits: [[0, null, 8]] }))
ok('shakeloop ok', good({ type: 'shakeloop', ...hdr, env: [0, 0.5, 1] }))
ok('gateloop ok', good({ type: 'gateloop', ...hdr, env: [0, 0.5, 1] }))
ok('env bad', bad({ type: 'shakeloop', ...hdr, env: 'abc' }) && bad({ type: 'shakeloop', ...hdr, env: null }) &&
  bad({ type: 'gateloop', ...hdr, env: [0, NaN] }) && bad({ type: 'gateloop', ...hdr, env: [0, '1'] }) &&
  bad({ type: 'gateloop', ...hdr, env: Array.from({ length: MAX_LOOP_ITEMS + 1 }, () => 0) }))

console.log(fail.length === 0 ? `PASS ${pass}/${pass}` : `FAIL:\n${fail.join('\n')}\nonly ${pass} passed`)
process.exit(fail.length === 0 ? 0 : 1)
