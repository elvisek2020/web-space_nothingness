// [A] render/install.js (05 §3.4, §5.2): the FixedLightPool, the A2 prewarm, room
// visibility hooks, pipeline profiles, frame cap and instanced projectiles (no flags since F2).
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, EVENTS } from "../../app/static/js/core/events.js";
import { perf } from "../../app/static/js/core/perf.js";
import { createProviders } from "../../app/static/js/game/providers.js";
import { installRender } from "../../app/static/js/render/install.js";
import { FixedLightPool, countSceneLights } from "../../app/static/js/render/light-pool.js";
import { configurePipeline, getPipelineConfig } from "../../app/static/js/render/pipeline.js";
import { FrameRateCap } from "../../app/static/js/render/frame-pacing.js";
import { ProjectileRenderer } from "../../app/static/js/render/projectile-renderer.js";
import { configureProjectileRenderer, getProjectileRendererFactory } from "../../app/static/js/player.js";
import { flickerFactor } from "../../app/static/js/visuals/flicker.js";

function poolCtx(quality, test = true) {
    return {
        providers: createProviders(),
        flags: { test, fullRender: !test, debug: false },
        quality,
        scene: new THREE.Scene(),
        rendering: { quality },
    };
}

describe("installRender", () => {
    // Pool installs set module-level hooks (pipeline profiles, projectile renderer).
    afterEach(() => {
        configurePipeline(null);
        configureProjectileRenderer(null);
    });

    it("installs the A2 prewarm and the player's specimen factory next to INT's (01 §4.3)", async () => {
        const ctx = poolCtx("high");
        const missingPrewarm = ctx.providers.prewarm;
        await installRender(ctx);
        expect(ctx.providers.prewarm).not.toBe(missingPrewarm);
        expect(typeof ctx.providers.prewarm.ensureSessionWarm).toBe("function");
        const names = ctx.providers.warmupSpecimens.map((factory) => factory.specimenName || factory.name);
        // F2: render/legacy-specimens.js is gone; INT, B, C and D register their own objects.
        expect(names).toEqual(["int-pickups", "int-systems", "player"]);
        expect(ctx.providers.warmupSpecimens[2]({ player: null })).toBeNull();
    });

    it("installs the room visibility hooks and the roomCulling system (A5)", async () => {
        const ctx = poolCtx("high");
        const before = ctx.providers.levelSystems.length;
        await installRender(ctx);
        expect(typeof ctx.visibility.isRoomActive).toBe("function");
        expect(typeof ctx.visibility.track).toBe("function");
        // Without a sector every room counts as active (the AI never under-simulates).
        expect(ctx.visibility.isRoomActive(0)).toBe(true);
        const added = ctx.providers.levelSystems.slice(before);
        const culling = added.find((factory) => factory.id === "roomCulling");
        expect(culling).toBeTruthy();
        // A world without portal visibility: no system.
        expect(culling.create(ctx, { world: { rooms: [] } })).toBeNull();
    });

    it("ends the watchdog baseline when the sector is disposed", async () => {
        const ctx = { ...poolCtx("low"), bus: new EventBus({ rethrow: true }) };
        await installRender(ctx);
        perf.setProgramBaseline([{ id: 1 }]);
        expect(perf.programsBaseline).toBe(1);
        ctx.bus.emit(EVENTS.levelDisposed, { index: 0 });
        expect(perf.programsBaseline).toBeNull();
    });

    it.each([["high", 6, 2, 1], ["low", 3, 1, 0]])(
        "creates a FixedLightPool with the %s budget of the pipeline quality",
        async (quality, pointStatic, pointTransient, shadowSpot) => {
            const ctx = poolCtx(quality);
            await installRender(ctx);
            const pool = ctx.providers.lightPool(ctx);
            expect(pool).toBeInstanceOf(FixedLightPool);
            expect(pool.kind).toBe("fixed");
            expect(pool.budget).toMatchObject({ pointStatic, pointTransient, spot: 1, shadowPoint: 0, shadowSpot });
            expect(countSceneLights(ctx.scene, {})).toMatchObject({
                point: pointStatic + pointTransient, spot: 1, ambient: 1, hemisphere: 1, shadowCasting: shadowSpot,
            });
        },
    );

    it("injects stream D's flicker curves (R-A4)", async () => {
        const ctx = poolCtx("high");
        await installRender(ctx);
        const pool = ctx.providers.lightPool(ctx);
        expect(pool._flickerFactor).toBe(flickerFactor);
    });

    describe("A3/A4 hooks (01 §4.6, §4.7)", () => {
        afterEach(() => {
            configurePipeline(null);
            configureProjectileRenderer(null);
            vi.unstubAllGlobals();
        });

        it("test mode: pipeline profiles without adaptive resolution, no fps cap, instanced projectiles", async () => {
            const ctx = { ...poolCtx("low"), loop: { frameCap: null } };
            await installRender(ctx);
            expect(getPipelineConfig()).toMatchObject({ adaptive: false, test: true });
            expect(typeof getPipelineConfig().detectTier).toBe("function");
            expect(typeof getPipelineConfig().AdaptiveResolution).toBe("function");
            expect(ctx.loop.frameCap).toBeNull();
            expect(ctx.quality).toBe("low"); // tests choose their profile explicitly
            const renderer = getProjectileRendererFactory()(ctx.scene);
            expect(renderer).toBeInstanceOf(ProjectileRenderer);
            expect(renderer.capacity).toBe(128);
            expect(renderer.group.parent).toBe(ctx.scene);
        });

        it("production: adaptive resolution, frame pacing cap (uncapped with ?debug=1&fps=uncapped)", async () => {
            const ctx = { ...poolCtx("high", false), loop: { frameCap: null } };
            await installRender(ctx);
            expect(getPipelineConfig()).toMatchObject({ adaptive: true, test: false });
            expect(ctx.loop.frameCap).toBeInstanceOf(FrameRateCap);
            expect(ctx.loop.frameCap.config).toMatchObject({ enabled: true, minFps: 57, sampleFrames: 90 });

            vi.stubGlobal("location", { search: "?debug=1&fps=uncapped" });
            const debug = { ...poolCtx("high", false), flags: { test: false, fullRender: false, debug: true }, loop: { frameCap: null } };
            await installRender(debug);
            expect(debug.loop.frameCap.config.enabled).toBe(false);
        });

        it("the light pool takes the integrated GPU budget from the pipeline's tier", async () => {
            const ctx = poolCtx("high");
            ctx.rendering = { quality: "high", tier: "integrated" };
            await installRender(ctx);
            const pool = ctx.providers.lightPool(ctx);
            expect(pool.budget).toMatchObject({ pointStatic: 5, pointTransient: 2, spot: 1, shadowSpot: 1 });
            expect(pool.getSpot(0).shadow.mapSize.x).toBe(768);
        });
    });
});
