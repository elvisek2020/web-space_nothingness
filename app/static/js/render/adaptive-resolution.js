/**
 * AdaptiveResolution — picks a render scale from measured frame intervals (01-vykon.md §4.8).
 *
 * Pure module: no three.js, no DOM, no clock. The game loop feeds it one interval per real
 * frame together with the current time; pipeline.setRenderScale() applies the result.
 *
 *   - An EMA of the frame interval above the down threshold for downHoldS → scale × downFactor.
 *   - Below the up threshold for upHoldS → scale + step.
 *   - At least cooldownS between two changes (hold timers restart after every change).
 *   - A decrease within failWindowS after an increase blocks increases for failBlockS.
 *   - Samples above ignoreAboveMs (hitch, tab switch) are dropped and reset the hold timers.
 *   - New values are quantised to multiples of `step` and clamped to [min, max].
 *
 * Thresholds scale with targetIntervalMs (down = 1.09 × target, up = 1.03 × target) unless
 * the config passes explicit downThresholdMs / upThresholdMs (e.g. GPU timer mode).
 * The target is the real frame cadence of render/frame-pacing.js (k vsyncs × refresh, PERF-1):
 * 10 ms on a 100 Hz display, 16.67 ms on 60 and 120 Hz, 13.9 ms on 144 Hz. A target below the
 * cadence would read every capped frame as overload and drive the scale to its minimum.
 *
 * Two zones (PERF-1). A display faster than 60 Hz asks for more than the game needs: at
 * 3200 × 1250 an Apple M4 draws the high profile at ≈ 76 fps, and chasing 100 fps took the
 * scale to 0.8 and switched the ambient occlusion off and on. So:
 *   - at or above `softMin` the controller aims at the display cadence but never goes below
 *     `softMin` for it (softMin = the AO threshold of the profile);
 *   - below `softMin`, and to go below it, the frame must miss `hardTargetIntervalMs`
 *     (60 fps, or the cadence when that is slower): the thresholds are 1.09 × / 1.03 × that.
 * softMin defaults to min (one zone, the 01 §4.8 controller).
 */

/** Defaults (01 §4.8). min/max/start come from RENDER_BUDGET[profile].renderScale in F1. */
export const DEFAULT_ADAPTIVE_CONFIG = Object.freeze({
    min: 0.6,
    max: 1.0,
    start: 1.0,
    step: 0.05,
    downFactor: 0.9,
    downRatio: 1.09,        // downThresholdMs = downRatio × targetIntervalMs (18.2 ms at 60 fps)
    upRatio: 1.03,          // upThresholdMs = upRatio × targetIntervalMs (17.2 ms at 60 fps)
    downHoldS: 1.0,
    upHoldS: 4.0,
    cooldownS: 2.0,
    failWindowS: 4.0,       // a decrease this soon after an increase counts as a failed increase
    failBlockS: 20,
    ignoreAboveMs: 100,
    emaAlpha: 0.08,
    targetIntervalMs: 16.67,
    // Two zones (PERF-1): below softMin only when hardTargetIntervalMs is missed.
    softMin: null,          // null = min (single zone)
    hardTargetIntervalMs: 16.67,
});

const EPSILON = 1e-6;

function roundScale(value) {
    return Math.round(value * 10000) / 10000;
}

/** Quantises `value` to the nearest multiple of `step`. */
export function quantizeScale(value, step) {
    if (!(step > 0)) {
        return roundScale(value);
    }
    return roundScale(Math.round(value / step) * step);
}

/** Clamps to [min, max]. */
export function clampScale(value, min, max) {
    return value < min ? min : (value > max ? max : value);
}

export class AdaptiveResolution {
    /** @param {Partial<typeof DEFAULT_ADAPTIVE_CONFIG> & {downThresholdMs?:number, upThresholdMs?:number}} [config] */
    constructor(config = {}) {
        const merged = { ...DEFAULT_ADAPTIVE_CONFIG, ...config };
        if (!(merged.min > 0) || !(merged.max >= merged.min)) {
            throw new RangeError("AdaptiveResolution needs 0 < min <= max");
        }
        merged.softMin = Number.isFinite(merged.softMin) ? clampScale(merged.softMin, merged.min, merged.max) : merged.min;
        this.config = Object.freeze(merged);
        this._explicitDown = Number.isFinite(config.downThresholdMs) ? config.downThresholdMs : null;
        this._explicitUp = Number.isFinite(config.upThresholdMs) ? config.upThresholdMs : null;
        this.setTargetInterval(merged.targetIntervalMs);
        this.reset(merged.start);
    }

    /** Current render scale in [min, max]. */
    get scale() {
        return this._scale;
    }

    /** Smoothed frame interval in ms (for the debug overlay). */
    get ema() {
        return this._ema;
    }

    get downThresholdMs() {
        return this._downThreshold;
    }

    get upThresholdMs() {
        return this._upThreshold;
    }

    /** Seconds until increases are allowed again (0 when not blocked). */
    blockedFor(nowS) {
        return Math.max(0, this._upBlockedUntil - nowS);
    }

    /**
     * Changes the target frame interval: the frame pacing's cadence (k × refresh interval).
     * Derived thresholds follow unless they were given explicitly.
     */
    setTargetInterval(intervalMs) {
        const target = intervalMs > 0 ? intervalMs : DEFAULT_ADAPTIVE_CONFIG.targetIntervalMs;
        this._target = target;
        this._downThreshold = this._explicitDown ?? this.config.downRatio * target;
        this._upThreshold = this._explicitUp ?? this.config.upRatio * target;
        // Zone below softMin: thresholds of the hard target (never faster than the cadence).
        const hard = Math.max(target, this.config.hardTargetIntervalMs > 0 ? this.config.hardTargetIntervalMs : target);
        this._hardDownThreshold = this._explicitDown ?? this.config.downRatio * hard;
        this._hardUpThreshold = this._explicitUp ?? this.config.upRatio * hard;
    }

    /** Down threshold (ms) that lets the scale go below softMin. */
    get hardDownThresholdMs() {
        return this._hardDownThreshold;
    }

    /**
     * Restarts the controller (new session or quality change). Timers and EMA are cleared.
     * @param {number} [scale] new start scale, defaults to config.start
     */
    reset(scale = this.config.start) {
        const { min, max, step } = this.config;
        this._scale = clampScale(quantizeScale(scale, step), min, max);
        this._ema = this._target;
        this._aboveS = 0;
        this._belowS = 0;
        this._lastChangeS = -Infinity;
        this._lastIncreaseS = -Infinity;
        this._upBlockedUntil = -Infinity;
    }

    /**
     * Feeds one frame interval. Call only for real frames in phase "playing".
     * @param {number} intervalMs time since the previous rendered frame
     * @param {number} nowS monotonic time in seconds
     * @returns {boolean} true when `scale` changed
     */
    sample(intervalMs, nowS) {
        const cfg = this.config;
        if (!(intervalMs > 0) || intervalMs > cfg.ignoreAboveMs) {
            this._aboveS = 0;
            this._belowS = 0;
            return false;
        }
        this._ema += cfg.emaAlpha * (intervalMs - this._ema);
        const dt = intervalMs / 1000;
        // Below softMin the controller works against the hard target (60 fps).
        const low = this._scale < cfg.softMin - EPSILON;
        const downThreshold = low ? this._hardDownThreshold : this._downThreshold;
        const upThreshold = low ? this._hardUpThreshold : this._upThreshold;
        if (this._ema > downThreshold) {
            this._aboveS += dt;
            this._belowS = 0;
        } else if (this._ema < upThreshold) {
            this._belowS += dt;
            this._aboveS = 0;
        } else {
            this._aboveS = 0;
            this._belowS = 0;
        }
        if (nowS - this._lastChangeS < cfg.cooldownS) {
            return false;
        }
        if (this._aboveS >= cfg.downHoldS - EPSILON) {
            return this._decrease(nowS);
        }
        if (this._belowS >= cfg.upHoldS - EPSILON && nowS >= this._upBlockedUntil) {
            return this._increase(nowS);
        }
        return false;
    }

    _decrease(nowS) {
        const { min, max, step, downFactor, softMin } = this.config;
        let next = quantizeScale(this._scale * downFactor, step);
        if (next >= this._scale - EPSILON) {
            next = roundScale(this._scale - step);
        }
        // The display cadence alone never takes the scale below softMin.
        const floor = this._ema > this._hardDownThreshold ? min : Math.max(min, softMin);
        next = clampScale(next, Math.min(floor, this._scale), max);
        this._aboveS = 0;
        if (next >= this._scale - EPSILON) {
            return false;
        }
        if (nowS - this._lastIncreaseS <= this.config.failWindowS) {
            this._upBlockedUntil = nowS + this.config.failBlockS;
        }
        this._apply(next, nowS);
        return true;
    }

    _increase(nowS) {
        const { min, max, step } = this.config;
        const next = clampScale(quantizeScale(this._scale + step, step), min, max);
        this._belowS = 0;
        if (next <= this._scale + EPSILON) {
            return false;
        }
        this._lastIncreaseS = nowS;
        this._apply(next, nowS);
        return true;
    }

    _apply(next, nowS) {
        this._scale = next;
        this._lastChangeS = nowS;
        this._aboveS = 0;
        this._belowS = 0;
    }
}
