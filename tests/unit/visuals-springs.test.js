// [D] D10 springs and noise (04 §11, §20.1).
import { describe, expect, it } from "vitest";
import { Spring, addTrauma, approach, bobOffsets, decayTrauma, noise1D } from "../../app/static/js/visuals/view/springs.js";
import { CAMERA_FX } from "../../app/static/js/config/visuals.js";

describe("visuals-springs", () => {
    it("a critically damped spring converges without overshoot", () => {
        const spring = new Spring(12, 1);
        spring.target = 0;
        let previous = spring.value;
        for (let i = 0; i < 240; i += 1) {
            spring.step(1 / 120);
            expect(spring.value).toBeGreaterThanOrEqual(-1e-9);
            expect(spring.value).toBeLessThanOrEqual(previous + 1e-12);
            previous = spring.value;
        }
        expect(spring.value).toBeLessThan(1e-3);
    });

    it("is independent of the step size (exact solution)", () => {
        const a = new Spring(18, 0);
        const b = new Spring(18, 0);
        a.kick(0.09);
        b.kick(0.09);
        a.step(0.1);
        for (let i = 0; i < 10; i += 1) b.step(0.01);
        expect(a.value).toBeCloseTo(b.value, 10);
        expect(a.velocity).toBeCloseTo(b.velocity, 8);
    });

    it("a kicked spring returns to its target; an impulse overshoots at most once", () => {
        const spring = new Spring(10);
        spring.impulse(1);
        let max = 0;
        for (let i = 0; i < 200; i += 1) max = Math.max(max, spring.step(1 / 60));
        expect(max).toBeGreaterThan(0);
        expect(Math.abs(spring.value)).toBeLessThan(1e-3);
        spring.reset(2);
        expect([spring.value, spring.target, spring.velocity]).toEqual([2, 2, 0]);
        expect(spring.step(0)).toBe(2);
    });

    it("trauma decays linearly at 1.25/s and is clamped to [0, 1]", () => {
        const rate = CAMERA_FX.shake.decay;
        expect(rate).toBe(1.25);
        expect(decayTrauma(1, rate, 0.4)).toBeCloseTo(0.5);
        expect(decayTrauma(0.1, rate, 1)).toBe(0);
        expect(addTrauma(0.8, 0.5)).toBe(1);
        expect(addTrauma(0.2, NaN)).toBe(0.2);
    });

    it("noise1D is smooth, bounded, deterministic and independent per channel", () => {
        let maxStep = 0;
        let min = Infinity;
        let max = -Infinity;
        let previous = noise1D(1, 0);
        for (let i = 1; i < 2000; i += 1) {
            const value = noise1D(1, i * 0.01);
            maxStep = Math.max(maxStep, Math.abs(value - previous));
            min = Math.min(min, value);
            max = Math.max(max, value);
            previous = value;
        }
        expect(min).toBeGreaterThanOrEqual(-1);
        expect(max).toBeLessThanOrEqual(1);
        expect(max - min).toBeGreaterThan(0.8);
        expect(maxStep).toBeLessThan(0.1);
        expect(noise1D(3, 4.25)).toBe(noise1D(3, 4.25));
        expect(noise1D(3, 4.25)).not.toBe(noise1D(4, 4.25));
        expect(noise1D(2, 7)).toBeCloseTo(0, 10); // zero at lattice points
    });

    it("head bob: one vertical peak per step, lateral and roll on half the frequency", () => {
        const out = { x: 0, y: 0, roll: 0 };
        const bob = CAMERA_FX.bob;
        bobOffsets(Math.PI / 2, 1, bob, out);
        expect(out.y).toBeCloseTo(bob.vertical);
        bobOffsets(Math.PI, 1, bob, out);
        expect(out.y).toBeCloseTo(0);
        expect(out.x).toBeCloseTo(bob.lateral);
        expect(out.roll).toBeCloseTo(bob.rollDeg * Math.PI / 180);
        bobOffsets(Math.PI, 0, bob, out);
        expect([out.x, out.y, out.roll]).toEqual([0, 0, 0]);
        expect(approach(1, 0, 8, 1)).toBeCloseTo(Math.exp(-8));
    });
});
