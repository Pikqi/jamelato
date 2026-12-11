---
name: webrtc-invariants
description: Load before touching the WebRTC transport of Jam Elato (src/shared/rtc.ts, bus.ts, sig.ts, src/host/hub.ts, signaling) or any code that sends messages over it — channels, seq, held heartbeat, watchdog, sid dedup, reconnect rules. Breaking these invariants brings back stuck tones and duplicate peers.
---

# WebRTC transport invariants

Why this transport looks the way it does: phones play live music over LAN WiFi. Latency is the product; a stuck tone is the worst failure. Every rule below was added because of a real, reproduced bug — `test/e2e-rtc.mjs` asserts each one, so do not remove debug handles (`window.__elato`, `window.__pongs`, `#log`).

## Channels — `channelFor` (src/shared/rtc.ts)

- Two data channels per connection: `ctrl` (ordered/reliable — hello/welcome, ping/pong, note **off**, param **commit**) and `events` (unordered, `maxRetransmits: 0` — note **on/move**, param **live updates**).
- Reasoning: TCP-style retransmission and head-of-line blocking kill latency; a lost note-on is the lesser evil vs delaying everything after it. A lost note-off would be a tone stuck forever (neither watchdog nor bye can guess it) — that is why off goes reliable. Same for a param commit: a live update is corrected by the next move, a lost final value is a stale setting forever.
- Routing is centralized in `channelFor`: `type === 'note' && on !== false` → events, everything else → ctrl. Unknown types go to ctrl (reliable, safe, slower). New latency-critical message types need an explicit rule + a `test/rtc.test.ts` case.
- Never send on a raw `RTCDataChannel` outside `bus.send`/hub — the routing and the stats counters depend on it.

## Message contract (src/shared/protocol.ts)

- Every note-carrying message has: `id` (string), `on`, `t` (Date.now()), `seq` (monotonic per page load, incremented on every on/move/off). `x`/`y` only with `on: true`.
- `seq` exists because `t` lies: fast taps can share the same millisecond and an NTP jump can move the clock backwards. Order by `seq` when both messages carry it, otherwise by `t`.
- `param` messages carry the same `seq` — latest-wins across channels, ordered by `newerParam()` (seq, fallback t; equal seq = duplicate, dropped).
- `hello` carries the phone's `instrument` and a page-level `req` counter; the hub echoes both (instrument validated, unknown → default) in `welcome`. The phone ignores a welcome answering an OLDER hello (`welcomeConfirmed` in protocol.ts) — a pick made while a hello's answer is in flight must not be undone by the stale answer. `hello` + first ping + the instrument's `snapshot()` re-declare the phone on every link-up.
- `ping` (every 150 ms) carries `held` — ids of notes the phone still holds.

## Host-side safety nets (src/host/host.ts)

- **lastOff tombstone**: an off on ctrl can arrive before its on from events (independent SCTP streams). The host records the last off per `${playerId}/${noteId}` and ignores a stale on (seq/t comparison, tie favors the off: a hole in the sound beats a stuck tone).
- **held heartbeat**: a voice unconfirmed in `held` for longer than `HELD_TIMEOUT_MS` (2 s) is released by the host itself — the safety net for every lost off (transport loss, mid-reconnect drop, reorder).
- **bye cleanup**: peer death → `releaseAll(playerId)` on the player's engine + cleanup of `lastOff`/`heldSince`.

## Connection lifecycle

- The phone does NOT revive a dead PeerConnection: it tears it down and goes through signaling again (new socket → `join` → new offer; ~1–2 s of ICE/DTLS).
- **sid dedup**: the phone keeps one `sessionId()` per page load. After a silent signaling reconnect (socket dropped, P2P alive) it re-joins with the same sid and the host (`hub.onPeer`) must NOT create a duplicate peer — only re-route. Without this, every WiFi blip doubles the players. The join carries `alive` (phone link up); the peer is reused only when `alive` AND the host's ctrl is open, otherwise destroy + fresh offer (a phone that already tore down would wait forever). `PhoneBus.startPeer` resets `up`, so every new offer re-links (hello + snapshot).
- **Watchdog, both ends independently**: phones ping every 150 ms; 3 s of silence = dead peer (covers suspended tabs that never fire `close`). Host: `hub.watchdog()`; phone: `lastPong` check in `PhoneBus`. A host peer that never spoke is still negotiating and gets `SETUP_TIMEOUT_MS` (rtc.ts) + 3 s instead.
- A signaling `leave` is routing only on both ends: the hub drops the route, a phone with a live link just re-joins signaling (the host's socket may have hit an idle proxy timeout).
- ctrl channel close = the jam is over (the unreliable events channel is not trusted for that).
- Room code lives in the host tab's `sessionStorage` — a reload keeps the room; a second host in the room is rejected by the server.

## Signaling (src/server/signaling.ts, src/shared/sig.ts)

- Stateless server: knows rooms only per-socket, relays ONLY offer/answer/ice (whitelist — `peer`/`leave` are server-originated), tells the other side about joins/leaves, caps a room at 32 phones. First message on a socket must be `join`.
- `attachSignaling` hooks the `/sig` upgrade of whatever HTTP server it gets — vite in dev (plugin in `vite.config.ts`), `src/server/serve.ts` in prod — so both paths run the same code; it must leave other upgrade paths alone (vite's HMR socket).
- Keepalive: the server sends a WS ping every `SIG_PING_MS` (25 s) and drops a socket silent for a whole interval — the /sig socket is otherwise idle for the whole jam and proxies close idle sockets.
- ICE servers (`ICE_SERVERS` in rtc.ts): mDNS `*.local` host candidates are the LAN fast path; public STUN is configured as a fallback for hostile networks (guest SSIDs, client isolation), plus TURN only when vite injects it from `TURN_URL`.
- ICE candidates arriving before the remote description are buffered (`IceQueue`) — never `addIceCandidate` before `setRemoteDescription` resolves.

## When you change any of this

- Full check: `nix-shell shell.nix --run 'pnpm check'` + `pnpm test` + `pnpm test:e2e` (or a subset: `node scripts/e2e-all.mjs e2e-sig e2e-rtc e2e-pedal`; chromium from the PATH, nix-store fallback; ports 3001/5173/9222+ free, or shift them with `SIG_PORT` (prod server)/`HTTP_PORT` (vite)/`CDP_BASE` — check `ss -tlnp` first, kill leftovers by pid, never `pkill -f`).
- E2E asserts the RENDERED DOM (`#players`, `#audioState`, `#log`, `#status`), not internal objects (held notes are read via `window.__elato.mounted.activeIds()`). The CDP pattern is mandatory: spawn chromium with `about:blank` → find THAT target → `Page.navigate` → wait for `window.__elato`.
- Instrument-specific rules (what a new instrument must keep) are in the `add-instrument` skill.
