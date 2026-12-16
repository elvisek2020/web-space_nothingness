import { describe, expect, it } from "vitest";
import {
    EXPOSURE_DEFAULTS,
    ExposureController,
    estimateLuminance,
    exposureTarget,
} from "../../app/static/js/visuals/exposure.js";

describe("visuals exposure", () => {
    it("maps luminance to a monotonic target within 0.8–1.8", () => {
        let previous = Infinity;
        for (let exponent = -6; exponent <= 3; exponent += 0.05) {
            const target = exposureTarget(10 ** exponent);
            expect(target).toBeLessThanOrEqual(previous);
            expect(target).toBeGreaterThanOrEqual(0.8);
            expect(target).toBeLessThanOrEqual(1.8);
            previous = target;
        }
        expect(exposureTarget(0)).toBe(1.8);
        expect(exposureTarget(Number.NaN)).toBe(1.8);
        expect(exposureTarget(100)).toBe(0.8);
        expect(exposureTarget(EXPOSURE_DEFAULTS.key)).toBeCloseTo(1, 10); // VIS-1: key 0.03
        expect(EXPOSURE_DEFAULTS.key).toBeCloseTo(0.03, 10);
    });

    it("adapts to light faster than to darkness", () => {
        const toLight = new ExposureController({ initial: 1.8 });
        const toDark = new ExposureController({ initial: 0.8 });
        for (let i = 0; i < 30; i += 1) {
            toLight.update(1 / 60, 10);
            toDark.update(1 / 60, 0);
        }
        const lightProgress = (1.8 - toLight.value) / (1.8 - 0.8);
        const darkProgress = (toDark.value - 0.8) / (1.8 - 0.8);
        expect(lightProgress).toBeGreaterThan(darkProgress);
        expect(lightProgress).toBeCloseTo(1 - Math.exp(-0.5 / EXPOSURE_DEFAULTS.tauBright), 2);
        expect(darkProgress).toBeCloseTo(1 - Math.exp(-0.5 / EXPOSURE_DEFAULTS.tauDark), 2);
    });

    it("converges to the target and stays within the limits", () => {
        const controller = new ExposureController();
        for (let i = 0; i < 600; i += 1) {
            const value = controller.update(1 / 60, 0.0001);
            expect(value).toBeGreaterThanOrEqual(0.8);
            expect(value).toBeLessThanOrEqual(1.8);
        }
        expect(controller.value).toBeCloseTo(1.8, 2);
        const before = controller.value;
        expect(controller.update(0, 10)).toBe(before);
        expect(controller.target).toBe(0.8);
        expect(controller.reset()).toBe(1);
        expect(controller.value).toBe(1);
    });

    it("estimates luminance from the baked field and assigned anchors", () => {
        const lamp = { x: 0, y: 3, z: 0, intensity: 8, range: 10, distribution: 1, direction: { x: 0, y: -1, z: 0 } };
        const base = estimateLuminance(0.1, [], 0, 0, 1.6, 0);
        expect(base).toBeCloseTo((0.1 * 0.3) / Math.PI, 10);

        const below = estimateLuminance(0.1, [lamp], 1, 0, 1.6, 0);
        const further = estimateLuminance(0.1, [lamp], 1, 3, 1.6, 0);
        expect(below).toBeGreaterThan(further);
        expect(further).toBeGreaterThan(base);

        const above = estimateLuminance(0.1, [lamp], 1, 0, 4, 0);
        expect(above).toBeCloseTo(base, 10); // a downward fixture does not light the viewer above it

        expect(estimateLuminance(0.1, [{ ...lamp, dead: true }], 1, 0, 1.6, 0)).toBeCloseTo(base, 10);
        expect(estimateLuminance(0.1, [{ ...lamp, powerScale: 0 }], 1, 0, 1.6, 0)).toBeCloseTo(base, 10);
        expect(estimateLuminance(0.1, [lamp], 0, 0, 1.6, 0)).toBeCloseTo(base, 10);
        expect(estimateLuminance(0.1, [lamp], 1, 20, 1.6, 0)).toBeCloseTo(base, 10); // out of range

        const omni = { ...lamp, distribution: 0 };
        expect(estimateLuminance(0, [omni], 1, 0, 4, 0)).toBeGreaterThan(0);
    });
});
