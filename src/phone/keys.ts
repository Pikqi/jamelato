// Keyboard bindings for the drums, bass, piano and shaker — the input for
// players on a machine without a touchscreen (the pad and the pedal
// stay pointer-only). Pure tables and lookups, no DOM: the mounts
// translate a key into the same note flow a touch uses, so the host
// cannot tell a key press from a finger.

/** Lower-case e.key per drum, in DRUM_LABELS order — the 4×2 pad grid:
 *  top row Q W E R, bottom row A S D F. */
export const DRUM_KEYS: readonly string[] = ['q', 'w', 'e', 'r', 'a', 's', 'd', 'f']

/** e.key per bass pitch, low to high — the two rows mirror the on-screen
 *  strip: Z X C V B (low, bottom) and Q W E R T (high, top). */
export const BASS_KEYS: readonly string[] = ['z', 'x', 'c', 'v', 'b', 'q', 'w', 'e', 'r', 't']

/** e.key per piano chord, in CHORDS order — the 4×2 tile grid, the same
 *  keys as the drum pads: top row Q W E R, bottom row A S D F. */
export const CHORD_KEYS: readonly string[] = DRUM_KEYS

/** Drives the shaker's tap fallback — the same pipeline as a touch. */
export const SHAKER_KEY = ' '

/** True when the browser reports touch input (a touchscreen phone or
 *  laptop). Honest about the guarantee: maxTouchPoints > 0 says the
 *  browser SEES touch hardware, so keys stay off; 0 says no touch input
 *  exists and the keyboard is how this machine plays. Keys never replace
 *  a working touch — both inputs stay live on the instruments. */
export function hasTouchscreen(): boolean {
  return navigator.maxTouchPoints > 0
}

export function drumIndexOfKey(key: string): number | null {
  const i = DRUM_KEYS.indexOf(key.toLowerCase())
  return i >= 0 ? i : null
}

export function bassPitchOfKey(key: string): number | null {
  const i = BASS_KEYS.indexOf(key.toLowerCase())
  return i >= 0 ? i : null
}

export function chordOfKey(key: string): number | null {
  const i = CHORD_KEYS.indexOf(key.toLowerCase())
  return i >= 0 ? i : null
}

export function isShakerKey(key: string): boolean {
  return key === SHAKER_KEY
}

const KEY_ID_BASE = 1_000_000
const KEY_ORDER: readonly string[] = [...new Set([...DRUM_KEYS, ...BASS_KEYS])]

/** Stable note id for a held key — far above any pointer id a real touch
 *  produces, so a key and a finger never collide. Only defined for keys
 *  that map (the callers look the instrument up first). */
export function keyNoteId(key: string): number {
  return KEY_ID_BASE + KEY_ORDER.indexOf(key.toLowerCase())
}

/** Label printed on a keycap cue. */
export function keyCapLabel(key: string): string {
  return key === ' ' ? 'Space' : key.toUpperCase()
}

/** What can flip the keycap cues on or off. */
export type KeyCueEvent =
  | { kind: 'media'; fine: boolean }
  | { kind: 'pointer'; pointerType: string }
  | { kind: 'key' }

/** Cue visibility: they follow a fine hovering pointer (a laptop's mouse or
 *  trackpad), a touch hides them and a key press brings them back — the
 *  last input the player actually used wins. A mouse click changes
 *  nothing: it does not say whether the player uses the keyboard. */
export function keyCuesVisible(visible: boolean, ev: KeyCueEvent): boolean {
  switch (ev.kind) {
    case 'media':
      return ev.fine
    case 'pointer':
      return ev.pointerType === 'touch' ? false : visible
    case 'key':
      return true
  }
}
