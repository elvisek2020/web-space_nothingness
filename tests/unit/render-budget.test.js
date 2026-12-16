// [A] config/render-budget.js (01 §4.2, §4.7, §9): light budgets of FixedLightPool and the A4 pipeline profiles.
import { describe, expect, it } from "vitest";
import {
    MAX_LIGHTS_PER_FRAGMENT,
    RENDER_BUDGET,
    lightBudgetFor,
    pipelineProfileFor,
} from "../../app/static/js/config/render-budget.js";
import { RENDER_BUDGET as BARREL_RENDER_BUDGET, VISUALS_V7 } from "../../app/static/js/config.js";
import { lightsPerFragment, validateLightBudget } from "../../app/static/js/render/light-pool.js";

const PROFILES = ["high", "low"];

describe("RENDER_BUDGET", () => {
    it("is re-exported by the config barrel and deeply frozen", () => {
        expect(BARREL_RENDER_BUDGET).toBe(RENDER_BUDGET);
        expect(Object.isFrozen(RENDER_BUDGET)).toBe(true);
        expect(Object.isFrozen(RENDER_BUDGET.high)).toBe(true);
        expect(Object.isFrozen(RENDER_BUDGET.lights.high)).toBe(true);
        expect(Object.isFrozen(RENDER_BUDGET.tierOverrides.integrated.lights)).toBe(true);
    });

    it("keeps the per-profile keys merged into the v7 look profiles (VISUALS_V7)", () => {
        expect(Object.keys(RENDER_BUDGET.high).sort()).toEqual(["anisotropy", "msaaSamples", "pixelRatio", "shadows"]);
        expect(Object.keys(RENDER_BUDGET.low).sort()).toEqual(["anisotropy", "msaaSamples", "pixelRatio", "shadows"]);
        PROFILES.forEach((profile) => {
            expect(VISUALS_V7.quality[profile]).toMatchObject(RENDER_BUDGET[profile]);
            expect(VISUALS_V7.quality[profile].lights).toBeUndefined();
        });
    });

    it.each(PROFILES)("%s light budget stays within lights per fragment and has no point shadows", (profile) => {
        const lights = RENDER_BUDGET.lights[profile];
        expect(validateLightBudget(lights, MAX_LIGHTS_PER_FRAGMENT[profile])).toEqual([]);
        expect(lights.shadowPoint).toBe(0);
        expect(lights.spot).toBeGreaterThanOrEqual(1); // spot 0 = flashlight (stream D)
        expect(lights.pointTransient).toBeGreaterThanOrEqual(1); // slot 0 = muzzle flash
    });

    it("caps lights per fragment at 9 (high) and 5 (low), as measured in 01 §2.2", () => {
        expect(MAX_LIGHTS_PER_FRAGMENT).toEqual({ high: 9, integrated: 9, low: 5 });
        expect(lightsPerFragment(RENDER_BUDGET.lights.high)).toBe(9);
        expect(lightsPerFragment(RENDER_BUDGET.lights.low)).toBe(5);
        expect(lightsPerFragment(RENDER_BUDGET.tierOverrides.integrated.lights)).toBeLessThanOrEqual(9);
    });

    it("gives the shadow-casting spot a shadow map only where shadows are on", () => {
        expect(RENDER_BUDGET.shadowMapSize.high).toBe(1024);
        expect(RENDER_BUDGET.shadowMapSize.low).toBe(0);
        expect(RENDER_BUDGET.lights.low.shadowSpot).toBe(0);
        expect(RENDER_BUDGET.low.shadows).toBe(false);
        expect(RENDER_BUDGET.lights.high.shadowSpot).toBe(1);
        expect(RENDER_BUDGET.high.shadows).toBe(true);
    });
});

describe("lightBudgetFor", () => {
    it("returns the profile's lights plus the shadow map size, frozen", () => {
        const high = lightBudgetFor("high");
        expect(high).toEqual({ pointStatic: 6, pointTransient: 2, spot: 1, shadowPoint: 0, shadowSpot: 1, shadowMapSize: 1024 });
        expect(Object.isFrozen(high)).toBe(true);
        expect(lightBudgetFor("low")).toEqual({
            pointStatic: 3, pointTransient: 1, spot: 1, shadowPoint: 0, shadowSpot: 0, shadowMapSize: 0,
        });
    });

    it("applies the integrated GPU override to high only and falls back to high for unknown profiles", () => {
        expect(lightBudgetFor("high", { tier: "integrated" })).toEqual({
            ...RENDER_BUDGET.tierOverrides.integrated.lights,
            shadowMapSize: 768,
        });
        expect(lightBudgetFor("low", { tier: "integrated" })).toEqual(lightBudgetFor("low"));
        expect(lightBudgetFor("high", { tier: "discrete" })).toEqual(lightBudgetFor("high"));
        expect(lightBudgetFor("medium")).toEqual(lightBudgetFor("high"));
        expect(lightBudgetFor(undefined)).toEqual(lightBudgetFor("high"));
    });
});

describe("pipelineProfileFor (01 §4.7, A4)", () => {
    it("matches the profile table of 01 §4.7", () => {
        expect(pipelineProfileFor("high")).toMatchObject({
            quality: "high", tier: "discrete", pixelRatio: 1.5, msaaSamples: 4, composer: true, shadows: true,
            anisotropy: 8, cameraFar: 70, ao: true, aoMinRenderScale: 0.85, shadowMapSize: 1024,
            renderScale: { min: 0.6, max: 1, start: 1 },
        });
        expect(pipelineProfileFor("low")).toMatchObject({
            quality: "low", pixelRatio: 1, msaaSamples: 0, composer: false, shadows: false, anisotropy: 2,
            cameraFar: 55, ao: false, shadowMapSize: 0, renderScale: { min: 0.5, max: 1, start: 0.9 },
        });
        expect(Object.isFrozen(pipelineProfileFor("high").renderScale)).toBe(true);
    });

    it("applies the integrated override to high only", () => {
        expect(pipelineProfileFor("high", { tier: "integrated" })).toMatchObject({
            tier: "integrated", pixelRatio: 1.25, msaaSamples: 2, anisotropy: 4, cameraFar: 60, ao: false,
            composer: true, shadows: true, shadowMapSize: 768, renderScale: { min: 0.6, max: 1, start: 0.8 },
        });
        expect(pipelineProfileFor("low", { tier: "integrated" })).toMatchObject({
            ...pipelineProfileFor("low"), tier: "integrated",
        });
    });

    it("starts software renderers at 0.7 within the profile's range and falls back to high", () => {
        // softMin (PERF-1): the display cadence alone never lowers the scale below it.
        expect(pipelineProfileFor("high", { tier: "software" }).renderScale).toEqual({ min: 0.6, max: 1, start: 0.7, softMin: 0.85 });
        expect(pipelineProfileFor("low", { tier: "software" }).renderScale).toEqual({ min: 0.5, max: 1, start: 0.7, softMin: 0.75 });
        expect(RENDER_BUDGET.pipeline.high.renderScale.softMin).toBe(RENDER_BUDGET.pipeline.high.aoMinRenderScale);
        expect(pipelineProfileFor("medium")).toMatchObject({ quality: "high", pixelRatio: 1.5 });
        expect(pipelineProfileFor("high", { tier: "bogus" }).tier).toBe("discrete");
    });

    it.each(["high", "low"])("%s keeps min ≤ start ≤ max, no point shadows and a far plane", (quality) => {
        ["discrete", "integrated", "software"].forEach((tier) => {
            const profile = pipelineProfileFor(quality, { tier });
            expect(profile.renderScale.min).toBeLessThanOrEqual(profile.renderScale.start);
            expect(profile.renderScale.start).toBeLessThanOrEqual(profile.renderScale.max);
            expect(profile.pixelRatio).toBeLessThanOrEqual(RENDER_BUDGET[quality].pixelRatio);
            expect(profile.cameraFar).toBeGreaterThan(40);
            expect(lightBudgetFor(quality, { tier }).shadowPoint).toBe(0);
            if (!profile.composer) expect(profile.msaaSamples).toBe(0);
        });
    });

    it("defines the gates of 01 §5 and the frame pacing", () => {
        expect(RENDER_BUDGET.drawCalls.high.total).toBe(230);
        expect(RENDER_BUDGET.drawCalls.low.total).toBe(140);
        expect(RENDER_BUDGET.programs).toEqual({ high: 48, low: 32 });
        // A5 (N11): triangles of the main pass and drawables of the visible rooms.
        expect(RENDER_BUDGET.triangles).toEqual({ high: 600000, low: 350000 });
        expect(RENDER_BUDGET.meshes).toEqual({ high: 400, low: 300 });
        for (const quality of ["high", "low"]) {
            const calls = RENDER_BUDGET.drawCalls[quality];
            expect(calls.main).toBeLessThanOrEqual(calls.total);
            expect(calls.main + calls.shadow + calls.post).toBeLessThanOrEqual(calls.total);
        }
        // PERF-1: the cap may only produce cadences of ~60 fps or more, with sub-vsync slack.
        expect(RENDER_BUDGET.frameCap.minFps).toBeGreaterThanOrEqual(55);
        expect(RENDER_BUDGET.frameCap.minFps).toBeLessThanOrEqual(60);
        expect(RENDER_BUDGET.frameCap.toleranceRatio).toBeGreaterThan(0);
        expect(RENDER_BUDGET.frameCap.toleranceRatio).toBeLessThan(1);
        expect(RENDER_BUDGET.frameCap.targetIntervalMs).toBeCloseTo(1000 / 60, 1);
    });
});
