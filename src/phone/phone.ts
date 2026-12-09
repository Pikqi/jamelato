// Phone: an instrument dropdown (default pad, ?instrument= in the URL
// preselects), mounts the chosen one on the whole screen and keeps the
// transport alive. hello + first ping on connect, heartbeat ping every
// ~150 ms (keeps the WiFi radio awake — the main countermeasure against
// power-save spikes), vibration on every touch as a local acknowledge.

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
import type { AnyMsg, NoteMsg } from "../shared/protocol";

const $ = <T extends HTMLElement>(sel: string) =>
  document.querySelector<T>(sel)!;

const statusEl = $("#status");
const heldEl = $("#held");
const logEl = $("#log");
const nameEl = $<HTMLInputElement>("#name");
const instrumentSel = $<HTMLSelectElement>("#instrument");
const padEl = $("#pad");

/** Instrument from ?instrument= in the URL (unknown/missing → default). */
function instrumentFromUrl(): InstrumentId {
  const v = new URLSearchParams(location.search).get("instrument");
  return isInstrumentId(v) ? v : DEFAULT_INSTRUMENT;
}

let instrumentId = instrumentFromUrl();

function log(dir: string, msg: unknown): void {
  const line = `${new Date().toLocaleTimeString()} ${dir} ${JSON.stringify(msg)}\n`;
  logEl.textContent = line + logEl.textContent;
  if (logEl.textContent.length > 4000)
    logEl.textContent = logEl.textContent.slice(0, 2000);
}

const bus = new Bus(
  false,
  (msg: AnyMsg) => {
    if (msg.type === "pong") {
      // not into the log (it would flood it); debug counter
      (window as unknown as { __pongs?: number }).__pongs =
        ((window as unknown as { __pongs?: number }).__pongs ?? 0) + 1;
      return;
    }
    log("←", msg);
  },
  (up) => {
    statusEl.textContent = up
      ? "povezan"
      : "veza prekinuta — pokušavam ponovo…";
  },
);

// One seq counter for the whole page, shared by every instrument instance:
// seq must stay monotonic across instrument switches (see PadIO.nextSeq).
let seqCounter = 0;
const nextSeq = () => ++seqCounter;

const io: InstrumentIO = {
  send: (note: NoteMsg) => {
    bus.send(note);
    log("→", note);
  },
  vibrate: () => {
    navigator.vibrate?.(10);
  },
  nextSeq,
};

let mount = phoneInstruments[instrumentId].mount(padEl, io);
let mounted: MountedInstrument = mount.instance;

// Instrument dropdown: every instrument of this build, the URL choice
// (or the default) preselected.
for (const id of INSTRUMENT_IDS) {
  const opt = document.createElement("option");
  opt.value = id;
  opt.textContent = INSTRUMENT_LABELS[id];
  instrumentSel.append(opt);
}
instrumentSel.value = instrumentId;

// hello + first ping on every link-up; stateful instruments (pedals,
// mixers) re-declare their state too — a silent reconnect or a host
// reload resets the transport, the settings must survive it
const sendHello = () => {
  bus.send({ type: "hello", name: nameEl.value, instrument: instrumentId, t: Date.now() });
};
bus.onOpen = () => {
  sendHello();
  bus.send({ type: "ping", t: Date.now() });
  for (const m of mounted.snapshot?.() ?? []) bus.send(m);
};
bus.connect();

// A hello is idempotent on the host (upsert) — re-announce when the
// player edits their name so the dashboard shows the current one.
// ('change' fires on blur/Enter — not on every keystroke.)
nameEl.addEventListener("change", sendHello);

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
  for (const id of mounted.activeIds()) {
    io.send({ type: "note", id, on: false, t: Date.now(), seq: nextSeq() });
  }
  mount.destroy();
  instrumentId = next;
  mount = phoneInstruments[instrumentId].mount(padEl, io);
  mounted = mount.instance;
  sendHello();
  for (const m of mounted.snapshot?.() ?? []) bus.send(m);
});

// Heartbeat ping every ~150 ms: keeps the WiFi radio awake and carries the
// list of held notes — the host releases a voice whose off got lost. The
// held count is also shown on screen (debug): a number stuck above zero
// after lifting a finger means the phone missed the release event.
setInterval(() => {
  const ids = mounted.activeIds();
  bus.send({ type: "ping", t: Date.now(), held: ids });
  heldEl.textContent = `držane note: ${ids.length}${ids.length > 0 ? ` (${ids.join(", ")})` : ""}`;
}, 150);

// Handle for e2e tests (headless access to the mounted instrument).
export const __elato = {
  get instrument() {
    return instrumentId;
  },
  get mounted() {
    return mounted;
  },
  bus,
};
(window as unknown as { __elato?: typeof __elato }).__elato = __elato;
