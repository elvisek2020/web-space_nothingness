// [INT] One sector (05 §3.4): world, lighting, enemies and the other systems come
// from the provider slots (game/providers.js), the HUD is reset, the systems go to
// the game loop. dispose() runs in reverse creation order.
import { FIXED_TEST_SEED, GAME_CONFIG, LEVEL_CONFIGS } from "../config.js";
import { BarrelManager } from "../barrels.js";
import { gameplayColliders, isInsideAnyCollider } from "../collision.js";
import { EVENTS } from "../core/events.js";
import { seededRandom } from "../core/rng.js";
import { PickupManager } from "../pickups.js";
import { dailyLevelSeed, emptyStats } from "../progression.js";
import {
    AirlockSystem,
    OxygenSystem,
    SelfDestructSystem,
    SurvivorManager,
    TurretSystem,
} from "../systems.js";
import {
    createAirlockCallbacks,
    createEnemyCallbacks,
    createFeedbackSystem,
    createOxygenCallbacks,
    createPickupCallbacks,
    createRadarSystem,
    createSelfDestructCallbacks,
    createSurvivorCallbacks,
    createTurretCallbacks,
    showTip,
} from "../ui/hud-bindings.js";
import { weaponKeyLabels } from "../ui/text.js";
import { validateWorldData } from "../world/contract.js";
import { runtimeQuality } from "./context.js";
import { SYSTEM_ORDER } from "./loop.js";
import { applyBrightness } from "./renderer-host.js";
import { DEFAULT_GAME_OVER_REASON, TOTAL_SURVIVORS } from "./state.js";

export function createLevelSeed(ctx, index) {
    if (ctx.flags.test) return FIXED_TEST_SEED + index;
    // Daily mission: the same station for every crew that day.
    if (ctx.run.mode === "daily" && ctx.run.daySeed) return dailyLevelSeed(ctx.run.daySeed, index);
    return (Date.now() ^ Math.floor(Math.random() * 1e9)) + index * 997;
}

/**
 * The sector's update systems in SYSTEM_ORDER. The classic ones read the live
 * ctx.level and ctx.player through the frame context, like the old module
 * variables; the provider systems (lighting, flashlight, minimap, extra) are
 * the objects of the current sector.
 */
export function createLevelSystems(ctx) {
    const systems = [
        { id: "player", order: SYSTEM_ORDER.player, update: (dt, t, frame) => frame.player.update(dt, t) },
        { id: "level", order: SYSTEM_ORDER.level, update: (dt, t, frame) => frame.level?.builderUpdate?.(t) },
        {
            id: "enemies",
            order: SYSTEM_ORDER.enemies,
            update: (dt, t, frame) => frame.level?.enemies?.update(dt, t, frame.player),
        },
        {
            id: "pickups",
            order: SYSTEM_ORDER.pickups,
            update: (dt, t, frame) => frame.level?.pickups?.update(dt, t, frame.player),
        },
        {
            id: "barrels",
            order: SYSTEM_ORDER.barrels,
            update: (dt, t, frame) => frame.level?.barrels?.update(frame.player, frame.level.enemies),
        },
        { id: "airlock", order: SYSTEM_ORDER.airlock, update: (dt, t, frame) => frame.level?.airlock?.update(dt) },
        {
            id: "oxygen",
            order: SYSTEM_ORDER.oxygen,
            update: (dt, t, frame) => frame.level?.oxygen?.update(dt, frame.player),
        },
        {
            id: "survivors",
            order: SYSTEM_ORDER.survivors,
            update: (dt, t, frame) => frame.level?.survivors?.update(frame.player),
        },
        {
            id: "turret",
            order: SYSTEM_ORDER.turret,
            update: (dt, t, frame) => frame.level?.turret?.update(dt, frame.level.enemies),
        },
        {
            id: "selfDestruct",
            order: SYSTEM_ORDER.selfDestruct,
            update: (dt, t, frame) => frame.level?.selfDestruct?.update(dt, frame.player),
        },
        createFeedbackSystem(ctx),
        createRadarSystem(ctx),
    ];
    const level = ctx.level;
    [level?.lighting, level?.flashlight, level?.minimap, ...(level?.extra || [])].forEach((system) => {
        if (system && typeof system.update === "function" && Number.isFinite(system.order)) systems.push(system);
    });
    return systems;
}

/** Disposes the current sector (old clearLevel). Safe without a sector. */
export function disposeLevelRuntime(ctx) {
    ctx.level?.dispose();
    ctx.player?.clearProjectiles();
    ctx.level = null;
    ctx.run.selfDestructActive = false;
    document.body.classList.remove("self-destruct-active");
}

function createRuntimeShell(ctx, index, config, seed) {
    return {
        index,
        config,
        seed,
        world: null,
        builderUpdate: null,
        enemies: null,
        pickups: null,
        barrels: null,
        airlock: null,
        oxygen: null,
        survivors: null,
        turret: null,
        selfDestruct: null,
        lighting: null,
        flashlight: null,
        minimap: null,
        extra: [],
        subscriptions: [],
        systems: [],
        disposed: false,
        dispose() {
            if (this.disposed) return;
            this.disposed = true;
            this.subscriptions.splice(0).reverse().forEach((unsubscribe) => unsubscribe());
            // Reverse creation order (05 §3.4).
            [...this.extra].reverse().forEach((system) => system?.dispose?.());
            this.minimap?.dispose?.();
            this.selfDestruct?.dispose();
            this.turret?.dispose();
            this.survivors?.dispose();
            this.airlock?.dispose();
            this.pickups?.dispose();
            this.enemies?.dispose();
            this.barrels?.dispose();
            this.flashlight?.dispose?.();
            this.lighting?.dispose?.();
            this.world?.runtime?.dispose?.();
            ctx.bus.emit(EVENTS.levelDisposed, { index });
        },
    };
}

function validateWorld(ctx, world, config) {
    if (!ctx.flags.test && !ctx.flags.debug) return;
    const report = validateWorldData(world);
    if (report.warnings.length && ctx.flags.debug) {
        console.warn("[ORION-9] world contract warnings", { level: config.number, warnings: report.warnings });
    }
    if (report.ok) return;
    const message = `[ORION-9] world contract violated (sector ${config.number}): ${report.errors.join("; ")}`;
    if (ctx.flags.test) throw new Error(message);
    console.error(message, report.errors);
}

/**
 * Turns the player to world.features.playerStart.yaw with a level pitch (02 §7: the start
 * room faces the lift door). A world without a start heading keeps the player's view.
 * @returns {boolean} true when the view was set
 */
export function applyStartView(player, world) {
    const yaw = world?.features?.playerStart?.yaw;
    if (!player || !Number.isFinite(yaw)) return false;
    if (typeof player.face === "function") {
        player.face(yaw, 0);
    } else {
        player.yaw = yaw;
        player.pitch = 0;
        player.camera?.rotation?.set(0, yaw, 0, "YXZ");
    }
    return true;
}

/**
 * Room, collision and a point inside the chamber of the v7 airlock (AirlockSystem.setRoom).
 * The panel and its interaction point lie in the corridor outside the chamber (the player
 * vents the chamber from there), so the sight origin is the chamber's centre.
 */
export function airlockRoom(world) {
    const airlock = world?.features?.airlock ?? null;
    const roomId = airlock?.roomId ?? null;
    const room = roomId ? world.rooms?.find?.((candidate) => candidate.id === roomId) ?? null : null;
    const sightOrigin = room?.center ?? room?.anchor ?? airlock?.interact ?? null;
    return { roomId, collision: world?.collision ?? null, sightOrigin };
}

function initSystem(factory, system) {
    if (!system) return null;
    if (!system.id) system.id = factory.id;
    if (!Number.isFinite(system.order)) system.order = factory.order;
    return system;
}

/**
 * Builds sector `index` (old setupLevel) and makes it ctx.level. Integration
 * points in the order of 05 §3.4; the stream slots are ctx.providers.*.
 * @param {object} ctx GameContext
 * @param {number} index 0-based sector
 * @param {{ freshRun?: boolean, spawnEnemies?: boolean }} [options]
 */
export function createLevelRuntime(ctx, index, { freshRun = false, spawnEnemies = !ctx.flags.test } = {}) {
    // 1. Old sector out.
    disposeLevelRuntime(ctx);
    const { audio, hud, player, run, scene, providers } = ctx;
    run.levelIndex = index;
    const config = LEVEL_CONFIGS[index];
    // 2. Seed.
    const levelSeed = createLevelSeed(ctx, index);
    const quality = runtimeQuality(ctx);
    // bus: the barrels' explosion event for stream D's effects (R-INT2); visibility: the
    // sector objects cull themselves by room through ctx.visibility.track (01 §4.5, A5).
    const services = { lights: ctx.lights, noise: ctx.noise, bus: ctx.bus, visibility: ctx.visibility ?? null };
    // ctx.level is live from here on: callbacks fired while building see it, as they saw the old module variables.
    const level = createRuntimeShell(ctx, index, config, levelSeed);
    ctx.level = level;
    // Samples of the previous sector are dropped (the enemy manager hears ctx.noise from its creation on).
    ctx.noise.clear();

    // 3. World (B) + contract check in test/debug runs.
    const world = providers.world(ctx, config, levelSeed);
    level.world = world;
    level.builderUpdate = world.runtime?.update ?? null;
    validateWorld(ctx, world, config);

    // 4. Lighting (D) and flashlight (D); lighting hands the anchors to ctx.lights.
    level.lighting = providers.lighting(ctx, world, config);
    level.flashlight = providers.flashlight(ctx) || null;
    ctx.rendering?.markShadowsDirty();
    applyBrightness(ctx);

    if (isInsideAnyCollider(
        world.playerStart,
        GAME_CONFIG.player.radius,
        gameplayColliders(world.collision.colliders),
    )) {
        console.warn("[ORION-9] playerStart is inside a collider", {
            start: { x: world.playerStart.x, z: world.playerStart.z },
            level: config.number,
        });
    }
    if (ctx.flags.debug) {
        console.info("[ORION-9] level ready", {
            level: config.number,
            seed: levelSeed,
            generator: world.generator,
            insideCollider: isInsideAnyCollider(
                world.playerStart,
                GAME_CONFIG.player.radius,
                gameplayColliders(world.collision.colliders),
            ),
            colliders: world.collision.colliders.length,
            layout: world.layoutValidation,
        });
    }

    // 5. Player.
    if (freshRun) {
        run.rescuedSurvivors = 0;
        run.lastTimeBonus = 0;
        run.gameOverReason = DEFAULT_GAME_OVER_REASON;
        player.reset(world.playerStart, world.collision, 0, run.loadout.maxHp);
        hud.reset();
        hud.setHealth(player.hp, player.maxHp);
    } else {
        player.setWorld(world.playerStart, world.collision);
        player.active = true;
    }
    // GAME-2: floor and room ceilings the projectiles stop at.
    player.setWorldShape?.(world);
    // v7 start room: face the lift door (02 §7, B's features.playerStart.yaw).
    applyStartView(player, world);
    // HUD reset of the sector (05 §3.4 step 9). It stays before the systems as in
    // the old setupLevel: hud.reset() above and these calls must not overwrite what
    // the systems report while they are created (enemy count).
    player.ammoMultiplier = run.loadout.ammoMultiplier;
    run.sectorStats = emptyStats();
    ctx.combo.reset();
    hud.setCombo(0, 1);
    hud.setWeaponKeys(weaponKeyLabels(ctx.settings));
    hud.setLevel(config.number, config.name);
    hud.setScore(player.score);
    hud.setSurvivors(run.rescuedSurvivors, TOTAL_SURVIVORS);
    hud.messages.clear();
    hud.showMessage(`${config.name} · ${config.subtitle}`, 2400);
    if (freshRun && index === 0) showTip(ctx, "radar");

    // 6. Sector systems in the old order; enemies through the slot (C).
    level.barrels = new BarrelManager(scene, world.barrelPoints, world, audio, services);
    level.enemies = providers.enemies(ctx, world, config, createEnemyCallbacks(ctx));
    level.enemies.levelSeed = levelSeed;
    if (spawnEnemies) level.enemies.start();
    else hud.setRemaining(0);

    level.pickups = new PickupManager(
        scene,
        world,
        config,
        quality,
        createPickupCallbacks(ctx),
        ctx.flags.test ? seededRandom(90 + index) : run.mode === "daily" ? seededRandom(levelSeed + 17) : Math.random,
        services,
    );
    level.airlock = new AirlockSystem(scene, world.airlockPosition, audio, createAirlockCallbacks(ctx), services);
    if (world.features?.airlock?.ventDirection) level.airlock.setVentDirection(world.features.airlock.ventDirection);
    // CORR-6: the decompression only reaches the airlock room (sight from inside the room).
    if (world.features?.airlock) level.airlock.setRoom(airlockRoom(world));
    level.oxygen = new OxygenSystem(world.oxygenZone, audio, createOxygenCallbacks(ctx));
    level.survivors = new SurvivorManager(scene, world.survivorPoints, audio, createSurvivorCallbacks(ctx), services);
    level.turret = new TurretSystem(scene, world, audio, createTurretCallbacks(ctx), services);
    // Unused kits and upgrades carry over between sectors.
    level.turret.kits = run.loadout.turretKits;
    level.turret.lifetimeBonus = run.loadout.turretLifetimeBonus;
    level.selfDestruct = new SelfDestructSystem(scene, world.escapePoint, audio, createSelfDestructCallbacks(ctx), services);

    // 7. Minimap (B).
    level.minimap = providers.minimap(ctx, world) || null;
    // 8. Extra systems of any stream.
    level.extra = providers.levelSystems
        .map((factory) => initSystem(factory, factory.create(ctx, level)))
        .filter(Boolean);

    // 10. Game loop and bus.
    level.systems = createLevelSystems(ctx);
    ctx.loop.setSystems(level.systems);
    ctx.bus.emit(EVENTS.levelBuilt, { index });
    return level;
}
