// [A] render/pipeline.js A4 profiles (01 §4.7, §4.8): what a pipeline builds, the far
// plane for the fog, render scale, AO threshold and adaptive sampling. The WebGL
// renderer cannot run in Node, so the methods run on a prototype instance with stubs.
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pipelineProfileFor } from "../../app/static/js/config/render-budget.js";
import { AdaptiveResolution } from "../../app/static/js/render/adaptive-resolution.js";
import {
    AO_HYSTERESIS,
    FOG_EXP2_CLEAR,
    PIPELINE_FOG,
    RenderingPipeline,
    configurePipeline,
    fogFarFor,
    getPipelineConfig,
    pipelineSetup,
} from "../../app/static/js/render/pipeline.js";

const V7 = Object.freeze({ AdaptiveResolution, adaptive: true, test: false });

describe("pipelineSetup", () => {
    it("uses the A4 profiles without configurePipeline() too (F2: the v6 pipeline is gone)", () => {
        expect(pipelineSetup("high")).toMatchObject({
            composer: true, shadows: true, antialias: false, adaptive: false,
            pixelRatioCap: pipelineProfileFor("high").pixelRatio, msaaSamples: pipelineProfileFor("high").msaaSamples,
        });
        expect(pipelineSetup("low", { lean: true })).toMatchObject({ composer: false, shadows: false, antialias: false });
        expect(pipelineSetup("high", { lean: true }).antialias).toBe(true);
        expect(pipelineSetup("high")).not.toHaveProperty("v7");
    });

    it("high: composer with 4× MSAA, DPR cap 1.5, shadows, AO, adaptive from 1.0", () => {
        expect(pipelineSetup("high", { config: V7 })).toMatchObject({
            composer: true, antialias: false, shadows: true, pixelRatioCap: 1.5, msaaSamples: 4,
            ssao: true, renderScale: 1, adaptive: true,
        });
    });

    it("low: straight into the canvas with antialias in the context, no shadows, no AO, start 0.9", () => {
        expect(pipelineSetup("low", { config: V7 })).toMatchObject({
            composer: false, antialias: true, shadows: false, pixelRatioCap: 1, msaaSamples: 0,
            ssao: false, renderScale: 0.9, adaptive: true,
        });
    });

    it("integrated high: 2× MSAA, DPR 1.25, no AO pass, start 0.8; software starts at 0.7", () => {
        expect(pipelineSetup("high", { config: V7, tier: "integrated" })).toMatchObject({
            msaaSamples: 2, pixelRatioCap: 1.25, ssao: false, renderScale: 0.8,
        });
        expect(pipelineSetup("high", { config: V7, tier: "software" })).toMatchObject({ ssao: true, renderScale: 0.7 });
    });

    it("test mode keeps the scale at 1 and no adaptive controller; lean keeps the plain context", () => {
        const test = { ...V7, test: true };
        expect(pipelineSetup("low", { config: test })).toMatchObject({ composer: false, antialias: true, renderScale: 1, adaptive: false });
        expect(pipelineSetup("low", { config: test, lean: true })).toMatchObject({
            composer: false, shadows: false, antialias: false, renderScale: 1, adaptive: false,
        });
        expect(pipelineSetup("high", { config: { adaptive: true } }).adaptive).toBe(false); // no class given
    });
});

describe("fogFarFor", () => {
    it("puts the far plane where FogExp2 hides everything (≥ 0.995)", () => {
        const fog = new THREE.FogExp2(0, 0.033);
        const far = fogFarFor(fog, 70, 180);
        expect(far).toBe(70);
        expect(1 - Math.exp(-((0.033 * far) ** 2))).toBeGreaterThan(0.995);
        expect(fogFarFor(new THREE.FogExp2(0, 0.022), 70, 180)).toBeCloseTo(FOG_EXP2_CLEAR / 0.022);
        expect(fogFarFor(new THREE.FogExp2(0, 0.005), 70, 180)).toBe(180);
    });

    it("uses the linear fog's far distance and keeps the camera's far without fog", () => {
        expect(fogFarFor(new THREE.Fog(0, 32, 92), 70, 180)).toBe(92);
        expect(fogFarFor(new THREE.Fog(0, 10, 40), 55, 180)).toBe(55);
        expect(fogFarFor(null, 70, 180)).toBe(180);
    });

    it("the session fog default needs about 105 m", () => {
        expect(FOG_EXP2_CLEAR / PIPELINE_FOG.density).toBeCloseTo(105, 0);
    });
});

describe("configurePipeline", () => {
    afterEach(() => configurePipeline(null));

    it("stores a frozen copy and null restores the defaults", () => {
        expect(getPipelineConfig()).toBeNull();
        const config = configurePipeline({ adaptive: true });
        expect(Object.isFrozen(config)).toBe(true);
        expect(getPipelineConfig()).toBe(config);
        configurePipeline(null);
        expect(getPipelineConfig()).toBeNull();
    });
});

/** RenderingPipeline methods on stubs (no WebGL in Node). */
function stubPipeline(quality = "high", { tier = "discrete", ao = true, adaptive = true } = {}) {
    const pipeline = Object.create(RenderingPipeline.prototype);
    const setup = pipelineSetup(quality, { config: V7, tier });
    Object.assign(pipeline, {
        setup,
        pipelineProfile: setup.profile,
        tier: setup.profile.tier,
        profile: { msaaSamples: setup.msaaSamples },
        basePixelRatio: 2 > setup.pixelRatioCap ? setup.pixelRatioCap : 2,
        renderScale: setup.renderScale,
        pixelRatio: setup.pixelRatioCap * setup.renderScale,
        aoEnabled: true,
        autoFar: true,
        _maxFar: 180,
        scene: new THREE.Scene(),
        camera: new THREE.PerspectiveCamera(70, 1, 0.05, 180),
        renderer: {
            setPixelRatio: vi.fn(),
            shadowMap: { enabled: setup.shadows },
            info: { render: { calls: 3, triangles: 9, points: 0, lines: 0 }, memory: { geometries: 1, textures: 2 } },
        },
        composer: setup.composer ? { setPixelRatio: vi.fn() } : null,
        ssaoPass: ao && setup.ssao ? { enabled: true } : undefined,
        postChainApi: null,
        adaptive: adaptive ? new AdaptiveResolution({ ...setup.profile.renderScale, start: setup.renderScale }) : null,
        _adaptiveTarget: null,
    });
    pipeline._updateAo();
    return pipeline;
}

describe("RenderingPipeline A4 methods", () => {
    it("setRenderScale clamps, changes only the pixel ratio and resets the adaptive controller", () => {
        const pipeline = stubPipeline("high");
        expect(pipeline.setRenderScale(0.75)).toBe(0.75);
        expect(pipeline.pixelRatio).toBeCloseTo(1.5 * 0.75);
        expect(pipeline.renderer.setPixelRatio).toHaveBeenLastCalledWith(pipeline.pixelRatio);
        expect(pipeline.composer.setPixelRatio).toHaveBeenLastCalledWith(pipeline.pixelRatio);
        expect(pipeline.adaptive.scale).toBe(0.75);
        expect(pipeline.setRenderScale(0.1)).toBe(0.6);
        expect(pipeline.setRenderScale(4)).toBe(1);
        const calls = pipeline.renderer.setPixelRatio.mock.calls.length;
        expect(pipeline.setRenderScale(1)).toBe(1);
        expect(pipeline.renderer.setPixelRatio.mock.calls.length).toBe(calls); // unchanged: no realloc
        expect(pipeline.setRenderScale("x")).toBe(1);
    });

    it("turns AO off below aoMinRenderScale and back on only 0.05 above it", () => {
        const pipeline = stubPipeline("high");
        expect(pipeline.getStats().ssao).toBe(true);
        pipeline.setRenderScale(0.8);
        expect(pipeline.ssaoPass.enabled).toBe(false);
        expect(pipeline.getStats().ssao).toBe(false);
        pipeline.setRenderScale(0.85);
        expect(pipeline.ssaoPass.enabled).toBe(false); // hysteresis
        pipeline.setRenderScale(0.85 + AO_HYSTERESIS);
        expect(pipeline.ssaoPass.enabled).toBe(true);
        // A v7 post chain of stream D may switch its own AO.
        const chain = { setAoEnabled: vi.fn() };
        pipeline.postChainApi = chain;
        pipeline.setRenderScale(0.6);
        expect(chain.setAoEnabled).toHaveBeenLastCalledWith(false);
    });

    it("software tier starts with AO off; the prewarm upload frame turns it on and restores it", () => {
        const pipeline = stubPipeline("high", { tier: "software" });
        expect(pipeline.renderScale).toBe(0.7);
        expect(pipeline.aoEnabled).toBe(false);
        const restore = pipeline.enablePassesForWarmup();
        expect(pipeline.ssaoPass.enabled).toBe(true);
        restore();
        expect(pipeline.ssaoPass.enabled).toBe(false);
        const on = stubPipeline("high");
        on.enablePassesForWarmup()();
        expect(on.ssaoPass.enabled).toBe(true);
        const low = stubPipeline("low");
        expect(low.hasAo()).toBe(false);
        expect(low.getStats()).toMatchObject({ ssao: false, composer: false, msaaSamples: 0, pipeline: "v7" });
        expect(() => low.enablePassesForWarmup()()).not.toThrow();
    });

    it("sampleFrame chooses a lower scale after a second of slow frames at the 60 fps target", () => {
        const pipeline = stubPipeline("high");
        let now = 10;
        let changed = false;
        for (let index = 0; index < 120 && !changed; index += 1) {
            now += 0.025;
            changed = pipeline.sampleFrame(25, now, 16.67);
        }
        expect(changed).toBe(true);
        // REN-1: chosen, not applied; the next render() applies it before drawing.
        expect(pipeline.renderScale).toBe(1);
        expect(pipeline.getStats().pendingScale).toBe(0.9);
        expect(pipeline.applyPendingScale()).toBe(true);
        expect(pipeline.renderScale).toBe(0.9);
        expect(pipeline.pixelRatio).toBeCloseTo(1.5 * 0.9);
        expect(stubPipeline("high", { adaptive: false }).sampleFrame(25, 1, 16.67)).toBe(false);
    });

    it("sampleFrame follows the target interval of the frame cap (uncapped 120 Hz)", () => {
        const pipeline = stubPipeline("high");
        pipeline.setRenderScale(0.8);
        let now = 10;
        for (let index = 0; index < 800; index += 1) { // 6.6 s: EMA settles, then upHoldS (4 s)
            now += 0.0083;
            pipeline.sampleFrame(8.3, now, 8.33);
            pipeline.applyPendingScale(); // what render() does at the start of the next frame
        }
        expect(pipeline.adaptive.downThresholdMs).toBeCloseTo(1.09 * 8.33);
        expect(pipeline.renderScale).toBeGreaterThan(0.8); // 8.3 ms holds the 120 Hz target
    });

    // REN-1 (hotfix v7.1): changing the pixel ratio reallocates the canvas, which the browser
    // then presents empty. The adaptive resolution decides after a frame was drawn
    // (GameLoop._measure), so the change must wait for the next render().
    describe("REN-1: the canvas is never reallocated after a frame was drawn", () => {
        /** A stub pipeline whose render() records the order of reallocations and draws. */
        function drawingPipeline(quality = "high") {
            const pipeline = stubPipeline(quality);
            const log = [];
            pipeline.autoFar = false;
            pipeline.renderer.setPixelRatio = vi.fn(() => log.push("realloc"));
            pipeline.renderer.info.reset = () => {};
            pipeline.renderer.render = vi.fn(() => log.push("draw"));
            if (pipeline.composer) {
                pipeline.composer.setPixelRatio = vi.fn();
                pipeline.composer.render = vi.fn(() => log.push("draw"));
            } else {
                pipeline.directLook = false;
            }
            return { pipeline, log };
        }
        const decide = (pipeline, scale) => {
            const controller = pipeline.adaptive;
            pipeline.adaptive = { scale, setTargetInterval() {}, reset() {}, sample: () => true };
            const changed = pipeline.sampleFrame(20, 1, 16.67);
            pipeline.adaptive = controller;
            return changed;
        };

        for (const quality of ["high", "low"]) {
            it(`sampleFrame leaves the canvas alone; render() reallocates and then draws (${quality})`, () => {
                const { pipeline, log } = drawingPipeline(quality);
                const start = pipeline.renderScale;
                pipeline.render(1 / 60);
                expect(log).toEqual(["draw"]);
                expect(decide(pipeline, 0.8)).toBe(true);
                // after the frame: nothing touched the canvas, the scale only waits
                expect(log).toEqual(["draw"]);
                expect(pipeline.renderer.setPixelRatio).not.toHaveBeenCalled();
                expect(pipeline.renderScale).toBe(start);
                expect(pipeline.needsRedraw).toBeFalsy();
                expect(pipeline.getStats()).toMatchObject({ pendingScale: 0.8, needsRedraw: false, scaleChanges: 0 });
                pipeline.render(1 / 60);
                // next frame: reallocation first, the draw right after it in the same call
                expect(log).toEqual(["draw", "realloc", "draw"]);
                expect(pipeline.renderScale).toBe(0.8);
                expect(pipeline.getStats()).toMatchObject({ pendingScale: null, needsRedraw: false, scaleChanges: 1, canvasResizes: 1 });
                pipeline.render(1 / 60);
                expect(log).toEqual(["draw", "realloc", "draw", "draw"]); // applied once
            });
        }

        it("a decision equal to the current scale reallocates nothing", () => {
            const { pipeline, log } = drawingPipeline("high");
            expect(decide(pipeline, 1)).toBe(false);
            pipeline.render(1 / 60);
            expect(log).toEqual(["draw"]);
            expect(pipeline.getStats().canvasResizes).toBe(0);
        });

        it("a manual setRenderScale replaces a pending decision and marks the canvas empty until the next draw", () => {
            const { pipeline, log } = drawingPipeline("high");
            decide(pipeline, 0.8);
            expect(pipeline.setRenderScale(0.7)).toBe(0.7);
            expect(pipeline.getStats()).toMatchObject({ pendingScale: null, renderScale: 0.7, needsRedraw: true });
            pipeline.render(1 / 60);
            expect(log).toEqual(["realloc", "draw"]);
            expect(pipeline.renderScale).toBe(0.7);
            expect(pipeline.needsRedraw).toBe(false);
        });

        it("a window resize marks the canvas empty until the next draw", () => {
            const { pipeline } = drawingPipeline("high");
            pipeline.renderer.setSize = vi.fn();
            pipeline.composer.setSize = vi.fn();
            vi.stubGlobal("window", { devicePixelRatio: 2, innerWidth: 800, innerHeight: 600 });
            try {
                pipeline.resize(800, 600);
            } finally {
                vi.unstubAllGlobals();
            }
            expect(pipeline.needsRedraw).toBe(true);
            pipeline.render(1 / 60);
            expect(pipeline.needsRedraw).toBe(false);
        });
    });

    it("the far plane follows the fog while autoFar is on", () => {
        const pipeline = stubPipeline("high");
        pipeline.scene.fog = new THREE.FogExp2(0, 0.022);
        pipeline._syncCameraFar();
        expect(pipeline.camera.far).toBeCloseTo(105, 0);
        pipeline.scene.fog = new THREE.FogExp2(0, 0.05);
        pipeline._syncCameraFar();
        expect(pipeline.camera.far).toBe(70);
        const projection = pipeline.camera.projectionMatrix.clone();
        pipeline._syncCameraFar();
        expect(pipeline.camera.projectionMatrix.equals(projection)).toBe(true);
        expect(pipeline.getStats()).toMatchObject({ cameraFar: 70, tier: "discrete", renderScale: 1, msaaSamples: 4 });
    });
});

describe("pipeline profile and light budget agree", () => {
    it.each(["high", "low"])("%s shadow map matches the spot's budget", (quality) => {
        ["discrete", "integrated"].forEach((tier) => {
            const profile = pipelineProfileFor(quality, { tier });
            expect(profile.shadows).toBe(profile.shadowMapSize > 0);
        });
    });
});
