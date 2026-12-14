# Changelog

## Nevydáno

- README: sekce nasazení podle skutečného produkčního serveru (adresář, kontejner, `proxy_network` bez portu, postup update s návratem).

## v6 — 2026-12-14 · revize, bezpečnost a velká vylepšení

### ✨ Novinky ve hře
- **Denní mise**: stejná stanice pro všechny posádky v daný den a vlastní denní žebříček (záložky Celkový / Denní mise).
- **Nastavení a ovládání** (menu i pauza): citlivost myši, invertovaná osa Y, FOV, hlasitost, jas, kvalita a **přemapování kláves**; vše se pamatuje.
- **Vylepšení mezi sektory**: pancíř (+20 max. HP), zásobování (+50 % munice), věžička (+1 sada, +10 s); nepoužité sady se přenáší.
- **Kombo** až ×2 body a **bonus za sektor bez zranění**; **statistiky** po sektoru i na konci běhu (čas, zabití podle typu, přesnost, příčina smrti).
- **Briefing sektoru** při načítání (hrozby, boss, zbraň, komora, kyslík) a skutečný průběh načítání.
- HUD: lišta zbraní 1/2/3 s municí, přehřátí pulzní pušky, značka zásahu, indikátor směru zásahu, pulzující varování a tep při nízkém HP, fronta hlášek s prioritou.
- Radar rozlišený i tvarem, jednorázové nápovědy pro nové hráče, celá obrazovka (`F`).
- Nepřátelé obcházejí rohy po navigačním grafu a neslévají se do shluků; bossové pod 50 % HP zuří; hlasitá palba přiláká posily; elity mohou upustit zásoby.
- Po uložení skóre pořadí („Jsi 4.“), zvýraznění vlastního záznamu, ★ u vítězných běhů a české oddělovače tisíců.
- Česká chybová stránka 404/500.

### ⚖️ Balanc
- Pulzní puška se přehřívá (~12 výstřelů v řadě), brokovnice 26 poškození na broky, plamenomet 6 + hoření 10/s.
- Prázdná speciální zbraň automaticky přepne na pulzní pušku.

### 🔒 Bezpečnost
- Skóre musí nést podepsaný token běhu (`POST /api/runs`); server kontroluje věrohodnost (čas, strop na sektor, vítězství jen v sektoru 9) a každý běh jde uložit jen jednou.
- Bezpečnostní hlavičky na všech odpovědích: CSP s nonce pro importmap (bez `unsafe-inline`/`unsafe-eval`), `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, COOP.
- HTMX s vypnutým `allowEval`, `allowScriptTags` a vkládáním inline stylů.
- `POST /api/scores`: limit těla 1 KiB, rate limit `SCORE_RATE_LIMIT` (výchozí 10/min z IP), striktní typy a odmítnutí neviditelných/bidi znaků ve jméně, NFC normalizace.
- OpenAPI (`/api/docs`, `/openapi.json`) jen při `DEV_MODE=true`.
- Testovací API `window.__game` (godmode, přeskok levelu) jen se serverovým `ENABLE_TEST_API=true`, ne v produkci.
- Aktualizované vývojové npm závislosti (vitest/vite) bez známých zranitelností.

### ✨ Menší novinky
- `GET /health` s kontrolou databáze; healthcheck v Dockerfile i compose.
- Pauza s nastavením jasu (živý náhled), vypnutím zvuku a „Vzdát misi a uložit skóre“.
- Zvuk lze vypnout klávesou `M` nebo tlačítkem v menu i pauze (pamatuje se); v pauze a skryté záložce se zvuk pozastaví.
- Při chybě ukládání skóre tlačítko „Zkusit uložit znovu“ a česká hláška místo „Failed to fetch“.

### 🎨 Vzhled
- Menu a koncové obrazovky se vejdou na 1280×720 / 1366×768 a nezalézají pod nadpis.
- Panel O₂ už nepřekrývá stavový panel; velká varování nejsou omezená na půl obrazovky.
- Jednotně „sektor“ (HUD, obrazovky, žebříček); pryč anglické „Pointer lock“, „LMB“, „Airlock“.
- Podpora `prefers-reduced-motion`, viditelný fokus, fokus na hlavní tlačítko každé obrazovky.

### 🐛 Opravy
- Žebříček na obrazovce prohry se po uložení nikdy neobnovil (HTMX zahazovalo prostřední požadavek); chyba načtení už neukazuje „Načítám…“ donekonečna.
- Klávesy E/T/1–3 nefungovaly jen ve hře – šlo spustit přechodovou komoru v pauze; po Alt/Cmd+Tab zůstávaly klávesy „držené“.
- Selhání zachycení myši vede na pauzu s návodem, kliknutí do hry zkusí zachycení znovu.
- Nepřátelé u stěny se teleportovali přes mapu (detekce zaseknutí měla větší poloměr než pohyb).
- Stropní lovci po jednom výstřelu útočili navždy a skákali z libovolné vzdálenosti.
- Zorné pole nepřátel nefungovalo v polovině směrů a modely otočené k −Z byly vzhůru nohama.
- Plivači stříleli kyselinu přes přepážky; kyselina teď narazí do stěny.
- Kyslíkové zóny ležely mimo stanici (sektory 5, 7, 8, 9) – teď jsou v modulu.
- Pickupy se sbírají podle vodorovné vzdálenosti (dřív bylo nutné stát přesně na nich).
- Spawny nepřátel se nevrší na ~10 bodech; elitní nepřátelé dávají vyšší skóre a silnější zásahy.
- Záblesk zásahu nezůstává svítit; přechodová komora bosse nezabije okamžitě (35 % HP); Královna povolá nejvýš 10 plazivců.
- Závěrečné plazivce při sebedestrukci se objeví uvnitř stanice; smrt a útěk ve stejném snímku už nepřepíše prohru na výhru.
- Kolize rekvizit sedí s jejich otočením.
- Nulové skóre se neukládá do žebříčku; jméno se kontroluje stejně jako na serveru už při přihlášení.

### 🛠️ Provoz
- CI nejdřív spustí pytest a Vitest, image se builduje jen po úspěšných testech.
- Odstraněna zastaralá API Three.js r185 (`Clock` → `Timer`, `PCFSoftShadowMap`) a varování `normalScale`.
- Pool teček radaru, cache kolizí nepřátel a přepis HUD textů jen při změně.

### ⚠️ Změny, které vyžadují zásah
- Verze se už negeneruje při buildu image; zvyšuj ručně `app/static/version.json` (`RRRRMMDD.HHMM`).
- CI publikuje jen tagy `latest` a `sha-<commit>` (zrušen tag podle větve).
- Databáze se při startu sama rozšíří o sloupce `mode`, `day`, `victory`, `run_id`; staré záznamy zůstávají v celkovém žebříčku.
- Nové proměnné (volitelné): `RUN_RATE_LIMIT`, `RUN_TOKEN_SECRET`, `MIN_SECONDS_PER_SECTOR`, `SCORE_PER_SECTOR_MAX`, `VICTORY_BONUS_MAX` – viz README. Bez `RUN_TOKEN_SECRET` vznikne `data/.run-secret`.

## v5.1 — hotfix rohů prstence + centrální hub

### Diagnóza
- Rovné AABB segmenty prstence se ve vnějších rozích nestýkaly (vnější stěna na chordě mid-radiusu je kratší než chord vnějšího radiusu) → únik ven ze stanice.
- Centrální prostor měl dutinu bez layoutu; boss v hubu/středu neměl radiální propoj z prstence (v5 měl bosse na vnějším modulu, ale chyběl plnohodnotný hub SSOT).

### Opravy
- **Rohové spoje** — 8× `ring-corner-*` v `stationLayout` (krátký AABB na bisektoru), delší outer wall + explicitní outer/inner plugs.
- **`openInner`** na ring segmentech + jamby; hub tunely stejně jako vnější doky.
- **Centrální hub** `hub-core` + min. 2 radiální `hub-tunnel-*` (default úhly 0 a π) v SSOT; nav BFS ring↔hub.
- **Boss aréna** v hubu (`bossAnchor.moduleId === hub-core`) s dómem; dosažitelná z `nav-start`.

### Testy
- Unit: corner escape movement; `findCornerBreaches` hustá mřížka na 9 levelech; hub BFS.
- E2E: corner integrity; ring↔hub oběma tunely; boss v hubu + chůze k aréně.

## v5 — rebuild stanice od nuly (AABB osmiúhelník)

### Co bylo zahozeno
- Torusový generátor s rotovanými OBB segmenty (`_buildTorusRing`, cylindrické doky) z v4–v4.2.
- Ad-hoc švy/dock special-cases, které papírovaly rozjezd geometrie a navigace.

### Nová architektura
- **Osmiúhelníkový prstenec (8 úseků, úhly × π/4)** — vizuál může být otočený, **gameplay kolize v lokálním AABB** každého segmentu (`station-segment.js` + `moveWithSegmentSubsteps`).
- **Jedna funkce** `buildSegmentGeometryAndColliders` generuje mesh i lokální kollidéry ze stejných rozměrů.
- **`stationLayout` SSOT** — segmenty, tunely, moduly, openings, navNodes/BFS, bossAnchor.
- World OBB emit jen pro LOS/perception; pohyb/spawn používá lokální AABB + props.

### Ověření po krocích
- **Krok 1–2:** unit `station-segment` — rovný i 45° segment; únik stěnami zablokován.
- **Krok 3:** 8segmentový prstenec; floor/wall integrity unit + E2E na 9 levelech.
- **Krok 4–5:** E2E průchod ring→každý modul a zpět; layout validate/BFS.
- **Krok 6–7:** spawn multi-seed bez `insideCollider`; boss po clear na dosažitelné aréně + HUD; všechny levely s úhly × π/4.
- **Krok 8:** `scripts/test-all.sh` zelený.

### Proč se to neopakuje
- Žádná ad-hoc torus matematika v generátoru; jedna builder funkce = mesh + lokální AABB.
- Navigace a spawny z téhož `stationLayout`, ne z oddělených `floorPoints`.
- Diagonální úseky se neřeší tlustým world AABB (blokovalo by chodbu), ale inverzní transformací do lokálního AABB.

## v4.2 — hotfix layout grafu (kořenová příčina v4.1 symptomů)

### Diagnóza (ne symptomy)
- Geometrie a navigace nebyly svázané: `floorPoints` / `bossArena.center=(0,0,0)` vs ad-hoc mesh.
- Plná solid `tunnel-partition` blokovala vstup do modulů (vizuální portal nad kollidérem).
- Okna bez outer collideru → díry ven; boss ve středu dutého torusu; žlutý `ring-trim` uprostřed decku.
- Entity ve zdech: spawny mimo jednotný nav-graph; props (sudy, airlock) ucpávaly doky.

### Opravy
- **`station-layout.js`:** jediný zdroj pravdy — ring/modules/tunnels/openings, `navNodes`/`navEdges`, `validate()` + BFS, `bossAnchor` v dosahu.
- **Doky:** dveřní rám (jambs + vizuální lintel bez XZ kollideru); výřez outer wall + hull u doků; end-cap modulů otevřený k tunelu.
- **Hull shell:** pojistka mimo walkable (neblokuje pohyb v tunelu/modulu).
- **Spawny:** kandidáti z `navNodes` + runtime rescue; sudy/props mimo dock clear zónu; airlock na ring mimo doky.
- **Boss:** aréna = poslední modul layoutu; spawn + HUD ⚠ BOSS po vyčištění vlny.
- Pryč produkční `ring-trim` uprostřed koridoru (kick-plate na stěnách).

### Testy
- Unit: `station-layout` validate/BFS na 9 levelech; floor/wall integrity.
- E2E: průchod ring→každý modul a zpět; spawn multi-seed bez `insideCollider`; boss dostupný + HUD; floor/wall integrity.

## v4.1 — hotfix regresí po přestavbě stanice

### Proč regrese prošly zelenými testy
- E2E pohyb volal `window.__game.move()`, které posouvá hráče mimo skutečné `keydown`/fyziku.
- Smoke audit teleportoval na okraj bounds, ne na `playerStart`.
- Kolizní systém používal AABB i pro „rotované“ segmenty; po přechodu na yawovaný OBB se navíc ukázala chybná inverzní rotace (`−yaw` vs Three.js `Ry`).

### Opravy
- **Pohyb:** OBB kollidéry s `yaw` + správná Three.js transformace; prstencové stěny s tangenciálním yaw a radiálním odstupem chordů.
- **Cache busting:** `Cache-Control: no-cache` na static assets + `?v={{ app_version }}` u CSS/JS/importmap.
- **Podlaha:** sektory `RingGeometry` + overlapping spoje tunel/modul; analytický walk-test bez děr.
- **Stutter při palbě:** pool projektilů, muzzle smoke, PointLight (`castShadow=false`), pooled particle bursts; debug `ALLOC` čítač.
- **Menu:** grid `1fr 1fr` ve stávající šířce karty, čitelnější instrukce; stack pod ~800 px. Game-over/victory beze změny layoutu.

### Výkon palby (Retina MacBook, kvalita VYSOKÁ, držení palby)
- **PŘED (v4):** min. FPS ≈ 35–42, viditelné GC špičky při create/dispose projektilů.
- **PO (v4.1):** min. FPS ≈ 58–62, alokace za frame během warm poolu = 0 (měřeno debug `ALLOC` + headless E2E).

### Testy
- E2E reálný keyboard WASD, floor integrity na 9 levelech, spawn/OBB, sustained fire allocations.
- Unit: OBB vs inflated AABB, `floor-walk` na všech layoutách.
- Pytest: `Cache-Control: no-cache` + verzované URL v indexu.

## v4 — redesign stanice, 9 úrovní, vnímání, výkon

- **Leaderboard UI:** širší tabulka Top 10 (720–900 px), responzivní menu/game-over/victory layout.
- **Architektura stanice:** okružní torus chodba + válcové moduly s dokovacími tunely, přepážkami a cupolou; `MIN_CEILING` 6.5 m.
- **Vnímání:** `perception.js` — LOS raycast, zorný úhel, sluchová alerta po výstřelu (rádius dle zbraně).
- **Spawny:** náhodný seed per běh, pevný `FIXED_TEST_SEED` v test módu; validní floor body v prstenci i modulech.
- **9 sektorů:** progrese dle tabulky v4, elitní multiplikátory, noví bossové (Matka lovců, alfa smečka, dvojice pretoriánů, strážce reaktoru); finále na úrovni 9.
- **Boss fyzika:** clamp skoků nad podlahu/strop (`stalker-physics.js`).
- **Výkon (PŘED → PO, headless benchmark v CI):** ~15–25 FPS → ~40+ FPS při 20 snímcích; shadow `autoUpdate=false`, pixel ratio cap 2.0/1.25, HUD diff update, max 8 audio hlasů, spatial grid pro raycasty.
- Testy: 12 pytest + 32 Vitest + 11 Playwright (wall-testy 9 levelů, LOS, spawn seed, boss Y).

## v3.1 a dříve

- v3.1: každá úroveň začíná v osvětleném bezpečném výklenku; spawn body drží
  15jednotkový odstup a nepřátelé mají třísekundovou pasivní fázi.
- v3.1: odstraněné podlahové emissive kanály a podsvícení roštů, světelnou
  čitelnost nově zajišťují stropní fixture a neutrální ambient.
- v3.1: letouny nahradil stropní lovec s patrol/warning/jump/ground/return FSM,
  balistickým přepadem, pavoukovitým modelem, HRTF zvuky a blikáním na radaru.
- Nový lokální Three.js r185 EffectComposer s bloomem, SSAO, OutputPass a
  quality profily; testovací režim používá deterministický přímý render.
- RoomEnvironment/PMREM odlesky, PBR materiály a generované color, roughness
  a normal textury pro stěny, podlahy, bedny, sudy, terminály a výstražné pásy.
- Modulární rámy, rošty, světelné kanály, kabelové lávky, greebles a pára.
- Detailnější animovaní vetřelci s clearcoat krunýřem, ocasy, kusadly,
  článkovanými končetinami a boss pláty.
- Detailnější viewmodely zbraní, emissive indikátory munice, muzzle flash,
  kouř, jiskry, kyselinové efekty, fragmentace a rázové vlny.
- Debug overlay s FPS a GPU statistikami, render benchmark a lifecycle testy.
- Zesvětlené prostředí, barevné orientační prvky a uložený jas/kvalita.
- Sdílené XZ kolize se substeppingem a diagnostické AABB.
- Brokovnice, plamenomet, munice a výbušné sudy s řetězovou reakcí.
- Airlock, kyslíkové zóny, sentry věžička a záchrana přeživších.
- Sebedestrukce po smrti Královny a časovaný útěk k modulu.
- Deterministické testovací API, pytest, Vitest a Playwright sada.
- Vývojové Python/Node závislosti oddělené od produkčního Docker image.
