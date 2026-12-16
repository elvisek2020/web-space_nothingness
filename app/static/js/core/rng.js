// [INT] Deterministic random numbers. Integer-only arithmetic (Math.imul, >>>),
// so a seed yields the same stream in V8, SpiderMonkey and JavaScriptCore
// (daily missions, 05 §4.1). No Math.random, Date or trigonometry here.

const UINT32_RANGE = 0x1_0000_0000;

/**
 * Legacy Park–Miller generator (moved from levels.js). Kept bit-for-bit so
 * existing seeds produce the same layouts and spawns. New code: createRng().
 * @param {number} seed
 * @returns {() => number} values in [0, 1)
 */
export function seededRandom(seed) {
    let value = seed % 2147483647;
    if (value <= 0) value += 2147483646;
    return () => {
        value = (value * 16807) % 2147483647;
        return (value - 1) / 2147483646;
    };
}

function mix32(value) {
    let h = value >>> 0;
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
}

function hashString(text) {
    let h = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
        h ^= text.charCodeAt(index);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

function toUint32(value) {
    if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value) >>> 0;
    if (typeof value === "string") return hashString(value);
    throw new TypeError(`Seed must be a finite number or a string, got ${String(value)}`);
}

/**
 * Derives an independent uint32 seed from `seed` and a numeric or string salt
 * (attempt number, branch label). hashSeed(s, k) !== s for practical inputs.
 * @param {number|string} seed
 * @param {number|string} [salt]
 * @returns {number}
 */
export function hashSeed(seed, salt = 0) {
    const base = toUint32(seed);
    const saltHash = typeof salt === "string" ? hashString(salt) : toUint32(salt);
    return mix32(base ^ mix32((saltHash + 0x9e3779b9) >>> 0));
}

/**
 * @typedef {object} Rng
 * @property {number} seed          uint32 seed this stream started from
 * @property {() => number} uint32  next raw value in [0, 2^32)
 * @property {() => number} float   next value in [0, 1)
 * @property {() => number} next    alias of float, usable as a Math.random replacement
 * @property {(min: number, max: number) => number} range  float in [min, max)
 * @property {(min: number, max: number) => number} int    integer in [min, max] (inclusive)
 * @property {(probability: number) => boolean} chance
 * @property {<T>(items: T[]) => T | undefined} pick
 * @property {<T>(items: T[]) => T[]} shuffle  Fisher–Yates in place, returns the array
 * @property {<T>(items: T[], weightOf?: (item: T) => number) => T | undefined} weighted
 * @property {(label: string|number) => Rng} fork  independent child stream; depends only on
 *   this stream's seed and the label, never on how many values were drawn
 */

/**
 * Seeded mulberry32 stream. Methods are closures, so they can be passed
 * around detached (e.g. `{ random: rng.next }`).
 * @param {number|string} seed
 * @returns {Rng}
 */
export function createRng(seed) {
    const initial = toUint32(seed);
    let state = initial;

    const uint32 = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return (t ^ (t >>> 14)) >>> 0;
    };
    const float = () => uint32() / UINT32_RANGE;
    const range = (min, max) => min + float() * (max - min);
    const int = (min, max) => {
        if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
            throw new RangeError(`int(${min}, ${max}) needs integers with min <= max`);
        }
        return min + Math.floor(float() * (max - min + 1));
    };
    const chance = (probability) => float() < probability;
    const pick = (items) => (items.length ? items[int(0, items.length - 1)] : undefined);
    const shuffle = (items) => {
        for (let index = items.length - 1; index > 0; index -= 1) {
            const other = int(0, index);
            const swap = items[index];
            items[index] = items[other];
            items[other] = swap;
        }
        return items;
    };
    const weighted = (items, weightOf = (item) => item.weight) => {
        let total = 0;
        for (const item of items) {
            const weight = weightOf(item);
            if (weight > 0 && Number.isFinite(weight)) total += weight;
        }
        if (total <= 0) return undefined;
        let roll = float() * total;
        let last;
        for (const item of items) {
            const weight = weightOf(item);
            if (!(weight > 0 && Number.isFinite(weight))) continue;
            last = item;
            roll -= weight;
            if (roll < 0) return item;
        }
        return last;
    };
    const fork = (label) => createRng(hashSeed(initial, typeof label === "number" ? label : String(label)));

    return Object.freeze({ seed: initial, uint32, float, next: float, range, int, chance, pick, shuffle, weighted, fork });
}
