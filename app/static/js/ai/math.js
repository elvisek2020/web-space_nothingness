// Small pure math helpers shared by the AI modules (no three.js, no DOM).

export const TWO_PI = Math.PI * 2;
export const DEG = Math.PI / 180;

/**
 * Yaw that makes an object's +Z axis face (dx, dz).
 * Same convention as enemies.js#headingTowards (model forward is +Z).
 */
export function headingTowards(dx, dz) {
    return Math.atan2(dx, dz);
}

/** Wraps an angle into (-PI, PI]. */
export function wrapAngle(angle) {
    let value = angle % TWO_PI;
    if (value > Math.PI) value -= TWO_PI;
    else if (value <= -Math.PI) value += TWO_PI;
    return value;
}

/** sqrt(x² + z²). Math.hypot allocates its argument list in V8, so hot paths use this. */
export function len2(x, z) {
    return Math.sqrt(x * x + z * z);
}

export function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
}

export function lerp(a, b, t) {
    return a + (b - a) * t;
}

export function smoothstep(edge0, edge1, x) {
    if (edge1 === edge0) return x < edge0 ? 0 : 1;
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
}

/** Fractional part of id * golden ratio conjugate: low-discrepancy phase in [0, 1). */
export function goldenPhase(id) {
    const value = id * 0.6180339887498949;
    return value - Math.floor(value);
}

/**
 * Next value in [0, 1) from a function rng or an object with next() (createRng),
 * without creating closures (safe in hot paths).
 */
export function nextRandom(rng) {
    if (typeof rng === "function") return rng();
    if (rng && typeof rng.next === "function") return rng.next();
    throw new TypeError("AI modules need a deterministic rng (function or { next() })");
}

/**
 * Normalises an RNG source to a function returning [0, 1).
 * Accepts a plain function (seededRandom), or an object with next() / random()
 * (createRng from core/rng.js). Never falls back to a global random source.
 */
export function toRandomFn(rng) {
    if (typeof rng === "function") return rng;
    if (rng && typeof rng.next === "function") return () => rng.next();
    if (rng && typeof rng.random === "function") return () => rng.random();
    throw new TypeError("AI modules need a deterministic rng (function or { next() })");
}
