// [A] Frame pacing on high refresh displays (01 §4.7, A4; revised by PERF-1). Pure module:
// no three.js, no DOM, no clock; GameLoop feeds it the requestAnimationFrame timestamps.
//
// The first `sampleFrames` rAF intervals give the display's refresh interval r (median).
// The cap then renders every k-th vsync, k = the largest integer with 1000 / (k · r) ≥ minFps
// (at least 1), so the cadence is a whole number of vsyncs and never drops below ~60 fps:
//   60 / 75 / 90 / 100 Hz → k = 1 (every vsync: 60, 75, 90, 100 fps, no cap)
//   120 Hz → k = 2 (60 fps)   144 Hz → k = 2 (72 fps)   165 Hz → k = 2 (82.5 fps)
//   240 Hz → k = 4 (60 fps)
// The old rule (a fixed 15.2 ms gap above 80 Hz) rendered every second vsync on 90/100 Hz,
// i.e. 45–50 fps, and reported 16.67 ms to the adaptive resolution, which then read the
// 20 ms cadence as overload and lowered the render scale to its minimum (PERF-1).
// `targetIntervalMs` is the real cadence k · r, so the adaptive resolution only reacts to
// frames that miss it. A frame renders when at least k · r − tolerance · r passed since the
// last rendered one (half a vsync of slack for rAF jitter). Skipped frames neither simulate
// nor render. `enabled: false` (?debug=1&fps=uncapped) still measures (k = 1, target r).
// render/install.js loads it with a dynamic import().

export const FRAME_CAP_DEFAULTS = Object.freeze({
    sampleFrames: 90,
    // Lowest frame rate a cap may produce (a little under 60 so 119.9 Hz still halves to 60).
    minFps: 57,
    // Share of one refresh interval subtracted from the cadence as the rAF jitter slack.
    toleranceRatio: 0.5,
    // Cadence reported before the refresh is measured.
    targetIntervalMs: 16.67,
    enabled: true,
});

// A rAF gap this long is a hidden tab or a stalled frame, not the refresh interval.
const MAX_SAMPLE_MS = 100;
// A median above this (< 48 Hz) means the frames were already slowed by load while measuring
// (GameLoop starts measuring in the menu, but a heavy page could still be busy): measure again
// and keep reporting config.targetIntervalMs meanwhile.
const MAX_REFRESH_MS = 21;

/**
 * Vsyncs per rendered frame for a refresh interval (pure, unit tested).
 * @param {number} refreshMs measured refresh interval in ms
 * @param {number} [minFps] lowest frame rate the cadence may produce
 * @returns {number} k ≥ 1
 */
export function framesPerRender(refreshMs, minFps = FRAME_CAP_DEFAULTS.minFps) {
    if (!(refreshMs > 0) || !(minFps > 0)) return 1;
    return Math.max(1, Math.floor(1000 / (refreshMs * minFps) + 1e-9));
}

export class FrameRateCap {
    /** @param {Partial<typeof FRAME_CAP_DEFAULTS>} [config] */
    constructor(config = {}) {
        this.config = Object.freeze({ ...FRAME_CAP_DEFAULTS, ...config });
        this._samples = new Float64Array(Math.max(1, Math.floor(this.config.sampleFrames)));
        this.reset();
    }

    /** Forgets the measurement (e.g. after a monitor change). */
    reset() {
        this._count = 0;
        this._lastTick = -1;
        this._lastRender = -Infinity;
        /** Median rAF interval in ms once measured, else null. */
        this.refreshIntervalMs = null;
        /** Vsyncs per rendered frame (1 until measured or when disabled). */
        this.framesPerRender = 1;
        /** Shortest gap between two rendered frames while capped (ms). */
        this.minIntervalMs = 0;
        /** True once the cap renders fewer frames than the display refreshes (k > 1). */
        this.capped = false;
        /** Frames skipped by the cap since the last reset (for the debug overlay). */
        this.skipped = 0;
    }

    /** Whether the refresh interval has been measured. */
    get measured() {
        return this.refreshIntervalMs !== null;
    }

    /**
     * Frame interval the adaptive resolution aims at: the real cadence k · r once measured
     * (r without a cap), config.targetIntervalMs (16.67 ms) until then.
     */
    get targetIntervalMs() {
        if (this.refreshIntervalMs === null) return this.config.targetIntervalMs;
        return Math.max(this.refreshIntervalMs * this.framesPerRender, 1);
    }

    /** Displayed fps limit for the overlay: round(1000 / cadence) when capped, else null. */
    get limitFps() {
        return this.capped ? Math.round(1000 / this.targetIntervalMs) : null;
    }

    /**
     * Called once per rAF callback with its timestamp (ms).
     * @param {number} now DOMHighResTimeStamp of the rAF callback
     * @returns {boolean} true = run this frame (simulate and render), false = skip it
     */
    shouldRender(now) {
        if (!Number.isFinite(now)) return true;
        if (this.refreshIntervalMs === null) this._sample(now);
        if (!this.capped) {
            this._lastRender = now;
            return true;
        }
        if (now - this._lastRender < this.minIntervalMs) {
            this.skipped += 1;
            return false;
        }
        this._lastRender = now;
        return true;
    }

    _sample(now) {
        const previous = this._lastTick;
        this._lastTick = now;
        if (previous < 0) return;
        const interval = now - previous;
        if (!(interval > 0) || interval > MAX_SAMPLE_MS) return;
        this._samples[this._count] = interval;
        this._count += 1;
        if (this._count < this._samples.length) return;
        // In-place sort of the typed array: one-off, no allocation.
        this._samples.sort();
        const middle = this._samples.length >> 1;
        const median = this._samples.length % 2
            ? this._samples[middle]
            : (this._samples[middle - 1] + this._samples[middle]) / 2;
        if (median > MAX_REFRESH_MS) {
            this._count = 0;
            return;
        }
        this.refreshIntervalMs = Math.round(median * 100) / 100;
        const k = this.config.enabled ? framesPerRender(median, this.config.minFps) : 1;
        this.framesPerRender = k;
        this.capped = k > 1;
        this.minIntervalMs = this.capped ? median * (k - this.config.toleranceRatio) : 0;
    }
}
