// Scavenger swarm members (doc 03, 10.2): 12 mites around the agent's centroid, moved by
// boids (cohesion 1.0, separation 1.6, alignment 0.6, 4.8 m/s, 30 m/s²). Calm: a heap
// around the centroid (feeding); moving: a flowing carpet behind it; engaged (the centroid
// near the player): they flow around the player and bite on contact (2 damage per 0.6 s,
// at most 6 at once). Pure module: no three.js, no DOM, typed arrays, no allocations per step.
import { nextRandom } from "./math.js";

export const SWARM_MODE = Object.freeze({ CALM: 0, MOVE: 1, ENGAGE: 2 });

/**
 * @param {object} params ENEMY_TYPES.swarm.swarm
 * @param {object} rng createRng fork (or a function)
 */
export function createSwarmState(params, rng, cx = 0, cz = 0) {
    const n = params.members;
    const state = {
        n,
        params,
        alive: new Uint8Array(n),
        x: new Float32Array(n),
        z: new Float32Array(n),
        vx: new Float32Array(n),
        vz: new Float32Array(n),
        heading: new Float32Array(n),
        phase: new Float32Array(n),
        slot: new Float32Array(n), // slot angle around the centre / the player
        ring: new Float32Array(n), // slot radius factor
        bite: new Float32Array(n), // time to the next bite
        aliveCount: n,
        biting: 0,
    };
    for (let i = 0; i < n; i += 1) {
        state.alive[i] = 1;
        state.slot[i] = (i / n) * Math.PI * 2 + (nextRandom(rng) - 0.5) * 0.5;
        state.ring[i] = 0.45 + nextRandom(rng) * 0.55;
        state.phase[i] = nextRandom(rng) * Math.PI * 2;
        state.bite[i] = nextRandom(rng) * (params.biteInterval ?? 0.6);
    }
    placeAround(state, cx, cz);
    return state;
}

/** Puts the living members on their calm slots around (cx, cz) (spawn, rescue). */
export function placeAround(state, cx, cz) {
    const spread = state.params.spread * 0.45;
    for (let i = 0; i < state.n; i += 1) {
        state.x[i] = cx + Math.sin(state.slot[i]) * spread * state.ring[i];
        state.z[i] = cz + Math.cos(state.slot[i]) * spread * state.ring[i];
        state.vx[i] = 0;
        state.vz[i] = 0;
        state.heading[i] = state.slot[i];
    }
}

/**
 * Kills living members until at most `count` are left (HP sync: burning, explosions).
 * Returns how many died.
 */
export function trimMembers(state, count) {
    let killed = 0;
    for (let i = state.n - 1; i >= 0 && state.aliveCount > count; i -= 1) {
        if (!state.alive[i]) continue;
        state.alive[i] = 0;
        state.aliveCount -= 1;
        killed += 1;
    }
    return killed;
}

/** Kills member i (a projectile hit it). Returns true when it was alive. */
export function killMember(state, i) {
    if (i < 0 || i >= state.n || !state.alive[i]) return false;
    state.alive[i] = 0;
    state.aliveCount -= 1;
    return true;
}

/**
 * One step. ctx: { cx, cz, cvx, cvz (centroid velocity), mode (SWARM_MODE), px, pz (player),
 * move(x, z, dx, dz, out) → out { x, z } or null (collision), out (reused { x, z }) }.
 * Returns the number of bites this step (the caller deals the damage).
 */
export function stepSwarm(state, dt, ctx) {
    if (!(dt > 0)) return 0;
    const p = state.params;
    const n = state.n;
    const speedMax = p.speed;
    const accelMax = p.accel * dt;
    const sepRadius = p.separationRadius ?? 0.32;
    const sep2 = sepRadius * sepRadius;
    const engage = ctx.mode === SWARM_MODE.ENGAGE;
    const calm = ctx.mode === SWARM_MODE.CALM;
    const centreX = engage ? ctx.px : ctx.cx;
    const centreZ = engage ? ctx.pz : ctx.cz;
    const radius = engage ? 0.42 : calm ? p.spread * 0.4 : p.spread * 0.6;
    const biteRange = p.biteRange ?? 0.5;
    const biteInterval = p.biteInterval ?? 0.6;
    const maxBiters = p.maxBiters ?? 6;
    let bites = 0;
    let biting = 0;
    for (let i = 0; i < n; i += 1) {
        if (!state.alive[i]) continue;
        const x = state.x[i];
        const z = state.z[i];
        // cohesion: towards the member's slot around the centre (or the player)
        const tx = centreX + Math.sin(state.slot[i]) * radius * state.ring[i];
        const tz = centreZ + Math.cos(state.slot[i]) * radius * state.ring[i];
        let dx = (tx - x) * 3 * p.cohesion;
        let dz = (tz - z) * 3 * p.cohesion;
        // separation from the neighbours
        let sx = 0;
        let sz = 0;
        for (let j = 0; j < n; j += 1) {
            if (j === i || !state.alive[j]) continue;
            const ox = x - state.x[j];
            const oz = z - state.z[j];
            const d2 = ox * ox + oz * oz;
            if (d2 < sep2 && d2 > 1e-8) {
                const k = (sep2 - d2) / sep2;
                const inv = 1 / Math.sqrt(d2);
                sx += ox * inv * k;
                sz += oz * inv * k;
            }
        }
        dx += sx * p.separation * 2.5;
        dz += sz * p.separation * 2.5;
        // alignment with the centroid's motion
        dx += (ctx.cvx - state.vx[i]) * p.alignment;
        dz += (ctx.cvz - state.vz[i]) * p.alignment;
        // a slow scurry while calm (feeding heap)
        if (calm) {
            state.slot[i] += dt * 0.35 * (i & 1 ? 1 : -1);
        }
        let length = Math.sqrt(dx * dx + dz * dz);
        if (length > speedMax) {
            dx *= speedMax / length;
            dz *= speedMax / length;
        }
        let ax = dx - state.vx[i];
        let az = dz - state.vz[i];
        length = Math.sqrt(ax * ax + az * az);
        if (length > accelMax) {
            ax *= accelMax / length;
            az *= accelMax / length;
        }
        state.vx[i] += ax;
        state.vz[i] += az;
        let mx = state.vx[i] * dt;
        let mz = state.vz[i] * dt;
        if (ctx.move) {
            const out = ctx.move(x, z, mx, mz, ctx.out);
            mx = out.x - x;
            mz = out.z - z;
        }
        state.x[i] = x + mx;
        state.z[i] = z + mz;
        const speed = Math.sqrt(state.vx[i] * state.vx[i] + state.vz[i] * state.vz[i]);
        if (speed > 0.25) state.heading[i] = Math.atan2(state.vx[i], state.vz[i]);
        state.phase[i] += dt * (4 + speed * 9);
        // bites: in contact with the player, staggered timers, at most maxBiters at once
        if (engage) {
            const bx = ctx.px - state.x[i];
            const bz = ctx.pz - state.z[i];
            if (bx * bx + bz * bz <= biteRange * biteRange && biting < maxBiters) {
                biting += 1;
                state.bite[i] -= dt;
                if (state.bite[i] <= 0) {
                    state.bite[i] += biteInterval;
                    bites += 1;
                }
            }
        }
    }
    state.biting = biting;
    return bites;
}

/** Centre of the living members (out { x, z }); falls back to (cx, cz). */
export function membersCentre(state, out, cx = 0, cz = 0) {
    let sx = 0;
    let sz = 0;
    let count = 0;
    for (let i = 0; i < state.n; i += 1) {
        if (!state.alive[i]) continue;
        sx += state.x[i];
        sz += state.z[i];
        count += 1;
    }
    out.x = count ? sx / count : cx;
    out.z = count ? sz / count : cz;
    return out;
}

/** Number of living members that move faster than `threshold` (the chirping loudness). */
export function movingMembers(state, threshold = 0.4) {
    let count = 0;
    const t2 = threshold * threshold;
    for (let i = 0; i < state.n; i += 1) {
        if (state.alive[i] && state.vx[i] * state.vx[i] + state.vz[i] * state.vz[i] > t2) count += 1;
    }
    return count;
}
