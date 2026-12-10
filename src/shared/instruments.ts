// Instrument ids known to both ends. A phone declares its instrument in
// `hello`; the hub echoes it in `welcome` and the host routes the player's
// note messages to the matching host-side engine. Adding an instrument
// means extending this union on BOTH ends in the same change — an unknown
// id falls back to DEFAULT_INSTRUMENT (never drops the player).

export type InstrumentId = 'pad' | 'drums' | 'pedal' | 'bass' | 'shaker' | 'piano'

export const DEFAULT_INSTRUMENT: InstrumentId = 'pad'

export const INSTRUMENT_IDS: readonly InstrumentId[] = ['pad', 'drums', 'pedal', 'bass', 'shaker', 'piano']

export function isInstrumentId(v: unknown): v is InstrumentId {
  return typeof v === 'string' && (INSTRUMENT_IDS as readonly string[]).includes(v)
}

/** Display names for rendered UI on both ends (host dashboard row, phone
 *  picker cards) — Record over InstrumentId so the compiler demands
 *  a label when the union grows. */
export const INSTRUMENT_LABELS: Record<InstrumentId, string> = {
  pad: 'XY pad',
  drums: 'Drums',
  pedal: 'Pedal',
  bass: 'Bass',
  shaker: 'Shaker',
  piano: 'Piano',
}
