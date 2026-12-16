import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
    LIGHT_UNITS,
    candelaToThree,
    hexToLinearRGB,
    kelvinToHex,
    kelvinToLinearRGB,
    lensRadiance,
    linearRGBToHex,
    mountIntensity,
    nitsToThree,
    rangeFor,
} from "../../app/static/js/visuals/photometry.js";

describe("visuals photometry", () => {
    it("white balances 5500 K to neutral white", () => {
        const c = kelvinToLinearRGB(5500);
        expect(c.r).toBeCloseTo(1, 2);
        expect(Math.abs(c.g - 1)).toBeLessThanOrEqual(0.01);
        expect(Math.abs(c.b - 1)).toBeLessThanOrEqual(0.01);
        expect(kelvinToHex(5500)).toBe(0xffffff);
        expect(LIGHT_UNITS.whiteBalanceK).toBe(5500);
    });

    it("makes warm light red-heavy and cold light blue-heavy", () => {
        const warm = kelvinToLinearRGB(2700);
        expect(warm.r).toBeGreaterThan(warm.g);
        expect(warm.g).toBeGreaterThan(warm.b);
        const cold = kelvinToLinearRGB(6500);
        expect(cold.b).toBeGreaterThan(cold.g);
        expect(cold.g).toBeGreaterThan(cold.r);
    });

    it("matches the white balance table of the design (04 §5.1)", () => {
        const table = {
            2200: [1, 0.34, 0.028],
            2700: [1, 0.452, 0.131],
            3500: [1, 0.623, 0.363],
            4000: [1, 0.724, 0.521],
            5000: [1, 0.912, 0.842],
            5600: [0.97, 0.986, 1],
            6500: [0.766, 0.893, 1],
        };
        for (const [kelvin, expected] of Object.entries(table)) {
            const c = kelvinToLinearRGB(Number(kelvin));
            expect(Math.abs(c.r - expected[0])).toBeLessThanOrEqual(0.005);
            expect(Math.abs(c.g - expected[1])).toBeLessThanOrEqual(0.005);
            expect(Math.abs(c.b - expected[2])).toBeLessThanOrEqual(0.005);
            expect(Math.max(c.r, c.g, c.b)).toBeCloseTo(1, 6);
        }
    });

    it("writes into a provided THREE.Color without allocating a new object", () => {
        const color = new THREE.Color();
        const result = kelvinToLinearRGB(3500, 5500, color);
        expect(result).toBe(color);
        expect(color.r).toBe(1);
        expect(color.g).toBeCloseTo(0.623, 2);
    });

    it("converts candela, nits and mount heights", () => {
        expect(candelaToThree(2400)).toBe(96);
        expect(candelaToThree(120)).toBeCloseTo(4.8, 10);
        expect(nitsToThree(100)).toBeCloseTo(4, 10);
        expect(mountIntensity(0.9, 3)).toBe(8.1);
        expect(mountIntensity(0.8, 9.78)).toBeCloseTo(0.8 * 9.78 * 9.78, 10);
    });

    it("clamps the light range between 6 and 18 m", () => {
        expect(rangeFor(0.5)).toBe(6);
        expect(rangeFor(3)).toBeCloseTo(10.6, 10);
        expect(rangeFor(10)).toBe(18);
    });

    it("compresses lens radiance to at most 16", () => {
        expect(lensRadiance(8.1, 1.3 * 0.16)).toBeCloseTo((8.1 / 0.208) * 0.15, 10);
        expect(lensRadiance(1000, 0.01)).toBe(16);
        expect(lensRadiance(36, 0.0196)).toBeLessThanOrEqual(16);
        expect(lensRadiance(10, 0)).toBe(0);
    });

    it("encodes linear colours exactly like THREE.Color#getHex", () => {
        const color = new THREE.Color();
        const samples = [
            [0, 0, 0], [1, 1, 1], [0.3, 0.7, 0.01], [0.002, 0.5, 0.9], [0.18, 0.18, 0.18], [1, 0.452, 0.131],
        ];
        for (const [r, g, b] of samples) {
            color.setRGB(r, g, b, THREE.LinearSRGBColorSpace);
            expect(linearRGBToHex(r, g, b)).toBe(color.getHex());
        }
        for (const kelvin of [2200, 2700, 4300, 6500]) {
            const c = kelvinToLinearRGB(kelvin);
            color.setRGB(c.r, c.g, c.b, THREE.LinearSRGBColorSpace);
            expect(kelvinToHex(kelvin)).toBe(color.getHex());
        }
    });

    it("round trips hex colours through linear RGB", () => {
        for (const hex of [0xff8a2a, 0xff2a1a, 0x5fd8ff, 0xff3355, 0x123456]) {
            const c = hexToLinearRGB(hex);
            expect(linearRGBToHex(c.r, c.g, c.b)).toBe(hex);
        }
    });
});
