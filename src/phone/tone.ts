// XY pad tone controls — the player's own synth settings (wave, range,
// scale, detune, resonance, attack, release; src/shared/padsynth.ts),
// turned on a panel that swaps the volume gate's screen region (the pad
// mount hides the gate timeline while the tone panel is open), so the
// play area stays live and the sound can be shaped while playing. Unlike
// the pedal the PLAYER owns this state: knob turns go out as `param`
// messages (live updates on events while dragging, ONE commit on release
// over ctrl) and the pad's snapshot re-declares the whole state on every
// link-up. No DOM in the Tone class — the panel is mounted around it,
// testable from plain node.

import type { ParamMsg } from '../shared/protocol.ts'
import { PAD_TONE, applyToneValues, defaultPadTone, padToneKnob, type ToneState } from '../shared/padsynth.ts'
import { clampPedalValue, formatPedalValue, knobAngle, knobDragValue } from '../shared/pedal.ts'

export interface ToneIO {
  send: (msg: ParamMsg) => void
  /** Local acknowledge — vibration, does not wait for the host. */
  vibrate?: () => void
  now?: () => number
  /** Page-level monotonic counter, shared across instrument switches
   *  (the host orders a late live update against the commit by seq). */
  nextSeq?: () => number
}

/** Page-level cache so the tone survives an instrument switch and a
 *  reload (the host keeps each player's tone per playerId meanwhile). */
export interface ToneCache {
  values: ToneState
}

export class Tone {
  private readonly io: ToneIO
  readonly values: ToneState
  private seqCounter = 0
  private readonly now: () => number
  /** Set by mount() — repaints the panel after every state change. */
  onRender: (() => void) | null = null

  constructor(io: ToneIO, cache?: ToneCache) {
    this.io = io
    this.values = defaultPadTone()
    if (cache) applyToneValues(this.values, cache.values)
    this.now = io.now ?? (() => Date.now())
  }

  private nextSeq(): number {
    return this.io.nextSeq?.() ?? ++this.seqCounter
  }

  value(id: string): number {
    return this.values[id]
  }

  /** A control turn: live updates while the finger moves (unordered
   *  events channel — a lost one is corrected by the next move), one
   *  commit on release (ctrl — the final value must not get lost).
   *  Selects and toggles commit directly — one touch, one value. */
  turn(id: string, value: number, commit: boolean): void {
    const knob = padToneKnob(id)
    if (!knob) return
    let v = clampPedalValue(knob, value)
    if (knob.kind === 'select') {
      // a stepped control snaps to its nearest step — a fractional wave
      // index would pass the clamp and then wedge between steps
      const opts = knob.options ?? []
      if (opts.length > 0) {
        v = opts.reduce((best, o) => (Math.abs(o.value - v) < Math.abs(best - v) ? o.value : best), opts[0].value)
      }
    }
    this.values[id] = v
    this.io.send({
      type: 'param',
      id: 'tone',
      values: { [id]: this.values[id] },
      t: this.now(),
      seq: this.nextSeq(),
      commit,
    })
    this.onRender?.()
  }

  /** A stepped control (wave, range) or the scale switch: one commit. */
  set(id: string, value: number): void {
    this.turn(id, value, true)
  }

  cache(): ToneCache {
    return { values: { ...this.values } }
  }

  /** The whole state for a link-up (a reconnect or a host reload
   *  restores the player's tone) — fresh seq, or the host's newerParam
   *  drops it as a duplicate of the last pre-drop update. */
  snapshot(): ParamMsg[] {
    return [
      {
        type: 'param',
        id: 'tone',
        values: { ...this.values },
        t: this.now(),
        seq: this.nextSeq(),
        commit: true,
      },
    ]
  }
}

/** Page-level cache, loaded once — the panel writes it back on every
 *  commit, so the tone survives instrument switches and reloads. */
const TONE_CACHE_KEY = 'elato-tone-cache'

const toneCache: { state: ToneCache | null } = { state: loadToneCache() }

function loadToneCache(): ToneCache | null {
  try {
    const raw = localStorage.getItem(TONE_CACHE_KEY)
    if (raw === null) return null
    const c = JSON.parse(raw) as ToneCache
    return c && typeof c.values === 'object' ? c : null
  } catch {
    return null
  }
}

function saveToneCache(cache: ToneCache): void {
  try {
    localStorage.setItem(TONE_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // storage unavailable — the tone just won't survive a reload
  }
}

/** The tone panel: takes over the gate's screen region (the pad mount
 *  hides the gate timeline while it is open — either the tone controls
 *  or the volume gate, never both), so the play area stays live and the
 *  player can shape the sound while playing. Drag knobs in the pedal's
 *  dial style (both axes turn), selects for the stepped controls, a
 *  switch for the scale lock. */
export interface TonePanel {
  open(): void
  close(): void
  isOpen(): boolean
  destroy(): void
}

export function mountTonePanel(root: HTMLElement, io: ToneIO): { tone: Tone; panel: TonePanel } {
  const tone = new Tone(io, toneCache.state ?? undefined)

  const style = document.createElement('style')
  style.textContent = `
    /* the band between the looper bar and the play area — exactly where
       the gate timeline lives (the pad mount swaps the two views) */
    .tone-panel { position: absolute; top: 94px; left: 12px; right: 12px;
      bottom: calc(100% - 240px);
      background: #121212; border: 1px solid #333; border-radius: 8px; z-index: 3;
      display: none; flex-direction: column; justify-content: space-evenly;
      padding: 8px; }
    .tone-panel.open { display: flex; }
    .tone-row { display: flex; gap: 10px; justify-content: space-around; }
    .tone-knob { flex: 1; max-width: 84px; text-align: center; touch-action: none;
      user-select: none; -webkit-user-select: none; }
    .tone-dial { position: relative; width: 56px; height: 56px; margin: 0 auto;
      border-radius: 50%; border: 3px solid #0a0a0a;
      background: radial-gradient(circle at 35% 30%, #4d4d4d, #191919 65%);
      box-shadow: 0 4px 8px rgba(0,0,0,.55), inset 0 2px 3px rgba(255,255,255,.18); }
    .tone-ind { position: absolute; left: 50%; top: 4px; width: 4px; height: 11px;
      margin-left: -2px; border-radius: 3px; background: #f5f5f5;
      transform-origin: 50% 24px; box-shadow: 0 0 2px #000; }
    .tone-val { position: absolute; inset: 0; display: flex; align-items: center;
      justify-content: center; font-size: 9px; color: #bf8; padding-top: 6px;
      font-variant-numeric: tabular-nums; text-shadow: 0 1px 2px #000;
      pointer-events: none; }
    .tone-name { font-size: 11px; color: #bbb; margin-top: 3px; }
    .tone-select { flex: 1; max-width: 150px; height: 34px; padding: 0 8px;
      font-size: 13px; color: #ddd; background: #262626;
      border: 1px solid #3a3a3a; border-radius: 8px; text-align: center; }
    .tone-switch { flex: 1; max-width: 150px; height: 34px; padding: 0;
      font-size: 13px; color: #ddd; background: #262626;
      border: 1px solid #3a3a3a; border-radius: 8px; }
    .tone-switch.on { color: #111; background: #35d0dd; border-color: #35d0dd; }
  `
  document.head.append(style)

  const ui = document.createElement('div')
  ui.className = 'tone-panel'
  root.append(ui)

  // stepped controls and the scale switch in one row
  const selectsRow = document.createElement('div')
  selectsRow.className = 'tone-row'
  for (const knob of PAD_TONE) {
    if (knob.kind === 'select') {
      const sel = document.createElement('select')
      sel.className = 'tone-select'
      sel.dataset.knob = knob.id
      for (const opt of knob.options ?? []) {
        const o = document.createElement('option')
        o.value = String(opt.value)
        o.textContent = opt.label
        sel.append(o)
      }
      sel.addEventListener('change', () => {
        tone.set(knob.id, Number(sel.value))
        syncCache()
      })
      selectsRow.append(sel)
    } else if (knob.kind === 'toggle') {
      const btn = document.createElement('button')
      btn.className = 'tone-switch'
      btn.dataset.knob = knob.id
      btn.textContent = knob.label
      btn.addEventListener('click', () => {
        tone.set(knob.id, tone.value(knob.id) >= 0.5 ? 0 : 1)
        syncCache()
      })
      selectsRow.append(btn)
    }
  }

  // drag knobs
  const knobsRow = document.createElement('div')
  knobsRow.className = 'tone-row'
  const inds = new Map<string, HTMLElement>()
  const vals = new Map<string, HTMLElement>()
  for (const knob of PAD_TONE) {
    if (knob.kind !== 'drag') continue
    const el = document.createElement('div')
    el.className = 'tone-knob'
    el.dataset.knob = knob.id
    const dial = document.createElement('div')
    dial.className = 'tone-dial'
    const ind = document.createElement('div')
    ind.className = 'tone-ind'
    const val = document.createElement('div')
    val.className = 'tone-val'
    dial.append(ind, val)
    const name = document.createElement('div')
    name.className = 'tone-name'
    name.textContent = knob.label
    el.append(dial, name)
    inds.set(knob.id, ind)
    vals.set(knob.id, val)
    knobsRow.append(el)
  }
  ui.append(selectsRow, knobsRow)

  let cacheSig = ''
  const syncCache = () => {
    toneCache.state = tone.cache()
    const raw = JSON.stringify(toneCache.state)
    if (raw !== cacheSig) {
      cacheSig = raw
      saveToneCache(toneCache.state as ToneCache)
    }
  }

  const render = () => {
    for (const knob of PAD_TONE) {
      const v = tone.value(knob.id)
      const el = ui.querySelector<HTMLElement>(`[data-knob="${knob.id}"]`)
      if (!el) continue
      if (knob.kind === 'select') {
        ;(el as HTMLSelectElement).value = String(knob.options?.find((o) => o.value === v)?.value ?? knob.default)
      } else if (knob.kind === 'toggle') {
        el.classList.toggle('on', v >= 0.5)
      } else {
        const ind = inds.get(knob.id)
        if (ind) ind.style.transform = `rotate(${knobAngle(knob, v)}deg)`
        const val = vals.get(knob.id)
        if (val) val.textContent = formatPedalValue(knob, v)
      }
    }
  }
  tone.onRender = render

  // one pointer per knob, several knobs may turn at once (multi-touch)
  const drags = new Map<number, { id: string; x0: number; y0: number; v0: number }>()
  const down = (e: PointerEvent) => {
    const knobEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-knob]')
    if (!knobEl) return
    const knob = padToneKnob(knobEl.dataset.knob ?? '')
    if (!knob || knob.kind !== 'drag') return
    e.preventDefault()
    try {
      knobEl.setPointerCapture(e.pointerId)
    } catch {
      // pointer already gone — irrelevant
    }
    drags.set(e.pointerId, { id: knob.id, x0: e.clientX, y0: e.clientY, v0: tone.value(knob.id) })
    io.vibrate?.()
  }
  const move = (e: PointerEvent) => {
    const d = drags.get(e.pointerId)
    if (!d) return
    const knob = padToneKnob(d.id)!
    tone.turn(d.id, knobDragValue(knob, d.v0, e.clientX - d.x0, e.clientY - d.y0), false)
  }
  const release = (e: PointerEvent) => {
    const d = drags.get(e.pointerId)
    if (!d) return
    drags.delete(e.pointerId)
    tone.turn(d.id, tone.value(d.id), true)
    syncCache()
  }

  ui.addEventListener('pointerdown', down)
  ui.addEventListener('pointermove', move)
  ui.addEventListener('pointerup', release)
  ui.addEventListener('pointercancel', release)
  render()

  const panel: TonePanel = {
    open() {
      ui.classList.add('open')
    },
    close() {
      ui.classList.remove('open')
    },
    isOpen() {
      return ui.classList.contains('open')
    },
    destroy() {
      tone.onRender = null
      syncCache()
      ui.removeEventListener('pointerdown', down)
      ui.removeEventListener('pointermove', move)
      ui.removeEventListener('pointerup', release)
      ui.removeEventListener('pointercancel', release)
      style.remove()
      ui.remove()
    },
  }
  return { tone, panel }
}
