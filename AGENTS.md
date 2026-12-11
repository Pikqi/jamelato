# AGENTS.md — jam-elato-rtc

WebRTC variant of Jam Elato: a host tab (laptop) plays, phones are XY pads,
the transport is P2P data channels plus a stateless signaling server. The
hub logic lives in the host tab, NOT on the server.

## Code conventions

- All code, comments and UI strings (rendered page text, dashboard,
  `#log` diagnostics shown in the browser) are in English — e2e tests
  assert on the rendered DOM.
- Keep comments sparse: only where the code needs an explanation the code
  itself cannot give (invariants, non-obvious decisions, protocol rules).
  No narration of implementation phases, plans or history.
- Remove files that are no longer used; do not leave dead code or stale
  references behind.

## Project layout

- `index.html`, `host.html`, `play.html` — vite entry pages (root, kept
  there for clean `/`, `/host`, `/play` URLs); `index.html` is the static
  home page (what it is, how to play) whose "Host A Jam" button opens
  `/host`
- `src/server/signaling.ts` — stateless signaling (`attachSignaling`:
  WS on `/sig`, attached to any node HTTP server — the vite dev server
  via the plugin in `vite.config.ts`, the production server below)
- `src/server/serve.ts` — production server: serves `dist/` (ETag/304,
  gzip/br compressed once and cached, immutable `/assets/`,
  `GET /healthz`; `DIST_DIR` overrides the root) + attached signaling
- `src/shared/` — `protocol.ts` (messages), `sig.ts` (signaling client),
  `rtc.ts` (channels, IceQueue), `bus.ts` (PhoneBus + HostBus facade),
  `instruments.ts` (instrument ids), `joinUrl.ts` (phone-reachable join
  origin), `pedal.ts` (pedal knob registry —
  defined once, iterated by the phone UI, the host engine and the host
  mirror), `padsynth.ts` (pad tone controls — knob registry iterated by
  the phone panel and the host pad engine, plus the pentatonic quantize;
  also the `SynthSpec` contract and the tone state helpers every synth
  panel shares), `pianosynth.ts` (piano tone controls — the FM e-piano
  knob registry + presets, iterated by the phone panel and the host
  piano engine),
  `bass.ts` (bass pitch strip — pentatonic table shared by the
  phone looper and the host engine), `piano.ts` (piano chord set — the
  E minor tiles and voicings shared by the phone and the host engine),
  `arp.ts` (piano arpeggiator settings: param wire form + the pure note
  order per pattern), `drumkits.ts` (drum kit registry —
  ids, labels and per-lane pad names, iterated by the phone KIT button
  and the host voices; DRUM_COUNT), `tempo.ts` (DEFAULT_BPM),
  `gate.ts` (pad volume gate resolution — 64ths),
  `validate.ts` (host-side shape validation of phone messages, applied
  before routing), `clock.ts` (median Cristian offset estimator — host
  dashboard and phone grid), `wakeLock.ts` (screen wake lock — keeps the
  jam alive on a sleeping screen), `names.ts` (random default player names)
- `src/host/` — `hub.ts` (peers, sid dedup, watchdog, getStats),
  `host.ts` (routing + dashboard + QR), `audio.ts` (shared AudioContext,
  per-player channel strip gain → 3-band EQ, instrument bus + FX insert,
  master EQ + volume), `instruments.ts` (InstrumentEngine +
  registry + newerParam), `engine.ts` (pad synth),
  `gate.ts` (the pad's per-player volume gate: drawn curve playback),
  `transport.ts` (shared tempo grid — one BPM, bar-aligned loops),
  `drums.ts` (drum machine: per-player kit + the host-side looper),
  `drumkits.ts` (synthesized one-shot voices for every kit — no samples),
  `bass.ts` (mono bass synth + the host-side bassline looper),
  `piano.ts` (polyphonic FM e-piano: chords or arpeggios on the grid +
  the host-side chord-line looper),
  `shaker.ts` (analog motion shaker: energy-driven noise voice + the
  host-side envelope looper),
  `pedal.ts` (shared FX chain engine + the exclusive-owner decision),
  `pedalPanel.ts` (host-side pedal mirror + controls),
  `mix.ts` (host-side mixer state: per-player mute/solo, volume and
  3-band EQ, the EQ band registry, the stored master strip — pure),
  `mixStrip.ts` (vertical volume + EQ faders — player cards and master),
  `dashboard.ts`, `stats.ts`, `visualizer.ts` (master-output
  oscilloscope on an AnalyserNode)
- `src/phone/` — `phone.ts`, `pad.ts` (pad logic, no DOM),
  `padViz.ts` (XY pad overlay canvas: finger trails, note names,
  scale/octave grid, Y-axis label, LFO pulse — rAF only while animating;
  the pitch/note-name math is pure and unit-tested),
  `drums.ts` (drum pads logic + looper commands),
  `lineLooper.ts` (the step × row × length looper shared by the bass and
  the piano — phase machine, timeline edits, loop snapshot),
  `bass.ts` (bass keys: the line looper over the pitch strip),
  `piano.ts` (chord tiles: the line looper over the chord set + the arp
  settings),
  `shaker.ts` (motion-energy envelope, live stream, looper commands,
  tap fallback — no DOM),
  `pedal.ts` (pedal knob UI + logic),
  `gate.ts` (pad volume gate: drawing + looper commands, no DOM),
  `tone.ts` (tone controls over a `SynthSpec` — the pad's and the
  piano's: values/param messages + panel mount — the logic class has no
  DOM),
  `haptics.ts` (shared navigator.vibrate pulses: REC arm + loop tick —
  feature-detected, a no-op on iOS Safari),
  `keys.ts` (keyboard bindings for touch-free machines — drums, bass
  and shaker only, pure mapping tables + the keycap-cue visibility rule),
  `keyCues.ts` (keycap cues on the bound pads/keys + hint strip, shown
  only while the player uses a keyboard),
  `instruments.ts` (phone instrument contract + registry)
- `deploy/` — `update.sh` + `jamelato-update.{service,timer}`: pull-based
  auto-deploy on the server (rebuilds the compose stack when the newest
  `main` commit's `ci` check passed; no registry)
- `test/` — unit tests (`*.test.ts`; `fakes/rtc.ts` — fake WebSocket /
  RTCPeerConnection for the hub and PhoneBus tests; `fakeAudio.ts` — a
  recording Web Audio stub for the host engine tests) and standalone e2e
  tests (`e2e-*.mjs`)
- `.agents/skills/` — `add-instrument` (recipe for new instruments),
  `webrtc-invariants` (transport rules)

New instruments follow the registry pattern: id in `src/shared/instruments.ts`,
phone entry in `src/phone/instruments.ts`, host engine in
`src/host/instruments.ts` — see the `add-instrument` skill for the recipe.

## Environment (not on PATH!)

Node and pnpm are NOT on the global PATH — everything goes through
nix-shell:

```sh
nix-shell shell.nix --run 'pnpm install'
nix-shell shell.nix --run 'pnpm check'    # tsc --noEmit, must be clean
nix-shell shell.nix --run 'pnpm build'    # vite → dist/ (inputs index/host/play)
nix-shell shell.nix --run 'pnpm run dev'  # vite --host (5173), signaling on its /sig
nix-shell shell.nix --run 'pnpm start'    # serve.ts: dist/ + /sig on :3001 (prod)
```

E2e tests need `chromium` — it is installed globally (`/usr/bin/chromium`)
and the suites take it from the PATH; `scripts/e2e-all.mjs` falls back to
the nix store (`ls /nix/store/*-chromium-*/bin/chromium`) if the system
binary is missing (`CHROME=…` overrides both).

Dev is one process on one port: vite serves the pages and signaling
rides its HTTP server on `/sig` (`pnpm run dev --port 5281 --strictPort`
moves everything). `signaling.ts` is a vite config dependency — editing it
restarts the dev server (rooms reset, clients re-join on their own). The
production server's port honors `SIG_PORT` (then `PORT`, for PaaS hosts).

In dev, `vite.config.ts` injects `__LAN_HOST__` (this machine's LAN IPv4,
`LAN_HOST` overrides; `null` in builds) so the join URL/QR swaps a
loopback origin for an address phones can reach (`src/shared/joinUrl.ts`).
`HTTPS=1 pnpm run dev` adds `@vitejs/plugin-basic-ssl` (self-signed cert):
phones expose `devicemotion` only in a secure context.

## Dev server per feature agent (manual testing)

Every agent working on a feature starts its own dev server for the user to
test by hand, and reports the ports. This replaces the global
`orca-dev-preview` skill for this project: do NOT open the app in the Orca
browser, because its WebRTC returns no ICE candidates and phones never link.

- Pick free ports first (`ss -tlnp`; other agents/worktrees run servers too).
  Never kill a server you did not start.
- Start it in the background, logging to a file:
  `nix-shell shell.nix --run 'pnpm run dev --port <port> --strictPort'`.
  Vite binds 0.0.0.0 (`server.host`) and carries signaling on `/sig`, so
  one port serves phones on the WiFi.
- Wait for vite's `Network:` line, then tell the user the port and the
  host URL `http://<lan-ip>:<port>/host` (LAN IP from the `Network:` line
  or `hostname -I`, never localhost). Phones join through the QR on that page.
- Leave the server running until the user says they are done, then stop it
  by pid (from `ss -tlnp`).

## Tests

```sh
# unit (pure logic, no browser, ~10 s) — the default loop while coding:
nix-shell shell.nix --run 'pnpm test'    # all *.test.ts, stops at the first failure
# a single unit file:
nix-shell shell.nix --run 'node --experimental-strip-types test/engine.test.ts'

# e2e (standalone — they start vite (or the prod server) themselves).
# ALL suites, sequentially, chromium from the PATH (nix-store fallback);
# prints a per-suite summary of checks passed at the end — that is the
# source of the check counts (they are not repeated in the docs):
nix-shell shell.nix --run 'pnpm test:e2e'
#   (a subset: node scripts/e2e-all.mjs e2e-rtc e2e-pedal)
# one suite by hand — CHROME=… for a different binary:
nix-shell shell.nix --run 'node test/e2e-sig.mjs'    # signaling protocol
nix-shell shell.nix --run 'node test/e2e-rtc.mjs'    # 3 chromiums: host + phone + no-hash page
nix-shell shell.nix --run 'node test/e2e-drums.mjs'  # 2 chromiums; host needs --autoplay-policy, the test adds it
nix-shell shell.nix --run 'node test/e2e-bass.mjs'   # 2 chromiums; host needs --autoplay-policy, the test adds it
nix-shell shell.nix --run 'node test/e2e-piano.mjs'  # 2 chromiums; host needs --autoplay-policy, the test adds it
nix-shell shell.nix --run 'node test/e2e-shaker.mjs' # 2 chromiums; headless has no devicemotion — the
                                                     #  tap fallback drives the envelope; host needs --autoplay-policy
nix-shell shell.nix --run 'node test/e2e-pedal.mjs'  # 3 chromiums: host + two phones
nix-shell shell.nix --run 'node test/e2e-prod.mjs'   # 4 chromiums: host + two phones + no-hash page; the
                                                     #  PROD path — serve.ts serves dist/, no vite; `pnpm build` first

# running alongside another agent/worktree? shift ALL ports via env:
SIG_PORT=3101 HTTP_PORT=5281 CDP_BASE=9322 nix-shell shell.nix --run 'node test/e2e-rtc.mjs'
```

- E2E ports are configurable via env: **`SIG_PORT`** (the production
  server in e2e-sig and e2e-prod, default 3001), **`HTTP_PORT`** (vite dev
  server with signaling on `/sig`, default 5173 — the other suites),
  **`CDP_BASE`** (first chromium debug port, default
  9222; each browser takes the next one). The defaults collide between
  parallel worktrees/agents — shift all three before running concurrently.
  The tests check the ports themselves and fail loudly. Kill leftover
  servers by pid from `ss -tlnp`, NEVER `pkill -f` (it kills your own
  session too).
- Two headless chromiums tend to OOM on a constrained VM — if an e2e run
  dies without output ("Killed"), suspect leftover servers/zombie processes
  or memory: run `ss -tlnp` first, kill leftovers, retry.
- The CDP pattern in the tests is mandatory: spawn chromium with
  `about:blank` → find THAT target → `Page.navigate` → wait for
  `window.__elato`. Do not bind to existing targets, do not match URLs by
  substring.
- Assertions read the RENDERED DOM (`#players`, `#audioState`, `#log`,
  `#status`, `#note`), not internal objects.

## TS conventions

- Running without a build step: `node --experimental-strip-types file.ts`.
- Imports carry the `.ts` extension (`allowImportingTsExtensions`) —
  engine, host and tests use `import … from './x.ts'`.
- `esModuleInterop: true` is REQUIRED (the CJS dependency
  `qrcode-generator`).
- `strict` — the only run-time dependency is `qrcode-generator`; the server
  (`src/server/{signaling,serve}.ts`) is deliberately dependency-free (WS
  hand-rolled on `node:http`).

## What is copied, what is new

Modules copied unchanged from the POC repo (`../jam-elato`):
`src/host/engine.ts`, `stats.ts`, `dashboard.ts`, `src/phone/pad.ts`,
`phone.ts` and their unit tests. Change
them only for a serious reason (so far: `pad.activeIds()`,
`engine.activeIds()`, heartbeat/held in `phone.ts`, instrument
abstraction — `engine.ts` now takes the shared `AudioHost`, `phone.ts`
mounts instruments through `src/phone/instruments.ts`, page-level `seq`
via `io.nextSeq` for mid-jam instrument switching) — every change must
come with a test.

New (WebRTC branch): `src/server/{signaling,serve}.ts`,
`src/shared/{protocol,sig,rtc,bus}.ts`, `src/host/hub.ts`, all
e2e tests. The old WS transport (`server.ts`) does NOT exist here — it
stays in the POC repo as a reference.

## Transport invariants — breaking them brings the bugs back

- Two channels per connection: `ctrl` ordered/reliable, `events` unordered
  `maxRetransmits: 0`. `channelFor` (rtc.ts): **note off and param commit go
  on ctrl** — a lost off means a tone stuck forever, a lost commit a stale
  setting forever; note on/move and live param updates go on events
  (latency; a lost live update is corrected by the next one).
- on/off ordering across the two channels is NOT guaranteed (an off on
  ctrl can overtake an on from events): the host keeps a `lastOff`
  tombstone (compared by `seq` when present, otherwise by `t`; a tie
  favors the off). `seq` is a page-level monotonic counter (shared by
  every instrument instance — the phone can switch instruments mid-jam
  without resetting it); do not touch it without cause. `param` messages
  have the same problem and the mirror
  guard: `newerParam()` (instruments.ts), latest-wins, equal seq = stale.
- Stateful instruments (pedals, mixers) send absolute values via `param`
  messages and re-declare their whole state in `MountedInstrument.snapshot()`
  on every link-up — a silent reconnect or a host reload must restore the
  settings. The snapshot goes out only once the link's own grid is known
  (`SnapshotGate` in protocol.ts: the link's first `transport` + first
  pong) — loop phases computed on a previous host's grid are wrong.
  EXCEPTION — the `pedal`: the HOST owns its state (it is a
  shared FX chain, not one player's setting). Its phone `snapshot()`
  returns `[]` (a reconnecting phone must not overwrite host values with
  stale ones); instead the host pushes the authoritative state in the
  `pedal` message (ctrl, host → owner phone: on the owner's every link-up
  with the hello, and after every HOST-side knob turn). The phone applies
  it except for a knob the user is mid-drag on, and its own turns are
  never echoed back per event. Ownership is exclusive: the first player
  whose hello declares `pedal` owns it — the hub consults
  `confirmPedalOwner` (host/pedal.ts) BEFORE echoing `welcome`, a second
  declarer gets the default instrument and the phone HONORS that welcome
  (teardown + remount, `switchInstrument` in phone.ts); the owner's bye
  or instrument switch frees it.
- Every `hello` carries a page-level `req` counter; the hub echoes it in
  `welcome`, and the phone ignores an answer to an OLDER hello
  (`welcomeConfirmed` in protocol.ts): a pick that lands while the link-up
  hello's answer is still in flight must not be undone by the stale
  answer (player picks the shaker, the stale `pad` answer yanks them back
  to the XY pad). A welcome without a `req` (a host from before the
  field) cannot be correlated and is honored — the pedal veto must keep
  working across versions.
- Drums (`drums`): the whole looper is PHONE-LOCAL on the shared tempo
  grid (`src/host/transport.ts`, wall-clock, one BPM for the session).
  The `transport` message (host → phone on hello and on every BPM
  change) carries the whole grid: `bpm` + a `[t, step]` sample + the
  host's audio output latency (`outMs`); the phone adds its own Cristian
  offset (computed from its pings/pongs in phone.ts — EVERY ping,
  including the link-up one, must go through the same `pendingPings`
  queue, or every pong pairs with the wrong ping and the grid shifts by
  a full ping interval) and evaluates the grid at (now − offset − outMs),
  so the playhead tracks the host's AUDIBLE output, not the raw schedule.
  The phone decides everything itself — recording start at the next bar
  boundary, loop length, 16th quantization at the true touch time,
  live preview, playhead. Recording OVERDUBS and cycles: a take starts
  from the existing pattern (at its length — the bars select only sizes
  a take on an empty looper and is locked otherwise), a playing loop
  keeps playing (a held one starts at the take's bar boundary), and at
  every loop wrap the merged pattern goes to the host while recording
  continues on top; only a second REC press stops it (while still armed
  it cancels). The host learns only whole patterns:
  `drumloop` (ctrl, reliable — losing it loses the recording) with bars,
  start step (loop phase on the grid) and hits; it validates, stores and
  schedules playback on the AudioContext clock (per-tick grid→ctx
  conversion, late-grace for the transport delay). Every send of one
  take carries the SAME startStep, so the host treats the wrap sends as
  edits of the playing loop. A tap on the timeline toggles one
  note (`toggleStep`; the bass does the same with `bassloop`, one pitch
  row per key, mono; press + drag right sets the length, sent on release) and re-sends the whole loop with the SAME startStep; the host keeps its scheduler cursor for such an edit (same
  start + length) — rewinding it would replay already-scheduled hits.
  A `bye` drops the player's loop; the
  pattern survives an instrument switch through a page-level phone
  cache; the snapshot re-declares pattern + phase, so a reconnect or
  even a host reload restores the loop. Never add per-event host→phone
  looper feedback — the phone owns the timing.
- The pad's volume gate is DRAWN, not recorded: a gain curve at 64ths
  (`GATE_CELLS_PER_BAR`) the player draws above the play area; REC is
  disabled, LOOP/CLEAR/bars work like the loopers. The phone sends the
  whole curve (`gateloop`, ctrl) on the END of a stroke, on LOOP/CLEAR/a
  bars change, and in the pad's snapshot — never per pointer move. The
  host (`GateLoops` inside the pad `Engine`) puts one gain node per
  player between the pad voices and the channel and schedules the curve
  on the shared grid; off = fully open. An edit of a playing curve (same
  start + length) keeps the scheduler cursor; a new run starts at the
  current cell. A `bye` drops it (`Engine.releaseAll`).
- The pad's TONE controls (wave, range, scale, detune, resonance, attack,
  release — `src/shared/padsynth.ts`) are PLAYER-owned state, unlike the
  host-owned pedal: the phone panel sends `param` messages (`id: 'tone'`,
  live on events / commit on ctrl, exactly the pedal knob pattern) and the
  pad's snapshot re-declares the whole state on every link-up; the tone
  survives instrument switches and reloads through the phone's localStorage
  cache. The host engine keeps it per player and applies live changes to
  held voices (wave/detune/resonance and a re-pitched frequency when
  RANGE/SCALE change); attack/release shape new voices, and the release
  is read at voice kill. A `bye` drops the player's tone state. The TONE
  button swaps the gate timeline for the tone band (either/or — never
  both on screen), so the play area stays live and the player shapes the
  tone mid-play.
- The piano (`piano`) is the bass contract over chord tiles: free play
  is NoteMsg (x = chord index), the line is `chordloop` (ctrl) with
  `[step, chordIndex, lenSteps]`. The CHORD/ARP mode, pattern, rate and
  octaves are PLAYER-owned like the pad tone: one commit `param`
  (`id: 'arp'`) per pick, re-declared in the snapshot ahead of the loop.
  The host runs every arpeggio on the shared grid — a held ARP tile
  sounds its first note at once, the rest land every `rate` steps; a
  loop note in ARP mode arpeggiates over its whole length. The piano's
  TONE (`src/shared/pianosynth.ts`) is the pad tone contract under param
  id `pianotone`: live updates on events / commit on ctrl, presets in one
  commit, re-declared first in the snapshot (tone, arp, loop), cached in
  localStorage. The host keeps it per player: RATIO/BODY/WAVE/DETUNE
  re-shape held chords, the rest shape new notes, RELEASE is read at the
  release; a `bye` drops it. The TONE button swaps the timeline for the
  panel (either/or); the tiles and the ARP row stay live.
- The drums KIT (`src/shared/drumkits.ts`) is PLAYER-owned state, the
  tone pattern again: a pick sends one `param` commit (`id: 'kit'`,
  `values.kit` = index in `DRUM_KITS` — append kits, never reorder), the
  drums snapshot re-declares it on every link-up (before the drumloop),
  and it survives switches and reloads in the drums localStorage cache.
  The host keeps it per player behind `newerParam`, resolves an unknown
  index to the default kit (`kitIndex`) and voices BOTH free play and the
  player's loop with it — a switch re-voices the loop from the next
  scheduled hit, the pattern is untouched (every kit has `DRUM_COUNT`
  lanes). A `bye` drops it. `validate.ts` drops a `kit` param without a
  numeric `kit` value.
- The shaker (`shaker`) is ANALOG, not hit-based: the phone's smoothed
  motion energy rides `NoteMsg` (id `shake`, x = energy 0–1, on while
  above a floor — a still phone sends nothing, but a steady shake sends a
  ~250 ms keepalive so the host's silence decay does not kill it). The
  loop is a per-step envelope (`shakeloop`, ctrl) recorded on the phone
  exactly like the drums; the host owns only playback (a separate loop
  voice, so free shakes layer over it) plus a ~300 ms silence-decay
  safety net on the live voice.
- The ping heartbeat (150 ms) carries `held` (ids of fingers down). The
  host releases a voice unconfirmed for longer than 2 s
  (`HELD_TIMEOUT_MS`) — that is the safety net for every lost off. Pings
  also feed the watchdog: 3 s of silence = a dead peer (both ends,
  independently). A host peer that has not sent its first message is
  still negotiating: it gets the setup deadline (the phone's
  `SETUP_TIMEOUT_MS` + 3 s) instead, or the host kills setups the phone
  would still finish.
- After a connection drop the phone does NOT revive the old PC session —
  it goes through signaling again, with the same `sid` (the host dedups
  by sid in `hub.onPeer` and does NOT create a duplicate peer). The join
  carries `alive` (the phone's link is up); the hub reuses the peer only
  when `alive` AND its own ctrl is open, otherwise destroy + fresh offer —
  a phone that tore its link down before the host noticed must not wait
  for an offer that never comes. A new offer always re-links the phone
  (hello + snapshot again).
- A signaling `leave` is routing only, on BOTH ends: the hub drops the
  phone's route, the phone with a live link just re-joins signaling (an
  idle proxy may have closed the host's socket; the pong watchdog decides
  whether the link is dead). The server pings every socket (WS ping,
  `SIG_PING_MS`, default 25 s) and drops one silent for a whole interval;
  it relays only offer/answer/ice and caps a room at 32 phones.
- The host keeps its room code in `sessionStorage` (a tab reload = same
  room); a second host in the room is rejected by the server.
- Signaling protocol: the first message on a socket must be `join`; the
  internal name in `signaling.ts` is `joinRoom` (does not clash with
  `import {join} from 'node:path'`).

## Debug handles (used by e2e tests — do not remove)

- host: `window.__elato` = `{audio, instruments, dashboard, bus, hub}`
- phone: `window.__elato` = `{instrument, mounted, bus, offsetMs, helloReq,
  welcomeReq}` (the mounted instrument instance — for pad that is the
  `Pad`; helloReq/welcomeReq assert the hello↔welcome correlation),
  `window.__pongs` counter; held notes are read via `mounted.activeIds()`
