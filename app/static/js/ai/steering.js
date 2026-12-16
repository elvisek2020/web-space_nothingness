// Kinematic locomotion: limited acceleration and turn rate, movement cone,
// separation, queueing in narrow passages, wall feelers and block detection
// (doc 03, 5.4 and 6.1). Pure module: collision moves are done by the caller.

import { STEERING } from "./defaults.js";
import { DEG, clamp, goldenPhase, headingTowards, len2, lerp, wrapAngle } from "./math.js";

export const BLOCK = Object.freeze({ NONE: 0, REPLAN: 1, RESCUE: 2 });

/** Locomotion profile defaults (crawler-like); ENEMY_TYPES[type].loco overrides. */
export const DEFAULT_LOCOMOTION = Object.freeze({
    walk: 1.4,
    run: 5.2,
    accel: 16,
    decel: 16,
    turnRate: 9,
    turnRateAtRun: 4.5,
    moveConeDeg: 35,
    strafe: 0,
});

export function createLocomotionProfile(overrides = {}) {
    return { ...DEFAULT_LOCOMOTION, ...overrides };
}

/** Mutable locomotion state of one agent. vx/vz = actual velocity after the last move. */
export function createLocomotion(x = 0, z = 0, heading = 0) {
    return { x, z, vx: 0, vz: 0, heading, blocked: 0 };
}

// PERF-4: the per-frame callers (the v7 runtime) pass their numbers in reused input
// objects (create*Input) to the *From variants: a double handed to a function that V8 does
// not inline is boxed into a new HeapNumber, a double field of a plain object is not. The
// positional functions stay for tests and tools and run the same code.

/** Input of composeDesiredFrom (one reusable object per caller). */
export function createDesiredInput() {
    return { seekX: 0, seekZ: 0, speed: 0, sepX: 0, sepZ: 0, feelX: 0, feelZ: 0, slotX: 0, slotZ: 0 };
}

const DESIRED_IN = createDesiredInput();

/**
 * desired = seekDir × gaitSpeed + separation × 1.2 + feelers × 1.5 + slot,
 * clipped to gaitSpeed. (seekX, seekZ) is a direction (any length).
 */
export function composeDesired(out, seekX, seekZ, gaitSpeed, sepX = 0, sepZ = 0, feelX = 0, feelZ = 0, slotX = 0, slotZ = 0) {
    const input = DESIRED_IN;
    input.seekX = seekX;
    input.seekZ = seekZ;
    input.speed = gaitSpeed;
    input.sepX = sepX;
    input.sepZ = sepZ;
    input.feelX = feelX;
    input.feelZ = feelZ;
    input.slotX = slotX;
    input.slotZ = slotZ;
    return composeDesiredFrom(out, input);
}

/** composeDesired with the numbers in `input` (createDesiredInput), no allocation. */
export function composeDesiredFrom(out, input) {
    const seekX = input.seekX;
    const seekZ = input.seekZ;
    const gaitSpeed = input.speed;
    const seekLength = Math.sqrt(seekX * seekX + seekZ * seekZ);
    let x = seekLength > 1e-9 ? (seekX / seekLength) * gaitSpeed : 0;
    let z = seekLength > 1e-9 ? (seekZ / seekLength) * gaitSpeed : 0;
    x += input.sepX * STEERING.separationWeight + input.feelX * STEERING.feelerWeight + input.slotX;
    z += input.sepZ * STEERING.separationWeight + input.feelZ * STEERING.feelerWeight + input.slotZ;
    const length = Math.sqrt(x * x + z * z);
    if (length > gaitSpeed && length > 1e-9) {
        x *= gaitSpeed / length;
        z *= gaitSpeed / length;
    }
    out.x = x;
    out.z = z;
    return out;
}

/** Effective turn rate: lerp(turnRate, turnRateAtRun, |v| / run). */
export function effectiveTurnRate(profile, speed) {
    const run = profile.run || profile.walk || 1;
    return lerp(profile.turnRate, profile.turnRateAtRun ?? profile.turnRate, clamp(speed / run, 0, 1));
}

/**
 * One steering step (doc 03, 6.1): turns the heading towards the desired
 * direction (or lookHeading when finite), damps movement outside the move
 * cone (turn first, then go), applies the accel / decel limit. Updates
 * loco.heading and loco.vx / vz (intended velocity for this step).
 */
export function steerStep(loco, desiredX, desiredZ, profile, dt, lookHeading = NaN) {
    const input = STEER_IN;
    input.desiredX = desiredX;
    input.desiredZ = desiredZ;
    input.dt = dt;
    input.lookHeading = lookHeading;
    return steerStepFrom(loco, input, profile);
}

/** Input of steerStepFrom / afterMoveFrom (one reusable object per caller). */
export function createSteerInput() {
    return { desiredX: 0, desiredZ: 0, dt: 0, lookHeading: NaN };
}

const STEER_IN = createSteerInput();

/** steerStep with { desiredX, desiredZ, dt, lookHeading } in `input`, no allocation. */
export function steerStepFrom(loco, input, profile) {
    const desiredX = input.desiredX;
    const desiredZ = input.desiredZ;
    const dt = input.dt;
    const lookHeading = input.lookHeading;
    const desiredSpeed = Math.sqrt(desiredX * desiredX + desiredZ * desiredZ);
    const speed = Math.sqrt(loco.vx * loco.vx + loco.vz * loco.vz);
    let targetHeading = loco.heading;
    if (Number.isFinite(lookHeading)) targetHeading = lookHeading;
    else if (desiredSpeed > 1e-6) targetHeading = Math.atan2(desiredX, desiredZ);

    // effectiveTurnRate inlined: lerp(turnRate, turnRateAtRun, clamp(speed / run))
    const run = profile.run || profile.walk || 1;
    const ratio = speed / run;
    const runShare = ratio < 0 ? 0 : ratio > 1 ? 1 : ratio;
    const turnRate = profile.turnRate;
    const maxTurn = (turnRate + ((profile.turnRateAtRun ?? turnRate) - turnRate) * runShare) * dt;
    const wanted0 = wrapAngle(targetHeading - loco.heading);
    const turn = wanted0 < -maxTurn ? -maxTurn : wanted0 > maxTurn ? maxTurn : wanted0;
    loco.heading = wrapAngle(loco.heading + turn);

    let dx = desiredX;
    let dz = desiredZ;
    if (desiredSpeed > 1e-6) {
        const off = Math.abs(wrapAngle(Math.atan2(desiredX, desiredZ) - loco.heading));
        const cone = (profile.moveConeDeg ?? 180) * DEG;
        if (off > cone) {
            const scale = Math.max(0, 1 - (off - cone) / (STEERING.coneFadeDeg * DEG));
            const strafe = profile.strafe ?? 0;
            if (strafe > 0) {
                // Forward part fades like the cone; a sideways step up to `strafe` stays.
                const fx = Math.sin(loco.heading);
                const fz = Math.cos(loco.heading);
                const forward = dx * fx + dz * fz;
                const lateral = dx * fz - dz * fx;
                const keptForward = Math.max(0, forward) * scale;
                const keptLateral = clamp(lateral, -strafe, strafe);
                dx = fx * keptForward + fz * keptLateral;
                dz = fz * keptForward - fx * keptLateral;
            } else {
                dx *= scale;
                dz *= scale;
            }
        }
    }

    const wanted = Math.sqrt(dx * dx + dz * dz);
    const limit = (wanted >= speed ? profile.accel : profile.decel ?? profile.accel) * dt;
    let ddx = dx - loco.vx;
    let ddz = dz - loco.vz;
    const change = Math.sqrt(ddx * ddx + ddz * ddz);
    if (change > limit && change > 1e-12) {
        ddx *= limit / change;
        ddz *= limit / change;
    }
    loco.vx += ddx;
    loco.vz += ddz;
    return loco;
}

/**
 * Block detection (doc 03, 5.4): actual move < 25 % of the intended one adds
 * dt to state.blocked. Returns BLOCK.REPLAN once when crossing 0.6 s and
 * BLOCK.RESCUE once when crossing 2.5 s. Free movement resets the timer.
 */
export function updateBlocked(state, intended, actual, dt) {
    if (intended <= STEERING.blockedMinIntent) return BLOCK.NONE;
    if (actual < STEERING.blockedRatio * intended) {
        const before = state.blocked;
        state.blocked += dt;
        if (before < STEERING.rescueAfter && state.blocked >= STEERING.rescueAfter) return BLOCK.RESCUE;
        if (before < STEERING.replanAfter && state.blocked >= STEERING.replanAfter) return BLOCK.REPLAN;
        return BLOCK.NONE;
    }
    state.blocked = 0;
    return BLOCK.NONE;
}

/**
 * After the caller moved the agent by collision (intended delta = v × dt):
 * stores the new position, sets v to the actual velocity (slides along walls)
 * and runs block detection. Returns a BLOCK code.
 */
export function afterMove(loco, newX, newZ, dt) {
    const moved = MOVED_IN;
    moved.x = newX;
    moved.z = newZ;
    STEER_IN.dt = dt;
    return afterMoveFrom(loco, moved, STEER_IN);
}

const MOVED_IN = { x: 0, z: 0 };

/** afterMove with the new position in `moved` ({ x, z }, e.g. moveCircle's out) and input.dt. */
export function afterMoveFrom(loco, moved, input) {
    const dt = input.dt;
    const newX = moved.x;
    const newZ = moved.z;
    const intended = Math.sqrt(loco.vx * loco.vx + loco.vz * loco.vz) * dt;
    const mx = newX - loco.x;
    const mz = newZ - loco.z;
    const actual = Math.sqrt(mx * mx + mz * mz);
    loco.x = newX;
    loco.z = newZ;
    if (dt > 0) {
        loco.vx = mx / dt;
        loco.vz = mz / dt;
    }
    // updateBlocked inlined (same thresholds)
    if (intended <= STEERING.blockedMinIntent) return BLOCK.NONE;
    if (actual < STEERING.blockedRatio * intended) {
        const before = loco.blocked;
        loco.blocked += dt;
        if (before < STEERING.rescueAfter && loco.blocked >= STEERING.rescueAfter) return BLOCK.RESCUE;
        if (before < STEERING.replanAfter && loco.blocked >= STEERING.replanAfter) return BLOCK.REPLAN;
        return BLOCK.NONE;
    }
    loco.blocked = 0;
    return BLOCK.NONE;
}

/**
 * Separation from neighbours (doc 03, 6.1): for each neighbour closer than
 * minD = (r1 + r2) × 1.05 adds (minD − d) / minD away from it. Positions and
 * radii are arrays indexed by agent id (the ids stored in `hash`).
 */
export function separationForce(id, x, z, radius, hash, xs, zs, radii, maxRadius, out, ids) {
    const input = SEP_IN;
    input.id = id;
    input.x = x;
    input.z = z;
    input.radius = radius;
    input.maxRadius = maxRadius;
    return separationForceFrom(input, hash, xs, zs, radii, out, ids);
}

/** Input of separationForceFrom (one reusable object per caller). */
export function createSeparationInput() {
    return { id: -1, x: 0, z: 0, radius: 0, maxRadius: 0, range: 0 };
}

const SEP_IN = createSeparationInput();

/** separationForce with { id, x, z, radius, maxRadius } in `input`, no allocation. */
export function separationForceFrom(input, hash, xs, zs, radii, out, ids) {
    const id = input.id;
    const x = input.x;
    const z = input.z;
    const radius = input.radius;
    input.range = (radius + input.maxRadius) * STEERING.separationPadding;
    const found = hash.queryFrom(input, ids, id);
    let fx = 0;
    let fz = 0;
    for (let index = 0; index < found; index += 1) {
        const other = ids[index];
        const dx = x - xs[other];
        const dz = z - zs[other];
        const distance = Math.sqrt(dx * dx + dz * dz);
        const minD = (radius + radii[other]) * STEERING.separationPadding;
        if (distance >= minD) continue;
        if (distance < 1e-6) {
            // Same spot: deterministic, opposite split directions for the pair.
            const angle = goldenPhase(Math.min(id, other) * 7919 + Math.max(id, other)) * Math.PI * 2 + (id < other ? 0 : Math.PI);
            fx += Math.sin(angle);
            fz += Math.cos(angle);
            continue;
        }
        const push = (minD - distance) / minD;
        fx += (dx / distance) * push;
        fz += (dz / distance) * push;
    }
    out.x = fx;
    out.z = fz;
    return out;
}

/**
 * Queueing in narrow passages (doc 03, 6.1): a neighbour ahead (within 30° of
 * the heading, ≤ 1.5 m) moving the same way but slower caps our speed at its
 * speed. Returns the speed cap (Infinity = no cap).
 */
export function queueSpeedLimit(id, x, z, heading, speed, hash, xs, zs, vxs, vzs, ids) {
    const found = hash.query(x, z, STEERING.queueDistance, ids, id);
    const fx = Math.sin(heading);
    const fz = Math.cos(heading);
    const cosLimit = Math.cos(STEERING.queueAngleDeg * DEG);
    let cap = Infinity;
    for (let index = 0; index < found; index += 1) {
        const other = ids[index];
        const dx = xs[other] - x;
        const dz = zs[other] - z;
        const distance = len2(dx, dz);
        if (distance < 1e-6 || (dx * fx + dz * fz) / distance < cosLimit) continue;
        const otherSpeed = len2(vxs[other], vzs[other]);
        if (otherSpeed < 0.05 || otherSpeed >= speed) continue;
        if ((vxs[other] * fx + vzs[other] * fz) / otherSpeed < cosLimit) continue;
        if (otherSpeed < cap) cap = otherSpeed;
    }
    return cap;
}

/**
 * Wall feelers (T0/T1): forward probe 0.6 + 0.4·|v| and two side probes at ±35°
 * (length × 0.7) tested with isInside(px, pz) (grid point test, not a ray).
 * Writes a unit avoidance vector perpendicular to the heading (or backwards when
 * everything is blocked) into out; out.hits = bitmask (1 forward, 2 +35°, 4 −35°).
 */
export function wallFeelers(x, z, heading, speed, isInside, out, seekX = 0, seekZ = 0) {
    const input = FEEL_IN;
    input.x = x;
    input.z = z;
    input.heading = heading;
    input.speed = speed;
    input.seekX = seekX;
    input.seekZ = seekZ;
    FEEL_TEST.isInside = isInside;
    const result = wallFeelersFrom(input, FEEL_TEST, out);
    FEEL_TEST.isInside = null;
    return result;
}

/** Input of wallFeelersFrom (one reusable object per caller); probe = the point tested. */
export function createFeelerInput() {
    return { x: 0, z: 0, heading: 0, speed: 0, seekX: 0, seekZ: 0, probe: { x: 0, z: 0 } };
}

const FEEL_IN = createFeelerInput();
// adapter of the positional isInside(px, pz) callback to the point test of wallFeelersFrom
const FEEL_TEST = {
    isInside: null,
    pointInside(point) {
        return this.isInside(point.x, point.z);
    },
};

/**
 * wallFeelers with { x, z, heading, speed, seekX, seekZ } in `input`; grid.pointInside(probe)
 * tests input.probe (CollisionGrid#pointInside), so no number crosses a call boundary.
 */
export function wallFeelersFrom(input, grid, out) {
    const x = input.x;
    const z = input.z;
    const heading = input.heading;
    const probe = input.probe;
    const length = STEERING.feelerBase + STEERING.feelerPerSpeed * input.speed;
    const side = length * STEERING.feelerSideScale;
    const angle = STEERING.feelerSideDeg * DEG;
    const fx = Math.sin(heading);
    const fz = Math.cos(heading);
    probe.x = x + fx * length;
    probe.z = z + fz * length;
    const hitForward = grid.pointInside(probe);
    probe.x = x + Math.sin(heading + angle) * side;
    probe.z = z + Math.cos(heading + angle) * side;
    const hitA = grid.pointInside(probe);
    probe.x = x + Math.sin(heading - angle) * side;
    probe.z = z + Math.cos(heading - angle) * side;
    const hitB = grid.pointInside(probe);
    const seekX = input.seekX;
    const seekZ = input.seekZ;
    // Perpendicular pointing to the +35° side.
    const px = Math.cos(heading);
    const pz = -Math.sin(heading);
    let direction = 0;
    if (hitA) direction -= 1;
    if (hitB) direction += 1;
    // Only the forward probe: slide to the side of the seek target (a door beside the wall),
    // the +35° side when there is no seek (C4: no sliding the wrong way along a wall).
    if (hitForward && direction === 0) direction = hitA && hitB ? 0 : seekX * px + seekZ * pz < 0 ? -1 : 1;
    if (direction !== 0) {
        out.x = px * direction;
        out.z = pz * direction;
    } else if (hitForward) {
        out.x = -fx;
        out.z = -fz;
    } else {
        out.x = 0;
        out.z = 0;
    }
    out.hits = (hitForward ? 1 : 0) | (hitA ? 2 : 0) | (hitB ? 4 : 0);
    return out;
}
