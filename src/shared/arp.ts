// Piano arpeggiator settings — PLAYER-owned state like the pad's tone: the
// phone sends them as a `param` (id ARP_PARAM_ID, commit on ctrl) and
// re-declares them in the piano's snapshot; the host applies them to free
// play and to the loop playback. The note order math is pure and shared.

export type ArpPattern = 'up' | 'down' | 'updown' | 'random'

export const ARP_PATTERNS: readonly ArpPattern[] = ['up', 'down', 'updown', 'random']

/** Grid steps (16ths) between two arp notes: 1/16, 1/8, 1/4. */
export const ARP_RATES: readonly number[] = [1, 2, 4]

export interface ArpSettings {
  /** false = CHORD (all notes at once), true = ARP. */
  on: boolean
  pattern: ArpPattern
  rate: number
  octaves: number
}

export const DEFAULT_ARP: ArpSettings = { on: false, pattern: 'up', rate: 1, octaves: 1 }

export const ARP_PARAM_ID = 'arp'

/** Wire form: the param message's numeric values. */
export function arpToValues(s: ArpSettings): Record<string, number> {
  return { mode: s.on ? 1 : 0, pattern: ARP_PATTERNS.indexOf(s.pattern), rate: s.rate, octaves: s.octaves }
}

/** Wire → settings; a field that is missing or out of range keeps its
 *  value from `base` (a malformed param never yields an unplayable arp). */
export function arpFromValues(values: Record<string, number>, base: ArpSettings = DEFAULT_ARP): ArpSettings {
  const pattern = ARP_PATTERNS[values.pattern]
  return {
    on: values.mode === 0 || values.mode === 1 ? values.mode === 1 : base.on,
    pattern: pattern ?? base.pattern,
    rate: ARP_RATES.includes(values.rate) ? values.rate : base.rate,
    octaves: values.octaves === 1 || values.octaves === 2 ? values.octaves : base.octaves,
  }
}

/** The notes the arp runs over, low to high: the chord's voicing without
 *  its low root, repeated an octave up for `octaves` 2. */
export function arpTones(chordNotes: readonly number[], octaves: number): number[] {
  const upper = chordNotes.slice(1)
  const out = [...upper]
  for (let o = 1; o < octaves; o++) out.push(...upper.map((n) => n + 12 * o))
  return out
}

/** Index into the tones for the i-th arp step. `updown` turns around
 *  without repeating the ends; `random` never repeats `prev`. */
export function arpIndex(pattern: ArpPattern, n: number, i: number, prev: number | null, rnd: () => number): number {
  if (n <= 1) return 0
  switch (pattern) {
    case 'up':
      return i % n
    case 'down':
      return n - 1 - (i % n)
    case 'updown': {
      const period = 2 * n - 2
      const k = i % period
      return k < n ? k : period - k
    }
    case 'random': {
      if (prev === null || prev < 0 || prev >= n) return Math.min(n - 1, Math.floor(rnd() * n))
      const j = Math.min(n - 2, Math.floor(rnd() * (n - 1)))
      return j >= prev ? j + 1 : j
    }
  }
}
