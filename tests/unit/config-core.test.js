import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
    BOSS_RAGE,
    DROPS,
    FEATURES,
    GAME_CONFIG,
    LEVEL_CONFIGS,
    CEILING_Y,
    LEVEL_COUNT,
    MIN_CEILING,
    REINFORCEMENTS,
    SERVER_LIMITS,
    SPAWN_GRACE_SECONDS,
    SPAWN_SAFE_RADIUS,
    WEAPONS,
} from "../../app/static/js/config.js";
import { LEVEL_LAYOUTS } from "../../app/static/js/config/level-layouts.js";
import { LEVEL_META } from "../../app/static/js/config/level-meta.js";
import { LEVEL_THREATS } from "../../app/static/js/config/level-threats.js";

describe("game configuration", () => {
    it("defines nine station sectors with readable accents", () => {
        expect(LEVEL_CONFIGS).toHaveLength(LEVEL_COUNT);
        expect(LEVEL_COUNT).toBe(9);
        expect(LEVEL_CONFIGS[0].name).toContain("DOKOVACÍ");
        expect(LEVEL_CONFIGS[8].boss).toBe("queen");
        // v7 corridors and small rooms (02 §16 #7); the enemy definitions' reference ceiling is above it.
        expect(MIN_CEILING).toBeGreaterThanOrEqual(4.5);
        expect(CEILING_Y).toBeGreaterThan(MIN_CEILING);
    });

    it.each(Object.entries(WEAPONS))("%s has valid weapon parameters", (name, weapon) => {
        expect(weapon.label).toBeTruthy();
        expect(weapon.damage).toBeGreaterThan(0);
        expect(weapon.cooldown).toBeGreaterThan(0);
        expect(weapon.projectileSpeed).toBeGreaterThan(0);
        expect(weapon.pellets).toBeGreaterThan(0);
        expect(weapon.soundRadius).toBeGreaterThan(0);
        if (name !== "pulse") expect(Number.isFinite(weapon.ammo)).toBe(true);
        if (name === "shotgun") expect(weapon.soundRadius).toBeGreaterThan(WEAPONS.flamethrower.soundRadius);
    });

    it("defines deterministic pickup and feature progression", () => {
        expect(LEVEL_CONFIGS[1].weaponPickup).toBe("shotgun");
        expect(LEVEL_CONFIGS[3].weaponPickup).toBe("flamethrower");
        expect(LEVEL_CONFIGS[2].airlock).toBe(true);
        expect(LEVEL_CONFIGS[8].boss).toBe("queen");
        expect(FEATURES.barrels.countByLevel).toHaveLength(9);
        expect(FEATURES.survivors.countByLevel).toHaveLength(9);
        expect(FEATURES.selfDestruct.duration).toBe(60);
        expect(GAME_CONFIG.world.collisionSubstep).toBeLessThan(GAME_CONFIG.player.radius);
    });

    it("defines safe starts", () => {
        expect(SPAWN_SAFE_RADIUS).toBe(15);
        expect(SPAWN_GRACE_SECONDS).toBe(3);
    });
});

describe("config composition (05 §3.6)", () => {
    it("builds every sector from meta, layout and threats", () => {
        expect(LEVEL_META).toHaveLength(LEVEL_COUNT);
        expect(LEVEL_LAYOUTS).toHaveLength(LEVEL_COUNT);
        expect(LEVEL_THREATS).toHaveLength(LEVEL_COUNT);
        LEVEL_CONFIGS.forEach((level, index) => {
            expect(Object.isFrozen(level)).toBe(true);
            expect(level.number).toBe(index + 1);
            expect(level.layout).toBe(LEVEL_LAYOUTS[index]);
            expect(level.enemies).toBe(LEVEL_THREATS[index].enemies);
            expect(level.elite).toBe(LEVEL_THREATS[index].elite);
            expect(level.boss).toBe(LEVEL_THREATS[index].boss);
            for (const [key, value] of Object.entries(LEVEL_META[index])) {
                expect(level[key], `${key} of sector ${index + 1}`).toBe(value);
            }
        });
    });

    it("keeps stream-owned enemy pacing under the legacy FEATURES keys", () => {
        expect(FEATURES.reinforcements).toBe(REINFORCEMENTS);
        expect(FEATURES.drops).toBe(DROPS);
        expect(FEATURES.bossRage).toBe(BOSS_RAGE);
    });

    it("has no engine flags any more: the v7 paths are the only ones (F2)", async () => {
        const config = await import("../../app/static/js/config.js");
        expect(config).not.toHaveProperty("ENGINE_FLAGS");
        expect(config).not.toHaveProperty("STATION_DEFAULTS");
        LEVEL_LAYOUTS.forEach((layout) => {
            expect(layout).not.toHaveProperty("modules");
            expect(layout).not.toHaveProperty("bossArena");
        });
    });

    it("mirrors the backend score limits from app/main.py", () => {
        const source = readFileSync(new URL("../../app/main.py", import.meta.url), "utf8");
        const serverDefault = (name) => {
            const match = source.match(new RegExp(`^${name} = _\\w+\\("${name}", ([\\d_]+)`, "m"));
            expect(match, `${name} default in app/main.py`).toBeTruthy();
            return Number(match[1].replaceAll("_", ""));
        };
        const constant = (name) => {
            const match = source.match(new RegExp(`^${name} = ([\\d_]+)`, "m"));
            expect(match, `${name} in app/main.py`).toBeTruthy();
            return Number(match[1].replaceAll("_", ""));
        };
        const table = source.match(/^SCORE_CEILING_BY_LEVEL: tuple\[int, \.\.\.\] = \(([^)]*)\)/m);
        expect(table, "SCORE_CEILING_BY_LEVEL in app/main.py").toBeTruthy();
        const serverTable = table[1].split(",").map((item) => item.trim()).filter(Boolean)
            .map((item) => Number(item.replaceAll("_", "")));
        expect(Object.isFrozen(SERVER_LIMITS)).toBe(true);
        expect(SERVER_LIMITS.scoreCeilingByLevel).toEqual(serverTable);
        expect(SERVER_LIMITS.scoreCeilingByLevel).toHaveLength(LEVEL_COUNT);
        expect(SERVER_LIMITS).not.toHaveProperty("scorePerSectorMax");
        expect(SERVER_LIMITS.victoryBonusMax).toBe(serverDefault("VICTORY_BONUS_MAX"));
        expect(SERVER_LIMITS.minSecondsPerSector).toBe(serverDefault("MIN_SECONDS_PER_SECTOR"));
        expect(SERVER_LIMITS.earlyScoreThreshold).toBe(constant("EARLY_SCORE_THRESHOLD"));
    });
});
