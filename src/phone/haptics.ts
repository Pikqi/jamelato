// Haptics shared by the phone loopers (drums, bass, shaker): a short
// pulse when REC arms and a tick at every loop boundary during
// playback. navigator.vibrate is feature-detected — iOS Safari has no
// Vibration API, there every pulse is a no-op. The looper logic has no
// navigator (it runs in node unit tests), so it reports through the
// io callback and the page routes it here.

export type HapticKind = 'rec' | 'tick'

/** Looper IO extension: report haptic moments — the page wires this to
 *  the shared pulses below. */
export interface HapticsIO {
  haptic?: (kind: HapticKind) => void
}

/** Pulse patterns in ms (navigator.vibrate: one length or
 *  [vibrate, pause, vibrate, …]). */
const PATTERNS: Record<HapticKind, number | number[]> = {
  rec: [20, 60, 20],
  tick: 15,
}

export function haptic(kind: HapticKind): void {
  navigator.vibrate?.(PATTERNS[kind])
}
