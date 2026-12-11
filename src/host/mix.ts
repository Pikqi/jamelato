// Host-side mixer state: per-player mute/solo, volume fader and 3-band EQ,
// plus the band registry shared by the audio graph (audio.ts) and the
// strip UI (mixStrip.ts). Pure so it stays testable from node — the
// engines (copied-from-POC modules) only consume the resulting gain.
// Host-only: the phones are never told.

export type EqBand = 'low' | 'mid' | 'high'
export type Eq = Record<EqBand, number>

export interface EqBandDef {
  id: EqBand
  label: string
  type: 'lowshelf' | 'peaking' | 'highshelf'
  /** Shelf corner / peak center, Hz. */
  freq: number
  /** Peak width (peaking only — shelves ignore Q). */
  q: number
}

export const EQ_BANDS: readonly EqBandDef[] = [
  { id: 'low', label: 'Low', type: 'lowshelf', freq: 250, q: 1 },
  { id: 'mid', label: 'Mid', type: 'peaking', freq: 1000, q: 0.8 },
  { id: 'high', label: 'High', type: 'highshelf', freq: 4000, q: 1 },
]

/** EQ boost/cut range, ±dB. */
export const EQ_MAX_DB = 12
/** Volume fader: linear gain 0…VOLUME_MAX (1 = unity). */
export const VOLUME_MAX = 1.5
export const VOLUME_DEFAULT = 1

export const flatEq = (): Eq => ({ low: 0, mid: 0, high: 0 })

const finite = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback)

export function clampVolume(v: number): number {
  return Math.min(VOLUME_MAX, Math.max(0, finite(v, VOLUME_DEFAULT)))
}

export function clampDb(db: number): number {
  return Math.min(EQ_MAX_DB, Math.max(-EQ_MAX_DB, finite(db, 0)))
}

export function formatVolume(v: number): string {
  return `${Math.round(v * 100)}%`
}

export function formatDb(db: number): string {
  const r = Math.round(db)
  return `${r > 0 ? '+' : ''}${r} dB`
}

/** Channel gain for a player: mute always wins (0 even when soloed), any
 *  active solo silences everyone but the soloed players, otherwise the
 *  fader volume. */
export function channelGain(
  playerId: string,
  muted: ReadonlySet<string>,
  soloed: ReadonlySet<string>,
  volume = VOLUME_DEFAULT,
): number {
  if (muted.has(playerId)) return 0
  if (soloed.size > 0 && !soloed.has(playerId)) return 0
  return volume
}

export interface MixView {
  muted: boolean
  soloed: boolean
  volume: number
  eq: Eq
}

/** Every player's mixer settings. Solo is exclusive: at most one soloed
 *  player; Solo on the soloed player clears it. */
export class MixState {
  private readonly muted = new Set<string>()
  private readonly soloed = new Set<string>()
  private readonly volumes = new Map<string, number>()
  private readonly eqs = new Map<string, Eq>()

  view(id: string): MixView {
    return {
      muted: this.muted.has(id),
      soloed: this.soloed.has(id),
      volume: this.volumes.get(id) ?? VOLUME_DEFAULT,
      eq: { ...(this.eqs.get(id) ?? flatEq()) },
    }
  }

  gain(id: string): number {
    return channelGain(id, this.muted, this.soloed, this.volumes.get(id) ?? VOLUME_DEFAULT)
  }

  toggleMute(id: string): void {
    if (this.muted.has(id)) this.muted.delete(id)
    else this.muted.add(id)
  }

  toggleSolo(id: string): void {
    const was = this.soloed.has(id)
    this.soloed.clear()
    if (!was) this.soloed.add(id)
  }

  setVolume(id: string, v: number): void {
    this.volumes.set(id, clampVolume(v))
  }

  setEq(id: string, band: EqBand, db: number): void {
    const eq = this.eqs.get(id) ?? flatEq()
    eq[band] = clampDb(db)
    this.eqs.set(id, eq)
  }

  /** Forgets the player (bye) — a rejoining player starts at unity, flat. */
  drop(id: string): void {
    this.muted.delete(id)
    this.soloed.delete(id)
    this.volumes.delete(id)
    this.eqs.delete(id)
  }
}

export interface MasterMix {
  volume: number
  eq: Eq
}

/** sessionStorage key for the master strip — per tab, like the room code
 *  (hub.ts CODE_KEY): a reload keeps it, a new tab starts at unity, flat. */
const MASTER_KEY = 'elato-master'

export type MixStore = Pick<Storage, 'getItem' | 'setItem'>

/** The stored master strip, sanitized; unity/flat when absent or garbage. */
export function loadMaster(store: MixStore | null): MasterMix {
  const m: MasterMix = { volume: VOLUME_DEFAULT, eq: flatEq() }
  let raw: unknown = null
  try {
    raw = JSON.parse(store?.getItem(MASTER_KEY) ?? 'null')
  } catch {
    return m
  }
  if (!raw || typeof raw !== 'object') return m
  const r = raw as { volume?: unknown; eq?: Record<string, unknown> }
  if (typeof r.volume === 'number') m.volume = clampVolume(r.volume)
  for (const b of EQ_BANDS) {
    const db = r.eq?.[b.id]
    if (typeof db === 'number') m.eq[b.id] = clampDb(db)
  }
  return m
}

export function storeMaster(store: MixStore | null, m: MasterMix): void {
  try {
    store?.setItem(MASTER_KEY, JSON.stringify(m))
  } catch {
    // sessionStorage unavailable — the master just won't survive a reload
  }
}
