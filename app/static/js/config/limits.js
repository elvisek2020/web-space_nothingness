// [INT] Mirror of the backend score plausibility defaults in app/main.py (05 §8.3).
// The values follow from score-ceiling.js (the computed ceilings rounded up); Vitest
// (score-ceiling.test.js, config-core.test.js) and pytest (test_limits_match_frontend)
// fail when this file, the backend and the game configuration drift apart.
export const SERVER_LIMITS = Object.freeze({
    // Cumulative ceiling of a run that reached sector N (index N - 1):
    // ceil(sum of sectorCeilings()[0..N-1].ceiling / 1000) * 1000 (score-ceiling.js#runCeilingByLevel).
    scoreCeilingByLevel: Object.freeze([4_000, 10_000, 16_000, 22_000, 30_000, 39_000, 50_000, 62_000, 78_000]),
    victoryBonusMax: 2_000, // ceil(60 s * 10 * combo 2 * 1.5 / 500) * 500
    minSecondsPerSector: 30, // the shortest v7 route start -> boss is >= 120 m and every enemy must die
    earlyScoreThreshold: 500, // a sector-1 score above this needs a run of at least minSecondsPerSector
});
