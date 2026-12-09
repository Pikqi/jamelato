// Shared tempo constants — the grid convention of the whole session, used
// by the host transport (src/host/transport.ts) and by the phones, which
// reconstruct the grid locally and drive their recording UI from it.
export const DEFAULT_BPM = 100
export const BEATS_PER_BAR = 4
/** Sixteenth notes — the quantization grid for recorded hits. */
export const STEPS_PER_BEAT = 4
export const BAR_STEPS = BEATS_PER_BAR * STEPS_PER_BEAT // 16
