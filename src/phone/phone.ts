// Phone: the whole screen is an XY pad.
// hello + first ping on connect, heartbeat ping every ~150 ms (keeps the
// WiFi radio awake — the main countermeasure against power-save spikes),
// vibration on every touch as a local acknowledge.

import { Bus } from "../shared/bus";
import { Pad } from "./pad";
import type { AnyMsg, NoteMsg } from "../shared/protocol";

const $ = <T extends HTMLElement>(sel: string) =>
  document.querySelector<T>(sel)!;

const statusEl = $("#status");
const heldEl = $("#held");
const logEl = $("#log");
const nameEl = $<HTMLInputElement>("#name");
const padEl = $("#pad");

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

bus.onOpen = () => {
  bus.send({ type: "hello", name: nameEl.value, t: Date.now() });
  bus.send({ type: "ping", t: Date.now() });
};
bus.connect();

// Heartbeat ping every ~150 ms: keeps the WiFi radio awake and carries the
// list of held notes — the host releases a voice whose off got lost. The
// held count is also shown on screen (debug): a number stuck above zero
// after lifting a finger means the phone missed the release event.
setInterval(() => {
  const ids = pad.activeIds();
  bus.send({ type: "ping", t: Date.now(), held: ids });
  heldEl.textContent = `držane note: ${ids.length}${ids.length > 0 ? ` (${ids.join(", ")})` : ""}`;
}, 150);

const pad = new Pad({
  send: (note: NoteMsg) => {
    bus.send(note);
    log("→", note);
  },
  vibrate: () => {
    navigator.vibrate?.(10);
  },
});

function norm(e: PointerEvent): { x: number; y: number } {
  const r = padEl.getBoundingClientRect();
  return {
    x: (e.clientX - r.left) / r.width,
    y: (e.clientY - r.top) / r.height,
  };
}

padEl.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  try {
    padEl.setPointerCapture(e.pointerId);
  } catch {
    // pointer already gone — irrelevant
  }
  const { x, y } = norm(e);
  pad.down(e.pointerId, x, y);
});

padEl.addEventListener("pointermove", (e) => {
  if (!pad.isActive(e.pointerId)) return;
  const { x, y } = norm(e);
  pad.move(e.pointerId, x, y);
});

const release = (e: PointerEvent) => pad.up(e.pointerId);
window.addEventListener("pointerup", release);
window.addEventListener("pointercancel", release);

// Tap-test toggle: the whole screen becomes one button — down/up sends
// a note on/off pair, move is ignored (in the pad).
const tapBtn = $<HTMLButtonElement>("#tapBtn");
tapBtn.addEventListener("click", () => {
  const on = pad.toggleTapMode();
  tapBtn.textContent = on ? "tap test: uključen" : "tap test: isključen";
  tapBtn.classList.toggle("on", on);
});

// Handle for e2e tests (headless access to pad state).
export const __elato = { pad, bus };
(window as unknown as { __elato?: typeof __elato }).__elato = __elato;
