// [D] v7 post-processing chain = providers.postChain (04 §9, 05 §3.4). Loaded only by
// render/visuals-install.js with a dynamic import().
//
//   StationScenePass "scene" (+ "ao": GTAO from the scene depth, no second scene pass)
//   → ScaledBloomPass "bloom" (bloomScale of the render size)
//   → ExposedOutputPass "tonemap" (AgX + sRGB; exposure = A's toneMappingExposure
//     (LIGHTING.exposure × brightness) × the rig's auto exposure × POST.exposureBias)
//   → FXAAPass "fxaa" / SMAAPass "smaa" (only without MSAA)
//   → FinalPass "output" (grading, vignette, grain, aberration, hit effects; to the canvas)
//
// The chain configures the pipeline it is given (05 §3.4, called once in
// RenderingPipeline._createComposer before anything renders or compiles):
// RenderPass removed, composer targets without MSAA (the scene pass owns it, R-A7),
// renderer.toneMapping = AgX for the whole session (04 §16.3). Every per-frame change
// (exposure, grading, hit effects, AO switch) is a uniform: no program is created
// after the session warm-up.
import * as THREE from "three";
import { FXAAPass } from "three/addons/postprocessing/FXAAPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { POST } from "../config/visuals.js";
import { FinalPass } from "../visuals/post/final-pass.js";
import { DEFAULT_GRADE_THEME, gradeOf, HitEffects, userLift } from "../visuals/post/post-effects.js";
import { StationScenePass } from "../visuals/post/station-scene-pass.js";

export const TONE_MAPPINGS = Object.freeze({
    agx: THREE.AgXToneMapping,
    aces: THREE.ACESFilmicToneMapping,
    neutral: THREE.NeutralToneMapping,
    linear: THREE.LinearToneMapping,
});

/** Largest kernel of UnrealBloomPass r185 (kernelSizeArray 6, 10, 14, 18, 22). */
export const BLOOM_KERNEL_MAX = 22;

/**
 * Separable Gaussian blur of the bloom mips with ONE program for every mip (D11): the
 * kernel radius is a uniform and the loop stops at it, the coefficients are padded to
 * BLOOM_KERNEL_MAX. UnrealBloomPass r185 compiles one program per mip (KERNEL_RADIUS
 * define), i.e. five; the samples and weights here are the same as there.
 * @param {number} kernelRadius
 * @returns {THREE.ShaderMaterial}
 */
export function createSharedBlurMaterial(kernelRadius) {
    const radius = Math.max(1, Math.min(BLOOM_KERNEL_MAX, Math.round(kernelRadius)));
    const sigma = radius / 3;
    const coefficients = new Array(BLOOM_KERNEL_MAX).fill(0);
    for (let i = 0; i < radius; i += 1) coefficients[i] = 0.39894 * Math.exp(-0.5 * i * i / (sigma * sigma)) / sigma;
    const material = new THREE.ShaderMaterial({
        name: "OrionBloomBlur",
        defines: { KERNEL_RADIUS_MAX: BLOOM_KERNEL_MAX },
        uniforms: {
            colorTexture: { value: null },
            invSize: { value: new THREE.Vector2(0.5, 0.5) },
            direction: { value: new THREE.Vector2(0.5, 0.5) },
            kernelRadius: { value: radius },
            gaussianCoefficients: { value: coefficients },
        },
        vertexShader: /* glsl */`
            varying vec2 vUv;
            void main() {
                vUv = uv;
                gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
            }`,
        fragmentShader: /* glsl */`
            varying vec2 vUv;
            uniform sampler2D colorTexture;
            uniform vec2 invSize;
            uniform vec2 direction;
            uniform int kernelRadius;
            uniform float gaussianCoefficients[KERNEL_RADIUS_MAX];
            void main() {
                float weightSum = gaussianCoefficients[0];
                vec3 diffuseSum = texture2D( colorTexture, vUv ).rgb * weightSum;
                for ( int i = 1; i < KERNEL_RADIUS_MAX; i ++ ) {
                    if ( i >= kernelRadius ) break;
                    float x = float( i );
                    float w = gaussianCoefficients[i];
                    vec2 uvOffset = direction * invSize * x;
                    vec3 sample1 = texture2D( colorTexture, vUv + uvOffset ).rgb;
                    vec3 sample2 = texture2D( colorTexture, vUv - uvOffset ).rgb;
                    diffuseSum += ( sample1 + sample2 ) * w;
                }
                gl_FragColor = vec4( diffuseSum, 1.0 );
            }`,
    });
    return material;
}

/** Soft knee of the bloom high pass as a share of the threshold (VIS-1). */
export const BLOOM_KNEE_DEFAULT = 0.5;

/**
 * Soft-knee high pass of the bloom (VIS-1), one program: only the energy ABOVE the threshold
 * passes, texel × max(soft, l − t) / l with a quadratic knee of width 2k around t. The r185
 * LuminosityHighPassShader lets the whole texel through above the threshold, so every lens
 * pixel added its full radiance and the wide mips laid a milky veil over the frame. Uses the
 * same uniforms object as the pass (luminosityThreshold, tDiffuse are set by render()).
 * @param {object} uniforms UnrealBloomPass#highPassUniforms
 * @param {number} [knee] share of the threshold
 * @returns {THREE.ShaderMaterial}
 */
export function createSoftKneeHighPassMaterial(uniforms, knee = BLOOM_KNEE_DEFAULT) {
    uniforms.kneeRatio = { value: Number.isFinite(knee) && knee > 0 ? knee : BLOOM_KNEE_DEFAULT };
    return new THREE.ShaderMaterial({
        name: "OrionBloomHighPass",
        uniforms,
        vertexShader: /* glsl */`
            varying vec2 vUv;
            void main() {
                vUv = uv;
                gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
            }`,
        fragmentShader: /* glsl */`
            uniform sampler2D tDiffuse;
            uniform float luminosityThreshold;
            uniform float kneeRatio;
            varying vec2 vUv;
            void main() {
                vec4 texel = texture2D( tDiffuse, vUv );
                float l = max( dot( texel.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ), 0.0 );
                float t = max( luminosityThreshold, 1e-4 );
                float k = t * kneeRatio + 1e-5;
                float soft = clamp( l - t + k, 0.0, 2.0 * k );
                soft = soft * soft / ( 4.0 * k );
                float contribution = max( soft, l - t ) / max( l, 1e-4 );
                gl_FragColor = vec4( texel.rgb * contribution, 1.0 );
            }`,
    });
}

/**
 * UnrealBloomPass at `scale` of the composer size (04 §9.1); the composite stays full size.
 * The five blur mips share one program (createSharedBlurMaterial, D11); the high pass is the
 * soft-knee material above (VIS-1).
 */
export class ScaledBloomPass extends UnrealBloomPass {
    constructor(width, height, { strength, radius, threshold, scale, knee }) {
        const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
        super(new THREE.Vector2(Math.max(2, Math.round(width * s)), Math.max(2, Math.round(height * s))), strength, radius, threshold);
        this.name = "bloom";
        this.scale = s;
        this.baseThreshold = threshold;
        this.materialHighPassFilter.dispose();
        this.materialHighPassFilter = createSoftKneeHighPassMaterial(this.highPassUniforms, knee);
    }

    setSize(width, height) {
        super.setSize(Math.max(2, Math.round(width * this.scale)), Math.max(2, Math.round(height * this.scale)));
    }

    /** Called by the UnrealBloomPass constructor for every mip. */
    _getSeparableBlurMaterial(kernelRadius) {
        return createSharedBlurMaterial(kernelRadius);
    }

    prewarmMaterials() {
        return [this.materialHighPassFilter, ...this.separableBlurMaterials, this.compositeMaterial, this.blendMaterial];
    }
}

/**
 * OutputPass with the scene-referred exposure of the v7 look: multiplies
 * renderer.toneMappingExposure (A: LIGHTING.exposure × brightness) by `exposure`
 * for this pass only, so world, effects and weapon share it.
 */
export class ExposedOutputPass extends OutputPass {
    constructor() {
        super();
        this.name = "tonemap";
        this.exposure = 1;
    }

    render(renderer, writeBuffer, readBuffer, deltaTime, maskActive) {
        const base = renderer.toneMappingExposure;
        renderer.toneMappingExposure = base * this.exposure;
        try {
            super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
        } finally {
            renderer.toneMappingExposure = base;
        }
    }
}

/**
 * Sets the OutputPass defines exactly like OutputPass.render() does on its first
 * frame (r185), so the prewarm compiles the program the game uses and the first
 * frame does not flag needsUpdate.
 */
export function primeOutputPass(pass, renderer) {
    const defines = {};
    if (THREE.ColorManagement.getTransfer(renderer.outputColorSpace) === THREE.SRGBTransfer) defines.SRGB_TRANSFER = "";
    const toneMapping = renderer.toneMapping;
    if (toneMapping === THREE.LinearToneMapping) defines.LINEAR_TONE_MAPPING = "";
    else if (toneMapping === THREE.ReinhardToneMapping) defines.REINHARD_TONE_MAPPING = "";
    else if (toneMapping === THREE.CineonToneMapping) defines.CINEON_TONE_MAPPING = "";
    else if (toneMapping === THREE.ACESFilmicToneMapping) defines.ACES_FILMIC_TONE_MAPPING = "";
    else if (toneMapping === THREE.AgXToneMapping) defines.AGX_TONE_MAPPING = "";
    else if (toneMapping === THREE.NeutralToneMapping) defines.NEUTRAL_TONE_MAPPING = "";
    else if (toneMapping === THREE.CustomToneMapping) defines.CUSTOM_TONE_MAPPING = "";
    pass._outputColorSpace = renderer.outputColorSpace;
    pass._toneMapping = toneMapping;
    pass.material.defines = defines;
    pass.material.needsUpdate = true;
}

/** AA pass of the profile: none with MSAA (04 §9.1), else LOOK.aa. */
export function antialiasMode(look) {
    if ((look?.msaaSamples ?? 0) > 0) return "none";
    return look?.aa === "smaa" || look?.aa === "fxaa" ? look.aa : "none";
}

function createAntialiasPass(mode) {
    if (mode === "smaa") {
        const pass = new SMAAPass();
        pass.name = "smaa";
        pass.prewarmMaterials = () => [pass._materialEdges, pass._materialWeights, pass._materialBlend];
        return pass;
    }
    if (mode === "fxaa") {
        const pass = new FXAAPass();
        pass.name = "fxaa";
        pass.prewarmMaterials = () => [pass.material];
        return pass;
    }
    return null;
}

/** Live inputs of the chain from the game context (all optional, read every frame). */
function readExposure(ctx) {
    const value = ctx?.level?.lighting?.exposure;
    return Number.isFinite(value) && value > 0 ? value : 1;
}

/**
 * Builds the v7 chain on `pipeline.composer` (providers.postChain, 05 §3.4).
 * @param {object} pipeline RenderingPipeline (composer, renderPass, renderer, scene, camera)
 * @param {object} look composed v7 profile: VISUALS_V7.quality[q] (msaaSamples, gtao, bloom*, aa,
 *   grain, vignette, chromaticAberration, ssao)
 * @param {{ ctx?: object, toneMapping?: string, exposureBias?: number }} [options] ctx = GameContext
 *   (level.lighting.exposure / theme, player.hp, brightness, settings.filmGrain)
 * @returns {object} the chain controller (also on pipeline.post)
 */
export function buildPostChainV7(pipeline, look, options = {}) {
    const { composer, renderer, scene, camera } = pipeline;
    if (!composer || !renderer) throw new Error("buildPostChainV7 needs the pipeline's composer and renderer");
    const ctx = options.ctx ?? null;

    // Session-constant renderer state before the first compile (04 §16.3).
    renderer.toneMapping = TONE_MAPPINGS[options.toneMapping ?? POST.toneMapping] ?? THREE.AgXToneMapping;
    // MSAA lives in the scene pass's own target; the composer's buffers stay single-sampled
    // (a second render into a resolved MSAA target would blend over invalidated colour).
    composer.renderTarget1.samples = 0;
    composer.renderTarget2.samples = 0;
    if (pipeline.renderPass && composer.passes.includes(pipeline.renderPass)) {
        composer.removePass(pipeline.renderPass);
    }

    const width = composer.renderTarget1.width;
    const height = composer.renderTarget1.height;
    const hits = new HitEffects();
    let currentTheme = undefined;
    let lastTime = 0;

    const aoProfile = look.ssao && look.aoMode === "gtao" && look.gtao ? look.gtao : null;
    const scenePass = new StationScenePass(scene, camera, {
        width,
        height,
        samples: look.msaaSamples ?? 0,
        ao: aoProfile,
        onBeforeRender: (deltaTime) => chain.update(deltaTime),
        // D10: head bob, trauma shake, FOV kick and view punch only around this render.
        cameraFX: ctx?.visuals?.cameraFX ?? null,
    });
    const bloomPass = new ScaledBloomPass(width, height, {
        strength: look.bloomStrength,
        radius: look.bloomRadius,
        threshold: look.bloomThreshold,
        scale: look.bloomScale ?? 0.5,
        knee: look.bloomKnee ?? BLOOM_KNEE_DEFAULT,
    });
    const tonemapPass = new ExposedOutputPass();
    primeOutputPass(tonemapPass, renderer);
    const aaMode = antialiasMode(look);
    const aaPass = createAntialiasPass(aaMode);
    const finalPass = new FinalPass({
        vignette: look.vignette ?? 0,
        grain: look.grain ?? 0,
        aberration: look.chromaticAberration ?? 0,
    });
    const passes = [scenePass, bloomPass, tonemapPass, aaPass, finalPass].filter(Boolean);
    passes.forEach((pass) => composer.addPass(pass));

    const chain = {
        version: "v7",
        look,
        aaMode,
        toneMapping: options.toneMapping ?? POST.toneMapping,
        scenePass,
        bloomPass,
        tonemapPass,
        aaPass,
        finalPass,
        hits,
        /** Scene-referred exposure factor on top of the rig's auto exposure (POST.exposureBias). */
        exposureBias: Number.isFinite(options.exposureBias) ? options.exposureBias : POST.exposureBias,
        /** Session warm-up of every post material with the keys the chain uses (see warm()). */
        ready: Promise.resolve(0),
        /** "gtao" while GTAO runs, else "off". */
        get aoMode() {
            return scenePass.aoActive ? "gtao" : "off";
        },
        /** getVisualProfile().postPasses: enabled composer passes, "ao" inside "scene". */
        names() {
            const out = [];
            for (const pass of composer.passes) {
                if (!pass.enabled) continue;
                if (pass.postNames) out.push(...pass.postNames);
                else out.push(pass.name || pass.constructor?.name || "pass");
            }
            return out;
        },
        /** Per-frame inputs (called by the scene pass before drawing; no allocations). */
        update(deltaTime = 0) {
            const dt = Number.isFinite(deltaTime) && deltaTime > 0 ? deltaTime : 0;
            lastTime += dt;
            const exposure = readExposure(ctx) * chain.exposureBias;
            tonemapPass.exposure = exposure;
            const total = Math.max(1e-3, exposure * renderer.toneMappingExposure);
            bloomPass.threshold = bloomPass.baseThreshold / total;

            // VIS-7: soft particles test against the world depth of the scene pass.
            const fxLight = ctx?.visuals?.fx?.light ?? null;
            if (fxLight?.uSceneDepth && scenePass.sceneRT?.depthTexture) {
                fxLight.uSceneDepth.value = scenePass.sceneRT.depthTexture;
                fxLight.uDepthInvSize.value.set(1 / Math.max(1, scenePass.sceneRT.width), 1 / Math.max(1, scenePass.sceneRT.height));
                fxLight.uCameraNearFar.value.set(camera.near, camera.far);
            }

            const theme = ctx?.level?.lighting?.theme ?? DEFAULT_GRADE_THEME;
            if (theme !== currentTheme) {
                currentTheme = theme;
                finalPass.setGrade(gradeOf(theme), POST.grade);
            }
            const player = ctx?.player ?? null;
            hits.update(dt, player ? player.hp : NaN, player?.maxHp, ctx?.level ?? null);
            finalPass.setHit(hits.damage, hits.heal, hits.desaturate);
            const brightness = Number.isFinite(ctx?.brightness) ? ctx.brightness / 100 : 1;
            finalPass.uniforms.uUserLift.value = userLift(brightness);
            finalPass.uniforms.uGrain.value = ctx?.settings?.filmGrain === false ? 0 : (look.grain ?? 0);
        },
        /** Every post material with its target kind (01 §4.3 a.4). */
        prewarmMaterials() {
            const list = [...scenePass.prewarmMaterials()];
            bloomPass.prewarmMaterials().forEach((material) => list.push({ material, toScreen: false }));
            list.push({ material: tonemapPass.material, toScreen: false });
            aaPass?.prewarmMaterials().forEach((material) => list.push({ material, toScreen: false }));
            list.push({ material: finalPass.material, toScreen: true });
            return list;
        },
        /**
         * Compiles every post material against a light-free scene with the target kind it
         * renders to (a full-screen pass renders its quad alone, so its program has no
         * lights or fog). Resolves with the number of materials; without
         * KHR_parallel_shader_compile the compile is synchronous here (game start).
         */
        warm(target = renderer) {
            if (typeof target?.compileAsync !== "function") return Promise.resolve(0);
            const entries = chain.prewarmMaterials();
            const orthoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
            const offscreen = new THREE.Group();
            const onscreen = new THREE.Group();
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute("position", new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
            geometry.setAttribute("uv", new THREE.Float32BufferAttribute([0, 2, 0, 0, 2, 0], 2));
            entries.forEach(({ material, toScreen }) => {
                const mesh = new THREE.Mesh(geometry, material);
                mesh.frustumCulled = false;
                (toScreen ? onscreen : offscreen).add(mesh);
            });
            const helper = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
            const previous = target.getRenderTarget();
            const pending = [];
            try {
                target.setRenderTarget(helper);
                if (offscreen.children.length) pending.push(target.compileAsync(offscreen, orthoCamera));
                target.setRenderTarget(null);
                if (onscreen.children.length) pending.push(target.compileAsync(onscreen, orthoCamera));
            } finally {
                target.setRenderTarget(previous);
            }
            return Promise.all(pending).then(() => entries.length).finally(() => {
                helper.dispose();
                geometry.dispose();
            });
        },
        /** Re-applies the grading of the current theme (after changing POST-like multipliers in tools). */
        setGradeMultipliers(multipliers) {
            finalPass.setGrade(gradeOf(currentTheme ?? DEFAULT_GRADE_THEME), multipliers);
        },
        getStats() {
            return {
                version: "v7",
                passes: chain.names(),
                aoMode: chain.aoMode,
                aa: aaMode,
                toneMapping: chain.toneMapping,
                exposureApplied: tonemapPass.exposure,
                bloomThreshold: bloomPass.threshold,
                grade: currentTheme?.key ?? null,
                damage: hits.damage,
                heal: hits.heal,
                desaturate: hits.desaturate,
                msaa: scenePass.samples,
                layers: { ...scenePass.layerCounts },
                frames: scenePass.stats.frames,
                aoFrames: scenePass.stats.aoFrames,
                overlayRenders: scenePass.stats.overlayRenders,
                time: lastTime,
            };
        },
        dispose() {
            passes.forEach((pass) => {
                composer.removePass(pass);
                pass.dispose();
            });
            if (typeof document !== "undefined") document.body?.classList.remove("post-fx");
        },
    };

    // AO switch for the pipeline's adaptive resolution (01 §4.7: A calls
    // postChainApi.setAoEnabled; uniforms only, nothing compiles). Present only when the
    // profile has AO, so pipeline.hasAo() is false on profiles without it.
    if (scenePass.gtao) {
        chain.setAoEnabled = (on) => {
            const state = scenePass.setAoEnabled(on);
            pipeline.postPasses = chain.names();
            return state;
        };
    }

    // Pipeline fields read by the overlay (getStats().ssao = "any AO"), A's prewarm and the
    // test API. ssaoPass stays set while the profile has AO; the on/off state is
    // pipeline.aoEnabled (A) or chain.aoMode.
    pipeline.post = chain;
    pipeline.gtaoPass = scenePass.gtao ?? undefined;
    pipeline.ssaoPass = scenePass.gtao ?? undefined;
    pipeline.bloomPass = bloomPass;
    pipeline.outputPass = tonemapPass;
    pipeline.postPasses = chain.names();
    // A's session warm-up compiles these with the game scene as target scene (its light
    // count enters ShaderMaterial program keys), so only raw shaders are handed over;
    // the chain warms every material itself with the right keys (warm()).
    pipeline.postPrewarmMaterials = chain.prewarmMaterials().filter((entry) => entry.material.isRawShaderMaterial);
    chain.update(0);
    chain.ready = chain.warm(renderer).catch((error) => {
        console.warn("[ORION-9] post chain warm-up failed", error);
        return 0;
    });
    // The CSS hit vignette and heal flash give way to the final pass (R-INT6, css/hud-fx.css).
    if (typeof document !== "undefined") document.body?.classList.add("post-fx");
    return chain;
}
