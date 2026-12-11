---
name: add-instrument
description: Load when adding or changing an "instrument" in Jam Elato — a phone-side controller plus a host-side sound engine (the XY pad is the reference implementation). Gives the exact recipe: shared id, protocol, phone registry, host engine registry, tests, and the WebRTC rules an instrument must not break.
---

# Add a new instrument

An instrument = one `InstrumentId` shared by both ends:

- **phone**: pure logic class (no DOM — testable from plain node) + a `mount()` that wires pointer events and returns the instance plus a `destroy()` teardown, registered in `src/phone/instruments.ts`
- **host**: an `InstrumentEngine` (sound, one voice per note id), registered in `src/host/instruments.ts`
- **glue**: the phone declares the id in `hello`; the hub echoes it in `welcome`; `src/host/host.ts` routes every note/bye/held action of that player to the matching engine

The transport (channels, heartbeat, watchdog, reconnect) is instrument-agnostic and lives in `src/shared/` + `src/host/hub.ts` — an instrument never touches it. Read the **WebRTC rules** section below before designing message flow; breaking them brings back stuck tones.

Reference implementation: `pad` (`src/phone/pad.ts` + the `padInstrument` entry in `src/phone/instruments.ts`, `src/host/engine.ts` + its registration in `src/host/instruments.ts`).

## Recipe

1. **Shared id** — `src/shared/instruments.ts`: add the id to the `InstrumentId` union and `INSTRUMENT_IDS`. Both ends must change in the same commit; an unknown id falls back to `DEFAULT_INSTRUMENT`, never drops the player.
2. **Phone logic** — `src/phone/<name>.ts`: a class in the `Pad` style — no DOM, takes an `InstrumentIO`-shaped object (`send`, optional `vibrate`, `now`, `nextSeq`), emits `NoteMsg`s, exposes `activeIds()`. Take `seq` from `io.nextSeq?.()` (fall back to an internal counter) — the counter is page-level and shared across instrument switches, never per instance. Unit-test it from plain node (`test/<name>.test.ts`, copy the harness style from `test/pad.test.ts`).
3. **Phone mount** — `src/phone/instruments.ts`: add a `PhoneInstrument` entry (id + `mount(root, io)`, returns a `MountedHandle` — the live instance whose `activeIds()` feeds the heartbeat, plus `destroy()` that removes every DOM listener `mount` added) and register it in `phoneInstruments`. `Record<InstrumentId, PhoneInstrument>` makes the compiler demand the entry once the union grows. Also add the display name to `INSTRUMENT_LABELS` (`src/shared/instruments.ts`) — the phone's instrument picker and the host dashboard render it.
4. **Host engine** — implement `InstrumentEngine` (`src/host/instruments.ts`): `noteOn/noteMove/noteOff`, `releaseAll(playerId?)`, `hasVoice`, `activeIds`, `activeVoiceCount`. Connect audio nodes to `audio.output` from the shared `AudioHost` (`src/host/audio.ts`) — never straight to the destination. Register it in `createInstruments`.
5. **Protocol** — `NoteMsg` (`src/shared/protocol.ts`) carries `id`, `on`, `x?`, `y?`, `t`, `seq`. Reuse these fields for XY-like instruments; add new optional fields only if the sound genuinely needs them. Keep `seq` on every note-carrying message. Stateful instruments use `ParamMsg` instead — see the next section.
6. **Tests & checks** — everything goes through nix-shell (see AGENTS.md, commands are NOT on the global PATH):
   - `nix-shell shell.nix --run 'pnpm check'`
   - unit: `node --experimental-strip-types test/<name>.test.ts` — note: node strip-only mode forbids TypeScript parameter properties (`constructor(private x)`) in any node-imported file; declare fields explicitly
   - e2e if the transport path changed: `node scripts/e2e-all.mjs e2e-rtc` (chromium from the PATH, nix-store fallback; port 5173/9222+ free, or shift them with `HTTP_PORT`/`CDP_BASE` — check `ss -tlnp` first, kill leftovers by pid, never `pkill -f`); add an `e2e-<name>.mjs` suite for the instrument's own flow
7. Update the layout list in AGENTS.md if you added files.

Optional polish: let the host hand out per-instrument join URLs — `?instrument=` in the URL preselects the phone's instrument and skips the picker (`urlInstrument()` in `phone.ts`). The dashboard already shows each player's instrument next to their name, and the phone's card picker lists everything in `phoneInstruments` automatically.

## Stateful instruments (pedals, mixers, effects)

Two shapes of instrument exist:

- **note-driven** (pad, drum pads, bass keys): touches start/modify/stop voices. Everything below the recipe applies.
- **stateful** (a pedal board, a mixer): the player sets absolute values that outlive the gesture. Use `param` messages, not notes:

  - `ParamMsg { type: 'param', id, values: Record<string, number>, t, seq?, commit? }` — `id` is the parameter path (e.g. `reverb`), `values` are named numeric fields (`wet`, `decay`, ...). Latest-wins, no on/off pairing.
  - **Channel split**: live updates (`commit` unset) go on `events` — a lost one is corrected by the next move; the **commit** (`commit: true`, end of gesture) goes on `ctrl` — a lost final value means a stale setting forever. Send live updates during the drag, then a commit with the final value.
  - Same monotonic `seq` counter as notes: the host orders a late move against an already-arrived commit with `newerParam()` (`src/host/instruments.ts`) and drops the stale one. **`snapshot()` must generate fresh `seq` values** — a cached old message is dropped as a duplicate.
  - `InstrumentEngine.setParam(playerId, msg)` is optional — implement it to receive already-ordered updates; return `[]` from `activeIds()` (no voices → nothing for the held watchdog to release) and make `releaseAll` a no-op.
  - **State survives reconnects via `snapshot()`**: `MountedInstrument.snapshot()` returns the full current state as commit messages; `phone.ts` re-sends it on every link-up (hello + first ping + snapshot), so a silent reconnect or a host reload restores the settings instead of leaving stale values.

- **tempo-bound loopers (drums)**: if the instrument records bars and loops them, keep ALL timing on the phone — no per-event host feedback. The phone reconstructs the shared tempo grid from the `transport` broadcast (`bpm` + a `[t, step]` wall-clock sample) plus its own Cristian offset (from its pings/pongs), drives the whole UI locally (instant feedback, true-touch-time quantization) and sends only whole patterns (at every loop wrap while recording — takes overdub and cycle until REC stops them — and on the stop) in a dedicated `ctrl` message (`DrumLoopMsg`) that the host validates and schedules on the AudioContext clock (`InstrumentEngine.setLoop`). Reference: `src/phone/drums.ts` + `src/host/drums.ts` + `src/host/transport.ts`. Never stream state back per event — the round trips bring the latency back.

An FX engine that processes other players' audio (reverb over everything) does not own voices — it inserts itself into the shared chain with `AudioHost.insertFx(input, output)` (`src/host/audio.ts`):

- `input` receives everything instrument engines play, your chain's `output` node feeds the master chain.
- Call it **lazily** (from the first note/param, after `audio.ensure()`), never from the constructor — the AudioContext does not exist yet.
- Dry/wet and bypass live inside your chain: bypass = unity dry path (wet gain to 0), no re-wiring needed.
- One insert at a time — a later `insertFx` call replaces the previous chain. An engine that needs several effects builds them inside its own chain.

## WebRTC rules an instrument must not break

These come from real, reproduced bugs — the e2e suite (`test/e2e-rtc.mjs`) asserts every one of them:

- **Two channels, routed by `channelFor` (`src/shared/rtc.ts`)**: note on/move → `events` (unordered, `maxRetransmits: 0` — latency over completeness); note off → `ctrl` (ordered/reliable — a lost off is a tone stuck forever); everything else → `ctrl`. Always send via `bus.send` — never touch a channel directly. New message types land on `ctrl` by default: safe, but latency-sensitive messages need an explicit `channelFor` rule (and a `test/rtc.test.ts` case).
- **`seq` is monotonic per page load** (`++seqCounter` in the instrument logic, on every on/move/off). The host uses it to order an off against a late on when the clock lies (fast taps share a ms, NTP can jump back). Never reset it mid-session.
- **Off/on race across channels is real**: an off on `ctrl` can overtake its on from `events`. The host guards it with the `lastOff` tombstone in `host.ts` (seq comparison, tie favors the off — a hole in the sound beats a stuck tone). Your engine gets only already-guarded calls; do not re-implement ordering.
- **Held heartbeat contract**: the phone's ping (every 150 ms) carries `activeIds()` of fingers still down. Whatever `noteOn` started must appear in `activeIds()` until its `off` — otherwise the host releases it after `HELD_TIMEOUT_MS` (2 s). `activeIds()` lying in the other direction (id never reported down) also self-heals — but that means an audible 2 s stuck tone first, so keep it exact.
- **Every voice must be reachable by `activeIds(playerId)` and killable by `releaseAll(playerId)`** — the heartbeat watchdog and `bye` (phone drop) rely on both.
- **Reconnects are silent**: after a signaling-only drop the phone re-joins with the same `sid` and the host keeps the existing peer; a dead link is replaced by a fresh offer and the phone re-sends `hello` + `snapshot()`. Your instrument must tolerate duplicate `hello`s and notes that arrive during the ~1–2 s gap.
- **Unknown instrument id → default, never drop**: `isInstrumentId` guards both the hub's `welcome` echo and the host's routing.
- **The player can switch instruments mid-jam** (the card picker in `phone.ts`, reopened by the header's back button): the phone releases every held note (`offs` still routed to the OLD engine), then re-sends `hello` (the host re-routes the player), then sends the new instrument's `snapshot()`. All three ride the ordered `ctrl` channel, so the ordering holds. A `destroy()` that misses a listener means double note-ons and ghost offs from the discarded instance; a per-instance `seq` reset means the host's `lastOff` tombstone drops the new instrument's notes as stale — hence the page-level `io.nextSeq`.

For the full transport invariants (signaling protocol, watchdog, room/sessionStorage rules, CDP test pattern) see AGENTS.md and the `webrtc-invariants` skill.
