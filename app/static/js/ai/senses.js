// Senses: vision factor, awareness meter with levels and hysteresis, hearing
// reaction and memory (doc 03, 7.1–7.4). Pure module, no allocations per tick.

import { DEFAULT_SENSES, HEARING, PERCEPTION_DEFAULTS as P } from "./defaults.js";
import { DEG, TWO_PI, clamp, headingTowards, nextRandom, smoothstep, wrapAngle } from "./math.js";

export const AWARENESS = Object.freeze({ CALM: 0, SUSPICIOUS: 1, ALERT: 2, COMBAT: 3 });
export const AWARENESS_NAMES = Object.freeze(["calm", "suspicious", "alert", "combat"]);

/** hearEvent() result codes. */
export const HEAR_RESULT = Object.freeze({ NONE: 0, HEARD: 1, ALERT: 2, GLOBAL_ALARM: 3 });

/** Senses profile with defaults (visionRange, fovDeg, peripheralDeg, sightGain, …). */
export function createSenses(overrides = {}) {
    return { ...DEFAULT_SENSES, ...overrides };
}

/** Perception state of one agent (the awareness meter). */
export function createPerception() {
    return {
        awareness: 0,
        level: AWARENESS.CALM,
        inCombat: false,
        lastSeenAt: -Infinity, // last confirmed visual contact (awareness = 1)
        lastStimulusAt: -Infinity,
        lastVisionAt: -Infinity,
        losClear: false,
        lastVisibility: 0,
        floor: 0,
        floorUntil: -Infinity,
    };
}

/**
 * Agent memory. Optional parts carry `valid` flags instead of null so the
 * objects are reused (no allocations while remembering).
 * visitedAt[room] = time the room was searched (doc: bitset of the last 60 s).
 */
export function createMemory(roomCount = 0) {
    return {
        lkp: { valid: false, x: 0, z: 0, t: -Infinity, node: -1 },
        lkpVel: { x: 0, z: 0 },
        heard: { valid: false, x: 0, z: 0, kind: "", t: -Infinity, node: -1 },
        visitedAt: new Float32Array(roomCount).fill(-Infinity),
        lastSeenAt: -Infinity,
        lastHeardAt: -Infinity,
        lastDamagedAt: -Infinity,
        damagedFrom: { valid: false, x: 0, z: 0 },
    };
}

export function markVisited(memory, room, now) {
    if (room >= 0 && room < memory.visitedAt.length) memory.visitedAt[room] = now;
}

export function wasVisited(memory, room, now, seconds = P.visitedWindow) {
    if (room < 0 || room >= memory.visitedAt.length) return false;
    return now - memory.visitedAt[room] <= seconds;
}

/** Stores a sighting: last known position, velocity and time. */
export function rememberSighting(memory, px, pz, vx, vz, node, now) {
    memory.lkp.valid = true;
    memory.lkp.x = px;
    memory.lkp.z = pz;
    memory.lkp.t = now;
    memory.lkp.node = node;
    memory.lkpVel.x = vx;
    memory.lkpVel.z = vz;
    memory.lastSeenAt = now;
}

// ------------------------------------------------------------------ vision

/** Signed angle between the view direction (heading + headYaw) and the target. */
export function viewDelta(ax, az, heading, headYaw, px, pz) {
    return wrapAngle(headingTowards(px - ax, pz - az) - (heading + headYaw));
}

/** 1 inside the cone, 0.35 in the periphery, 0 behind. */
export function angleFactor(delta, senses) {
    const fov = senses.fovDeg ?? DEFAULT_SENSES.fovDeg;
    if (fov >= 360) return 1;
    const half = (fov * DEG) / 2;
    const angle = Math.abs(delta);
    if (angle <= half) return 1;
    if (angle <= half + (senses.peripheralDeg ?? P.peripheralDeg) * DEG) return P.peripheralFactor;
    return 0;
}

/** 1 − smoothstep(0.35 R, R, d); 0 beyond R. */
export function distanceFactor(distance, visionRange) {
    if (distance > visionRange) return 0;
    return 1 - smoothstep(P.rangeFadeStart * visionRange, visionRange, distance);
}

/** 0.35 + 0.65 × roomLight (1 when the type ignores darkness or the player is lit). */
export function lightFactor(roomLight, senses, playerLit = false) {
    if (senses.ignoresDarkness || playerLit) return 1;
    return P.lightBase + P.lightRange * clamp(roomLight, 0, 1);
}

/** 0.6 + 0.4 × clamp(|v| / 4, 0, 1). */
export function motionFactor(playerSpeed) {
    return P.motionBase + P.motionRange * clamp(playerSpeed / P.motionSpeedRef, 0, 1);
}

/**
 * Creates a reusable sight query. Fill the inputs, call evaluateSight(), then
 * (with a granted ray) applyVision().
 */
export function createSightQuery(senses = DEFAULT_SENSES) {
    return {
        // inputs
        ax: 0,
        az: 0,
        heading: 0,
        headYaw: 0, // vision always uses heading + headYaw, never the mesh rotation
        px: 0,
        pz: 0,
        playerSpeed: 0,
        firing: false,
        roomLight: 1,
        playerLit: false,
        boss: false,
        senses,
        // outputs
        distance: 0,
        delta: 0,
        visibility: 0,
        instant: false,
    };
}

/**
 * visibility = range × angle × light × motion × flash (doc 03, 7.2). Pure and
 * cheap; does not test line of sight.
 */
export function visibilityOf(query) {
    const senses = query.senses;
    const dx = query.px - query.ax;
    const dz = query.pz - query.az;
    const distance = Math.sqrt(dx * dx + dz * dz);
    const range = senses.visionRange ?? DEFAULT_SENSES.visionRange;
    if (distance > range) return 0;
    const delta = wrapAngle(headingTowards(dx, dz) - (query.heading + (query.headYaw ?? 0)));
    const angle = angleFactor(delta, senses);
    if (angle === 0) return 0;
    return (
        distanceFactor(distance, range) *
        angle *
        lightFactor(query.roomLight ?? 1, senses, query.playerLit) *
        motionFactor(query.playerSpeed ?? 0) *
        (query.firing ? P.flashMultiplier : 1)
    );
}

/**
 * Fills distance, delta, visibility and instant (point-blank reveal candidate)
 * and returns whether a line-of-sight ray is worth spending. `hops` is
 * roomHops[agentRoom][playerRoom] (pass 0 when unknown).
 */
export function evaluateSight(query, hops = 0) {
    const senses = query.senses;
    const dx = query.px - query.ax;
    const dz = query.pz - query.az;
    query.distance = Math.sqrt(dx * dx + dz * dz);
    query.delta = wrapAngle(headingTowards(dx, dz) - (query.heading + (query.headYaw ?? 0)));
    query.visibility = visibilityOf(query);
    const instantRange = senses.instantRange ?? (query.boss ? P.instantRangeBoss : P.instantRange);
    query.instant = query.distance <= instantRange && Math.abs(query.delta) <= P.instantMaxAngleDeg * DEG;
    const maxHops = senses.visionHops ?? P.visionHops;
    if (hops > maxHops) return false;
    return query.visibility > 0 || query.instant;
}

/**
 * Applies the result of a line-of-sight ray (doc 03, 7.2).
 * awareness += visibility × sightGain × dt; point-blank reveal sets it to 1.
 * Returns true on confirmed visual contact (awareness reached 1 while seeing).
 * opts: { enabled = true, grace = false }.
 */
export function applyVision(perception, query, losClear, dtSinceCheck, now, opts = null) {
    perception.losClear = losClear;
    perception.lastVisionAt = now;
    const enabled = opts?.enabled ?? true;
    const grace = opts?.grace ?? false;
    if (!enabled || !losClear || (query.visibility <= 0 && !query.instant)) {
        perception.lastVisibility = 0;
        return false;
    }
    perception.lastVisibility = query.visibility;
    perception.lastStimulusAt = now;
    if (query.instant) {
        perception.awareness = 1;
    } else {
        const gain = query.senses.sightGain ?? DEFAULT_SENSES.sightGain;
        perception.awareness = Math.min(1, perception.awareness + query.visibility * gain * Math.max(0, dtSinceCheck));
    }
    if (grace) {
        perception.awareness = Math.min(perception.awareness, P.graceCap);
        return false;
    }
    if (perception.awareness >= 1 - 1e-9) {
        perception.awareness = 1;
        perception.lastSeenAt = now;
        return true;
    }
    return false;
}

/** Awareness level with hysteresis (a level drops only below threshold − 0.05). */
export function awarenessLevel(awareness, previousLevel = AWARENESS.CALM, combat = false) {
    if (combat) return AWARENESS.COMBAT;
    let level = AWARENESS.CALM;
    if (awareness >= P.alert) level = AWARENESS.ALERT;
    else if (awareness >= P.suspicious) level = AWARENESS.SUSPICIOUS;
    if (previousLevel >= AWARENESS.ALERT && level < AWARENESS.ALERT && awareness >= P.alert - P.hysteresis) {
        level = AWARENESS.ALERT;
    }
    if (previousLevel >= AWARENESS.SUSPICIOUS && level < AWARENESS.SUSPICIOUS && awareness >= P.suspicious - P.hysteresis) {
        level = AWARENESS.SUSPICIOUS;
    }
    return level;
}

/** Holds awareness at ≥ value until now + seconds (e.g. after a search: 0.15 for 30 s). */
export function setAwarenessFloor(perception, value, seconds, now) {
    perception.floor = value;
    perception.floorUntil = now + seconds;
    if (perception.awareness < value) perception.awareness = value;
}

/**
 * Per brain tick: combat hold, decay without stimulus (CALM 0.08/s, else
 * 0.05/s), floors, grace cap and level. Leaving combat sets a 0.4 floor for 20 s.
 * opts: { grace = false, loseSightSeconds }. Returns the level.
 */
export function updateAwareness(perception, dt, now, opts = null) {
    const loseSight = opts?.loseSightSeconds ?? P.loseSightSeconds;
    const combat = now - perception.lastSeenAt <= loseSight;
    if (combat) {
        perception.awareness = 1;
    } else {
        if (perception.inCombat) {
            perception.floor = Math.max(perception.floorUntil > now ? perception.floor : 0, P.combatFloor);
            perception.floorUntil = now + P.combatFloorSeconds;
        }
        if (now - perception.lastStimulusAt > P.stimulusHold) {
            const rate = perception.level === AWARENESS.CALM ? P.decayCalm : P.decayAlert;
            perception.awareness -= rate * Math.max(0, dt);
        }
        const floor = now < perception.floorUntil ? perception.floor : 0;
        if (perception.awareness < floor) perception.awareness = floor;
        if (perception.awareness < 0) perception.awareness = 0;
    }
    perception.inCombat = combat;
    if (opts?.grace) perception.awareness = Math.min(perception.awareness, P.graceCap);
    perception.level = awarenessLevel(perception.awareness, perception.level, combat && !opts?.grace);
    return perception.level;
}

// ------------------------------------------------------------------ hearing

/**
 * Reaction to a heard sound (doc 03, 7.3). `record` is a hearing record
 * (kind, x, z, radius, loudness, isSignal, hasExact, exactX, exactZ, exactNode).
 * awareness = max(awareness, min(0.95, I × (0.6 + 0.9 × loudness) × gainMult)).
 * Hearing alone never reaches COMBAT; pack_call / shriek_alarm with an exact
 * position sets ALERT and a shared LKP. The heard point gets an error of
 * (1 − I) × 6 m from `rng` and is projected on the nearest node when a graph is given.
 * opts: { rng (required unless exact), graph, gainMult = 1, enabled = true, grace = false }.
 */
export function hearEvent(perception, memory, intensity, record, now, opts) {
    if (opts?.enabled === false) return HEAR_RESULT.NONE;
    const grace = opts?.grace ?? false;
    const heard = memory.heard;
    const previousKind = heard.valid ? heard.kind : "";
    const previousAt = memory.lastHeardAt ?? -Infinity;
    memory.lastHeardAt = now;
    perception.lastStimulusAt = now;

    if (record.radius >= HEARING.globalAlarmRadius) {
        perception.awareness = Math.max(perception.awareness, P.alert);
        if (grace) perception.awareness = Math.min(perception.awareness, P.graceCap);
        heard.valid = true;
        heard.x = record.x;
        heard.z = record.z;
        heard.kind = record.kind;
        heard.t = now;
        heard.node = -1;
        return HEAR_RESULT.GLOBAL_ALARM;
    }

    if (record.isSignal && record.hasExact && (record.kind === "pack_call" || record.kind === "shriek_alarm")) {
        perception.awareness = Math.max(perception.awareness, P.alert);
        if (grace) perception.awareness = Math.min(perception.awareness, P.graceCap);
        memory.lkp.valid = true;
        memory.lkp.x = record.exactX;
        memory.lkp.z = record.exactZ;
        memory.lkp.t = now;
        memory.lkp.node = record.exactNode ?? -1;
        heard.valid = true;
        heard.x = record.exactX;
        heard.z = record.exactZ;
        heard.kind = record.kind;
        heard.t = now;
        heard.node = record.exactNode ?? -1;
        return HEAR_RESULT.ALERT;
    }

    const loudness = record.loudness ?? 1;
    const gain = intensity * (HEARING.baseGain + HEARING.loudnessGain * loudness) * (opts?.gainMult ?? 1);
    let level = Math.max(perception.awareness, gain);
    // C4: the same sound again soon (sustained fire) builds up on top of the max
    if (gain >= HEARING.repeatMinGain && previousKind === record.kind && now - previousAt <= HEARING.repeatWindow) {
        level += gain * HEARING.repeatGain;
    }
    perception.awareness = Math.max(perception.awareness, Math.min(HEARING.awarenessCap, level));
    if (grace) perception.awareness = Math.min(perception.awareness, P.graceCap);

    const rng = opts?.rng;
    const error = (1 - clamp(intensity, 0, 1)) * HEARING.positionErrorMax;
    const angle = nextRandom(rng) * TWO_PI;
    const magnitude = error * Math.sqrt(nextRandom(rng));
    let hx = record.x + Math.sin(angle) * magnitude;
    let hz = record.z + Math.cos(angle) * magnitude;
    let node = -1;
    const graph = opts?.graph;
    if (graph) {
        if (graph.floorAt(hx, hz)) {
            // On open floor (v7 walk grid): the listener goes to the very spot, not to a graph
            // node a few metres off that may lie behind a shelf (hotfix AI-2).
            node = graph.nodeAt(hx, hz);
        } else {
            node = graph.nearestNode(hx, hz);
            if (node >= 0) {
                hx = graph.x[node];
                hz = graph.z[node];
            }
        }
    }
    heard.valid = true;
    heard.x = hx;
    heard.z = hz;
    heard.kind = record.kind;
    heard.t = now;
    heard.node = node;
    return HEAR_RESULT.HEARD;
}

/**
 * Proximity sense (hotfix AI-2): the player a few metres away in the same space is noticed
 * without a line of sight (breathing, steps on the grating): awareness rises by
 * presenceGain × strength per second up to the hearing cap (never COMBAT by itself) and the
 * player's position becomes the heard stimulus (refreshed every presenceRefresh s). An agent
 * that lost sight less than loseSightSeconds ago keeps its last known position on the player.
 * strength = 1 − d / presenceRange (0 = out of range or a wall between).
 * opts: { enabled = true, grace = false, scale = 1, loseSightSeconds }. Returns true when sensed.
 */
export function sensePresence(perception, memory, strength, dt, now, px, pz, node, opts = null) {
    if (!(strength > 0) || opts?.enabled === false) return false;
    perception.lastStimulusAt = now;
    if (perception.awareness < HEARING.awarenessCap) {
        const gain = P.presenceGain * Math.min(1, strength) * (opts?.scale ?? 1) * Math.max(0, dt);
        perception.awareness = Math.min(HEARING.awarenessCap, perception.awareness + gain);
    }
    if (opts?.grace) {
        perception.awareness = Math.min(perception.awareness, P.graceCap);
        return true;
    }
    if (perception.awareness < P.suspicious) return true;
    const heard = memory.heard;
    if (!heard.valid || heard.kind !== "presence" || now - heard.t >= P.presenceRefresh) {
        heard.valid = true;
        heard.x = px;
        heard.z = pz;
        heard.kind = "presence";
        heard.t = now;
        heard.node = node;
        memory.lastHeardAt = now;
        const loseSight = opts?.loseSightSeconds ?? P.loseSightSeconds;
        if (memory.lkp.valid && now - perception.lastSeenAt <= loseSight) {
            // still on its heels: the chase goes for where the player is, not where it was seen
            memory.lkp.x = px;
            memory.lkp.z = pz;
            memory.lkp.t = now;
            memory.lkp.node = node;
            memory.lkpVel.x = 0;
            memory.lkpVel.z = 0;
        }
    }
    return true;
}

/**
 * Hit by the player: awareness ≥ 0.9 and damagedFrom = shooter position with a
 * 2 m error. The enemy knows the direction but still has to look.
 */
export function onDamaged(perception, memory, fromX, fromZ, now, rng, opts = null) {
    if (opts?.enabled === false) return;
    perception.awareness = Math.max(perception.awareness, P.damageAwareness);
    if (opts?.grace) perception.awareness = Math.min(perception.awareness, P.graceCap);
    perception.lastStimulusAt = now;
    const angle = nextRandom(rng) * TWO_PI;
    const magnitude = P.damageError * Math.sqrt(nextRandom(rng));
    memory.damagedFrom.valid = true;
    memory.damagedFrom.x = fromX + Math.sin(angle) * magnitude;
    memory.damagedFrom.z = fromZ + Math.cos(angle) * magnitude;
    memory.lastDamagedAt = now;
}
