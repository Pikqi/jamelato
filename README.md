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

The host tab can be opened at `localhost`: in dev the QR code carries this
machine's LAN IP instead (guessed from the network interfaces; set
`LAN_HOST=192.168.x.x` to override).

Phones only deliver motion sensors (the shaker) to https pages.
`HTTPS=1 pnpm run dev` serves vite with a self-signed certificate — each
phone accepts the warning once; without it the shaker falls back to taps.

## Production

```
pnpm build           # dist/ (entries: host, play)
pnpm start           # signaling serves dist/ + /sig on :3001
```

## Tests

```
node --experimental-strip-types test/engine.test.ts   # (also stats, pad, rtc)
node test/e2e-sig.mjs    # signaling protocol (15 checks)
node test/e2e-rtc.mjs    # full transport through 2 headless Chromiums (26)
```

Ports 3001/5173/9222/9223 must be free — the e2e tests verify that and
fail loudly otherwise.

## Structure

- `src/server/` — `signaling.ts` (stateless signaling + statics)
- `src/shared/` — `protocol.ts` (messages), `sig.ts` (signaling client),
  `rtc.ts` (channels, IceQueue), `bus.ts` (PhoneBus + HostBus facade),
  `instruments.ts` (instrument ids)
- `src/host/` — `hub.ts` (peers, sid dedup, watchdog, getStats),
  `host.ts` (instrument routing + dashboard + QR), `audio.ts` (shared
  AudioContext), `instruments.ts` (engine registry), `engine.ts` (pad
  synth), `dashboard.ts`, `stats.ts`
- `src/phone/` — `phone.ts`, `pad.ts` (pad logic, no DOM),
  `instruments.ts` (phone instrument registry; `?instrument=` in the URL)
- `scripts/dev.mjs` — signaling + vite runner for development
- `host.html`, `play.html` — vite entries (root)
```