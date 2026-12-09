# Jam Elato RTC — plan implementacije novog repozitorijuma (v0.1)

Plan za WebRTC varijantu Jam Elata kao **nov, samostalan repozitorijum**,
napisan posle referentne implementacije u POC repou: arhitektura i svi
protokoli su ovde fiksirani, a greške nađene u referenci su već ugrađene
kao obavezna rešenja (§7) da se ne ponove. `PLAN-WEBRTC.md` iz POC repa
ostaje izvor za motivaciju i budžete kašnjenja; ovde je izvršni plan.

Cilj: iste faze 0–3 — transport bez Node hub-a na žurki (statika +
signalizacija na internetu, poruke P2P preko lokalnog WiFi-ja), sa
`/host` + `/play` stranicama, instrumentacijom i LAN test alatom.

## 0. Šta se nosi iz POC repa, šta se piše iznova

Iz POC repa se **kopiraju nepromenjeni moduli** (to je poenta: WebRTC grana
menja samo transport):

- `src/host/engine.ts`, `scheduler.ts`, `metronome.ts`, `tap.ts`,
  `stats.ts` — audio motor + čista logika, sa svojim testovima
  (`engine.test.ts`, `stats.test.ts`, `tap.test.ts`, `pad.test.ts`)
- `src/phone/pad.ts` — XY pad, `phone.ts` — telefon (TODO: samo hash sobe,
  v. §3.4 — `phone.ts` se NE DIRA, sobu čita bus iz `location.hash`)
- `src/host/dashboard.ts` — dashboard (dopuna: opciona rtc linija, §3.5)
- `host.html` / `play.html` (dopune: sekcija sobe sa QR na hostu)
- `shell.nix` (nodejs_22 + pnpm), `tsconfig.json`, `dev.mjs` (logika
  spawner-a, portovi se menjaju)

Iznova se pišu: signalizacioni server, P2P sloj, bus, host hub, lan alat,
svi e2e testovi. Ništa od starog WS transporta se ne nosi — `server.ts` i
stari WS `bus.ts` ostaju u POC repu kao referenca.

## 1. Struktura novog repozitorijuma

```
jam-elato-rtc/
├── package.json            start→signaling, dev→dev.mjs, check→tsc, build→vite
├── tsconfig.json           strict + esModuleInterop (v. §7.7)
├── vite.config.ts          proxy /sig→ws://localhost:3001; ulazi host/play/lan
├── shell.nix               nodejs_22 + pnpm
├── signaling.ts            signalizacioni server + statika dist/ (port 3001)
├── src/
│   ├── shared/
│   │   ├── protocol.ts     poruke aplikacije (hello/note/ping/pong/welcome/bye)
│   │   ├── sig.ts          SigClient (WS ka /sig, auto-reconnect 2 s)
│   │   ├── rtc.ts         kanali ctrl/events, PC bez STUN, sessionId, IceQueue
│   │   └── bus.ts         isti API kao POC WS bus; PhoneBus (telefon)
│   ├── host/
│   │   ├── hub.ts          HostBus: hub logika iz server.ts preseljena u tab
│   │   ├── host.ts         povezivanje: hub + dashboard + engine + QR
│   │   └── …(kopije: engine, scheduler, metronome, stats, tap, dashboard)
│   ├── phone/              …(kopije: phone, pad)
│   └── lan/
│       └── lan.ts          merni alat (faza 0)
├── host.html  play.html  lan.html
└── test/
    ├── engine.test.ts stats.test.ts tap.test.ts pad.test.ts   (kopije)
    ├── e2e-sig.mjs     signalizacija (samostalan)
    ├── e2e-rtc.mjs     pun transport e2e (samostalan)
    ├── e2e-lan.mjs     lan alat e2e (samostalan)
    └── cdp*.mjs        ručne CDP alatke za desktop proveru
```

Jedina zavisnost van dev alata: `qrcode-generator` (MIT, 0 zavisnosti) —
QR na host tabu. Serveri ostaju bez zavisnosti (WS ručno na `node:http`,
kao u POC `server.ts`).

## 2. Signalizacioni server — specifikacija (faza 1)

`signaling.ts`: bez stanja, jedna struktura `sobe → skup soketa`; HTTP
statika iz `dist/` na portu 3001, WS upgrade na `/sig`. WS podskup RFC
6455 se kopira iz POC `server.ts` (probatna implementacija), sa jednom
izmene: interni `join` se zove `joinRoom` (§7.8).

Poruke (JSON, po soketu: prva poruka MORA biti `join`):

```
klijent → server
  {"type":"join","room":"AB12","role":"host"|"phone","sid":"<uuid>"}
  {"type":"offer","to":"<id>","sdp":…}   {"type":"answer","to":"host","sdp":…}
  {"type":"ice","to":"<id>","candidate":…}
  {"type":"leave"}
server → klijent
  {"type":"joined","room":…,"id":"host"|"s1","s2"…}
  {"type":"peer","id":"s1","sid":…}                      (samo hostu)
  {"type":"offer","from":"host","sdp":…} / answer/ice sa "from"
  {"type":"leave","id":"s1","sid":…} | {"type":"leave","id":"host"}
  {"type":"error","reason":"…"}
```

Pravila:
- kod sobe 4–6 znakova `[A-Z0-9]`, normalizuje se na velika; neispravan →
  `error` + zatvaranje
- **drugi host u sobi → `{"type":"error","reason":"soba X već ima hosta"}`
  + zatvaranje; soba i prvi host ostaju netaknuti**
- telefon može da uđe pre hosta — kad host dođe, dobija `peer` za sve
  koji čekaju
- pad hosta → svim telefonima `leave{id:"host"}`, soba se briše; pad
  telefona → hostu `leave` sa sid-om; soba nestaje kad se isprazni
- host adresira telefone po sobnom id-u; telefoni uvek šalju na `to:"host"`
- `sid` je trajni id telefona po učitavanju stranice (§3.3 dedup)

**Prihvatni test:** `test/e2e-sig.mjs` — join, rutiranje offer/answer/ice
u oba smera, `peer` sa sid-om, odbijanje drugog hosta, `leave` na pad
telefona i hosta, nova soba sa istim kodom posle raspada, neispravan kod.
Sve poruke assertuju se na tačan `from`/`to` sadržaj. (Referenca: 15/15.)

## 3. Klijent — specifikacija (faza 2 i 3)

### 3.1 `src/shared/rtc.ts` — P2P sloj

- `newPeerConnection()`: `RTCPeerConnection({ iceServers: [] })` — **bez
  STUN/TURN** (plan: mDNS host kandidati; STUN fallback tek ako faza 0
  padne na realnoj mreži)
- dva kanala po vezi:
  - `ctrl` — ordered + reliable (default): hello/welcome, ping/pong, state
  - `events` — `createDataChannel('events', { ordered: false,
    maxRetransmits: 0 })`: note (i budući pad/step). Razlog: retransmisija
    i head-of-line blocking su ubica latencije
- `channelFor(type)`: `note → events`, sve ostalo `ctrl`
- `sessionId()`: `crypto.randomUUID()` po učitavanju stranice
- `trySend(ch, msg)`: šalje samo ako je kanal `open` (utišano, kao stari WS
  bus kad veza nije gore)
- `IceQueue`: bafer kandidata koji stignu pre `setRemoteDescription`;
  `flushTo(pc)` posle, `add` posle primene

### 3.2 `src/shared/sig.ts` — SigClient

WS na `(location.protocol === 'https:' ? 'wss:' : 'ws:') + location.host +
'/sig'`; auto-reconnect na 2 s; `onOpen` hook (tu se šalje `join`);
`reconnect()` (zatvara socket → close → retry petlja); poruke JSON.

### 3.3 `bus.ts` + `hub.ts` — API i dve strane

**API ugovor (isti kao POC WS bus, da `phone.ts` ostane netaknut):**

```ts
new Bus(isHost: boolean, onMessage: (AnyMsg) => void, onStatus: (up: boolean) => void)
bus.onOpen = () => {}        // telefon ovde šalje hello + prvi ping
bus.connect(); bus.send(msg); bus.close()
```

**PhoneBus (u `bus.ts`):**
- soba iz `decodeURIComponent(location.hash.slice(1)).trim().toUpperCase()`;
  nema koda → `onStatus(false)` + retry na 2 s (re-čita hash)
- `connect()` → SigClient → `join{room, role:'phone', sid}`; čeka offer;
  offer → PC → `setRemoteDescription` → answer → `localDescription` →
  `answer{to:'host'}` → flush IceQueue
- `ondatachannel` po labelu (`ctrl`/`events`); **oba kanala moraju biti
  `open` pre `onStatus(true)` + `onOpen`** (trka: §7.4)
- send: `channelFor(type)` bira kanal
- pad veze: `ctrl` channel close ili PC `connectionState === 'failed'`
  ili **watchdog: 3 s bez ijedne poruke na ctrl** (telefon kuca ping na
  150 ms) → teardown PC-a, `onStatus(false)`, ponovo kroz signalizaciju
  (NOVI socket/offer — **PC se ne obnavlja**, plan faza 2); sid ostaje isti
- `leave{id:'host'}` → teardown; `error` → `onStatus(false)`, retry
- pad samo signalizacije dok P2P živi → status se NE dira; tihi rejoin
  istim sid-om (host dedupuje)

**HostBus (u `src/host/hub.ts`):**
- generiše kod sobe (4 znaka iz `ABCDEFGHJKMNPQRSTUVWXYZ23456789`),
  izlaže `roomCode` i `joinUrl` (→ QR na `host.ts`)
- na `peer{id, sid}`:
  - postoji živi peer sa tim sid-om → samo se preusmeri `sigId` rutiranje
    (dedup — tihi signalizacioni reconnect NE pravi dupli peer)
  - inače novi peer: `playerId = "p" + ++brojač`, PC + oba kanala,
    `createOffer` → `setLocalDescription` → `offer{to:sigId}`; ICE
    kandidati na `ice{to:sigId}`
- poruke sa telefona (bilo koji kanal): `lastSeen = now`, hello →
  `welcome{playerId}` na ctrl, sve se prosleđuje hostu sa ubačenim
  `playerId` (format iz `protocol.ts`: `ToHostMsg`)
- `send(msg)`: sa `playerId` → tom peeru na ctrl; inače broadcast
- bye hostu (kao što je POC server slao): ctrl/events close,
  `iceConnectionState failed/closed`, **watchdog 3 s bez poruka**
  → `onMessage({type:'bye', playerId})` + `pc.close()` + počisti mape
- status: `signalizacija živi ILI bar jedan peer živi` (pad signalizacije
  ne ubija svirku — plan "rizici")
- **faza 3:** `setInterval` 1 Hz po peeru `pc.getStats()` → keš
  `{rttMs, sent, received, ice}`; `stats(playerId)` čita dashboard.
  RTT iz `candidate-pair` (`selected === true` ili
  `state === 'succeeded' && nominated`), `currentRoundTripTime * 1000`;
  brojači iz `data-channel` statova po labelu. NAPOMENA: SCTP **nema
  `packetsLost` u getStats()** — gubitak na unreliable kanalu se meri
  aplikativno u lan alatu (poslato − primljeno)

### 3.4 Stranice

- `play.html` + `phone.ts` + `pad.ts`: **nepromenjeni** iz POC (soba ide
  kroz `#KOD` u URL-u; QR/host link je daje)
- `host.html` + `host.ts`: dodaje sekciju "Soba": veliki kod, join URL,
  QR (`qrcode-generator`: `qrcode(0,'M')`, `addData(joinUrl)`, `make()`,
  `createSvgTag({cellSize:4, margin:1, scalable:true})`); hub logovi idu u
  postojeći `#log`; `__elato` ručka za testove: `{engine, dashboard, bus,
  hub, metronome}`; dashboard dobija opcioni 4. arg
  `getRtcLine(id) => string | null` (renderuje `rtc: ice X · rtt Y ms ·
  poruke A↑/B↓` u redu igrača)
- `protocol.ts`: kopija POC + `WelcomeMsg {type:'welcome', playerId}`;
  `HostMsg = PongMsg | WelcomeMsg`

### 3.5 Dev/prod okruženje

- vite: `/sig` proxy na `ws://localhost:3001`; build ulazi
  `{host: 'host.html', play: 'play.html', lan: 'lan.html'}`
- `dev.mjs`: diže `signaling.ts` (3001) + vite `--host` (5173, da telefoni
  sa WiFi-a mogu) sa prefixima u logu
- `package.json`: `start` → signaling (servira dist/ + /sig — prod
  topologija: sve iza istog porekla, u produkciji ispred TLS reverse
  proxy-ja, `wss` obavezno), `dev`, `build`, `check` (tsc --noEmit)

## 4. Lan alat — specifikacija (faza 0)

`lan.html` + `src/lan/lan.ts`: samostalna stranica (ne dira bus), isti
SigClient i isti rtc helperi. URL parametri za ručno merenje i e2e:
`?role=host|phone&room=CODE&channel=ctrl|events&rate=50&duration=5&autostart=1`.

- host: čeka telefone, pravi PC + kanale, **echo svakog `lanping` NA
  ISTOM KANALU kao `{ ...msg, type: 'lanpong' }`** (§7.1), loguje sve ICE
  kandidate (`tip adresa:port (protokol)` — traže se `*.local` mDNS)
- telefon: na offer → answer; **merenje starta tek kad je IZABRANI kanal
  `open`** (ne na `connected`, §7.4): ping `{type:'lanping', t:
  performance.now()}` na rate/s kroz duration s; RTT = `performance.now()
  − t` po `lanpong`-u
- rezultat + `window.__lan` ručka: `{channel, sent, received, loss,
  rtts[], candidates[], hostPings}`
- prikaz: poslato/primljeno/izgubljeno + rtt min/med/p95/max

**Prihvatni test:** `test/e2e-lan.mjs` — events pa ctrl kanal, 50 ping/s,
5 s: `sent > 100`, gubitak < 5% (events) / 0 (ctrl), mediana rtt < 50 ms
na loopback-u, kandidati sadrže `ICE host` i NE sadrže `srflx|relay`.

## 5. Redosled izrade (milestoni sa prihvatnim kriterijumima)

**M0 — skelet.** Prazan repo, kopija modula (§0), konfiguracije, prazne
stranice koje se grade. ✔️: `pnpm check` čisto, `pnpm build` pravi dist,
kopirani unit testovi prolaze (`node --experimental-strip-types
test/*.test.ts` ili runner iz POC repa).

**M1 — signalizacija.** `signaling.ts` + `test/e2e-sig.mjs` (§2).
✔️: e2e-sig 15/15 ekvivalent.

**M2 — P2P + transport swap.** `rtc.ts`, `sig.ts`, `bus.ts`, `hub.ts`,
host UI (kod + QR), `protocol.ts` dopuna, vite/dev/package wiring (§3).
✔️: `test/e2e-rtc.mjs` (§6) potpuno zelen.

**M3 — instrumentacija (faza 3).** getStats polling u hubu + rtc linija
u dashboardu (u M2 delu, ali se prihvata tek sa e2e-rtc rtc linija
assertom). ✔️: dashboard pokazuje rtt/ofset/delay/rtc liniju; brojke iz
e2e-rtc izveštaja.

**M4 — lan alat (faza 0, loopback deo).** §4 + `test/e2e-lan.mjs`.
✔️: e2e-lan zelen (echo/gubitak/rtt/kandidati).

**M5 — otvrdnjivanje.** reconnect proba (ubiti signalizacioni WS telefonu
dok P2P živi → host NE pravi dupli peer; PC pad → telefon re-signališe),
watchdog putevi, cleanup ručnih alata, README. ✔️: cela regresija zelen +
ručna desktop provera (screenshot) na VM desktopu.

**M6 — faza 0 na pravoj mreži (zahteva hardver).** Dva uređaja na ciljnoj
WiFi mreži žurke, `/lan` na oba, kanal po kanal; upisati brojke (rtt
min/med/p95 po kanalu, gubitak na events, mDNS kandidati da/ne, client
isolation provera) u `PLAN-WEBRTC.md` faza 0 i izvući go/no-go presudu.
Ako multicast/mDNS ne prolazi → javni STUN fallback ide u plan; ako ni to
→ grana se zaustavlja (TURN je van dometa po nameri).

Faza 4 (tap-test poređenje WS vs P2P na istim telefonima) i faza 5
(produkcijski hosting na mojaapp.com) su van ovog dokumenta.

## 6. E2E testovi — obavezni obrasci

- **samostalni**: svaki e2e sam diže `signaling.ts` + vite i **proverava
  da su portovi 3001/5173/9222/9223 slobodni** pre starta (jasno FAIL ako
  nisu — zaostali serveri su bili glavni izvor lažnih simptoma)
- **CDP obrazac (jedini pouzdani)**: spawn chromium sa `about:blank` →
  naći taj target → `Page.navigate(url)` → čekati `location.href === url`
  i `typeof window.__elato === 'object'` pre bilo kakvih assert-ova.
  NE povezivati se na već postojeće targete — u ovom okruženju vraćaju
  zastarele kontekste (eval u about:blank i pored ispravnog URL-a)
- **assertion-i čitaju renderovan DOM** hosta (`#players`, `#audioState`)
  — ono što korisnik vidi; telefon preko `window.__pongs` i `#log`
- `e2e-rtc.mjs` pokriva (referenca prolaska: 13/13): kod sobe 4 znaka,
  join URL sa `#KOD`, QR svg, `p1 — Mika` u dashboardu, welcome u logu
  telefona, one-way delay `n>5`, `rtt: N ms, ofset: …` u redu igrača,
  pongs ≥ 1 na telefonu, rtc linija `ice connected`, `aktivni glasovi: 1`
  na touchStart / `: 0` na touchEnd, `(još niko)` posle ubijanja telefona
- brojke iz referentnog prolaska (loopback, za poređenje pri M3): rtt
  ~1 ms, ofset 0–30 ms, one-way delay med 0.0 ms / p95 ≤ 1 ms, poruke
  71↑/71↓, 205 pongs za ~30 s

## 7. Počasti iz referentne implementacije (obavezni izbegnuti obrasci)

1. **Echo mora da promeni tip poruke** — odgovor na `lanping` je
   `{...msg, type:'lanpong'}`; vraćanje iste poruke pravi beskonačnu
   ping-pong petlju između strana i `received = 0`.
2. **Ne vezivati handlere kanala pre nego što postoje** — na strani koja
   prima offer, kanali stižu tek kroz `ondatachannel`; `ctrl/events`
   handleri se kaču tamo. Dereferenciranje null kanala unutar WS/CDP
   handlera pada TIHO (nema loga, poruka se proguta).
3. **ICE adresiranje**: offerer (host) šalje kandidate na `to: <sigId
   telefona>`; answerer (telefon) na `to:"host"`. Konkretna inversija u
   referenci: `to: offer ? 'host' : peerSigId` — pogrešno za oba slučaja.
4. **`connectionState: 'connected'` može stići pre nego što kanali
   otvore** — merenje/echo starta iz `channel.onopen`, ne iz connected
   event-a.
5. **`join` kao ime funkcije u node TS fajlu se sudara sa
   `import {join} from 'node:path'`** (type-strip ne preimenuje) —
   interno ime `joinRoom`.
6. **CDP filter po URL substring-u**: `localhost` sadrži `"host"` —
   filtrira se po `new URL(t.url).pathname`, ne po substring-u.
7. **CJS zavisnosti** (`qrcode-generator`) traže `"esModuleInterop":
   true` u tsconfig-u, inače default import ne prolazi.
8. **Dugi procesi ne smeju kroz bash `&`** (timeout ih ubija) —
   `process.start`/ekvivalent; e2e testovi imaju port-free preflight (§6).
9. **`pnpm pkill -f` u razvojnoj petlji ubija i svoju sesiju** — ubijati
   po tačnom imenu procesa (`pkill -x chromium`) ili po pid-u iz `ss -tlnp`.
10. **getStats `data-channel` statovi nemaju `packetsLost`** (SCTP) —
    gubitak samo aplikativno (lan alat), dashboard prikazuje rtt + brojače.

## 8. Referentne brojke za poređenje (loopback, node 22 / chromium 155)

| Merenje | Vrednost |
|---|---|
| getStats rtt (candidate-pair) | ~1.0 ms |
| Cristianov ofset (izmeren) | 0–30 ms (iste mašine: ~0) |
| one-way delay med / p95 | 0.0 ms / ≤1 ms |
| ping/pong protok (150 ms interval) | ~200 poruka / 30 s |
| ICE kandidati bez STUN | samo `host` (mDNS `*.local`), nema `srflx`/`relay` |

## 9. Rizici (nasleđeno + iz rada)

- mDNS multicast na routeru žurke — jedina stvar koja može da ubije P2P
  bez TURN-a; proverava se u M6, fallback javni STUN (samo discovery).
- Client isolation na WiFi — ubija svaki P2P; proveriti na pravoj mreži.
- iOS Safari i `maxRetransmits: 0` — proveriti u M6; kompromis
  `ordered:false` sa retransmisijama.
- iOS suspend taba — heartbeat (ping na 150 ms) drži radio budnim; kad
  padne, reconnect ide kroz signalizaciju (~2 s, cena varijante).
- Signalizacija je SPOF na internetu — novi telefoni ne mogu da se
  prijave dok je dole, ali postojeće P2P veze žive (namerno prihvatljivo).
