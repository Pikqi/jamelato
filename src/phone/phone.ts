// Phone: instruments reach the player through a card picker — shown on a
// first visit (when the URL carries no ?instrument= and nothing is
// remembered) and reopened any time via the back button in the header
// (?instrument= in the URL preselects, the last choice is remembered in
// localStorage). The chosen one mounts on the whole screen and keeps the
// transport alive.
// hello + first ping on connect, heartbeat ping every ~150 ms (keeps
// the WiFi radio awake — the main countermeasure against power-save
// spikes), vibration on every touch as a local acknowledge.

import { Bus } from "../shared/bus";
import { phoneInstruments } from "./instruments";
import type { InstrumentIO, MountedInstrument } from "./instruments";
import {
  DEFAULT_INSTRUMENT,
  INSTRUMENT_IDS,
  INSTRUMENT_LABELS,
  isInstrumentId,
  type InstrumentId,
} from "../shared/instruments";
import { DEFAULT_BPM } from "../shared/tempo";
import { haptic } from "./haptics";
import { randomPlayerName } from "../shared/names";
import type { TransportInfo } from "./drums";
import { SnapshotGate, welcomeConfirmed, type AnyMsg } from "../shared/protocol.ts";
import { keepScreenAwake } from "../shared/wakeLock";
import { OffsetEstimator } from "../shared/clock";

// A sleeping screen kills the touch input (and the shaker's motion) —
// keep it on for the whole jam.
keepScreenAwake();

const $ = <T extends HTMLElement>(sel: string) =>
  document.querySelector<T>(sel)!;

const statusEl = $("#status");
const bpmEl = $("#bpm");
const noteEl = $("#note");
const nameEl = $<HTMLInputElement>("#name");
const backEl = $<HTMLButtonElement>("#back");
const padEl = $("#pad");

/** Instrument selection key — the last choice survives a page reload. */
const INSTRUMENT_KEY = "elato-instrument";

/** Instruments kept off the picker (their card is rendered hidden). They
 *  stay reachable through ?instrument= — the e2e suites and dev use it —
 *  but a remembered choice of one does not skip the picker. */
const HIDDEN_INSTRUMENTS: ReadonlySet<InstrumentId> = new Set(["shaker"]);

/** Remember the choice (localStorage) — see instrumentAtStart. */
function rememberInstrument(id: InstrumentId): void {
  try {
    localStorage.setItem(INSTRUMENT_KEY, id);
  } catch {
    // localStorage unavailable — the choice just won't survive a reload
  }
}

/** Instrument from ?instrument= in the URL (an explicit link intent), or null. */
function urlInstrument(): InstrumentId | null {
  const fromUrl = new URLSearchParams(location.search).get("instrument");
  return isInstrumentId(fromUrl) ? fromUrl : null;
}

/** Instrument remembered from the last visit, or null. */
function savedInstrument(): InstrumentId | null {
  try {
    const saved = localStorage.getItem(INSTRUMENT_KEY);
    return isInstrumentId(saved) && !HIDDEN_INSTRUMENTS.has(saved) ? saved : null;
  } catch {
    // localStorage unavailable — nothing remembered
    return null;
  }
}

// A first visit (no URL choice, nothing remembered) mounts the default
// behind the picker below and does NOT remember it: the remembered
// choice is what skips the picker, so it must be a real choice.
const urlChoice = urlInstrument();
const savedChoice = savedInstrument();
const firstVisit = urlChoice === null && savedChoice === null;
let instrumentId: InstrumentId = urlChoice ?? savedChoice ?? DEFAULT_INSTRUMENT;
if (urlChoice !== null) rememberInstrument(instrumentId);

/** The picker overlay (first visit or the back button) — removed on any
 *  instrument switch. */
let pickerEl: HTMLElement | null = null;

// Host−phone clock offset (Cristian) from our own pings/pongs: the drums
// looper maps the host's grid sample onto this clock with it, so the
// local grid is ms-accurate. Pings and pongs both ride the ordered ctrl
// channel, so the FIFO of pending pings matches exactly.
let clockOffsetMs = 0
const offsetEstimator = new OffsetEstimator(15)
const pendingPings: number[] = []

// The status pill: text + a color state ("up" green, "lost" red, "" amber —
// connecting/waiting). A stage while still connected (a signaling-only
// server error) keeps the pill green: the P2P link is what matters.
let statusUp = false;
const setStatus = (text: string, cls: "up" | "lost" | ""): void => {
  statusEl.textContent = text;
  statusEl.className = cls;
};

const bus = new Bus(
  false,
  (msg: AnyMsg) => {
    if (msg.type === "pong") {
      // debug counter + the Cristian offset sample
      const t2 = Date.now()
      const pingT = pendingPings.shift()
      if (pingT !== undefined) {
        clockOffsetMs = offsetEstimator.observe((pingT + t2) / 2, msg.t0, msg.t1)
      }
      if (snapshotGate.pong()) sendSnapshot();
      (window as unknown as { __pongs?: number }).__pongs =
        ((window as unknown as { __pongs?: number }).__pongs ?? 0) + 1;
      return;
    }
    if (msg.type === "transport") {
      // the shared tempo grid: bpm + a [t, step] sample of the host
      // clock — with the Cristian offset this is everything the drums
      // looper needs to run locally (no further host feedback). outMs
      // aligns the playhead with the host's audible output.
      transportInfo.bpm = msg.bpm;
      transportInfo.t = msg.t;
      transportInfo.step = msg.step;
      transportInfo.outMs = msg.outMs;
      transportInfo.ready = true;
      bpmEl.textContent = `${msg.bpm}bpm`;
      if (snapshotGate.transport()) sendSnapshot();
      return;
    }
    if (msg.type === "pedal") {
      // the host owns the pedal state — the knobs follow its push (the
      // mounted instance ignores it unless it is the pedal)
      mounted.applyRemote?.(msg.values);
      return;
    }
    if (msg.type === "welcome") {
      // the hub CONFIRMS the instrument: a hello may be answered with a
      // different one (the pedal is exclusive — the first declarer owns
      // it). A welcome answering an OLDER hello (a pick landed while it
      // was in flight) is stale and ignored — it must not undo the pick.
      lastWelcomeReq = typeof msg.req === "number" ? msg.req : undefined;
      const confirmed = welcomeConfirmed(instrumentId, helloReq, msg);
      if (confirmed !== null) {
        switchInstrument(
          confirmed,
          `pedal taken — playing ${INSTRUMENT_LABELS[confirmed]}`,
        );
        requestSnapshot();
      }
      return;
    }
  },
  (up) => {
    statusUp = up;
    setStatus(up ? "connected" : "connection lost — reconnecting…", up ? "up" : "lost");
  },
  // stage text from the bus (no room code, waiting for the host, ICE
  // failed…) — where the connection actually is
  (text) => {
    setStatus(text, statusUp ? "up" : "");
  },
);

// One seq counter for the whole page, shared by every instrument instance:
// seq must stay monotonic across instrument switches (see PadIO.nextSeq).
let seqCounter = 0;
const nextSeq = () => ++seqCounter;

// The shared tempo grid, reconstructed locally: the transport broadcast
// keeps it fresh (hello + every bpm change); the drums looper reads it
// live and never asks the host again.
const transportInfo: TransportInfo = { bpm: DEFAULT_BPM, t: 0, step: 0, outMs: 0, ready: false };
bpmEl.textContent = `${transportInfo.bpm}bpm`;

const io: InstrumentIO = {
  send: (msg) => bus.send(msg),
  vibrate: () => {
    navigator.vibrate?.(10);
  },
  haptic: (kind) => haptic(kind),
  nextSeq,
  transport: transportInfo,
  offset: () => clockOffsetMs,
};

let mount = phoneInstruments[instrumentId].mount(padEl, io);
let mounted: MountedInstrument = mount.instance;

// One ping for everything: the queue pairs every ping with its pong
// (both ride the ordered ctrl channel, so FIFO matches exactly) — the
// Cristian offset from these pairs aligns the phone's local grid with
// the host, ms-accurate. Missing one ping here would skew EVERY later
// pair by a full ping interval (~150 ms) and shift the whole looper.
const sendPing = (held: string[]) => {
  const t = Date.now();
  pendingPings.push(t);
  if (pendingPings.length > 20) pendingPings.shift();
  bus.send({ type: "ping", t, held });
};

// hello + first ping on every link-up; stateful instruments (pedals,
// mixers) re-declare their state too — a silent reconnect or a host
// reload resets the transport, the settings must survive it. The
// snapshot waits for the link's own grid (SnapshotGate). Every hello
// carries a page-level counter (req), echoed by the hub in welcome —
// the phone ignores an answer to an older hello (a pick made while the
// answer was in flight would otherwise be undone by it).
let helloReq = 0;
let lastWelcomeReq: number | undefined = undefined;
const sendHello = () => {
  helloReq += 1;
  bus.send({
    type: "hello",
    name: nameEl.value,
    instrument: instrumentId,
    t: Date.now(),
    req: helloReq,
  });
};
const snapshotGate = new SnapshotGate();
const sendSnapshot = () => {
  for (const m of mounted.snapshot?.() ?? []) bus.send(m);
};
const requestSnapshot = () => {
  if (snapshotGate.request()) sendSnapshot();
};
bus.onOpen = () => {
  pendingPings.length = 0; // stale entries from the dead link would skew the pairs
  snapshotGate.linkUp();
  sendHello();
  sendPing(mounted.activeIds());
};
bus.connect();

// A hello is idempotent on the host (upsert) — re-announce when the
// player edits their name so the dashboard shows the current one.
// ('change' fires on blur/Enter — not on every keystroke.) The name is
// kept in localStorage so it survives a page reload.
const NAME_KEY = "elato-name";
// A saved name always wins; a fresh visitor gets a random suggestion —
// NOT persisted, so a reload without an edit rolls a fresh one.
let savedName: string | null = null;
try {
  savedName = localStorage.getItem(NAME_KEY);
} catch {
  // localStorage unavailable — the name just won't survive a reload
}
nameEl.value = savedName ?? randomPlayerName();
nameEl.addEventListener("change", () => {
  try {
    localStorage.setItem(NAME_KEY, nameEl.value);
  } catch {
    // see above
  }
  sendHello();
});

/** Remounts the instrument in place — used by a picker pick and by a
 *  welcome that confirms a different instrument (the pedal is exclusive).
 *  Held notes are released FIRST: their offs must still route to the OLD
 *  engine (all three steps ride the ordered ctrl channel). */
const switchInstrument = (next: InstrumentId, note?: string): void => {
  for (const id of mounted.activeIds()) {
    io.send({ type: "note", id, on: false, t: Date.now(), seq: nextSeq() });
  }
  mount.destroy();
  instrumentId = next;
  rememberInstrument(instrumentId);
  mount = phoneInstruments[instrumentId].mount(padEl, io);
  mounted = mount.instance;
  noteEl.textContent = note ?? "";
  // any explicit choice retires the first-visit picker
  closePicker();
  renderBack();
};

/** A pick (first visit or the back button) rides the same ordered ctrl
 *  sequence: offs for the held notes while they still route to the OLD
 *  engine, then hello to re-route the player, then the new engine's
 *  snapshot. */
const pickInstrument = (next: InstrumentId): void => {
  switchInstrument(next);
  sendHello();
  requestSnapshot();
};

// --- the instrument picker: every instrument as a card to pick from ---
const PICKER_HINTS: Record<InstrumentId, string> = {
  pad: "drag the pad to play",
  drums: "tap the pads, loop the beat",
  pedal: "knobs for the shared FX",
  bass: "play the low line, loop it",
  shaker: "shake the phone, tap to fake it",
  piano: "tap chords, loop the changes",
};

// One inline icon per card, drawn in the card's accent color — each
// instrument gets its own visual identity.
const PICKER_ICONS: Record<InstrumentId, string> = {
  pad: '<svg class="picker-icon" viewBox="0 0 48 32" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="2" width="36" height="28" rx="5"/><path d="M6 16h36M24 2v28"/><circle cx="31" cy="9" r="4" fill="currentColor" stroke="none"/></svg>',
  drums: '<svg class="picker-icon" viewBox="0 0 48 32" fill="none" stroke="currentColor" stroke-width="2"><rect x="7" y="4" width="15" height="10" rx="3"/><rect x="26" y="4" width="15" height="10" rx="3"/><rect x="7" y="18" width="15" height="10" rx="3"/><rect x="26" y="18" width="15" height="10" rx="3"/></svg>',
  pedal: '<svg class="picker-icon" viewBox="0 0 48 32" fill="none" stroke="currentColor" stroke-width="2"><circle cx="15" cy="16" r="10"/><path d="M15 16l6-7"/><circle cx="34" cy="16" r="10"/><path d="M34 16l-6 7"/></svg>',
  bass: '<svg class="picker-icon" viewBox="0 0 48 32" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 9h32M8 16h32M8 23h32"/><path d="M17 4v24M31 4v24"/></svg>',
  shaker: '<svg class="picker-icon" viewBox="0 0 48 32" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 12l4-4 4 4 4-4 4 4"/><rect x="10" y="16" width="28" height="12" rx="4"/><path d="M16 22h3M23 22h3M30 22h3"/></svg>',
  piano: '<svg class="picker-icon" viewBox="0 0 48 32" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="4" width="36" height="24" rx="3"/><path d="M15 4v24M24 4v24M33 4v24"/><path d="M12 4h6v13h-6zM21 4h6v13h-6zM30 4h6v13h-6z" fill="currentColor" stroke="none"/></svg>',
};

const CHEVRON =
  '<svg class="back-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>';

/** The back chip shows where the player is: the mounted instrument's icon,
 *  tinted with its accent. */
const renderBack = (): void => {
  backEl.innerHTML = CHEVRON + PICKER_ICONS[instrumentId];
  backEl.className = `accent-${instrumentId}`;
  backEl.setAttribute("aria-label", `change instrument (now ${INSTRUMENT_LABELS[instrumentId]})`);
};

const closePicker = (): void => {
  pickerEl?.remove();
  pickerEl = null;
  backEl.hidden = false;
};

/** Opens the picker overlay — the card of the instrument currently
 *  mounted is marked, so the player sees what they play. */
const openPicker = (midJam: boolean): void => {
  const picker = document.createElement("div");
  picker.className = "picker";
  const title = document.createElement("div");
  title.className = "picker-title";
  title.textContent = "pick your instrument";
  picker.append(title);
  const cards = document.createElement("div");
  cards.className = "picker-cards";
  for (const id of INSTRUMENT_IDS) {
    const card = document.createElement("button");
    card.className = "picker-card";
    card.dataset.instrument = id;
    card.hidden = HIDDEN_INSTRUMENTS.has(id);
    card.insertAdjacentHTML("afterbegin", PICKER_ICONS[id]);
    const name = document.createElement("div");
    name.className = "picker-name";
    name.textContent = INSTRUMENT_LABELS[id];
    const hint = document.createElement("div");
    hint.className = "picker-hint";
    hint.textContent = PICKER_HINTS[id];
    card.append(name, hint);
    if (id === instrumentId) {
      card.classList.add("picker-current");
      const now = document.createElement("div");
      now.className = "picker-now";
      now.textContent = "now playing";
      card.append(now);
    }
    card.addEventListener("click", () => pickInstrument(id));
    cards.append(card);
  }
  picker.append(cards);
  // mid-jam the picker is a detour: a way out that keeps the instrument
  // mounted (no remount, no hello). A first visit has nothing to go back to.
  if (midJam) {
    const close = document.createElement("button");
    close.className = "picker-close";
    close.innerHTML = CHEVRON;
    close.append(INSTRUMENT_LABELS[instrumentId]);
    close.setAttribute("aria-label", `back to ${INSTRUMENT_LABELS[instrumentId]}`);
    close.addEventListener("click", closePicker);
    picker.append(close);
  }
  document.body.append(picker);
  pickerEl = picker;
  backEl.hidden = true;
};

renderBack();
if (firstVisit) openPicker(false);

// The back button is the mid-jam way back into the picker.
backEl.addEventListener("click", () => {
  if (pickerEl === null) openPicker(true);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && pickerEl?.querySelector(".picker-close")) closePicker();
});

// Heartbeat ping every ~150 ms: keeps the WiFi radio awake and carries the
// list of held notes — the host releases a voice whose off got lost. Each
// ping also feeds the pong Cristian offset (drums grid alignment).
setInterval(() => {
  sendPing(mounted.activeIds());
}, 150);

// Handle for e2e tests (headless access to the mounted instrument).
export const __elato = {
  get instrument() {
    return instrumentId;
  },
  get mounted() {
    return mounted;
  },
  /** Cristian offset (host − phone, ms) — e2e asserts it stays tight;
   *  a ~150 ms value means a ping/pong pair got skewed. */
  get offsetMs() {
    return clockOffsetMs;
  },
  /** Hello/welcome correlation (e2e): the counter of the latest hello
   *  sent and of the welcome that answered it — after a pick both must
   *  match, a stale answer carries an older req and is ignored. */
  get helloReq() {
    return helloReq;
  },
  get welcomeReq() {
    return lastWelcomeReq;
  },
  bus,
};
(window as unknown as { __elato?: typeof __elato }).__elato = __elato;
