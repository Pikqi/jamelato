// Phone: an instrument dropdown (?instrument= in the URL preselects, the
// last choice is remembered in localStorage), mounts the chosen one on
// the whole screen and keeps the transport alive. hello + first ping on
// connect, heartbeat ping every ~150 ms (keeps the WiFi radio awake —
// the main countermeasure against power-save spikes), vibration on every
// touch as a local acknowledge.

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

/** Instrument for this page load: ?instrument= in the URL wins (an
 *  explicit link intent), then the remembered choice from localStorage,
 *  else the default. */
function instrumentAtStart(): InstrumentId {
  const fromUrl = new URLSearchParams(location.search).get("instrument");
  if (isInstrumentId(fromUrl)) return fromUrl;
  try {
    const saved = localStorage.getItem(INSTRUMENT_KEY);
    if (isInstrumentId(saved)) return saved;
  } catch {
    // localStorage unavailable — fall through to the default
  }
  return DEFAULT_INSTRUMENT;
}

let instrumentId = instrumentAtStart();
rememberInstrument(instrumentId);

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
};

// Switching instruments mid-jam. Order matters — all three ride the
// ordered ctrl channel:
//  1. offs for the held notes FIRST: they must still route to the OLD
//     engine; after the hello re-routes the player they would land on the
//     new engine as no-ops and the old voice would hang until the held
//     watchdog (~2 s of stuck tone).
//  2. hello: the host re-routes the player to the new engine.
//  3. the new instrument's snapshot: stateful settings must reach the NEW
//     engine, so only after the hello.
instrumentSel.addEventListener("change", () => {
  const next = isInstrumentId(instrumentSel.value) ? instrumentSel.value : DEFAULT_INSTRUMENT;
  switchInstrument(next);
  sendHello();
  for (const m of mounted.snapshot?.() ?? []) bus.send(m);
});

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
