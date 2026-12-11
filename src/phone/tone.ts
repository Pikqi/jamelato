// Tone controls — a player's own synth settings (a SynthSpec: the pad's in
// src/shared/padsynth.ts, the piano's in src/shared/pianosynth.ts), turned
// on a panel that swaps a looper timeline's screen region (the mount hides
// the timeline while the tone panel is open), so the play area stays live
// and the sound can be shaped while playing. Unlike the pedal the PLAYER owns this state: knob turns
// go out as `param` messages (live updates on events while dragging, ONE
// commit on release over ctrl) and the pad's snapshot re-declares the
// whole state on every link-up. No DOM in the Tone class — the panel is
// mounted around it, testable from plain node.

import type { ParamMsg } from '../shared/protocol.ts'
import {
  PAD_SYNTH,
  Y_AXIS_KNOB,
  applyToneValues,
  defaultTone,
  presetTone,
  type SynthSpec,
  type ToneKnob,
  type ToneState,
} from '../shared/padsynth.ts'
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
  /** The last applied preset and whether a knob moved since. */
  preset?: string | null
  edited?: boolean
}

/** The knob the pad's Y axis currently drives in place of its dial
 *  (undefined when Y drives something without a knob, e.g. volume). */
export function yOwnedKnob(values: ToneState): string | undefined {
  return Y_AXIS_KNOB[values.yAxis]
}

/** One panel page: the group's controls in registry order. */
export function toneGroupKnobs(group: string, spec: SynthSpec = PAD_SYNTH): ToneKnob[] {
  return spec.knobs.filter((k) => k.group === group)
}

/** Short option lists render as segmented buttons (one thumb tap, no
 *  dropdown), longer ones as a select. */
export const SEGMENT_MAX_OPTIONS = 4

export function stepStyle(knob: ToneKnob): 'segments' | 'select' | 'toggle' | 'drag' {
  if (knob.kind === 'select') return (knob.options?.length ?? 0) <= SEGMENT_MAX_OPTIONS ? 'segments' : 'select'
  return knob.kind
}

export class Tone {
  private readonly io: ToneIO
  readonly spec: SynthSpec
  readonly values: ToneState
  private seqCounter = 0
  private readonly now: () => number
  /** The last applied preset (null: none since the defaults/cache). */
  preset: string | null = null
  /** A knob moved after the preset was applied. */
  edited = false
  /** Set by mount() — repaints the panel after every state change. */
  onRender: (() => void) | null = null

  constructor(io: ToneIO, cache?: ToneCache, spec: SynthSpec = PAD_SYNTH) {
    this.io = io
    this.spec = spec
    this.values = defaultTone(spec.knobs)
    if (cache) {
      applyToneValues(this.values, cache.values, spec.knobs)
      if (cache.preset && spec.presets.some((p) => p.id === cache.preset)) {
        this.preset = cache.preset
        this.edited = cache.edited === true
      }
    }
    this.now = io.now ?? (() => Date.now())
  }

  private nextSeq(): number {
    return this.io.nextSeq?.() ?? ++this.seqCounter
  }

  value(id: string): number {
    return this.values[id]
  }

  knob(id: string): ToneKnob | undefined {
    return this.spec.knobs.find((k) => k.id === id)
  }

  /** A control turn: live updates while the finger moves (unordered
   *  events channel — a lost one is corrected by the next move), one
   *  commit on release (ctrl — the final value must not get lost).
   *  Selects and toggles commit directly — one touch, one value. */
  turn(id: string, value: number, commit: boolean): void {
    const knob = this.knob(id)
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
    if (v !== this.values[id] && this.preset !== null) this.edited = true
    this.values[id] = v
    this.io.send({
      type: 'param',
      id: this.spec.paramId,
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

  /** Back to the registry default — one commit. */
  reset(id: string): void {
    const knob = this.knob(id)
    if (knob) this.turn(id, knob.default, true)
  }

  /** A preset replaces the whole state in ONE commit (every knob), so the
   *  host never hears a half-applied mix of two sounds. */
  applyPreset(id: string): boolean {
    const state = presetTone(id, this.spec)
    if (!state) return false
    Object.assign(this.values, state)
    this.preset = id
    this.edited = false
    this.io.send({
      type: 'param',
      id: this.spec.paramId,
      values: { ...this.values },
      t: this.now(),
      seq: this.nextSeq(),
      commit: true,
    })
    this.onRender?.()
    return true
  }

  /** The knob a play-area axis drives right now (the pad's Y) — its dial
   *  is inert for this player. */
  yOwned(): string | undefined {
    return this.spec.axisKnob?.(this.values)
  }

  cache(): ToneCache {
    return { values: { ...this.values }, preset: this.preset, edited: this.edited }
  }

  /** The whole state for a link-up (a reconnect or a host reload
   *  restores the player's tone) — fresh seq, or the host's newerParam
   *  drops it as a duplicate of the last pre-drop update. */
  snapshot(): ParamMsg[] {
    return [
      {
        type: 'param',
        id: this.spec.paramId,
        values: { ...this.values },
        t: this.now(),
        seq: this.nextSeq(),
        commit: true,
      },
    ]
  }
}

/** Page-level caches, one per synth, loaded once — the panel writes them
 *  back on every commit, so the tone survives instrument switches and
 *  reloads. */
interface SynthCache {
  state: ToneCache | null
  page: string
  cacheKey: string
  pageKey: string
}

const synthCaches = new Map<string, SynthCache>()

function synthCache(spec: SynthSpec): SynthCache {
  let c = synthCaches.get(spec.paramId)
  if (!c) {
    const cacheKey = `elato-${spec.paramId}-cache`
    const pageKey = `elato-${spec.paramId}-page`
    c = { state: loadToneCache(cacheKey), page: loadTonePage(pageKey, spec), cacheKey, pageKey }
    synthCaches.set(spec.paramId, c)
  }
  return c
}

function loadToneCache(key: string): ToneCache | null {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return null
    const c = JSON.parse(raw) as ToneCache
    return c && typeof c.values === 'object' ? c : null
  } catch {
    return null
  }
}

function loadTonePage(key: string, spec: SynthSpec): string {
  try {
    const raw = localStorage.getItem(key)
    const g = spec.groups.find((x) => x.id === raw)
    if (g) return g.id
  } catch {
    // storage unavailable — start on the first page
  }
  return spec.groups[0].id
}

function saveItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // storage unavailable — the setting just won't survive a reload
  }
}

/** The tone panel: takes over a timeline's screen region (the mount hides
 *  the timeline while it is open — either the tone controls or the
 *  timeline, never both), so the play area stays live and the player can
 *  shape the sound while playing. By default it overlays the pad's gate
 *  band (absolutely positioned); with `before` it sits in the flow of a
 *  column-layout instrument, ahead of that element. A page strip (one registry
 *  group at a time), a preset row, then the page's controls: segmented
 *  buttons or a select for stepped values, a switch for toggles, dials
 *  in the pedal's style for continuous knobs (both axes turn; a double
 *  tap resets to the default). */
export interface TonePanel {
  open(): void
  close(): void
  isOpen(): boolean
  destroy(): void
}

const DOUBLE_TAP_MS = 320

export interface TonePanelOptions {
  spec?: SynthSpec
  before?: HTMLElement
}

export function mountTonePanel(root: HTMLElement, io: ToneIO, opts: TonePanelOptions = {}): { tone: Tone; panel: TonePanel } {
  const spec = opts.spec ?? PAD_SYNTH
  const toneCache = synthCache(spec)
  const tone = new Tone(io, toneCache.state ?? undefined, spec)
  const flow = opts.before !== undefined

  const style = document.createElement('style')
  style.textContent = `
    /* while open the band grows past the gate's height (pages + presets +
       thumb-sized dials) and the play area starts below it */
    .tone-open { --tone-h: 236px; --play-top: calc(var(--band-top) + var(--tone-h) + var(--gap)); }
    .tone-panel { position: absolute; top: var(--band-top); left: var(--edge); right: var(--edge);
      bottom: calc(100% - var(--play-top) + var(--gap)); z-index: 3;
      display: none; flex-direction: column; gap: 6px; padding: 6px;
      touch-action: none; user-select: none; -webkit-user-select: none; }
    .tone-panel.open { display: flex; }
    .tone-panel.flow { position: static; height: var(--tone-h); flex: 0 0 auto; margin: 0 var(--edge) var(--gap); }
    .tone-tabs, .tone-presets, .tone-steps, .tone-knobs, .tone-seg { display: flex; gap: 4px; }
    .tone-tabs .ctl, .tone-presets .ctl, .tone-seg .ctl { flex: 1; padding: 0 2px; }
    .tone-tabs .ctl { height: 34px; }
    .tone-presets .ctl { height: 32px; font-size: var(--fs-xs); }
    .tone-preset.edited { border-color: var(--accent); color: var(--accent); }
    .tone-preset.edited::after { content: '*'; }
    .tone-page { flex: 1; display: none; flex-direction: column; justify-content: space-evenly; gap: 6px; min-height: 0; }
    .tone-page.active { display: flex; }
    .tone-steps { gap: 6px; }
    .tone-steps > * { flex: 1; min-width: 0; }
    .tone-steps .ctl { height: 40px; width: 100%; }
    .tone-seg .ctl { font-size: var(--fs-xs); }
    .tone-knobs { justify-content: space-around; }
    .tone-knob { flex: 1; max-width: 96px; text-align: center; touch-action: none; }
    .tone-dial { --size: 64px; }
    .tone-name { margin-top: 3px; }
    .tone-knob.y-owned { opacity: .4; }
    .tone-knob.y-owned .tone-val { color: var(--accent); font-weight: 700; }
    .tone-flow-host { --tone-h: 236px; }
    @media (max-height: 560px) { .tone-open, .tone-flow-host { --tone-h: 184px; } .tone-dial { --size: 48px; } }
  `
  document.head.append(style)

  const ui = document.createElement('div')
  ui.className = `tone-panel surface ${spec.accent}${flow ? ' flow' : ''}`
  if (opts.before) {
    opts.before.before(ui)
    root.classList.add('tone-flow-host')
  } else {
    root.append(ui)
  }

  let cacheSig = ''
  const syncCache = () => {
    toneCache.state = tone.cache()
    const raw = JSON.stringify(toneCache.state)
    if (raw !== cacheSig) {
      cacheSig = raw
      saveItem(toneCache.cacheKey, raw)
    }
  }

  const tabs = document.createElement('div')
  tabs.className = 'tone-tabs'
  const presets = document.createElement('div')
  presets.className = 'tone-presets'
  ui.append(tabs, presets)

  const tabBtns = new Map<string, HTMLButtonElement>()
  const pages = new Map<string, HTMLElement>()
  const setPage = (g: string) => {
    toneCache.page = g
    saveItem(toneCache.pageKey, g)
    for (const [id, btn] of tabBtns) btn.classList.toggle('on', id === g)
    for (const [id, el] of pages) el.classList.toggle('active', id === g)
  }

  for (const p of spec.presets) {
    const btn = document.createElement('button')
    btn.className = 'ctl tone-preset'
    btn.dataset.preset = p.id
    btn.textContent = p.label
    btn.addEventListener('click', () => {
      if (tone.applyPreset(p.id)) {
        io.vibrate?.()
        syncCache()
      }
    })
    presets.append(btn)
  }

  const inds = new Map<string, HTMLElement>()
  const vals = new Map<string, HTMLElement>()
  const knobEls = new Map<string, HTMLElement>()

  for (const group of spec.groups) {
    const btn = document.createElement('button')
    btn.className = 'ctl tone-tab'
    btn.dataset.page = group.id
    btn.textContent = group.label
    btn.addEventListener('click', () => setPage(group.id))
    tabs.append(btn)
    tabBtns.set(group.id, btn)

    const page = document.createElement('div')
    page.className = 'tone-page'
    page.dataset.page = group.id
    const steps = document.createElement('div')
    steps.className = 'tone-steps'
    const knobs = document.createElement('div')
    knobs.className = 'tone-knobs'

    for (const knob of toneGroupKnobs(group.id, spec)) {
      const kind = stepStyle(knob)
      if (kind === 'segments') {
        const seg = document.createElement('div')
        seg.className = 'tone-seg'
        seg.dataset.knob = knob.id
        seg.title = knob.label
        seg.style.flex = String(knob.options?.length ?? 1)
        for (const opt of knob.options ?? []) {
          const b = document.createElement('button')
          b.className = 'ctl'
          b.dataset.value = String(opt.value)
          b.textContent = opt.label
          b.addEventListener('click', () => {
            tone.set(knob.id, opt.value)
            syncCache()
          })
          seg.append(b)
        }
        steps.append(seg)
        knobEls.set(knob.id, seg)
      } else if (kind === 'select') {
        const sel = document.createElement('select')
        sel.className = 'ctl tone-select'
        sel.dataset.knob = knob.id
        sel.title = knob.label
        sel.style.flex = '2'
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
        steps.append(sel)
        knobEls.set(knob.id, sel)
      } else if (kind === 'toggle') {
        const b = document.createElement('button')
        b.className = 'ctl tone-switch'
        b.dataset.knob = knob.id
        b.textContent = knob.label
        b.style.flex = '1.5'
        b.addEventListener('click', () => {
          tone.set(knob.id, tone.value(knob.id) >= 0.5 ? 0 : 1)
          syncCache()
        })
        steps.append(b)
        knobEls.set(knob.id, b)
      } else {
        const el = document.createElement('div')
        el.className = 'tone-knob'
        el.dataset.knob = knob.id
        const dial = document.createElement('div')
        dial.className = 'dial tone-dial'
        const ind = document.createElement('div')
        ind.className = 'dial-ind tone-ind'
        const val = document.createElement('div')
        val.className = 'dial-val tone-val'
        dial.append(ind, val)
        const name = document.createElement('div')
        name.className = 'dial-name tone-name'
        name.textContent = knob.label
        el.append(dial, name)
        inds.set(knob.id, ind)
        vals.set(knob.id, val)
        knobs.append(el)
        knobEls.set(knob.id, el)
      }
    }
    if (steps.childElementCount > 0) page.append(steps)
    if (knobs.childElementCount > 0) page.append(knobs)
    ui.append(page)
    pages.set(group.id, page)
  }

  const render = () => {
    const yKnob = tone.yOwned()
    for (const knob of spec.knobs) {
      const v = tone.value(knob.id)
      const el = knobEls.get(knob.id)
      if (!el) continue
      const kind = stepStyle(knob)
      if (kind === 'segments') {
        for (const b of el.querySelectorAll<HTMLElement>('[data-value]')) b.classList.toggle('on', Number(b.dataset.value) === v)
      } else if (kind === 'select') {
        ;(el as HTMLSelectElement).value = String(knob.options?.find((o) => o.value === v)?.value ?? knob.default)
      } else if (kind === 'toggle') {
        el.classList.toggle('on', v >= 0.5)
      } else {
        const owned = knob.id === yKnob
        el.classList.toggle('y-owned', owned)
        const ind = inds.get(knob.id)
        if (ind) ind.style.transform = `rotate(${knobAngle(knob, v)}deg)`
        const val = vals.get(knob.id)
        if (val) val.textContent = owned ? 'Y' : formatPedalValue(knob, v)
      }
    }
    for (const b of presets.querySelectorAll<HTMLElement>('[data-preset]')) {
      const mine = b.dataset.preset === tone.preset
      b.classList.toggle('on', mine && !tone.edited)
      b.classList.toggle('edited', mine && tone.edited)
    }
  }
  tone.onRender = render

  // one pointer per knob, several knobs may turn at once (multi-touch)
  const drags = new Map<number, { id: string; x0: number; y0: number; v0: number }>()
  let lastTap: { id: string; t: number } | null = null
  const down = (e: PointerEvent) => {
    const knobEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('.tone-knob')
    if (!knobEl) return
    const knob = tone.knob(knobEl.dataset.knob ?? '')
    if (!knob || knob.kind !== 'drag') return
    e.preventDefault()
    const t = e.timeStamp
    if (lastTap && lastTap.id === knob.id && t - lastTap.t < DOUBLE_TAP_MS) {
      lastTap = null
      tone.reset(knob.id)
      syncCache()
      io.vibrate?.()
      return
    }
    lastTap = { id: knob.id, t }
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
    const knob = tone.knob(d.id)!
    const dx = e.clientX - d.x0
    const dy = e.clientY - d.y0
    // a real drag is not the first half of a double tap
    if (Math.abs(dx) + Math.abs(dy) > 6) lastTap = null
    tone.turn(d.id, knobDragValue(knob, d.v0, dx, dy), false)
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
  setPage(toneCache.page)
  render()

  // the play area changes size with the band — let size-dependent
  // drawing re-measure
  const relayout = () => window.dispatchEvent(new Event('resize'))

  const panel: TonePanel = {
    open() {
      ui.classList.add('open')
      if (!flow) root.classList.add('tone-open')
      relayout()
    },
    close() {
      ui.classList.remove('open')
      if (!flow) root.classList.remove('tone-open')
      relayout()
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
      root.classList.remove('tone-open', 'tone-flow-host')
      style.remove()
      ui.remove()
    },
  }
  return { tone, panel }
}
