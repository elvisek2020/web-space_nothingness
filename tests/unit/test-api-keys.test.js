// [INT] Test API split into five factories (05 §1.6, §3.8): no key twice, every
// method of 1.6 that is not scheduled for deletion is present, factories read
// ctx only when a method is called (so they import and run in Node).
import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { FEATURES, LEVEL_CONFIGS, LEVEL_COUNT } from "../../app/static/js/config.js";
import { aiApi } from "../../app/static/js/test-api/ai.js";
import { coreApi, levelConfigSummary } from "../../app/static/js/test-api/core.js";
import { createTestApi, mergeTestApis, TEST_API_PARTS } from "../../app/static/js/test-api/index.js";
import { countRenderLights, perfApi } from "../../app/static/js/test-api/perf.js";
import { visualsApi } from "../../app/static/js/test-api/visuals.js";
import { worldApi } from "../../app/static/js/test-api/world.js";

// 05 §1.6: method → target file. The methods F2 deleted are listed separately.
const REQUIRED = {
    core: [
        "waitReady", "getState", "getPlayerPos", "getPlayerStart", "isPlayerStartBlocked", "getInputDebug",
        "setPlayerPos", "move", "getHP", "setGodmode", "skipToLevel", "getLevelCount", "tickGame",
        "forceGameOver", "forceLevelComplete", "chooseUpgrade", "nextLevel", "getRunInfo",
        "registerKillForTest", "getSettings", "getPickups", "getFeatures", "interact", "placeTurret",
        "shootBarrel", "startSelfDestruct",
        // new in F0.9 (05 §3.8)
        "getLevelConfig", "getPhase",
        // hotfix v7.1 (UI-M1): the pause screen without a pointer lock
        "pauseForTest",
    ],
    world: [
        "getLayoutValidation", "getNavNodes", "walkToward", "walkNavPath", "isWalkable",
        "isInsideAnyCollider", "getColliders", "getBounds",
        // 05 §6 F2: the floor check stays as an alias of checkWorldIntegrity
        "checkFloorIntegrity",
        // stream B, F1 (05 §3.8, 02 §18.3)
        "getWorldSummary", "getRooms", "getDoors", "getNavPath", "walkPath", "getPlayerRoomId", "isInsideRoom",
        "checkWorldIntegrity", "getVisibilityStats", "getObjectives", "activateTerminalForTest",
        "getVisitedRoomIds", "getMinimapState", "toggleMap",
    ],
    ai: [
        "clearLivingEnemies", "rescueStuckEnemies", "getBossState", "getSpawnRules", "getSpawnSeed",
        "getSpawnPositions", "getEnemies", "provokeCeilingStalker",
        // stream C, F1 (05 §3.8)
        "getAiStats", "emitNoise", "spawnEnemyForTest", "setPerceptionEnabled", "getEnemyTypes", "forceVentRoute",
        "probeHearing",
    ],
    perf: [
        "getFrameAllocations", "resetFrameAllocations", "shoot", "getRenderStats", "benchmark",
        // new in F0.9 (05 §3.8)
        "renderFrames",
        // stream A, F1 (05 §3.8, 01 §7)
        "prewarm", "getPerf", "resetPerf", "getLightPool", "unlockAllWeapons", "setRenderScale", "measureDrawCalls",
        // hotfix v7.1 (REN-1): the adaptive resolution's deferred scale change
        "requestAdaptiveScaleForTest",
    ],
    visuals: [
        // stream D, F1 (05 §3.8)
        "setFlashlight", "setAmbientOcclusion", "getVisualProfile", "getVisualStats",
    ],
};
// v6 had 53 methods; F0.9 added getLevelConfig, getPhase and renderFrames. The streams add
// their 05 §3.8 methods, so only the floor is fixed (R-INT7).
const MIN_METHOD_COUNT = 56;
// Octagon methods deleted in F2 (05 §6): checkWorldIntegrity, getRooms and isInsideRoom replace them.
const DELETED_IN_F2 = ["checkWallIntegrity", "checkCornerIntegrity", "getModules", "getHub", "isInsideModule"];

function partKeys(fakeCtx = {}) {
    return Object.fromEntries(TEST_API_PARTS.map(([name, factory]) => [name, Object.keys(factory(fakeCtx))]));
}

describe("test API parts", () => {
    it("are the five factories of 05 §3.8 in merge order", () => {
        expect(TEST_API_PARTS.map(([name]) => name)).toEqual(["core", "world", "ai", "perf", "visuals"]);
        expect(TEST_API_PARTS.map(([, factory]) => factory)).toEqual([coreApi, worldApi, aiApi, perfApi, visualsApi]);
    });

    it("can be created with an empty ctx (ctx is read only inside the methods)", () => {
        expect(() => createTestApi({})).not.toThrow();
        TEST_API_PARTS.forEach(([name, factory]) => {
            const part = factory({});
            Object.entries(part).forEach(([key, value]) => expect(typeof value, `${name}.${key}`).toBe("function"));
        });
    });

    it("never define the same key twice", () => {
        const keys = Object.values(partKeys()).flat();
        expect(new Set(keys).size).toBe(keys.length);
        expect(Object.keys(createTestApi({}))).toHaveLength(keys.length);
    });

    it("contain every 1.6 method in its target file", () => {
        const keys = partKeys();
        Object.entries(REQUIRED).forEach(([name, methods]) => {
            methods.forEach((method) => expect(keys[name], `${name}.${method}`).toContain(method));
        });
        DELETED_IN_F2.forEach((method) => expect(Object.values(keys).flat(), method).not.toContain(method));
        expect(Object.keys(createTestApi({})).length).toBeGreaterThanOrEqual(MIN_METHOD_COUNT);
    });

    it("mergeTestApis rejects a key defined by two parts", () => {
        expect(() => mergeTestApis([["core", { a: () => 1 }], ["world", { a: () => 2 }]]))
            .toThrow(/"a".*"core".*"world"/);
        expect(mergeTestApis([["core", { a: () => 1 }], ["world", { b: () => 2 }]])).toHaveProperty("b");
    });
});

describe("new core methods", () => {
    it("getLevelConfig mirrors the sector configuration (05 §3.8)", () => {
        const api = createTestApi({});
        for (let number = 1; number <= LEVEL_COUNT; number += 1) {
            const config = LEVEL_CONFIGS[number - 1];
            const summary = api.getLevelConfig(number);
            expect(Object.keys(summary).sort()).toEqual([
                "airlock", "barrels", "boss", "elite", "enemies", "maxRooms", "minRooms", "oxygenZone",
                "survivors", "targetArea", "turretKit", "weaponPickup",
            ]);
            expect(summary.barrels).toBe(FEATURES.barrels.countByLevel[number - 1]);
            expect(summary.survivors).toBe(FEATURES.survivors.countByLevel[number - 1]);
            expect(summary).toMatchObject({
                oxygenZone: Boolean(config.oxygenZone),
                airlock: Boolean(config.airlock),
                weaponPickup: config.weaponPickup ?? null,
                turretKit: Boolean(config.turretKit),
                enemies: config.enemies,
                elite: config.elite,
                boss: config.boss,
                targetArea: config.layout.targetArea ?? null,
                minRooms: config.layout.minRooms ?? null,
                maxRooms: config.layout.maxRooms ?? null,
            });
            // Copies: a test cannot change the frozen configuration through the result.
            expect(summary.enemies).not.toBe(config.enemies);
        }
        expect(levelConfigSummary(2).weaponPickup).toBe("shotgun");
        expect(() => api.getLevelConfig(0)).toThrow(/1-9/);
        expect(() => api.getLevelConfig(LEVEL_COUNT + 1)).toThrow(/1-9/);
    });

    it("getPhase reads SessionState.phase", () => {
        const ctx = { session: { phase: "menu" } };
        const api = createTestApi(ctx);
        expect(api.getPhase()).toBe("menu");
        ctx.session = { phase: "playing" };
        expect(api.getPhase()).toBe("playing");
    });
});

describe("new perf methods", () => {
    function fakeRenderCtx() {
        const scene = new THREE.Scene();
        const point = new THREE.PointLight(0xffffff, 1);
        point.castShadow = true;
        scene.add(point, new THREE.PointLight(), new THREE.HemisphereLight(), new THREE.AmbientLight());
        const spot = new THREE.SpotLight();
        spot.visible = false;
        scene.add(spot);
        return {
            scene,
            renderer: { info: { programs: [{}, {}, {}] } },
            rendering: { getStats: () => ({ quality: "low", composer: false, calls: 4 }), render: vi.fn() },
        };
    }

    it("getRenderStats adds program and light counts to the pipeline stats", () => {
        const ctx = fakeRenderCtx();
        const stats = createTestApi(ctx).getRenderStats();
        expect(stats).toMatchObject({ quality: "low", composer: false, calls: 4, programs: 3 });
        expect(stats.lights).toEqual({ point: 2, spot: 1, hemi: 1, dir: 0, shadowCasting: 1 });
        expect(createTestApi({}).getRenderStats()).toBeNull();
        expect(countRenderLights(null)).toEqual({ point: 0, spot: 0, hemi: 0, dir: 0, shadowCasting: 0 });
    });

    it("renderFrames renders n frames synchronously at 1/60 s", () => {
        const ctx = fakeRenderCtx();
        const api = createTestApi(ctx);
        expect(api.renderFrames(5)).toBeUndefined();
        expect(ctx.rendering.render).toHaveBeenCalledTimes(5);
        expect(ctx.rendering.render).toHaveBeenLastCalledWith(1 / 60);
        api.renderFrames(0);
        expect(ctx.rendering.render).toHaveBeenCalledTimes(6);
        expect(() => createTestApi({}).renderFrames(1)).toThrow(/not ready/);
    });
});
