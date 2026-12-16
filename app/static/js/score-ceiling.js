// [INT] Score ceiling computed from the game configuration (05 §8.3, 03 §12.4, 02 §16 #4).
// The backend plausibility defaults (app/main.py SCORE_CEILING_BY_LEVEL, VICTORY_BONUS_MAX)
// are mirrored in config/limits.js and must stay at or above these numbers; Vitest
// (score-ceiling.test.js) and pytest (test_limits_match_frontend) keep the three in sync.
// Pure module (no three.js, no DOM): only tests and debugging import it.
//
//   kills(s), count(s)  = maxKillsPerSector() of stream C (wave, elites, boss group, escort,
//                         real summons, reinforcement waves, final self-destruct crawlers;
//                         a swarm is one enemy worth 12 members × 3 points)
//   env(s)      = count(s) · max(airlock.scoreBonus, barrels.bonusScore)
//   rounding(s) = count(s) · (0.5 · combo + 0.5)   kill score is rounded twice (elite score,
//                                                   then × combo), at most +0.5 each time
//   raw(s)      = (kills(s) + env(s)) · combo + rounding(s)
//               + survivors(s) · survivors.score + NO_DAMAGE_BONUS_PER_SECTOR · s
//               + flat(s)                         sector bonuses without combo: exploration
//                                                 (EXPLORATION.bonus) and terminal
//                                                 (OBJECTIVE_RULES.terminalBonus)
//   ceiling(s)  = SAFETY · raw(s)
//   run(N)      = ceil(Σ_{s ≤ N} ceiling(s) / 1000) · 1000   server table SCORE_CEILING_BY_LEVEL
//   (scorePerSectorLimit = ceil(max_s ceiling(s) / 1000) · 1000 is the old flat rule, kept for tests)
//   victory     = selfDestruct.duration · scorePerSecond · combo · SAFETY;  limit step 500
//
// A new source of score points has to be added here (and to SCORE_SOURCES in
// tests/unit/score-ceiling.test.js, which scans the code for addScore calls).
import { maxKillsPerSector } from "./ai/score-inputs.js";
import { ENEMY_TYPES, EXPLORATION, FEATURES, LEVEL_CONFIGS } from "./config.js";
import { LEVEL_THREATS_V7 } from "./config/level-threats.js";
import { COMBO, NO_DAMAGE_BONUS_PER_SECTOR } from "./progression.js";
import { OBJECTIVE_RULES } from "./world/objectives.js";

/** Safety margin over the computed maximum (balance tweaks, unforeseen stacking). */
export const SCORE_SAFETY_FACTOR = 1.5;
/** The run ceilings (SCORE_CEILING_BY_LEVEL) are rounded up to this step. */
export const SCORE_LIMIT_STEP = 1000;
/** VICTORY_BONUS_MAX is the victory ceiling rounded up to this step. */
export const VICTORY_LIMIT_STEP = 500;

function defaults(options) {
    return {
        threats: options.threats ?? LEVEL_THREATS_V7,
        types: options.types ?? ENEMY_TYPES,
        features: options.features ?? FEATURES,
        comboMax: options.comboMax ?? COMBO.maxMultiplier,
        noDamagePerSector: options.noDamagePerSector ?? NO_DAMAGE_BONUS_PER_SECTOR,
        explorationBonus: options.explorationBonus ?? EXPLORATION.bonus,
        terminalBonus: options.terminalBonus ?? OBJECTIVE_RULES.terminalBonus,
        sectorNumbers: options.sectorNumbers ?? LEVEL_CONFIGS.map((config) => config.number),
    };
}

/**
 * Per-sector breakdown of the score ceiling (one entry per sector, before the margin in
 * `raw`, with the margin in `ceiling`).
 * @param {object} [options] overrides for tests: threats, types, features, comboMax,
 *   noDamagePerSector, explorationBonus, terminalBonus, sectorNumbers
 * @returns {Array<{ sector, kills, count, environment, rounding, survivors, noDamage, flat, raw, ceiling }>}
 */
export function sectorCeilings(options = {}) {
    const input = defaults(options);
    const { features, comboMax } = input;
    const perEnemyBonus = Math.max(features.airlock.scoreBonus, features.barrels.bonusScore);
    const flat = input.explorationBonus + input.terminalBonus;
    return maxKillsPerSector(input.threats, input.types, { finalCrawlers: features.selfDestruct.finalCrawlers }).map(
        ({ kills, count }, index) => {
            const sector = input.sectorNumbers[index] ?? index + 1;
            const environment = count * perEnemyBonus;
            const rounding = count * (0.5 * comboMax + 0.5);
            const survivors = (features.survivors.countByLevel[index] ?? 0) * features.survivors.score;
            const noDamage = input.noDamagePerSector * sector;
            const raw = (kills + environment) * comboMax + rounding + survivors + noDamage + flat;
            return { sector, kills, count, environment, rounding, survivors, noDamage, flat, raw, ceiling: raw * SCORE_SAFETY_FACTOR };
        },
    );
}

/** Largest per-sector ceiling (with the safety margin). */
export function ceilingFromConfig(options = {}) {
    return Math.max(...sectorCeilings(options).map((sector) => sector.ceiling));
}

/** Largest per-sector ceiling rounded up to 1000 (the pre-v7 flat rule, no longer on the server). */
export function scorePerSectorLimit(options = {}) {
    return Math.ceil(ceilingFromConfig(options) / SCORE_LIMIT_STEP) * SCORE_LIMIT_STEP;
}

/**
 * Cumulative score ceiling of a run that reached sector N (entry N - 1): the per-sector
 * ceilings of sectors 1..N summed and rounded up to SCORE_LIMIT_STEP. This is the server
 * table SCORE_CEILING_BY_LEVEL (app/main.py) mirrored in SERVER_LIMITS.scoreCeilingByLevel.
 * @param {object} [options] same overrides as sectorCeilings
 * @returns {number[]}
 */
export function runCeilingByLevel(options = {}) {
    let sum = 0;
    return sectorCeilings(options).map((sector) => {
        sum += sector.ceiling;
        return Math.ceil(sum / SCORE_LIMIT_STEP) * SCORE_LIMIT_STEP;
    });
}

/** Escape time bonus of a victory (whole countdown left) × combo × safety margin. */
export function victoryBonusCeiling(options = {}) {
    const { features, comboMax } = defaults(options);
    return features.selfDestruct.duration * features.selfDestruct.scorePerSecond * comboMax * SCORE_SAFETY_FACTOR;
}

/** Value of VICTORY_BONUS_MAX by the rule of 05 §8.3: the victory ceiling rounded up to 500. */
export function victoryBonusLimit(options = {}) {
    return Math.ceil(victoryBonusCeiling(options) / VICTORY_LIMIT_STEP) * VICTORY_LIMIT_STEP;
}
