// [INT] Score ceiling of the server plausibility check (05 §8.3, 03 §12.4, 02 §16 #4):
// the ceiling computed from the game configuration must fit under SERVER_LIMITS (the
// mirror of app/main.py, see config-core.test.js and pytest test_limits_match_frontend),
// and every place that awards score points must be accounted for in score-ceiling.js.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ENEMY_TYPES, EXPLORATION, FEATURES, MAX_ENEMIES_PER_SECTOR, SERVER_LIMITS } from "../../app/static/js/config.js";
import { LEVEL_THREATS_V7 } from "../../app/static/js/config/level-threats.js";
import { COMBO, NO_DAMAGE_BONUS_PER_SECTOR } from "../../app/static/js/progression.js";
import {
    SCORE_LIMIT_STEP,
    SCORE_SAFETY_FACTOR,
    VICTORY_LIMIT_STEP,
    ceilingFromConfig,
    runCeilingByLevel,
    scorePerSectorLimit,
    sectorCeilings,
    victoryBonusCeiling,
    victoryBonusLimit,
} from "../../app/static/js/score-ceiling.js";
import { OBJECTIVE_RULES } from "../../app/static/js/world/objectives.js";

const JS_ROOT = fileURLToPath(new URL("../../app/static/js/", import.meta.url));

/**
 * Every code line (comments excluded) that awards score points through player.addScore,
 * with the ceiling term that covers it. A new score source fails the scan below: add it to
 * score-ceiling.js (raw(s) before the safety margin) and then here.
 */
const SCORE_SOURCES = Object.freeze({
    "player.js": { calls: 1, covers: "definition of Player.addScore (clamped to GAME_CONFIG.scoreMax)" },
    "game/scoring.js": { calls: 1, covers: "kills × combo (kills, rounding)" },
    "ai/runtime/enemy-manager.js": { calls: 1, covers: "kill fallback without onKill, no combo (kills)" },
    "barrels.js": { calls: 1, covers: "barrel kills × bonusScore (environment)" },
    "systems.js": { calls: 3, covers: "airlock kills × scoreBonus (environment), survivors, escape time (victory)" },
    "game/session.js": { calls: 2, covers: "no-damage bonus × sector, exploration bonus (flat)" },
    "world/objectives.js": { calls: 1, covers: "terminal bonus (flat)" },
    "world/install.js": { calls: 1, covers: "terminal bonus wiring of the objective tracker (flat)" },
});

function sourceFiles(dir) {
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return name === "test-api" ? [] : sourceFiles(path);
        return name.endsWith(".js") ? [path] : [];
    });
}

function addScoreCalls() {
    const calls = {};
    sourceFiles(JS_ROOT).forEach((path) => {
        const count = readFileSync(path, "utf8")
            .split("\n")
            .filter((line) => /\baddScore\b/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line)).length;
        if (count) calls[relative(JS_ROOT, path).replaceAll("\\", "/")] = count;
    });
    return calls;
}

describe("score ceiling of the server plausibility check", () => {
    it("the computed run ceilings fit under SERVER_LIMITS.scoreCeilingByLevel (honest runs are never rejected)", () => {
        const sectors = sectorCeilings();
        let sum = 0;
        sectors.forEach((sector, index) => {
            sum += sector.ceiling;
            expect(sum, `sector ${sector.sector}`).toBeLessThanOrEqual(SERVER_LIMITS.scoreCeilingByLevel[index]);
        });
    });

    it("SERVER_LIMITS.scoreCeilingByLevel is the cumulative ceiling rounded up to 1000 (recompute after a balance change)", () => {
        expect(SCORE_LIMIT_STEP).toBe(1000);
        expect(Object.isFrozen(SERVER_LIMITS.scoreCeilingByLevel)).toBe(true);
        expect(SERVER_LIMITS.scoreCeilingByLevel, `score-ceiling.js gives ${runCeilingByLevel()}`).toEqual(runCeilingByLevel());
        expect(SERVER_LIMITS.scoreCeilingByLevel).toEqual([4_000, 10_000, 16_000, 22_000, 30_000, 39_000, 50_000, 62_000, 78_000]);
        // strictly increasing, and S1 is far below the old flat 17 000 per reached sector (SEC-1)
        SERVER_LIMITS.scoreCeilingByLevel.slice(1).forEach((value, index) => {
            expect(value).toBeGreaterThan(SERVER_LIMITS.scoreCeilingByLevel[index]);
        });
        expect(SERVER_LIMITS.scoreCeilingByLevel[0]).toBeLessThan(scorePerSectorLimit() / 4);
        expect(SERVER_LIMITS.scoreCeilingByLevel[8]).toBeLessThan(scorePerSectorLimit() * 9);
    });

    it("an honest sector-1 maximum fits, the old flat ceiling does not", () => {
        const s1 = sectorCeilings()[0];
        expect(s1.ceiling).toBe(3969);
        expect(s1.ceiling).toBeLessThanOrEqual(SERVER_LIMITS.scoreCeilingByLevel[0]);
        expect(17_000).toBeGreaterThan(SERVER_LIMITS.scoreCeilingByLevel[0]);
    });

    it("the victory bonus fits under SERVER_LIMITS.victoryBonusMax, rounded up to 500", () => {
        const { duration, scorePerSecond } = FEATURES.selfDestruct;
        expect(victoryBonusCeiling()).toBe(duration * scorePerSecond * COMBO.maxMultiplier * SCORE_SAFETY_FACTOR);
        expect(victoryBonusCeiling()).toBeLessThanOrEqual(SERVER_LIMITS.victoryBonusMax);
        expect(VICTORY_LIMIT_STEP).toBe(500);
        expect(SERVER_LIMITS.victoryBonusMax).toBe(victoryBonusLimit());
        expect(SERVER_LIMITS.victoryBonusMax).toBe(2_000);
    });

    it("a sector takes at least 30 s; the E2E server disables the pace check", () => {
        expect(SERVER_LIMITS.minSecondsPerSector).toBe(30);
        const playwright = readFileSync(new URL("../../playwright.config.js", import.meta.url), "utf8");
        expect(playwright).toMatch(/MIN_SECONDS_PER_SECTOR=0\b/);
    });

    it("S9 is the worst sector: check numbers of 03 §12.4 plus the v7 sector bonuses and rounding", () => {
        const sectors = sectorCeilings();
        expect(sectors).toHaveLength(LEVEL_THREATS_V7.length);
        const s9 = sectors[8];
        expect(s9).toEqual({
            sector: 9,
            kills: 2415.5,
            count: 65,
            environment: 65 * 25,
            rounding: 65 * 1.5,
            survivors: 0,
            noDamage: 9 * 250,
            flat: 250,
            raw: (2415.5 + 1625) * 2 + 97.5 + 2250 + 250,
            ceiling: 10678.5 * 1.5,
        });
        expect(ceilingFromConfig()).toBe(s9.ceiling);
        sectors.forEach((sector) => expect(sector.ceiling).toBeLessThanOrEqual(s9.ceiling));
        // survivors and the no-damage bonus are counted per sector (S7 and S8 have 2 survivors)
        expect(sectors.map((sector) => sector.survivors)).toEqual(
            FEATURES.survivors.countByLevel.map((count) => count * FEATURES.survivors.score),
        );
        expect(sectors.map((sector) => sector.noDamage)).toEqual(sectors.map((sector) => sector.sector * NO_DAMAGE_BONUS_PER_SECTOR));
    });

    it("counts every enemy of a sector once and stays under MAX_ENEMIES_PER_SECTOR", () => {
        sectorCeilings().forEach((sector) => {
            expect(sector.count).toBeGreaterThan(0);
            expect(sector.count).toBeLessThanOrEqual(MAX_ENEMIES_PER_SECTOR);
            expect(sector.environment).toBe(sector.count * Math.max(FEATURES.airlock.scoreBonus, FEATURES.barrels.bonusScore));
        });
    });

    it("the v7 sector bonuses are flat (no combo) and the INT mirror matches the awarding constant of B", () => {
        expect(EXPLORATION.terminalBonus).toBe(OBJECTIVE_RULES.terminalBonus);
        sectorCeilings().forEach((sector) => expect(sector.flat).toBe(EXPLORATION.bonus + OBJECTIVE_RULES.terminalBonus));
        const without = sectorCeilings({ explorationBonus: 0, terminalBonus: 0 });
        sectorCeilings().forEach((sector, index) => expect(sector.raw - without[index].raw).toBe(250));
    });

    it("responds to balance changes (a stronger S9 queen raises the ceiling)", () => {
        const types = { ...ENEMY_TYPES, queen: { ...ENEMY_TYPES.queen, score: 5000, v7: { ...ENEMY_TYPES.queen.v7, score: 5000 } } };
        expect(ceilingFromConfig({ types })).toBeGreaterThan(ceilingFromConfig());
        expect(runCeilingByLevel({ types })[8]).toBeGreaterThan(SERVER_LIMITS.scoreCeilingByLevel[8]);
        expect(runCeilingByLevel({ types }).slice(0, 8)).toEqual(SERVER_LIMITS.scoreCeilingByLevel.slice(0, 8));
    });

    it("every addScore call site is a known score source covered by the ceiling", () => {
        const expected = Object.fromEntries(Object.entries(SCORE_SOURCES).map(([file, { calls }]) => [file, calls]));
        expect(addScoreCalls(), "new score source: add it to score-ceiling.js and SCORE_SOURCES").toEqual(expected);
    });
});
