// [D] Springs and noise of the camera and viewmodel effects (04 §11, D10). Pure:
// no `three`, no DOM, no allocation per step (Vitest and workers).
//
// Critically damped spring towards `target` with angular frequency ω (exact solution,
// stable for any dt): x(t) = (x0 + (v0 + ω x0) t) e^(−ωt), v(t) = (v0 − ω (v0 + ω x0) t) e^(−ωt),
// x measured from the target. It never overshoots when released from rest.

/** One critically damped scalar spring. */
export class Spring {
    /** @param {number} omega angular frequency (1/s), @param {number} [value] start value (= target) */
    constructor(omega = 10, value = 0) {
        this.omega = omega;
        this.value = value;
        this.velocity = 0;
        this.target = value;
    }

    /** Advances by dt seconds. @returns {number} the new value */
    step(dt) {
        if (!(dt > 0)) return this.value;
        const omega = this.omega;
        const x0 = this.value - this.target;
        const v0 = this.velocity;
        const decay = Math.exp(-omega * dt);
        const k = v0 + omega * x0;
        this.value = this.target + (x0 + k * dt) * decay;
        this.velocity = (v0 - omega * k * dt) * decay;
        return this.value;
    }

    /** Adds an instant offset (a kick that springs back). */
    kick(amount) {
        this.value += amount;
    }

    /** Adds velocity (an impulse). */
    impulse(amount) {
        this.velocity += amount;
    }

    /** Jumps to `value` at rest (target too unless given). */
    reset(value = 0, target = value) {
        this.value = value;
        this.target = target;
        this.velocity = 0;
    }
}

/**
 * Trauma (04 §11.1): 0..1, decays linearly by `rate` per second; the shake amplitude is
 * trauma² (small hits barely move the camera, big ones do).
 */
export function decayTrauma(trauma, rate, dt) {
    if (!(dt > 0)) return trauma;
    return Math.max(0, trauma - rate * dt);
}

/** Adds trauma, clamped to [0, 1]. */
export function addTrauma(trauma, amount) {
    return Math.min(1, Math.max(0, trauma + (Number.isFinite(amount) ? amount : 0)));
}

function hash(n) {
    let h = Math.imul(n | 0, 0x27d4eb2d) ^ 0x165667b1;
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
}

/**
 * Smooth 1D gradient noise in [−1, 1] (quintic fade). `channel` selects an independent
 * track (yaw, pitch, roll, …); deterministic, no allocation.
 */
export function noise1D(channel, t) {
    const i = Math.floor(t);
    const f = t - i;
    const base = (channel | 0) * 1013;
    const g0 = hash(base + i) * 2 - 1;
    const g1 = hash(base + i + 1) * 2 - 1;
    const fade = f * f * f * (f * (f * 6 - 15) + 10);
    const n0 = g0 * f;
    const n1 = g1 * (f - 1);
    return Math.max(-1, Math.min(1, (n0 + (n1 - n0) * fade) * 2));
}

/**
 * Head bob (04 §11.1): vertical = vertical·|sin φ| (one peak per step), lateral and roll
 * follow sin(φ/2). `amplitude` 0..1 scales all three.
 * @param {{ vertical: number, lateral: number, rollDeg: number }} bob
 * @param {{ y: number, x: number, roll: number }} out
 */
export function bobOffsets(phase, amplitude, bob, out) {
    const half = Math.sin(phase * 0.5);
    out.y = bob.vertical * Math.abs(Math.sin(phase)) * amplitude;
    out.x = bob.lateral * half * amplitude;
    out.roll = (bob.rollDeg * Math.PI / 180) * half * amplitude;
    return out;
}

/** Approaches `target` exponentially at `rate` per second. */
export function approach(value, target, rate, dt) {
    if (!(dt > 0)) return value;
    return target + (value - target) * Math.exp(-rate * dt);
}
