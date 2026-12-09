# AGENTS.md — jam-elato-rtc

WebRTC varijanta Jam Elata: host tab (laptop) svira, telefoni su XY padovi,
transport je P2P data kanali + bezstanjni signalizacioni server. Hub logika
živi u host tabu, NE na serveru. Izvršni plan: `PLAN-WEBRTC-IMPL.md`.

## Okruženje (ne postoji na PATH-u!)

Node i pnpm **nisu** na globalnom PATH-u — sve ide kroz nix-shell:

```sh
nix-shell shell.nix --run 'pnpm install'
nix-shell shell.nix --run 'pnpm check'    # tsc --noEmit, mora biti čisto
nix-shell shell.nix --run 'pnpm build'    # vite → dist/ (ulazi host/play/lan)
nix-shell shell.nix --run 'pnpm run dev'  # signaling (3001) + vite --host (5173)
nix-shell shell.nix --run 'pnpm start'    # signaling servira dist/ na :3001 (prod)
```

E2E testovi trebaju i `chromium` na PATH-u (nije globalno instalovan):
uzmi postojeći iz nix store-a (`ls /nix/store/*-chromium-*/bin/chromium`) i
dodaj ga PATH-u ispred `nix-shell --run`.

## Testovi

```sh
# unit (čista logika, rade iz čistog node-a):
nix-shell shell.nix --run 'node --experimental-strip-types test/engine.test.ts'
# isto: stats, tap, pad, rtc testovi

# e2e (samostalni — sami dižu signaling + vite):
nix-shell shell.nix --run 'node test/e2e-sig.mjs'   # 15 provera
nix-shell shell.nix --run 'node test/e2e-rtc.mjs'    # 26 provera (2 chromium-a)
nix-shell shell.nix --run 'node test/e2e-lan.mjs'    # 7 provera
```

- e2e zahteva da portovi **3001/5173/9222/9223 budu slobodni** — testovi
  sami to proveravaju i jasno padaju. Zaostale servere ubij po pid-u iz
  `ss -tlnp`, NIKAD `pkill -f` (ubija i sopstvenu sesiju).
- Dva headless chromium-a vole da OOM-uju na ograničenoj VM —ako e2e padne
  bez izlaza ("Killed"), slobodno portovi/zombi procesi ili memorija:
  prvo `ss -tlnp`, ubij ostatke, pokreni ponovo.
- CDP obrazac u testovima je obavezan: spawn chromium sa `about:blank` →
  naći TAJ target → `Page.navigate` → čekati `window.__elato`. Ne vezivati
  se na postojeće targete, ne filtrirati URL po substring-u.
- Assertion-i čitaju RENDEROVANI DOM (`#players`, `#audioState`, `#log`,
  `#held`), ne interne objekte.

## TS konvencije

- Pokretanje bez build koraka: `node --experimental-strip-types fajl.ts`.
- Uvozi nose ekstenziju `.ts` (`allowImportingTsExtensions`) — engine,
  host i testovi koriste `import … from './x.ts'`.
- `esModuleInterop: true` je OBAVEZAN (CJS zavisnost `qrcode-generator`).
- `strict` — jedina run-time zavisnost je `qrcode-generator`; serveri
  (`signaling.ts`) su namerno bez zavisnosti (WS ručno na `node:http`).

## Šta je kopija, šta je novo

Iz POC repoa (`../jam-elato`) nepromenjeni moduli: `src/host/engine.ts`,
`scheduler.ts`, `metronome.ts`, `tap.ts`, `stats.ts`, `dashboard.ts`,
`src/phone/pad.ts`, `phone.ts` i njihovi unit testovi. Menjaj ih samo
uz ozbiljan razlog (dosad: `pad.activeIds()`, `engine.activeIds()`,
heartbeat/held u `phone.ts`) — svaka izmena mora imati test.

Novo (WebRTC grana): `signaling.ts`, `src/shared/{protocol,sig,rtc,bus}.ts`,
`src/host/hub.ts`, `src/lan/`, svi e2e testovi. Stari WS transport
(`server.ts`) NE POSTOJI ovde — ostao je u POC repo-u kao referenca.

## Transportne invarijante — lomiti ih vraća bugove

- Dva kanala po vezi: `ctrl` ordered/reliable, `events` unordered
  `maxRetransmits: 0`. `channelFor` (rtc.ts): **note off ide na ctrl** —
  izgubljen off = ton zauvek; note on/move idu na events (latencija).
- Redosled on/off preko različitih kanala NIJE garantovan (off na ctrl
  može da prestigne on sa events-a): host vodi tombstone `lastOff`
  (poređenje po `seq` kad postoji, inače po `t`; jednakost → off dobija
  prednost). `seq` je monoton brojač u padu — ne diraj bez povoda.
- Ping heartbeat (150 ms) nosi `held` (id-ovi prstiju dole). Host pušta
  glas bez potvrde duže od 2 s (`HELD_TIMEOUT_MS`) — to je safety net za
  svaki izgubljen off. Pingovi su i watchdog podloga: 3 s tišine = mrtav
  peer (oba kraja, nezavisno).
- Telefon se posle pada veze NE obnavlja preko stare PC sesije — ide
  ponovo kroz signalizaciju, istim `sid` (host dedupuje po sid-u u
  `hub.onPeer` i NE pravi dupli peer).
- Kod sobe host pamti u `sessionStorage` (reload taba = ista soba);
  drugi host u sobi biva odbijen na serveru.
- Signalizacioni protokol: prva poruka na socketu mora biti `join`;
  interni naziv u `signaling.ts` je `joinRoom` (ne sudara se sa
  `import {join} from 'node:path'`).

## Debug ručke (koriste e2e testovi, ne uklanjati)

- host: `window.__elato` = `{engine, dashboard, bus, hub, metronome}`;
  u `#log` prva linija je revizija host koda (`REV` u host.ts)
- telefon: `window.__elato` = `{pad, bus}`, `window.__pongs` brojač,
  `#held` pokazuje držane note, `window.__lan`/`__lanTest` na `/lan`
- kad menjaš ponašanje hosta, podigni `REV` u `src/host/host.ts`
