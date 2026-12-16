// [D] config/visuals.js: v7 LOOK (04 §4.2), the composition with RENDER_BUDGET (05 §3.6)
// and the lean test overrides (TEST-1). The legacy v6 look was deleted after F2 (DEAD-1).
import { describe, expect, it } from "vitest";
import {
    ANCHOR_LIGHTING,
    FLASHLIGHT,
    LIGHT_UNITS,
    LIGHTING,
    LOOK,
    LOOK_TEST_OVERRIDES,
    MEDIUM_BUDGET_FALLBACK,
    QUALITY_NAMES,
    RENDER_BUDGET,
    VISUALS,
    VISUALS_V7,
    VISUAL_THEMES,
    renderBudgetFor,
    visualProfile,
} from "../../app/static/js/config.js";

function isColor(value) {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffff;
}

describe("visual configuration", () => {
    it("defines the brightness range", () => {
        expect(LIGHTING.brightness).toEqual({ min: 50, max: 150, default: 100 });
    });

    it("defines distinct render quality budgets", () => {
        expect(VISUALS_V7.quality.high.ssao).toBe(true);
        expect(VISUALS_V7.quality.low.ssao).toBe(false);
        expect(VISUALS_V7.quality.high.pixelRatio).toBeLessThanOrEqual(2);
        expect(VISUALS_V7.quality.high.textureSize).toBeGreaterThan(VISUALS_V7.quality.low.textureSize);
        // DEAD-1: only the shared material constants stay in VISUALS.
        expect(VISUALS.quality).toBeUndefined();
        expect(VISUALS.ssao).toBeUndefined();
        expect(VISUALS.materials.wall.roughness).toBeGreaterThan(0);
    });

    it.each(["low", "medium", "high"])("composes the v7 %s profile from RENDER_BUDGET and LOOK (05 §3.6)", (quality) => {
        expect(VISUALS_V7.quality[quality]).toEqual({ ...renderBudgetFor(quality), ...LOOK[quality] });
        expect(Object.isFrozen(VISUALS_V7.quality[quality])).toBe(true);
    });

    it("falls back to the recommended medium budget until stream A defines one (R-A1)", () => {
        expect(QUALITY_NAMES).toEqual(["low", "medium", "high"]);
        expect(renderBudgetFor("low")).toBe(RENDER_BUDGET.low);
        expect(renderBudgetFor("high")).toBe(RENDER_BUDGET.high);
        expect(renderBudgetFor("medium")).toBe(RENDER_BUDGET.medium ?? MEDIUM_BUDGET_FALLBACK);
        expect(renderBudgetFor("bogus")).toBe(RENDER_BUDGET.high);
        expect(Object.keys(MEDIUM_BUDGET_FALLBACK).sort()).toEqual(Object.keys(RENDER_BUDGET.high).sort());
    });

    it("selects the v7 profile; the lean test overrides only on request (TEST-1)", () => {
        expect(visualProfile("high")).toBe(VISUALS_V7.quality.high);
        expect(visualProfile("medium")).toBe(VISUALS_V7.quality.medium);
        expect(visualProfile("bogus")).toBe(VISUALS_V7.quality.high);
        expect(visualProfile("low", { visuals: "v7" })).toBe(VISUALS_V7.quality.low);
        // The old "legacy" argument no longer selects anything else.
        expect(visualProfile("low", { visuals: "legacy" })).toBe(VISUALS_V7.quality.low);
        const test = visualProfile("high", { visuals: "v7", test: true });
        expect(test).toEqual({ ...VISUALS_V7.quality.high, ...LOOK_TEST_OVERRIDES });
        expect(test.textureSize).toBe(128);
        expect(test.bake).toBe(false);
        expect(Object.isFrozen(test)).toBe(true);
        // Production content (?render=full): ≥ 512 px textures, bake, dressing.
        for (const quality of ["low", "medium", "high"]) {
            const full = visualProfile(quality, { test: false });
            expect(full.textureSize, quality).toBeGreaterThanOrEqual(512);
            expect(full.bake, quality).toBe(true);
            expect(full.kitDensity, quality).toBeGreaterThan(0);
        }
    });
});

describe("v7 look profiles (04 §4.2)", () => {
    it("keeps the ssao meaning and grows budgets from low to high", () => {
        expect(LOOK.high.ssao).toBe(true);
        expect(LOOK.medium.ssao).toBe(true);
        expect(LOOK.low.ssao).toBe(false);
        expect(LOOK.low.aoMode).toBe("off");
        const budgets = [
            "textureSize", "textureSizeSecondary", "ormScale", "decalsDynamic", "decalsStatic", "particlesSmoke",
            "particlesGlow", "dustMotes", "lightCones", "emitters", "kitDensity", "envMapSize", "maxDecalsPerSecond",
            "flashlightShadowSize",
        ];
        for (const key of budgets) {
            expect(LOOK.low[key], key).toBeLessThanOrEqual(LOOK.medium[key]);
            expect(LOOK.medium[key], key).toBeLessThanOrEqual(LOOK.high[key]);
        }
        expect(LOOK.medium.meshCell).toBeLessThanOrEqual(LOOK.low.meshCell);
        expect(["standard", "physical", "physical-sheen"]).toEqual(
            ["low", "medium", "high"].map((quality) => LOOK[quality].creatureShading),
        );
    });

    it("disables bake and dressing in test mode and freezes the config", () => {
        expect(LOOK_TEST_OVERRIDES.bake).toBe(false);
        expect(LOOK_TEST_OVERRIDES.kitDensity).toBe(0);
        expect(LOOK_TEST_OVERRIDES.textureSize).toBe(128);
        expect(Object.isFrozen(LOOK.high.gtao)).toBe(true);
        expect(Object.isFrozen(VISUAL_THEMES[0].grade.slope)).toBe(true);
        expect(LIGHT_UNITS.candelaScale).toBe(0.04);
        expect(ANCHOR_LIGHTING.ceilingInset).toBe(0.22);
    });

    it("defines the flashlight (04 §5.6)", () => {
        expect(FLASHLIGHT.candela).toBe(2200); // round 2: hot spot with a wide spill (VIS-5 had 1400 as a flat disk)
        expect(FLASHLIGHT.decay).toBeLessThan(2);
        expect(FLASHLIGHT.bounce.max).toBeLessThanOrEqual(0.25);
        expect(FLASHLIGHT.near.range).toBe(3.5);
        expect(FLASHLIGHT.cookieSize).toBe(256);
        expect(FLASHLIGHT.defaultOn).toBe(true);
        expect(Object.isFrozen(FLASHLIGHT.offset)).toBe(true);
    });

    it("defines 9 valid sector themes", () => {
        expect(VISUAL_THEMES).toHaveLength(9);
        VISUAL_THEMES.forEach((theme, index) => {
            expect(theme.sector).toBe(index + 1);
            expect(theme.mainK).toBeGreaterThanOrEqual(1800);
            expect(theme.mainK).toBeLessThanOrEqual(10000);
            expect(theme.floorE).toBeGreaterThan(0);
            expect(theme.deadRatio).toBeGreaterThanOrEqual(0);
            expect(theme.faultyRatio).toBeGreaterThanOrEqual(0);
            expect(theme.deadRatio + theme.faultyRatio).toBeLessThanOrEqual(1);
            expect(isColor(theme.emergency.color)).toBe(true);
            expect(theme.emergency.cd).toBeGreaterThan(0);
            expect(["pulse", "alarm"]).toContain(theme.emergency.flicker);
            expect(theme.wallCd).toBe(120);
            expect(isColor(theme.fog.color)).toBe(true);
            expect(theme.fog.density).toBeGreaterThan(0);
            expect(theme.fog.density).toBeLessThan(0.05);
            expect(theme.ambientFloor).toBeGreaterThan(0);
            expect(typeof theme.haze).toBe("boolean");
            for (const key of ["slope", "offset", "power"]) {
                expect(theme.grade[key]).toHaveLength(3);
            }
            expect(theme.grade.contrast).toBe(1.06);
            expect(theme.grade.saturation).toBeGreaterThan(0.8);
            expect(theme.emitters.steam).toBeGreaterThan(0);
            expect(theme.emitters.sparks).toBeGreaterThan(0);
        });
    });
});
