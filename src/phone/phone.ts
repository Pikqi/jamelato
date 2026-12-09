// Phone: picks an instrument (default pad, ?instrument= in the URL),
// mounts it on the whole screen and keeps the transport alive.
// hello + first ping on connect, heartbeat ping every ~150 ms (keeps the
// WiFi radio awake — the main countermeasure against power-save spikes),
// vibration on every touch as a local acknowledge.

import { Bus } from "../shared/bus";
import { phoneInstruments } from "./instruments";
import type { MountedInstrument } from "./instruments";
import { DEFAULT_INSTRUMENT, isInstrumentId, type InstrumentId } from "../shared/instruments";
import type { AnyMsg, NoteMsg } from "../shared/protocol";

const $ = <T extends HTMLElement>(sel: string) =>
  document.querySelector<T>(sel)!;

const statusEl = $("#status");
const heldEl = $("#held");
const logEl = $("#log");
const nameEl = $<HTMLInputElement>("#name");
const padEl = $("#pad");

/** Instrument from ?instrument= in the URL (unknown/missing → default). */
function instrumentFromUrl(): InstrumentId {
  const v = new URLSearchParams(location.search).get("instrument");
  return isInstrumentId(v) ? v : DEFAULT_INSTRUMENT;
}

const instrumentId = instrumentFromUrl();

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

const mounted: MountedInstrument = phoneInstruments[instrumentId].mount(
  padEl,
  {
    send: (note: NoteMsg) => {
      bus.send(note);
      log("→", note);
    },
    vibrate: () => {
      navigator.vibrate?.(10);
    },
  },
);

// hello + first ping on every link-up; stateful instruments (pedals,
// mixers) re-declare their state too — a silent reconnect or a host
// reload resets the transport, the settings must survive it
bus.onOpen = () => {
  bus.send({ type: "hello", name: nameEl.value, instrument: instrumentId, t: Date.now() });
  bus.send({ type: "ping", t: Date.now() });
  for (const m of mounted.snapshot?.() ?? []) bus.send(m);
};
bus.connect();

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
export const __elato = { instrument: instrumentId, mounted, bus };
(window as unknown as { __elato?: typeof __elato }).__elato = __elato;
