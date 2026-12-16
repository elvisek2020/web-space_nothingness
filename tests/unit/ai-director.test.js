// [C] ai/director.js (doc 03, 9.2–9.3): deterministic population plan and pacing.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENEMY_TYPES, FEATURES, LEVEL_CONFIGS, SPAWN_SAFE_RADIUS } from "../../app/static/js/config.js";
import { createRng } from "../../app/static/js/core/rng.js";
import { NODE_TAG } from "../../app/static/js/ai/defaults.js";
import { DIRECTOR, PacingDirector, pickGroupCalmMode, planPopulation, splitGroups } from "../../app/static/js/ai/director.js";
import { fromWorldData } from "../../app/static/js/ai/level-adapter.js";
import { brainProfileFor, familyOf } from "../../app/static/js/ai/runtime/enemy-agent.js";
import { installDomStub, removeDomStub, stationWorld } from "./ai-runtime-helpers.js";

function typeInfo(type) {
    const definition = ENEMY_TYPES[type];
    if (!definition) return null;
    return {
        radius: definition.radius,
        family: familyOf(definition),
        ceilingStalker: Boolean(definition.ceilingStalker),
        calm: brainProfileFor(definition).calm,
    };
}

function plan(world, nav, level, seed = 1234) {
    return planPopulation({
        nav,
        enemies: LEVEL_CONFIGS[level - 1].enemies,
        elite: LEVEL_CONFIGS[level - 1].elite,
        typeInfo,
        rng: createRng(seed).fork("director"),
        isFree: (x, z, radius) => world.collision.isWalkable(x, z) && !world.collision.isBlocked(x, z, Math.max(0.7, radius * 0.85)),
        playerStart: world.playerStart,
        safeRadius: SPAWN_SAFE_RADIUS,
        extraPoints: world.spawnPoints,
    });
}

describe("group helpers", () => {
    it("splits a type into groups of the family size", () => {
        const rng = createRng(5);
        for (let count = 1; count <= 12; count += 1) {
            const sizes = splitGroups(count, [3, 4], rng);
            expect(sizes.reduce((a, b) => a + b, 0)).toBe(count);
            expect(sizes.slice(0, -1).every((size) => size >= 3 && size <= 4)).toBe(true);
        }
    });

    it("DORMANT only with a nest: elsewhere the weight goes to the other calm modes", () => {
        const weights = brainProfileFor(ENEMY_TYPES.crawler).calm;
        const rng = createRng(9);
        const counts = { patrol: 0, wander: 0, idle: 0, dormant: 0, ambush: 0 };
        for (let i = 0; i < 4000; i += 1) counts[pickGroupCalmMode(weights, rng, false)] += 1;
        expect(counts.dormant).toBe(0);
        expect(counts.patrol / 4000).toBeCloseTo(0.35 / 0.8, 1);
        const nested = { dormant: 0 };
        for (let i = 0; i < 4000; i += 1) if (pickGroupCalmMode(weights, rng, true) === "dormant") nested.dormant += 1;
        expect(nested.dormant / 4000).toBeCloseTo(0.2, 1);
    });
});

describe("PopulationDirector on the legacy octagon", () => {
    const sectors = [];
    beforeAll(() => {
        installDomStub();
        for (let level = 1; level <= 9; level += 1) {
            const world = stationWorld(level);
            sectors.push({ level, world, nav: fromWorldData(world) });
        }
    });
    afterAll(() => removeDomStub());

    it("places the whole wave and elite outside the safe radius on free floor", () => {
        sectors.forEach(({ level, world, nav }) => {
            const result = plan(world, nav, level);
            const config = LEVEL_CONFIGS[level - 1];
            const expected = Object.values(config.enemies).reduce((a, b) => a + b, 0)
                + Object.values(config.elite).reduce((a, b) => a + b, 0);
            expect(result.spawns.length, `S${level} ${result.warnings}`).toBe(expected);
            result.spawns.forEach((spawn) => {
                expect(Math.hypot(spawn.x - world.playerStart.x, spawn.z - world.playerStart.z), `S${level}`).toBeGreaterThanOrEqual(SPAWN_SAFE_RADIUS);
                expect(world.collision.isWalkable(spawn.x, spawn.z)).toBe(true);
                expect(world.collision.isBlocked(spawn.x, spawn.z, ENEMY_TYPES[spawn.type].radius * 0.6)).toBe(false);
            });
            const elites = result.spawns.filter((spawn) => spawn.elite).length;
            expect(elites).toBe(Object.values(config.elite).reduce((a, b) => a + b, 0));
        });
    });

    it("is deterministic per seed and differs between seeds", () => {
        const { world, nav } = sectors[4];
        const a = plan(world, nav, 5, 77);
        const b = plan(world, nav, 5, 77);
        const c = plan(world, nav, 5, 78);
        expect(JSON.stringify(a.spawns)).toBe(JSON.stringify(b.spawns));
        expect(JSON.stringify(a.spawns)).not.toBe(JSON.stringify(c.spawns));
    });

    it("forms groups per family (crawler 3–4, hunter 2) with one calm mode and at most one elite each", () => {
        sectors.forEach(({ level, world, nav }) => {
            const result = plan(world, nav, level);
            result.groups.forEach((group) => {
                const members = group.members.map((index) => result.spawns[index]);
                expect(new Set(members.map((member) => member.calmMode)).size).toBe(1);
                expect(members.every((member) => member.type === group.type)).toBe(true);
                if (group.family === "crawler") expect(members.length).toBeLessThanOrEqual(4);
                if (group.family === "hunter") expect(members.length).toBeLessThanOrEqual(2);
                if (group.family === "stalker") expect(members.length).toBe(1);
                const elite = members.filter((member) => member.elite).length;
                const typeGroups = result.groups.filter((other) => other.type === group.type).length;
                const typeElites = LEVEL_CONFIGS[level - 1].elite[group.type] ?? 0;
                // Round-robin: one elite per group until every group has one.
                expect(elite).toBeLessThanOrEqual(Math.ceil(typeElites / typeGroups));
                if (group.calmMode === "dormant") expect(nav.graph.tags[group.anchorNode] & NODE_TAG.NEST).toBeTruthy();
            });
        });
    });
});

describe("PacingDirector", () => {
    it("asks for reinforcements only after loud fighting, at most maxWaves times", () => {
        const config = FEATURES.reinforcements;
        const pacing = new PacingDirector(config);
        let t = 0;
        let waves = 0;
        for (let i = 0; i < 60 * 300; i += 1) {
            t += 1 / 60;
            if (i % 600 === 0) pacing.noteLoud(t);
            if (pacing.wantsReinforcements(1 / 60, t, 10, false)) {
                pacing.reinforced();
                waves += 1;
            }
        }
        expect(waves).toBe(config.maxWaves);
        const quiet = new PacingDirector(config);
        let calls = 0;
        for (let i = 0; i < 60 * 120; i += 1) if (quiet.wantsReinforcements(1 / 60, i / 60, 10, false)) calls += 1;
        expect(calls).toBe(0);
        const boss = new PacingDirector(config);
        boss.noteLoud(0);
        for (let i = 0; i < 60 * 60; i += 1) expect(boss.wantsReinforcements(1 / 60, i / 60, 10, true)).toBe(false);
    });

    it("hunt mode: few left and no contact for 25 s → a ping every 10 s; contact resets it", () => {
        const pacing = new PacingDirector(FEATURES.reinforcements);
        pacing.setInitialPopulation(20, 0);
        const pings = [];
        for (let i = 0; i <= 60 * 50; i += 1) {
            const t = i / 60;
            if (pacing.huntDue(t, 2)) pings.push(Math.round(t));
        }
        expect(pings).toEqual([25, 35, 45]);
        expect(pacing.huntDue(50.5, 5)).toBe(false); // 5 > max(3, 15 % of 20)
        pacing.noteContact(60);
        expect(pacing.huntDue(70, 2)).toBe(false);
        expect(pacing.huntDue(60 + DIRECTOR.huntNoContactSeconds, 2)).toBe(true);
    });
});
