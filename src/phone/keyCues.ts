// Keycap cues for the keyboard bindings (keys.ts): a small keycap on each
// bound pad or key plus a hint strip at the bottom. Visibility is one class
// on <html> (`key-cues`, driven by keyCuesVisible), so every mounted cue
// follows the player's last input without listeners of its own.

import { keyCapLabel, keyCuesVisible, type KeyCueEvent } from './keys.ts'

let tracking = false

function trackKeyCueInput(): void {
  if (tracking) return
  tracking = true
  const fine = matchMedia('(hover: hover) and (pointer: fine)')
  let visible = fine.matches
  const apply = (ev?: KeyCueEvent) => {
    if (ev) visible = keyCuesVisible(visible, ev)
    document.documentElement.classList.toggle('key-cues', visible)
  }
  fine.addEventListener('change', (e) => apply({ kind: 'media', fine: e.matches }))
  window.addEventListener('pointerdown', (e) => apply({ kind: 'pointer', pointerType: e.pointerType }), {
    capture: true,
    passive: true,
  })
  window.addEventListener('keydown', () => apply({ kind: 'key' }), { capture: true })
  apply()
}

export function keycap(key: string): HTMLElement {
  const el = document.createElement('kbd')
  el.className = 'keycap'
  el.textContent = keyCapLabel(key)
  return el
}

/** Puts a keycap on each [element, key] pair and the hint strip at the
 *  bottom of the screen; returns the removal of both. */
export function mountKeyCues(
  caps: ReadonlyArray<readonly [HTMLElement, string]>,
  ...hint: Array<string | HTMLElement>
): () => void {
  trackKeyCueInput()
  const capEls = caps.map(([el, key]) => el.appendChild(keycap(key)))
  const strip = document.createElement('div')
  strip.className = 'key-hint'
  strip.append(...hint)
  document.body.append(strip)
  return () => {
    for (const el of capEls) el.remove()
    strip.remove()
  }
}
