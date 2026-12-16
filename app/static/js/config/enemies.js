// [C] Enemy balance, perception and AI pacing. Created by INT in F0 (moved
// verbatim from config.js); stream C owns it from F1. FEATURES (config/features.js)
// re-exposes REINFORCEMENTS, DROPS and BOSS_RAGE under their legacy keys.
// Since C1 the AI v7 tuning lives here too (doc 03 §3, §7, §12; doc 05 §4.7):
// public AI_STATES, HFSM AI_SUBSTATES, perception, tiers and budgets, attack
// tokens, brain profiles per family and the per-type `family`, `loco`, `senses`
// and `brain` overrides. The pure ai/ modules re-export them (ai/defaults.js,
// ai/behavior-defaults.js), so they keep one import path.
import { CEILING_Y } from "./core.js";

/**
 * Global perception tuning. The first four keys are the v6 ones (enemies.js stalker cycle,
 * test API); the rest is the v7 awareness meter (doc 03, 7.1–7.4).
 */
export const PERCEPTION = Object.freeze({
    loseSightSeconds: 3,
    investigateSpeedMultiplier: 0.85,
    soundAlertDuration: 6,
    rayStep: 0.45,
    peripheralDeg: 30,
    peripheralFactor: 0.35,
    instantRange: 3.5,
    instantRangeBoss: 5,
    instantMaxAngleDeg: 150,
    visionHops: 2,
    ceilingVisionHops: 3,
    rangeFadeStart: 0.35,
    lightBase: 0.35,
    lightRange: 0.65,
    motionBase: 0.6,
    motionRange: 0.4,
    motionSpeedRef: 4,
    flashMultiplier: 2,
    suspicious: 0.3,
    alert: 0.65,
    hysteresis: 0.05,
    decayCalm: 0.08,
    decayAlert: 0.05,
    stimulusHold: 0.5,
    combatFloor: 0.4,
    combatFloorSeconds: 20,
    searchFloor: 0.15,
    searchFloorSeconds: 30,
    graceCap: 0.29,
    damageAwareness: 0.9,
    damageError: 2,
    visitedWindow: 60,
    // Proximity sense (hotfix AI-2): within presenceRange m in one space (no wall between;
    // a shelf does not count) an enemy notices the player without seeing it: awareness
    // + presenceGain × (1 − d / range) per second, at most the hearing cap. 3 m behind a
    // shelf that is an investigation after ≈ 3 s, at 4.5 m after ≈ 11 s.
    presenceRange: 5,
    presenceGain: 0.6,
    presenceRefresh: 0.4,
});

/** Per-type senses profile defaults (ENEMY_TYPES[type].senses overrides them). */
export const DEFAULT_SENSES = Object.freeze({
    visionRange: 20,
    fovDeg: 110,
    peripheralDeg: 30,
    sightGain: 1.6,
    instantRange: 3.5,
    hearingMult: 1,
    visionHops: 2,
    ignoresDarkness: false,
    loseSightSeconds: 3,
});

/** Legacy `hearingRange` (m) that maps to hearingMult 1 (crawler 16 → 1.0, stalker 20 → 1.25). */
export const HEARING_RANGE_UNIT = 16;

/** Hard cap of living + dead-this-sector enemies (wave, elite, boss, summons, reinforcements, director spawns). */
export const MAX_ENEMIES_PER_SECTOR = 80;

/** Public AI states (doc 05, 4.7): the only values `aiState` may hold. */
export const AI_STATES = Object.freeze({
    IDLE: "idle",
    PATROL: "patrol",
    INVESTIGATE: "investigate",
    SEARCH: "search",
    CHASE: "chase",
    ATTACK: "attack",
    FLEE: "flee",
    AMBUSH: "ambush",
    VENT: "vent",
});

export const AI_STATE_VALUES = Object.freeze(Object.values(AI_STATES));

/** Fine HFSM states (doc 03, 8.1). `aiSub` holds one of these. */
export const AI_SUBSTATES = Object.freeze({
    DORMANT: "dormant",
    IDLE: "idle",
    PATROL: "patrol",
    WANDER: "wander",
    AMBUSH: "ambush",
    SUSPICIOUS: "suspicious",
    INVESTIGATE: "investigate",
    SEARCH: "search",
    CHASE: "chase",
    ENGAGE: "engage",
    FLANK: "flank",
    RETREAT: "retreat",
    RECOVER: "recover",
    VENT: "vent",
    STAGGER: "stagger",
    DYING: "dying",
});

export const AI_SUBSTATE_VALUES = Object.freeze(Object.values(AI_SUBSTATES));

/** AI LOD tiers (doc 03, 16.2): graph distance to the player → brain rate, sight interval, locomotion. */
export const AI_TIERS = Object.freeze([
    Object.freeze({ maxDist: 22, combatDist: 40, screenDist: 30, brainHz: 20, losInterval: 0.1, locoEvery: 1, animEvery: 1 }),
    Object.freeze({ maxDist: 50, brainHz: 8, losInterval: 0.25, locoEvery: 1, animEvery: 2 }),
    Object.freeze({ maxDist: 100, brainHz: 3, losInterval: 0.6, locoEvery: 2, animHz: 15 }),
    Object.freeze({ maxDist: Infinity, brainHz: 1, losInterval: Infinity, locoHz: 2, abstract: true }),
]);

/** Tier re-evaluation period (s), phased per agent. */
export const AI_TIER_PERIOD = 0.25;

/** Per-frame AI work budgets (doc 03, 16.1). Test mode runs "low". */
export const AI_BUDGETS = Object.freeze({
    high: Object.freeze({ losRays: 24, astar: 4, dijkstra: 4 }),
    low: Object.freeze({ losRays: 16, astar: 4, dijkstra: 4 }),
});

/** Attack tokens and squad bookkeeping (doc 03, 8.6 and 9.1). */
export const ATTACK_TOKENS = Object.freeze({
    meleeTokensEarly: 2, // sectors 1–4
    meleeTokensLate: 3, // sectors 5–9
    lateFromSector: 5,
    rangedTokens: 2,
    tokenHold: 0.6, // a released token stays blocked for this long
    waitExpiry: 1.0, // a waiter that stops asking drops out of the queue
    joinRadius: 25,
    updateInterval: 0.2,
    flankerPerAgents: 3,
    flankMinPursuers: 2,
    flankMinDoors: 2,
    flankFailCooldown: 5,
    poolCapacity: 32,
});

/**
 * Brain profile defaults (`ENEMY_TYPES[type].brain` overrides them per type, the
 * family table in between). engageRange [min, max] m, attackRange m, keepDistance [min, max] or null.
 */
export const BRAIN_PROFILE_DEFAULTS = Object.freeze({
    calm: Object.freeze({ patrol: 0.35, wander: 0.25, idle: 0.2, dormant: 0.2 }),
    searchSeconds: 10,
    retreatHpRatio: 0,
    regenPerSec: 0,
    regenCapRatio: 0.6,
    packCall: false,
    preferredRole: "presser",
    attackKind: "melee", // melee | ranged | none
    attackId: "bite",
    attackRange: 1.2,
    engageRange: Object.freeze([0, 1.6]),
    keepDistance: null,
    canVent: false,
    boss: false,
    scavenger: false,
    sprint: null,
    // Calm mode "idle": after each idle period (2–6 s) a short wander with this chance
    // (shuffling around the home spot); 0 = stays put (feeding: swarm, dimmer).
    // Hotfix AI-2: 0.35 → 0.75, an idle creature stood 11 s between two shuffles on average
    // and read as frozen; now it moves on after ≈ 5 s.
    idleWanderChance: 0.75,
    idleWanderRadius: 8,
});

/** Per-family brain profiles (doc 03, 10 and 12.1–12.2). */
export const BRAIN_PROFILES = Object.freeze({
    crawler: Object.freeze({
        calm: Object.freeze({ patrol: 0.35, wander: 0.25, idle: 0.2, dormant: 0.2 }),
        searchSeconds: 10,
        packCall: true,
        attackId: "bite",
        attackRange: 1.2,
        engageRange: Object.freeze([0, 1.6]),
    }),
    stalker: Object.freeze({
        calm: Object.freeze({ ambush: 0.6, patrol: 0.4 }),
        searchSeconds: 12,
        packCall: true,
        attackId: "slash",
        attackRange: 1.5,
        engageRange: Object.freeze([0, 1.9]),
    }),
    hunter: Object.freeze({
        calm: Object.freeze({ patrol: 0.5, wander: 0.3, ambush: 0.2 }),
        searchSeconds: 18,
        retreatHpRatio: 0.3,
        regenPerSec: 4,
        regenCapRatio: 0.6,
        packCall: true,
        preferredRole: "flanker",
        attackId: "double-slash",
        attackRange: 1.5,
        engageRange: Object.freeze([0, 6]),
        canVent: true,
        sprint: Object.freeze({ speed: 7.6, maxSeconds: 2.5, cooldown: 5 }),
    }),
    spitter: Object.freeze({
        calm: Object.freeze({ idle: 0.4, patrol: 0.3, dormant: 0.3 }),
        searchSeconds: 12,
        retreatHpRatio: 0.4,
        regenPerSec: 2,
        regenCapRatio: 0.6,
        preferredRole: "ranged",
        attackKind: "ranged",
        attackId: "spit",
        attackRange: 16,
        engageRange: Object.freeze([6, 16]),
        keepDistance: Object.freeze([8, 14]),
    }),
    ram: Object.freeze({
        calm: Object.freeze({ idle: 0.5, wander: 0.5 }),
        searchSeconds: 8,
        attackId: "stomp",
        attackRange: 2.2,
        // ENGAGE covers the charge distance (5–25 m); the stomp is the close attack.
        engageRange: Object.freeze([0, 25]),
    }),
    eel: Object.freeze({
        calm: Object.freeze({ ambush: 0.7, patrol: 0.3 }),
        searchSeconds: 6,
        retreatHpRatio: 0.55,
        preferredRole: "flanker",
        attackId: "lunge",
        attackRange: 3.2,
        engageRange: Object.freeze([0, 4.5]),
        canVent: true,
        // hit and run (doc 03, 10.2): back off after 2 strikes or 40 HP taken
        hitAndRun: Object.freeze({ strikes: 2, damage: 40 }),
    }),
    dimmer: Object.freeze({
        calm: Object.freeze({ idle: 0.7, wander: 0.3 }),
        searchSeconds: 0,
        preferredRole: "support",
        attackKind: "none",
        attackId: "flash",
        idleWanderChance: 0,
        attackRange: 6,
        // ENGAGE whenever it sees the player within its keep-distance band: it never
        // closes in except for the flash (doc 03, 10.2 and 12.1).
        engageRange: Object.freeze([0, 25]),
        keepDistance: Object.freeze([15, 25]),
        canVent: true,
    }),
    swarm: Object.freeze({
        calm: Object.freeze({ idle: 1 }),
        searchSeconds: 8,
        retreatHpRatio: 0.4,
        packCall: true,
        scavenger: true,
        idleWanderChance: 0,
        attackKind: "none", // members bite on contact, no token and no wind-up (doc 03, 10.2)
        attackId: "nibble",
        attackRange: 0.5,
        engageRange: Object.freeze([0, 3]),
    }),
    shrieker: Object.freeze({
        calm: Object.freeze({ ambush: 1 }),
        searchSeconds: 0,
        preferredRole: "support",
        attackKind: "none",
        attackId: "shriek",
        idleWanderChance: 0,
        attackRange: 40,
        engageRange: Object.freeze([0, 22]),
    }),
    boss: Object.freeze({
        calm: Object.freeze({ idle: 1 }),
        searchSeconds: 0,
        boss: true,
        attackId: "boss-strike",
        attackRange: 2.5,
        engageRange: Object.freeze([0, 8]),
    }),
});

export const REINFORCEMENTS = {
    // Loud fighting calls small waves from far spawn points (pacing in long sectors).
    interval: 40,
    crawlers: 2,
    maxWaves: 3,
    loudWindow: 6,
    loudRadius: 14,
    minDistance: 20,
};

export const DROPS = {
    eliteChance: 0.35,
};

export const BOSS_RAGE = {
    hpRatio: 0.5,
    speedMultiplier: 1.35,
    cooldownMultiplier: 0.7,
};

/**
 * Enemy attacks with telegraphed phases (doc 03, 8.6, 10 and 12.2): windup → active →
 * recovery (s). Damage lands only in the active phase and only when the player is within
 * `reach` (default range + 0.3 m) and the ±`arcDeg` arc of the heading, so a sidestep
 * during the windup beats it. `cooldown` runs from the start of the windup. null =
 * the legacy number of the type (bosses keep definition.damage / attackRange /
 * attackCooldown). Every attack with damage has windup ≥ 0.25 s except the swarm.
 */
export const ENEMY_ATTACKS = Object.freeze({
    bite: Object.freeze({ kind: "melee", windup: 0.25, active: 0.1, recovery: 0.45, damage: 8, range: 1.2, arcDeg: 50, cooldown: 0.9, lunge: 0.6 }),
    slash: Object.freeze({ kind: "melee", windup: 0.3, active: 0.1, recovery: 0.45, damage: 14, range: 1.5, arcDeg: 50, cooldown: 0.95 }),
    // Ceiling stalker drop: the legacy cycle (warning 0.7 s = windup, jump 0.65 s, impact).
    drop: Object.freeze({ kind: "drop", windup: 0.7, active: 0.65, recovery: 0, damage: 20, range: 14, cooldown: 3.2 }),
    "double-slash": Object.freeze({ kind: "melee", windup: 0.3, active: 0.16, recovery: 0.5, damage: 8, hits: 2, hitGap: 0.08, range: 1.5, arcDeg: 55, cooldown: 0.8 }),
    pounce: Object.freeze({ kind: "leap", windup: 0.45, active: 0.5, recovery: 0.8, damage: 18, minRange: 4, range: 6, lead: 0.6, apex: 1.0, arcDeg: 70, reach: 1.4, cooldown: 6 }),
    spit: Object.freeze({
        kind: "ranged", windup: 0.6, active: 0.05, recovery: 0.4, damage: 12, minRange: 3, range: 16, cooldown: 2.2,
        lead: 0.6, gravity: 9, flight: Object.freeze([0.6, 1.1]), hitRadius: 0.55,
        puddle: Object.freeze({ radius: 2, seconds: 3, dps: 5 }),
    }),
    nibble: Object.freeze({ kind: "swarm", windup: 0, active: 0, recovery: 0, damage: 2, range: 0.5, interval: 0.6, maxBiters: 6, cooldown: 0.6 }),
    shriek: Object.freeze({ kind: "shriek", windup: 1.2, active: 0.1, recovery: 0.6, damage: 0, range: 40, woundedRange: 20, woundedCooldown: 2, cooldown: 12 }),
    charge: Object.freeze({
        kind: "charge", windup: 0.9, active: 2.2, recovery: 0.8, damage: 30, minRange: 5, range: 25, speed: 11, accel: 14,
        turnRate: 0.6, impulse: 9, stun: 1.8, stunDamageMult: 2, reach: 0.7, arcDeg: 70, cooldown: 5,
    }),
    stomp: Object.freeze({ kind: "area", windup: 0.5, active: 0.1, recovery: 0.5, damage: 18, range: 2.2, radius: 2.2, cooldown: 1.4 }),
    lunge: Object.freeze({ kind: "lunge", windup: 0.35, active: 0.18, recovery: 0.6, damage: 12, range: 3.2, arcDeg: 45, reach: 0.9, cooldown: 1.6 }),
    flash: Object.freeze({ kind: "flash", windup: 1.2, active: 0.1, recovery: 0.4, damage: 0, range: 6, gazeDeg: 30, falloff: 12, sideStrength: 0.4, cooldown: 8 }),
    "boss-strike": Object.freeze({ kind: "melee", windup: 0.4, active: 0.12, recovery: 0.4, damage: null, range: null, arcDeg: 60, cooldown: null }),
    "boss-spit": Object.freeze({
        kind: "ranged", windup: 0.6, active: 0.05, recovery: 0.35, damage: null, minRange: 2, range: null, cooldown: null, spreadDeg: 12,
        lead: 0.6, gravity: 9, flight: Object.freeze([0.6, 1.1]), hitRadius: 0.75,
        puddle: Object.freeze({ radius: 2.5, seconds: 3, dps: 6 }),
    }),
});

/** Cross-stream events of the enemies (doc 03, 3.1); INT adds them to core/events.js EVENTS. */
export const AI_EVENTS = Object.freeze({
    alarm: "enemy:alarm", //     { x, z, id }                 HUD: "POPLACH V SEKTORU"
    flash: "enemy:flash", //     { strength: 0..1, id }       HUD: white vignette (dimmer)
    impulse: "enemy:impulse", // { vx, vz, id }               player.applyImpulse (ram)
});

const baseVision = {
    visionRange: 22,
    visionAngleDeg: 110,
    hearingRange: 16,
};

// v7 AI per type (doc 03, 12.1). The flat fields are the v6 numbers; `loco.walk`, turning, acceleration,
// the move cone and sightGain come from table 12.1. C3: `v7` = the 12.1/12.2 balance the
// v7 runtime merges over the flat fields (ai/runtime/enemy-agent.js#combatDefinition:
// hp, speed = run, radius, attacks with phases from ENEMY_ATTACKS, labels); the flat
// fields stay the v6 numbers (the ceiling stalker cycle of enemies.js still reads some).
// The five new types (swarm, shrieker, ram, eel, dimmer) have the 12.1 numbers as flat
// fields, so every reader finds a complete definition. C2: `armor` { frontArcDeg, frontMult,
// backMult } and `weakPoints` [{ sphere, mult }] scale projectile hits by hit sphere (doc 03, 11).
// family → brain handlers and BRAIN_PROFILES; loco → ai/steering.js profile
// (run = speed); senses → ai/senses.js (visionRange, fovDeg = visionAngleDeg and
// hearingMult = hearingRange / HEARING_RANGE_UNIT are derived when missing);
// brain → overrides of the family profile.
export const ENEMY_TYPES = Object.freeze({
    crawler: {
        label: "Plazivec",
        hp: 60,
        speed: 2.25,
        damage: 9,
        attackRange: 1.35,
        attackCooldown: 1.05,
        score: 10,
        radius: 0.75,
        color: 0x59c45a,
        ...baseVision,
        family: "crawler",
        loco: { walk: 1.4, accel: 16, turnRate: 9, turnRateAtRun: 4.5, moveConeDeg: 35 },
        senses: { sightGain: 1.6 },
        brain: { attackRange: 1.35, engageRange: [0, 1.75] },
        // sprint–freeze (doc 03, 10.1): runs 1.0–1.6 s, freezes 0.3–0.6 s → ~4 m/s effective
        v7: {
            hp: 55, speed: 5.2, radius: 0.55, attacks: ["bite"],
            brain: { attackRange: 1.2, engageRange: [0, 1.6], dash: { run: [1.0, 1.6], stop: [0.3, 0.6] } },
        },
    },
    CEILING_STALKER: {
        label: "Stropní lovec",
        hp: 90,
        speed: 3.1,
        patrolSpeed: 2.35,
        damage: 15,
        impactDamage: 20,
        attackRange: 1.5,
        attackCooldown: 0.95,
        detectionRange: 14,
        warningDuration: 0.7,
        jumpDuration: 0.65,
        jumpForce: 18,
        groundDuration: 4.5,
        returnDuration: 1.2,
        returnCooldown: 3.2,
        ceilingY: CEILING_Y - 1.9,
        score: 25,
        radius: 0.82,
        color: 0x50d8c6,
        ceilingStalker: true,
        visionRange: 18,
        visionAngleDeg: 130,
        hearingRange: 20,
        family: "stalker",
        loco: { walk: 1.8, accel: 14, turnRate: 7, turnRateAtRun: 3.5, moveConeDeg: 40 },
        senses: { sightGain: 1.8, visionHops: 3 },
        brain: { attackRange: 1.5 },
        // The legacy ceiling cycle stays (drop = warning 0.7 s + jump); the ground slash gets a wind-up.
        v7: { attacks: ["drop", "slash"] },
    },
    hunter: {
        label: "Lovec",
        hp: 105,
        speed: 4.1,
        damage: 15,
        attackRange: 1.45,
        attackCooldown: 0.8,
        score: 30,
        radius: 0.82,
        color: 0xb86cff,
        visionRange: 24,
        visionAngleDeg: 105,
        hearingRange: 18,
        family: "hunter",
        loco: { walk: 1.8, accel: 15, turnRate: 7, turnRateAtRun: 3, moveConeDeg: 30 },
        senses: { sightGain: 2.2 },
        // Legacy game: sprint 1.35 × the legacy run speed; v7: the 12.1 numbers (7.6 m/s).
        brain: { attackRange: 1.45, sprint: { speed: 5.5, maxSeconds: 2.5, cooldown: 5 } },
        v7: {
            hp: 110, speed: 6.0, radius: 0.7, attacks: ["double-slash", "pounce"],
            brain: { attackRange: 1.5, sprint: { speed: 7.6, maxSeconds: 2.5, cooldown: 5 } },
        },
    },
    spitter: {
        label: "Plivač",
        hp: 125,
        speed: 1.8,
        damage: 12,
        attackRange: 13,
        attackCooldown: 2.15,
        score: 40,
        radius: 0.9,
        color: 0xd4ef48,
        ranged: true,
        visionRange: 26,
        visionAngleDeg: 95,
        hearingRange: 14,
        family: "spitter",
        loco: { walk: 1.2, accel: 7, turnRate: 3.5, turnRateAtRun: 2, moveConeDeg: 50, strafe: 1.2 },
        senses: { sightGain: 1.4 },
        brain: { attackRange: 13, engageRange: [5, 13], keepDistance: [7, 12] },
        // hit sphere "sac" (doc 03, 10.1 and 11)
        weakPoints: [{ sphere: "sac", mult: 1.5 }],
        // keeps 8–14 m, backs off (strafe 2 m/s) under 6 m: ENGAGE covers the whole band
        v7: {
            hp: 120, speed: 3.2, radius: 0.85, attacks: ["spit"], loco: { strafe: 2 },
            brain: { attackRange: 16, engageRange: [0, 16], keepDistance: [8, 14] },
        },
    },
    alpha: {
        label: "Alfa plazivec",
        hp: 420,
        speed: 3.2,
        damage: 20,
        attackRange: 1.8,
        attackCooldown: 0.85,
        score: 220,
        radius: 1.35,
        color: 0xff6a3d,
        boss: true,
        visionRange: 28,
        visionAngleDeg: 120,
        hearingRange: 22,
        family: "boss",
        loco: { walk: 2, accel: 12, turnRate: 5, turnRateAtRun: 2.5, moveConeDeg: 30 },
        senses: { sightGain: 2, instantRange: 5 },
        brain: { attackRange: 1.8, engageRange: [0, 2.6] },
        v7: { hp: 480, speed: 5.6, attacks: ["boss-strike"] },
    },
    praetorian: {
        label: "Pretorián",
        hp: 680,
        speed: 4.0,
        damage: 24,
        attackRange: 2,
        attackCooldown: 0.7,
        score: 300,
        radius: 1.5,
        color: 0xf14566,
        boss: true,
        visionRange: 30,
        visionAngleDeg: 115,
        hearingRange: 24,
        family: "boss",
        loco: { walk: 1.6, accel: 8, turnRate: 3, turnRateAtRun: 1.5, moveConeDeg: 30 },
        senses: { sightGain: 1.8, instantRange: 5 },
        brain: { attackRange: 2, engageRange: [0, 2.9] },
        // frontal hull plate (doc 03, 10.3: shield from the front × 0.4)
        armor: { frontArcDeg: 50, frontMult: 0.4, backMult: 1 },
        v7: { label: "Štítonoš", hp: 700, speed: 4.4, attacks: ["boss-strike"] },
    },
    mutant: {
        label: "Zmutovaný plivač",
        hp: 850,
        speed: 2.5,
        damage: 16,
        attackRange: 17,
        attackCooldown: 1.45,
        score: 420,
        radius: 1.55,
        color: 0xffbd3d,
        boss: true,
        ranged: true,
        burst: 3,
        visionRange: 32,
        visionAngleDeg: 100,
        hearingRange: 20,
        family: "boss",
        loco: { walk: 1.2, accel: 6, turnRate: 2.5, turnRateAtRun: 1.5, moveConeDeg: 30 },
        senses: { sightGain: 1.6, instantRange: 5 },
        brain: { attackKind: "ranged", attackRange: 17, engageRange: [0, 17], keepDistance: [6, 14] },
        weakPoints: [{ sphere: "sac", mult: 1.5 }, { sphere: "sacL", mult: 1.5 }, { sphere: "sacR", mult: 1.5 }],
        v7: { hp: 850, speed: 2.8, attacks: ["boss-spit"], brain: { attackId: "boss-spit" } },
    },
    queen: {
        label: "Královna",
        hp: 1420,
        speed: 3.25,
        damage: 27,
        attackRange: 18,
        attackCooldown: 1.2,
        score: 750,
        radius: 2,
        color: 0xe31b68,
        boss: true,
        ranged: true,
        burst: 3,
        summons: true,
        visionRange: 34,
        visionAngleDeg: 110,
        hearingRange: 26,
        family: "boss",
        loco: { walk: 1.4, accel: 7, turnRate: 2.8, turnRateAtRun: 1.4, moveConeDeg: 30 },
        senses: { sightGain: 2, instantRange: 5 },
        brain: { attackKind: "ranged", attackRange: 18, engageRange: [0, 18], keepDistance: [6, 15] },
        v7: { label: "Královna roje", hp: 1450, speed: 3.6, attacks: ["boss-spit"], brain: { attackId: "boss-spit" } },
    },
    motherStalker: {
        label: "Matka lovců",
        hp: 980,
        speed: 3.4,
        patrolSpeed: 2.6,
        damage: 22,
        impactDamage: 28,
        attackRange: 1.8,
        attackCooldown: 0.8,
        detectionRange: 18,
        warningDuration: 0.55,
        jumpDuration: 0.72,
        jumpForce: 16,
        groundDuration: 5,
        returnDuration: 1.1,
        returnCooldown: 2.8,
        ceilingY: CEILING_Y - 1.4,
        score: 380,
        radius: 1.25,
        color: 0x3fd4ff,
        ceilingStalker: true,
        boss: true,
        visionRange: 30,
        visionAngleDeg: 135,
        hearingRange: 24,
        family: "stalker",
        loco: { walk: 1.6, accel: 12, turnRate: 6, turnRateAtRun: 3, moveConeDeg: 30 },
        senses: { sightGain: 2, instantRange: 5, visionHops: 3 },
        brain: { attackRange: 1.8, boss: true },
        v7: { attacks: ["drop", "slash"] },
    },
    // ---- C3: new types (doc 03, 10.2; numbers from 12.1 and 12.2) ----
    swarm: {
        label: "Mrchožrouti",
        hp: 96, // 12 members × 8 HP; the agent is the swarm's centroid
        speed: 4.2,
        damage: 2,
        attackRange: 0.5,
        attackCooldown: 0.6,
        score: 36, // 12 members × 3, paid when the whole swarm is dead (one enemy, doc 03 12.4)
        radius: 0.4, // centroid collision; the members spread around it (swarm.spread)
        color: 0x8d5b3a,
        visionRange: 10,
        visionAngleDeg: 360,
        hearingRange: 25.6,
        family: "swarm",
        sizeClass: "small",
        instanced: true,
        attacks: ["nibble"],
        swarm: {
            members: 12, memberHp: 8, memberScore: 3, memberRadius: 0.15, spread: 1.0,
            speed: 4.8, accel: 30, cohesion: 1.0, separation: 1.6, alignment: 0.6, separationRadius: 0.32,
        },
        loco: { walk: 2.2, accel: 30, turnRate: 12, turnRateAtRun: 10, moveConeDeg: 180 },
        senses: { sightGain: 1.2, hearingMult: 1.6 },
        brain: { attackRange: 0.5 },
    },
    shrieker: {
        label: "Vřeštidlo",
        hp: 40,
        speed: 0, // sessile polyp: it only turns its stalk
        damage: 0,
        attackRange: 40,
        attackCooldown: 12,
        score: 15,
        radius: 0.4,
        color: 0xb12d4b,
        visionRange: 22,
        visionAngleDeg: 150,
        hearingRange: 16,
        family: "shrieker",
        static: true,
        countsForClear: false, // withers when the sector is cleared
        attacks: ["shriek"],
        loco: { walk: 0, accel: 0, decel: 0, turnRate: 3, turnRateAtRun: 3, moveConeDeg: 180 },
        senses: { sightGain: 1.2 },
        brain: { attackRange: 40 },
    },
    ram: {
        label: "Beran",
        hp: 340,
        speed: 3.6,
        damage: 30,
        attackRange: 2.2,
        attackCooldown: 1.4,
        score: 70,
        radius: 1.15,
        color: 0x7b7266,
        visionRange: 20,
        visionAngleDeg: 100,
        hearingRange: 12.8,
        family: "ram",
        attacks: ["charge", "stomp"],
        loco: { walk: 1.6, accel: 5, turnRate: 2.2, turnRateAtRun: 1.0, moveConeDeg: 25 },
        senses: { sightGain: 1.0 },
        brain: { attackRange: 2.2 },
        // assimilated hull shield in front × 0.25, soft glowing back × 1.5 (doc 03, 10.2)
        armor: { frontArcDeg: 50, frontMult: 0.25, backMult: 1.5 },
        weakPoints: [{ sphere: "hump", mult: 1.5 }],
    },
    eel: {
        label: "Kabelovec",
        hp: 85,
        speed: 5.5,
        damage: 12,
        attackRange: 3.2,
        attackCooldown: 1.6,
        score: 35,
        radius: 0.35,
        color: 0x3c5466,
        visionRange: 14,
        visionAngleDeg: 140,
        hearingRange: 19.2,
        family: "eel",
        attacks: ["lunge"],
        ventSpeed: 6,
        loco: { walk: 2.5, accel: 12, turnRate: 5, turnRateAtRun: 3, moveConeDeg: 180 },
        senses: { sightGain: 1.8, ignoresDarkness: true },
        brain: { attackRange: 3.2 },
        weakPoints: [{ sphere: "head", mult: 1.5 }],
    },
    dimmer: {
        label: "Zhasínač",
        hp: 70,
        speed: 4.6,
        damage: 0,
        attackRange: 6,
        attackCooldown: 8,
        score: 45,
        radius: 0.6,
        color: 0x9c8fe0,
        visionRange: 24,
        visionAngleDeg: 160,
        hearingRange: 16,
        family: "dimmer",
        attacks: ["flash"],
        loco: { walk: 1.5, accel: 9, turnRate: 4, turnRateAtRun: 2.5, moveConeDeg: 45 },
        senses: { sightGain: 2.0 },
        brain: { attackRange: 6 },
        weakPoints: [{ sphere: "lantern", mult: 2.5 }],
        // feeds on the lights of the room it idles in (doc 03, 10.2; lighting.setRoomPower)
        feeding: { power: 0.15, rampSeconds: 3, restoreSeconds: 1, minLight: 0.6 },
    },
});
