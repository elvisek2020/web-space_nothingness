import { describe, expect, it } from "vitest";
import {
    aimLob,
    arcApex,
    arcPosition,
    createAim,
    flightTime,
    interceptTime,
    leadTarget,
    lobVelocity,
    predictPosition,
} from "../../app/static/js/ai/ballistics.js";
import { calculateBallisticVelocity, positionOnBallisticArc } from "../../app/static/js/stalker-physics.js";
import { mulberry32 } from "./ai-helpers.js";

describe("interceptTime / leadTarget", () => {
    it("stationary target: t = distance / speed", () => {
        expect(interceptTime(6, 8, 0, 0, 5)).toBeCloseTo(2, 12);
        expect(interceptTime(0, 0, 3, 0, 5)).toBe(0);
    });

    it("a projectile aimed at the lead point meets the moving target", () => {
        const rng = mulberry32(3);
        for (let trial = 0; trial < 200; trial += 1) {
            const sx = rng() * 20 - 10;
            const sz = rng() * 20 - 10;
            const tx = rng() * 20 - 10;
            const tz = rng() * 20 - 10;
            const vx = rng() * 8 - 4;
            const vz = rng() * 8 - 4;
            const speed = 9 + rng() * 10;
            const aim = leadTarget(sx, sz, tx, tz, vx, vz, speed, 1, createAim());
            expect(aim.hit).toBe(true);
            // The projectile flies straight to the aim point at `speed`, the target arrives at the same time.
            expect(Math.hypot(aim.x - sx, aim.z - sz) / speed).toBeCloseTo(aim.t, 9);
            expect(Math.hypot(tx + vx * aim.t - aim.x, tz + vz * aim.t - aim.z)).toBeLessThan(1e-9);
        }
    });

    it("partial lead (factor 0.6) aims between the target and the full lead", () => {
        const full = leadTarget(0, 0, 10, 0, 0, 4, 12, 1);
        const partial = leadTarget(0, 0, 10, 0, 0, 4, 12, 0.6);
        expect(partial.t).toBeCloseTo(full.t, 12);
        expect(partial.z).toBeCloseTo(full.z * 0.6, 12);
        expect(predictPosition(1, 2, 3, 4, 2, 0.5).x).toBe(4);
    });

    it("an escaping target faster than the projectile has no intercept", () => {
        expect(interceptTime(10, 0, 8, 0, 5)).toBe(Infinity);
        const aim = leadTarget(0, 0, 10, 0, 8, 0, 5, 1);
        expect(aim.hit).toBe(false);
        expect(aim.x).toBe(10);
        expect(aim.t).toBeCloseTo(2, 12);
    });
});

describe("lobbed shots", () => {
    it("lobVelocity uses the stalker-physics formula and lands on the target", () => {
        const start = { x: 1, y: 1.2, z: -2 };
        const target = { x: 9, y: 0.3, z: 5 };
        const out = lobVelocity(start.x, start.y, start.z, target.x, target.y, target.z, 0.9, 9);
        const reference = calculateBallisticVelocity(start, target, 0.9, 9);
        expect(out.vx).toBeCloseTo(reference.x, 12);
        expect(out.vy).toBeCloseTo(reference.y, 12);
        expect(out.vz).toBeCloseTo(reference.z, 12);
        expect(out.t).toBe(0.9);
        const landing = positionOnBallisticArc(start, { x: out.vx, y: out.vy, z: out.vz }, out.t, 9);
        expect(landing.x).toBeCloseTo(target.x, 9);
        expect(landing.y).toBeCloseTo(target.y, 9);
        expect(landing.z).toBeCloseTo(target.z, 9);
        expect(() => lobVelocity(0, 0, 0, 1, 0, 1, 0)).toThrow(RangeError);
    });

    it("a low ceiling flattens the arc (apex below ceiling − margin) and still hits", () => {
        const out = lobVelocity(0, 1.4, 0, 14, 0.4, 0, 1.1, 9, 2.6); // free apex would be 2.31 m
        expect(out.t).toBeLessThan(1.1);
        expect(out.apex).toBeLessThanOrEqual(2.6 - 0.6 + 1e-9);
        const landing = arcPosition(0, 1.4, 0, out.vx, out.vy, out.vz, out.t, 9);
        expect(landing.x).toBeCloseTo(14, 9);
        expect(landing.y).toBeCloseTo(0.4, 9);
        expect(arcApex(1.4, out.vy, 9)).toBeCloseTo(out.apex, 12);
    });

    it("spit flight time grows with distance (0.6–1.1 s over 6–16 m)", () => {
        expect(flightTime(2)).toBe(0.6);
        expect(flightTime(6)).toBe(0.6);
        expect(flightTime(11)).toBeCloseTo(0.85, 12);
        expect(flightTime(16)).toBe(1.1);
        expect(flightTime(30)).toBe(1.1);
    });

    it("aimLob leads a moving target by factor × flight time and lands there", () => {
        const out = aimLob(0, 1.5, 0, 10, 0.5, 0, 0, 3, { factor: 0.6 });
        const t = out.t;
        expect(t).toBeGreaterThanOrEqual(0.6);
        expect(t).toBeLessThanOrEqual(1.1);
        expect(out.x).toBeCloseTo(10, 9);
        expect(out.z).toBeCloseTo(3 * t * 0.6, 6);
        const landing = arcPosition(0, 1.5, 0, out.vx, out.vy, out.vz, t, 9);
        expect(landing.x).toBeCloseTo(out.x, 9);
        expect(landing.z).toBeCloseTo(out.z, 9);
        expect(landing.y).toBeCloseTo(0.5, 9);
        // Under a ceiling the lead is recomputed for the shorter flight.
        const low = aimLob(0, 1.5, 0, 14, 0.5, 0, 0, 3, { factor: 0.6, ceilingY: 2.6 });
        expect(low.t).toBeLessThan(flightTime(14));
        expect(low.apex).toBeLessThanOrEqual(2.6 - 0.6 + 1e-9);
        expect(low.z).toBeCloseTo(3 * low.t * 0.6, 9);
    });
});
