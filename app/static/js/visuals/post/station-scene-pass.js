// [D] StationScenePass (04 §9.2): the first pass of the v7 post chain. It replaces
// the pipeline's RenderPass and draws
//   1. the WORLD layer into its own target (HalfFloat, MSAA of the profile, depth texture),
//   2. GTAO from that depth texture (normals reconstructed from depth: no second scene pass),
//   3. a compose pass into the composer's write buffer: colour × AO, depth copied with
//      gl_FragDepth so later layers depth-test against the world,
//   4. the VFX layer and, after clearing depth, the VIEWMODEL layer (own camera) on top.
// Exposure is applied by the tone mapping pass (render/post-chain-v7.js), so world,
// effects and weapon share it.
//
// Why compose instead of 04's "AO multiply + VFX into sceneRT": three r185 resolves an
// MSAA target after every render() and invalidates the multisampled colour attachment
// (WebGLTextures.updateMultisampleRenderTarget), so a second render into the MSAA
// target would blend over undefined colour on tile-based GPUs. The compose pass also
// merges 04's AO-apply and exposure-copy passes into one full-screen pass.
//
// Layers: VFX and VIEWMODEL renders happen only when the scene has renderables in
// those layers (census every POST.layerCensusFrames frames, no allocations), so the
// pass costs one scene traversal while nothing uses them (before D9/D10).
import * as THREE from "three";
import { FullScreenQuad, Pass } from "three/addons/postprocessing/Pass.js";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { POST } from "../../config/visuals.js";
import { LAYERS } from "../layers.js";

const VFX_BIT = 1 << LAYERS.VFX;
const VIEWMODEL_BIT = 1 << LAYERS.VIEWMODEL;

/** Compose shader: scene colour × AO, depth copied (GLSL ES 3.0, raw: key independent of lights and target). */
export const ComposeShader = Object.freeze({
    name: "OrionComposeShader",
    vertexShader: /* glsl */ `
precision highp float;
in vec3 position;
in vec2 uv;
out vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}`,
    fragmentShader: /* glsl */ `
precision highp float;
uniform sampler2D tScene;
uniform sampler2D tAO;
uniform highp sampler2D tDepth;
uniform float uAoIntensity;
in vec2 vUv;
out vec4 outColor;
void main() {
    vec4 color = texture(tScene, vUv);
    float ao = texture(tAO, vUv).r;
    color.rgb *= mix(1.0, ao, uAoIntensity);
    gl_FragDepth = texture(tDepth, vUv).r;
    outColor = color;
}`,
});

/** 1×1 white texture: AO input while AO is off (the program stays the same). */
function whiteTexture() {
    const texture = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    texture.name = "orion-post-white";
    texture.needsUpdate = true;
    return texture;
}

export function createComposeMaterial() {
    return new THREE.RawShaderMaterial({
        name: ComposeShader.name,
        glslVersion: THREE.GLSL3,
        uniforms: {
            tScene: { value: null },
            tAO: { value: null },
            tDepth: { value: null },
            uAoIntensity: { value: 0 },
        },
        vertexShader: ComposeShader.vertexShader,
        fragmentShader: ComposeShader.fragmentShader,
        blending: THREE.NoBlending,
        depthTest: true,
        depthWrite: true,
        depthFunc: THREE.AlwaysDepth,
        toneMapped: false,
    });
}

/**
 * @typedef {object} StationAoOptions
 * @property {number} scale share of the render size (0.5 = half)
 * @property {number} samples GTAO samples
 * @property {number} radius world units
 * @property {number} distanceExponent
 * @property {number} thickness
 * @property {number} distanceFallOff
 * @property {number} pdSamples Poisson denoise samples
 * @property {number} pdRings
 * @property {number} pdRadius
 * @property {number} blend AO intensity 0..1
 */

export class StationScenePass extends Pass {
    /**
     * @param {THREE.Scene} scene
     * @param {THREE.PerspectiveCamera} camera ctx.camera (the viewmodel camera becomes its child)
     * @param {{ width?: number, height?: number, samples?: number, ao?: StationAoOptions|null,
     *           onBeforeRender?: (deltaTime: number) => void, cameraFX?: { apply(camera): void, restore(camera): void } | null,
     *           layerCensusFrames?: number }} [options]
     */
    constructor(scene, camera, options = {}) {
        super();
        this.name = "scene";
        this.scene = scene;
        this.camera = camera;
        this.needsSwap = true;
        this.onBeforeRender = options.onBeforeRender ?? null;
        this.cameraFX = options.cameraFX ?? null;
        const width = Math.max(1, Math.floor(options.width ?? 1));
        const height = Math.max(1, Math.floor(options.height ?? 1));
        this.width = width;
        this.height = height;
        this.samples = Math.max(0, Math.floor(options.samples ?? 0));

        const depthTexture = new THREE.DepthTexture(width, height);
        depthTexture.name = "orion-scene-depth";
        this.sceneRT = new THREE.WebGLRenderTarget(width, height, {
            type: THREE.HalfFloatType,
            samples: this.samples,
            depthBuffer: true,
            stencilBuffer: false,
            depthTexture,
        });
        this.sceneRT.texture.name = "orion-scene-color";

        this.aoOptions = options.ao ?? null;
        this.gtao = null;
        this.aoEnabled = false;
        if (this.aoOptions) {
            const ao = this.aoOptions;
            // Constructed WITHOUT parameters: with parameters.depthTexture the r185 constructor
            // reads normalRenderTarget.depthTexture before it exists (04 §9.2). The unused
            // normalRenderTarget never allocates GPU memory (it is never rendered into).
            this.gtao = new GTAOPass(scene, camera, this._aoWidth(width), this._aoHeight(height));
            this.gtao.setGBuffer(depthTexture);
            this.gtao.updateGtaoMaterial({
                radius: ao.radius,
                distanceExponent: ao.distanceExponent,
                thickness: ao.thickness,
                distanceFallOff: ao.distanceFallOff,
                samples: ao.samples,
                scale: 1,
            });
            this.gtao.updatePdMaterial({ samples: ao.pdSamples, rings: ao.pdRings, radius: ao.pdRadius });
            this.gtao.output = GTAOPass.OUTPUT.Off;
            this.gtao.gtaoMaterial.name = "OrionGTAO";
            this.gtao.pdMaterial.name = "OrionGTAODenoise";
            this.aoEnabled = true;
        }

        this.whiteTexture = whiteTexture();
        this.composeMaterial = createComposeMaterial();
        const uniforms = this.composeMaterial.uniforms;
        uniforms.tScene.value = this.sceneRT.texture;
        uniforms.tDepth.value = depthTexture;
        this._applyAoUniforms();
        this.composeQuad = new FullScreenQuad(this.composeMaterial);

        const vm = POST.viewmodel;
        this.viewmodelCamera = new THREE.PerspectiveCamera(vm.fov, width / height, vm.near, vm.far);
        this.viewmodelCamera.name = "orion-viewmodel-camera";
        this.viewmodelCamera.layers.set(LAYERS.VIEWMODEL);
        camera.add(this.viewmodelCamera);

        // Layer census (renderables in VFX / VIEWMODEL); -1 = run on the first frame.
        this.layerCensusFrames = Math.max(1, Math.floor(options.layerCensusFrames ?? POST.layerCensusFrames));
        this._censusCountdown = 0;
        this.layerCounts = { vfx: 0, viewmodel: 0 };
        this._census = (object) => {
            if (!(object.isMesh || object.isPoints || object.isLine || object.isSprite)) return;
            const mask = object.layers.mask;
            if (mask & VFX_BIT) this.layerCounts.vfx += 1;
            if (mask & VIEWMODEL_BIT) this.layerCounts.viewmodel += 1;
        };
        this.stats = { frames: 0, aoFrames: 0, overlayRenders: 0 };
    }

    _aoWidth(width) {
        return Math.max(1, Math.ceil(width * (this.aoOptions?.scale ?? 1)));
    }

    _aoHeight(height) {
        return Math.max(1, Math.ceil(height * (this.aoOptions?.scale ?? 1)));
    }

    _applyAoUniforms() {
        const uniforms = this.composeMaterial.uniforms;
        const active = Boolean(this.gtao && this.aoEnabled);
        uniforms.tAO.value = active ? this.gtao.pdRenderTarget.texture : this.whiteTexture;
        uniforms.uAoIntensity.value = active ? this.aoOptions.blend : 0;
    }

    /** True when GTAO runs this frame. */
    get aoActive() {
        return Boolean(this.gtao && this.aoEnabled);
    }

    /** Names for getVisualProfile().postPasses: "scene" plus "ao" while AO runs. */
    get postNames() {
        return this.aoActive ? ["scene", "ao"] : ["scene"];
    }

    /**
     * Switches AO without compiling anything (01 §4.7: the adaptive resolution turns
     * it off first). Uniforms only; the compose program stays the same.
     * @returns {boolean} AO state after the call (false when the profile has no AO)
     */
    setAoEnabled(on) {
        this.aoEnabled = Boolean(on) && this.gtao !== null;
        this._applyAoUniforms();
        return this.aoEnabled;
    }

    /** Forces the layer census on the next frame (after adding VFX or viewmodel objects). */
    invalidateLayers() {
        this._censusCountdown = 0;
    }

    _runCensus() {
        this.layerCounts.vfx = 0;
        this.layerCounts.viewmodel = 0;
        this.scene.traverseVisible(this._census);
    }

    setSize(width, height) {
        const w = Math.max(1, Math.floor(width));
        const h = Math.max(1, Math.floor(height));
        this.width = w;
        this.height = h;
        this.sceneRT.setSize(w, h); // three resizes the depth texture when it sets the target up
        this.gtao?.setSize(this._aoWidth(w), this._aoHeight(h));
        this.viewmodelCamera.aspect = w / h;
        this.viewmodelCamera.updateProjectionMatrix();
    }

    render(renderer, writeBuffer, readBuffer, deltaTime = 0) {
        this.onBeforeRender?.(deltaTime);
        const { scene, camera } = this;
        if (this._censusCountdown <= 0) {
            this._runCensus();
            this._censusCountdown = this.layerCensusFrames;
        }
        this._censusCountdown -= 1;

        this.cameraFX?.apply(camera);
        const autoClear = renderer.autoClear;
        const layerMask = camera.layers.mask;
        const target = this.renderToScreen ? null : writeBuffer;

        // 1. World layer (the flashlight shadow map updates here, the only render with it).
        renderer.setRenderTarget(this.sceneRT);
        renderer.autoClear = true;
        camera.layers.set(LAYERS.WORLD);
        renderer.render(scene, camera);
        renderer.autoClear = false;

        // 2. AO from the resolved depth texture.
        if (this.aoActive) {
            this.gtao.render(renderer, null, this.sceneRT);
            this.stats.aoFrames += 1;
        }

        // 3. Compose colour × AO and the world depth into the write buffer.
        renderer.setRenderTarget(target);
        this.composeQuad.render(renderer);

        // 4. Overlay layers on top (depth-tested against the copied world depth).
        const vfx = this.layerCounts.vfx > 0;
        const viewmodel = this.layerCounts.viewmodel > 0;
        if (vfx || viewmodel) {
            const background = scene.background;
            const autoUpdate = scene.matrixWorldAutoUpdate;
            scene.background = null; // a colour background would force a clear
            scene.matrixWorldAutoUpdate = false; // matrices are current from render 1
            if (vfx) {
                camera.layers.set(LAYERS.VFX);
                renderer.render(scene, camera);
                this.stats.overlayRenders += 1;
            }
            if (viewmodel) {
                renderer.clearDepth();
                renderer.render(scene, this.viewmodelCamera);
                this.stats.overlayRenders += 1;
            }
            scene.matrixWorldAutoUpdate = autoUpdate;
            scene.background = background;
        }

        camera.layers.mask = layerMask;
        renderer.autoClear = autoClear;
        this.cameraFX?.restore(camera);
        this.stats.frames += 1;
    }

    /** Materials for the post prewarm (01 §4.3 a.4): compose and, with AO, GTAO + denoise. */
    prewarmMaterials() {
        const list = [{ material: this.composeMaterial, toScreen: this.renderToScreen }];
        if (this.gtao) {
            list.push({ material: this.gtao.gtaoMaterial, toScreen: false });
            list.push({ material: this.gtao.pdMaterial, toScreen: false });
        }
        return list;
    }

    dispose() {
        this.sceneRT.depthTexture?.dispose();
        this.sceneRT.dispose();
        if (this.gtao) {
            this.gtao.dispose();
            this.gtao.gtaoMaterial.dispose();
            this.gtao.blendMaterial.dispose();
        }
        this.composeMaterial.dispose();
        this.whiteTexture.dispose();
        this.viewmodelCamera.removeFromParent();
    }
}
