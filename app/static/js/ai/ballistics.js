// Aiming helpers for enemy attacks (doc 03, 10.1): intercept time, partial
// lead, ballistic lob with a ceiling limit. Pure module: no three.js, no DOM,
// results go into caller-owned objects.
//
// The lob formula is the one of stalker-physics.js#calculateBallisticVelocity
// (unit test keeps them identical); it is written in place here so aiming does
// not allocate.

import { BALLISTICS } from "./behavior-defaults.js";
import { clamp } from "./math.js";

/**
 * Smallest t ≥ 0 at which a projectile with speed `speed` fired from the origin
 * meets a target at (dx, dz) moving with (vx, vz). Infinity when impossible.
 */
export function interceptTime(dx, dz, vx, vz, speed) {
    const a = vx * vx + vz * vz - speed * speed;
    const b = 2 * (dx * vx + dz * vz);
    const c = dx * dx + dz * dz;
    if (c < 1e-12) return 0;
    if (Math.abs(a) < 1e-9) {
        if (Math.abs(b) < 1e-12) return Infinity;
        const t = -c / b;
        return t >= 0 ? t : Infinity;
    }
    const disc = b * b - 4 * a * c;
    if (disc < 0) return Infinity;
    const root = Math.sqrt(disc);
    const t1 = (-b - root) / (2 * a);
    const t2 = (-b + root) / (2 * a);
    const lo = Math.min(t1, t2);
    const hi = Math.max(t1, t2);
    if (lo >= 0) return lo;
    if (hi >= 0) return hi;
    return Infinity;
}

/** Reusable aim result. */
export function createAim() {
    return { x: 0, z: 0, t: 0, hit: false };
}

/** out = target + v × time × factor. */
export function predictPosition(tx, tz, vx, vz, time, factor = 1, out = createAim()) {
    out.x = tx + vx * time * factor;
    out.z = tz + vz * time * factor;
    out.t = time;
    out.hit = true;
    return out;
}

/**
 * Lead for a constant-speed shot (or a dash): aim point = target + v × t × factor,
 * t = intercept time. factor 0.6 = partial lead (doc 03: dodge still works).
 * Without a solution it aims at the current position (out.hit = false,
 * out.t = distance / speed). Returns out.
 */
export function leadTarget(sx, sz, tx, tz, vx, vz, speed, factor = 1, out = createAim()) {
    const dx = tx - sx;
    const dz = tz - sz;
    const t = interceptTime(dx, dz, vx, vz, speed);
    if (t === Infinity) {
        out.x = tx;
        out.z = tz;
        out.t = Math.sqrt(dx * dx + dz * dz) / Math.max(1e-6, speed);
        out.hit = false;
        return out;
    }
    return predictPosition(tx, tz, vx, vz, t, factor, out);
}

/** Flight time growing linearly with distance (spit: 0.6–1.1 s over 6–16 m). */
export function flightTime(
    distance,
    minDistance = BALLISTICS.spitMinDistance,
    maxDistance = BALLISTICS.spitMaxDistance,
    minTime = BALLISTICS.spitMinTime,
    maxTime = BALLISTICS.spitMaxTime,
) {
    const span = Math.max(1e-6, maxDistance - minDistance);
    return minTime + (maxTime - minTime) * clamp((distance - minDistance) / span, 0, 1);
}

/** Reusable lob result: launch velocity, flight time, apex (+ aim point x, z for aimLob). */
export function createLob() {
    return { vx: 0, vy: 0, vz: 0, t: 0, apex: 0, x: 0, z: 0 };
}

/** Apex height of a launch from sy with vertical speed vy. */
export function arcApex(sy, vy, gravity = BALLISTICS.gravity) {
    return vy > 0 ? sy + (vy * vy) / (2 * gravity) : sy;
}

/**
 * Launch velocity that lands on the target after `duration` seconds
 * (same formula as calculateBallisticVelocity). With a finite ceilingY the
 * flight time shrinks (flatter arc) until the apex stays ceilingMargin below
 * the ceiling, never below minTime. Returns out ({ vx, vy, vz, t, apex }).
 */
export function lobVelocity(
    sx,
    sy,
    sz,
    tx,
    ty,
    tz,
    duration,
    gravity = BALLISTICS.gravity,
    ceilingY = Infinity,
    out = createLob(),
    margin = BALLISTICS.ceilingMargin,
    minTime = BALLISTICS.minFlightTime,
) {
    if (!(duration > 0)) throw new RangeError("Ballistic duration must be positive.");
    let t = duration;
    const limit = ceilingY - margin;
    for (let attempt = 0; attempt < 24; attempt += 1) {
        const vy = (ty - sy + 0.5 * gravity * t * t) / t;
        if (!(arcApex(sy, vy, gravity) > limit) || t <= minTime) break;
        t = Math.max(minTime, t * 0.9);
    }
    out.vx = (tx - sx) / t;
    out.vy = (ty - sy + 0.5 * gravity * t * t) / t;
    out.vz = (tz - sz) / t;
    out.t = t;
    out.apex = arcApex(sy, out.vy, gravity);
    return out;
}

/** Position on the arc after `time` → out { x, y, z }. */
export function arcPosition(sx, sy, sz, vx, vy, vz, time, gravity = BALLISTICS.gravity, out = { x: 0, y: 0, z: 0 }) {
    const t = Math.max(0, time);
    out.x = sx + vx * t;
    out.y = sy + vy * t - 0.5 * gravity * t * t;
    out.z = sz + vz * t;
    return out;
}

/**
 * Lobbed shot at a moving target (spitter): the flight time depends on the
 * distance, the aim point on the flight time (two fixed-point iterations), with
 * partial lead `factor`. opts: { gravity, factor, ceilingY, minDistance,
 * maxDistance, minTime, maxTime }. Writes out (createLob() + x, z aim point).
 */
export function aimLob(sx, sy, sz, tx, ty, tz, tvx, tvz, opts = null, out = createLob()) {
    const gravity = opts?.gravity ?? BALLISTICS.gravity;
    const factor = opts?.factor ?? BALLISTICS.leadFactor;
    const ceilingY = opts?.ceilingY ?? Infinity;
    let ax = tx;
    let az = tz;
    let t = 0;
    for (let iteration = 0; iteration < 3; iteration += 1) {
        const dx = ax - sx;
        const dz = az - sz;
        t = flightTime(
            Math.sqrt(dx * dx + dz * dz),
            opts?.minDistance,
            opts?.maxDistance,
            opts?.minTime,
            opts?.maxTime,
        );
        ax = tx + tvx * t * factor;
        az = tz + tvz * t * factor;
    }
    lobVelocity(sx, sy, sz, ax, ty, az, t, gravity, ceilingY, out);
    // A ceiling-shortened flight changes the lead; re-aim once for the final time.
    if (out.t < t - 1e-9) {
        ax = tx + tvx * out.t * factor;
        az = tz + tvz * out.t * factor;
        lobVelocity(sx, sy, sz, ax, ty, az, out.t, gravity, ceilingY, out);
    }
    out.x = ax;
    out.z = az;
    return out;
}
