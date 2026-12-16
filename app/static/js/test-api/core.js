// [INT] Test API core (05 §1.6, §3.8): session, run, player, sector features.
// The factory reads ctx only inside the methods, so it can be imported and
// created in Node (tests/unit/test-api-keys.test.js).
import { FEATURES, GAME_CONFIG, LEVEL_CONFIGS, LEVEL_COUNT } from "../config.js";
import { gameplayColliders, isInsideAnyCollider } from "../collision.js";
import { placeTurret, useInteraction } from "../game/interactions.js";
import { createLevelRuntime } from "../game/level-runtime.js";
import { registerKill, registerRun } from "../game/scoring.js";
import { attachRenderer, completeLevel, continueToNextLevel, finishRun, pauseGame } from "../game/session.js";
import { showScreen } from "../ui/screens.js";

/** Starts a test run on the first call (renderer, run token, sector 1 without enemies). */
export async function ensureTestGame(ctx, level = 1) {
    const { session, run } = ctx;
    // Same renderer guards as production (render error pause, lost context), CORR-5/CORR-8.
    attachRenderer(ctx);
    if (!run.token) await registerRun(ctx, "classic");
    if (!ctx.level?.world) {
        run.levelIndex = level - 1;
        createLevelRuntime(ctx, run.levelIndex, { freshRun: true, spawnEnemies: false });
        session.sessionActive = true;
        session.gameRunning = true;
        session.transitioning = false;
        ctx.player.active = true;
        showScreen("game-screen");
    }
}

/** Player position on the floor plane. */
export function playerPosition(ctx) {
    return { x: ctx.player.camera.position.x, z: ctx.player.camera.position.z };
}

function stateOf(ctx) {
    const { level, player, run, session } = ctx;
    const levelWorld = level?.world || null;
    return {
        levelIndex: run.levelIndex,
        levelNumber: run.levelIndex + 1,
        hp: player?.hp ?? 0,
        score: player?.score ?? 0,
        active: session.gameRunning,
        godmode: player?.godmode ?? false,
        bounds: levelWorld ? { ...levelWorld.bounds } : null,
        colliderCount: levelWorld?.collision.colliders.length || 0,
        enemyCount: level?.enemies?.enemies.filter((enemy) => !enemy.dead).length || 0,
        selfDestruct: level?.selfDestruct?.active || false,
        oxygen: level?.oxygen?.oxygen ?? null,
        airlockUsed: level?.airlock?.used || false,
        rescuedSurvivors: run.rescuedSurvivors,
        weapon: player?.activeWeapon || null,
        unlockedWeapons: player ? [...player.unlockedWeapons] : [],
        ammo: player ? { ...player.ammo } : {},
        turretActive: Boolean(level?.turret?.active),
        turretKits: level?.turret?.kits || 0,
        phase: session.phase,
        generator: levelWorld?.generator ?? null,
    };
}

/**
 * Sector parameters the tests check against (05 §3.8): feature counts from
 * FEATURES, threats from LEVEL_THREATS, v7 layout targets from LEVEL_LAYOUTS
 * (null while the layout has no such key, e.g. legacy).
 * @param {number} number 1-based sector
 */
export function levelConfigSummary(number) {
    const index = Math.trunc(Number(number)) - 1;
    const config = LEVEL_CONFIGS[index];
    if (!config) throw new Error(`Level must be 1-${LEVEL_COUNT}`);
    const layout = config.layout || {};
    return {
        barrels: FEATURES.barrels.countByLevel[index] ?? 0,
        survivors: FEATURES.survivors.countByLevel[index] ?? 0,
        oxygenZone: Boolean(config.oxygenZone),
        airlock: Boolean(config.airlock),
        weaponPickup: config.weaponPickup ?? null,
        turretKit: Boolean(config.turretKit),
        enemies: { ...config.enemies },
        elite: { ...config.elite },
        boss: config.boss,
        targetArea: layout.targetArea ?? null,
        minRooms: layout.minRooms ?? null,
        maxRooms: layout.maxRooms ?? null,
    };
}

export function coreApi(ctx) {
    const world = () => ctx.level.world;
    return {
        async waitReady() {
            await ensureTestGame(ctx);
            return true;
        },
        getState: () => stateOf(ctx),
        getPhase: () => ctx.session.phase,
        getLevelConfig: (number) => levelConfigSummary(number),
        getPlayerPos: () => playerPosition(ctx),
        getPlayerStart() {
            const start = world().playerStart;
            return { x: start.x, y: start.y, z: start.z };
        },
        isPlayerStartBlocked() {
            return isInsideAnyCollider(
                world().playerStart,
                GAME_CONFIG.player.radius,
                gameplayColliders(world().collision.colliders),
            );
        },
        getInputDebug: () => ctx.player.getInputDebug(),
        setPlayerPos(x, z) {
            const radius = GAME_CONFIG.player.radius;
            const { bounds } = world();
            ctx.player.camera.position.x = Math.max(
                bounds.minX + radius,
                Math.min(x, bounds.maxX - radius),
            );
            ctx.player.camera.position.z = Math.max(
                bounds.minZ + radius,
                Math.min(z, bounds.maxZ - radius),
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
                ctx.player.moveBy(
                    vector[0] * GAME_CONFIG.player.speed / 60,
                    vector[1] * GAME_CONFIG.player.speed / 60,
                );
            }
            return playerPosition(ctx);
        },
        getHP: () => ctx.player.hp,
        setGodmode: (enabled) => ctx.player.setGodmode(enabled),
        async skipToLevel(number, options = {}) {
            const { session } = ctx;
            if (number < 1 || number > LEVEL_COUNT) throw new Error(`Level must be 1-${LEVEL_COUNT}`);
            await ensureTestGame(ctx);
            createLevelRuntime(ctx, number - 1, { freshRun: false, spawnEnemies: Boolean(options.spawnEnemies) });
            session.sessionActive = true;
            session.gameRunning = true;
            ctx.player.active = true;
            return stateOf(ctx);
        },
        getLevelCount: () => LEVEL_COUNT,
        /**
         * Advance gameplay without relying on rAF (Playwright throttles timers).
         * Runs the same GameLoop.step as a real frame, minus realFrameOnly systems.
         */
        tickGame(seconds = 1) {
            const step = 1 / 60;
            const frames = Math.max(1, Math.ceil(seconds / step));
            // Game time continues from the last step (ctx.noise.time = t of GameLoop.step), so
            // several tickGame calls in one evaluate advance the NoiseBus clock like the game
            // does instead of restarting at the wall-clock timer (C4: rapid-fire merging).
            let elapsed = Math.max(ctx.timer.getElapsed(), ctx.noise?.time ?? 0);
            ctx.session.gameRunning = true;
            ctx.player.active = true;
            for (let index = 0; index < frames; index += 1) {
                elapsed += step;
                ctx.noise.time = elapsed;
                ctx.loop.step(step, elapsed, false);
            }
            return {
                seconds,
                frames,
                graceRemaining: ctx.level?.enemies?.graceRemaining || 0,
            };
        },
        async forceGameOver(score = null) {
            if (score !== null) ctx.player.score = score;
            ctx.session.sessionActive = true;
            await finishRun(ctx, false);
        },
        /**
         * Pause screen as a lost pointer lock (Esc) shows it; test mode has no pointer lock
         * (UI-M1: the confirmation dialog of "Vzdát misi" opens from this screen).
         * @returns {boolean} true when the game was paused
         */
        pauseForTest() {
            return pauseGame(ctx);
        },
        forceLevelComplete() {
            completeLevel(ctx);
            return document.getElementById("level-complete-screen").classList.contains("hidden") === false;
        },
        chooseUpgrade(key) {
            document.querySelector(`[data-upgrade="${key}"]`)?.click();
            return ctx.run.selectedUpgrade;
        },
        async nextLevel() {
            await continueToNextLevel(ctx);
            return ctx.run.levelIndex + 1;
        },
        getRunInfo: () => {
            const { player, run } = ctx;
            const turret = ctx.level?.turret;
            return {
                mode: run.mode,
                hasToken: Boolean(run.token),
                daySeed: run.daySeed,
                loadout: { ...run.loadout },
                maxHp: player.maxHp,
                ammoMultiplier: player.ammoMultiplier,
                turretKits: turret?.kits ?? 0,
                turretLifetimeBonus: turret?.lifetimeBonus ?? 0,
                combo: ctx.combo.count,
                sectorStats: { ...run.sectorStats },
                heat: player.heat,
                overheated: player.overheated,
            };
        },
        registerKillForTest(baseScore = 10) {
            registerKill(ctx, { type: "crawler", label: "Plazivec", elite: false, boss: false, baseScore });
            return { score: ctx.player.score, combo: ctx.combo.count };
        },
        getSettings: () => JSON.parse(JSON.stringify(ctx.settings)),
        getPickups: () => ctx.level.pickups.pickups
            .filter((pickup) => !pickup.collected)
            .map((pickup) => ({
                kind: pickup.kind,
                subtype: pickup.subtype,
                position: { x: pickup.group.position.x, z: pickup.group.position.z },
            })),
        getFeatures: () => {
            const level = ctx.level;
            const levelWorld = level.world;
            return {
                airlock: levelWorld.airlockPosition
                    ? { x: levelWorld.airlockPosition.x, z: levelWorld.airlockPosition.z }
                    : null,
                oxygenZone: levelWorld.oxygenZone ? { ...levelWorld.oxygenZone } : null,
                barrels: level.barrels.getState(),
                survivors: level.survivors.getRadarEntities().map((item) => ({
                    x: item.position.x,
                    z: item.position.z,
                })),
                escape: levelWorld.escapePoint
                    ? { x: levelWorld.escapePoint.x, z: levelWorld.escapePoint.z }
                    : null,
            };
        },
        interact: () => useInteraction(ctx),
        placeTurret: () => placeTurret(ctx),
        shootBarrel(index = 0) {
            const { level } = ctx;
            const barrel = level.barrels.barrels[index];
            if (!barrel || barrel.exploded) return false;
            level.barrels._explode(barrel, ctx.player, level.enemies);
            return true;
        },
        startSelfDestruct() {
            ctx.level.selfDestruct.start(ctx.level.enemies);
        },
    };
}
