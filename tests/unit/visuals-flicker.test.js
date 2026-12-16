import { describe, expect, it } from "vitest";
import {
    FLICKER_KINDS,
    FLICKER_PATTERNS,
    STROBE_ON,
    STROBE_PERIOD,
    anchorPhase,
    flickerFactor,
    patternDuration,
    patternLevel,
    samplePattern,
} from "../../app/static/js/visuals/flicker.js";

function sampleSeries(kind, phase, seconds = 30, step = 1 / 60) {
    const values = [];
    for (let t = 0; t < seconds; t += step) {
        values.push(flickerFactor(kind, t, phase));
    }
    return values;
}

describe("visuals flicker", () => {
    it("maps pattern letters a → 0 and z → 1", () => {
        expect(patternLevel("a")).toBe(0);
        expect(patternLevel("z")).toBe(1);
        expect(patternLevel("m")).toBeCloseTo(12 / 25, 10);
        expect(samplePattern("startup", 0, false)).toBe(0);
        expect(samplePattern("startup", 5 / 12, false)).toBe(1);
        expect(samplePattern("startup", 5.5 / 12, false)).toBeCloseTo(0.5, 6);
    });

    it("keeps the original pattern strings and durations", () => {
        expect(FLICKER_PATTERNS.startup.length).toBe(24);
        expect(patternDuration("startup")).toBeCloseTo(2, 10);
        expect(patternDuration("faulty")).toBeCloseTo(FLICKER_PATTERNS.faulty.length / 12, 10);
    });

    it("returns 1 for none and unknown kinds", () => {
        for (const t of [-3, 0, 0.37, 12.5, 1e4]) {
            expect(flickerFactor("none", t, 0.4)).toBe(1);
            expect(flickerFactor("does-not-exist", t, 0.4)).toBe(1);
        }
    });

    it("runs the startup pattern once and then stays on", () => {
        expect(flickerFactor("startup", 0, 0)).toBe(0);
        expect(flickerFactor("startup", 2.0, 0)).toBe(1);
        expect(flickerFactor("startup", 2.5, 0.9)).toBe(1);
        expect(flickerFactor("startup", 100, 0)).toBe(1);
    });

    it("strobes 0.08 s every 1.2 s", () => {
        const samples = 240000;
        const seconds = STROBE_PERIOD * 200;
        let on = 0;
        for (let i = 0; i < samples; i += 1) {
            on += flickerFactor("strobe", (i / samples) * seconds, 0.3);
        }
        const duty = on / samples;
        const expected = STROBE_ON / STROBE_PERIOD;
        expect(Math.abs(duty / expected - 1)).toBeLessThanOrEqual(0.01);
    });

    it("produces the same course for the same phase", () => {
        for (const kind of ["faulty", "pulse", "alarm", "strobe"]) {
            expect(sampleSeries(kind, 0.37)).toEqual(sampleSeries(kind, 0.37));
        }
        expect(sampleSeries("faulty", 0.1)).not.toEqual(sampleSeries("faulty", 0.6));
        expect(sampleSeries("pulse", 0.1)).not.toEqual(sampleSeries("pulse", 0.6));
    });

    it("keeps every kind within 0..1 with the documented ranges", () => {
        for (const kind of FLICKER_KINDS) {
            const values = sampleSeries(kind, 0.71, 40);
            expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
            expect(Math.max(...values)).toBeLessThanOrEqual(1);
        }
        const pulse = sampleSeries("pulse", 0.2, 10, 1 / 240);
        expect(Math.min(...pulse)).toBeCloseTo(0.25, 2);
        expect(Math.max(...pulse)).toBeCloseTo(1, 2);
        const alarm = sampleSeries("alarm", 0.2, 10, 1 / 240);
        expect(Math.min(...alarm)).toBeCloseTo(0.1, 6);
        expect(Math.max(...alarm)).toBeCloseTo(1, 2);
    });

    it("lets faulty lights burn steadily between outages of 4–14 s", () => {
        for (const phase of [0, 0.25, 0.5, 0.99]) {
            const values = sampleSeries("faulty", phase, 60);
            const steady = values.filter((v) => v === 1).length / values.length;
            expect(steady).toBeGreaterThan(0.6);
            expect(Math.min(...values)).toBeLessThan(0.2);
        }
    });

    it("derives a stable phase in [0, 1) from the anchor id", () => {
        expect(anchorPhase("light-3")).toBe(anchorPhase("light-3"));
        expect(anchorPhase("light-3")).not.toBe(anchorPhase("light-4"));
        // FNV-1a 32 bit of "a" is 0xe40c292c.
        expect(anchorPhase("a")).toBe(0xe40c292c / 4294967296);
        let sum = 0;
        for (let i = 0; i < 2000; i += 1) {
            const phase = anchorPhase(`room-${i % 37}-light-${i}`);
            expect(phase).toBeGreaterThanOrEqual(0);
            expect(phase).toBeLessThan(1);
            sum += phase;
        }
        expect(Math.abs(sum / 2000 - 0.5)).toBeLessThan(0.05);
    });
});
