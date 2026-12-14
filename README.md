# Vetřelčí stanice

Single-player 3D FPS v prohlížeči. Hráč jako poslední člen posádky čistí devět
sektorů stanice ORION-9, bojuje s různými druhy vetřelců a ukládá skóre do
serverového žebříčku.

Hra používá stylizovanou procedurální grafiku, PBR materiály, generované textury
a procedurální zvuky. Za běhu nevyžaduje žádné CDN ani externí služby.

## Funkce

- devět sektorů ORION-9 (Unity → Zarja → … → reaktorové jádro): osmiúhelníkový prstenec, moduly a centrální jádro,
- plazivci, stropní lovci, pozemní lovci, plivači, elitní varianty a bossové včetně finále s Královnou,
- bossové pod 50 % HP zuří (rychlejší útoky), Královna povolá nejvýš 10 plazivců,
- zrak (LOS) a sluch nepřátel — schovávání za přepážkami, nepřátelé obcházejí rohy po navigačním grafu,
- hlasitá palba přiláká posily, elity mohou upustit munici nebo lékárničku,
- **denní mise**: stejná stanice pro všechny posádky v daný den a vlastní denní žebříček,
- kombo (až ×2 body), bonus za sektor bez zranění, statistiky po sektoru i na konci běhu,
- vylepšení mezi sektory (pancíř, zásobování, věžička), nepoužité sady věžičky se přenáší,
- náhodné spawny nepřátel a pickupů při každém běhu (`?test=1` = deterministický seed, jen s `ENABLE_TEST_API=true`),
- FPS ovládání přes Pointer Lock API a kolize se substeppingem,
- pulzní puška (s přehříváním), brokovnice a plamenomet s perzistentní municí v rámci runu,
- výbušné sudy, airlock, kyslíkové zóny, sentry věžička a záchrana přeživších,
- šedesátisekundový únik po porážce Královny,
- HUD s lištou zbraní, značkou zásahu, směrem zásahu, varováním při nízkém HP a frontou hlášek,
- radar rozlišený i tvarem (boss, stropní lovec, předmět, přeživší), jednorázové nápovědy,
- nastavení: citlivost myši, invertovaná osa Y, FOV, hlasitost, přemapování kláves, jas a kvalita,
- celá obrazovka, pauza s nastavením a možností vzdát misi,
- ACES/SRGB rendering, environment odlesky, bloom, SSAO a měkké stíny,
- procedurální panelové, podlahové, výstražné a terminálové textury,
- detailní animovaní vetřelci, viewmodely zbraní a additivní částicové efekty,
- bezpečný start každého sektoru a stropní lovci s balistickým přepadem,
- top 10 žebříček (celkový a denní) v SQLite se zvýrazněním vlastního záznamu a pořadím,
- podepsaný token běhu a kontrola věrohodnosti skóre na serveru,
- FastAPI + Jinja2 + HTMX, lokálně uložené Three.js a HTMX,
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
`1`/`2`/`3` nebo kolečko přepínání zbraní, `E` přechodová komora, `T` věžička,
`M` zvuk, `F` celá obrazovka a `Esc` pauza. Klávesy, citlivost, FOV, hlasitost,
jas i kvalita jdou změnit v **Nastavení a ovládání** (menu i pauza) a ukládají se
do `localStorage`.

VYSOKÁ kvalita používá bloom, SSAO, měkké stíny, čtyřnásobný MSAA render
target a textury 1024 px. NÍZKÁ ponechává slabší bloom, vypíná SSAO/stíny,
snižuje pixel ratio a používá textury 512 px. Změna kvality se aplikuje při
dalším načtení hry.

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
| `MIN_SECONDS_PER_SECTOR` | `15` | Minimální čas na dokončený sektor při kontrole věrohodnosti (0 = vypnuto) |
| `SCORE_PER_SECTOR_MAX` | `14000` | Max. skóre na dosažený sektor (odvozeno z `config.js` s rezervou 1,5×) |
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
celá čísla (JSON number, ne řetězec ani bool), skóre nezáporné a pod `SCORE_MAX`,
úroveň 1–9. Tělo požadavku na `/api/*` má limit 1 KiB (`413`), ukládání skóre
je omezené na `SCORE_RATE_LIMIT` za minutu z jedné IP (`429` s `Retry-After`).

Skóre musí nést token běhu (HMAC, platnost 6 h). Server odmítne skóre, které
neodpovídá průběhu (rychleji než `MIN_SECONDS_PER_SECTOR` na sektor, víc než
`SCORE_PER_SECTOR_MAX` × sektor, vítězství mimo sektor 9). Leaderboard je veřejný
a bez účtů; tyto kontroly zvedají laťku, ale u čistě klientské hry nemohou
úplně zabránit záměrně podvrženým výsledkům.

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
├── main.py, db.py, models.py
├── templates/
│   ├── index.html
│   └── partials/leaderboard.html
└── static/
    ├── css/app.css, css/game.css
    ├── libs/three.module.js, three.core.js, htmx.min.js
    ├── libs/addons/       # lokální Three.js r185 post-processing/environment
    └── js/config.js, main.js, rendering.js, textures.js, visual-utils.js,
       collision.js, player.js, enemies.js, levels.js, pickups.js,
       barrels.js, systems.js, hud.js, audio.js, api.js
data/                  # persistentní SQLite volume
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

Pro výkonovou diagnostiku spusť `/?debug=1`. Overlay zobrazuje FPS, draw calls,
trojúhelníky, geometrie, textury a aktivní rendering profil.

## Náhled v3.1

VYSOKÁ kvalita:

![Vetřelčí stanice v3.1 – vysoká kvalita](docs/screenshots/v3.1-high-100.png)

NÍZKÁ kvalita:

![Vetřelčí stanice v3.1 – nízká kvalita](docs/screenshots/v3.1-low-100.png)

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
# Konzistentní záloha SQLite i s WAL:
sqlite3 data/scores.db ".backup 'data/scores.db.bak-$STAMP'"
docker compose pull
docker compose up -d
docker compose ps
curl -fsS https://space-nothingness.elvisek.cz/health
```

`/health` musí vrátit `"status":"ok"` a verzi z `app/static/version.json`. Případné
migrace databáze proběhnou automaticky při startu. Návrat: v compose nastav image
na tag `rollback-<STAMP>`, obnov `data/scores.db` ze zálohy a `docker compose up -d`.
