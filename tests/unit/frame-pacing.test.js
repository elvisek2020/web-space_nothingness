// [A] render/frame-pacing.js (01 §4.7, A4; PERF-1): the cap renders every k-th vsync so the
// cadence stays a whole number of refreshes and ≥ ~60 fps, and reports that real cadence to
// the adaptive resolution (render/adaptive-resolution.js).
import { describe, expect, it } from "vitest";
import { FRAME_CAP_DEFAULTS, FrameRateCap, framesPerRender } from "../../app/static/js/render/frame-pacing.js";
import { AdaptiveResolution } from "../../app/static/js/render/adaptive-resolution.js";
import { RENDER_BUDGET } from "../../app/static/js/config/render-budget.js";

/** Feeds `frames` rAF timestamps `interval` ms apart (with optional jitter) and counts renders. */
function run(cap, interval, frames, { start = 1000, jitter = 0 } = {}) {
    let rendered = 0;
    let now = start;
    for (let index = 0; index < frames; index += 1) {
        const offset = jitter ? (index % 2 ? jitter : -jitter) : 0;
        if (cap.shouldRender(now + offset)) rendered += 1;
        now += interval;
    }
    return { rendered, now };
}

/** Deterministic jitter in [-amplitude, amplitude] (no Math.random in tests). */
function jitterAt(index, amplitude) {
    const x = Math.sin(index * 12.9898) * 43758.5453;
    return (x - Math.floor(x) - 0.5) * 2 * amplitude;
}

/**
 * GameLoop + FrameRateCap + pipeline.sampleFrame on a display of `hz` for `seconds`.
 * A frame needs `gpuMs` (CPU + GPU at scale 1, scaled by the pixel count of the render scale);
 * a frame that does not fit before the next vsync presents one or more vsyncs later.
 */
function simulate(hz, seconds, { gpuMs = 2, profile = RENDER_BUDGET.pipeline.high.renderScale } = {}) {
    const cap = new FrameRateCap(RENDER_BUDGET.frameCap);
    const adaptive = new AdaptiveResolution({ ...profile });
    const vsync = 1000 / hz;
    let lastRender = 0;
    let busyUntil = 0;
    let target = null;
    const intervals = [];
    // GameLoop measures the refresh from page load, i.e. in the light menu (1.5 s).
    const menu = Math.round(1.5 * hz);
    for (let index = 1; index <= menu; index += 1) cap.shouldRender(index * vsync + jitterAt(index, 0.15));
    const vsyncs = menu + Math.round(seconds * hz);
    for (let index = menu + 1; index <= vsyncs; index += 1) {
        const now = index * vsync + jitterAt(index, 0.15);
        if (now < busyUntil) continue; // the previous frame is still on the GPU: no rAF this vsync
        if (!cap.shouldRender(now)) continue;
        const cost = gpuMs * adaptive.scale * adaptive.scale;
        busyUntil = now + cost;
        if (lastRender > 0) {
            const interval = now - lastRender;
            intervals.push(interval);
            const next = cap.targetIntervalMs;
            if (next !== target) {
                target = next;
                adaptive.setTargetInterval(next);
            }
            adaptive.sample(interval, now / 1000);
        }
        lastRender = now;
    }
    const tail = intervals.slice(Math.floor(intervals.length / 2)).sort((a, b) => a - b);
    const median = tail[tail.length >> 1];
    return { cap, adaptive, fps: 1000 / median, median };
}

describe("framesPerRender", () => {
    it("picks the largest whole number of vsyncs that keeps ≥ minFps", () => {
        const k = (hz) => framesPerRender(1000 / hz);
        expect([60, 75, 90, 100].map(k)).toEqual([1, 1, 1, 1]);
        expect(k(120)).toBe(2);
        expect(k(119.88)).toBe(2);
        expect(k(144)).toBe(2);
        expect(k(165)).toBe(2);
        expect(k(180)).toBe(3);
        expect(k(240)).toBe(4);
        expect(k(50)).toBe(1);
        expect(framesPerRender(0)).toBe(1);
        expect(framesPerRender(Number.NaN)).toBe(1);
    });
});

describe("FrameRateCap", () => {
    it("uses the render budget defaults (90 frames, ≥ 57 fps, half a vsync of slack)", () => {
        expect(RENDER_BUDGET.frameCap).toMatchObject({ sampleFrames: 90, minFps: 57, toleranceRatio: 0.5 });
        expect(FRAME_CAP_DEFAULTS.sampleFrames).toBe(RENDER_BUDGET.frameCap.sampleFrames);
        expect(FRAME_CAP_DEFAULTS.minFps).toBe(RENDER_BUDGET.frameCap.minFps);
    });

    it("renders every frame while it measures and stays uncapped on a 60 Hz display", () => {
        const cap = new FrameRateCap(RENDER_BUDGET.frameCap);
        expect(cap.targetIntervalMs).toBeCloseTo(16.67, 2); // before the measurement
        const { rendered } = run(cap, 1000 / 60, 200, { jitter: 0.4 });
        expect(rendered).toBe(200);
        expect(cap.measured).toBe(true);
        expect(cap.capped).toBe(false);
        expect(cap.refreshIntervalMs).toBeCloseTo(16.67, 0);
        expect(cap.targetIntervalMs).toBeCloseTo(16.67, 1);
        expect(cap.limitFps).toBeNull();
    });

    it("renders every vsync on 90 and 100 Hz and reports the refresh as the cadence (PERF-1)", () => {
        for (const hz of [90, 100]) {
            const cap = new FrameRateCap(RENDER_BUDGET.frameCap);
            run(cap, 1000 / hz, 91, { jitter: 0.3 });
            expect(cap.measured, `${hz} Hz`).toBe(true);
            expect(cap.capped, `${hz} Hz`).toBe(false);
            expect(cap.limitFps).toBeNull();
            const { rendered } = run(cap, 1000 / hz, 300, { start: 5000, jitter: 0.3 });
            expect(rendered, `${hz} Hz`).toBe(300);
            expect(cap.targetIntervalMs, `${hz} Hz`).toBeCloseTo(1000 / hz, 1);
        }
    });

    it("caps a 120 Hz display at every second frame after 90 measured intervals", () => {
        const cap = new FrameRateCap(RENDER_BUDGET.frameCap);
        run(cap, 1000 / 120, 91, { jitter: 0.3 });
        expect(cap.capped).toBe(true);
        expect(cap.framesPerRender).toBe(2);
        expect(cap.limitFps).toBe(60);
        const skippedBefore = cap.skipped;
        const { rendered } = run(cap, 1000 / 120, 240, { start: 5000, jitter: 0.3 });
        expect(rendered).toBe(120);
        expect(cap.skipped - skippedBefore).toBe(120);
        expect(cap.targetIntervalMs).toBeCloseTo(16.67, 1);
        // The gap leaves half a vsync of slack: 16.67 − 4.17 ms.
        expect(cap.minIntervalMs).toBeCloseTo(12.5, 1);
    });

    it("renders every second frame on 144 Hz (72 fps) and every fourth on 240 Hz (60 fps)", () => {
        const cases = [[144, 2, 72], [165, 2, 83], [240, 4, 60]];
        for (const [hz, k, fps] of cases) {
            const cap = new FrameRateCap(RENDER_BUDGET.frameCap);
            run(cap, 1000 / hz, 91, { jitter: 0.2 });
            expect(cap.framesPerRender, `${hz} Hz`).toBe(k);
            expect(cap.limitFps, `${hz} Hz`).toBe(fps);
            const frames = hz * 2;
            const { rendered } = run(cap, 1000 / hz, frames, { start: 5000, jitter: 0.2 });
            expect(rendered, `${hz} Hz`).toBe(frames / k);
            expect(cap.targetIntervalMs, `${hz} Hz`).toBeCloseTo((1000 / hz) * k, 1);
        }
    });

    it("measures but never skips when disabled (?debug=1&fps=uncapped)", () => {
        const cap = new FrameRateCap({ ...RENDER_BUDGET.frameCap, enabled: false });
        const { rendered } = run(cap, 1000 / 120, 300);
        expect(rendered).toBe(300);
        expect(cap.capped).toBe(false);
        expect(cap.refreshIntervalMs).toBeCloseTo(8.33, 1);
        expect(cap.targetIntervalMs).toBeCloseTo(8.33, 1); // adaptive resolution aims at the refresh
    });

    it("ignores gaps of hidden tabs and non-finite timestamps", () => {
        const cap = new FrameRateCap({ ...RENDER_BUDGET.frameCap, sampleFrames: 5 });
        expect(cap.shouldRender(undefined)).toBe(true);
        expect(cap.shouldRender(Number.NaN)).toBe(true);
        let now = 0;
        [0, 8.3, 8.4, 2000, 8.3, 8.4, 8.3, 8.2].forEach((step) => {
            now += step;
            cap.shouldRender(now);
        });
        expect(cap.measured).toBe(true);
        expect(cap.capped).toBe(true);
        expect(cap.refreshIntervalMs).toBeCloseTo(8.3, 1);
        cap.reset();
        expect(cap.measured).toBe(false);
        expect(cap.capped).toBe(false);
        expect(cap.framesPerRender).toBe(1);
        expect(cap.skipped).toBe(0);
    });
});

// PERF-1 acceptance: cheap frames (2 ms) on every common refresh rate keep the full render
// scale for 30 s, run at ≥ 55 fps and cap 120/240 Hz at 60 fps; real overload still lowers it.
describe("FrameRateCap + AdaptiveResolution (PERF-1)", () => {
    for (const hz of [60, 75, 90, 100, 120, 144, 165, 240]) {
        it(`${hz} Hz with cheap frames keeps scale 1.0 for 30 s`, () => {
            const { cap, adaptive, fps } = simulate(hz, 30, { gpuMs: 2 });
            expect(adaptive.scale).toBe(1);
            expect(fps).toBeGreaterThanOrEqual(55);
            if (hz === 120 || hz === 240) {
                expect(cap.capped).toBe(true);
                expect(cap.limitFps).toBe(60);
                expect(fps).toBeCloseTo(60, 0);
            }
            if (hz <= 100) {
                expect(cap.capped).toBe(false);
                expect(fps).toBeCloseTo(hz, 0);
            }
        });
    }

    it("the low profile keeps its 0.9 start on 100 Hz (no drift to 0.5)", () => {
        const { adaptive } = simulate(100, 30, { gpuMs: 2, profile: RENDER_BUDGET.pipeline.low.renderScale });
        expect(adaptive.scale).toBeGreaterThanOrEqual(RENDER_BUDGET.pipeline.low.renderScale.start);
    });

    it("lowers the scale on real overload (frames over 1.3 × the cadence)", () => {
        for (const hz of [60, 100, 120, 144]) {
            const cadence = (1000 / hz) * framesPerRender(1000 / hz);
            const { adaptive } = simulate(hz, 20, { gpuMs: cadence * 1.6 });
            expect(adaptive.scale, `${hz} Hz`).toBeLessThan(1);
        }
    });

    it("measures again when the start was too slow to show the refresh (< 48 Hz)", () => {
        const cap = new FrameRateCap({ ...RENDER_BUDGET.frameCap, sampleFrames: 10 });
        run(cap, 33.4, 11);
        expect(cap.measured).toBe(false);
        expect(cap.targetIntervalMs).toBeCloseTo(16.67, 2);
        run(cap, 1000 / 144, 12, { start: 2000 });
        expect(cap.measured).toBe(true);
        expect(cap.framesPerRender).toBe(2);
    });

    it("the old 15.2 ms gap would have halved 100 Hz to 50 fps (regression guard)", () => {
        const cap = new FrameRateCap(RENDER_BUDGET.frameCap);
        run(cap, 10, 91);
        const { rendered } = run(cap, 10, 200, { start: 5000 });
        expect(rendered).toBe(200);
    });
});
