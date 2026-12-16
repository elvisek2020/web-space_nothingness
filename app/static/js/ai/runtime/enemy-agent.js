// [C] EnemyAgent (doc 03, 3.2): the EnemyRecord the rest of the game reads (doc 05,
// 4.7: id, type, definition, elite, group, hp, maxHp, radius, dead, aiState, …)
// plus the v7 brain, senses, memory, locomotion and scheduling fields. C1 keeps the
// legacy combat fields (attackTimer, hitTimer, burn*, *Multiplier, summons, jump)
// so the legacy combat, ceiling stalker and effect code keeps working.
import { DEFAULT_SENSES, ENEMY_TYPES, HEARING_RANGE_UNIT } from "../../config/enemies.js";
import { createAttackSlot, resolveAttacks } from "../attacks.js";
import { createBrainAgent, createBrainProfile } from "../brain.js";
import { sizeClassForRadius, sizeClassIndex } from "../defaults.js";

const combatDefinitions = new Map();
const attackTables = new WeakMap();

/**
 * Definition the v7 runtime uses (C3): ENEMY_TYPES[type] with its `v7` balance overrides
 * (doc 03, 12.1–12.2: hp, speed = run, radius, attacks, labels); `brain`, `loco` and
 * `senses` merge one level deep. Cached and frozen per type; legacy code keeps reading
 * ENEMY_TYPES directly, so the legacy game keeps its numbers.
 */
export function combatDefinition(type) {
    let definition = combatDefinitions.get(type);
    if (definition) return definition;
    const base = ENEMY_TYPES[type];
    if (!base) return null;
    const v7 = base.v7 ?? {};
    definition = Object.freeze({
        ...base,
        ...v7,
        brain: { ...(base.brain ?? {}), ...(v7.brain ?? {}) },
        loco: { ...(base.loco ?? {}), ...(v7.loco ?? {}) },
        senses: { ...(base.senses ?? {}), ...(v7.senses ?? {}) },
        type,
    });
    combatDefinitions.set(type, definition);
    return definition;
}

/** Resolved attack table of a (combat) definition, shared by every agent of the type. */
export function attacksOf(definition, profile = null) {
    let table = attackTables.get(definition);
    if (!table) {
        table = Object.freeze(resolveAttacks(definition, profile));
        attackTables.set(definition, table);
    }
    return table;
}
import { createSenses, createSightQuery } from "../senses.js";
import { createLocomotion, createLocomotionProfile } from "../steering.js";
import { PathFollower } from "../path-follow.js";

/** Family of a type (ENEMY_TYPES[type].family; legacy fallback by flags). */
export function familyOf(definition) {
    if (definition.family) return definition.family;
    if (definition.ceilingStalker) return "stalker";
    if (definition.boss) return "boss";
    if (definition.ranged) return "spitter";
    return "crawler";
}

/** Senses profile: DEFAULT_SENSES ← legacy vision/hearing fields ← ENEMY_TYPES[type].senses. */
export function sensesFor(definition) {
    return createSenses({
        visionRange: definition.visionRange ?? definition.detectionRange ?? DEFAULT_SENSES.visionRange,
        fovDeg: definition.visionAngleDeg ?? DEFAULT_SENSES.fovDeg,
        hearingMult: (definition.hearingRange ?? HEARING_RANGE_UNIT) / HEARING_RANGE_UNIT,
        instantRange: definition.boss ? 5 : DEFAULT_SENSES.instantRange,
        ...(definition.senses ?? {}),
    });
}

/** Locomotion profile: run = legacy speed × elite multiplier; the rest from ENEMY_TYPES[type].loco. */
export function locomotionFor(definition, speedMultiplier = 1) {
    const loco = definition.loco ?? {};
    const run = definition.speed * speedMultiplier;
    return createLocomotionProfile({
        ...loco,
        walk: Math.min((loco.walk ?? definition.speed * 0.6) * speedMultiplier, run),
        run,
        accel: loco.accel ?? 12,
        decel: loco.decel ?? loco.accel ?? 12,
    });
}

/** Brain profile: family table ← ENEMY_TYPES[type].brain (boss flag from the definition). */
export function brainProfileFor(definition) {
    const family = familyOf(definition);
    const overrides = { ...(definition.brain ?? {}) };
    if (definition.boss) overrides.boss = true;
    if (definition.ranged && !overrides.attackKind) overrides.attackKind = "ranged";
    return createBrainProfile(family, overrides);
}

/**
 * Creates the agent record. `legacy` carries the legacy combat fields (built by the
 * manager exactly like the legacy spawn); `group` is the model root (three.js).
 * @param {object} options { id, type, definition, elite, group, rng, roomCount, legacy }
 */
export function createEnemyAgent({ id, type, definition, elite, group, rng, roomCount, legacy }) {
    const family = familyOf(definition);
    const senses = sensesFor(definition);
    const radius = definition.radius;
    const profile = brainProfileFor(definition);
    const base = createBrainAgent({
        id,
        x: group.position.x,
        z: group.position.z,
        heading: group.rotation.y,
        hp: legacy.hp,
        maxHp: legacy.maxHp,
        radius,
        sizeClass: definition.sizeClass !== undefined ? sizeClassIndex(definition.sizeClass) : sizeClassForRadius(radius),
        family,
        profile,
        senses,
        rng,
        roomCount,
    });
    // One object literal (spread + named fields), never Object.assign: V8 turns an object that
    // gets this many properties through keyed stores into a dictionary, and every double written
    // to a dictionary-mode object (speed, heading, timers… each frame) allocates a HeapNumber
    // (PERF-4). Same precedence as before: base < legacy < the fields below.
    const agent = {
        ...base,
        ...legacy,
        id,
        type,
        definition,
        elite,
        group,
        radius,
        family,
        // brain reads pos.x / pos.z: the live model position
        pos: group.position,
        locoProfile: locomotionFor(definition, legacy.speedMultiplier ?? 1),
        loco: createLocomotion(group.position.x, group.position.z, group.rotation.y),
        follower: new PathFollower(),
        sight: createSightQuery(senses),
        navClass: 0,
        navNode: -1,
        distToNode: 0,
        nodeX: Infinity,
        nodeZ: Infinity,
        pathGoal: -1,
        pathReady: false,
        pathDirect: false,
        routeRef: null,
        routeLen: 0,
        flowNode: -1,
        flowAge: 0,
        // chase around props on the walk grid (hotfix AI-2) and the nearest reachable node of a
        // body that cannot get to the player (AI-3)
        flowGrid: false,
        flowPartial: false,
        flowGoalX: 0,
        flowGoalZ: 0,
        gridRetryAt: 0,
        approachNode: -1,
        approachFor: -1,
        approachAt: 0,
        // plan of a chaser without a graph path to the player (enemy-manager OFF: 0 = none), and
        // whether it already stands as close as it gets for the player's node
        offMode: 0,
        offHeld: false,
        // MOVE.DIRECT: the next look along the straight line (enemy-manager DIRECT_CHECK), and
        // whether the running detour follows a walk-grid route in the follower
        directCheckAt: 0,
        detourGrid: false,
        // a boss that started its fight never gives the player up (AI-3)
        relentless: false,
        locoAccum: 0,
        animClock: 0,
        headYaw: 0,
        vx: 0,
        vz: 0,
        speed: 0,
        inVent: false,
        countsForClear: definition.countsForClear !== false,
        legacyStalker: Boolean(definition.ceilingStalker),
        static: Boolean(definition.static),
        // C3: telegraphed attacks (ai/attacks.js) and their bookkeeping
        attackDefs: attacksOf(definition, profile),
        attackSlot: createAttackSlot(),
        cooldowns: {},
        strikes: 0, // strikes since the last retreat (eel hit and run)
        damageTaken: 0, // HP lost since the last retreat
        stepAccum: 0,
        voiceAt: 0,
        vulnerableUntil: -Infinity, // ram stunned after hitting a wall: × 2 from every side
        spawnX: group.position.x,
        spawnZ: group.position.z,
        maxDisplacement: 0,
        heardAt: -Infinity,
        heardX: 0,
        heardZ: 0,
        // scheduler inputs (ai/scheduler.js)
        schedDistance: Infinity,
        schedCombat: false,
        schedOnScreen: false,
        wantsLos: false,
        // --- Fields other code writes later, declared here so that EVERY agent keeps ONE
        // hidden class for its whole life (PERF-4). A property added later (first plan of the
        // scheduler, first vent trip, first attack, first hit …) gives the agent a new hidden
        // class; with more than four of them the property accesses of the per-frame AI code
        // turn megamorphic and every read of a number field allocates a HeapNumber
        // (≈ 1.4 MB/s in combat). Defaults read exactly like a missing property where the code
        // tests for it (undefined / null); tests/unit/ai-runtime.test.js guards the key list.
        // scheduler state (initSchedule on the first plan: nextTierAt === undefined)
        schedPhase: 0,
        tier: 0,
        nextTierAt: undefined,
        nextBrainAt: 0,
        lastBrainAt: 0,
        nextLosAt: 0,
        lastLosAt: 0,
        animAccum: 0,
        brainDue: false,
        brainDt: 0,
        losGranted: false,
        losDt: 0,
        locoDue: false,
        locoDt: 0,
        locoAbstract: false,
        animDue: false,
        animDt: 0,
        // vents (ai/runtime/vents.js)
        vent: null,
        ventPlan: null,
        ventHidden: false,
        ventLurk: null,
        ventForced: false,
        ventCooldownUntil: 0,
        ventFromX: 0,
        ventFromY: 0,
        ventFromZ: 0,
        ventEntry: undefined,
        ventExit: undefined,
        ventCrawlAt: 0,
        ventDropX: undefined,
        ventDropZ: undefined,
        ventLegKey: undefined,
        _ventPlanBuffer: undefined,
        // combat and effects
        _windupBase: undefined,
        _windupLoco: undefined,
        lastDamageSource: undefined,
        lastFlashStrength: undefined,
        swarmMoving: undefined,
        enrageApplied: false,
        silentDeath: false,
        _removed: false,
        _announced: false,
        // voices (throttle per event, the next idle sound)
        voiceGates: null,
        idleVoiceAt: 0,
        // ceiling stalker cycle and its hunt (GAME-3)
        jumpTarget: null,
        returnStartY: undefined,
        huntUntil: -Infinity,
        huntBest: Infinity,
        huntBestAt: 0,
    };
    agent.timers.attack = legacy.attackTimer ?? 0;
    return agent;
}
