// Phone: instruments reach the player two ways — a first-visit picker
// (cards for every instrument, shown when the URL carries no ?instrument=
// and nothing is remembered) and a mid-jam dropdown (?instrument= in the
// URL preselects, the last choice is remembered in localStorage). The
// chosen one mounts on the whole screen and keeps the transport alive.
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
import { randomPlayerName } from "../shared/names";
import type { TransportInfo } from "./drums";
import type { AnyMsg } from "../shared/protocol";

const $ = <T extends HTMLElement>(sel: string) =>
  document.querySelector<T>(sel)!;

const statusEl = $("#status");
const heldEl = $("#held");
const bpmEl = $("#bpm");
const noteEl = $("#note");
const nameEl = $<HTMLInputElement>("#name");
const instrumentSel = $<HTMLSelectElement>("#instrument");
const padEl = $("#pad");

/** Instrument selection key — the last choice survives a page reload. */
const INSTRUMENT_KEY = "elato-instrument";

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
    return isInstrumentId(saved) ? saved : null;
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

/** The first-visit picker overlay — removed on any instrument switch. */
let pickerEl: HTMLElement | null = null;

// Host−phone clock offset (Cristian) from our own pings/pongs: the drums
// looper maps the host's grid sample onto this clock with it, so the
// local grid is ms-accurate. Pings and pongs both ride the ordered ctrl
// channel, so the FIFO of pending pings matches exactly.
let clockOffsetMs = 0
const pendingPings: number[] = []

const bus = new Bus(
  false,
  (msg: AnyMsg) => {
    if (msg.type === "pong") {
      // debug counter + the Cristian offset sample
      const t2 = Date.now()
      const pingT = pendingPings.shift()
      if (pingT !== undefined) {
        clockOffsetMs = (msg.t0 + msg.t1) / 2 - (pingT + t2) / 2
      }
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
      bpmEl.textContent = `tempo: ${msg.bpm}`;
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
      // it). The phone must honor it and mount what it will actually play.
      if (isInstrumentId(msg.instrument) && msg.instrument !== instrumentId) {
        switchInstrument(
          msg.instrument,
          `pedal taken — playing ${INSTRUMENT_LABELS[msg.instrument]}`,
        );
        for (const m of mounted.snapshot?.() ?? []) bus.send(m);
      }
      return;
    }
  },
  (up) => {
    statusEl.textContent = up
      ? "connected"
      : "connection lost — reconnecting…";
  },
  // stage text from the bus (no room code, waiting for the host, ICE
  // failed…) — where the connection actually is
  (text) => {
    statusEl.textContent = text;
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
bpmEl.textContent = `tempo: ${transportInfo.bpm}`;

const io: InstrumentIO = {
  send: (msg) => bus.send(msg),
  vibrate: () => {
    navigator.vibrate?.(10);
  },
  nextSeq,
  transport: transportInfo,
  offset: () => clockOffsetMs,
};

let mount = phoneInstruments[instrumentId].mount(padEl, io);
let mounted: MountedInstrument = mount.instance;

// Instrument dropdown: every instrument of this build, the resolved
// choice (URL, remembered, or the default) preselected.
for (const id of INSTRUMENT_IDS) {
  const opt = document.createElement("option");
  opt.value = id;
  opt.textContent = INSTRUMENT_LABELS[id];
  instrumentSel.append(opt);
}
instrumentSel.value = instrumentId;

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
// reload resets the transport, the settings must survive it
const sendHello = () => {
  bus.send({ type: "hello", name: nameEl.value, instrument: instrumentId, t: Date.now() });
};
bus.onOpen = () => {
  pendingPings.length = 0; // stale entries from the dead link would skew the pairs
  sendHello();
  sendPing(mounted.activeIds());
  for (const m of mounted.snapshot?.() ?? []) bus.send(m);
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

/** Remounts the instrument in place — used by the dropdown switch and by a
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
  instrumentSel.value = instrumentId;
  mount = phoneInstruments[instrumentId].mount(padEl, io);
  mounted = mount.instance;
  noteEl.textContent = note ?? "";
  // any explicit choice retires the first-visit picker
  pickerEl?.remove();
  pickerEl = null;
};

/** A pick (first-visit card or mid-jam dropdown) rides the same ordered
 *  ctrl sequence: offs for the held notes while they still route to the
 *  OLD engine, then hello to re-route the player, then the new engine's
 *  snapshot. */
const pickInstrument = (next: InstrumentId): void => {
  switchInstrument(next);
  sendHello();
  for (const m of mounted.snapshot?.() ?? []) bus.send(m);
};

instrumentSel.addEventListener("change", () => {
  const next = isInstrumentId(instrumentSel.value) ? instrumentSel.value : DEFAULT_INSTRUMENT;
  pickInstrument(next);
});

// --- first visit: every instrument as a card to pick from ---
const PICKER_HINTS: Record<InstrumentId, string> = {
  pad: "drag the pad to play",
  drums: "tap the pads, loop the beat",
  pedal: "knobs for the shared FX",
  bass: "play the low line, loop it",
};

if (firstVisit) {
  const style = document.createElement("style");
  style.textContent = `
    .picker { position: fixed; inset: 0; z-index: 1; background: #111;
      display: flex; flex-direction: column; gap: 18px; align-items: center;
      justify-content: center; padding: 56px 24px 24px; }
    .picker-title { font-size: 20px; color: #eee; }
    .picker-cards { display: flex; flex-wrap: wrap; gap: 14px;
      justify-content: center; }
    .picker-card { width: 150px; padding: 22px 12px; background: #1d1d1d;
      color: #eee; border: 1px solid #3a3a3a; border-radius: 14px;
      text-align: center; font: inherit; }
    .picker-card:active { background: #2c2c2c; }
    .picker-name { font-size: 17px; }
    .picker-hint { font-size: 12px; color: #999; margin-top: 6px; }
  `;
  const picker = document.createElement("div");
  picker.className = "picker";
  picker.append(style);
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
    const name = document.createElement("div");
    name.className = "picker-name";
    name.textContent = INSTRUMENT_LABELS[id];
    const hint = document.createElement("div");
    hint.className = "picker-hint";
    hint.textContent = PICKER_HINTS[id];
    card.append(name, hint);
    card.addEventListener("click", () => pickInstrument(id));
    cards.append(card);
  }
  picker.append(cards);
  document.body.append(picker);
  pickerEl = picker;
}

// Heartbeat ping every ~150 ms: keeps the WiFi radio awake and carries the
// list of held notes — the host releases a voice whose off got lost. The
// held count is also shown on screen (debug): a number stuck above zero
// after lifting a finger means the phone missed the release event. Each
// ping also feeds the pong Cristian offset (drums grid alignment).
setInterval(() => {
  const ids = mounted.activeIds();
  sendPing(ids);
  heldEl.textContent = `held notes: ${ids.length}${ids.length > 0 ? ` (${ids.join(", ")})` : ""}`;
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
  bus,
};
(window as unknown as { __elato?: typeof __elato }).__elato = __elato;
