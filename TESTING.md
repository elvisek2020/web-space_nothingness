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

Skript postupně spustí pytest, Vitest a Playwright. E2E server používá
samostatnou databázi `/tmp/vetrelci-stanice-e2e.sqlite` a deterministický
režim `?test=1`. Testovací API `window.__game` existuje jen s tímto parametrem a zároveň se serverem spuštěným s `ENABLE_TEST_API=true` (nastavuje `playwright.config.js`).
Composer je v testovacím režimu záměrně vypnutý a vizuály používají levnější
profil; gameplay a kolize se nemění.

Bezpečnostní testy (`tests/test_security.py` + E2E):
- hlavičky a CSP na všech typech odpovědí, nonce importmapy sedí s CSP a rotuje
- žádné inline skripty kromě importmapy, žádné inline handlery ani externí zdroje
- `/api/docs` a `/openapi.json` skryté mimo `DEV_MODE`, path traversal na `/static`
- jméno bez bidi/zero-width/řídicích znaků, NFC, striktní typy (bool/řetězec → 422)
- SQL injection uložena doslova, escapování v atributu leaderboardu
- limit těla 1 KiB (Content-Length i chunked), rate limit `429` + `Retry-After`
- `/health` 200 a 503 při nedostupné DB bez úniku detailů
- E2E: plná hra (composer, HTMX, fetch) pod CSP bez jediné violation

Herní a UI regresní testy (Vitest `gameplay-fixes` + E2E):
- natočení nepřátel = `lookAt`, model nikdy vzhůru nohama, zorné pole ve všech 8 směrech
- přechodová komora boss jen zraní, sonda zaseknutí < poloměr pohybu, strop povolávání
- validace jména a české chybové hlášky (stejná pravidla jako server)
- E2E: žebříček se obnoví na všech třech obrazovkách, chyba načtení, rozložení 1280×720
- E2E: nulové skóre se neukládá, opakování uložení po výpadku sítě, fokus hlavního tlačítka
- E2E: kyslíkové zóny na podlaze a ubírají O₂, sběr pickupu vodorovně, plazivci při sebedestrukci uvnitř stanice, žádné teleporty u stěn

Vylepšení v6 (Vitest `progression` + pytest `test_runs`/`test_leaderboard`/`test_migration`/`test_errors` + E2E):
- kombo, statistiky, bonus bez zranění, upgrady s limity, denní seed
- nastavení: normalizace uložených dat, přemapování bez duplicit, české popisky kláves
- navigační graf (BFS, vstupní uzel s výhledem), jednorázové tipy, fronta hlášek HUD
- tokeny běhu: podpis, platnost, denní den, věrohodnost, jednorázovost (409), pořadí, migrace DB
- E2E: nastavení a přemapování přežije reload, upgrady a přenos věžičky, kombo v HUD,
  přehřátí pulzní pušky, lišta zbraní, zvýraznění a pořadí uloženého skóre,
  denní mise (registrace + briefing), záložky žebříčku, česká stránka 404

E2E server běží s `MIN_SECONDS_PER_SECTOR=0` a vysokými rate limity
(`playwright.config.js`), protože testy přeskakují sektory přes testovací API.

Audit závislostí (ruční, před vydáním):

```bash
.venv/bin/pip install pip-audit bandit
.venv/bin/pip-audit -r requirements.txt
.venv/bin/bandit -q -r app -x app/static
npm audit
```

Nové regresní testy (v5.1):
- Unit: rohové spoje blokují únik; `findCornerBreaches` na 9 levelech; hub + 2 tunely v BFS
- E2E: `checkCornerIntegrity`; ring↔hub oběma tunely; boss aréna v `hub-core`

Nové regresní testy (v5):
- Unit `station-segment`: AABB pohyb v rovnému i 45° segmentu
- Unit `station-layout`: 8segmentový oktagon, validate/BFS, floor/wall
- E2E: floor/wall integrity, ring→module, boss arena, spawn multi-seed (stejné API jako v4.2)

Nové regresní testy (v4.2):
- Unit `station-layout`: `validate()` + BFS start→každý modul na 9 levelech
- E2E průchod ring→tunnel→module a zpět (`isInsideModule`) na všech modulech
- E2E spawn multi-seed bez `insideCollider` + `rescueStuckEnemies`
- E2E boss po `clearLivingEnemies` — spawn na dosažitelné aréně + HUD `#boss-warning`
- Wall integrity (`checkWallIntegrity`) + absence `ring-trim`, přítomnost `hull-shell`

Nové regresní testy (v4.1):
- E2E skutečný keyboard vstup (`KeyW/A/S/D`) bez pointer locku v `?test=1`
- Celistvost podlahy přes `window.__game.checkFloorIntegrity()` na všech 9 levelech
- Sustained fire: po warm-upu poolu `getFrameAllocations() === 0`
- Unit OBB vs inflated AABB a `floor-walk` analytická mřížka
- Pytest ověřuje `Cache-Control: no-cache` a `?v=` cache bust v HTML

Jednotlivé vrstvy lze spustit samostatně:

```bash
python3 -m pytest
npm run test:unit
npm run test:e2e
```

## Manuální checklist

- Login odmítne prázdné a příliš dlouhé jméno.
- Vysoká i nízká kvalita jsou čitelné při jasu 50 %, 100 % a 150 %.
- VYSOKÁ kvalita hlásí v debug overlayi `COMPOSER`, `SSAO ON`, `SHADOW ON`;
  NÍZKÁ hlásí `SSAO OFF`, `SHADOW OFF`.
- Bloom zasahuje emissive pásy, oči, displeje a projektily, nikoli běžné stěny.
- Panelové spáry, podlahový protiskluz a štítky beden/sudů jsou zřetelné.
- Kovové povrchy mají jemné environment odlesky a nejsou ploché ani plastové.
- Smrt vetřelce vytvoří fragmenty a částice; sud vytvoří kouř a rázovou vlnu.
- Kvalita a jas zůstanou po obnovení stránky uložené.
- Hráč ani nepřátelé neprojdou zdmi, bednami, lodí, reaktorem, modulem ani přepážkou tunelu.
- V každé ze 9 sekcí jsou počáteční nepřátelé nejméně 15 jednotek od startu a první
  3 sekundy neaggrují ani neútočí; platí také po restartu a „HRÁT ZNOVU“.
- Nepřítel za přepážkou bez LOS neaggruje; výstřel v doslechu ho přitáhne.
- Spawny se liší mezi běhy; v `?test=1` jsou deterministické (`getSpawnSeed()`).
- HUD zobrazuje `SEKTOR x/9`.
- Stropní lovec začíná hlavou dolů na stropě, varuje skřekem, dopadne na
  podlahu, několik sekund útočí a poté se vrátí. Na radaru nahoře bliká.
- Škrábání stropního lovce je přes HRTF slyšet z jeho skutečné pozice nad hráčem.
- Podlahové spáry, rošty a úniková trasa nejsou emissive; hlavní světlo vychází
  ze stropních fixture a startovní výklenek má vlastní stropní světlo.
- Brokovnice v levelu 2 a plamenomet v levelu 4 správně spotřebovávají munici.
- Sud poškodí okolní cíle a odpálí sousední sudy.
- `E` aktivuje airlock jen jednou; O₂ zóna odečítá kyslík a po vyčerpání HP.
- `T` položí nejvýše jednu získanou věžičku; věžička po čase nebo munici zmizí.
- Modré body radaru zmizí po záchraně přeživších.
- Smrt Královny spustí 60s odpočet; modul udělí časový bonus, timeout ukončí hru.
- Po smrti i vítězství se leaderboard obnoví a zobrazí nejvýše deset položek.
- Síťový panel neobsahuje požadavky na externí domény.

Pro diagnostiku lze použít `/?debug=1`; růžové wireframy zobrazí OBB a overlay
FPS, `ALLOC`, stav kláves, `INSIDE` kollidér a pozici. Klávesa `0` přepíná
top-down kameru pro kontrolu půdorysu. `window.__game.benchmark()` je dostupný
pouze společně s `?test=1`.

Statické assety se servírují s `Cache-Control: no-cache` a HTML odkazuje CSS/JS
s `?v=<app_version>`, aby se po deployi nemíchaly staré a nové ES moduly.
