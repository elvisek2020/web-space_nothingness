// [B] Fallback blueprint of the v7 generator (02 §8.3).
//
// Used when all regular attempts fail. Same steps, but no randomness in the
// topology: lines without jitter, loops = 1, no major rooms, no stubs, no
// suites, the lift always on the north side, so the arena lands in the block
// farthest from it on the south side. Lattice, rooms and doors are seeded from
// a constant per sector (topologySeed); only room types and the interior use
// the level seed (fork("types"), fork("interior")). A few constant topology
// seeds are tried in order, so the blueprint stays deterministic per sector.
// Pure: no three, no DOM.

import { hashSeed } from "../../core/rng.js";
import { WORLD_GEN } from "../../config/world.js";

export const FALLBACK_TOPOLOGY_TRIES = 6;
const NORTH = 0;

/** Layout of the fallback blueprint: one loop, no major rooms. */
export function fallbackLayout(layout) {
    return { ...layout, loops: 1, majors: [] };
}

/** Parameters of the fallback blueprint: no jitter, stubs or suites. */
export function fallbackParams(params = WORLD_GEN) {
    return { ...params, lineJitter: 0, stubChance: 0, suiteChance: 0 };
}

/** Constant topology seed k of a sector (independent of the level seed). */
export function fallbackTopologySeed(sector, k) {
    return hashSeed(`v7-fallback-S${sector}`, k);
}

/**
 * @param {Function} generateAttempt index.js#generateAttempt (passed in to avoid an import cycle)
 * @returns the first valid fallback plan, else the last one (validation.ok === false)
 */
export function generateFallback(generateAttempt, layout, sector, seed, options = {}) {
    const fl = fallbackLayout(layout);
    const fp = fallbackParams(options.params ?? WORLD_GEN);
    const first = options.firstAttempt ?? fp.maxAttempts;
    let last = null;
    for (let k = 0; k < FALLBACK_TOPOLOGY_TRIES; k++) {
        const plan = generateAttempt(fl, sector, seed, first + k, {
            ...options,
            params: fp,
            topologySeed: fallbackTopologySeed(sector, k),
            startSide: NORTH,
        });
        plan.fallback = true;
        plan.fallbackTopology = k;
        if (plan.validation.ok) return plan;
        if (!last || plan.rooms.length > 0) last = plan;
    }
    return last;
}
