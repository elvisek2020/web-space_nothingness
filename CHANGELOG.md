# Changelog

## v7.1 — 2026-12-16 · opravy z hraní: dialogy, mapa, probliknutí, odlesky a nepřátelé

### 🐛 Opravy z hraní
- **Dialogy**: otázky „Vzdát misi?“ a „Opustit rozehranou misi?“ se ptají ve vlastním modálním dialogu hry místo okna prohlížeče. Hra pod ním zůstává pozastavená, na nic pod ním nejde kliknout a klávesy hry přes něj neprojdou. Esc otázku zruší a vrátí tě na pauzu, výchozí volba je „Zůstat v misi“. Dialog u vzdání předem řekne, jestli se skóre uloží, a dvojklik na „Vzdát misi“ už misi omylem nepotvrdí.
- **Mapa**: senzor pohybu na minimapě ani velká mapa neukazují vetřelce v prostorech, které nemáš prozkoumané, a to ani po stažení plánu z terminálu (místnosti s „?“). Tečka se objeví, až do místnosti vejdeš nebo do ní nahlédneš otevřenými dveřmi. Vetřelec ve ventilaci se nekreslí, pípání senzoru tě varuje dál. Značky „Poslední vetřelci“ při dočišťování sektoru zůstávají vidět všude, aby se dočištění nezaseklo.
- **Probliknutí do černa**: když hra měnila rozlišení podle výkonu, ukázala na jeden snímek prázdnou obrazovku. Rozlišení se teď mění těsně před vykreslením snímku.
- **Ztmavnutí u dveří**: místnost, do které vběhneš, má hlavní světlo rozsvícené už při vstupu. Světla se na nová svítidla stěhují postupně, ne všechna naráz. Poškozené svítidlo, které je v místnosti jediné, už nezhasne celý obraz: dál bliká, ale místnost drží aspoň 72 % světla. Baterka se u otevírajících se dveří zbytečně netlumí.
- **Odlesky v oknech**: odrazy světel a baterky ve skle jsou jemné, bez bílých skvrn a záře kolem nich. Hvězdy a planeta za oknem jsou vidět stejně jako dřív.

### 👾 Nepřátelé
- **Bossové chodí po zemi**: při pronásledování a útoku se už nezvedají do výšky hlavy.
- **Boss tě nepustí**: kdo s tebou začal bojovat, jde za tebou chodbami i za roh. Kam se tělem nevejde, dojde co nejblíž a čeká čelem k tobě. Sud v chodbě obejde a v zamčené aréně není bezpečné místo u dveří ani v rohu. Alfa, Štítonoš a Zmutovaný plivač projdou i 3 m širokými chodbami, Matka lovců po prvním skoku loví po zemi.
- **Regál už není úkryt**: vetřelec, kterému zmizíš za regál, bedny, lůžko nebo konzoli, překážku obejde a dojde k tobě. Na pár metrů tě vycítí i bez výhledu a výstřel v místnosti slyší všichni v ní. Po ztrátě stopy místnost prochází, místo aby se otáčel na místě.
- Plivač, kterému stojíš u těla, couvne tam, odkud na tebe vidí, nebo plivne zblízka; stejně Zmutovaný plivač a Královna.
- Klidoví vetřelci víc popocházejí. Nezasekne je průchod zamčených dveří arény, zeď u místa zrození ani dveře, které si sami otevřeli.

### Známá omezení
- Do úzkých kapes za regály (mezera 1,0–1,3 m) projde hráč a plazivec, lovec a plivač ne: dojdou co nejblíž a hledají okolo.
- Královna má tělo široké 3 m a mimo arénu projde jen širokými chodbami.

### 🛠️ Vývoj
- Regresní testy pro každý z nálezů: unit `ai-hotfix-v71`, `ai-grid-path`, `ui-dialog` a rozšířené testy poolu světel, baterky, skla a smyčky (96 souborů, 1 784 testů); E2E chůze dveřmi se změnami rozlišení (REN-1, high i low), sklo s jedním programem (REN-2), modální dialog (UI-M1) a nepřítel za rekvizitou (AI11); celkem 92 E2E testů.
- Pravidlo zdrojového kódu `nativeDialog` hlídá, že se `confirm`, `alert` ani `prompt` nevrátí.
- Testovací API: `requestAdaptiveScaleForTest(scale)`; `getMinimapState()` vrací skryté a viditelné kontakty a odhalené místnosti, `getRenderStats().lightPool` stav slotů.
- README: záloha databáze při aktualizaci přes Python (server nemá CLI `sqlite3`).

## v7 — 2026-12-16 · generovaná stanice, minimapa, nová AI a realistický vzhled

### ✨ Novinky ve hře
- **Generovaná stanice**: každý sektor je stanice z místností, chodeb, křižovatek a údržbových šachet (3 400–6 200 m², 12–48 místností; sektor 1 má 2,5× plochu dřívějšího). Klasický běh má pokaždé jinou stanici, denní mise stejnou pro všechny. Osmiúhelníkový prstenec zmizel.
- **Cíle sektoru**: terminál (`E`, +150 bodů) odemkne arénu a stáhne plán sektoru, vstup do arény přivolá bosse a zamkne dveře, pak dočištění; v sektoru 9 útěk. Řádek „CÍL …“ v HUD a směrové tabule na křižovatkách.
- **Minimapa** v rohu se **senzorem pohybu** (vetřelci do 34 m, sever nahoře) a **mapa stanice** na `N`; +100 bodů za prozkoumání aspoň 90 % sektoru. Samostatný kruhový radar zmizel, předměty a přeživší ukazuje jen mapa.
- **Baterka** na `Q`, automatické dveře a poklopy, zamčené dveře arény.
- **Noví nepřátelé**: Mrchožrouti (roj), Vřeštidlo (poplach), Beran (nájezd s odhozem), Kabelovec (šachty) a Zhasínač (zhasíná světla, oslňuje). Nová bossová setkání Alfa smečka (tři Alfa plazivci), Dvojice Štítonošů a Strážce reaktoru (Zmutovaný plivač s lovci). Přepracovaní bossové: Pretorián je teď Štítonoš a Královna je Královna roje.
- **Nová AI**: hlídky a toulání před odhalením hráče, sluch přes místnosti a dveře, smečky s obchvatem a útoky na střídačku, prohledávání, cesty šachtami, režim lovu na poslední nepřátele, panika při hoření.
- Procedurální modely nepřátel s kostrou a krokováním nohou, mrtvoly; nové modely zbraní v pohledu hráče.
- Pickupy mají skutečnou velikost (lékárnička, krabice munice, kyslíková láhev) bez záře a vlastního světla; přeživší jsou postavy v pracovním obleku s reflexními pruhy.
- Řádek HUD „VETŘELCI n“ místo nejasného „CÍLE n“; při dočišťování sektoru míří cíl na nejbližšího vetřelce a poslední tři jsou vidět na mapě.
- Nastavení: otřesy kamery, pohupování při chůzi a filmové zrno.

### 🎨 Vzhled a zvuk
- PBR materiály z procedurálních textur generovaných ve Web Workerech, svítidla podle témat sektorů, pečené odražené světlo, okolní zastínění GTAO, bloom jen na svítidlech a záblescích, tone mapping AgX, barevné ladění a zrno.
- Vetřelci jsou tmavý, vlhce lesklý chitin s reliéfem a jen bodovou bioluminiscencí (oči, žlázy); barva typu zůstává jako slabý nádech.
- Bílý bod a druhá teplota svítidel podle sektoru, paleta stěn podle typu místnosti, kontaktní stíny pod rekvizitami a tvory, lakované bedny, kontejnery, serverové racky, raketoplán, rostliny z listů a obrazovky s obsahem.
- Střelba: tenké svítící stopy z ústí zbraně, hvězda záblesku, souvislý proud plamenometu, dvoufázový výbuch sudu s vrakem; baterka s horkou skvrnou a širokým rozptylem, která se zblízka nepřepaluje.
- Vybavení stěn (potrubí, kabely, skříně, štítky), hvězdy a planeta za okny, nové efekty (částice, obtisky, kouř, jiskry) bez vlastních světel.
- HUD v7 (segmentovaný ukazatel zdraví, tenký kříž, tlumené panely), „POPLACH V SEKTORU“.
- Atmosférický zvuk: dozvuk podle typu místnosti, ventilace, hlasy nepřátel.

### ⚡ Výkon
- Pevná sada světel a předehřátí shaderů při načítání: první výstřel, výbuch ani nový nepřítel už nezasekne hru (dřív 0,3–2 s při každé nové události).
- Kreslí se jen viditelné místnosti; adaptivní rozlišení, výchozí kvalita podle GPU, nízká kvalita bez post-processingu. Strop snímků se řídí displejem: do 100 Hz se kreslí každý snímek, 120 Hz → 60 fps, 144 Hz → 72 fps.
- Ztráta grafického kontextu hru pozastaví; po obnově se shadery a textury připraví znovu a hra pokračuje bez záškubů.
- Renderer a shadery se připravují už po přihlášení v menu.

### 🔒 Server
- Limity věrohodnosti skóre přepočítané z konfigurace hry (`app/static/js/score-ceiling.js`): místo plochého stropu `SCORE_PER_SECTOR_MAX` × sektor platí **kumulativní strop podle dosaženého sektoru** (4 000 v sektoru 1 až 78 000 v sektoru 9; dřív stačil čerstvý token na 17 000 bodů v sektoru 1), `MIN_SECONDS_PER_SECTOR` 15 → **30**, `VICTORY_BONUS_MAX` zůstává 2 000. Skóre nad 500 bodů v sektoru 1 server přijme až 30 s po startu běhu. Nová proměnná `SCORE_CEILING_SCALE` (výchozí 1.0) tabulku násobí. Vitest a pytest hlídají shodu frontendu, backendu a balancu.
- Server odmítne běh bez bodů (`422`, „Bez bodů se záznam do žebříčku neukládá.“); dřív to hlídal jen klient a přímý požadavek uložil nulu.

### 🐛 Opravy
- Radar zrcadlil směry nepřátel, když se hráč nedíval podél osy stanice.
- Vítr přechodové komory fouká k vnějšímu poklopu.
- Střela se už nezastaví o nízkou rekvizitu, nad kterou letí (lavice, konzole); zavřené dveře ji zastaví.
- Věžičku nejde postavit za zeď ani mimo stanici a nestřílí přes zdi; věžička i přeživší se natáčejí čelem.
- Výbuch sudu a přechodová komora nezasahují nepřátele ani hráče za zdí.
- „Hrát znovu“ během ukládání skóre už nezahodí skóre dalšího běhu ani neukáže cizí „uloženo“.
- Start bez WebGL, s nedostupným serverem nebo s chybou stavby sektoru ukáže českou hlášku místo mrtvé obrazovky; chyba jednoho herního systému nezastaví vykreslování.

### 🛠️ Vývoj
- `main.js` rozdělený do modulů (`game/`, `ui/`, `world/`, `ai/`, `render/`, `visuals/`, `core/`), jedna herní smyčka pro hru i testy, `config.js` rozdělený do `config/*.js`.
- Testovací API rozdělené na pět částí (100 metod), E2E rozdělené do šesti souborů (78 testů) s během na vlastním portu (`PW_PORT`), nové výkonové testy (shadery po prewarmu, stálý počet světel, rozpočty draw callů a textur) a 93 souborů unit testů (1 616 testů); pytest 207 testů.
- `?test=1&render=full` kreslí produkční obsah (textury z workerů, pečené světlo, vybavení stěn), takže výkonové brány a `scripts/perf-probe.mjs` měří to, co vidí hráč; prostý `?test=1` zůstává štíhlý profil pro logiku.
- Smazaný starý kód: oktagon, starý navigační graf a vnímání, starý pool světel, osvětlení a post-processing, URL parametr `?flags=`.
- Addony Three.js r185: přibyly GTAO, SMAA, FXAA, RoundedBoxGeometry a BufferGeometryUtils, ubyly SSAOPass a RoomEnvironment.

### 🔍 Revize před vydáním
Nezávislá revize přestavby potvrdila 44 nálezů (2 kritické, 15 závažných, 27 drobných). Kritické a závažné jsou opravené všechny, z drobných zůstávají tři otevřené (viz konec oddílu):
- **Výkon**: na displejích 90–165 Hz hra kreslila jen každý druhý snímek (45–50 fps) a kvůli tomu si sama snížila rozlišení na minimum; teď drží rytmus displeje a měřítko 1,0. Přechodová komora po načtení sektoru kompilovala shader při každém použití. Paměť GPU na vysoké kvalitě klesla z ≈ 300 na ≈ 230 MB a kopie textur v paměti prohlížeče ze 119 na 2 MB.
- **Vzhled**: bloom dělal přes celý obraz mléčný závoj (sépiový opar v sektoru 1), falešné světelné kužely plnily místnosti mlhou, vetřelci vypadali jako barevné plastové hračky, zbraň zabírala třetinu obrazu, baterka přepalovala stěny do bíla, arény bossů byly téměř černé (průměrný jas 0–5 z 255, teď 20–58), výbuchy kreslily oranžové obdélníky, lékárničky byly svítící bedny a rostliny, obrazovky a kryokomory svítící kvádry.
- **Hra**: střely prolétaly zavřenými dveřmi a zastavovaly se o nízké rekvizity; věžička šla položit za zeď a střílela přes zdi; sud a komora zasahovaly přes zdi; režim lovu nepřivedl nepřátele ze zálohy ani stropní lovce, takže dočištění sektoru se mohlo zaseknout; výstřel z pulzní pušky byl slyšet jen asi 22 m, teď 23–28 m po chodbách.
- **Svět a HUD**: štěrbina ve skořepině stanice v sektoru 6, kterou byly vidět hvězdy (generátor ji teď odmítá a testy hlídají celou skořepinu); radar a minimapa vedle sebe s opačnou orientací; mapu stanice zakrýval levý panel HUD; minimapa se v malém okně překrývala s panely.
- **Spolehlivost**: „Hrát znovu“ během ukládání skóre; start bez WebGL nebo s nedostupným serverem; ztráta grafického kontextu (hra běžela naslepo, po obnově kompilovala shadery za běhu a mapa prostředí zůstala černá); pečení světla bez časového limitu mohlo nechat načítání viset.
- **Server a testy**: nulové skóre a příliš volný strop skóre (viz Server); pravidla zdrojového kódu byla pro čtyři soubory slepá a bezpečnostní základ CSP nehlídal v JavaScriptu žádný test.

Otevřené drobné nálezy: alokace v boji (měřeno profilerem ≈ 6–7 MB/s při 100 fps, z toho ≈ 3–5 MB/s uvnitř Three.js; cíl 1 MB/s splněný není, záškuby to nepůsobí), maximum draw callů v nejhorších pohledech náhodných stanic sektoru 9 (95. percentil je v rozpočtu) a odkazy v komentářích na interní návrhové dokumenty.

### ⚠️ Změny, které vyžadují zásah
- Proměnnou `SCORE_PER_SECTOR_MAX` server už nečte (při startu to jen zapíše do logu); z `.env` a z vlastního `docker-compose.yml` ji smaž. Strop skóre je tabulka v `app/main.py`, uvolnit ji jde přes `SCORE_CEILING_SCALE`.
- Kdo má v `.env` napsané `MIN_SECONDS_PER_SECTOR=15` (dřívější `.env.example`), měl by hodnotu změnit na `30` nebo řádek smazat; 15 s je pro stanici v7 zbytečně volné.
- Denní mise má pro stejný den jinou stanici než v6 (nový generátor), denní žebříček dne nasazení proto může míchat výsledky z obou.

### Ostatní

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
