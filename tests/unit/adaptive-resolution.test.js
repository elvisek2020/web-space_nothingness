import { describe, expect, it } from "vitest";
import {
    AdaptiveResolution,
    DEFAULT_ADAPTIVE_CONFIG,
    clampScale,
    quantizeScale,
} from "../../app/static/js/render/adaptive-resolution.js";

/**
 * Feeds constant intervals for `seconds`, returns { now, changes } where changes lists the
 * times (s) and new scales of every change.
 */
function feed(controller, intervalMs, seconds, start = 0) {
    const changes = [];
    let now = start;
    const end = start + seconds;
    while (now < end - 1e-9) {
        now += intervalMs / 1000;
        if (controller.sample(intervalMs, now)) {
            changes.push({ t: now, scale: controller.scale });
        }
    }
    return { now, changes };
}

describe("AdaptiveResolution", () => {
    it("starts at the configured scale and derives thresholds from the target interval", () => {
        const controller = new AdaptiveResolution({ min: 0.6, max: 1, start: 0.8 });
        expect(controller.scale).toBe(0.8);
        expect(controller.downThresholdMs).toBeCloseTo(18.17, 1);
        expect(controller.upThresholdMs).toBeCloseTo(17.17, 1);
        controller.setTargetInterval(1000 / 120);
        expect(controller.downThresholdMs).toBeCloseTo(9.08, 1);
        const explicit = new AdaptiveResolution({ downThresholdMs: 14.5, upThresholdMs: 11 });
        explicit.setTargetInterval(8);
        expect(explicit.downThresholdMs).toBe(14.5);
        expect(explicit.upThresholdMs).toBe(11);
    });

    it("decreases after ~1 s above the down threshold", () => {
        const controller = new AdaptiveResolution({ start: 1 });
        const { changes } = feed(controller, 25, 1.5);
        expect(changes).toHaveLength(1);
        expect(changes[0].scale).toBe(0.9);
        // EMA needs a few samples to cross the threshold, then 1 s of hold
        expect(changes[0].t).toBeGreaterThanOrEqual(1.0);
        expect(changes[0].t).toBeLessThan(1.25);
    });

    it("does not decrease for a slow phase shorter than the hold time", () => {
        const controller = new AdaptiveResolution({ start: 1 });
        let { now } = feed(controller, 25, 0.7);
        ({ now } = feed(controller, 16.67, 2, now));
        expect(controller.scale).toBe(1);
    });

    it("respects the 2 s cooldown between decreases", () => {
        const controller = new AdaptiveResolution({ start: 1 });
        const { changes } = feed(controller, 30, 7);
        expect(changes.map((c) => c.scale)).toEqual([0.9, 0.8, 0.7]);
        for (let i = 1; i < changes.length; i += 1) {
            expect(changes[i].t - changes[i - 1].t).toBeGreaterThanOrEqual(2 - 1e-6);
        }
    });

    it("quantises to 0.05 steps and stops at min", () => {
        const controller = new AdaptiveResolution({ min: 0.6, max: 1, start: 1 });
        const { changes } = feed(controller, 40, 30);
        const scales = changes.map((c) => c.scale);
        expect(scales).toEqual([0.9, 0.8, 0.7, 0.65, 0.6]);
        scales.forEach((scale) => {
            expect(Math.abs(scale / 0.05 - Math.round(scale / 0.05))).toBeLessThan(1e-9);
        });
        expect(controller.scale).toBe(0.6);
    });

    it("increases by one step after ~4 s below the up threshold, up to max", () => {
        const controller = new AdaptiveResolution({ min: 0.6, max: 1, start: 0.8 });
        const { changes } = feed(controller, 12, 13);
        expect(changes.map((c) => c.scale)).toEqual([0.85, 0.9, 0.95]);
        expect(changes[0].t).toBeGreaterThanOrEqual(4 - 1e-6);
        expect(changes[0].t).toBeLessThan(4.1);
        for (let i = 1; i < changes.length; i += 1) {
            expect(changes[i].t - changes[i - 1].t).toBeGreaterThanOrEqual(4 - 1e-6);
        }
        feed(controller, 12, 10, 13);
        expect(controller.scale).toBe(1);
    });

    it("holds the scale inside the dead band between thresholds", () => {
        const controller = new AdaptiveResolution({ start: 0.8 });
        feed(controller, 17.6, 20);
        expect(controller.scale).toBe(0.8);
    });

    it("blocks increases for 20 s after an increase fails within 4 s", () => {
        const controller = new AdaptiveResolution({ min: 0.6, max: 1, start: 0.8 });
        // fast frames → increase to 0.85 at ~4 s
        let { now, changes } = feed(controller, 12, 4.2);
        expect(changes.map((c) => c.scale)).toEqual([0.85]);
        const increaseAt = changes[0].t;
        // the higher scale is too slow → decrease within the fail window
        ({ now, changes } = feed(controller, 25, 2.2, now));
        expect(changes).toHaveLength(1);
        expect(changes[0].scale).toBeLessThan(0.85);
        expect(changes[0].t - increaseAt).toBeLessThanOrEqual(4);
        const decreasedAt = changes[0].t;
        expect(controller.blockedFor(decreasedAt)).toBeCloseTo(20);
        // fast again: no increase during the block
        ({ now, changes } = feed(controller, 12, 19, now));
        expect(changes).toHaveLength(0);
        // after the block the increase comes back
        ({ changes } = feed(controller, 12, 5, now));
        expect(changes.length).toBeGreaterThanOrEqual(1);
        expect(changes[0].t).toBeGreaterThanOrEqual(decreasedAt + 20);
    });

    it("a decrease long after an increase does not block", () => {
        const controller = new AdaptiveResolution({ min: 0.6, max: 1, start: 0.8 });
        let { now } = feed(controller, 12, 4.2);
        ({ now } = feed(controller, 17.6, 6, now)); // dead band
        const { changes } = feed(controller, 25, 1.5, now);
        expect(changes).toHaveLength(1);
        expect(controller.blockedFor(changes[0].t)).toBe(0);
    });

    it("ignores samples above 100 ms and resets the hold timers", () => {
        const controller = new AdaptiveResolution({ start: 1 });
        let now = 0;
        // 0.8 s slow, then a tab switch hitch, then 0.5 s slow → no 1 s continuous hold
        ({ now } = feed(controller, 25, 0.8, now));
        const emaBefore = controller.ema;
        now += 0.5;
        expect(controller.sample(500, now)).toBe(false);
        expect(controller.ema).toBe(emaBefore);
        ({ now } = feed(controller, 25, 0.5, now));
        expect(controller.scale).toBe(1);
        expect(controller.sample(Number.NaN, now)).toBe(false);
        expect(controller.sample(0, now)).toBe(false);
        expect(controller.sample(-5, now)).toBe(false);
    });

    // PERF-1: a display faster than 60 Hz lowers the scale only to softMin; below it only
    // when the hard target (60 fps) is missed.
    describe("two zones (softMin)", () => {
        const HZ100 = { min: 0.6, max: 1, start: 1, softMin: 0.85, targetIntervalMs: 10 };

        it("stops at softMin while the frames only miss the display cadence", () => {
            const controller = new AdaptiveResolution(HZ100);
            expect(controller.downThresholdMs).toBeCloseTo(10.9, 5);
            expect(controller.hardDownThresholdMs).toBeCloseTo(18.17, 1);
            // 76 fps on a 100 Hz display (13.2 ms): misses 10 ms, holds 60 fps.
            const { changes } = feed(controller, 13.2, 40);
            expect(changes.map((change) => change.scale)).toEqual([0.9, 0.85]);
            expect(controller.scale).toBe(0.85);
        });

        it("goes below softMin when 60 fps is missed and climbs back against the 60 fps target", () => {
            const controller = new AdaptiveResolution(HZ100);
            const down = feed(controller, 22, 30);
            expect(controller.scale).toBe(0.6);
            expect(down.changes.map((change) => change.scale)).toEqual([0.9, 0.8, 0.7, 0.65, 0.6]);
            // 80 fps (12.5 ms) below softMin: slower than the display but under the 60 fps
            // up threshold (17.2 ms) → the scale recovers step by step up to softMin …
            const up = feed(controller, 12.5, 60, down.now);
            expect(up.changes.at(-1).scale).toBe(0.85);
            expect(controller.scale).toBe(0.85);
            // … and above softMin only when the display cadence itself is met.
            const top = feed(controller, 10, 20, up.now);
            expect(top.changes.at(-1).scale).toBe(1);
        });

        it("is the single-zone controller without softMin and on a 60 Hz cadence", () => {
            const plain = new AdaptiveResolution({ min: 0.6, max: 1, start: 1, targetIntervalMs: 10 });
            feed(plain, 13.2, 40);
            expect(plain.scale).toBe(0.6);
            expect(plain.config.softMin).toBe(0.6);
            // 60 Hz: the cadence is the hard target, softMin changes nothing.
            const sixty = new AdaptiveResolution({ min: 0.6, max: 1, start: 1, softMin: 0.85 });
            feed(sixty, 20, 40);
            expect(sixty.scale).toBe(0.6);
        });

        it("clamps softMin into [min, max]", () => {
            expect(new AdaptiveResolution({ min: 0.6, max: 1, softMin: 0.2 }).config.softMin).toBe(0.6);
            expect(new AdaptiveResolution({ min: 0.6, max: 1, softMin: 3 }).config.softMin).toBe(1);
        });
    });

    it("clamps and quantises the start value; reset restores the start", () => {
        expect(new AdaptiveResolution({ min: 0.5, max: 1, start: 1.4 }).scale).toBe(1);
        expect(new AdaptiveResolution({ min: 0.5, max: 1, start: 0.2 }).scale).toBe(0.5);
        expect(new AdaptiveResolution({ min: 0.5, max: 1, start: 0.92 }).scale).toBe(0.9);
        const controller = new AdaptiveResolution({ start: 1 });
        feed(controller, 30, 3);
        expect(controller.scale).toBeLessThan(1);
        controller.reset();
        expect(controller.scale).toBe(1);
        expect(controller.ema).toBeCloseTo(DEFAULT_ADAPTIVE_CONFIG.targetIntervalMs);
        controller.reset(0.7);
        expect(controller.scale).toBe(0.7);
    });

    it("rejects invalid bounds", () => {
        expect(() => new AdaptiveResolution({ min: 0, max: 1 })).toThrow(RangeError);
        expect(() => new AdaptiveResolution({ min: 0.8, max: 0.6 })).toThrow(RangeError);
    });

    it("helpers quantise and clamp", () => {
        expect(quantizeScale(0.81, 0.05)).toBe(0.8);
        expect(quantizeScale(0.63, 0.05)).toBe(0.65);
        expect(quantizeScale(0.729, 0.05)).toBe(0.75);
        expect(clampScale(1.2, 0.6, 1)).toBe(1);
        expect(clampScale(0.3, 0.6, 1)).toBe(0.6);
    });
});
