# Jam Elato RTC

WebRTC varijanta Jam Elata — muzička igra za žurku: host tab (laptop)
svira sinti, telefoni su XY padovi, a transport ide **P2P preko lokalnog
WiFi-ja** (WebRTC data kanali), bez Node hub-a na žurki. Signalizacija je
mali bezstanjni server na internetu; po uspostavi veze server više ne vidi
saobraćaj.

Plan i arhitektura: `PLAN-WEBRTC-IMPL.md` (izvršni plan), motivacija i
budžeti kašnjenja: `PLAN-WEBRTC.md` u POC repu (`../jam-elato`).

## Topologija

- `signaling.ts` — signalizacija + statika iz `dist/` na portu 3001
  (prod: sve iza istog porekla, ispred TLS reverse proxy-ja, `wss`)
- dva data kanala po vezi: `ctrl` (ordered/reliable — hello/welcome,
  ping/pong) i `events` (unordered, `maxRetransmits: 0` — note)
- bez STUN/TURN (mDNS `*.local` host kandidati); javni STUN je samo
  fallback ako faza 0 na pravoj mreži padne
- hub logika živi u host tabu (`src/host/hub.ts`), ne na serveru

## Razvoj

```
nix-shell            # nodejs_22 + pnpm
pnpm install
pnpm run dev         # signalizacija (3001) + vite --host (5173)
```

Telefon na istoj mreži: skenira QR sa host taba (`/play#KOD`) ili otvori
`http://<host-ip>:5173/play#KOD`.

## Produkcija

```
pnpm build           # dist/ (ulazi: host, play, lan)
pnpm start           # signaling.ts servira dist/ + /sig na :3001
```

## Testovi

```
node --experimental-strip-types test/engine.test.ts   # (i stats, tap, pad)
node test/e2e-sig.mjs    # signalizacioni protokol (15 provera)
node test/e2e-rtc.mjs    # pun transport kroz 2 headless Chromium-a (17)
node test/e2e-lan.mjs    # lan alat: rtt/gubitak po kanalu + ICE kandidati (7)
```

Portovi 3001/5173/9222/9223 moraju biti slobodni — e2e testovi to
provere i jasno padaju ako nisu. `test/cdp*.mjs` su ručne CDP alatke.

## Struktura

- `src/shared/` — `protocol.ts` (poruke), `sig.ts` (signalizacioni
  klijent), `rtc.ts` (kanali, IceQueue), `bus.ts` (PhoneBus + HostBus
  fasada)
- `src/host/` — `hub.ts` (peerovi, dedup po sid, watchdog, getStats),
  `host.ts` (motor + dashboard + QR), audio motor iz POC-a
- `src/phone/` — telefon i XY pad (nepromenjeni iz POC-a; soba ide iz
  `#KOD` u URL-u)
- `src/lan/` — merni alat (faza 0): `?role=host|phone&room=…&channel=…`

## Faza 0 na pravoj mreži (M6)

Dva uređaja na ciljnoj WiFi mreži žurke, `/lan` na oba, kanal po kanal.
Traži se: rtt med < 50 ms, mali gubitak na `events`, kandidati `host`
(mDNS) bez `srflx`/`relay`. Brojke idu u `PLAN-WEBRTC.md` (faza 0) i iz
njih se vadi go/no-go presuda.
