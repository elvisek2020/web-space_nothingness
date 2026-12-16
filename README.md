# Vetřelčí stanice

Single-player 3D FPS v prohlížeči. Hráč jako poslední člen posádky čistí devět
sektorů stanice ORION-9, bojuje s různými druhy vetřelců a ukládá skóre do
serverového žebříčku.

Stanice, textury, modely nepřátel i zvuky vznikají procedurálně přímo v prohlížeči.
Hra za běhu nevyžaduje žádné CDN, externí služby ani stahované assety.

## Funkce

### Stanice a cíle

- devět sektorů ORION-9 (dokovací uzel → sklad → laboratoř → … → reaktorové jádro),
- každý sektor je **procedurálně generovaná stanice** z místností, chodeb, křižovatek
  a údržbových šachet: 3 400–6 200 m² a 12–48 místností (velín, serverovna, ošetřovna,
  kryogenika, laboratoř, hydroponie, sklad, strojovna, hangár, vyhlídka, aréna a další),
- klasický běh má pokaždé jinou stanici, **denní mise** stejnou pro všechny posádky
  v daný den a vlastní denní žebříček,
- cíle sektoru: najít a aktivovat terminál (`E`, odemkne arénu a stáhne plán sektoru),
  vstoupit do arény k bossovi (aréna se za hráčem uzamkne) a dočistit sektor; v sektoru 9
  po porážce Královny zbývá 60 s na útěk k únikovým modulům,
- automatické dveře a poklopy, směrové tabule na křižovatkách ukazují aktuální cíl,
- **minimapa** v rohu (prozkoumané místnosti, cíl a trasa k němu, předměty a přeživší) se
  **senzorem pohybu** (vetřelci do 34 m: tečka, kroužek = boss, blikající trojúhelník = lovec
  na stropě) a **mapa stanice** na `N`; hra při otevřené mapě běží dál a střílet jde i s ní,
- **baterka** na `Q` (na vysoké kvalitě vrhá stín), stav ZAP/VYP v HUD,
- výbušné sudy, přechodová komora, kyslíkové zóny, věžička a záchrana přeživších.

### Nepřátelé

- 14 druhů: Plazivec, Stropní lovec, Lovec, Plivač a nově Mrchožrouti (roj), Vřeštidlo
  (křikem vyhlásí poplach), Beran (nájezd s odhozem hráče), Kabelovec (číhá v šachtách)
  a Zhasínač (zhasíná světla a oslňuje),
- bossové Alfa plazivec (v sektoru 6 Alfa smečka), Matka lovců, Štítonoš (v sektoru 7
  dvojice), Strážce reaktoru se Zmutovaným plivačem a ve finále Královna roje,
- nepřátelé hlídkují a toulají se po stanici ještě před odhalením hráče, vidí jen
  v zorném poli a s volným výhledem, slyší přes místnosti a dveře (výstřel přiláká okolí,
  kroky jen nejbližší), loví ve smečkách s obchvatem a útočí na střídačku, prohledávají
  poslední známé místo, lezou šachtami a poslední přeživší vyrazí hráče hledat,
- procedurální modely s kostrou a krokováním nohou, mrtvoly a fragmenty,
- hlasitá palba přivolá posily, elity mohou upustit munici nebo lékárničku,
  bossové pod 50 % HP zuří.

### Hra a rozhraní

- pulzní puška (s přehříváním), brokovnice a plamenomet s municí platnou po celý běh;
  modely zbraní v pohledu hráče s houpáním, zpětným rázem a dýmem z hlavně,
- kombo (až ×2 body), bonus za sektor bez zranění, za terminál (+150) a za prozkoumání
  aspoň 90 % sektoru (+100); statistiky po sektoru i na konci běhu,
- vylepšení mezi sektory (pancíř, zásobování, věžička), nepoužité sady věžičky se přenáší,
- HUD: řádek aktuálního cíle, segmentovaný ukazatel zdraví, lišta zbraní, značka a směr
  zásahu, varování při nízkém HP, „POPLACH V SEKTORU“ a fronta hlášek,
- řádek „VETŘELCI n“ se zbývajícími vetřelci; při dočišťování sektoru míří cíl na nejbližšího
  a poslední tři jsou vidět na mapě, jednorázové nápovědy,
- nastavení: citlivost myši, invertovaná osa Y, FOV, hlasitost, přemapování kláves, jas,
  kvalita, otřesy kamery, pohupování při chůzi a filmové zrno,
- celá obrazovka, pauza s nastavením a možností vzdát misi,
- FPS ovládání přes Pointer Lock API a kolize se substeppingem.

### Vzhled, zvuk a výkon

- PBR materiály z procedurálních textur generovaných v modulových Web Workerech,
- svítidla podle tématu sektoru (blikající, nouzová a mrtvá světla), předpočítané
  odražené světlo (pečení ve workeru), okolní zastínění GTAO, bloom, tone mapping AgX,
  barevné ladění, viněta a filmové zrno,
- detailní vybavení stěn (potrubí, kabely, rozvodné skříně, štítky) a hvězdy s planetou
  za okny,
- prostorový zvuk: dozvuk podle typu místnosti, ventilace, hlasy nepřátel přes HRTF,
- pevná sada světel ve scéně (výstřel ani baterka nepřidají světlo), předehřátí shaderů
  při načítání, takže první výstřel ani nový nepřítel nezpůsobí záškub,
- vykresluje se jen to, co je vidět z aktuální místnosti; adaptivní rozlišení, výchozí
  kvalita podle GPU a strop snímků podle displeje (do 100 Hz každý snímek, 120 Hz → 60 fps,
  144 Hz → 72 fps),
- ztráta grafického kontextu hru pozastaví a po obnově se shadery i textury připraví znovu.

### Server

- top 10 žebříček (celkový a denní) v SQLite se zvýrazněním vlastního záznamu a pořadím,
- podepsaný token běhu a kontrola věrohodnosti skóre na serveru,
- FastAPI + Jinja2 + HTMX, lokálně uložené Three.js (r185) a HTMX,
- cache busting: `Cache-Control: no-cache` + `?v=` u assetů (žádný mix starých/nových ES modulů),
- non-root Docker image s healthcheckem.

## Lokální spuštění

Požadavky: Python 3.12+ a počítač s klávesnicí a myší. Node.js je potřeba
pouze pro vývojové testy, nikoli pro běh hry.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
DB_PATH=./data/scores.db uvicorn app.main:app --reload
```

Hra bude dostupná na `http://localhost:8000`.

Výchozí ovládání: `WASD`/šipky pohyb, myš rozhlížení, levé tlačítko palba,
`1`/`2`/`3` nebo kolečko přepínání zbraní, `E` interakce (terminál, přechodová
komora), `T` věžička, `Q` baterka, `N` mapa stanice, `M` zvuk, `F` celá obrazovka
a `Esc` pauza (zavře i mapu). Klávesy, citlivost, FOV, hlasitost, jas, kvalita
a kamerové efekty jdou změnit v **Nastavení a ovládání** (menu i pauza) a ukládají
se do `localStorage`.

VYSOKÁ kvalita kreslí přes post-processing (MSAA 4×, okolní zastínění GTAO, bloom,
barevné ladění), baterka vrhá stín a pixel ratio je nejvýš 1,5. NÍZKÁ kreslí přímo
do plátna bez post-processingu a bez stínů, s pixel ratio 1 a menšími texturami.
Bez uložené volby se kvalita vybere podle GPU (integrované GPU dostane střízlivější
vysokou kvalitu, softwarový renderer nízkou). Obě kvality drží konstantní počet
světel a shaderů; změna kvality se aplikuje při dalším načtení hry.

## Docker

Volitelně vytvoř lokální konfiguraci:

```bash
cp .env.example .env
mkdir -p data
```

Na Linux hostiteli nastav oprávnění volume pro non-root uživatele:

```bash
sudo chown -R 1000:1000 ./data
```

Sestavení a spuštění:

```bash
docker compose up -d --build
docker compose ps
```

Hra poběží na `http://localhost:8080`. Healthcheck kontejneru volá `GET /health`
(ověřuje i SQLite). Verze se udržuje ručně v `app/static/version.json` ve formátu
`RRRRMMDD.HHMM` a zvyšuje se při každém vydání:

```bash
printf '{"version": "%s"}\n' "$(date +%Y%m%d.%H%M)" > app/static/version.json
```

## Konfigurace

| Proměnná | Výchozí hodnota | Význam |
|---|---|---|
| `DB_PATH` | `/app/data/scores.db` | Cesta k SQLite databázi |
| `TZ` | `Europe/Prague` | Časová zóna kontejneru |
| `APP_NAME` | `Vetřelčí stanice` | Název zobrazený v UI |
| `SCORE_MAX` | `1000000` | Serverový strop přijatého skóre |
| `RUN_RATE_LIMIT` | `30` | Max. nových běhů (`POST /api/runs`) z jedné IP za minutu |
| `RUN_TOKEN_SECRET` | — | Volitelný HMAC klíč tokenů běhu (≥ 32 znaků); bez něj se vytvoří `.run-secret` vedle databáze |
| `MIN_SECONDS_PER_SECTOR` | `30` | Minimální čas na dokončený sektor při kontrole věrohodnosti (0 = vypnuto) |
| `SCORE_CEILING_SCALE` | `1.0` | Násobitel tabulky stropů skóre podle dosaženého sektoru (viz níže); 1 = vypočtená tabulka, větší číslo strop uvolní |
| `VICTORY_BONUS_MAX` | `2000` | Max. bonus navíc za vítězství v sektoru 9 |
| `SCORE_RATE_LIMIT` | `10` | Max. uložených skóre z jedné IP za minutu (nad limit `429`) |
| `DEV_MODE` | `false` | `true` zapne OpenAPI dokumentaci na `/api/docs`; v kontejneru vždy `false` |
| `ENABLE_TEST_API` | `false` | Jen pro Playwright: povolí `?test=1` s `window.__game` (godmode, přeskok levelu). V produkci nikdy |

Soubor `.env` se necommituje. Projekt nevyžaduje žádné tajné údaje.

## API

- `GET /` – Jinja2 shell hry.
- `POST /api/runs` – `{"mode":"classic"|"daily"}` zaregistruje běh při startu a vrátí
  podepsaný `token` (u denní mise i `day` a `seed` pro stejnou stanici pro všechny).
- `POST /api/scores` – uloží JSON `{"name":"Ripley","score":1250,"level":4,"victory":false,"token":"…"}`
  a vrátí i `rank` (pořadí v žebříčku). Každý token jde uložit jen jednou (`409`).
- `GET /partials/leaderboard?mode=classic|daily&highlight=<id>` – HTML partial s top 10
  (celkový, nebo dnešní denní mise) a zvýrazněným vlastním záznamem.
- `GET /health` – healthcheck pro Docker (`{"status":"ok"}`, při nedostupné DB `503`).
- `GET /api/docs` – OpenAPI dokumentace, jen při `DEV_MODE=true`.
- Neznámé stránky mimo `/api` vrací českou chybovou stránku 404/500, `/api/*` JSON.

Jméno se normalizuje (NFC), trimuje a musí mít 1–20 znaků bez řídicích
a neviditelných znaků (bidi override, zero-width apod.). Skóre i úroveň musí být
celá čísla (JSON number, ne řetězec ani bool), skóre kladné a pod `SCORE_MAX`,
úroveň 1–9. Běh bez bodů server odmítne (`422`, „Bez bodů se záznam do žebříčku
neukládá.“) ještě před ověřením tokenu; hra takový běh ani neodesílá. Tělo požadavku
na `/api/*` má limit 1 KiB (`413`), ukládání skóre je omezené na `SCORE_RATE_LIMIT`
za minutu z jedné IP (`429` s `Retry-After`).

Skóre musí nést token běhu (HMAC, platnost 6 h). Server odmítne skóre, které
neodpovídá průběhu: rychleji než `MIN_SECONDS_PER_SECTOR` na dokončený sektor, víc než
strop pro dosažený sektor (+ `VICTORY_BONUS_MAX` při vítězství), víc než 500 bodů
v sektoru 1 dřív než `MIN_SECONDS_PER_SECTOR` po startu běhu, nebo vítězství mimo
sektor 9. Leaderboard je veřejný a bez účtů; tyto kontroly zvedají laťku, ale u čistě
klientské hry nemohou úplně zabránit záměrně podvrženým výsledkům.

Limity vycházejí z konfigurace hry (`app/static/js/score-ceiling.js`). Pro každý sektor
se spočítá poctivé maximum: všichni nepřátelé včetně bosse, jeho povolaných a posil,
bonus prostředí (sud nebo komora) za každého z nich, kombo ×2, přeživší, bonus bez
zranění, za terminál a za průzkum, to celé s rezervou 1,5×. Strop běhu, který skončil
v sektoru N, je součet stropů sektorů 1 až N zaokrouhlený nahoru na 1 000:

| Dosažený sektor | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 |
|---|---|---|---|---|---|---|---|---|---|
| Strop skóre | 4 000 | 10 000 | 16 000 | 22 000 | 30 000 | 39 000 | 50 000 | 62 000 | 78 000 |

Nejvíc dá sektor 9 (65 nepřátel včetně Královny roje, 10 678,5 bodu, s rezervou
16 018). Vítězství přidá nejvýš 60 s × 10 bodů × kombo 2 × 1,5 = 1 800, zaokrouhleno
na 2 000. Sektor v7 znamená projít stanici a zabít všechny nepřátele včetně bosse,
cesta ke bossovi má přes 120 m, proto je minimum 30 s na sektor. Tabulka je
v `app/main.py` (`SCORE_CEILING_BY_LEVEL`) a zrcadlí ji `app/static/js/config/limits.js`;
když se změní balanc nebo přibude zdroj bodů, testy (`score-ceiling.test.js`,
`test_limits_match_frontend`) selžou, dokud se tabulka nepřepočítá. Proměnná
`SCORE_CEILING_SCALE` celou tabulku násobí (nouzové uvolnění bez nového nasazení).
Dřívější `SCORE_PER_SECTOR_MAX` (plochý strop × sektor) už server nečte; je-li
nastavená, při startu to jen zapíše do logu.

Při upgradu se stávající databáze při startu sama doplní o sloupce `mode`, `day`,
`victory` a `run_id` (staré záznamy patří do celkového žebříčku).

### Bezpečnostní hlavičky

Každá odpověď nese `Content-Security-Policy` (jen vlastní origin, inline importmap
přes nonce, žádné `unsafe-inline`/`unsafe-eval`), `X-Frame-Options: DENY`,
`X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`
a `Cross-Origin-Opener-Policy`. HTMX má vypnuté `allowEval` a `allowScriptTags`.
HSTS nastavuje reverzní proxy s TLS.

Rate limit je v paměti procesu a klíčuje podle IP z `X-Forwarded-For`
(uvicorn `--proxy-headers`). Kontejner proto publikuj jen přes reverzní proxy,
jinak si klient může IP podvrhnout.

## Struktura

```text
app/
├── main.py, db.py, models.py, security.py
├── templates/
│   ├── index.html
│   ├── error.html     # česká stránka 404/500
│   └── partials/leaderboard.html
└── static/
    ├── css/app.css, game.css, hud-minimap.css, hud-fx.css
    ├── libs/three.module.js, three.core.js, htmx.min.js
    ├── libs/addons/       # lokální addony Three.js r185 (post-processing, geometrie, utility)
    └── js/
        ├── main.js        # vstup: kontext hry, UI, instalace částí, testovací API jen s ?test=1
        ├── config.js      # barel re-exportů config/*.js (balanc, sektory, limity, rozpočty)
        ├── core/          # RNG, sběrnice událostí, sběrnice hluku, měření výkonu
        ├── game/          # kontext, stav, herní smyčka, sektor, sezení, skóre, poskytovatelé
        ├── world/         # generátor stanice v7, stavba 3D, kolize, dveře, viditelnost, cíle
        ├── ai/            # navigace, smysly, mozek nepřátel, smečky, modely a runtime
        ├── render/        # pipeline, pool světel, předehřátí, materiály, osvětlení, post
        ├── visuals/       # textury, pečení světla, vybavení, efekty, zbraně, atmosféra
        ├── ui/            # obrazovky, HUD, minimapa, nastavení, debug overlay
        ├── test-api/      # window.__game pro Playwright (jen ENABLE_TEST_API + ?test=1)
        └── player.js, enemies.js, systems.js, pickups.js, barrels.js, hud.js, audio.js, api.js, …
data/                  # persistentní SQLite volume
scripts/               # test-all.sh, perf-probe.mjs (měření na skutečném GPU)
tests/                 # pytest, Vitest a Playwright testy
```

## Ověření

```bash
pip install -r requirements-dev.txt
npm install
npx playwright install chromium
./scripts/test-all.sh
docker compose config
docker compose up -d --build
curl -fsS http://localhost:8080/health
```

Podrobný automatický i manuální checklist je v [TESTING.md](TESTING.md).
V síťovém panelu nemají být žádné externí requesty.

## Volitelné CC0 assety

Aktuální build žádné externí modely ani textury nepotřebuje a používá
procedurální fallbacky. Pro budoucí integraci lze připravit:

```text
app/static/assets/
├── models/       # GLTF/GLB modely; měřítko v metrech, transformace bez koliderů
└── textures/     # PBR sady: *_color, *_normal, *_roughness
```

Vizuální asset nesmí měnit hitbox, gameplay rozměr ani AABB. Dokud příslušná
složka neexistuje a není namapovaná v kódu, hra zůstává plně procedurální.

Pro výkonovou diagnostiku spusť `/?debug=1`. Overlay zobrazuje FPS, alokace, draw
calls, trojúhelníky, geometrie, textury, počet shaderů (`PROG n`, při kompilaci za běhu
`(+n)`), měřítko rozlišení, viditelné místnosti, tier GPU, strop fps a aktivní profil
(`COMPOSER` / `DIRECT`). Klávesa `0` přepne kameru shora. Vývojový skript
`node scripts/perf-probe.mjs --gpu --strict` (spustí si vlastní server a Chromium přes
Playwright) změří na skutečném GPU, jestli první výstřel, sebrání předmětu, výbuch,
nový nepřítel nebo přechodová komora nezkompilují shader nebo nevyrobí snímek nad
50 ms. Měří v testovacím režimu `?test=1&render=full`: deterministický svět
a testovací API, ale produkční obsah a vzhled (composer, stíny, textury z workerů,
pečené světlo, vybavení stěn). S `--lean` měří štíhlý testovací profil, který produkci
neodpovídá. Podrobnosti jsou v [TESTING.md](TESTING.md).

Komentáře v kódu odkazují na návrhové dokumenty přestavby v7 ve tvaru „01 §4.3“ až
„05 §7.2“ (výkon, svět, AI, vzhled, architektura). Tyto dokumenty jsou interní a v
repozitáři nejsou (`_docs/` je v `.gitignore`); odkaz slouží jen jako stopa k rozhodnutí,
samotné pravidlo je vždy popsané v komentáři nebo v testu.

## Náhled

Laboratoř v sektoru 3 (stanice testovacího režimu, 1280×800). Snímky jsou z přestavby v7.

VYSOKÁ kvalita:

![Vetřelčí stanice v7 – vysoká kvalita](docs/screenshots/v7-high.png)

NÍZKÁ kvalita:

![Vetřelčí stanice v7 – nízká kvalita](docs/screenshots/v7-low.png)

## Nasazení

### Vývoj (lokální build)

V `docker-compose.yml` je aktivní sekce `build`. Spuštění:

```bash
docker compose up -d --build
```

Rebuild po změnách:

```bash
docker compose up -d --build
```

### Produkce (image z GHCR)

V `docker-compose.yml` zakomentuj `build` a odkomentuj `image`. Na produkci kontejner
nepublikuje žádný port a je jen ve sdílené síti s reverzní proxy:

```yaml
services:
  vetrelci-stanice:
    image: ghcr.io/elvisek2020/web-space_nothingness:latest
    container_name: 214-space_nothingness
    restart: unless-stopped
    env_file:
      - path: .env
        required: false
    volumes:
      - ./data:/app/data
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://localhost:8000/health"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s
    networks:
      - proxy_network

networks:
  proxy_network:
    external: true
```

Spuštění a update:

```bash
docker compose pull
docker compose up -d
```

Image v GitHub Container Registry:

- **Latest:** `ghcr.io/elvisek2020/web-space_nothingness:latest`
- **Konkrétní commit:** `ghcr.io/elvisek2020/web-space_nothingness:sha-<commit-sha>`

Po prvním CI buildu nastav v GitHub Packages viditelnost image na **Public**
(pokud má být pull bez přihlášení). U private image je nutný login:

```bash
echo $GITHUB_TOKEN | docker login ghcr.io -u USERNAME --password-stdin
```

### Produkční server

| Co | Hodnota |
|---|---|
| Server | `SRV-CZHO-DOC3` |
| Adresář | `/opt/docker/214_space_nothingness` (`docker-compose.yml`, `.env`, `data/`) |
| Kontejner / služba | `214-space_nothingness` / `vetrelci-stanice` |
| Veřejná adresa | `https://space-nothingness.elvisek.cz` |
| Síť | jen `proxy_network`, žádný publikovaný port |

Nginx Proxy Manager přeposílá na kontejner ve sdílené síti `proxy_network`
(jméno kontejneru, port `8000`). WebSocket hra nepotřebuje. Kontejner nesmí být
dostupný přímo z internetu: rate limit klíčuje podle IP z `X-Forwarded-For`.
HSTS nastavuje NPM (aplikace ji záměrně neposílá). Adresář `data/` musí patřit
UID `1000`, aplikace v něm drží `scores.db` a klíč tokenů `.run-secret` (0600).

Update s možností návratu:

```bash
cd /opt/docker/214_space_nothingness
STAMP=$(date +%Y%m%d-%H%M)
cp docker-compose.yml docker-compose.yml.bak-$STAMP
cp .env .env.bak-$STAMP
docker tag ghcr.io/elvisek2020/web-space_nothingness:latest \
  ghcr.io/elvisek2020/web-space_nothingness:rollback-$STAMP
# Konzistentní záloha SQLite i s WAL (server nemá CLI sqlite3, záloha jde přes Python):
python3 -c "import sqlite3, sys; s = sqlite3.connect('data/scores.db'); d = sqlite3.connect(sys.argv[1]); s.backup(d); d.close(); s.close()" "data/scores.db.bak-$STAMP"
docker compose pull
docker compose up -d
docker compose ps
curl -fsS https://space-nothingness.elvisek.cz/health
```

`/health` musí vrátit `"status":"ok"` a verzi z `app/static/version.json`. Případné
migrace databáze proběhnou automaticky při startu. Návrat: v compose nastav image
na tag `rollback-<STAMP>`, obnov `data/scores.db` ze zálohy a `docker compose up -d`.
