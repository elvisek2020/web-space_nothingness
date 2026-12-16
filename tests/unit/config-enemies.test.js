import { describe, expect, it } from "vitest";
import * as behaviorDefaults from "../../app/static/js/ai/behavior-defaults.js";
import * as aiDefaults from "../../app/static/js/ai/defaults.js";
import * as runtimeConstants from "../../app/static/js/ai/runtime/constants.js";
import * as enemiesModule from "../../app/static/js/enemies.js";
import {
    AI_BUDGETS,
    AI_SIGNALS,
    AI_STATES,
    AI_SUBSTATES,
    AI_TIERS,
    ATTACK_TOKENS,
    BRAIN_PROFILES,
    DEFAULT_SENSES,
    ENEMY_TYPES,
    LEVEL_CONFIGS,
    MAX_ENEMIES_PER_SECTOR,
    NOISE,
    PERCEPTION,
} from "../../app/static/js/config.js";

describe("enemy configuration", () => {
    it.each(Object.entries(ENEMY_TYPES))("%s has complete combat config", (name, enemy) => {
        expect(enemy.label).toBeTruthy();
        expect(enemy.hp).toBeGreaterThan(0);
        // doc 03 18.1: sessile types do not move, support types do no damage
        if (enemy.static) expect(enemy.speed).toBe(0);
        else expect(enemy.speed).toBeGreaterThan(0);
        expect(enemy.damage).toBeGreaterThanOrEqual(0);
        if (enemy.damage === 0) expect(BRAIN_PROFILES[enemy.family].preferredRole).toBe("support");
        expect(enemy.radius).toBeGreaterThan(0);
        expect(enemy.score).toBeGreaterThan(0);
        expect(enemy.visionRange || enemy.detectionRange).toBeGreaterThan(0);
    });

    it("defines perception timing", () => {
        expect(PERCEPTION.loseSightSeconds).toBeGreaterThan(0);
    });

    it("uses ceiling stalkers instead of flyers", () => {
        expect(ENEMY_TYPES.flyer).toBeUndefined();
        expect(ENEMY_TYPES.CEILING_STALKER.ceilingStalker).toBe(true);
        expect(LEVEL_CONFIGS[1].enemies.CEILING_STALKER).toBeGreaterThan(0);
        expect(JSON.stringify(LEVEL_CONFIGS)).not.toContain("flyer");
    });
});

// C1: the AI v7 constants live in config/enemies.js and config/noise.js; the pure
// ai/ modules re-export them (one source of truth, doc 03 §3, doc 05 §3.6).
describe("AI v7 configuration (C1)", () => {
    it("public AI_STATES are exactly the nine values of doc 05 §4.7", () => {
        expect(Object.values(AI_STATES).sort()).toEqual(
            ["ambush", "attack", "chase", "flee", "idle", "investigate", "patrol", "search", "vent"],
        );
        expect(Object.values(AI_SUBSTATES)).toHaveLength(16);
        expect(MAX_ENEMIES_PER_SECTOR).toBe(80);
    });

    it("keeps the legacy perception keys next to the v7 awareness meter", () => {
        expect(PERCEPTION).toMatchObject({ loseSightSeconds: 3, investigateSpeedMultiplier: 0.85, soundAlertDuration: 6, rayStep: 0.45 });
        expect(PERCEPTION.suspicious).toBeLessThan(PERCEPTION.alert);
        expect(PERCEPTION.graceCap).toBeLessThan(PERCEPTION.suspicious);
    });

    it("the pure ai/ modules re-export the config objects (no second copy)", () => {
        expect(aiDefaults.PERCEPTION_DEFAULTS).toBe(PERCEPTION);
        expect(aiDefaults.DEFAULT_SENSES).toBe(DEFAULT_SENSES);
        expect(aiDefaults.AI_TIERS).toBe(AI_TIERS);
        expect(aiDefaults.AI_BUDGETS).toBe(AI_BUDGETS);
        expect(aiDefaults.NOISE).toBe(NOISE);
        expect(aiDefaults.AI_SIGNALS).toBe(AI_SIGNALS);
        expect(behaviorDefaults.AI_STATES).toBe(AI_STATES);
        expect(behaviorDefaults.BRAIN_PROFILES).toBe(BRAIN_PROFILES);
        expect(behaviorDefaults.SQUAD).toBe(ATTACK_TOKENS);
        expect(enemiesModule.MOVE_RADIUS_RATIO).toBe(runtimeConstants.MOVE_RADIUS_RATIO);
        expect(enemiesModule.STUCK_PROBE_RATIO).toBe(runtimeConstants.STUCK_PROBE_RATIO);
        expect(aiDefaults.MOVE_RADIUS_RATIO).toBe(runtimeConstants.MOVE_RADIUS_RATIO);
        expect(runtimeConstants.STUCK_PROBE_RATIO).toBeLessThan(runtimeConstants.MOVE_RADIUS_RATIO);
    });

    it.each(Object.entries(ENEMY_TYPES))("%s has a family, locomotion, senses and brain overrides", (name, enemy) => {
        expect(BRAIN_PROFILES[enemy.family], enemy.family).toBeTruthy();
        if (enemy.static) {
            expect(enemy.loco.walk).toBe(0);
            expect(enemy.loco.turnRate).toBeGreaterThan(0);
        } else {
            expect(enemy.loco.walk).toBeGreaterThan(0);
            expect(enemy.loco.walk).toBeLessThanOrEqual(enemy.speed);
            expect(enemy.loco.turnRate).toBeGreaterThan(enemy.loco.turnRateAtRun);
        }
        expect(enemy.senses.sightGain).toBeGreaterThan(0);
        expect(enemy.brain.attackRange).toBe(enemy.attackRange);
        if (enemy.ceilingStalker) expect(enemy.family).toBe("stalker");
        if (enemy.boss && !enemy.ceilingStalker) expect(enemy.family).toBe("boss");
    });

    it("noise table matches doc 05 §4.3 and the internal signals of doc 03 §7.3", () => {
        expect(NOISE).toMatchObject({ footstepRadius: 4.5, impactRadius: 6, explosionRadius: 32, turretRadius: 16, airlockRadius: 40, selfDestructRadius: 999, doorRadius: 8, creatureRadius: 18 });
        expect(Object.keys(AI_SIGNALS)).toEqual(["pack_call", "shriek_alarm", "death", "vent_bang", "ram_impact"]);
    });
});

// C3: the five new types, the v7 balance (doc 03 12.1–12.2), the v7 population (12.3) and
// the kill score inputs of the score ceiling (12.4).
describe("C3: new types, v7 balance and population", async () => {
    const config = await import("../../app/static/js/config.js");
    const { ENEMY_ATTACKS } = config;
    const { LEVEL_THREATS, LEVEL_THREATS_V7, BOSS_GROUPS, BOSS_SUMMONS } = await import("../../app/static/js/config/level-threats.js");
    const { maxKillsPerSector } = await import("../../app/static/js/ai/score-inputs.js");
    const { combatDefinition } = await import("../../app/static/js/ai/runtime/enemy-agent.js");

    it("14 types: the 9 v6 ones plus swarm, shrieker, ram, eel, dimmer (F2: no legacy type list)", () => {
        expect(Object.keys(ENEMY_TYPES)).toHaveLength(14);
        expect(config).not.toHaveProperty("LEGACY_ENEMY_TYPES");
        ["swarm", "shrieker", "ram", "eel", "dimmer"].forEach((type) => {
            expect(ENEMY_TYPES[type].family).toBe(type);
        });
    });

    it("the v7 numbers of table 12.1 (hp, run speed, radius, score)", () => {
        const table = {
            crawler: [55, 5.2, 0.55, 10], hunter: [110, 6.0, 0.7, 30], spitter: [120, 3.2, 0.85, 40], swarm: [96, 4.2, 0.4, 36],
            shrieker: [40, 0, 0.4, 15], ram: [340, 3.6, 1.15, 70], eel: [85, 5.5, 0.35, 35], dimmer: [70, 4.6, 0.6, 45],
            alpha: [480, 5.6, 1.35, 220], praetorian: [700, 4.4, 1.5, 300], mutant: [850, 2.8, 1.55, 420], queen: [1450, 3.6, 2.0, 750],
        };
        Object.entries(table).forEach(([type, [hp, speed, radius, score]]) => {
            const definition = combatDefinition(type);
            expect([definition.hp, definition.speed, definition.radius, definition.score], type).toEqual([hp, speed, radius, score]);
        });
        expect(combatDefinition("hunter").brain.sprint.speed).toBe(7.6);
        expect(combatDefinition("praetorian").label).toBe("Štítonoš");
        expect(combatDefinition("queen").label).toBe("Královna roje");
        // the legacy game keeps its numbers (ai: "legacy")
        expect(ENEMY_TYPES.crawler.hp).toBe(60);
        expect(ENEMY_TYPES.praetorian.label).toBe("Pretorián");
    });

    it("attacks of table 12.2: windup ≥ 0.25 s for every damaging attack except the swarm", () => {
        const expected = {
            bite: [0.25, 8, 0.9], slash: [0.3, 14, 0.95], "double-slash": [0.3, 8, 0.8], pounce: [0.45, 18, 6], spit: [0.6, 12, 2.2],
            shriek: [1.2, 0, 12], charge: [0.9, 30, 5], stomp: [0.5, 18, 1.4], lunge: [0.35, 12, 1.6], flash: [1.2, 0, 8],
        };
        Object.entries(expected).forEach(([id, [windup, damage, cooldown]]) => {
            expect([ENEMY_ATTACKS[id].windup, ENEMY_ATTACKS[id].damage, ENEMY_ATTACKS[id].cooldown], id).toEqual([windup, damage, cooldown]);
        });
        Object.entries(ENEMY_ATTACKS).forEach(([id, attack]) => {
            if (attack.kind !== "swarm" && attack.damage !== 0) expect(attack.windup, id).toBeGreaterThanOrEqual(0.25);
        });
        expect(ENEMY_ATTACKS.nibble.windup).toBe(0);
        Object.keys(ENEMY_TYPES).forEach((type) => {
            combatDefinition(type).attacks.forEach((id) => expect(ENEMY_ATTACKS[id], `${type}: ${id}`).toBeTruthy());
        });
    });

    it("LEVEL_THREATS_V7 follows table 12.3 and references existing types; the legacy wave is unchanged", () => {
        expect(LEVEL_THREATS_V7).toHaveLength(9);
        LEVEL_THREATS_V7.forEach((threat) => {
            [...Object.keys(threat.enemies), ...Object.keys(threat.elite), ...Object.keys(threat.bossEscort ?? {})].forEach((type) => {
                expect(ENEMY_TYPES[type], type).toBeTruthy();
            });
            const bosses = BOSS_GROUPS[threat.boss]?.members.map((member) => member.type) ?? [threat.boss];
            bosses.forEach((type) => expect(ENEMY_TYPES[type], type).toBeTruthy());
            Object.keys(BOSS_SUMMONS[threat.boss] ?? {}).forEach((type) => expect(ENEMY_TYPES[type], type).toBeTruthy());
        });
        // agents per sector incl. the boss (12.3, the swarm counted as one)
        const agents = LEVEL_THREATS_V7.map((threat) => {
            const sum = (counts) => Object.values(counts ?? {}).reduce((a, b) => a + b, 0);
            const boss = BOSS_GROUPS[threat.boss]?.members.reduce((a, member) => a + member.count, 0) ?? 1;
            return sum(threat.enemies) + sum(threat.elite) + boss + sum(threat.bossEscort);
        });
        expect(agents).toEqual([18, 17, 17, 17, 22, 23, 27, 33, 43]);
        LEVEL_THREATS.forEach((threat) => {
            Object.keys({ ...threat.enemies, ...threat.elite }).forEach((type) => expect(ENEMY_TYPES[type], type).toBeTruthy());
        });
    });

    it("maxKillsPerSector: S9 = 2415.5 points and 65 enemies (doc 03 12.4, the score-ceiling.js check number)", () => {
        const sectors = maxKillsPerSector(LEVEL_THREATS_V7, ENEMY_TYPES);
        expect(sectors).toHaveLength(9);
        expect(sectors[8]).toEqual({ kills: 2415.5, count: 65 });
        expect(sectors[0]).toEqual({ kills: 455, count: 24 });
        expect(sectors[4]).toEqual({ kills: 815, count: 28 });
        expect(sectors[6]).toEqual({ kills: 1536, count: 33 });
        expect(sectors[7]).toEqual({ kills: 1720, count: 39 });
        sectors.forEach((sector) => expect(sector.count).toBeLessThanOrEqual(MAX_ENEMIES_PER_SECTOR));
    });
});
