// [C] Runtime invariants shared by the legacy EnemyManager (enemies.js re-exports
// them, tests import them from there) and the v7 runtime (doc 03 §3, doc 05 §4.7).
// No three.js here, so the pure ai/ modules may import it too.
export { headingTowards } from "../math.js";

// Movement keeps a clearance of MOVE_RADIUS_RATIO·r from walls. "Stuck" must use a
// strictly smaller probe, otherwise an enemy merely touching a wall is "inside" it
// and gets teleported across the map.
export const MOVE_RADIUS_RATIO = 0.75;
export const STUCK_PROBE_RATIO = 0.6;
// Total crawlers one summoning boss may add (prevents endless score farming).
export const MAX_BOSS_SUMMONS = 10;
// Airlock decompression vs. bosses: heavy damage instead of an instant kill.
export const AIRLOCK_BOSS_DAMAGE_RATIO = 0.35;
