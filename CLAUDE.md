# Vetřelčí stanice: mapa projektu pro agenty

3D FPS v prohlížeči (generovaná vesmírná stanice, 9 sektorů, 14 typů nepřátel). Podrobnosti
jsou v `README.md` (funkce, konfigurace, nasazení) a `TESTING.md` (testovací režim, API,
výkonové brány). Tenhle soubor říká, kde co je a jak pracovat levně a bez slepých uliček.

## Stack

- Server: FastAPI + Jinja2 + HTMX, SQLite (`app/main.py` routy a CSP, `app/security.py`
  tokeny běhů a limity, `app/db.py`, `app/models.py`). Jediná stránka `app/templates/index.html`.
- Klient: Three.js r185 jako ES moduly bez buildu (`app/static/libs/`, importmap v `index.html`),
  textury a pečení světla v modulových workerech.
- CSP s nonce: žádné inline skripty, styly ani `on*=` handlery, žádné `eval`, workery jen
  ze `'self'`. Hlídá `tests/unit/source-rules.test.js` (i nativní `confirm`/`alert`/`prompt`).

## Kde co je (`app/static/js/`)

| Složka | Obsah |
|---|---|
| `main.js` | bootstrap: sestaví `ctx` a zavolá moduly |
| `game/` | kontext, herní smyčka (`loop.js`), sekce a přechody sektorů (`level-runtime.js`, `session.js`), skóre, ztráta kontextu |
| `world/` | generátor stanice (`generator/`: místnosti, interiér a rekvizity v `interior.js`, nav graf), stavba scény (`build/`), kolize, dveře, viditelnost místností, cíle sektoru |
| `ai/` | mozek (`brain.js`), smysly a sluch, taktiky, nav graf a chodná mřížka (`grid-path.js`), typy nepřátel (`types/`), běh agentů (`runtime/enemy-manager.js`), modely a kostry (`models/`) |
| `render/` | pipeline a post-processing, pool světel (`light-pool.js`), osvětlení (`lighting-rig-v7.js`), materiály, baterka, adaptivní rozlišení, prewarm shaderů |
| `visuals/` | textury (recepty a workery), pečení světla, vybavení stěn, efekty, zbraně v pohledu, zvuk |
| `ui/` | menu a obrazovky, modální dialog (`dialog.js`), minimapa a velká mapa (`minimap*.js`), nastavení |
| `config/` | všechna čísla hry: nepřátelé, zbraně, sektory, vzhled, rozpočty vykreslování |
| `test-api/` | `window.__game` pro `?test=1` (core, world, ai, perf, visuals) |
| kořen | `player.js`, `hud.js`, `enemies.js`, `systems.js`, `barrels.js`, `pickups.js`, `progression.js`, `score-ceiling.js` (strop skóre sdílený s backendem) |

Velké soubory čti cíleně (`grep -n`, pak `Read` s offsetem): `ai/runtime/enemy-manager.js`
(≈ 3 400 řádků), `ai/brain.js`, `render/light-pool.js` (≈ 2 000), `player.js`,
`visuals/fx/impact-fx.js`, `world/generator/interior.js`, `ui/minimap.js`.

Návrhové dokumenty v7 (`_docs/redesign/01`–`05`, kód na ně odkazuje jako „doc 02“ nebo
„03 §8.8“) a zápisy postupu (`_docs/redesign/progress/`) jsou mimo git.

## Testy

| Co | Příkaz | Doba |
|---|---|---|
| pytest (207) | `.venv/bin/python -m pytest -q` | 1 s |
| Vitest (96 souborů) | `npx vitest run` nebo `npx vitest run tests/unit/<soubor>` | 13 s |
| E2E jeden soubor | `PW_PORT=<port> npx playwright test tests/e2e/<soubor>` | 1–10 min |
| E2E celá sada (92) | `PW_PORT=<port> npx playwright test` | ≈ 21 min (`render-perf` sám 10) |

- Při práci pouštěj jen dotčené unit testy a dotčený E2E soubor. Celou E2E sadu jednou na konci.
- `PW_PORT` dává každému běhu vlastní server a SQLite v `/tmp`, takže běhy na různých portech
  se nepřekážejí. Během E2E nespouštěj měření na GPU: zátěž shazuje testy na časových limitech.
- Prahy testů nepovoluj, abys prošel. Oprav chování (výjimka jen s doloženým důvodem v komentáři).
- `.venv` se rozbije po upgradu Pythonu z Homebrew; pak ji vytvoř znovu podle `README.md`.

## Ruční server

```bash
DB_PATH=/tmp/orion-manual.db SCORE_RATE_LIMIT=1000 RUN_RATE_LIMIT=1000 MIN_SECONDS_PER_SECTOR=0 \
ENABLE_TEST_API=true .venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 4174
```

Proměnná je `DB_PATH` (ne `DATABASE_PATH`). Databázi nedávej do repa.

## Testovací režim: chytáky

Úplný popis je v `TESTING.md` („Testovací režim“, „Testovací API“). Nejčastější slepé uličky:

- `?test=1` je štíhlý profil (nízká kvalita, bez post-processingu). Produkční vzhled a obsah
  kreslí `?test=1&render=full`. Před měřením počkej na `getVisualStats().bake.mode !== "pending"`.
- Nepřátelé se objeví jen se `skipToLevel(n, { spawnEnemies: true })`.
- Simulace jde dál jen přes `tickGame(dt)`, kreslí `renderFrames(n)`.
- Prewarm shaderů se sám nespustí (`__game.prewarm()`). Bez něj neplatí počty programů ani
  měření prvního výstřelu.
- Testovací režim nemá adaptivní rozlišení ani strop snímků. Změnu měřítka vyvolá
  `requestAdaptiveScaleForTest(scale)`.
- `setPlayerPos` umí hráče postavit do rekvizity (baterka pak dává bílé přepálení). Ověř to přes
  `isInsideAnyCollider({ x, z })`: bere objekt, ne dvě čísla.
- `setViewForTest(yaw, pitch)`: směr vpřed je (−sin yaw, −cos yaw). `move(direction, seconds)`
  se pohybuje v osách světa.

## Měření (výkon, jas, chování)

- Jen headless Chromium z Playwrightu se skutečnou GPU (`GPU_ARGS` v `scripts/probes/lib.mjs`,
  `channel: "chromium"`). Pointer lock tam po kliknutí funguje.
- Panel prohlížeče v aplikaci je skrytý (`document.hidden`): pointer lock selže a hra se pozastaví.
  Hodí se jen na statické snímky přes testovací API.
- Rozpočty: shaderové programy ≤ 48 high / ≤ 32 low (naměřeno 45 / 32), 0 kompilací po prewarmu,
  pevná sada světel (pool 6 bodových světel na high, 3 na low; efekty nepřidávají světla),
  žádný snímek nad 50 ms. Ostatní rozpočty v `TESTING.md` („Výkonové brány“).
  Kontrola: `node scripts/perf-probe.mjs --gpu --strict --level <n>`.

### Sondy (`scripts/probes/`)

Pracují proti běžícímu ručnímu serveru (`PROBE_PORT`, výchozí 4174). Výsledky ukládají do
`test-results/probes/` (`PROBE_OUT`). Parametry popisuje hlavička každého souboru.

| Sonda | Co měří |
|---|---|
| `walk-frames.mjs` | produkční stránka, autopilot chodí stanicí: jas každého snímku, černé snímky, změny rozlišení, intervaly snímků |
| `door-run.mjs` | běh dveřmi rychlostí hry: jas po vstupu, výkon baterky, propady světel poolu |
| `glass.mjs` | odlesky světel v oknech: snímky a podíl skla a bloomu na jasu |
| `ai-shelf.mjs` | nepřítel za rekvizitou bez výhledu: za jak dlouho si všimne a dojde k hráči, jak dlouho stál |
| `ai-pursuit.mjs` | boss v boji, hráč zajde za roh nebo do jiné místnosti: doba do kontaktu, stavy, zaseknutí |
| `boss-height.mjs` | výška bossů nad zemí v každém ticku boje (S1–S9) |

Měřicí skript, který se může hodit znovu, ulož sem, ne do dočasné složky.

## Pravidla projektu

- Texty pro hráče česky se správnou diakritikou. Terminologie: „sektor“, ne „sekce“.
- AI: sonda zaseknutí musí být menší než poloměr pohybu (`STUCK_PROBE_RATIO < MOVE_RADIUS_RATIO`).
  Nepřátele natáčej přes `headingTowards()` nebo `_face()`, ne `Object3D.lookAt`.
- Nulové skóre server odmítá (422). E2E proto volají `forceGameOver(score)` s nenulovým skóre.
- Po změně statických souborů zvyš `app/static/version.json` (`RRRRMMDD.HHMM`) ve stejném commitu.
- Commit a push jen na výslovný pokyn. Přímo do `main`, bez `--amend` a force push. `.env`,
  `_docs/` ani `_backup/` necommituj. Při vydání se `## Nevydáno` v `CHANGELOG.md` mění na nadpis verze.
- CI (`.github/workflows/docker.yml`) pouští pytest a Vitest a pak staví multi-arch image do GHCR.
