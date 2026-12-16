// [A] Rendering pipeline: renderer, render target and composer (moved from rendering.js
// in F0.8). The passes after the RenderPass come from the
// providers.postChain slot (render/post-chain-v7.js, D), 05 §5.2; the environment map,
// fog colour and background of the look come from D's rig (ctx.visuals.prepareScene).
//
// A4 (01 §4.7, §4.8): render/install.js calls configurePipeline() (GPU tier detection,
// adaptive resolution, test mode). The pipeline uses the profiles of
// config/render-budget.js#pipelineProfileFor: DPR cap, MSAA samples, low without a
// composer (straight into the canvas, antialias in the context), GPU tier overrides
// (render/quality-detect.js), adaptive render scale (render/adaptive-resolution.js),
// AO only above aoMinRenderScale, one FogExp2 + background for the whole session and a
// far plane that follows the fog.
//
// REN-1 (hotfix v7.1): a new pixel ratio reallocates the canvas, and the browser presents a
// reallocated canvas as it is: empty, i.e. one black frame. The adaptive resolution decides
// after a frame was drawn (game/loop.js#_measure → sampleFrame), so its scale is only noted
// (_pendingScale) and applied by the next render() right before it draws. `needsRedraw` is
// true from any reallocation of the canvas until the next draw; the game loop never lets the
// frame cap skip such a frame.
import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { LIGHTING, POST, pipelineProfileFor, visualProfile } from "../config.js";

/** Session fog of stream A's pipeline (01 §4.1 rule 3): stream D's rig adopts and recolours it. */
export const PIPELINE_FOG = Object.freeze({ color: 0x07090b, density: 0.022 });
/** FogExp2 hides geometry fully (fog factor ≥ 0.995) beyond FOG_EXP2_CLEAR / density metres. */
export const FOG_EXP2_CLEAR = 2.31;
/** AO turns back on only this far above aoMinRenderScale (hysteresis, 01 §4.8). */
export const AO_HYSTERESIS = 0.05;
const EPSILON = 1e-6;
/**
 * Viewmodel pass of the direct path (R-A13, low without a composer): layer of the weapon
 * (visuals/layers.js LAYERS.VIEWMODEL) and its camera, like D's StationScenePass.
 */
export const DIRECT_VIEWMODEL = Object.freeze({ layer: 2, fov: POST.viewmodel.fov, near: 0.01, far: 20 });

/**
 * @typedef {object} PipelineConfig  stream A's pipeline (render/install.js)
 * @property {(gl: WebGLRenderingContext) => { tier: string, renderer?: string }} [detectTier]
 *   render/quality-detect.js#detectGpuTier
 * @property {new (config: object) => object} [AdaptiveResolution] render/adaptive-resolution.js
 * @property {boolean} [adaptive] run the adaptive resolution (false in test mode)
 * @property {boolean} [test] test mode: render scale stays 1 unless the test API sets it
 * @property {boolean} [fog] create the session FogExp2 (default true)
 */
let pipelineConfig = null;

/**
 * Installs stream A's pipeline config for every pipeline created afterwards
 * (render/install.js); null = the defaults (no tier detection, no adaptive resolution).
 * @param {PipelineConfig|null} config
 * @returns {Readonly<PipelineConfig>|null}
 */
export function configurePipeline(config) {
    pipelineConfig = config ? Object.freeze({ ...config }) : null;
    return pipelineConfig;
}

/** The installed pipeline config (null = defaults). */
export function getPipelineConfig() {
    return pipelineConfig;
}

/**
 * What a pipeline of `quality` builds (pure, unit tested).
 * @param {"high"|"low"} quality
 * @param {{ lean?: boolean, config?: PipelineConfig|null, tier?: string }} [options]
 *   lean = test rendering without composer and shadows (no ?render=full)
 */
export function pipelineSetup(quality, { lean = false, config = null, tier = "discrete" } = {}) {
    const look = visualProfile(quality, { visuals: "v7" });
    const options = config ?? {};
    const profile = pipelineProfileFor(quality, { tier });
    const composer = !lean && profile.composer;
    return {
        profile,
        // Lean test runs keep the plain context; production low draws into the canvas with MSAA.
        antialias: lean ? quality === "high" : !composer,
        composer,
        shadows: !lean && profile.shadows,
        pixelRatioCap: profile.pixelRatio,
        msaaSamples: profile.msaaSamples,
        ssao: Boolean(look.ssao && profile.ao),
        renderScale: lean || options.test ? 1 : profile.renderScale.start,
        adaptive: Boolean(options.adaptive && options.AdaptiveResolution && !lean && !options.test),
    };
}

/**
 * Far plane for the fog (01 §4.7): FogExp2 needs far ≥ 2.31 / density, linear fog its
 * far distance; never nearer than the profile's cameraFar nor farther than maxFar.
 * @param {THREE.Fog|THREE.FogExp2|null} fog
 * @param {number} minFar profile cameraFar
 * @param {number} maxFar the camera's original far plane
 */
export function fogFarFor(fog, minFar, maxFar) {
    let far = maxFar;
    if (fog?.isFogExp2 && fog.density > 0) far = FOG_EXP2_CLEAR / fog.density;
    else if (fog?.isFog && fog.far > 0) far = fog.far;
    return Math.min(maxFar, Math.max(minFar, far));
}

export class RenderingPipeline {
    /**
     * @param {HTMLCanvasElement} canvas
     * @param {THREE.Scene} scene
     * @param {THREE.Camera} camera
     * @param {"high"|"low"} quality
     * @param {boolean} [testMode] lean test rendering: no composer, no shadows
     * @param {{ postChain?: (pipeline: RenderingPipeline, profile: object) => object|void,
     *           pipeline?: PipelineConfig|null }} [options]
     *   postChain = ctx.providers.postChain (D's chain; without it the composer only has the RenderPass);
     *   pipeline overrides configurePipeline() (tests)
     */
    constructor(canvas, scene, camera, quality, testMode = false, options = {}) {
        this.canvas = canvas;
        this.scene = scene;
        this.camera = camera;
        this.quality = quality;
        this.testMode = testMode;
        this.postChain = options.postChain ?? null;
        this.config = (options.pipeline !== undefined ? options.pipeline : pipelineConfig) ?? {};
        let setup = pipelineSetup(quality, { lean: testMode, config: this.config });
        this.composer = null;
        this.postChainApi = null;
        this.adaptive = null;
        this.aoEnabled = true;
        /** A4: the far plane follows the fog (debug top-down camera turns it off). */
        this.autoFar = false;
        /** REN-1: scale chosen by the adaptive resolution, applied by the next render(); null = none. */
        this._pendingScale = null;
        /** REN-1: the canvas was reallocated (it is empty) and nothing has been drawn into it yet. */
        this.needsRedraw = false;
        /** REN-1: canvas reallocations and applied render scale changes (test API, measurements). */
        this.canvasResizes = 0;
        this.scaleChanges = 0;

        this.renderer = new THREE.WebGLRenderer({
            canvas,
            antialias: setup.antialias,
            powerPreference: "high-performance",
        });
        /** GPU info of the renderer's context (A4, render/quality-detect.js); null without detection. */
        this.gpu = this.config.detectTier?.(this.renderer.getContext()) ?? null;
        const tier = this.gpu?.tier ?? "discrete";
        if (tier !== "discrete") setup = pipelineSetup(quality, { lean: testMode, config: this.config, tier });
        this.setup = setup;
        /** A4 profile (pipelineProfileFor). */
        this.pipelineProfile = setup.profile;
        this.tier = setup.profile.tier ?? null;
        // Profile handed to the post chain: the v7 look (LOOK + RENDER_BUDGET) plus A's pipeline values.
        this.profile = Object.freeze({
            ...visualProfile(quality, { visuals: "v7" }),
            pixelRatio: setup.pixelRatioCap,
            msaaSamples: setup.msaaSamples,
            shadows: setup.profile.shadows,
            anisotropy: setup.profile.anisotropy,
            ssao: setup.ssao,
        });
        this.basePixelRatio = Math.min(window.devicePixelRatio, setup.pixelRatioCap);
        /** Adaptive resolution factor (A4): pixel ratio = min(DPR, cap) × renderScale. */
        this.renderScale = setup.renderScale;
        this.pixelRatio = this.basePixelRatio * this.renderScale;

        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = LIGHTING.exposure;
        this._exposureBase = LIGHTING.exposure;
        /**
         * F2 (04 R-A12, R-A13): the look drawn without a composer (low, lean tests) uses
         * AgX like D's post chain, the rig's auto exposure (exposureSource) and a separate
         * viewmodel pass after clearDepth (the weapon never sinks into walls); cameraFX
         * (ctx.visuals.cameraFX) is applied around the frame. Set before any compile, so the
         * tone mapping never changes a program key later.
         */
        this.directLook = !setup.composer;
        if (this.directLook) this.renderer.toneMapping = THREE.AgXToneMapping;
        /** @type {(() => number)|null} exposure multiplier of D's rig (lighting.exposure × bias) */
        this.exposureSource = null;
        /** @type {{ apply(camera: THREE.Camera): boolean, restore(camera: THREE.Camera): boolean }|null} */
        this.cameraFX = null;
        this._viewmodelCamera = null;
        this.renderer.shadowMap.enabled = setup.shadows;
        // PCFSoftShadowMap is deprecated in r185 (falls back to PCF with a warning).
        this.renderer.shadowMap.type = THREE.PCFShadowMap;
        this.renderer.shadowMap.autoUpdate = false;
        this.renderer.info.autoReset = false;
        this.renderer.setPixelRatio(this.pixelRatio);
        this.renderer.setSize(window.innerWidth, window.innerHeight, false);

        this._createSessionFog();
        if (setup.composer) this._createComposer();
        this._maxFar = camera.far;
        this.autoFar = true;
        this._updateAo();
        if (setup.adaptive) {
            this.adaptive = new this.config.AdaptiveResolution({
                ...setup.profile.renderScale,
                start: this.renderScale,
                // PERF-1: a display faster than 60 Hz lowers the scale only to softMin (the AO
                // threshold on high); further down only when 60 fps is missed.
                softMin: setup.profile.renderScale.softMin ?? null,
            });
            this._adaptiveTarget = null;
        }
    }

    /**
     * One FogExp2 and background for the session (01 §4.1 rule 3, §4.7), so the session
     * warm-up compiles the fog variant before the first sector. Stream D's rig adopts
     * this FogExp2 and only recolours it.
     */
    _createSessionFog() {
        if (this.config?.fog === false) return;
        if (!this.scene.fog) this.scene.fog = new THREE.FogExp2(PIPELINE_FOG.color, PIPELINE_FOG.density);
        if (!this.scene.background) this.scene.background = this.scene.fog.color;
    }

    _createComposer() {
        const target = new THREE.WebGLRenderTarget(
            Math.max(1, Math.floor(window.innerWidth * this.pixelRatio)),
            Math.max(1, Math.floor(window.innerHeight * this.pixelRatio)),
            {
                type: THREE.HalfFloatType,
                depthBuffer: true,
                stencilBuffer: false,
            },
        );
        target.samples = this.profile.msaaSamples;
        target.texture.name = `orion-composer-${this.quality}`;

        this.composer = new EffectComposer(this.renderer, target);
        this.composer.setPixelRatio(this.pixelRatio);
        this.composer.setSize(window.innerWidth, window.innerHeight);
        this.renderPass = new RenderPass(this.scene, this.camera);
        this.composer.addPass(this.renderPass);
        // Integration point (05 §5.2): AO, bloom, tone mapping and output come from providers.postChain.
        this.postChainApi = this.postChain?.(this, this.profile) ?? null;
    }

    /**
     * Render target the scene pass draws into: the composer's read buffer (linear, no
     * tone mapping), or null when the scene goes straight to the canvas (sRGB + tone
     * mapping in the material). render/prewarm.js compiles with this target bound so
     * the programs match the game's (01 §4.3 b, Appendix B).
     * @returns {THREE.WebGLRenderTarget|null}
     */
    sceneRenderTarget() {
        return this.composer ? this.composer.readBuffer : null;
    }

    markShadowsDirty() {
        if (this.renderer.shadowMap.enabled) {
            this.renderer.shadowMap.needsUpdate = true;
        }
    }

    setExposure(scale) {
        this._exposureBase = LIGHTING.exposure * scale;
        this.renderer.toneMappingExposure = this._exposureBase;
    }

    resize(width = window.innerWidth, height = window.innerHeight) {
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
        // The window may have moved to a display with another devicePixelRatio.
        const base = Math.min(window.devicePixelRatio, this.setup.pixelRatioCap);
        if (base !== this.basePixelRatio) {
            this.basePixelRatio = base;
            this._applyPixelRatio();
        }
        this.renderer.setSize(width, height, false);
        this.composer?.setSize(width, height);
        this._canvasReallocated();
    }

    /** REN-1: the canvas lost its content; the next frame must be drawn (see needsRedraw). */
    _canvasReallocated() {
        this.needsRedraw = true;
        this.canvasResizes = (this.canvasResizes ?? 0) + 1;
    }

    /** Whether the post chain has an ambient occlusion pass that can be switched. */
    hasAo() {
        return typeof this.postChainApi?.setAoEnabled === "function" || Boolean(this.ssaoPass);
    }

    /**
     * Switches ambient occlusion (01 §4.7: only pass.enabled, nothing compiles). The post
     * chain of stream D returns { setAoEnabled(on) } when it built an AO pass.
     * @param {boolean} on
     * @returns {boolean} the new state (false without an AO pass)
     */
    setAoEnabled(on) {
        const enabled = Boolean(on) && this.hasAo();
        if (typeof this.postChainApi?.setAoEnabled === "function") this.postChainApi.setAoEnabled(enabled);
        else if (this.ssaoPass) this.ssaoPass.enabled = enabled;
        this.aoEnabled = enabled;
        return enabled;
    }

    /** AO follows the render scale: off below aoMinRenderScale, back on 0.05 above it (01 §4.8). */
    _updateAo() {
        const profile = this.pipelineProfile;
        if (!this.hasAo()) return;
        if (!profile.ao) {
            if (this.aoEnabled) this.setAoEnabled(false);
            return;
        }
        const min = profile.aoMinRenderScale;
        if (this.aoEnabled && this.renderScale < min - EPSILON) this.setAoEnabled(false);
        else if (!this.aoEnabled && this.renderScale >= min + AO_HYSTERESIS - EPSILON) this.setAoEnabled(true);
    }

    /**
     * render/prewarm.js upload frame: turns on a pass the render scale switched off, so
     * its programs exist before play; returns the function that restores the state.
     * @returns {() => void}
     */
    enablePassesForWarmup() {
        if (!this.hasAo() || this.aoEnabled) return () => {};
        this.setAoEnabled(true);
        return () => this.setAoEnabled(false);
    }

    _applyPixelRatio() {
        this.pixelRatio = this.basePixelRatio * this.renderScale;
        this.renderer.setPixelRatio(this.pixelRatio);
        // EffectComposer.setPixelRatio resizes both targets and the passes (size only:
        // format and samples stay, 01 §4.1 rule 7).
        this.composer?.setPixelRatio(this.pixelRatio);
        this._canvasReallocated();
    }

    _setScale(scale) {
        const range = this.pipelineProfile.renderScale;
        const next = Math.round(Math.min(range.max, Math.max(range.min, scale)) * 1000) / 1000;
        if (next === this.renderScale) return next;
        this.renderScale = next;
        this.scaleChanges = (this.scaleChanges ?? 0) + 1;
        this._applyPixelRatio();
        this._updateAo();
        return next;
    }

    /**
     * Render scale (01 §4.8): pixel ratio = min(devicePixelRatio, cap) × scale, clamped
     * to the profile's range. A manual change (test API) restarts the adaptive controller.
     * @param {number} scale
     * @returns {number} the applied scale
     */
    setRenderScale(scale) {
        const value = Number(scale);
        if (!Number.isFinite(value)) return this.renderScale;
        this._pendingScale = null;
        const next = this._setScale(value);
        this.adaptive?.reset(next);
        return next;
    }

    /**
     * One rendered frame interval while playing (game/loop.js): the adaptive resolution
     * may choose another render scale. No allocation.
     *
     * REN-1: the call comes after the frame was drawn, so the scale is NOT applied here
     * (a reallocated canvas is presented empty: one black frame per change). It waits in
     * _pendingScale for the next render(), which resizes and draws in the same task.
     * @param {number} intervalMs
     * @param {number} nowS
     * @param {number} [targetIntervalMs] the frame pacing's cadence (k vsyncs × refresh, PERF-1)
     * @returns {boolean} true when the scale will change with the next frame
     */
    sampleFrame(intervalMs, nowS, targetIntervalMs) {
        const adaptive = this.adaptive;
        if (!adaptive) return false;
        if (targetIntervalMs > 0 && targetIntervalMs !== this._adaptiveTarget) {
            this._adaptiveTarget = targetIntervalMs;
            adaptive.setTargetInterval(targetIntervalMs);
        }
        if (!adaptive.sample(intervalMs, nowS)) return false;
        this._pendingScale = adaptive.scale;
        return this._pendingScale !== this.renderScale;
    }

    /**
     * REN-1: applies the scale the adaptive resolution chose after the previous frame.
     * render() calls it before drawing, so the reallocated canvas is filled in the same task.
     * @returns {boolean} true when the render scale changed
     */
    applyPendingScale() {
        const pending = this._pendingScale;
        this._pendingScale = null;
        if (!Number.isFinite(pending)) return false;
        const before = this.renderScale;
        return this._setScale(pending) !== before;
    }

    _syncCameraFar() {
        const far = fogFarFor(this.scene.fog, this.pipelineProfile.cameraFar, this._maxFar);
        if (Math.abs(this.camera.far - far) > 0.01) {
            this.camera.far = far;
            this.camera.updateProjectionMatrix();
        }
    }

    render(delta = 0) {
        // REN-1: a pending render scale is applied here, right before the draw fills the canvas.
        if (Number.isFinite(this._pendingScale)) this.applyPendingScale();
        if (this.autoFar) this._syncCameraFar();
        this.renderer.info.reset();
        if (this.composer) this.composer.render(delta);
        else if (this.directLook) this._renderDirectLook();
        else this.renderer.render(this.scene, this.camera);
        this.needsRedraw = false;
    }

    /** Look without a composer (R-A12, R-A13): exposure, camera effects, viewmodel pass. */
    _renderDirectLook() {
        const { renderer, scene, camera } = this;
        const exposure = this.exposureSource?.();
        renderer.toneMappingExposure = this._exposureBase * (Number.isFinite(exposure) && exposure > 0 ? exposure : 1);
        const fx = this.cameraFX;
        const applied = fx?.apply(camera) ?? false;
        const layer = DIRECT_VIEWMODEL.layer;
        if (camera.layers.isEnabled(layer)) {
            const mask = camera.layers.mask;
            camera.layers.disable(layer);
            renderer.render(scene, camera);
            camera.layers.mask = mask;
            const viewmodel = this._directViewmodelCamera(camera);
            const autoClear = renderer.autoClear;
            const background = scene.background;
            const autoUpdate = scene.matrixWorldAutoUpdate;
            renderer.autoClear = false;
            scene.background = null; // a colour background would force a clear
            scene.matrixWorldAutoUpdate = false; // matrices are current from the world render
            renderer.clearDepth();
            renderer.render(scene, viewmodel);
            scene.matrixWorldAutoUpdate = autoUpdate;
            scene.background = background;
            renderer.autoClear = autoClear;
        } else {
            renderer.render(scene, camera);
        }
        if (applied) fx.restore(camera);
        renderer.toneMappingExposure = this._exposureBase;
    }

    /** Camera of the viewmodel pass: the main camera's (shaken) transform, 52° / 0.01 m. */
    _directViewmodelCamera(camera) {
        let viewmodel = this._viewmodelCamera;
        if (!viewmodel) {
            viewmodel = new THREE.PerspectiveCamera(DIRECT_VIEWMODEL.fov, camera.aspect, DIRECT_VIEWMODEL.near, DIRECT_VIEWMODEL.far);
            viewmodel.name = "orion-direct-viewmodel-camera";
            viewmodel.layers.set(DIRECT_VIEWMODEL.layer);
            viewmodel.matrixAutoUpdate = false;
            viewmodel.matrixWorldAutoUpdate = false;
            this._viewmodelCamera = viewmodel;
        }
        if (viewmodel.aspect !== camera.aspect) {
            viewmodel.aspect = camera.aspect;
            viewmodel.updateProjectionMatrix();
        }
        camera.updateMatrixWorld();
        viewmodel.matrixWorld.copy(camera.matrixWorld);
        viewmodel.matrixWorldInverse.copy(camera.matrixWorldInverse);
        return viewmodel;
    }

    getStats() {
        const { info } = this.renderer;
        return {
            quality: this.quality,
            composer: Boolean(this.composer),
            ssao: this.hasAo() && this.aoEnabled,
            shadows: this.renderer.shadowMap.enabled,
            pixelRatio: this.pixelRatio,
            renderScale: this.renderScale,
            pendingScale: Number.isFinite(this._pendingScale) ? this._pendingScale : null,
            needsRedraw: Boolean(this.needsRedraw),
            canvasResizes: this.canvasResizes ?? 0,
            scaleChanges: this.scaleChanges ?? 0,
            pipeline: "v7",
            tier: this.tier,
            msaaSamples: this.composer ? this.profile.msaaSamples : 0,
            antialias: this.setup.antialias,
            cameraFar: this.camera.far,
            calls: info.render.calls,
            triangles: info.render.triangles,
            points: info.render.points,
            lines: info.render.lines,
            geometries: info.memory.geometries,
            textures: info.memory.textures,
        };
    }

    dispose() {
        this.composer?.dispose();
        this.renderer.dispose();
    }
}
