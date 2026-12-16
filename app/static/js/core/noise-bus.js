// [INT] Allocation-free ring buffer of gameplay noises (05 §4.3).
// Producers (player, weapons, barrels, systems, doors, enemies) call emit();
// consumers keep a cursor (the last seq they saw) and call forEachSince().

export const NOISE_KINDS = Object.freeze([
    "gunshot",
    "footstep",
    "explosion",
    "impact",
    "turret",
    "alarm",
    "door",
    "creature",
]);

export const NOISE_SOURCES = Object.freeze(["player", "turret", "world", "enemy"]);

export const DEFAULT_NOISE_CAPACITY = 64;

/**
 * @typedef {object} NoiseSample  Reused slot object: copy the fields you need,
 *   never keep the reference (it is overwritten once the ring wraps).
 * @property {number} seq
 * @property {string} kind      one of NOISE_KINDS
 * @property {number} x
 * @property {number} z
 * @property {number} radius    metres
 * @property {number} loudness  0..1
 * @property {string} source    one of NOISE_SOURCES
 * @property {number} time      NoiseBus.time at emit (game seconds)
 */

export class NoiseBus {
    /** @param {number} [capacity] number of samples kept (oldest are overwritten) */
    constructor(capacity = DEFAULT_NOISE_CAPACITY) {
        if (!Number.isInteger(capacity) || capacity < 1) {
            throw new RangeError(`NoiseBus capacity must be a positive integer, got ${capacity}`);
        }
        this.capacity = capacity;
        /** Game time stamped on new samples; GameLoop.step / tickGame set it. */
        this.time = 0;
        this._samples = Array.from({ length: capacity }, () => ({
            seq: 0,
            kind: "gunshot",
            x: 0,
            z: 0,
            radius: 0,
            loudness: 0,
            source: "world",
            time: 0,
        }));
        this._lastSeq = 0;
        this._floorSeq = 0;
    }

    /** Sequence number of the newest sample (0 = nothing emitted yet). */
    get lastSeq() {
        return this._lastSeq;
    }

    /**
     * Records a noise. Does not allocate.
     * @returns {number} the sample's sequence number
     */
    emit(kind, x, z, radius, loudness = 1, source = "world") {
        const seq = this._lastSeq + 1;
        const sample = this._samples[seq % this.capacity];
        sample.seq = seq;
        sample.kind = kind;
        sample.x = x;
        sample.z = z;
        sample.radius = radius;
        sample.loudness = loudness;
        sample.source = source;
        sample.time = this.time;
        this._lastSeq = seq;
        return seq;
    }

    /**
     * Calls `fn` for every sample newer than `seq`, oldest first. Samples older
     * than `capacity` emits ago (or dropped by clear()) are skipped.
     * @param {number} seq consumer cursor
     * @param {(sample: NoiseSample) => void} fn
     * @returns {number} lastSeq, the consumer's next cursor
     */
    forEachSince(seq, fn) {
        const last = this._lastSeq;
        const oldest = Math.max(seq + 1, last - this.capacity + 1, this._floorSeq + 1, 1);
        for (let current = oldest; current <= last; current += 1) {
            fn(this._samples[current % this.capacity]);
        }
        return last;
    }

    /**
     * Drops buffered samples (sector change). Sequence numbers keep growing,
     * so existing consumer cursors stay valid.
     */
    clear() {
        this._floorSeq = this._lastSeq;
    }
}
