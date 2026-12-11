// Shape validation for what a phone sends, applied by the host BEFORE
// routing: a string/null/NaN field must be dropped here, not throw inside
// a datachannel handler (or half-apply in an engine). Ranges stay the
// engines' business (they clamp); this layer guarantees types, finiteness,
// array shapes and bounded sizes. The wire format is unchanged.

import { KIT_PARAM } from './drumkits.ts'

export const MAX_NAME_LEN = 32
export const MAX_ID_LEN = 64
export const MAX_HELD = 32
export const MAX_PARAMS = 32
export const MAX_LOOP_ITEMS = 4096

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LEN

function numberTuples(v: unknown, width: number): boolean {
  if (!Array.isArray(v) || v.length > MAX_LOOP_ITEMS) return false
  for (const row of v) {
    if (!Array.isArray(row) || row.length < width) return false
    for (let i = 0; i < width; i++) if (!isNum(row[i])) return false
  }
  return true
}

function numbers(v: unknown): boolean {
  if (!Array.isArray(v) || v.length > MAX_LOOP_ITEMS) return false
  for (const n of v) if (!isNum(n)) return false
  return true
}

function loopHeader(m: Record<string, unknown>): boolean {
  return isNum(m.bars) && isNum(m.startStep) && typeof m.on === 'boolean' && isNum(m.t)
}

/** The message when its shape is sound (hello gets a bounded name), null
 *  when it must be dropped. A bye is the hub's own, never a phone's. */
export function parseToHost(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'object' || raw === null) return null
  const m = raw as Record<string, unknown>
  if (typeof m.playerId !== 'string') return null
  switch (m.type) {
    case 'bye':
      return m
    case 'hello':
      if (typeof m.name !== 'string') return null
      if (m.name.length > MAX_NAME_LEN) m.name = m.name.slice(0, MAX_NAME_LEN)
      return m
    case 'ping': {
      if (!isNum(m.t)) return null
      if (m.held === undefined) return m
      if (!Array.isArray(m.held) || m.held.length > MAX_HELD) return null
      for (const id of m.held) if (!isId(id)) return null
      return m
    }
    case 'note':
      if (!isId(m.id) || typeof m.on !== 'boolean' || !isNum(m.t)) return null
      if (m.seq !== undefined && !isNum(m.seq)) return null
      if (m.on && (!isNum(m.x) || !isNum(m.y))) return null
      return m
    case 'param': {
      if (!isId(m.id) || !isNum(m.t)) return null
      if (m.seq !== undefined && !isNum(m.seq)) return null
      const values = m.values
      if (typeof values !== 'object' || values === null || Array.isArray(values)) return null
      const keys = Object.keys(values)
      if (keys.length > MAX_PARAMS) return null
      for (const k of keys) if (!isNum((values as Record<string, unknown>)[k])) return null
      // a kit choice without its value has nothing to apply; the engine
      // resolves an unknown index to the default kit (kitIndex)
      if (m.id === KIT_PARAM && !('kit' in values)) return null
      return m
    }
    case 'drumloop':
      return loopHeader(m) && numberTuples(m.hits, 2) ? m : null
    case 'bassloop':
    case 'chordloop':
      return loopHeader(m) && numberTuples(m.hits, 3) ? m : null
    case 'shakeloop':
    case 'gateloop':
      return loopHeader(m) && numbers(m.env) ? m : null
    default:
      return null
  }
}
