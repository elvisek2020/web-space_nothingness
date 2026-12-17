# Testování

## Instalace

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt
npm install
npx playwright install chromium
```

Node.js a prohlížeče Playwright jsou pouze vývojové závislosti. Produkční
Docker image je neobsahuje.

## Kompletní sada

```bash
./scripts/test-all.sh
```

Skript postupně spustí pytest, Vitest a Playwright. CI spouští jen pytest a Vitest,
E2E se pouští lokálně. Jednotlivé vrstvy:

```bash
.venv/bin/python -m pytest -q          # backend (≈ 1 s)
npx vitest run                         # unit testy (≈ 10 s)
npx vitest run tests/unit/score-ceiling.test.js   # jeden soubor
PW_PORT=4173 npx playwright test       # E2E, 92 testů (≈ 21 min, na vytíženém stroji déle)
PW_PORT=4173 npx playwright test tests/e2e/world.spec.js -g N3   # jeden test
```

E2E server používá samostatnou databázi `/tmp/vetrelci-stanice-e2e-<port>.sqlite`
a deterministický režim `?test=1`. Port určuje proměnná `PW_PORT` (výchozí 4173),
takže může souběžně běžet víc sad, každá na svém portu, s vlastní databází, výsledky
v `test-results/<port>/` a HTML reportem v `playwright-report/<port>/`:

```bash
PW_PORT=4180 npx playwright test tests/e2e/gameplay.spec.js
npx playwright show-report playwright-report/4180
```

E2E server běží s `MIN_SECONDS_PER_SECTOR=0` a vysokými rate limity
(`playwright.config.js`), protože testy přeskakují sektory přes testovací API.

## Testovací režim

- `?test=1` funguje jen se serverem spuštěným s `ENABLE_TEST_API=true` (nastavuje
  `playwright.config.js`). Pevné seedy stanice a spawnů (`getSpawnSeed()`), bez tipů,
  myš se nezachytává.
- Testovací režim kreslí **štíhlý profil**: bez composeru (přímo do plátna), bez stínů,
  pixel ratio 1, měřítko 1, bez adaptivního rozlišení a bez stropu fps, vždy v nízké kvalitě.
  Štíhlý profil navíc vypíná obsah, který je drahý a pro logiku hry zbytečný
  (`LOOK_TEST_OVERRIDES` v `config/visuals.js`): pečení odraženého světla, vybavení stěn
  (potrubí, kabely, skříně), statické obtisky, prach, emitory a světelné kužely; textury mají
  128 px (vedlejší 64 px) a generují se synchronně bez workerů. Shadery jsou stejné jako
  v produkci, gameplay a kolize také.
- `?test=1&render=full` (`openTestGame(page, { render: "full" })`) kreslí produkční obsah
  i vzhled: composer, post-processing, stíny, uložená kvalita (`orion_quality`, výchozí
  vysoká), textury v plném rozlišení z modulových workerů, pečení světla ve workeru
  (`getVisualStats().bake.mode === "worker"`), vybavení stěn, obtisky, prach, emitory
  a kužely. Textury a pečení dobíhají po `skipToLevel` asynchronně (na Apple M4 do 1,5 s,
  v SwiftShaderu kolem 2 s), testy s `render: "full"` proto před měřením čekají na
  `getVisualStats().bake.mode !== "pending"` a `texturePending === 0`.
  `getVisualStats().lighting.look` (`{ lean, textureSize, kitDensity, bake, lightCones, dustMotes }`)
  říká, který profil stránka skutečně kreslí; E2E test TEST-1 hlídá, že `render=full` není štíhlý
  profil. Od produkce se liší jen tím, co dělá `?test=1`:
  pevné seedy, žádné zachycení myši, žádná načítací obrazovka (prewarm volá test sám přes
  `__game.prewarm()`) a žádný strop fps. S `orion_quality=low` jde otestovat produkční nízká
  kvalita. Bez `?test=1` se parametr ignoruje.
- Hra má od F2 jen cesty v7 (generovaná stanice, minimapa, AI, pevný pool světel, vzhled);
  příznaky `ENGINE_FLAGS`, URL parametr `?flags=` a proměnná `PW_FLAGS` zmizely spolu
  s legacy kódem (hlídá `source-rules.test.js`).
- Bez uložené volby se kvalita řídí tierem GPU (SwiftShader v headless prohlížeči začíná
  na nízké); produkční testy, které čekají vysokou kvalitu, si ji ukládají do
  `orion_quality` samy.
- `/?debug=1` (i bez testovacího API) zapne debug overlay a logy `[ORION-9] …` v konzoli.

## Testovací API `window.__game`

`main.js` ho načítá dynamickým `import()` jen v testovacím režimu a až po instalaci
všech částí hry; `openTestGame` v `tests/e2e/helpers.js` čeká na `__game.waitReady()`.
Je rozdělené podle vlastníka do `app/static/js/test-api/`, `index.js` části slučuje
a stejný klíč ve dvou částech je chyba (`test-api-keys.test.js` hlídá i povinné metody).
Celkem 100 metod:

| Část | Vlastník | Metody |
|---|---|---|
| `core.js` | INT | `waitReady`, `getState` (včetně `phase`), `getPhase`, `getLevelConfig`, `getPlayerPos`, `getPlayerStart`, `isPlayerStartBlocked`, `getInputDebug`, `setPlayerPos`, `move`, `getHP`, `setGodmode`, `skipToLevel`, `getLevelCount`, `tickGame`, `forceGameOver`, `forceLevelComplete`, `chooseUpgrade`, `nextLevel`, `getRunInfo`, `registerKillForTest`, `getSettings`, `getPickups`, `getFeatures`, `interact`, `placeTurret`, `shootBarrel`, `startSelfDestruct` |
| `world.js` | B (svět) | `getWorldSummary`, `getRooms`, `getDoors`, `getNavPath`, `walkPath`, `getPlayerRoomId`, `isInsideRoom`, `checkWorldIntegrity`, `checkFloorIntegrity` (alias), `getVisibilityStats`, `losForTest`, `getObjectives`, `activateTerminalForTest`, `getVisitedRoomIds`, `getMinimapState`, `toggleMap`, `setViewForTest`, `getPlanStats`, `getBuildStats`, `getLayoutValidation`, `getNavNodes`, `walkToward`, `walkNavPath`, `isWalkable`, `isInsideAnyCollider`, `getColliders`, `getBounds` |
| `ai.js` | C (AI) | `getEnemies`, `getAiStats`, `emitNoise`, `probeHearing`, `spawnEnemyForTest`, `damageEnemyForTest`, `setPerceptionEnabled`, `debugProvoke`, `forceVentRoute`, `getEnemyTypes`, `getEnemyDefinition`, `getLevelThreats`, `getEnemyRigs`, `getEnemyModelInfo`, `getCorpses`, `clearLivingEnemies`, `rescueStuckEnemies`, `getBossState`, `getSpawnRules`, `getSpawnSeed`, `getSpawnPositions`, `provokeCeilingStalker` |
| `perf.js` | A (výkon) | `prewarm`, `getPerf`, `resetPerf`, `getRenderStats` (`programs`, `lights`, `lightPool`, `projectiles`), `renderFrames`, `measureDrawCalls`, `getLightPool`, `setRenderScale`, `unlockAllWeapons`, `shoot`, `getFrameAllocations`, `resetFrameAllocations`, `benchmark` |
| `visuals.js` | D (vzhled) | `setFlashlight`, `setAmbientOcclusion`, `getVisualProfile`, `getVisualStats` (`{ programs: true }` vrací i seznam programů), `runBakeForTest`, `getBakeSample`, `rebuildDressingForTest`, `fxForTest`, `setViewmodelForTest`, `setCameraFxForTest` |

## E2E testy (Playwright, `tests/e2e/`)

Soubory jsou rozdělené podle vlastníka, společné kroky jsou v `helpers.js`.

| Soubor | Testů | Co hlídá |
|---|---|---|
| `security-ui.spec.js` (INT) | 16 | produkce bez testovacího API, CSP bez jediného porušení, rámování, žebříček (obnova, chyba, záložky, pořadí), nulové skóre se neukládá, opakování uložení, jméno, fokus, nastavení a přemapování, denní mise, česká 404 |
| `gameplay.spec.js` (INT) | 11 | zbraně a munice, sudy, komora, kyslík, věžička, přeživší, únik a bonus vítězství (včetně kroku cíle „únik“), sběr pickupů, souhrn sektoru a vylepšení, kombo, přehřátí, lišta zbraní; „Hrát znovu“ během pomalého ukládání skóre (uloží se všechny běhy a konec ukáže stav svého běhu); skutečná střela neprojde zavřenými dveřmi a nad nízkou rekvizitou (lavice, konzole) zasáhne |
| `world.spec.js` (B) | 13 | průchod zdmi na všech 9 sektorech, klávesnice ve výtahu a v místnosti, integrita světa (díry, úniky, nedosažitelné místnosti, utěsněná skořepina `shellLeaks`), boss v aréně, kyslík, závěrečné plazivce; N3 dosažitelnost všech místností, N4 plochy a počty místností (`genMs ≤ 400`, `skipToLevel ≤ 4 s`), N-B1 terminál → aréna → boss a krok „Dočisti sektor“ (cíl míří na nejbližšího vetřelce, řádek „VETŘELCI n“), N-B2 dveře, N-B3 viditelnost po místnostech (nejrušnější pohled ≤ 130 draw callů), N5 minimapa a mapa na `N`; senzor pohybu jako vrstva minimapy (stejný kontakt na stejném pixelu při libovolném natočení) a HUD bez překryvů v malých oknech (1280×800 až 480×320) |
| `ai.spec.js` (C) | 17 | bezpečný poloměr a ochranná doba spawnů, deterministický seed, stropní lovec, nikdo neuvízne v kolizi ani se neteleportuje; N6 toulání před odhalením, N7 výstřel přiláká, kroky jen blízko, N8 všech 14 typů vznikne, pohne se a jde zabít, AI1 rozpočty AI na snímek, AI2 bez kompilace v prvním boji (štíhlý i plný profil), AI3 cesta šachtou, AI4 režim lov, AI4b lov přivede i posledního nepřítele ze zálohy a posledního stropního lovce, AI5 populace podle tabulky hrozeb, AI6 hlídky přes dveře a slyšení přes místnosti, AI6b dávka z pulzní pušky je slyšet 23–28 m po grafu a za dosahem zbraně už ne |
| `render-perf.spec.js` (A) | 8 | profily pipeline high/low v produkci (overlay `COMPOSER`/`DIRECT`), změna měřítka bez kompilace, zdroje se při opakované stavbě nehromadí, test 15 nulové alokace při střelbě, N2 konstantní počet světel (oba profily), N11 rozpočty draw callů, trojúhelníků, meshí a textur na všech 9 sektorech (high i low) a hustý průchod S5, S8 a S9 (16 místností a 16 dveří × 8 směrů, příchod ke dveřím): p95 ≤ rozpočet, maximum ≤ 1,2 × rozpočet |
| `visuals.spec.js` (D) | 13 | sdílené materiály v7, stabilní programy plného vykreslení, textury z modulových workerů pod CSP, N10 post řetězec (`ao`, `bloom`, `output`), témata osvětlení se stálou sadou světel, N9 baterka bez změny počtu světel, pečení ve workeru bez nových programů, N12 produkční start upeče sektor před hrou, TEST-1 `render=full` staví produkční obsah (pečení, textury 1024 px, vybavení stěn) a prostý testovací režim štíhlý profil, D8 vybavení S9 v rozpočtu draw callů, D9 efekty bez alokací při střelbě, N1 žádný nový shader po prewarmu přes všechny zbraně, typy nepřátel, sud, věžičku, přechodovou komoru (i její vítr), sebedestrukci, efekty a baterku (oba profily; od F2-4 jediná kopie N1) |

Doba běhu (brána po revizi, Apple M4 bez další zátěže, soubory po jednom): `security-ui` 36 s, `gameplay` 48 s,
`world` 1,7 min, `ai` 2,4 min, `visuals` 3,7 min, `render-perf` 8,2 min (z toho N11 high 4,1 min
a N11 low 2,3 min: od revize prochází navíc hustě S5, S8 a S9), celkem ≈ 17,3 min. Cíl z návrhu přestavby
(celá sada ≤ 10 min, `render-perf` ≤ 2 min) splněný není; pod zátěží (souběžné sady) je běh výrazně delší
a časové unit testy (`world-generator` p95 generování S9, `ai-runtime`) mohou spadnout na limitu.

## Unit testy (Vitest, `tests/unit/`)

Konfigurace, jádro a integrace (INT):
- `config-core`, `config-enemies`, `config-visuals`: hodnoty a skládání `config/*.js` přes barel `config.js`,
  žádné příznaky ani legacy klíče, zrcadlo serverových limitů (`SERVER_LIMITS` = výchozí hodnoty v `app/main.py`)
- `score-ceiling`: kumulativní strop skóre podle dosaženého sektoru vypočtený z konfigurace
  (`score-ceiling.js#runCeilingByLevel`) se přesně rovná `SERVER_LIMITS.scoreCeilingByLevel`
  (4 000 … 78 000, součty stropů sektorů zaokrouhlené na 1 000), bonus vítězství (2 000), minimum 30 s
  na sektor, kontrolní čísla S9 a skenování kódu: každé volání `addScore` musí být známý zdroj bodů
  započtený ve stropu
- `rng`, `events`, `noise-bus`, `perf`: deterministický generátor náhody, sběrnice událostí (katalog `EVENTS`
  shodný s událostmi proudů), kruhový buffer hluku bez alokací, počítadlo alokací
- `loop`, `frame-pacing`: jedna herní smyčka `GameLoop.step` pro snímek i `tickGame` (pořadí `SYSTEM_ORDER`,
  přerušení po konci běhu, `realFrameOnly` se v `tickGame` přeskočí); v produkci výjimka jednoho systému
  nezastaví ostatní ani vykreslování a po pěti chybách za sebou se systém do konce sektoru vyřadí. Strop
  snímků kreslí každý k-tý vsync tak, aby rytmus neklesl pod zhruba 60 fps (60–100 Hz každý vsync,
  120 Hz → 60 fps, 144 Hz → 72 fps, 240 Hz → 60 fps)
- `game-session`: uložení skóre je svázané s během, který ho vytvořil (`run.generation`): „Hrát znovu“
  během pomalého ukládání nepřepíše stav nového běhu a uloží se oba; start, který selže (bez WebGL,
  chyba stavby sektoru), vrátí menu s českou hláškou a událostí `session:start-failed`; `/api/runs`
  bez odpovědi do 5 s pokračuje offline
- `game-context-loss`: ztráta a obnova WebGL kontextu (pauza, zamčené „Pokračovat“, po obnově hooky
  `contextRestoreHooks` → předehřátí sezení → předehřátí sektoru → odemčení)
- `game-state`, `game-context`: výchozí stav sezení a běhu, fáze (`phase`), `?render=full`, výchozí kvalita podle tieru
- `providers`: povinné sloty poskytovatelů (bez instalace hlásí chybu), vzorky INT pro předehřátí (všechny pickupy,
  věžička, únikový modul, bez světel), instalace všech čtyř částí, návrat při chybě instalace
- `settings`, `progression`, `api`, `spawn-random`: akce `flashlight` (Q) a `map` (N) a deduplikace kláves
  u starých nastavení, kamerové volby, kombo, statistiky, bonus bez zranění, upgrady, denní seed, validace jména
- `test-api-keys`: pět částí testovacího API bez duplicitních klíčů, všechny povinné metody, smazané metody oktagonu
- `source-rules`: světla jen v `render/light-pool.js`, žádné `Math.random` ani `.lookAt(` v AI, generátoru
  a `systems.js`, generátor bez three.js, smazané legacy moduly se nevrací, žádné `ENGINE_FLAGS`. Komentáře
  odstraňuje lexer (řetězce, šablony, regulární výrazy), ochranný test hlídá, že po odstranění zůstanou
  všechny řádky `import`/`export`. Blok „CSP“ hlídá bezpečnostní základ v celém `app/static/js` mimo `libs/`:
  žádné `eval`, `new Function`, `innerHTML =`, `insertAdjacentHTML`, `document.write`, `setAttribute("style")`,
  `cssText =` ani `createElement("style")`; každý `new Worker` je modulový z `new URL("./…", import.meta.url)`

Výkon a vykreslování (A): `light-pool` (pevná sada světel, žádné `scene.add`/`remove` po konstrukci, priority
a hystereze), `adaptive-resolution`, `room-visibility` (portálové ořezy bez alokací), `render-budget`,
`pipeline-profile`, `quality-detect` (rozpočty, profily high/low, tiery GPU), `render-install`, `prewarm`
(registr vzorků, kompilace), `projectile-renderer` (instancované projektily bez světel), `visibility-hooks`
(`ctx.visibility`, ořez objektů po místnostech), `viewmodel-merge`.

Svět (B): `world-generator` (plochy ±7 % od cíle, rozpočty místností, validace, záchranný plán, p95 generování S9
≤ 40 ms), `world-nav`, `walk-grid`, `world-integrity`, `world-contract` (kontrakt `WorldData v7`, 9 sektorů ×
5 seedů, determinismus a čistota), `world-collision` (mřížková kolize, výhled a střely přes zavřené dveře,
`raycastCircle`), `world-walls`, `collision`, `world-geometry` (stavba 3D, render clustery, dveře),
`world-objectives` (terminál → aréna → boss → dočištění → únik; v kroku dočištění cíl míří na nejbližšího
vetřelce), `minimap-model` (minimapa, průzkum, radar bez zrcadlení), `world-props` (rostliny, obrazovky
a kryokomory mají vlastní neemisivní klíče materiálů), `world-visibility` (`depthOf`, nejvýš 10 portálů,
dohled podle hustoty mlhy), `hud-radar` (senzor pohybu jako vrstva minimapy: sever nahoře, měřítko
minimapy, jen vetřelci, bez alokací), `ui-menu` (chybová hláška startu, řádek „VETŘELCI“, zahozené staré
hlášky cíle). `world-integrity` navíc hlídá utěsněnou skořepinu (`checkShellSealed`: žádný úsek obrysu
místnosti mimo její dveře nepropustí výhled ani chodce).

AI (C): `ai-nav-graph`, `ai-path-service`, `ai-path-follow` (A*, Dijkstra, flow field), `ai-los`, `ai-hearing`,
`ai-senses` (2,5D výhled, šíření zvuku, pozornost, zorné pole v 8 směrech), `ai-steering`, `ai-agent-hash`,
`ai-scheduler` (pohyb, LOD tiery), `ai-brain`, `ai-tactics`, `ai-engage` (stavový automat, obchvat, ústup,
fáze útoků všech 14 typů, panika při hoření), `ai-procedural-anim`, `ai-ballistics`, `enemy-rig` (IK, chůze,
modely a LOD, krunýř = tmavý chitin s nádechem barvy typu měřený na skutečné barvě materiálu), `ai-level-adapter`, `ai-director`, `ai-runtime`, `ai-world-v7` (runtime nad stanicí v7, šachty,
dveře, posily, režim lov včetně zálohy a stropních lovců), `ai-area-effects` (výbuch sudu a přechodová
komora nezasahují přes zdi: `damageInRadius`/`killInRadius` s `requireSight`; dotazy senzoru a věžičky bez
alokací), `ai-audio-voices`, `ai-purity` (čisté moduly bez three, DOM a `Math.random`),
`config-enemies` (útoky s nápřahem ≥ 0,25 s, populace, `maxKillsPerSector` S9 = 2 415,5 bodu a 65 nepřátel),
`gameplay-fixes` (natočení přes `headingTowards` dává stejný směr jako `lookAt` a model nikdy není vzhůru nohama,
sonda zaseknutí < poloměr pohybu, strop povolávání, komora bosse jen zraní), `stalker-physics`.

Vzhled (D): `visuals-photometry`, `visuals-flicker`, `visuals-anchors`, `visuals-themes`, `visuals-exposure`,
`visuals-recipes` (13 sad PBR textur), `visuals` (knihovna textur a workery), `materials` (sdílené materiály
podle klíče), `visuals-lighting`, `visuals-room-light`, `visuals-flashlight` (rig bez vlastních světel, baterka),
`visuals-post` (GTAO, bloom, AgX, finální průchod), `visuals-bake`, `visuals-occupancy` (pečení odraženého
světla), `visuals-shell`, `visuals-room-tint` (paleta místností podle typu a sektoru jednou texturou, bez nového
shaderu), `visuals-kit` (vybavení stěn), `visuals-fx`, `visuals-springs`, `visuals-camera-fx`,
`visuals-viewmodel` (efekty bez alokací, otřesy kamery, zbraně), `visuals-atmosphere` (atmosférický zvuk).

## pytest (`tests/`)

- `test_runs`: tokeny běhu (podpis, platnost 6 h, denní den, jednorázovost `409`), věrohodnost (tempo 30 s na
  sektor, kumulativní strop podle dosaženého sektoru `SCORE_CEILING_BY_LEVEL` + 2 000 za vítězství, násobitel
  `SCORE_CEILING_SCALE`, skóre nad 500 v sektoru 1 až po 30 s běhu, vítězství jen v sektoru 9)
  a `test_limits_match_frontend`: tabulka `SCORE_CEILING_BY_LEVEL`, `VICTORY_BONUS_MAX`,
  `MIN_SECONDS_PER_SECTOR` a `EARLY_SCORE_THRESHOLD` v `app/main.py` se rovnají
  `app/static/js/config/limits.js`
- `test_app`: nulové skóre server odmítne (`422`, „Bez bodů se záznam do žebříčku neukládá.“) ještě před
  ověřením tokenu
- `test_security`: hlavičky a CSP na všech typech odpovědí, nonce importmapy sedí s CSP a rotuje, žádné inline
  skripty kromě importmapy, žádné inline handlery ani externí zdroje, `/api/docs` skryté mimo `DEV_MODE`, path
  traversal, jméno bez bidi/zero-width/řídicích znaků, NFC, striktní typy, SQL injection uložena doslova, limit
  těla 1 KiB, rate limit `429` + `Retry-After`, `/health` 200 a 503
- `test_leaderboard`, `test_migration`, `test_errors`: pořadí, denní žebříček, migrace DB, české chybové stránky
- `test_app`: sloty HUD pro minimapu, mapu a baterku a styly `hud-minimap.css`/`hud-fx.css` s `?v=`

## Výkonové brány

Rozpočty jsou v `app/static/js/config/render-budget.js` a hlídají je testy. Vycházejí z měření
na referenčním stroji (Apple M4) s rezervou: hra má držet 60 fps na vysoké kvalitě a žádná herní
událost nesmí po načtení sektoru kompilovat shader ani měnit sadu světel, protože právě to dřív
způsobovalo záškuby při prvním výstřelu.

| Metrika | Brána | Kde se měří |
|---|---|---|
| nové shadery po `prewarm()` | 0 (high i low, štíhlý i plný profil) | E2E N1 (`visuals`), AI2, změna měřítka |
| shadery po prewarmu | high ≤ 48, low ≤ 32 | E2E N1, N11; overlay `PROG` |
| počet světel ve scéně | konstantní: high 8 bodových (6 kotev + 2 přechodná) + spot baterky + ambient + hemisféra, low 4 bodová (3 + 1) + spot + ambient + hemisféra | E2E N2, N9, unit `light-pool`, `source-rules` |
| alokace v horké cestě při střelbě | 0 (`getFrameAllocations`) | E2E 15, D9 |
| draw cally hlavního průchodu | high ≤ 160, low ≤ 130 (nejrušnější pohled ≤ 130) | E2E N11, N-B3, D8 |
| draw cally stínu / postu / celkem | high ≤ 50 / 16 / 230, low 0 / 0 / 140 | E2E N11, D8 |
| draw cally v hustém průchodu (dveře, 8 směrů) | p95 ≤ rozpočet, maximum ≤ 1,2 × rozpočet na testovací stanici | E2E N11 |
| textury na GPU | high ≤ 104, low ≤ 80 včetně render targetů, v podmínkách N11 (sektor bez nepřátel; naměřeno 78 / 58). Produkční hra na GPU s nepřáteli v záběru drží 92–107 (high) a 72–87 (low); skutečným limitem je paměť | E2E N11 |
| paměť GPU při 1280×800 | high ≤ 256 MB, low ≤ 128 MB (naměřeno 229–234 MB a 48 MB) | ručně, test ji nehlídá |
| strop snímků | každý k-tý vsync, rytmus ≥ ~60 fps; adaptivní rozlišení kvůli rychlejšímu displeji neklesne pod 0,85 (high) | unit `frame-pacing`, `adaptive-resolution` |
| trojúhelníky / meshe ve viditelných místnostech | high ≤ 600 k / 400, low ≤ 350 k / 300 | E2E N11 |
| AI na snímek | rozpočet paprsků, A* a tierů | E2E AI1, unit `ai-scheduler` |
| generování stanice (Node) | p95 S9 ≤ 40 ms | `world-generator.test.js` |
| `genMs` / `skipToLevel` (SwiftShader) | ≤ 400 ms / ≤ 4 000 ms | E2E N4 |
| p95 snímku v testovacím režimu | konečný `benchmark` (pojistka, ne cíl) | E2E 7 |
| produkce na skutečném GPU | 0 kompilací a žádný snímek > 50 ms po prewarmu (včetně přechodové komory, která je v sektorech 3–9); p95 ≤ 16,7 ms na referenčním stroji | `node scripts/perf-probe.mjs --gpu --strict --level n`, ruční checklist přes `?debug=1` |
| alokace v boji | cíl ≤ 1 MB/s **splněný není**: profiler hlásí 6–7 MB/s při 100 fps, z toho 3–5 MB/s uvnitř Three.js (kód hry ≈ 2 MB/s); horká cesta střelby má 0 | E2E 15 a D9 (jen horká cesta), ručně profiler |

## Smazané legacy testy a jejich náhrady (F2)

| Smazaný test | Co hlídal | Náhrada |
|---|---|---|
| E2E 2, 9, 10, 14, 28, 30 nad oktagonem (`world.spec.js`) | sudy a únik zdí, klávesnice, podlaha/zdi/rohy, boss, kyslík, plazivci | stejně pojmenované testy nad stanicí v7 ve `world.spec.js` (10 = `checkWorldIntegrity`) |
| E2E 12, 13 (průchod do modulů a hubu) | dosažitelnost pěšky | N3 `every room is reachable on foot and back` |
| E2E N7 a AI4 nad oktagonem (`ai.spec.js`) | slyšení výstřelu, režim lov | N7 a AI4 nad stanicí v7 (AI6 navíc slyšení přes místnosti) |
| E2E test 3 s legacy pipeline (`render-perf.spec.js`) | tokeny overlaye high/low | test 3 s profily pipeline A4 |
| E2E 15 ve variantě poolovaných meshí | nulové alokace při střelbě | test 15 s instancovanými projektily |
| E2E kopie 7, 16, 17 ve `world.spec.js` | zdroje, komora/kyslík/věžička, únik | původní testy 7 (`render-perf`), 16 a 17 (`gameplay`, 17 rozšířený o krok cíle „únik“) |
| E2E N1 v `render-perf.spec.js` (oba profily; F2-4, duplicita) | žádný nový shader po prewarmu | N1 ve `visuals.spec.js`: stejná sekvence navíc s AO, efekty D9, baterkou a zásahem hráče; převzal kontroly reportu prewarmu (`shadows`, `programsAfter ≥ programsBefore`) |
| E2E legacy vzhled, baterka s legacy poolem, varianty `visuals:v7,world:legacy` (`visuals.spec.js`) | legacy vzhled a degradovaný režim | testy vzhledu v7 (materiály, test 7, N10, N1 v obou profilech) |
| Unit `station-layout` | `validate`, BFS oktagonu | `world-generator`, `world-contract` |
| Unit `floor-walk` | analytická mřížka oktagonu | `walk-grid`, `world-integrity` |
| Unit `station-segment` | utěsnění segmentů oktagonu | `world-walls` |
| Unit `navigation` | BFS, `NavRouter` | `ai-nav-graph` (A*, Dijkstra, flow field) |
| Unit `perception` | LOS přes přepážku, `alertEnemiesBySound`, `canEnemySeePlayer` | `ai-los` (přenesené případy), `ai-hearing`, `ai-senses` |
| Unit `legacy-light-pool` | legacy pool, žádné `PointLight` v herních souborech | `light-pool` (stálá sada světel), `source-rules` |
| Unit `config-shape` + snímek v `tests/unit/fixtures/` | hodnoty po rozdělení `config.js` (jen fáze F0) | `config-core` (skládání sektorů) |
| Unit legacy části `world-contract`, `providers`, `render-install`, `materials`, `visuals*`, `pipeline-profile`, `room-visibility` | legacy adaptér, legacy výchozí sloty, degradované režimy | stejné soubory nad v7 |
| Unit AI nad oktagonem (`ai-runtime`, `ai-director`, `ai-level-adapter`, `ai-engage`, `enemy-rig`) | runtime AI v Node | stejné testy nad stanicí v7 (`ai-runtime-helpers.js#stationWorld`) |

## Audit závislostí (ruční, před vydáním)

```bash
.venv/bin/pip install pip-audit bandit
.venv/bin/pip-audit -r requirements.txt
.venv/bin/bandit -q -r app -x app/static
npm audit
```

## Manuální checklist

Spouštěj na skutečném GPU na vysoké i nízké kvalitě (přepínač v menu, platí po novém
načtení), ideálně s `/?debug=1`.

Start a výkon:
- Login odmítne prázdné a příliš dlouhé jméno; po přihlášení se renderer připraví už v menu.
- Overlay hlásí na VYSOKÉ `COMPOSER` a `SHADOW ON` (`SSAO ON`, dokud ho adaptivní rozlišení
  nevypne), na NÍZKÉ `DIRECT`, `SSAO OFF`, `SHADOW OFF`. `PROG` je nejvýš 48 (vysoká) a 32 (nízká)
  a během hry se k němu nepřidá `(+n)`.
- **Žádný záškub** při první střele každé zbraně, prvním sebrání zbraně a lékárničky, výbuchu sudu,
  příchodu nového typu nepřítele, u věžičky ani při spuštění přechodové komory, na nízké i vysoké kvalitě.
- Na displeji do 100 Hz hlásí overlay `CAP off` a hra kreslí každý snímek displeje (75, 90, 100 fps);
  na 120 Hz `CAP 60`, na 144 Hz `CAP 72`. `SCALE` na vysoké kvalitě neklesne jen kvůli rychlejšímu
  displeji pod 0,85 a `SSAO` zůstane zapnuté.
- S vypnutou hardwarovou akcelerací (bez WebGL) ukáže menu po startu českou hlášku a zůstane ovladatelné.
- V konzoli je s `?debug=1` po načtení sektoru `[ORION-9] bake` s `mode: "worker"` a `[ORION-9] atmosphere`,
  žádné chyby ani porušení CSP; síťový panel neobsahuje požadavky na externí domény.
- Kvalita, jas a kamerové volby zůstanou po obnovení stránky uložené.

Stanice, cíle a mapa:
- Hráč začíná ve výtahu čelem ke dveřím, HUD ukazuje `SEKTOR x/9` a řádek „CÍL …“.
- Minimapa v rohu ukazuje okolí, šipku hráče a směr k cíli; navštívené místnosti se odkrývají.
- `N` otevře mapu stanice s legendou a „CÍL: …“, `N` nebo `Esc` ji zavře; s otevřenou mapou jde
  dál chodit a střílet; levý sloupec HUD, středové hlášky a senzor pohybu se s otevřenou mapou skryjí.
- Senzor pohybu je vrstva rohové minimapy (sever nahoře, dosah 34 m) a ukazuje jen vetřelce:
  červená tečka, kroužek = boss, blikající trojúhelník = lovec na stropě, tlumená značka = stojící
  kontakt. Předměty (zelené kosočtverce) a přeživší (modré křížky) kreslí jen minimapa a mapa stanice.
- V kroku „Dočisti sektor“ míří cíl na nejbližšího vetřelce a poslední tři jsou na obou mapách vidět
  bez ohledu na dosah senzoru; řádek HUD zní „VETŘELCI n“.
- U terminálu se objeví „[E] AKTIVUJ TERMINÁL“; aktivace přidá +150, odemkne arénu, odkryje plán
  sektoru na mapě a směrové tabule na křižovatkách přepne na arénu.
- Vstup do arény přivolá bosse a dveře arény se za hráčem zamknou; po porážce bosse se odemknou.
- Dveře se otevírají před hráčem i nepřáteli; zavřené dveře blokují výhled i střely. Střela vedená nad
  nízkou rekvizitou (lavice, konzole) ji přeletí.
- Po dočištění sektoru ukáže souhrn řádek „Průzkum“; při prozkoumání aspoň 90 % přibude +100.
- Hráč ani nepřátelé neprojdou zdmi, rekvizitami, zavřenými dveřmi, raketoplánem v hangáru ani
  zábradlím reaktoru; na podlaze nejsou díry a za okny jsou vidět hvězdy a planeta.

Baterka a vzhled:
- `Q` přepíná baterku, HUD ukazuje „BATERKA ZAP/VYP“, nový běh ji zapne; na vysoké kvalitě
  vrhá stín, stěna zblízka se nepřepálí do bílé a počet světel se nemění.
- Vysoká i nízká kvalita jsou čitelné při jasu 50 %, 100 % a 150 %; tmavé sektory zůstávají
  hratelné s baterkou.
- Panely, slzný plech podlahy, rez a štítky jsou zřetelné; stěny mají potrubí, kabely,
  rozvodné skříně a štítky; kovy mají jemné odlesky a nejsou plastové.
- Bloom zasahuje svítidla, oči, displeje a projektily, ne běžné stěny.
- Zbraň v pohledu hráče se houpe při chůzi, má zpětný ráz a dým z hlavně a nezanořuje se do
  zdí ani na nízké kvalitě.
- Otřesy kamery, pohupování a filmové zrno jdou v nastavení vypnout.
- Smrt vetřelce vytvoří mrtvolu nebo fragmenty; výbuch sudu vykreslí ohnivou kouli, kouř,
  jiskry a záblesk.

Nepřátelé:
- V každém sektoru jsou počáteční nepřátelé nejméně 15 m od startu a první 3 s neútočí;
  platí i po restartu a „HRÁT ZNOVU“. Spawny se liší mezi běhy, v `?test=1` jsou deterministické.
- Po startu většina nepřátel hlídkuje nebo se toulá; výstřel přiláká nepřátele ze sousedních
  místností, kroky jen ty nejbližší. Nepřítel za zdí bez výhledu hráče nevidí.
- Vřeštidlo vyhlásí „POPLACH V SEKTORU“, Zhasínač zhasne místnost a oslní, Beran při nájezdu
  hráče odhodí, Kabelovec vyleze z mříže šachty, Mrchožrouti útočí jako roj.
- Stropní lovec začíná hlavou dolů na stropě, varuje skřekem, dopadne na podlahu, několik
  sekund útočí a poté se vrátí; na senzoru minimapy bliká. Jeho škrábání je přes HRTF slyšet z jeho pozice.
- Poslední nepřátelé sektoru vyrazí hráče hledat (režim lov), včetně těch v záloze a stropních lovců.

Herní systémy:
- Brokovnice v sektoru 2 a plamenomet v sektoru 4 správně spotřebovávají munici.
- Sud poškodí okolní cíle a odpálí sousední sudy, ale ne přes zeď; po výbuchu zůstane očouzený vrak.
- `E` aktivuje přechodovou komoru jen jednou; komora bosse jen zraní a nevysaje nepřátele z jiných místností. Kyslíková zóna odečítá
  kyslík a po vyčerpání HP.
- `T` položí nejvýše jednu získanou věžičku, jen na volnou podlahu s výhledem od hráče (jinak hláška
  „Věžičku sem nelze postavit.“); nestřílí přes zdi a po čase nebo munici zmizí.
- Modré křížky přeživších na minimapě zmizí po jejich záchraně.
- Smrt Královny spustí 60s odpočet; únikový modul udělí časový bonus, timeout ukončí hru.
- Po smrti i vítězství se leaderboard obnoví a zobrazí nejvýše deset položek.

## Diagnostika

`/?debug=1` zobrazí overlay (FPS, `ALLOC`, `CALLS`, `TRI`, `GEO`, `TEX`, `PROG`, `SCALE`,
`ROOMS`, `TIER`, `CAP`, stav kláves, `INSIDE` kolider a pozici). Klávesa `0` přepíná kameru
shora pro kontrolu půdorysu. `window.__game.benchmark()` je
dostupný pouze společně s `?test=1`.

`node scripts/perf-probe.mjs` (volby `--gpu`, `--strict`, `--level n`, `--quality high|low`,
`--lean`) spustí vlastní server a v Chromiu změří po prewarmu nové shadery, kompilační události
a nejdelší snímek po událostech, které dřív zasekávaly hru. Měří v režimu `?test=1&render=full`,
tedy produkční obsah a vzhled s deterministickým světem; `--lean` přepne na štíhlý testovací
profil (jen logika, bez produkčního obsahu). Bez `--gpu` běží na softwarovém SwiftShaderu,
kde časy snímků nic neříkají a smysl má jen počet shaderů.

Sondy v `scripts/probes/` (jas snímků při chůzi, průchod dveřmi, odlesky ve skle, chování AI
za rekvizitou, pronásledování a výška bossů) vlastní server nespouštějí: připojí se k ručnímu
serveru s `ENABLE_TEST_API=true` na portu `PROBE_PORT` (výchozí 4174) a výsledky uloží do
`test-results/probes/`. Běží v headless Chromiu se skutečnou GPU přes ANGLE Metal, tedy na
macOS. Přehled je v `CLAUDE.md`, parametry v hlavičce každého skriptu.

Statické assety se servírují s `Cache-Control: no-cache` a HTML odkazuje CSS/JS
s `?v=<app_version>`, aby se po deployi nemíchaly staré a nové ES moduly.
