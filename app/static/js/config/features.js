// [INT] Sector features. reinforcements, drops and bossRage come from
// config/enemies.js (stream C) and keep their legacy keys here.
import { BOSS_RAGE, DROPS, REINFORCEMENTS } from "./enemies.js";

export const FEATURES = Object.freeze({
    barrels: {
        hp: 34,
        countByLevel: [3, 3, 4, 4, 4, 5, 5, 5, 6],
        explosionRadius: 6,
        chainRadius: 7,
        damage: 85,
        playerDamage: 38,
        bonusScore: 25,
    },
    airlock: {
        duration: 3,
        interactionRadius: 2.4,
        suctionRadius: 12,
        scoreBonus: 20,
    },
    oxygen: {
        max: 20,
        refillRate: 6,
        damagePerSecond: 12,
        warningThreshold: 6,
        pickupAmount: 20,
    },
    turret: {
        lifetime: 30,
        range: 18,
        cooldown: 0.28,
        damage: 18,
        ammo: 80,
        placementDistance: 2.5,
    },
    survivors: {
        rescueRadius: 1.4,
        score: 250,
        countByLevel: [0, 0, 1, 1, 1, 1, 2, 2, 0],
    },
    reinforcements: REINFORCEMENTS,
    drops: DROPS,
    bossRage: BOSS_RAGE,
    selfDestruct: {
        duration: 60,
        scorePerSecond: 10,
        escapeRadius: 2.2,
        finalCrawlers: 5,
    },
});

/**
 * Sector bonuses of the v7 objective flow (02 §10.1, §16 #4); neither is multiplied by
 * the combo. The terminal bonus is awarded by world/objectives.js (B), the exploration
 * bonus by game/session.js#completeLevel when the minimap model reports minRatio.
 */
export const EXPLORATION = Object.freeze({
    bonus: 100,
    minRatio: 0.9,
    terminalBonus: 150,
});
