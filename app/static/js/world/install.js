// [B] Stream B install (05 §3.4, §5.2): providers.world, providers.minimap,
// levelSystems (worldTracking 150, doors 160, objectives 170, visibility 1240,
// minimap 1250) and stream B's warmup specimens. The modules are loaded with a
// dynamic import() (a failing install is rolled back by game/providers.js#installStreams).

/**
 * System orders of stream B (02 §12.6, §12.7, §15.1). worldTracking equals
 * game/loop.js#SYSTEM_ORDER.worldTracking (kept here so this module has no static imports).
 */
export const WORLD_SYSTEM_ORDER = Object.freeze({
    worldTracking: 150,
    doors: 160,
    objectives: 170,
    visibility: 1240,
    minimap: 1250,
});

/** Message durations (ms) of the objective flow by priority. */
const OBJECTIVE_MESSAGE_MS = Object.freeze({ info: 2600, warning: 3200, critical: 3200 });

/** Extra metres past the fog's far plane before a portal stops the traversal (02 §12.7). */
const FOG_MARGIN = 8;
const DEFAULT_FAR = 100;
/** FogExp2 hides ≥ 97 % of a surface from d = FOG_EXP2_97 / density on (1 − e^−(d·density)²). */
export const FOG_EXP2_97 = 1.873;
/** Portal limit never beyond the backdrop sphere (r 150 m) the camera far plane keeps. */
const MAX_FAR = 150;

/**
 * Portal distance limit of the visibility system (PERF-2): linear fog far + 8 m; FogExp2
 * (the v7 pipeline) 1.873 / density + 8 m, where a zone is at least 98 % fog and the fog
 * colour is also the background; without fog 100 m.
 * @param {object|null} scene
 */
export function visibilityFar(scene) {
    const fog = scene?.fog;
    if (Number.isFinite(fog?.far)) return fog.far + FOG_MARGIN;
    if (fog?.isFogExp2 && fog.density > 0) return Math.min(MAX_FAR, FOG_EXP2_97 / fog.density + FOG_MARGIN);
    return DEFAULT_FAR;
}

/**
 * levelSystems factory "doors" (order 160, runs in tickGame too): doors open for the
 * player and living enemies, close after the delay, drive the collision door state.
 * @returns {object} LevelSystemFactory
 */
export function createDoorsSystemFactory() {
    const viewer = { x: 0, z: 0 };
    return {
        id: "doors",
        order: WORLD_SYSTEM_ORDER.doors,
        create(ctx, level) {
            const doors = level.world?.runtime?.doors;
            if (!doors) return null;
            return {
                id: "doors",
                order: WORLD_SYSTEM_ORDER.doors,
                update(dt, t, frame) {
                    const position = frame.player?.camera?.position;
                    let player = null;
                    if (position && frame.player.active !== false) {
                        viewer.x = position.x;
                        viewer.z = position.z;
                        player = viewer;
                    }
                    doors.update(dt, player, frame.level?.enemies?.enemies ?? null);
                },
                dispose() {},
            };
        },
    };
}

/**
 * levelSystems factory "visibility" (order 1240, realFrameOnly): portal traversal from
 * the camera's room hides the zone groups that cannot be seen, and restricts the light
 * pool's anchor candidates to the visible rooms and the neighbours of the camera room.
 * @returns {object} LevelSystemFactory
 */
export function createVisibilitySystemFactory() {
    return {
        id: "visibility",
        order: WORLD_SYSTEM_ORDER.visibility,
        create(ctx, level) {
            const visibility = level.world?.visibility;
            if (!visibility) return null;
            const lights = ctx.lights;
            const filtered = typeof lights?.setRoomFilter === "function" && visibility.enabled !== false;
            if (filtered) lights.setRoomFilter(visibility.activeRooms);
            return {
                id: "visibility",
                order: WORLD_SYSTEM_ORDER.visibility,
                realFrameOnly: true,
                update(dt, t, frame) {
                    const camera = frame.ctx?.camera ?? ctx.camera;
                    visibility.update(camera, frame.level?.world?.collision ?? null, visibilityFar(ctx.scene));
                },
                dispose() {
                    if (filtered && lights === ctx.lights) lights.setRoomFilter(null);
                },
            };
        },
    };
}

/**
 * levelSystems factory "worldTracking" (order 150, runs in tickGame too): the player's
 * room through walkGrid → bus room:entered { roomId, previousRoomId, firstVisit }.
 * The tracker is world.worldHooks.tracking while the sector lives.
 * @param {(world: object, options: object) => object} createWorldTracking world/tracking.js
 * @returns {object} LevelSystemFactory
 */
export function createTrackingSystemFactory(createWorldTracking) {
    return {
        id: "worldTracking",
        order: WORLD_SYSTEM_ORDER.worldTracking,
        create(ctx, level) {
            const world = level.world;
            if (!world?.rooms?.length) return null;
            const tracking = createWorldTracking(world, { bus: ctx.bus ?? null });
            const hooks = world.worldHooks ?? null;
            if (hooks) hooks.tracking = tracking;
            return {
                id: "worldTracking",
                order: WORLD_SYSTEM_ORDER.worldTracking,
                tracking,
                update(dt, t, frame) {
                    const position = frame.player?.camera?.position;
                    if (position) tracking.update(position.x, position.z);
                },
                dispose() {
                    if (hooks?.tracking === tracking) delete hooks.tracking;
                },
            };
        },
    };
}

/**
 * levelSystems factory "objectives" (order 170, runs in tickGame too): the sector
 * objective flow of 02 §10.1 (world/objectives.js#ObjectiveTracker) with the arena
 * lock through worldHooks.doors. The tracker is world.worldHooks.objectives while the
 * sector lives; it hears room:entered through the bus (level.subscriptions). The junctions'
 * objective direction boards (world.runtime.signs) follow the current step. The terminal
 * (E) is reached through game/interactions.js#useInteraction (F2).
 * @param {{ ObjectiveTracker: Function, signTargetOf: Function, EVENTS: object, MESSAGE_PRIORITY: object,
 *   keyLabel: Function }} modules world/objectives.js, core/events.js, hud.js, settings.js
 * @returns {object} LevelSystemFactory
 */
export function createObjectivesSystemFactory({ ObjectiveTracker, signTargetOf, EVENTS, MESSAGE_PRIORITY, keyLabel }) {
    return {
        id: "objectives",
        order: WORLD_SYSTEM_ORDER.objectives,
        create(ctx, level) {
            const world = level.world;
            if (world?.generator !== "v7" || !world.features?.arena || !Array.isArray(world.objectives)) return null;
            const hooks = world.worldHooks ?? null;
            const boards = world.runtime?.signs ?? null;
            const tracker = new ObjectiveTracker(world, {
                doors: hooks?.doors ?? null,
                enemies: () => level.enemies ?? null,
                selfDestructActive: () => Boolean(level.selfDestruct?.active),
                summonBoss() {
                    const enemies = level.enemies;
                    if (!enemies) return false;
                    // Stream C may already have spawned the boss on "arena:entered"; else the fallback.
                    if (!enemies.bossSpawned && typeof enemies._spawnBoss === "function") enemies._spawnBoss();
                    return Boolean(enemies.bossSpawned);
                },
                addScore: (amount) => ctx.player?.addScore?.(amount),
                message: (text, priority = "info") => ctx.hud?.showMessage?.(
                    text,
                    OBJECTIVE_MESSAGE_MS[priority] ?? OBJECTIVE_MESSAGE_MS.info,
                    MESSAGE_PRIORITY?.[priority] ?? MESSAGE_PRIORITY?.info,
                ),
                emit: (type, payload) => ctx.bus?.emit(type, payload),
                knowAll: () => world.exploration?.knowAll?.(),
                interactKey: () => keyLabel(ctx.settings?.bindings?.interact?.[0]),
                onStep: (stepId) => boards?.setTarget?.(signTargetOf?.(stepId) ?? null),
            });
            if (hooks) hooks.objectives = tracker;
            if (ctx.bus?.on) {
                level.subscriptions.push(ctx.bus.on(EVENTS.roomEntered, (payload) => tracker.onRoomEntered(payload)));
            }
            return {
                id: "objectives",
                order: WORLD_SYSTEM_ORDER.objectives,
                tracker,
                update(dt, t, frame) {
                    const position = frame.player?.camera?.position ?? null;
                    tracker.update(dt, position);
                },
                dispose() {
                    if (hooks?.objectives === tracker) delete hooks.objectives;
                    tracker.dispose();
                },
            };
        },
    };
}

/** @param {object} ctx GameContext (ctx.providers = slots) */
export async function installWorld(ctx) {
    const [
        { buildWorldV7, createWorldWarmupSpecimen },
        { runtimeQuality },
        { createWorldTracking },
        { ObjectiveTracker, signTargetOf },
        { EVENTS },
        { MESSAGE_PRIORITY },
        { keyLabel },
        { createMinimapProvider },
    ] = await Promise.all([
        import("./level-builder.js"),
        import("../game/context.js"),
        import("./tracking.js"),
        import("./objectives.js"),
        import("../core/events.js"),
        import("../hud.js"),
        import("../settings.js"),
        import("../ui/minimap.js"),
    ]);
    // B3: generator → WorldData v7 → 3D build, doors and room visibility (02 §12).
    ctx.providers.world = (gameCtx, config, seed) => buildWorldV7(gameCtx, config, seed, {
        quality: runtimeQuality(gameCtx),
    });
    // B4: room tracking (150) and the sector objective flow with the arena lock (170).
    ctx.providers.levelSystems.push(
        createTrackingSystemFactory(createWorldTracking),
        createDoorsSystemFactory(),
        createObjectivesSystemFactory({ ObjectiveTracker, signTargetOf, EVENTS, MESSAGE_PRIORITY, keyLabel }),
        createVisibilitySystemFactory(),
    );
    const specimens = (gameCtx) => createWorldWarmupSpecimen(gameCtx);
    specimens.specimenName = "world-v7";
    ctx.providers.warmupSpecimens.push(specimens);
    // B5: corner minimap and station map (02 §14); the system (order 1250) reads the
    // worldTracking hook.
    ctx.providers.minimap = createMinimapProvider();
}
