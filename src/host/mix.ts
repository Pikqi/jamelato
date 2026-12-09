// Host-side mute/solo decision, pure so it stays testable from node — the
// engines (copied-from-POC modules) only consume the resulting gain.

/** Channel gain for a player: mute always wins (0 even when soloed), and
 *  any active solo silences everyone but the soloed players. */
export function channelGain(
  playerId: string,
  muted: ReadonlySet<string>,
  soloed: ReadonlySet<string>,
): number {
  if (muted.has(playerId)) return 0
  if (soloed.size > 0 && !soloed.has(playerId)) return 0
  return 1
}
