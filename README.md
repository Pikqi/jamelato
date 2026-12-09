# Jam Elato RTC

WebRTC variant of Jam Elato — a party music game: a host tab (laptop)
plays the synth, phones are XY pads, and the transport goes **P2P over the
local WiFi** (WebRTC data channels), with no Node hub at the party. The
signaling is a small stateless server; once a connection is up, the server
sees no traffic.

## Topology

- `src/server/signaling.ts` — signaling + statics from `dist/` on port 3001
  (prod: everything behind one origin, a TLS reverse proxy in front,
  `wss` required)
- two data channels per connection: `ctrl` (ordered/reliable —
  hello/welcome, ping/pong) and `events` (unordered,
  `maxRetransmits: 0` — notes)
- no STUN/TURN (mDNS `*.local` host candidates); a public STUN is only a
  fallback for networks where multicast fails
- hub logic lives in the host tab (`src/host/hub.ts`), not on the server

## Development

```
nix-shell            # nodejs_22 + pnpm
pnpm install
pnpm run dev         # signaling (3001) + vite --host (5173)
```

A phone on the same network scans the QR from the host tab (`/play#CODE`)
or opens `http://<host-ip>:5173/play#CODE`.

## Production

```
pnpm build           # dist/ (entries: host, play, lan)
pnpm start           # signaling serves dist/ + /sig on :3001
```

## Tests

```
node --experimental-strip-types test/engine.test.ts   # (also stats, tap, pad, rtc)
node test/e2e-sig.mjs    # signaling protocol (15 checks)
node test/e2e-rtc.mjs    # full transport through 2 headless Chromiums (26)
node test/e2e-lan.mjs    # LAN tool: rtt/loss per channel + ICE candidates (7)
```

Ports 3001/5173/9222/9223 must be free — the e2e tests verify that and
fail loudly otherwise.

## Structure

- `src/server/` — `signaling.ts` (stateless signaling + statics)
- `src/shared/` — `protocol.ts` (messages), `sig.ts` (signaling client),
  `rtc.ts` (channels, IceQueue), `bus.ts` (PhoneBus + HostBus facade)
- `src/host/` — `hub.ts` (peers, sid dedup, watchdog, getStats),
  `host.ts` (engine + dashboard + QR), audio engine modules
- `src/phone/` — phone and XY pad (room comes from the `#CODE` in the URL)
- `src/lan/` — measurement tool: `?role=host|phone&room=…&channel=…`
- `scripts/dev.mjs` — signaling + vite runner for development
- `host.html`, `play.html`, `lan.html` — vite entries (root)

## Real-network measurement

Two devices on the target WiFi network, `/lan` on both, channel by
channel. Look for: median rtt < 50 ms, small loss on `events`, `host`
(mDNS) candidates with no `srflx`/`relay`.
