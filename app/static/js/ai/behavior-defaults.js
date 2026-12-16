// Behaviour tuning constants (step C0b): HFSM states, brain, squads, tactics,
// procedural animation and ballistics. Pure data, no three.js, no DOM.
//
// Since C1 the balance-relevant parts live in config/enemies.js (AI_STATES,
// AI_SUBSTATES, per-family BRAIN_PROFILES, ATTACK_TOKENS = SQUAD) and are
// re-exported here, like ai/defaults.js does for the C0a constants.
import {
    AI_STATE_VALUES,
    AI_STATES,
    AI_SUBSTATE_VALUES,
    AI_SUBSTATES,
    ATTACK_TOKENS,
    BRAIN_PROFILE_DEFAULTS,
    BRAIN_PROFILES,
} from "../config/enemies.js";

export { AI_STATE_VALUES, AI_STATES, AI_SUBSTATE_VALUES, AI_SUBSTATES, BRAIN_PROFILE_DEFAULTS, BRAIN_PROFILES };

// ---------------------------------------------------------------- states

/** aiSub → aiState (doc 03, 8.1). null = keep the previous public state. */
export const PUBLIC_STATE_OF = Object.freeze({
    dormant: AI_STATES.IDLE,
    idle: AI_STATES.IDLE,
    patrol: AI_STATES.PATROL,
    wander: AI_STATES.PATROL,
    ambush: AI_STATES.AMBUSH,
    suspicious: AI_STATES.INVESTIGATE,
    investigate: AI_STATES.INVESTIGATE,
    search: AI_STATES.SEARCH,
    chase: AI_STATES.CHASE,
    flank: AI_STATES.CHASE,
    engage: AI_STATES.ATTACK,
    retreat: AI_STATES.FLEE,
    recover: AI_STATES.FLEE,
    vent: AI_STATES.VENT,
    stagger: null,
    dying: null,
});

/** Calm (profile) states: they manage their own cycle (doc 03, 8.4). */
export const CALM_SUBSTATES = Object.freeze(["dormant", "idle", "patrol", "wander", "ambush"]);

// ---------------------------------------------------------------- intent

export const MOVE = Object.freeze({
    NONE: "none",
    PATH: "path",
    FLOW: "flow",
    DIRECT: "direct",
    SLOT: "slot",
    VENT: "vent",
});

export const GAIT = Object.freeze({
    IDLE: "idle",
    WALK: "walk",
    RUN: "run",
    SPRINT: "sprint",
    STRAFE: "strafe",
    CHARGE: "charge",
});

export const FACE = Object.freeze({ VELOCITY: "velocity", LOOK: "look", FIXED: "fixed" });

export const POSTURE = Object.freeze({ NORMAL: "normal", LOW: "low", REAR: "rear", COILED: "coiled" });

export const ROLE = Object.freeze({
    PRESSER: "presser",
    FLANKER: "flanker",
    RANGED: "ranged",
    SUPPORT: "support",
    NONE: "none",
});

export const IDLE_ANIMS = Object.freeze(["sniff", "scratch", "tilt", "shuffle"]);

// ---------------------------------------------------------------- brain

/** HFSM timing and thresholds (doc 03, 8.3–8.9). */
export const BRAIN = Object.freeze({
    // vision result older than this no longer counts as "sees the player"
    visionStaleSeconds: 1.0,
    // SUSPICIOUS → calm only below 0.22 and after 2.5 s
    suspiciousExit: 0.22,
    suspiciousMinSeconds: 2.5,
    suspiciousStep: 1.5,
    suspiciousSpeedScale: 0.5,
    suspiciousScanDeg: 30,
    // INVESTIGATE
    investigateArrive: 1.5,
    investigateRunAwareness: 0.8,
    investigateWalkScale: 1.4,
    investigateTimeout: 25,
    // an investigator that has not moved investigateProgress m for investigateStallSeconds
    // cannot get to its point (out of reach for this body): stimuli within unreachableRadius m
    // of it are ignored for unreachableSeconds (it searches around instead of standing there)
    investigateProgress: 0.4,
    investigateStallSeconds: 2.5,
    unreachableRadius: 2.5,
    unreachableSeconds: 8,
    // CHASE after losing sight: goal = lkp + lkpVel × 1.5 s
    chasePredictSeconds: 1.5,
    engageHysteresis: 0.5,
    attackFacingDeg: 45,
    // ranged types: a back-off step (m) and how long its target is kept (s); crowded inside the
    // attack's minimum range for pointBlankSeconds (or cornered) → the attack is used anyway
    backOffStep: 2.5,
    backOffHold: 0.5,
    pointBlankSeconds: 1,
    // calm behaviours
    idleMin: 2,
    idleMax: 6,
    idleAnimMin: 3,
    idleAnimMax: 7,
    idleAnimFirstMin: 0.4,
    idleAnimFirstMax: 1.2,
    wanderRadius: 20,
    wanderIdleMin: 1,
    wanderIdleMax: 3,
    wanderTimeout: 30,
    patrolRadius: 45,
    patrolRoomsMin: 3,
    patrolRoomsMax: 6,
    patrolStopMin: 1,
    patrolStopMax: 4,
    patrolScanDeg: 60,
    patrolVentChance: 0.2,
    alertPatrolScale: 1.25,
    arrive: 1.2,
    dormantWakeSeconds: 0.8,
    dormantSightScale: 0.5,
    dormantHearingScale: 0.6,
    // SEARCH
    searchLookSeconds: 1.6,
    searchHeadDeg: 80,
    searchBodyDeg: 90,
    searchStrollRadius: 10,
    // RETREAT / RECOVER
    retreatArrive: 1.5,
    retreatRecheck: 1.5,
    recoverMaxSeconds: 12,
    recoverExitAwareness: 0.65,
    // burning panic (doc 03, 11): a burning non-boss flees for 1.5 s with a 30 % chance
    panicChance: 0.3,
    panicSeconds: 1.5,
    berserkSpeed: 1.2,
    berserkCooldown: 0.8,
    // slot circling without an attack token
    feintMin: 1.5,
    feintMax: 3,
    slotFallbackDeg: 25,
    // FLANK route re-check
    flankRecheck: 2,
    // pack call
    packCallCooldown: 1,
    squadAlertAwareness: 0.95,
    // hunt mode (doc 03, 8.9)
    huntInterval: 10,
    huntError: 8,
    huntAwareness: 0.9,
    // sprint (hunter): profile.sprint = { speed, maxSeconds, cooldown }
    sprintMinDistance: 4,
    maxTransitionsPerTick: 3,
});

// BRAIN_PROFILE_DEFAULTS and the per-family BRAIN_PROFILES come from config/enemies.js (re-exported above).

/** Vent travel phases (doc 03, 8.8). */
export const VENT = Object.freeze({
    enterSeconds: 0.7,
    rattleSeconds: 1.0,
    exitSeconds: 0.7,
    maxWaitSeconds: 4,
    speed: 4,
    maxAgents: 6,
    crawlSoundInterval: 0.5,
    watchDistance: 6,
    watchConeDeg: 90,
});

// ---------------------------------------------------------------- squads

/** Attack tokens and squad bookkeeping (doc 03, 8.6 and 9.1) = config/enemies.js ATTACK_TOKENS. */
export const SQUAD = ATTACK_TOKENS;

// ---------------------------------------------------------------- tactics

/** Surround slots, flank, retreat, search and ambush (doc 03, 8.5–8.7). */
export const TACTICS = Object.freeze({
    surroundRange: 12,
    slotRadiusMelee: 2.6,
    slotRadiusRanged: 9,
    slotStepDeg: 15,
    maxSlots: 8,
    slotAgentRadius: 0.5,
    flankPenalty: 4, // ×4 on the presser's route edges
    flankMaxRatio: 1.8,
    flankSlack: 10,
    flankMaxShared: 0.3, // share of flank nodes allowed on the presser's route
    retreatRadius: 45,
    retreatPathWeight: 0.3,
    retreatNestBonus: 10,
    retreatVentBonus: 8,
    retreatHopsBonus: 6,
    retreatHopsMin: 2,
    retreatNearPlayer: 5,
    retreatNearPenalty: 10, // ×10 on edges into nodes closer than 5 m to the player
    corneredImprovement: 8,
    corneredPlayerDistance: 15, // "cornered" needs the player this close by graph
    searchRadius: 18,
    // 4 rooms around + up to searchLocal nodes of the room where the player was lost (hotfix
    // AI-2: the searcher walks round the shelves of that room first instead of looking about
    // on the spot), searchLocalMin–searchLocalMax m away by graph, ≥ searchLocalSpread m apart
    searchMax: 6,
    searchRooms: 4,
    searchLocal: 2,
    searchLocalMin: 2.5,
    searchLocalMax: 14,
    searchLocalSpread: 4,
    searchDirectionBonus: 0.3,
    searchMinSpread: 6,
    ambushRadius: 20,
});

// ---------------------------------------------------------------- animation

/** GaitDef per family (doc 03, 13.4). */
export const GAIT_DEFS = Object.freeze({
    crawler: Object.freeze({ strideLen: 0.9, strideScale: 0.5, swingFrac: 0.42, stepHeight: 0.12, maxReach: 0.55 }),
    stalker: Object.freeze({ strideLen: 1.1, strideScale: 0.4, swingFrac: 0.38, stepHeight: 0.25, maxReach: 0.8 }),
    hunter: Object.freeze({ strideLen: 1.6, strideScale: 0.6, swingFrac: 0.45, stepHeight: 0.22, maxReach: 0.9 }),
    spitter: Object.freeze({ strideLen: 0.8, strideScale: 0.3, swingFrac: 0.4, stepHeight: 0.1, maxReach: 0.5 }),
    ram: Object.freeze({ strideLen: 1.4, strideScale: 0.3, swingFrac: 0.35, stepHeight: 0.18, maxReach: 0.8 }),
    dimmer: Object.freeze({ strideLen: 1.2, strideScale: 0.2, swingFrac: 0.3, stepHeight: 0.35, maxReach: 0.9 }),
});

/** Procedural animation constants (doc 03, 13.4). */
export const ANIM = Object.freeze({
    footSpeedThreshold: 0.15,
    idleCorrectionRatio: 0.6,
    correctionSwingSeconds: 0.25,
    minSwingSeconds: 0.1,
    maxSwingSeconds: 0.35,
    bobAmplitude: 0.02,
    leanForward: 0.04,
    leanTurn: 0.05,
    leanMaxDeg: 12,
    leanOmega: 8,
    spineK: 60,
    tailK: 25,
    spineDampingRatio: 0.7,
    tailWaveAmplitude: 0.15,
    tailWavePeriod: 1.8,
    tailWaveLag: 0.6,
    maxSubstep: 1 / 30,
    trailSpacing: 0.05,
    trailCapacity: 512,
    headYawDeg: 70,
    headPitchDeg: 40,
    headOmega: 10,
    headOverDeg: 20,
    headOverSeconds: 0.4,
    breathAmplitude: 0.025,
    breathPeriod: Object.freeze({ calm: 2.4, combat: 0.9, dormant: 3.5 }),
    breathPhaseOffset: 0.3,
    twitchRate: 0.5,
    twitchAmplitude: 0.2,
    twitchSeconds: 0.15,
    windupCrouch: 0.85,
});

// ---------------------------------------------------------------- ballistics

export const BALLISTICS = Object.freeze({
    gravity: 9,
    spitMinTime: 0.6,
    spitMaxTime: 1.1,
    spitMinDistance: 6,
    spitMaxDistance: 16,
    leadFactor: 0.6,
    ceilingMargin: 0.6,
    minFlightTime: 0.25,
});
