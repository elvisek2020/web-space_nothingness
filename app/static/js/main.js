import * as THREE from "three";
import {
    ENEMY_TYPES,
    FEATURES,
    FIXED_TEST_SEED,
    GAME_CONFIG,
    LEVEL_CONFIGS,
    LEVEL_COUNT,
    LIGHTING,
    SPAWN_GRACE_SECONDS,
    SPAWN_SAFE_RADIUS,
    WEAPONS,
} from "./config.js";
import {
    beginRun,
    submitScore,
    refreshLeaderboards,
    loadLeaderboard,
    installLeaderboardErrorHandling,
    validatePlayerName,
    SAVE_FAILED,
} from "./api.js";
import {
    ACTIONS,
    ACTION_LABELS,
    actionForCode,
    bindingLabel,
    bindKey,
    keyLabel,
    loadSettings,
    resetBindings,
    saveSettings,
} from "./settings.js";
import {
    accuracy,
    addStats,
    applyUpgrade,
    baseLoadout,
    ComboTracker,
    dailyLevelSeed,
    emptyStats,
    formatDuration,
    formatPercent,
    sectorBonus,
    UPGRADES,
} from "./progression.js";
import { TipTracker } from "./tips.js";
import { GameAudio } from "./audio.js";
import { BarrelManager } from "./barrels.js";
import { gameplayColliders, isInsideAnyCollider } from "./collision.js";
import { findCornerBreaches, findFloorHoles, findWallBreaches, isOnWalkableFloor } from "./floor-walk.js";
import { isInsideModuleBounds } from "./station-layout.js";
import { EnemyManager } from "./enemies.js";
import { Hud, MESSAGE_PRIORITY } from "./hud.js";
import { LevelBuilder, seededRandom } from "./levels.js";
import { PickupManager } from "./pickups.js";
import { Player } from "./player.js";
import { RenderingPipeline } from "./rendering.js";
import {
    disposeVisuals,
    getFrameAllocations,
    initializeVisuals,
    resetFrameAllocations,
} from "./visual-utils.js";
import {
    AirlockSystem,
    OxygenSystem,
    SelfDestructSystem,
    SurvivorManager,
    TurretSystem,
} from "./systems.js";

const parameters = new URLSearchParams(window.location.search);
// Test API (godmode, level skip, …) only when the server allows it (ENABLE_TEST_API).
const TEST_MODE = parameters.get("test") === "1" && document.body.dataset.testApi === "1";
const DEBUG_MODE = parameters.get("debug") === "1";
const canvas = document.getElementById("game-canvas");
const audio = new GameAudio();
const hud = new Hud(audio);
// THREE.Clock is deprecated in r185; Timer needs an explicit update() per frame.
const timer = new THREE.Timer();
timer.connect?.(document);
const settings = loadSettings();
const tips = new TipTracker();
const combo = new ComboTracker();
const audioForward = new THREE.Vector3(0, 0, -1);
const totalSurvivors = FEATURES.survivors.countByLevel.reduce((sum, count) => sum + count, 0);

let renderer = null;
let rendering = null;
let scene = null;
let camera = null;
let player = null;
let levelBuilder = null;
let enemyManager = null;
let pickupManager = null;
let barrelManager = null;
let airlockSystem = null;
let oxygenSystem = null;
let survivorManager = null;
let turretSystem = null;
let selfDestructSystem = null;
let world = null;
let levelIndex = 0;
let quality = localStorage.getItem("orion_quality") === "low" ? "low" : "high";
let brightness = Number(localStorage.getItem("orion_brightness")) || LIGHTING.brightness.default;
let gameRunning = false;
let sessionActive = false;
let transitioning = false;
let scoreSubmitted = false;
let scoreSaving = false;
let runEnded = false;
let runMode = "classic";
let runToken = null;
let runDaySeed = null;
let loadout = baseLoadout();
let runStats = emptyStats();
let sectorStats = emptyStats();
let selectedUpgrade = null;
let lastSavedScoreId = null;
let heartbeatTimer = 0;
let tipTimer = 0;
let settingsReturnScreen = "menu-screen";
let captureAction = null;
let pendingSave = null;
let rescuedSurvivors = 0;
let selfDestructActive = false;
let gameOverReason = "ORION-9 zůstává v karanténě.";
let lastTimeBonus = 0;
let debugFrames = 0;
let debugElapsed = 0;
let topDownCamera = false;
let perspectiveBackup = null;

function runtimeQuality() {
    return TEST_MODE ? "low" : quality;
}

export function showScreen(screenId) {
    document.querySelectorAll(".screen").forEach((screen) => screen.classList.add("hidden"));
    const screen = document.getElementById(screenId);
    screen?.classList.remove("hidden");
    document.body.classList.toggle("game-active", screenId === "game-screen");
    // Keyboard users: Enter/Space immediately triggers the screen's primary action.
    screen?.querySelector("[data-autofocus]")?.focus({ preventScroll: true });
}

const PICKUP_LABELS = {
    health: "LÉKÁRNIČKA",
    ammo: "MUNICE",
    oxygen: "KYSLÍK",
    turret: "SADA VĚŽIČKY",
};

function pickupMessage(kind, subtype) {
    if (kind === "weapon" || (kind === "ammo" && subtype)) {
        const weapon = WEAPONS[subtype]?.label || "ZBRAŇ";
        return kind === "weapon" ? `NOVÁ ZBRAŇ · ${weapon}` : `MUNICE · ${weapon}`;
    }
    return `SEBRÁNO · ${PICKUP_LABELS[kind] || kind.toUpperCase()}`;
}

function czPlural(count, one, few, many) {
    const rule = new Intl.PluralRules("cs").select(count);
    if (rule === "one") return one;
    if (rule === "few") return few;
    return many;
}

function initRenderer() {
    if (renderer) return;
    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(settings.fov, window.innerWidth / window.innerHeight, 0.05, 180);
    camera.rotation.order = "YXZ";
    scene.add(camera);
    rendering = new RenderingPipeline(canvas, scene, camera, runtimeQuality(), TEST_MODE);
    renderer = rendering.renderer;
    initializeVisuals(renderer, runtimeQuality());
    applyBrightness();

    player = new Player(camera, scene, canvas, audio, {
        onHealth: (hp, maxHp) => hud.setHealth(hp, maxHp),
        onScore: (score) => hud.setScore(score),
        onDamage: (amount, source) => {
            sectorStats.damageTaken += amount;
            hud.flashDamage();
            if (source?.position) hud.showDamageDirection(damageAngle(source.position));
        },
        onHeal: () => hud.flashHeal(),
        onDeath: (source) => {
            if (source?.label) gameOverReason = `Zabil tě ${source.label.toLowerCase()}. ORION-9 zůstává v karanténě.`;
            finishRun(false);
        },
        onWeapon: (label, ammo, type, weaponLoadout) => {
            hud.setWeapon(label, ammo, type, weaponLoadout);
            if (weaponLoadout?.unlocked.length >= 2) showTip("weapon");
        },
        onEmptyWeapon: () => hud.showMessage("MUNICE VYČERPÁNA", 850, MESSAGE_PRIORITY.warning),
        onAutoSwitch: (label) => hud.showMessage(`${label}: MUNICE DOŠLA · PULZNÍ PUŠKA`, 1400, MESSAGE_PRIORITY.warning),
        onShot: (projectiles) => { sectorStats.shots += projectiles; },
        onHeat: (heat, overheated) => hud.setHeat(heat, overheated),
        onOverheat: () => {
            hud.showMessage("PULZNÍ PUŠKA PŘEHŘÁTA", 900, MESSAGE_PRIORITY.warning);
            showTip("overheat");
        },
        onInteract: () => useInteraction(),
        onTurret: () => placeTurret(),
        onWeaponSound: (position, radius) => {
            enemyManager?.alertBySound(position, radius, player);
        },
    });
    player.settings = settings;
    if (TEST_MODE) player.random = seededRandom(42);
    window.addEventListener("resize", resizeRenderer);
}

function applyBrightness() {
    const scale = brightness / 100;
    rendering?.setExposure(scale);
    levelBuilder?.setBrightness(scale);
    document.querySelectorAll("[data-brightness-value]").forEach((label) => {
        label.textContent = `${brightness} %`;
    });
}

function resizeRenderer() {
    if (!renderer || !camera) return;
    rendering.resize();
}

/** Angle of a world point relative to the view direction (0 = ahead, +π/2 = right). */
function damageAngle(position) {
    const dx = position.x - camera.position.x;
    const dz = position.z - camera.position.z;
    const world = Math.atan2(dx, -dz);
    let relative = world + player.yaw;
    while (relative > Math.PI) relative -= Math.PI * 2;
    while (relative < -Math.PI) relative += Math.PI * 2;
    return relative;
}

function showTip(key) {
    if (TEST_MODE) return;
    const text = tips.take(key);
    if (text) hud.showTip(text);
}

function bossLabel(bossKey) {
    const groups = {
        alphaPack: "Smečka alfa plazivců",
        praetorianDuo: "Dva pretoriáni",
    };
    return groups[bossKey] || ENEMY_TYPES[bossKey]?.label || "Neznámý boss";
}

function bossLocation() {
    return world?.bossArena?.moduleId === "hub-core" ? "CENTRÁLNÍ JÁDRO" : "";
}

function registerKill(info) {
    const multiplier = combo.registerKill(timer.getElapsed());
    player.addScore(Math.round(info.baseScore * multiplier));
    sectorStats.kills[info.label] = (sectorStats.kills[info.label] || 0) + 1;
    sectorStats.killCount += 1;
    sectorStats.bestCombo = Math.max(sectorStats.bestCombo, combo.count);
    hud.setCombo(combo.count, multiplier);
    if (combo.count >= 3) showTip("combo");
}

function clearLevel() {
    enemyManager?.dispose();
    pickupManager?.dispose();
    barrelManager?.dispose();
    airlockSystem?.dispose();
    survivorManager?.dispose();
    turretSystem?.dispose();
    selfDestructSystem?.dispose();
    levelBuilder?.dispose();
    player?.clearProjectiles();
    enemyManager = null;
    pickupManager = null;
    barrelManager = null;
    airlockSystem = null;
    oxygenSystem = null;
    survivorManager = null;
    turretSystem = null;
    selfDestructSystem = null;
    levelBuilder = null;
    world = null;
    selfDestructActive = false;
    document.body.classList.remove("self-destruct-active");
}

function createLevelSeed(index) {
    if (TEST_MODE) return FIXED_TEST_SEED + index;
    // Daily mission: the same station for every crew that day.
    if (runMode === "daily" && runDaySeed) return dailyLevelSeed(runDaySeed, index);
    return (Date.now() ^ Math.floor(Math.random() * 1e9)) + index * 997;
}

function setupLevel(index, freshRun = false, spawnEnemies = !TEST_MODE) {
    clearLevel();
    levelIndex = index;
    const config = LEVEL_CONFIGS[levelIndex];
    const levelSeed = createLevelSeed(index);
    levelBuilder = new LevelBuilder(scene, config, runtimeQuality(), {
        seed: levelSeed,
        debug: DEBUG_MODE,
    });
    world = levelBuilder.build();
    rendering?.markShadowsDirty();
    applyBrightness();

    if (isInsideAnyCollider(
        world.playerStart,
        GAME_CONFIG.player.radius,
        gameplayColliders(world.colliders),
    )) {
        console.warn("[ORION-9] playerStart is inside a collider", {
            start: { x: world.playerStart.x, z: world.playerStart.z },
            level: config.number,
        });
    }
    if (DEBUG_MODE) {
        console.info("[ORION-9] level ready", {
            level: config.number,
            seed: levelSeed,
            insideCollider: isInsideAnyCollider(
                world.playerStart,
                GAME_CONFIG.player.radius,
                gameplayColliders(world.colliders),
            ),
            colliders: world.colliders.length,
            layout: world.layoutValidation,
        });
    }

    if (freshRun) {
        rescuedSurvivors = 0;
        lastTimeBonus = 0;
        gameOverReason = "ORION-9 zůstává v karanténě.";
        player.reset(world.playerStart, world.colliders, world.bounds, 0, loadout.maxHp);
        player.layoutGraph = world.layoutGraph || null;
        player.segmentParts = world.segmentParts || null;
        hud.reset();
        hud.setHealth(player.hp, player.maxHp);
    } else {
        player.setWorld(world.playerStart, world.colliders, world.bounds, world.layoutGraph || null, world.segmentParts || null);
        player.active = true;
    }
    player.ammoMultiplier = loadout.ammoMultiplier;
    sectorStats = emptyStats();
    combo.reset();
    hud.setCombo(0, 1);
    hud.setWeaponKeys(weaponKeyLabels());
    hud.setLevel(config.number, config.name);
    hud.setScore(player.score);
    hud.setSurvivors(rescuedSurvivors, totalSurvivors);
    hud.messages.clear();
    hud.showMessage(`${config.name} · ${config.subtitle}`, 2400);
    if (freshRun && index === 0) showTip("radar");

    barrelManager = new BarrelManager(
        scene,
        world.barrelPoints,
        world,
        runtimeQuality(),
        audio,
    );
    enemyManager = new EnemyManager(scene, config, world, runtimeQuality(), audio, {
        onCount: (count) => hud.setRemaining(count),
        onBoss: (name) => hud.showBoss(name, bossLocation()),
        onComplete: () => completeLevel(),
        onHit: (killed) => {
            sectorStats.hits += 1;
            hud.hitMarker(killed);
        },
        onKill: (info) => registerKill(info),
        onDrop: (position) => {
            pickupManager?.addDrop(position, player);
            hud.showMessage("ELITA UPUSTILA ZÁSOBY", 1100);
        },
        onBossEnraged: (label) => hud.showMessage(`${label.toUpperCase()} ZUŘÍ!`, 2200, MESSAGE_PRIORITY.critical),
        onReinforcements: () => hud.showMessage("HLUK PŘILÁKAL POSILY", 1800, MESSAGE_PRIORITY.warning),
    });
    enemyManager.levelSeed = levelSeed;
    if (spawnEnemies) enemyManager.start();
    else hud.setRemaining(0);

    pickupManager = new PickupManager(
        scene,
        world,
        config,
        runtimeQuality(),
        {
            onOxygenPickup: (amount) => oxygenSystem?.refill(amount),
            onTurretKit: () => {
                turretSystem?.addKit();
                showTip("turret");
            },
            // Health already shows "+25 HP" via hud.flashHeal; do not overwrite it.
            onCollected: (kind, subtype) => {
                if (kind !== "health") hud.showMessage(pickupMessage(kind, subtype), 1100);
            },
        },
        TEST_MODE ? seededRandom(90 + index) : runMode === "daily" ? seededRandom(levelSeed + 17) : Math.random,
    );
    airlockSystem = new AirlockSystem(scene, world.airlockPosition, audio, {
        onActivated: (killed) => hud.showMessage(
            `PŘECHODOVÁ KOMORA · ${killed} ${czPlural(killed, "CÍL", "CÍLE", "CÍLŮ")}`,
            1800,
        ),
    });
    oxygenSystem = new OxygenSystem(world.oxygenZone, audio, {
        onChange: (value, visible) => hud.setOxygen(value, FEATURES.oxygen.max, visible),
    });
    survivorManager = new SurvivorManager(scene, world.survivorPoints, audio, {
        onRescued: () => {
            rescuedSurvivors += 1;
            hud.setSurvivors(rescuedSurvivors, totalSurvivors);
            hud.showMessage("+250 · PŘEŽIVŠÍ ZACHRÁNĚN", 1200);
        },
    });
    turretSystem = new TurretSystem(scene, world, audio, {
        onHint: (message) => hud.setContextHint(message),
        onLifetime: (seconds) => hud.setTurret(seconds),
    });
    // Unused kits and upgrades carry over between sectors.
    turretSystem.kits = loadout.turretKits;
    turretSystem.lifetimeBonus = loadout.turretLifetimeBonus;
    selfDestructSystem = new SelfDestructSystem(scene, world.escapePoint, audio, {
        onStart: (seconds) => {
            selfDestructActive = true;
            document.body.classList.add("self-destruct-active");
            hud.setSelfDestruct(seconds);
            hud.showMessage("UTEČ K ÚNIKOVÉMU MODULU!", 3000, MESSAGE_PRIORITY.critical);
        },
        onTick: (seconds) => hud.setSelfDestruct(seconds),
        onEscaped: (bonus) => {
            lastTimeBonus = bonus;
            selfDestructActive = false;
            document.body.classList.remove("self-destruct-active");
            finishRun(true);
        },
        onExploded: () => {
            gameOverReason = "Stanice explodovala.";
            selfDestructActive = false;
            document.body.classList.remove("self-destruct-active");
        },
    });
}

async function loadingSequence(freshRun) {
    if (TEST_MODE) {
        setupLevel(levelIndex, freshRun, false);
        transitioning = false;
        sessionActive = true;
        gameRunning = true;
        player.active = true;
        showScreen("game-screen");
        return;
    }
    showScreen("loading-screen");
    renderBriefing(levelIndex);
    const progress = document.getElementById("loading-progress");
    const bar = document.getElementById("loading-progress-bar");
    const status = document.getElementById("loading-status");
    const setProgress = async (value, label) => {
        status.textContent = label;
        bar.style.width = `${value}%`;
        progress.setAttribute("aria-valuenow", String(value));
        // Let the browser paint the bar before the next (blocking) stage.
        await new Promise((resolve) => window.requestAnimationFrame(() => window.setTimeout(resolve, 0)));
    };
    await setProgress(10, "Navazuji spojení s ORION-9");
    await setProgress(25, "Stavím sektor, přepážky a tlakové uzávěry");
    setupLevel(levelIndex, freshRun);
    await setProgress(70, "Připravuji shadery a osvětlení");
    try {
        renderer.compile(scene, camera);
    } catch {
        // compile() is an optimisation only; rendering compiles lazily anyway.
    }
    await setProgress(90, "Kalibruji motion tracker");
    await setProgress(100, "Taktické systémy připraveny");
    // Leave the briefing readable for a moment.
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    transitioning = false;
    sessionActive = true;
    showScreen("game-screen");
    requestGameLock();
}

function renderBriefing(index) {
    const config = LEVEL_CONFIGS[index];
    document.getElementById("briefing-kicker").textContent = runMode === "daily"
        ? `DENNÍ MISE · SEKTOR ${config.number}/${LEVEL_COUNT}`
        : `SEKTOR ${config.number}/${LEVEL_COUNT}`;
    document.getElementById("briefing-title").textContent = config.name;
    document.getElementById("briefing-subtitle").textContent = config.subtitle;
    const threats = [...new Set([
        ...Object.keys(config.enemies || {}),
        ...Object.keys(config.elite || {}),
    ])].map((type) => ENEMY_TYPES[type]?.label).filter(Boolean);
    const lines = [
        `Hrozby: ${threats.join(", ") || "neznámé"}${Object.keys(config.elite || {}).length ? " (i elitní)" : ""}`,
        `Boss: ${bossLabel(config.boss)}`,
    ];
    if (config.weaponPickup) lines.push(`Zbraň v sektoru: ${WEAPONS[config.weaponPickup]?.label}`);
    if (config.airlock) lines.push("Přechodová komora k dispozici");
    if (config.oxygenZone) lines.push("Pozor: modul bez kyslíku");
    const survivors = FEATURES.survivors.countByLevel[index] || 0;
    if (survivors) lines.push(`Přeživší k záchraně: ${survivors}`);
    if (index === LEVEL_COUNT - 1) lines.push("Po pádu Královny: 60 s na útěk");
    const list = document.getElementById("briefing-list");
    list.replaceChildren(...lines.map((line) => {
        const item = document.createElement("li");
        item.textContent = line;
        return item;
    }));
}

async function registerRun(mode) {
    runMode = mode === "daily" ? "daily" : "classic";
    const run = await beginRun(runMode);
    runToken = run?.token || null;
    runDaySeed = run?.seed || null;
    if (runMode === "daily" && !runDaySeed) {
        // Offline: the daily layout comes from the server; fall back to a local date seed.
        const now = new Date();
        runDaySeed = now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate();
    }
}

let starting = false;

async function startNewGame(mode = "classic") {
    if (starting) return;
    starting = true;
    try {
        await beginNewGame(mode);
    } finally {
        starting = false;
    }
}

async function beginNewGame(mode) {
    transitioning = true;
    audio.setPaused(false);
    runEnded = false;
    if (!TEST_MODE) await audio.unlock();
    initRenderer();
    await registerRun(mode);
    loadout = baseLoadout();
    runStats = emptyStats();
    lastSavedScoreId = null;
    scoreSubmitted = false;
    levelIndex = 0;
    transitioning = true;
    sessionActive = false;
    gameRunning = false;
    await loadingSequence(true);
}

async function continueToNextLevel() {
    if (selectedUpgrade) {
        loadout = applyUpgrade(loadout, selectedUpgrade);
        if (UPGRADES[selectedUpgrade].maxHpBonus) player.setMaxHp(loadout.maxHp);
        player.ammoMultiplier = loadout.ammoMultiplier;
        selectedUpgrade = null;
    }
    levelIndex += 1;
    transitioning = true;
    gameRunning = false;
    await loadingSequence(false);
}

function requestGameLock() {
    if (TEST_MODE) {
        player.active = true;
        gameRunning = true;
        return;
    }
    canvas.focus();
    let result;
    try {
        result = canvas.requestPointerLock();
    } catch {
        handlePointerLockError();
        return;
    }
    // Chrome returns a promise; Safari/Firefox report failure via "pointerlockerror".
    result?.catch?.(() => handlePointerLockError());
}

function handlePointerLockError() {
    if (!sessionActive || transitioning) return;
    gameRunning = false;
    player.active = false;
    player.releaseInputs();
    setPauseHint("Myš se nepodařilo zachytit. Chvilku počkej a klikni na Pokračovat.");
    showScreen("pause-screen");
}

function setPauseHint(text) {
    const hint = document.getElementById("pause-hint");
    if (hint) hint.textContent = text;
}

function completeLevel() {
    if (transitioning || selfDestructActive) return;
    if (levelIndex === LEVEL_CONFIGS.length - 1) {
        enemyManager.completed = true;
        selfDestructSystem.start(enemyManager);
        return;
    }
    transitioning = true;
    gameRunning = false;
    sessionActive = false;
    player.active = false;
    player.releaseInputs();
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    loadout = { ...loadout, turretKits: turretSystem?.kits || 0 };
    const bonus = sectorBonus(sectorStats, LEVEL_CONFIGS[levelIndex].number);
    if (bonus) player.addScore(bonus);
    const bonusLine = document.getElementById("level-bonus");
    bonusLine.textContent = bonus ? `Bonus za sektor bez zranění: +${bonus}` : "";
    bonusLine.classList.toggle("hidden", !bonus);
    runStats = addStats(runStats, sectorStats);
    renderStats(document.getElementById("level-stats"), sectorStats);
    renderUpgradeOptions();
    document.getElementById("level-score").textContent = String(player.score);
    document.getElementById("level-complete-copy").textContent =
        `${LEVEL_CONFIGS[levelIndex].name} je bez biologických cílů.`;
    showScreen("level-complete-screen");
}

function renderStats(target, stats, extra = []) {
    const rows = [
        ["Čas", formatDuration(stats.seconds)],
        ["Zabití", String(stats.killCount)],
        ["Přesnost", formatPercent(accuracy(stats))],
        ["Utržené poškození", String(Math.round(stats.damageTaken))],
        ["Nejdelší kombo", String(stats.bestCombo)],
        ...extra,
    ];
    const kills = Object.entries(stats.kills).sort((a, b) => b[1] - a[1]);
    if (kills.length) rows.push(["Podle typu", kills.map(([label, count]) => `${label} ${count}`).join(", ")]);
    target.replaceChildren(...rows.flatMap(([term, value]) => {
        const dt = document.createElement("dt");
        dt.textContent = term;
        const dd = document.createElement("dd");
        dd.textContent = value;
        return [dt, dd];
    }));
}

function renderUpgradeOptions() {
    selectedUpgrade = null;
    const container = document.getElementById("upgrade-options");
    container.replaceChildren(...Object.entries(UPGRADES).map(([key, upgrade]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-outline upgrade-option";
        button.dataset.upgrade = key;
        button.setAttribute("role", "radio");
        button.setAttribute("aria-checked", "false");
        const title = document.createElement("strong");
        title.textContent = upgrade.label;
        const description = document.createElement("span");
        description.textContent = upgrade.description;
        button.append(title, description);
        button.addEventListener("click", () => {
            selectedUpgrade = key;
            container.querySelectorAll(".upgrade-option").forEach((option) => {
                option.setAttribute("aria-checked", String(option === button));
            });
            document.getElementById("next-level-btn").focus({ preventScroll: true });
        });
        return button;
    }));
}

async function finishRun(victory) {
    if (!player || runEnded || (!sessionActive && !transitioning && !victory)) return;
    runEnded = true;
    gameRunning = false;
    sessionActive = false;
    transitioning = true;
    player.active = false;
    player.releaseInputs();
    audio.setPaused(false);
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    const screenId = victory ? "victory-screen" : "gameover-screen";
    const scoreElement = document.getElementById(victory ? "victory-score" : "gameover-score");
    const statusElement = document.getElementById(
        victory ? "victory-save-status" : "gameover-save-status",
    );
    scoreElement.textContent = String(player.score);
    runStats = addStats(runStats, sectorStats);
    sectorStats = emptyStats();
    const extra = [
        ["Dosažený sektor", `${levelIndex + 1}/${LEVEL_COUNT}`],
        ["Režim", runMode === "daily" ? "Denní mise" : "Klasická mise"],
    ];
    if (victory) {
        document.getElementById("victory-time-bonus").textContent = String(lastTimeBonus);
        document.getElementById("victory-survivors").textContent = `${rescuedSurvivors}/${totalSurvivors}`;
        renderStats(document.getElementById("victory-stats"), runStats, extra);
    } else {
        document.getElementById("gameover-reason").textContent = gameOverReason;
        renderStats(document.getElementById("gameover-stats"), runStats, extra);
    }
    showScreen(screenId);
    if (!scoreSubmitted) {
        pendingSave = {
            payload: {
                name: sessionStorage.getItem("player_name") || "Neznámý člen",
                score: player.score,
                level: levelIndex + 1,
                victory: Boolean(victory),
                token: runToken,
            },
            statusElement,
            retryButton: document.getElementById(victory ? "victory-save-retry" : "gameover-save-retry"),
        };
        if (player.score <= 0) {
            // Empty runs would only push real results out of the top 10.
            scoreSubmitted = true;
            pendingSave = null;
            statusElement.textContent = "Bez bodů se záznam do žebříčku neukládá.";
        } else {
            await saveRunScore();
        }
    }
    transitioning = false;
}

async function saveRunScore() {
    if (!pendingSave || scoreSaving || scoreSubmitted) return;
    const { payload, statusElement, retryButton } = pendingSave;
    scoreSaving = true;
    retryButton?.classList.add("hidden");
    statusElement.textContent = "Odesílám záznam do terminálu…";
    try {
        const saved = await submitScore(payload);
        scoreSubmitted = true;
        pendingSave = null;
        lastSavedScoreId = Number.isInteger(saved?.id) ? saved.id : null;
        statusElement.textContent = saved?.rank
            ? `Záznam byl bezpečně uložen · ${saved.rank}. místo v žebříčku${runMode === "daily" ? " denní mise" : ""}.`
            : "Záznam byl bezpečně uložen.";
        setBoardMode(runMode, false);
        refreshLeaderboards(runMode, lastSavedScoreId);
    } catch (error) {
        statusElement.textContent = error instanceof Error && error.message ? error.message : SAVE_FAILED;
        if (error?.retryable !== false) retryButton?.classList.remove("hidden");
    } finally {
        scoreSaving = false;
    }
}

function useInteraction() {
    if (airlockSystem?.interact(player, enemyManager)) return;
    hud.showMessage("ŽÁDNÁ INTERAKCE V DOSAHU", 650);
}

function placeTurret() {
    if (!turretSystem?.place(player)) hud.showMessage("VĚŽIČKU NELZE POLOŽIT", 700);
}

function updateHeartbeat(delta) {
    if (!player || player.hp <= 0 || player.hp / player.maxHp > 0.25) {
        heartbeatTimer = 0;
        return;
    }
    heartbeatTimer -= delta;
    if (heartbeatTimer <= 0) {
        audio.heartbeat?.();
        heartbeatTimer = 1.1;
    }
}

function updateTips(delta) {
    tipTimer -= delta;
    if (tipTimer > 0 || !player) return;
    tipTimer = 0.5;
    const position = player.camera.position;
    const nearPickup = (pickupManager?.pickups || []).some((pickup) => (
        !pickup.collected
        && Math.hypot(pickup.group.position.x - position.x, pickup.group.position.z - position.z) < 6
    ));
    if (nearPickup) showTip("pickup");
    if (airlockSystem?.isNear(player) && !airlockSystem.used) showTip("airlock");
    if (oxygenSystem?.inZone) showTip("oxygen");
}

function updateContextHint() {
    if (airlockSystem?.isNear(player) && !airlockSystem.used) {
        hud.setContextHint(`[${keyLabel(settings.bindings.interact[0])}] OTEVŘÍT PŘECHODOVOU KOMORU`);
    } else if (turretSystem?.kits > 0 && !turretSystem.active) {
        hud.setContextHint(`[${keyLabel(settings.bindings.turret[0])}] POLOŽIT VĚŽIČKU (${turretSystem.kits})`);
    } else {
        hud.setContextHint("");
    }
}

function pauseGame() {
    if (!sessionActive || transitioning) return;
    gameRunning = false;
    player.active = false;
    player.releaseInputs();
    audio.setPaused(true);
    setPauseHint("Hra stojí. Pokračuj kliknutím na tlačítko nebo klávesou Enter.");
    showScreen("pause-screen");
}

function resumeGame() {
    if (!sessionActive || transitioning) return;
    audio.setPaused(false);
    showScreen("game-screen");
    requestGameLock();
}

function abandonRun() {
    if (!sessionActive || transitioning) return;
    gameOverReason = "Mise byla přerušena. ORION-9 zůstává v karanténě.";
    finishRun(false);
}

function handlePointerLock() {
    if (TEST_MODE) return;
    if (document.pointerLockElement === canvas) {
        if (sessionActive && !transitioning) {
            player.active = true;
            gameRunning = true;
            timer.reset?.();
        }
    } else if (sessionActive && !transitioning) {
        pauseGame();
    }
}

function animate() {
    window.requestAnimationFrame(animate);
    if (!renderer || !scene || !camera) return;
    timer.update();
    const delta = Math.min(timer.getDelta(), 0.05);
    const elapsed = timer.getElapsed();
    if (gameRunning) {
        camera.getWorldDirection(audioForward);
        audio.setListener(camera.position, audioForward);
        // Each step can end the run (death, escape): stop as soon as it does, so a
        // death and an escape in the same frame cannot both happen.
        const steps = [
            () => player.update(delta, elapsed),
            () => levelBuilder?.update(elapsed),
            () => enemyManager?.update(delta, elapsed, player),
            () => pickupManager?.update(delta, elapsed, player),
            () => barrelManager?.update(delta, player, enemyManager),
            () => airlockSystem?.update(delta),
            () => oxygenSystem?.update(delta, player),
            () => survivorManager?.update(player),
            () => turretSystem?.update(delta, enemyManager),
            () => selfDestructSystem?.update(delta, player),
        ];
        for (const step of steps) {
            step();
            if (!gameRunning) break;
        }
        sectorStats.seconds += delta;
        if (combo.expire(elapsed)) hud.setCombo(0, 1);
        updateHeartbeat(delta);
        updateTips(delta);
        updateContextHint();
        hud.updateRadar(
            player,
            enemyManager?.getRadarEntities() || [],
            pickupManager?.getRadarEntities() || [],
            survivorManager?.getRadarEntities() || [],
            elapsed,
        );
    }
    // Canvas is hidden behind pause/end screens: skip SSAO/bloom work there.
    if (document.body.classList.contains("game-active")) rendering.render(delta);
    updateDebugStats(delta);
}

function toggleTopDownCamera() {
    if (!camera || !world) return;
    topDownCamera = !topDownCamera;
    if (topDownCamera) {
        perspectiveBackup = {
            fov: camera.fov,
            near: camera.near,
            far: camera.far,
            position: camera.position.clone(),
            rotation: camera.rotation.clone(),
        };
        const extent = Math.max(
            world.bounds.maxX - world.bounds.minX,
            world.bounds.maxZ - world.bounds.minZ,
        );
        camera.position.set(0, Math.max(40, extent), 0);
        camera.rotation.set(-Math.PI / 2, 0, 0, "YXZ");
        camera.fov = 50;
        camera.updateProjectionMatrix();
    } else if (perspectiveBackup) {
        camera.fov = perspectiveBackup.fov;
        camera.near = perspectiveBackup.near;
        camera.far = perspectiveBackup.far;
        camera.position.copy(perspectiveBackup.position);
        camera.rotation.copy(perspectiveBackup.rotation);
        camera.updateProjectionMatrix();
        perspectiveBackup = null;
    }
}

function updateDebugStats(delta) {
    if (!DEBUG_MODE || !rendering) return;
    debugFrames += 1;
    debugElapsed += delta;
    if (debugElapsed < 0.5) return;
    const fps = Math.round(debugFrames / debugElapsed);
    const stats = rendering.getStats();
    const input = player?.getInputDebug?.() || {};
    document.getElementById("render-stats").textContent = [
        `FPS ${String(fps).padStart(3, " ")} · ALLOC ${getFrameAllocations()}`,
        `${stats.quality.toUpperCase()} · ${stats.composer ? "COMPOSER" : "DIRECT"}`,
        `CALLS ${stats.calls} · TRI ${stats.triangles}`,
        `GEO ${stats.geometries} · TEX ${stats.textures}`,
        `SSAO ${stats.ssao ? "ON" : "OFF"} · SHADOW ${stats.shadows ? "ON" : "OFF"}`,
        `KEYS ${(input.keys || []).join(",") || "-"} · INSIDE ${input.insideCollider ? "YES" : "no"}`,
        `POS ${input.position ? `${input.position.x.toFixed(1)},${input.position.z.toFixed(1)}` : "-"}`,
        `TOPDOWN ${topDownCamera ? "ON (0)" : "off (0)"}`,
    ].join("\n");
    debugFrames = 0;
    debugElapsed = 0;
}

function weaponKeyLabels() {
    return {
        pulse: keyLabel(settings.bindings.weapon1[0]),
        shotgun: keyLabel(settings.bindings.weapon2[0]),
        flamethrower: keyLabel(settings.bindings.weapon3[0]),
    };
}

function updateControlList() {
    const primary = (action) => keyLabel(settings.bindings[action][0]);
    const labels = {
        move: ["forward", "left", "back", "right"].map(primary).join(""),
        weapons: ["weapon1", "weapon2", "weapon3"].map(primary).join(" / "),
        interact: primary("interact"),
        turret: primary("turret"),
        mute: primary("mute"),
        fullscreen: primary("fullscreen"),
    };
    document.querySelectorAll("[data-binding]").forEach((element) => {
        element.textContent = labels[element.dataset.binding] || element.textContent;
    });
    hud.setWeaponKeys(weaponKeyLabels());
}

function setBoardMode(mode, load = true) {
    document.querySelectorAll("[data-board-mode]").forEach((tab) => {
        tab.setAttribute("aria-selected", String(tab.dataset.boardMode === mode));
    });
    if (load) loadLeaderboard(document.querySelector("[data-board-panel]"), mode);
}

function toggleFullscreen() {
    if (document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
    } else {
        document.documentElement.requestFullscreen?.().catch(() => {
            hud.showMessage("CELOU OBRAZOVKU PROHLÍŽEČ NEPOVOLIL", 1400);
        });
    }
}

function settingValueLabel(name, value) {
    if (name === "sensitivity") return `${Number(value).toFixed(2).replace(".", ",")}×`;
    if (name === "fov") return `${Math.round(value)}°`;
    if (name === "volume") return `${Math.round(value * 100)} %`;
    return "";
}

function applySettings() {
    player && (player.settings = settings);
    if (camera && camera.fov !== settings.fov) {
        camera.fov = settings.fov;
        camera.updateProjectionMatrix();
    }
    audio.setVolume(settings.volume);
    document.querySelectorAll("[data-setting]").forEach((input) => {
        const name = input.dataset.setting;
        if (input.type === "checkbox") input.checked = Boolean(settings[name]);
        else input.value = String(settings[name]);
        const label = document.querySelector(`[data-setting-value="${name}"]`);
        if (label) label.textContent = settingValueLabel(name, settings[name]);
    });
    renderBindingList();
    updateControlList();
}

function renderBindingList() {
    const list = document.getElementById("binding-list");
    if (!list) return;
    list.replaceChildren(...ACTIONS.map((action) => {
        const item = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = ACTION_LABELS[action];
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-outline binding-button";
        button.dataset.action = action;
        button.textContent = captureAction === action ? "Stiskni klávesu…" : bindingLabel(settings, action);
        button.setAttribute("aria-label", `${ACTION_LABELS[action]}: ${bindingLabel(settings, action)}. Změnit`);
        button.addEventListener("click", () => {
            captureAction = action;
            document.getElementById("rebind-hint").textContent =
                `Stiskni novou klávesu pro „${ACTION_LABELS[action]}“. Esc zruší.`;
            renderBindingList();
            list.querySelector(`[data-action="${action}"]`)?.focus();
        });
        item.append(name, button);
        return item;
    }));
}

function openSettings() {
    const visible = document.querySelector(".screen:not(.hidden)");
    settingsReturnScreen = visible && visible.id !== "settings-screen" ? visible.id : "menu-screen";
    captureAction = null;
    applySettings();
    showScreen("settings-screen");
}

function closeSettings() {
    captureAction = null;
    saveSettings(settings);
    showScreen(settingsReturnScreen);
}

function handleRebindKey(event) {
    if (!captureAction) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    const hint = document.getElementById("rebind-hint");
    if (event.code === "Escape") {
        hint.textContent = "Změna zrušena.";
    } else if (bindKey(settings, captureAction, event.code)) {
        hint.textContent = `${ACTION_LABELS[captureAction]}: ${keyLabel(event.code)}`;
        saveSettings(settings);
    } else {
        hint.textContent = "Tuhle klávesu nejde přiřadit.";
    }
    captureAction = null;
    applySettings();
    return true;
}

function showLoginError(message) {
    const error = document.getElementById("login-error");
    error.textContent = message;
    error.classList.add("show");
}

function login() {
    const input = document.getElementById("player-name");
    const name = input.value.normalize("NFC").trim();
    const error = validatePlayerName(name);
    if (error) {
        showLoginError(error);
        input.focus();
        return;
    }
    sessionStorage.setItem("player_name", name);
    document.getElementById("login-error").classList.remove("show");
    showScreen("menu-screen");
}

function initUi() {
    installLeaderboardErrorHandling();
    const savedName = sessionStorage.getItem("player_name");
    if (savedName) document.getElementById("player-name").value = savedName;
    const qualityToggle = document.getElementById("quality-toggle");
    qualityToggle.textContent = quality === "high" ? "VYSOKÁ" : "NÍZKÁ";
    brightness = Math.max(
        LIGHTING.brightness.min,
        Math.min(brightness, LIGHTING.brightness.max),
    );
    applyBrightness();

    document.getElementById("main-title").addEventListener("click", () => {
        if (sessionActive && !window.confirm("Opustit rozehranou misi? Skóre se neuloží.")) return;
        window.location.reload();
    });
    document.getElementById("abandon-btn").addEventListener("click", () => {
        if (window.confirm("Vzdát misi? Dosažené skóre se uloží do žebříčku.")) abandonRun();
    });
    document.getElementById("gameover-save-retry").addEventListener("click", saveRunScore);
    document.getElementById("victory-save-retry").addEventListener("click", saveRunScore);
    document.getElementById("mobile-continue").addEventListener("click", () => {
        document.getElementById("mobile-warning").classList.add("hidden");
    });
    const muteButtons = document.querySelectorAll("[data-mute-toggle]");
    const syncMute = () => muteButtons.forEach((button) => {
        button.textContent = audio.muted ? "ZVUK VYPNUTÝ" : "ZVUK ZAPNUTÝ";
    });
    const toggleMute = () => {
        audio.setMuted(!audio.muted);
        localStorage.setItem("orion_muted", audio.muted ? "1" : "0");
        syncMute();
    };
    audio.setMuted(localStorage.getItem("orion_muted") === "1");
    syncMute();
    muteButtons.forEach((button) => button.addEventListener("click", toggleMute));
    window.addEventListener("keydown", (event) => {
        if (event.repeat || event.target?.tagName === "INPUT") return;
        const action = actionForCode(settings, event.code);
        if (action === "mute") toggleMute();
        if (action === "fullscreen") toggleFullscreen();
    });
    // Losing focus (Alt/Cmd+Tab, another window) must not leave keys "held".
    window.addEventListener("blur", () => player?.releaseInputs());
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            player?.releaseInputs();
            if (gameRunning && !TEST_MODE) pauseGame();
            audio.setPaused(true);
        } else if (!(sessionActive && !gameRunning)) {
            // Back from another tab: resume sound unless the pause screen is up.
            audio.setPaused(false);
        }
    });
    document.addEventListener("pointerlockerror", () => {
        if (!TEST_MODE) handlePointerLockError();
    });
    // After a failed/early lock attempt, clicking the game view tries again.
    canvas.addEventListener("click", () => {
        if (!TEST_MODE && sessionActive && !gameRunning && !transitioning
            && document.pointerLockElement !== canvas) requestGameLock();
    });
    document.getElementById("join-btn").addEventListener("click", login);
    document.getElementById("player-name").addEventListener("keydown", (event) => {
        if (event.key === "Enter") login();
    });
    document.getElementById("start-btn").addEventListener("click", () => startNewGame("classic"));
    document.getElementById("daily-btn").addEventListener("click", () => startNewGame("daily"));
    document.getElementById("resume-btn").addEventListener("click", resumeGame);
    document.getElementById("next-level-btn").addEventListener("click", continueToNextLevel);
    document.getElementById("retry-btn").addEventListener("click", () => startNewGame(runMode));
    document.getElementById("victory-retry-btn").addEventListener("click", () => startNewGame(runMode));
    // Settings screen (menu + pause) and key rebinding.
    document.getElementById("settings-btn").addEventListener("click", openSettings);
    document.querySelectorAll("[data-open-settings]").forEach((button) => button.addEventListener("click", openSettings));
    document.getElementById("settings-back-btn").addEventListener("click", closeSettings);
    document.getElementById("reset-bindings-btn").addEventListener("click", () => {
        resetBindings(settings);
        saveSettings(settings);
        applySettings();
        document.getElementById("rebind-hint").textContent = "Klávesy vráceny na výchozí.";
    });
    document.getElementById("reset-tips-btn").addEventListener("click", () => {
        tips.reset();
        document.getElementById("rebind-hint").textContent = "Nápovědy se znovu zobrazí.";
    });
    document.querySelectorAll("[data-setting]").forEach((input) => {
        input.addEventListener("input", () => {
            const name = input.dataset.setting;
            settings[name] = input.type === "checkbox" ? input.checked : Number(input.value);
            saveSettings(settings);
            applySettings();
        });
    });
    // Capture phase: a key being rebound must not also trigger its old action.
    window.addEventListener("keydown", handleRebindKey, true);
    document.querySelectorAll("[data-fullscreen-toggle]").forEach((button) => button.addEventListener("click", toggleFullscreen));
    document.querySelectorAll("[data-board-mode]").forEach((tab) => {
        tab.addEventListener("click", () => setBoardMode(tab.dataset.boardMode));
    });
    applySettings();
    qualityToggle.addEventListener("click", (event) => {
        quality = quality === "high" ? "low" : "high";
        localStorage.setItem("orion_quality", quality);
        event.currentTarget.textContent = quality === "high" ? "VYSOKÁ" : "NÍZKÁ";
        // Mid-run (settings opened from pause) a reload would throw the run away.
        if (renderer && !sessionActive) window.location.reload();
    });
    const brightnessSliders = document.querySelectorAll("[data-brightness-slider]");
    brightnessSliders.forEach((slider) => {
        slider.value = String(brightness);
        slider.addEventListener("input", (event) => {
            brightness = Number(event.currentTarget.value);
            localStorage.setItem("orion_brightness", String(brightness));
            brightnessSliders.forEach((other) => { other.value = String(brightness); });
            applyBrightness();
        });
    });
    document.addEventListener("pointerlockchange", handlePointerLock);
    if (DEBUG_MODE) {
        document.getElementById("render-stats").classList.remove("hidden");
        window.addEventListener("keydown", (event) => {
            if (event.code === "Digit0" && !event.repeat) toggleTopDownCamera();
        });
    }
    window.addEventListener("beforeunload", () => {
        disposeVisuals();
        rendering?.dispose();
    }, { once: true });
    if (!window.matchMedia("(any-pointer: fine)").matches && !TEST_MODE) {
        document.getElementById("mobile-warning").classList.remove("hidden");
    }
}

async function ensureTestGame(level = 1) {
    initRenderer();
    if (!runToken) await registerRun("classic");
    if (!world) {
        levelIndex = level - 1;
        setupLevel(levelIndex, true, false);
        sessionActive = true;
        gameRunning = true;
        transitioning = false;
        player.active = true;
        showScreen("game-screen");
    }
}

function exposeTestApi() {
    if (!TEST_MODE) return;
    window.__game = {
        async waitReady() {
            await ensureTestGame();
            return true;
        },
        getState() {
            return {
                levelIndex,
                levelNumber: levelIndex + 1,
                hp: player?.hp ?? 0,
                score: player?.score ?? 0,
                active: gameRunning,
                godmode: player?.godmode ?? false,
                bounds: world ? { ...world.bounds } : null,
                colliderCount: world?.colliders.length || 0,
                enemyCount: enemyManager?.enemies.filter((enemy) => !enemy.dead).length || 0,
                selfDestruct: selfDestructSystem?.active || false,
                oxygen: oxygenSystem?.oxygen ?? null,
                airlockUsed: airlockSystem?.used || false,
                rescuedSurvivors,
                weapon: player?.activeWeapon || null,
                unlockedWeapons: player ? [...player.unlockedWeapons] : [],
                ammo: player ? { ...player.ammo } : {},
                turretActive: Boolean(turretSystem?.active),
                turretKits: turretSystem?.kits || 0,
            };
        },
        getPlayerPos() {
            return { x: player.camera.position.x, z: player.camera.position.z };
        },
        getPlayerStart() {
            return { x: world.playerStart.x, y: world.playerStart.y, z: world.playerStart.z };
        },
        isPlayerStartBlocked() {
            return isInsideAnyCollider(
                world.playerStart,
                GAME_CONFIG.player.radius,
                gameplayColliders(world.colliders),
            );
        },
        getInputDebug: () => player.getInputDebug(),
        getFrameAllocations: () => getFrameAllocations(),
        resetFrameAllocations: () => resetFrameAllocations(),
        shoot(now = performance.now() / 1000) {
            return player.shoot(now);
        },
        checkFloorIntegrity(options = {}) {
            return findFloorHoles(world.layoutGraph || world.layout, options);
        },
        checkWallIntegrity(options = {}) {
            return findWallBreaches(world.layoutGraph || world.layout, options);
        },
        checkCornerIntegrity(options = {}) {
            return findCornerBreaches(world.layoutGraph || world.layout, options);
        },
        getLayoutValidation: () => world.layoutValidation || null,
        getNavNodes: () => (world.navNodes || []).map((node) => ({ ...node })),
        getModules: () => (world.layoutGraph?.modules || []).map((mod) => ({
            id: mod.id,
            type: mod.type,
            angle: mod.angle,
            center: { ...mod.center },
            isBoss: Boolean(mod.isBoss),
        })),
        getHub: () => {
            const hub = world.layoutGraph?.hub;
            if (!hub) return null;
            return {
                id: hub.id,
                center: { ...hub.center },
                radius: hub.radius,
                isBoss: Boolean(hub.isBoss),
                tunnelIds: [...(hub.tunnelIds || [])],
            };
        },
        isInsideModule(moduleId) {
            const graph = world.layoutGraph;
            const mod = moduleId === "hub-core"
                ? graph?.hub
                : graph?.modules?.find((item) => item.id === moduleId);
            if (!mod) return false;
            return isInsideModuleBounds(
                player.camera.position.x,
                player.camera.position.z,
                mod,
            );
        },
        walkToward(x, z, seconds = 2) {
            const steps = Math.ceil(seconds * 60);
            const speed = GAME_CONFIG.player.speed / 60;
            let stuckFrames = 0;
            for (let index = 0; index < steps; index += 1) {
                const beforeX = player.camera.position.x;
                const beforeZ = player.camera.position.z;
                const dx = x - beforeX;
                const dz = z - beforeZ;
                const length = Math.hypot(dx, dz) || 1;
                if (length < 0.35) break;
                const fx = dx / length;
                const fz = dz / length;
                player.moveBy(fx * speed, fz * speed);
                const moved = Math.hypot(
                    player.camera.position.x - beforeX,
                    player.camera.position.z - beforeZ,
                );
                if (moved < speed * 0.15) {
                    stuckFrames += 1;
                    // Strafe left/right to slip past jambs / corner catches.
                    const side = stuckFrames % 2 === 0 ? 1 : -1;
                    player.moveBy(-fz * speed * side, fx * speed * side);
                    player.moveBy(fx * speed, fz * speed);
                } else {
                    stuckFrames = 0;
                }
            }
            return this.getPlayerPos();
        },
        walkNavPath(nodeIds, secondsPerHop = 2.5) {
            const byId = new Map((world.navNodes || []).map((node) => [node.id, node]));
            nodeIds.forEach((id) => {
                const node = byId.get(id);
                if (!node) return;
                this.walkToward(node.x, node.z, secondsPerHop);
            });
            return this.getPlayerPos();
        },
        clearLivingEnemies() {
            (enemyManager?.enemies || []).forEach((enemy) => {
                if (enemy.dead || enemy.definition.boss) return;
                enemy.hp = 0;
                enemy.dead = true;
            });
            enemyManager?._notifyCount?.();
            // Trigger boss spawn check via a tiny update tick.
            if (enemyManager && !enemyManager.bossSpawned) {
                const living = enemyManager.enemies.filter((enemy) => !enemy.dead);
                if (living.length === 0) enemyManager._spawnBoss();
            }
            return {
                remaining: enemyManager?.enemies.filter((enemy) => !enemy.dead).length || 0,
                bossSpawned: Boolean(enemyManager?.bossSpawned),
            };
        },
        rescueStuckEnemies: () => enemyManager?.rescueStuckEnemies?.() || 0,
        getBossState() {
            const bosses = (enemyManager?.enemies || [])
                .filter((enemy) => !enemy.dead && enemy.definition.boss)
                .map((enemy) => ({
                    type: enemy.type,
                    position: {
                        x: enemy.group.position.x,
                        y: enemy.group.position.y,
                        z: enemy.group.position.z,
                    },
                    insideCollider: isInsideAnyCollider(
                        enemy.group.position,
                        enemy.radius * 0.75,
                        gameplayColliders(world.colliders),
                    ),
                }));
            return {
                bossSpawned: Boolean(enemyManager?.bossSpawned),
                arena: world.bossArena
                    ? {
                        x: world.bossArena.center.x,
                        z: world.bossArena.center.z,
                        moduleId: world.bossArena.moduleId || null,
                    }
                    : null,
                bosses,
            };
        },
        isWalkable: (x, z) => isOnWalkableFloor(x, z, world.layout),
        setPlayerPos(x, z) {
            const radius = GAME_CONFIG.player.radius;
            player.camera.position.x = Math.max(
                world.bounds.minX + radius,
                Math.min(x, world.bounds.maxX - radius),
            );
            player.camera.position.z = Math.max(
                world.bounds.minZ + radius,
                Math.min(z, world.bounds.maxZ - radius),
            );
        },
        move(direction, seconds) {
            const vectors = {
                forward: [0, -1],
                back: [0, 1],
                left: [-1, 0],
                right: [1, 0],
            };
            const vector = vectors[direction];
            if (!vector) throw new Error("Unknown direction");
            const steps = Math.ceil(seconds * 60);
            for (let index = 0; index < steps; index += 1) {
                player.moveBy(
                    vector[0] * GAME_CONFIG.player.speed / 60,
                    vector[1] * GAME_CONFIG.player.speed / 60,
                );
            }
            return this.getPlayerPos();
        },
        getHP: () => player.hp,
        setGodmode: (enabled) => player.setGodmode(enabled),
        async skipToLevel(number, options = {}) {
            if (number < 1 || number > LEVEL_COUNT) throw new Error(`Level must be 1-${LEVEL_COUNT}`);
            await ensureTestGame();
            setupLevel(number - 1, false, Boolean(options.spawnEnemies));
            sessionActive = true;
            gameRunning = true;
            player.active = true;
            return this.getState();
        },
        isInsideAnyCollider(position) {
            return isInsideAnyCollider(
                position,
                GAME_CONFIG.player.radius,
                gameplayColliders(world.colliders),
            );
        },
        getColliders: () => world.colliders.map((collider) => ({ ...collider })),
        getBounds: () => ({ ...world.bounds }),
        getSpawnRules: () => ({
            safeRadius: SPAWN_SAFE_RADIUS,
            graceSeconds: SPAWN_GRACE_SECONDS,
            graceRemaining: enemyManager?.graceRemaining || 0,
            playerStart: world
                ? { x: world.playerStart.x, z: world.playerStart.z }
                : null,
            seed: world?.seed ?? null,
            levelCount: LEVEL_COUNT,
        }),
        getSpawnSeed: () => world?.seed ?? null,
        getSpawnPositions: () => (enemyManager?.enemies || [])
            .filter((enemy) => !enemy.dead)
            .map((enemy) => ({
                type: enemy.type,
                x: enemy.group.position.x,
                z: enemy.group.position.z,
            })),
        getLevelCount: () => LEVEL_COUNT,
        getEnemies: () => (enemyManager?.enemies || [])
            .filter((enemy) => !enemy.dead)
            .map((enemy) => {
                const position = enemy.group.position;
                return {
                    type: enemy.type,
                    state: enemy.stalkerState || null,
                    jumpElapsed: enemy.jumpElapsed ?? null,
                    position: { x: position.x, y: position.y, z: position.z },
                    distanceFromStart: Math.hypot(
                        position.x - world.playerStart.x,
                        position.z - world.playerStart.z,
                    ),
                    insideCollider: isInsideAnyCollider(
                        position,
                        enemy.radius * 0.75,
                        gameplayColliders(world.colliders),
                    ),
                };
            }),
        provokeCeilingStalker() {
            const stalker = (enemyManager?.enemies || []).find((enemy) => (
                !enemy.dead && enemy.definition.ceilingStalker
            ));
            if (!stalker) return null;
            player.camera.position.x = stalker.group.position.x;
            player.camera.position.z = stalker.group.position.z;
            stalker.alertTimer = 5;
            stalker.stalkerState = "warning";
            stalker.stalkerTimer = 0.15;
            return {
                x: stalker.group.position.x,
                z: stalker.group.position.z,
                state: stalker.stalkerState,
            };
        },
        /** Advance gameplay systems without relying on rAF (Playwright throttles timers). */
        tickGame(seconds = 1) {
            const step = 1 / 60;
            const frames = Math.max(1, Math.ceil(seconds / step));
            let elapsed = timer.getElapsed();
            gameRunning = true;
            player.active = true;
            for (let index = 0; index < frames; index += 1) {
                elapsed += step;
                sectorStats.seconds += step;
                player.update(step, elapsed);
                levelBuilder?.update(elapsed);
                enemyManager?.update(step, elapsed, player);
                pickupManager?.update(step, elapsed, player);
                barrelManager?.update(step, player, enemyManager);
                airlockSystem?.update(step);
                oxygenSystem?.update(step, player);
                survivorManager?.update(player);
                turretSystem?.update(step, enemyManager);
                selfDestructSystem?.update(step, player);
            }
            return {
                seconds,
                frames,
                graceRemaining: enemyManager?.graceRemaining || 0,
            };
        },
        async forceGameOver(score = null) {
            if (score !== null) player.score = score;
            sessionActive = true;
            await finishRun(false);
        },
        forceLevelComplete() {
            completeLevel();
            return document.getElementById("level-complete-screen").classList.contains("hidden") === false;
        },
        chooseUpgrade(key) {
            document.querySelector(`[data-upgrade="${key}"]`)?.click();
            return selectedUpgrade;
        },
        async nextLevel() {
            await continueToNextLevel();
            return levelIndex + 1;
        },
        getRunInfo: () => ({
            mode: runMode,
            hasToken: Boolean(runToken),
            daySeed: runDaySeed,
            loadout: { ...loadout },
            maxHp: player.maxHp,
            ammoMultiplier: player.ammoMultiplier,
            turretKits: turretSystem?.kits ?? 0,
            turretLifetimeBonus: turretSystem?.lifetimeBonus ?? 0,
            combo: combo.count,
            sectorStats: { ...sectorStats },
            heat: player.heat,
            overheated: player.overheated,
        }),
        registerKillForTest(baseScore = 10) {
            registerKill({ type: "crawler", label: "Plazivec", elite: false, boss: false, baseScore });
            return { score: player.score, combo: combo.count };
        },
        getSettings: () => JSON.parse(JSON.stringify(settings)),
        getPickups: () => pickupManager.pickups
            .filter((pickup) => !pickup.collected)
            .map((pickup) => ({
                kind: pickup.kind,
                subtype: pickup.subtype,
                position: { x: pickup.group.position.x, z: pickup.group.position.z },
            })),
        getFeatures: () => ({
            airlock: world.airlockPosition
                ? { x: world.airlockPosition.x, z: world.airlockPosition.z }
                : null,
            oxygenZone: world.oxygenZone ? { ...world.oxygenZone } : null,
            barrels: barrelManager.getState(),
            survivors: survivorManager.getRadarEntities().map((item) => ({
                x: item.position.x,
                z: item.position.z,
            })),
            escape: world.escapePoint
                ? { x: world.escapePoint.x, z: world.escapePoint.z }
                : null,
        }),
        interact: () => useInteraction(),
        placeTurret: () => placeTurret(),
        shootBarrel(index = 0) {
            const barrel = barrelManager.barrels[index];
            if (!barrel || barrel.exploded) return false;
            barrelManager._explode(barrel, player, enemyManager);
            return true;
        },
        startSelfDestruct() {
            selfDestructSystem.start(enemyManager);
        },
        getRenderStats() {
            return rendering?.getStats() || null;
        },
        benchmark(options = {}) {
            const frameCount = Math.max(10, Math.min(300, options.frames || 60));
            return new Promise((resolve) => {
                const samples = [];
                let previous = performance.now();
                const sample = (now) => {
                    samples.push(now - previous);
                    previous = now;
                    if (samples.length < frameCount) {
                        window.requestAnimationFrame(sample);
                        return;
                    }
                    const sorted = [...samples].sort((a, b) => a - b);
                    const averageMs = samples.reduce((sum, value) => sum + value, 0)
                        / samples.length;
                    resolve({
                        frames: samples.length,
                        averageMs,
                        fps: 1000 / averageMs,
                        p95Ms: sorted[Math.floor(sorted.length * 0.95)],
                        render: rendering.getStats(),
                    });
                };
                window.requestAnimationFrame(sample);
            });
        },
    };
}

initUi();
exposeTestApi();
animate();
