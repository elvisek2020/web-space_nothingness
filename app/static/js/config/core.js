// [INT] Core game constants. Imported through the config.js barrel.
export const LEVEL_COUNT = 9;
export const FIXED_TEST_SEED = 424242;
export const SPAWN_SAFE_RADIUS = 15;
export const SPAWN_GRACE_SECONDS = 3;
// Lowest ceiling of the v7 station (corridors and small rooms, 02 §16 #7; WORLD_GEN.ceilings).
export const MIN_CEILING = 4.8;
// Reference ceiling of the enemy definitions (ceiling stalker hang heights in config/enemies.js
// are given relative to it); every room carries its own ceilingY (03 §2.3).
export const CEILING_Y = 6.85;

export const GAME_CONFIG = Object.freeze({
    player: {
        maxHp: 100,
        height: 1.7,
        radius: 0.45,
        speed: 7.2,
        damageFlashMs: 180,
    },
    pickup: {
        heal: 25,
        radius: 1.15,
    },
    radar: {
        range: 34,
        beepFar: 1.5,
        beepNear: 0.28,
    },
    world: {
        collisionSubstep: 0.12,
    },
    scoreMax: 1_000_000,
});
