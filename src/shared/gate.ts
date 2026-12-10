// Pad volume gate resolution: the gate is a drawn gain curve, finer than
// the 16th grid the recorded loops use — one value per 64th note.

import { BAR_STEPS } from './tempo.ts'

/** Gate cells per 16th grid step. */
export const GATE_CELLS_PER_STEP = 4

/** Gate cells per bar (64). */
export const GATE_CELLS_PER_BAR = BAR_STEPS * GATE_CELLS_PER_STEP
