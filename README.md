# Jam Elato RTC

WebRTC variant of Jam Elato — a party music game: a host tab (laptop)
plays the synth, phones are XY pads, and the transport goes **P2P over the
local WiFi** (WebRTC data channels), with no Node hub at the party. The
signaling is a small stateless server; once a connection is up, the server
sees no traffic.

## Topology

- signaling (`src/server/signaling.ts`) rides the same origin as the pages
  on `/sig`: in dev on the vite server, in prod on `src/server/serve.ts`
  (statics from `dist/` on port 3001, a TLS reverse proxy in front, `wss`
  required)
- two data channels per connection: `ctrl` (ordered/reliable —
  hello/welcome, ping/pong) and `events` (unordered,
  `maxRetransmits: 0` — notes)
- public STUN in the ICE config as a fallback (mDNS `*.local` host
  candidates win on a healthy LAN); TURN is opt-in — see below
- hub logic lives in the host tab (`src/host/hub.ts`), not on the server

## Development

```
nix-shell            # nodejs_22 + pnpm
pnpm install
pnpm run dev         # vite --host (5173), signaling on its /sig
```

A phone on the same network scans the QR from the host tab (`/play#CODE`)
or opens `http://<host-ip>:5173/play#CODE`. Everything runs on that one
port (`pnpm run dev --port 5281` moves it); editing `signaling.ts`
restarts the dev server.

The host tab can be opened at `localhost`: in dev the QR code carries this
machine's LAN IP instead (guessed from the network interfaces; set
`LAN_HOST=192.168.x.x` to override).

Phones only deliver motion sensors (the shaker) to https pages.
`HTTPS=1 pnpm run dev` serves vite with a self-signed certificate — each
phone accepts the warning once; without it the shaker falls back to taps.

## Production

```
pnpm build           # dist/ (entries: index, host, play)
pnpm start           # serve.ts: dist/ + /sig on :3001
```

## TURN for hostile networks

A healthy LAN needs no relay: the phones connect over mDNS host
candidates, and the configured public STUN servers cover networks where
multicast is blocked. On the rare guest/isolated WiFi where neither works
(station-to-station traffic blocked, srflx paths blocked too) ICE fails —
the host dashboard shows the player as **connection failed** and the log
names the peer. A TURN relay fixes those: both sides connect outbound to
the relay, so it must be reachable by the host AND the phones — typically
the same public server as the signaling (the jam laptop itself is usually
isolated too, so a relay on it does not help).

Run coturn with the bundled compose service — opt-in via a compose
profile, the default `docker compose up` is unchanged:

```
docker compose --profile turn up --build -d
```

Edit the static credential pair in `docker-compose.yml` (`--user elato:…`)
first, and open UDP 3478 plus the relay port range 49160-49200 on that
server. Then point the app at the relay — the URL and credentials are
injected from the environment at dev/build time:

```
TURN_URL='turn:turn.example.com:3478' \
TURN_USERNAME=elato TURN_PASSWORD='…' \
pnpm run dev
```

A `pnpm build` with the variables set bakes the same relay into `dist/`
(the credentials ship in the bundle). Without `TURN_URL` the app behaves
exactly as before: STUN only.

## Tests

```
pnpm test               # unit tests (pure logic, no browser)
pnpm test:e2e           # all e2e suites, sequentially, with a per-suite check count

node test/e2e-sig.mjs     # signaling protocol
node test/e2e-rtc.mjs     # full transport through 3 headless Chromiums
node test/e2e-drums.mjs    # drum machine + looper
node test/e2e-bass.mjs     # bass keys + timeline looper
node test/e2e-piano.mjs    # piano chords, arpeggiator + timeline looper
node test/e2e-shaker.mjs   # motion shaker + looper
node test/e2e-pedal.mjs    # shared FX pedal
node test/e2e-prod.mjs     # prod build served by serve.ts
```

Ports 3001/5173/9222+ must be free — the e2e tests verify that and fail
loudly otherwise (shift them via `SIG_PORT` — the prod server in
e2e-sig/e2e-prod — `HTTP_PORT` — vite — and `CDP_BASE`).

## Structure

- `src/server/` — `signaling.ts` (stateless signaling, attached to the vite dev server or the prod server), `serve.ts` (prod server: statics with ETag/304, gzip/brotli cached in memory, immutable `/assets/`, `GET /healthz`)
- `src/shared/` — `protocol.ts` (messages), `sig.ts` (signaling client),
  `rtc.ts` (channels, IceQueue, ICE servers), `bus.ts` (PhoneBus + HostBus
  facade), `instruments.ts` (instrument ids), `joinUrl.ts` (phone-reachable
  join origin), `pedal.ts` (pedal knobs), `padsynth.ts` (pad tone knobs), `pianosynth.ts` (piano tone knobs),
  `bass.ts` (bass pitch strip), `piano.ts` (piano chords), `arp.ts`
  (arpeggiator settings + note order), `tempo.ts` (default BPM), `gate.ts` (pad
  volume gate), `wakeLock.ts` (screen wake lock), `names.ts` (player names)
- `src/host/` — `hub.ts` (peers, sid dedup, watchdog, getStats), `host.ts`
  (routing + dashboard + QR), `audio.ts` (shared AudioContext),
  `instruments.ts` (engine registry), `engine.ts` (pad synth), `gate.ts`
  (pad volume gate playback), `transport.ts` (tempo grid), `drums.ts`,
  `bass.ts`, `piano.ts`, `shaker.ts` (drum/bass/piano/shaker engines +
  loopers), `pedal.ts`
  (FX chain), `pedalPanel.ts` (host pedal mirror), `dashboard.ts`,
  `stats.ts`, `visualizer.ts` (oscilloscope), `mix.ts` (mute/solo)
- `src/phone/` — `phone.ts`, `pad.ts`, `drums.ts`, `lineLooper.ts` (bass +
  piano looper), `bass.ts`, `piano.ts`, `shaker.ts`,
  `pedal.ts`, `gate.ts` (gate drawing), `tone.ts` (pad + piano tone panel),
  `instruments.ts` (instrument registry)
- `scripts/` — `e2e-all.mjs` (all e2e suites)
- `deploy/` — `update.sh` + systemd units (pull-based auto-deploy)
- `test/` — unit tests (`*.test.ts`, node --experimental-strip-types) +
  standalone e2e suites (`e2e-*.mjs`)
- `.agents/skills/` — `add-instrument`, `webrtc-invariants`
- `host.html`, `play.html` — vite entries (root)