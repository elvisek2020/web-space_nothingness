// [D] v7 post chain (04 §9, D6): StationScenePass, FinalPass, render/post-chain-v7.js
// and the pure helpers. WebGL is not available in Node: a recording fake renderer
// stands in for the draw calls, three's objects are real.
import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LOOK, POST, VISUAL_THEMES, VISUALS_V7, visualProfile } from "../../app/static/js/config/visuals.js";
import {
    antialiasMode,
    BLOOM_KERNEL_MAX,
    buildPostChainV7,
    createSharedBlurMaterial,
    ExposedOutputPass,
    primeOutputPass,
    ScaledBloomPass,
} from "../../app/static/js/render/post-chain-v7.js";
import { LAYERS } from "../../app/static/js/visuals/layers.js";
import { FinalPass } from "../../app/static/js/visuals/post/final-pass.js";
import { gradeOf, HitEffects, userLift } from "../../app/static/js/visuals/post/post-effects.js";
import { StationScenePass } from "../../app/static/js/visuals/post/station-scene-pass.js";

beforeAll(() => {
    // SMAAPass loads its lookup textures through Image (data: URIs, allowed by the CSP).
    if (typeof globalThis.Image === "undefined") {
        globalThis.Image = class {
            constructor() {
                this.onload = null;
                this.src = "";
            }
        };
    }
});

/** Records what a pass does with the renderer; enough for EffectComposer and the passes. */
function fakeRenderer({ width = 640, height = 360 } = {}) {
    const calls = [];
    let target = null;
    const renderer = {
        calls,
        autoClear: true,
        autoClearColor: true,
        autoClearDepth: true,
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 1.15,
        outputColorSpace: THREE.SRGBColorSpace,
        shadowMap: { enabled: true, needsUpdate: false },
        getPixelRatio: () => 1,
        getSize: (vector) => vector.set(width, height),
        getRenderTarget: () => target,
        setRenderTarget(value) {
            target = value;
            calls.push(["target", value]);
        },
        render(scene, camera) {
            calls.push(["render", {
                scene,
                camera,
                target,
                mask: camera.layers.mask,
                autoClear: renderer.autoClear,
                background: scene.background ?? null,
                autoUpdate: scene.matrixWorldAutoUpdate,
                material: scene.isMesh ? scene.material : null,
                exposure: renderer.toneMappingExposure,
            }]);
        },
        clear: () => calls.push(["clear", target]),
        clearDepth: () => calls.push(["clearDepth", target]),
        getClearColor: (color) => color.set(0, 0, 0),
        getClearAlpha: () => 1,
        setClearColor: () => {},
        setClearAlpha: () => {},
        state: { buffers: { stencil: { setTest() {} } } },
        compileAsync: vi.fn(() => Promise.resolve()),
    };
    return renderer;
}

function fakePipeline({ quality = "high", msaa = 4 } = {}) {
    const renderer = fakeRenderer();
    const target = new THREE.WebGLRenderTarget(640, 360, { type: THREE.HalfFloatType, depthBuffer: true });
    target.samples = msaa;
    const composer = new EffectComposer(renderer, target);
    composer.setSize(640, 360);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x101214);
    const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.05, 180);
    scene.add(camera);
    const renderPass = new RenderPass(scene, camera);
    composer.addPass(renderPass);
    return { renderer, composer, scene, camera, renderPass, quality };
}

function lookFor(quality, msaaSamples) {
    return { ...visualProfile(quality, { visuals: "v7" }), msaaSamples };
}

function renders(renderer) {
    return renderer.calls.filter(([kind]) => kind === "render").map(([, info]) => info);
}

afterEach(() => {
    globalThis.document?.body?.classList?.remove?.("post-fx");
});

describe("post-effects (pure)", () => {
    it("grades from the sector theme, neutral without one", () => {
        const dock = gradeOf(VISUAL_THEMES[0]);
        expect(dock.slope).toEqual(VISUAL_THEMES[0].grade.slope);
        expect(dock.contrast).toBe(VISUAL_THEMES[0].grade.contrast);
        expect(gradeOf(null)).toMatchObject({ slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1, contrast: 1 });
    });

    it("lifts the blacks only within the configured range", () => {
        expect(userLift(1)).toBe(0);
        expect(userLift(1.5)).toBeCloseTo(Math.min(POST.userLift.max, 0.5 * POST.userLift.scale));
        expect(userLift(0.5)).toBeCloseTo(Math.max(POST.userLift.min, -0.5 * POST.userLift.scale));
        expect(userLift(9)).toBe(POST.userLift.max);
        expect(userLift(Number.NaN)).toBe(0);
    });

    it("pulses damage and heal from health changes and decays them", () => {
        const hits = new HitEffects();
        const owner = {};
        hits.update(0, 100, 100, owner);
        expect(hits.damage).toBe(0);
        hits.update(1 / 60, 80, 100, owner); // −20 hp
        expect(hits.damage).toBeCloseTo(Math.min(POST.hit.damageMax, POST.hit.damageBase + 20 * POST.hit.damagePerHp), 6);
        const after = hits.damage;
        hits.update(0.5, 80, 100, owner);
        expect(hits.damage).toBeCloseTo(after * Math.exp(-POST.hit.damageDecay * 0.5), 6);
        hits.update(1 / 60, 105, 125, owner); // +25 hp (health pickup)
        expect(hits.heal).toBe(POST.hit.heal);
        hits.update(1, 105, 125, owner);
        expect(hits.heal).toBeCloseTo(POST.hit.heal * Math.exp(-POST.hit.healDecay), 6);
        // A big jump (new run / upgrade) or a new sector is not a heal and not a hit.
        hits.update(5, 20, 100, owner);
        hits.heal = 0;
        hits.damage = 0;
        hits.update(0, 100, 100, owner);
        expect(hits.heal).toBe(0);
        hits.update(0, 10, 100, {});
        expect(hits.damage).toBe(0);
    });

    it("desaturates at low health and resets without a player", () => {
        const hits = new HitEffects();
        hits.update(0, 100, 100);
        expect(hits.desaturate).toBe(0);
        hits.update(0, 0.35 * 100 / 2, 100);
        expect(hits.desaturate).toBeCloseTo(0.5, 6);
        hits.update(0, 0, 100);
        expect(hits.desaturate).toBe(POST.hit.desaturateMax);
        hits.update(0, Number.NaN, 100);
        expect(hits.desaturate).toBe(0);
    });
});

describe("StationScenePass", () => {
    function setup({ ao = LOOK.high.gtao, samples = 4 } = {}) {
        const renderer = fakeRenderer();
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x0a0b0c);
        const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.05, 180);
        scene.add(camera);
        scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
        const pass = new StationScenePass(scene, camera, { width: 640, height: 360, samples, ao });
        pass.gtao && (pass.gtao.render = vi.fn());
        const writeBuffer = new THREE.WebGLRenderTarget(640, 360, { depthBuffer: true });
        return { renderer, scene, camera, pass, writeBuffer };
    }

    it("builds its own MSAA target with a depth texture and GTAO from that depth", () => {
        const { pass } = setup();
        expect(pass.sceneRT.samples).toBe(4);
        expect(pass.sceneRT.texture.type).toBe(THREE.HalfFloatType);
        expect(pass.sceneRT.depthTexture).toBeInstanceOf(THREE.DepthTexture);
        expect(pass.gtao.depthTexture).toBe(pass.sceneRT.depthTexture);
        // Normals come from depth: no normal G-buffer and no second scene render.
        expect(pass.gtao.gtaoMaterial.defines.NORMAL_VECTOR_TYPE).toBe(0);
        expect(pass.gtao._renderGBuffer).toBe(false);
        expect(pass.gtao.gtaoMaterial.defines.SAMPLES).toBe(LOOK.high.gtao.samples);
        expect(pass.gtao.width).toBe(Math.ceil(640 * LOOK.high.gtao.scale));
        expect(pass.composeMaterial.isRawShaderMaterial).toBe(true);
        expect(pass.viewmodelCamera.parent).toBeTruthy();
        expect(pass.viewmodelCamera.layers.mask).toBe(1 << LAYERS.VIEWMODEL);
        expect(pass.postNames).toEqual(["scene", "ao"]);
    });

    it("draws the world layer, AO and the compose pass; restores the renderer and camera", () => {
        const { renderer, scene, camera, pass, writeBuffer } = setup();
        camera.layers.enableAll();
        const mask = camera.layers.mask;
        renderer.autoClear = true;
        pass.render(renderer, writeBuffer, null, 1 / 60);
        const list = renderer.calls.filter(([kind]) => kind === "render");
        expect(list).toHaveLength(2);
        const [world, compose] = list.map(([, info]) => info);
        expect(world.scene).toBe(scene);
        expect(world.target).toBe(pass.sceneRT);
        expect(world.mask).toBe(1 << LAYERS.WORLD);
        expect(world.autoClear).toBe(true); // background colour clears the target once
        expect(pass.gtao.render).toHaveBeenCalledTimes(1);
        expect(pass.gtao.render.mock.calls[0][2]).toBe(pass.sceneRT);
        expect(compose.target).toBe(writeBuffer);
        expect(compose.material).toBe(pass.composeMaterial);
        expect(pass.composeMaterial.uniforms.tAO.value).toBe(pass.gtao.pdRenderTarget.texture);
        expect(pass.composeMaterial.uniforms.uAoIntensity.value).toBe(LOOK.high.gtao.blend);
        expect(camera.layers.mask).toBe(mask);
        expect(renderer.autoClear).toBe(true);
    });

    it("switches AO with uniforms only (same program, no needsUpdate)", () => {
        const { renderer, pass, writeBuffer } = setup();
        const versions = [pass.composeMaterial.version, pass.gtao.gtaoMaterial.version, pass.gtao.pdMaterial.version];
        expect(pass.setAoEnabled(false)).toBe(false);
        pass.render(renderer, writeBuffer, null, 0);
        expect(pass.gtao.render).not.toHaveBeenCalled();
        expect(pass.composeMaterial.uniforms.uAoIntensity.value).toBe(0);
        expect(pass.composeMaterial.uniforms.tAO.value).toBe(pass.whiteTexture);
        expect(pass.postNames).toEqual(["scene"]);
        expect(pass.setAoEnabled(true)).toBe(true);
        expect([pass.composeMaterial.version, pass.gtao.gtaoMaterial.version, pass.gtao.pdMaterial.version]).toEqual(versions);
    });

    it("has no AO on profiles without it", () => {
        const { renderer, pass, writeBuffer } = setup({ ao: null, samples: 0 });
        expect(pass.gtao).toBeNull();
        expect(pass.setAoEnabled(true)).toBe(false);
        pass.render(renderer, writeBuffer, null, 0);
        expect(renders(renderer)).toHaveLength(2);
        expect(pass.prewarmMaterials()).toHaveLength(1);
    });

    it("renders the VFX and viewmodel layers only when they hold objects", () => {
        const { renderer, scene, camera, pass, writeBuffer } = setup();
        pass.render(renderer, writeBuffer, null, 0);
        expect(renders(renderer)).toHaveLength(2);
        expect(pass.layerCounts).toEqual({ vfx: 0, viewmodel: 0 });

        const vfx = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial());
        vfx.layers.set(LAYERS.VFX);
        const weapon = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        weapon.layers.set(LAYERS.VIEWMODEL);
        scene.add(vfx);
        camera.add(weapon);
        pass.invalidateLayers();
        renderer.calls.length = 0;
        const background = scene.background;
        pass.render(renderer, writeBuffer, null, 0);
        const list = renders(renderer);
        expect(list).toHaveLength(4);
        const [, , vfxRender, viewmodelRender] = list;
        expect(vfxRender.mask).toBe(1 << LAYERS.VFX);
        expect(vfxRender.target).toBe(writeBuffer);
        expect(vfxRender.background).toBeNull(); // no forced clear over the composed image
        expect(vfxRender.autoUpdate).toBe(false); // matrices are current from the world render
        expect(viewmodelRender.camera).toBe(pass.viewmodelCamera);
        const clearDepthIndex = renderer.calls.findIndex(([kind]) => kind === "clearDepth");
        const viewmodelIndex = renderer.calls.findIndex(([kind, info]) => kind === "render" && info.camera === pass.viewmodelCamera);
        expect(clearDepthIndex).toBeGreaterThan(-1);
        expect(clearDepthIndex).toBeLessThan(viewmodelIndex);
        expect(scene.background).toBe(background);
        expect(scene.matrixWorldAutoUpdate).toBe(true);
        expect(pass.layerCounts).toEqual({ vfx: 1, viewmodel: 1 });
    });

    it("resizes its targets, GTAO and the viewmodel camera", () => {
        const { pass } = setup();
        pass.setSize(1000, 500);
        expect(pass.sceneRT.width).toBe(1000);
        expect(pass.gtao.width).toBe(500);
        expect(pass.viewmodelCamera.aspect).toBe(2);
    });
});

describe("FinalPass", () => {
    it("is one raw program with every effect as a uniform", () => {
        const pass = new FinalPass({ vignette: 0.35, grain: 0.04, aberration: 0.0015 });
        expect(pass.name).toBe("output");
        expect(pass.material.isRawShaderMaterial).toBe(true);
        expect(pass.material.glslVersion).toBe(THREE.GLSL3);
        const version = pass.material.version;
        pass.setGrade(gradeOf(VISUAL_THEMES[8]), { contrast: 1.1, saturation: 1.2 });
        pass.setHit(0.5, 0.2, 0.3);
        expect(pass.uniforms.uSlope.value.toArray()).toEqual(VISUAL_THEMES[8].grade.slope);
        expect(pass.uniforms.uContrast.value).toBeCloseTo(VISUAL_THEMES[8].grade.contrast * 1.1);
        expect(pass.uniforms.uSaturation.value).toBeCloseTo(VISUAL_THEMES[8].grade.saturation * 1.2);
        expect(pass.uniforms.uDamage.value).toBe(0.5);
        expect(pass.uniforms.uVignette.value).toBe(0.35);
        expect(pass.material.version).toBe(version);
        const renderer = fakeRenderer();
        pass.renderToScreen = true;
        const read = new THREE.WebGLRenderTarget(4, 4);
        pass.render(renderer, null, read, 0.5);
        expect(renders(renderer)[0].target).toBeNull();
        expect(pass.uniforms.tDiffuse.value).toBe(read.texture);
        expect(pass.uniforms.uTime.value).toBe(0.5);
    });
});

describe("post chain v7", () => {
    it("replaces the RenderPass and builds scene, ao, bloom, tonemap, output on high with MSAA", () => {
        const pipeline = fakePipeline({ msaa: 4 });
        const chain = buildPostChainV7(pipeline, lookFor("high", 4), {});
        expect(pipeline.composer.passes).not.toContain(pipeline.renderPass);
        expect(chain.names()).toEqual(["scene", "ao", "bloom", "tonemap", "output"]);
        expect(chain.aoMode).toBe("gtao");
        expect(chain.aaMode).toBe("none");
        expect(pipeline.post).toBe(chain);
        expect(pipeline.postPasses).toEqual(chain.names());
        expect(pipeline.ssaoPass).toBe(chain.scenePass.gtao);
        // MSAA lives in the scene pass; the composer buffers are single-sampled.
        expect(chain.scenePass.samples).toBe(4);
        expect(pipeline.composer.renderTarget1.samples).toBe(0);
        expect(pipeline.composer.renderTarget2.samples).toBe(0);
        expect(pipeline.renderer.toneMapping).toBe(THREE.AgXToneMapping);
        expect(chain.finalPass.renderToScreen).toBe(false); // the composer sets it while rendering
        expect(pipeline.composer.passes.at(-1)).toBe(chain.finalPass);
    });

    it("uses SMAA without MSAA (medium) and FXAA on low, where there is no AO", () => {
        const medium = buildPostChainV7(fakePipeline({ msaa: 0 }), lookFor("medium", 0), {});
        expect(medium.names()).toEqual(["scene", "ao", "bloom", "tonemap", "smaa", "output"]);
        const lowPipeline = fakePipeline({ quality: "low", msaa: 0 });
        const low = buildPostChainV7(lowPipeline, lookFor("low", 0), {});
        expect(low.names()).toEqual(["scene", "bloom", "tonemap", "fxaa", "output"]);
        expect(low.aoMode).toBe("off");
        // No AO switch on a profile without AO, so pipeline.hasAo() stays false (A4).
        expect(low.setAoEnabled).toBeUndefined();
        expect(lowPipeline.ssaoPass).toBeUndefined();
        expect(antialiasMode({ msaaSamples: 4, aa: "smaa" })).toBe("none");
        expect(antialiasMode({ msaaSamples: 0, aa: "fxaa" })).toBe("fxaa");
        expect(antialiasMode({ msaaSamples: 0 })).toBe("none");
    });

    it("scales the bloom resolution", () => {
        const bloom = new ScaledBloomPass(800, 400, { strength: 0.3, radius: 0.5, threshold: 1, scale: 0.25 });
        bloom.setSize(800, 400);
        expect(bloom.renderTargetBright.width).toBe(100); // UnrealBloomPass halves its input
        expect(bloom.name).toBe("bloom");
    });

    it("blurs the five bloom mips with one program and the r185 weights (D11)", () => {
        const bloom = new ScaledBloomPass(800, 400, { strength: 0.3, radius: 0.5, threshold: 1, scale: 0.5 });
        const blurs = bloom.separableBlurMaterials;
        expect(blurs).toHaveLength(5);
        // Same shaders and defines → one program key for every mip (UnrealBloomPass: 5).
        const signature = (material) => JSON.stringify([material.vertexShader, material.fragmentShader, material.defines]);
        expect(new Set(blurs.map(signature)).size).toBe(1);
        expect(blurs[0].defines).toEqual({ KERNEL_RADIUS_MAX: BLOOM_KERNEL_MAX });
        const reference = new UnrealBloomPass(new THREE.Vector2(400, 200), 0.3, 0.5, 1);
        blurs.forEach((material, index) => {
            const legacy = reference.separableBlurMaterials[index];
            const radius = legacy.defines.KERNEL_RADIUS;
            expect(material.uniforms.kernelRadius.value).toBe(radius);
            const weights = material.uniforms.gaussianCoefficients.value;
            expect(weights).toHaveLength(BLOOM_KERNEL_MAX);
            legacy.uniforms.gaussianCoefficients.value.forEach((value, i) => expect(weights[i]).toBeCloseTo(value, 12));
            expect(weights.slice(radius).every((value) => value === 0)).toBe(true);
            expect(material.uniforms.invSize.value.x).toBeCloseTo(legacy.uniforms.invSize.value.x, 12);
        });
        expect(bloom.prewarmMaterials()).toEqual(expect.arrayContaining(blurs));
        expect(createSharedBlurMaterial(99).uniforms.kernelRadius.value).toBe(BLOOM_KERNEL_MAX);
        reference.dispose();
        bloom.dispose();
    });

    it("primes the tone mapping program before the first frame (AgX + sRGB)", () => {
        const renderer = fakeRenderer();
        renderer.toneMapping = THREE.AgXToneMapping;
        const pass = new ExposedOutputPass();
        primeOutputPass(pass, renderer);
        expect(pass.material.defines).toEqual({ SRGB_TRANSFER: "", AGX_TONE_MAPPING: "" });
        const version = pass.material.version;
        // The first render must not rebuild the defines (no new program in the game).
        pass.exposure = 1.5;
        pass.render(renderer, new THREE.WebGLRenderTarget(4, 4), new THREE.WebGLRenderTarget(4, 4));
        expect(pass.material.version).toBe(version);
        expect(pass.uniforms.toneMappingExposure.value).toBeCloseTo(1.15 * 1.5);
        expect(renderer.toneMappingExposure).toBe(1.15); // restored for everything else
    });

    it("follows the rig exposure, theme grading, health and settings with uniforms only", () => {
        const pipeline = fakePipeline();
        const theme = VISUAL_THEMES[4];
        const level = { lighting: { exposure: 1.4, theme } };
        const ctx = { level, player: { hp: 100, maxHp: 100 }, brightness: 150, settings: {} };
        const chain = buildPostChainV7(pipeline, lookFor("high", 4), { ctx });
        const materials = chain.prewarmMaterials().map((entry) => entry.material);
        const versions = materials.map((material) => material.version);
        chain.update(1 / 60);
        expect(chain.tonemapPass.exposure).toBeCloseTo(1.4 * POST.exposureBias);
        expect(chain.bloomPass.threshold).toBeCloseTo(LOOK.high.bloomThreshold / (1.4 * POST.exposureBias * 1.15));
        expect(chain.finalPass.uniforms.uSlope.value.toArray()).toEqual(theme.grade.slope);
        expect(chain.finalPass.uniforms.uContrast.value).toBeCloseTo(theme.grade.contrast * POST.grade.contrast);
        expect(chain.finalPass.uniforms.uUserLift.value).toBeCloseTo(userLift(1.5));
        expect(chain.finalPass.uniforms.uGrain.value).toBe(LOOK.high.grain);
        ctx.player.hp = 70;
        chain.update(1 / 60);
        expect(chain.finalPass.uniforms.uDamage.value).toBeGreaterThan(0.5);
        ctx.settings.filmGrain = false;
        ctx.level = { lighting: { exposure: 0.9, theme: VISUAL_THEMES[8] } };
        chain.update(1 / 60);
        expect(chain.finalPass.uniforms.uGrain.value).toBe(0);
        expect(chain.finalPass.uniforms.uSlope.value.toArray()).toEqual(VISUAL_THEMES[8].grade.slope);
        expect(chain.setAoEnabled(false)).toBe(false);
        expect(chain.names()).not.toContain("ao");
        expect(chain.setAoEnabled(true)).toBe(true);
        expect(materials.map((material) => material.version)).toEqual(versions);
        expect(chain.getStats()).toMatchObject({ version: "v7", aoMode: "gtao", toneMapping: "agx", grade: "reactor", msaa: 4 });
    });

    it("warms every post material against a light-free scene with the right target", async () => {
        const pipeline = fakePipeline();
        const targets = [];
        pipeline.renderer.compileAsync = vi.fn((object) => {
            targets.push({ target: pipeline.renderer.getRenderTarget(), count: object.children.length, lights: 0 });
            object.traverse((child) => { if (child.isLight) targets.at(-1).lights += 1; });
            return Promise.resolve();
        });
        const chain = buildPostChainV7(pipeline, lookFor("medium", 0), {});
        const entries = chain.prewarmMaterials();
        // compose, gtao, denoise, bloom (high pass, 5 blurs, composite, blend), tonemap, SMAA ×3, final
        expect(entries).toHaveLength(3 + 8 + 1 + 3 + 1);
        expect(entries.filter((entry) => entry.toScreen).map((entry) => entry.material)).toEqual([chain.finalPass.material]);
        await expect(chain.ready).resolves.toBe(entries.length);
        expect(targets).toHaveLength(2);
        expect(targets[0].target).toBeTruthy(); // off-screen passes: a render target bound
        expect(targets[0].count).toBe(entries.length - 1);
        expect(targets[1]).toMatchObject({ target: null, count: 1, lights: 0 });
        // A's session warm-up compiles against the game scene: only raw programs go there.
        expect(pipeline.postPrewarmMaterials.length).toBeGreaterThan(0);
        expect(pipeline.postPrewarmMaterials.every((entry) => entry.material.isRawShaderMaterial)).toBe(true);
    });

    it("uses the composed v7 profiles", () => {
        expect(VISUALS_V7.quality.high.gtao).toBe(LOOK.high.gtao);
        expect(POST.toneMapping).toBe("agx");
    });
});
