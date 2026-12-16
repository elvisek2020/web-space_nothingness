// AI tuning constants (step C0). Pure data, no imports of three.js or the DOM.
//
// Since C1 the balance-relevant parts live in config/enemies.js (PERCEPTION,
// DEFAULT_SENSES, AI_TIERS, AI_BUDGETS) and config/noise.js (NOISE, AI_SIGNALS);
// this file re-exports them so the pure ai/ modules keep a single import path.
// The movement invariants come from ai/runtime/constants.js (also re-exported by enemies.js).
import { AI_BUDGETS, AI_TIER_PERIOD, AI_TIERS, DEFAULT_SENSES, PERCEPTION } from "../config/enemies.js";
import { MOVE_RADIUS_RATIO, STUCK_PROBE_RATIO } from "./runtime/constants.js";

export { AI_SIGNAL_KINDS as SIGNAL_KINDS, AI_SIGNALS, NOISE } from "../config/noise.js";
export { AI_BUDGETS, AI_TIERS, DEFAULT_SENSES, MOVE_RADIUS_RATIO, STUCK_PROBE_RATIO };

// ---------------------------------------------------------------- navigation

// HEAVY (hotfix AI-3) splits the old "huge" class: the alpha (r 1.35), the shield bearer (1.5)
// and the mutant (1.55) fit a 3 m corridor and a 3 m door (they need 2.6 m), only the queen
// (r 2.0) needs 3.2 m. With one class for all four, a boss stopped at every side corridor.
export const SIZE_CLASS = Object.freeze({ SMALL: 0, MEDIUM: 1, LARGE: 2, HEAVY: 3, HUGE: 4 });
export const SIZE_CLASS_NAMES = Object.freeze(["small", "medium", "large", "heavy", "huge"]);
/** Largest body radius (m) of each size class. */
export const SIZE_CLASS_MAX_RADIUS = Object.freeze([0.4, 0.9, 1.3, 1.6, 2.0]);

/** Edge width an agent of radius r needs: 2·r·MOVE_RADIUS_RATIO + 0.2 m. */
export function requiredEdgeWidth(radius) {
    return 2 * radius * MOVE_RADIUS_RATIO + 0.2;
}

/** Required edge width per size class: 0.8 / 1.55 / 2.15 / 2.6 / 3.2 m. */
export const SIZE_CLASS_WIDTH = Object.freeze(
    SIZE_CLASS_MAX_RADIUS.map((radius) => Math.round(requiredEdgeWidth(radius) * 1000) / 1000),
);

export function sizeClassForRadius(radius) {
    for (let index = 0; index < SIZE_CLASS_MAX_RADIUS.length; index += 1) {
        if (radius <= SIZE_CLASS_MAX_RADIUS[index] + 1e-9) return index;
    }
    return SIZE_CLASS.HUGE;
}

export function sizeClassIndex(nameOrIndex) {
    if (typeof nameOrIndex === "number") return nameOrIndex;
    const index = SIZE_CLASS_NAMES.indexOf(nameOrIndex);
    return index < 0 ? SIZE_CLASS.SMALL : index;
}

export const NODE_KIND = Object.freeze({ ROOM: 0, DOOR: 1, CORRIDOR: 2, VENT: 3 });
export const EDGE_KIND = Object.freeze({ WALK: 0, DOOR: 1, VENT: 2, VENT_ENTRY: 3 });
/** Runtime door state. CLOSED doors auto-open for enemies (extra cost), LOCKED ones block. */
export const DOOR_STATE = Object.freeze({ OPEN: 0, CLOSED: 1, LOCKED: 2 });

export const NODE_TAG = Object.freeze({
    CEILING_OK: 1,
    NEST: 2,
    AMBUSH: 4,
    COVER: 8,
    JUNCTION: 16,
    DARK: 32,
    NO_SPAWN: 64,
});

/** Walking cost extras (doc 03, 5.1). */
export const NAV_COST = Object.freeze({
    ventEntry: 6, // seconds-equivalent for the enter/exit animation
    doorClosed: 4, // closed door that opens for the enemy
});

/** Sound propagation cost along the graph (doc 03, 7.3). */
export const SOUND_COST = Object.freeze({
    vent: 0.7, // vents carry sound better
    doorClosed: 8,
    doorLocked: 14,
    // C4: a v7 bulkhead leaf (NavGraph.setDoorAcoustics) closes behind everyone who passes
    // and opens for every enemy; a thin automatic leaf damps less than a shut door.
    doorLeaf: 4,
});

export const NAV_GRID_CELL = 4; // nearestNode() bucket size (m)
export const MAX_ROOM_HOPS = 6; // roomHops value 255 = more than this

// ---------------------------------------------------------------- path service

export const PATH_SERVICE = Object.freeze({
    cacheSize: 256,
    maxSearchesPerFrame: 4,
    flowInterval: 0.2, // flow field refresh period per size class (s)
    flowMinInterval: 0.1, // earliest refresh when the player node changes (s)
});

export const PATH_FOLLOW = Object.freeze({
    maxPullWaypoints: 4,
    repullIntervalT0: 0.3,
    repullIntervalT1: 0.6,
    lookaheadPerSpeed: 0.5,
    lookaheadMin: 1.2,
    lookaheadMax: 3.5,
    cornerMin: 0.8,
    cornerPerSpeed: 0.35,
    arrivalPadding: 0.3,
    arriveEpsilon: 0.05,
    directChaseFactor: 1.3,
    directChaseSlack: 2,
    predictSeconds: 0.25,
    flowHops: 3,
});

// ---------------------------------------------------------------- line of sight

export const LOS = Object.freeze({
    cellSize: 4,
    // Colliders are written into every cell their AABB grown by this pad touches,
    // so thickClear() with r <= pad never misses a collider (huge class: 2·0.75).
    pad: 1.6,
    eyeHeightFactor: 0.72, // eye height ≈ radius·factor + 0.4 for floor agents
    eyeHeightOffset: 0.4,
    playerHeadOffset: 0.2, // target = camera.y − 0.2
});

// ---------------------------------------------------------------- noise

// NOISE (doc 03 7.3 = doc 05 4.3) and AI_SIGNALS come from config/noise.js (re-exported above).

export const HEARING = Object.freeze({
    rangeFactor: 1.6, // Dijkstra bound and candidate radius = radius × 1.6 (max hearingMult)
    mergeDistance: 3,
    mergeWindow: 0.25,
    maxPropagationsPerFrame: 4,
    queueCapacity: 64,
    signalCapacity: 32,
    globalAlarmRadius: 999,
    awarenessCap: 0.95,
    baseGain: 0.6,
    loudnessGain: 0.9,
    positionErrorMax: 6,
    scavengerDeathGain: 2.5,
    // C4 balance: the same kind of sound heard again within repeatWindow adds repeatGain × gain
    // on top (sustained fire is more alarming than one shot; still capped at awarenessCap).
    repeatWindow: 1.5,
    repeatGain: 0.4,
    repeatMinGain: 0.06,
    // C4: NoiseBus radii × this on the v7 station (≈ 2.5× the octagon's area, √2.5 ≈ 1.6)
    v7RadiusScale: 1.6,
    scaledKinds: Object.freeze(["gunshot", "explosion", "turret", "alarm"]),
    // GAME-7: per-kind reach on top of the world scale (v7 runtime). Neighbouring v7 rooms are
    // 10–12 m apart in a straight line but 23–25 m along the graph: a gunshot carries
    // 1.6 × 1.375 = 2.2 × its NoiseBus radius (pulse 14 → 30.8 m along the graph), still
    // measured along the graph (a shot behind a bulkhead does not wake a room 25 m away on
    // foot through it, doc 03 §3). Footsteps, doors and the other kinds keep 1.
    kindScale: Object.freeze({ gunshot: 1.375 }),
    // GAME-7: shape of the intensity over the reach per kind, intensity = (1 − d / reach)^falloff
    // (v7 runtime). 1 = linear (every other kind). A gunshot is a sharp crack: with 0.4 it stays
    // loud over most of its reach and dies off at the edge, so a short burst (3 pulse shots)
    // sends a listener 23–28 m away along the graph to investigate, while the reach itself
    // (30.8 m for the pulse rifle) and everything beyond it are unchanged.
    kindFalloff: Object.freeze({ gunshot: 0.4 }),
});

// ---------------------------------------------------------------- perception

/** Global perception tuning (doc 03, 7.1–7.4) = config/enemies.js PERCEPTION (legacy keys + v7 meter). */
export const PERCEPTION_DEFAULTS = PERCEPTION;

/** lightProfile → base room light (doc 03, 2.3). */
export const ROOM_LIGHT = Object.freeze({ normal: 1.0, flicker: 0.6, emergency: 0.55, dark: 0.2 });

// ---------------------------------------------------------------- steering

export const STEERING = Object.freeze({
    separationWeight: 1.2,
    feelerWeight: 1.5,
    separationPadding: 1.05,
    queueAngleDeg: 30,
    queueDistance: 1.5,
    feelerBase: 0.6,
    feelerPerSpeed: 0.4,
    feelerSideDeg: 35,
    feelerSideScale: 0.7,
    feelerProbeRadius: 0.05,
    coneFadeDeg: 30,
    blockedRatio: 0.25,
    blockedMinIntent: 1e-3,
    replanAfter: 0.6,
    rescueAfter: 2.5,
    replanPenalty: 4,
    collisionSubstep: 0.12,
});

export const AGENT_HASH_CELL = 4;

// ---------------------------------------------------------------- scheduler

// AI LOD tiers (AI_TIERS) and per-frame budgets (AI_BUDGETS) come from config/enemies.js.
export const TIER_PERIOD = AI_TIER_PERIOD; // tier re-evaluation period (s), phased per agent
