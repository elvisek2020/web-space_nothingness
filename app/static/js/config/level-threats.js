// [C] Enemy population per sector (wave, elites, boss). Created by INT in F0
// (moved verbatim from LEVEL_CONFIGS); stream C owns it from F1.
export const LEVEL_THREATS = Object.freeze([
    { enemies: { crawler: 9 }, elite: {}, boss: "alpha" },
    { enemies: { crawler: 6, CEILING_STALKER: 6 }, elite: {}, boss: "motherStalker" },
    { enemies: { crawler: 7, hunter: 4 }, elite: {}, boss: "praetorian" },
    { enemies: { crawler: 5, spitter: 6 }, elite: {}, boss: "mutant" },
    { enemies: { crawler: 6, hunter: 5 }, elite: { crawler: 5 }, boss: "praetorian" },
    { enemies: { CEILING_STALKER: 7, hunter: 4 }, elite: { CEILING_STALKER: 4 }, boss: "alphaPack" },
    { enemies: { hunter: 9, CEILING_STALKER: 4 }, elite: { hunter: 5 }, boss: "praetorianDuo" },
    { enemies: { spitter: 7, hunter: 6, CEILING_STALKER: 3 }, elite: { spitter: 5, hunter: 3 }, boss: "reactorGuardian" },
    {
        enemies: { crawler: 4, CEILING_STALKER: 4, hunter: 5, spitter: 5 },
        elite: { crawler: 3, CEILING_STALKER: 3, hunter: 3, spitter: 3 },
        boss: "queen",
    },
]);

// C3: the v7 population of doc 03 §12.3 (20–30 rooms per sector). The enemy runtime,
// the briefing and the test API read these; LEVEL_THREATS above still feeds LEVEL_CONFIGS
// (getLevelConfig, the generator's spawn point budget) until C swaps the tables (F2).
// `bossEscort` spawns with the boss; without vents the director replaces eels with the
// same number of hunters (doc 03, 12.2).
export const LEVEL_THREATS_V7 = Object.freeze([
    Object.freeze({ enemies: { crawler: 12, shrieker: 1 }, elite: {}, boss: "alpha", bossEscort: { crawler: 4 } }),
    Object.freeze({ enemies: { crawler: 8, CEILING_STALKER: 6, swarm: 1, shrieker: 1 }, elite: {}, boss: "motherStalker" }),
    Object.freeze({ enemies: { crawler: 8, hunter: 4, eel: 2, shrieker: 2 }, elite: {}, boss: "praetorian" }),
    Object.freeze({ enemies: { crawler: 6, spitter: 6, swarm: 2, dimmer: 1, shrieker: 1 }, elite: {}, boss: "mutant" }),
    Object.freeze({ enemies: { crawler: 6, hunter: 5, ram: 1, eel: 2, shrieker: 2 }, elite: { crawler: 5 }, boss: "praetorian" }),
    Object.freeze({ enemies: { CEILING_STALKER: 7, hunter: 4, dimmer: 2, swarm: 1, shrieker: 2 }, elite: { CEILING_STALKER: 4 }, boss: "alphaPack" }),
    Object.freeze({ enemies: { hunter: 8, CEILING_STALKER: 4, ram: 2, eel: 3, swarm: 1, shrieker: 2 }, elite: { hunter: 5 }, boss: "praetorianDuo" }),
    Object.freeze({
        enemies: { spitter: 6, hunter: 6, CEILING_STALKER: 3, dimmer: 2, eel: 2, shrieker: 3 },
        elite: { spitter: 4, hunter: 3, ram: 1 },
        boss: "reactorGuardian",
    }),
    Object.freeze({
        enemies: { crawler: 6, CEILING_STALKER: 4, hunter: 5, spitter: 4, ram: 2, eel: 2, dimmer: 1, swarm: 2, shrieker: 3 },
        elite: { crawler: 3, CEILING_STALKER: 3, hunter: 3, spitter: 3, ram: 1 },
        boss: "queen",
    }),
]);

/** Composite bosses (legacy names kept): members spawned together in the arena. */
export const BOSS_GROUPS = Object.freeze({
    alphaPack: Object.freeze({ label: "Alfa smečka", members: Object.freeze([{ type: "alpha", count: 3 }]) }),
    praetorianDuo: Object.freeze({ label: "Dvojice Štítonošů", members: Object.freeze([{ type: "praetorian", count: 2 }]) }),
    reactorGuardian: Object.freeze({
        label: "Strážce reaktoru",
        members: Object.freeze([{ type: "mutant", count: 1 }, { type: "hunter", count: 2 }]),
    }),
});

/**
 * Most a boss can summon during the fight (doc 03, 10.3 and 12.4): the mother births up
 * to 3 ceiling stalkers, the queen calls up to MAX_BOSS_SUMMONS crawlers and one swarm.
 */
export const BOSS_SUMMONS = Object.freeze({
    motherStalker: Object.freeze({ CEILING_STALKER: 3 }),
    queen: Object.freeze({ crawler: 10, swarm: 1 }),
});
