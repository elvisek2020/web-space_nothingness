// [A] Shader and upload prewarm (01 §4.3, 05 §4.6). Loaded by render/install.js with a
// dynamic import(); the constant light set of the pool is what makes the compiled
// program keys match the game's.
//
// ensureSessionWarm(ctx)  once per renderer: warmupRoot from providers.warmupSpecimens,
//                         texture uploads, compileAsync with the scene render target bound,
//                         post-processing materials (D hook). The root stays in the scene,
//                         hidden, until the end of the session (its materials keep usedTimes ≥ 1).
// prewarm(ctx, level, …)  every sector (providers.prewarm): session warm, compileAsync of the
//                         sector, one frame with culling disabled and the specimens visible
//                         (geometry/texture upload, shadow and post passes), one normal frame,
//                         then perf.setProgramBaseline: from here on compileEvents must stay 0.
import * as THREE from "three";
import { EVENTS } from "../core/events.js";
import { perf } from "../core/perf.js";
import { getVisuals } from "../visual-utils.js";
import { getMaterialOverrides } from "./materials.js";

export const PREWARM_DEFAULTS = Object.freeze({
    /** Distance of the specimen root in front of the camera (01 §4.3 a.1). */
    specimenDistance: 3,
    /** compileAsync never blocks the loading screen longer than this (lost context, driver bug). */
    compileTimeoutMs: 30000,
    /** Fallback when requestAnimationFrame does not fire (hidden tab). */
    frameTimeoutMs: 250,
});

/** @type {WeakMap<object, SessionWarmState>} per GameContext */
const sessions = new WeakMap();

/**
 * @typedef {object} SessionWarmReport
 * @property {number} ms
 * @property {number} specimens        objects in warmupRoot
 * @property {string[]} failedSpecimens factories that threw (logged, skipped)
 * @property {number} strippedLights   lights removed from specimens (specimens must not carry lights)
 * @property {number} textures         textures passed to renderer.initTexture
 * @property {number} postMaterials    post-processing materials compiled (D hook)
 * @property {number} programsBefore
 * @property {number} programsAfter
 *
 * @typedef {object} SessionWarmState
 * @property {object} renderer
 * @property {THREE.Group|null} root
 * @property {Promise<SessionWarmReport>} promise
 * @property {SessionWarmReport|null} report
 */

function now() {
    return globalThis.performance?.now?.() ?? Date.now();
}

function programCount(renderer) {
    return renderer?.info?.programs?.length ?? 0;
}

function safeProgress(onProgress, ratio) {
    try {
        onProgress?.(Math.min(1, Math.max(0, ratio)));
    } catch {
        // Progress reporting must never break the prewarm.
    }
}

/** Resolves `promise`, or undefined after `ms` (logged): the loading screen never hangs. */
function withTimeout(promise, ms, label) {
    if (!Number.isFinite(ms) || ms <= 0) return promise;
    let timer = null;
    const timeout = new Promise((resolve) => {
        timer = globalThis.setTimeout(() => {
            console.warn(`[ORION-9] prewarm: ${label} did not finish within ${ms} ms, continuing`);
            resolve(undefined);
        }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => globalThis.clearTimeout(timer));
}

/** Next animation frame (or a timeout when rAF is paused). */
export function nextAnimationFrame(timeoutMs = PREWARM_DEFAULTS.frameTimeoutMs) {
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            resolve();
        };
        globalThis.requestAnimationFrame?.(finish);
        globalThis.setTimeout(finish, timeoutMs);
    });
}

/**
 * Render target the scene pass uses (RenderingPipeline.sceneRenderTarget(), 01 §4.3 b),
 * or null for a pipeline that draws the scene straight to the canvas.
 */
export function sceneRenderTarget(rendering) {
    if (typeof rendering?.sceneRenderTarget === "function") return rendering.sceneRenderTarget();
    return rendering?.composer?.readBuffer ?? null;
}

/**
 * renderer.compileAsync with `target` bound. three.js reads the output colour space and
 * tone mapping of a program from the bound target (Appendix B); the target is bound only
 * for the synchronous part, so frames rendered while the promise is pending are unaffected.
 * @returns {Promise<void>}
 */
export async function compileForTarget(renderer, object, camera, targetScene, target, timeoutMs = PREWARM_DEFAULTS.compileTimeoutMs) {
    const previous = renderer.getRenderTarget();
    let pending;
    renderer.setRenderTarget(target ?? null);
    try {
        pending = renderer.compileAsync(object, camera, targetScene);
    } finally {
        renderer.setRenderTarget(previous);
    }
    await withTimeout(pending, timeoutMs, "compileAsync");
}

/** Removes every light below `root` (specimens must not change the scene's light set). */
export function stripLights(root) {
    const lights = [];
    root.traverse((object) => {
        if (object !== root && object.isLight) lights.push(object);
    });
    lights.forEach((light) => light.removeFromParent());
    return lights.length;
}

function addSpecimen(root, value) {
    if (!value) return 0;
    if (Array.isArray(value)) return value.reduce((sum, item) => sum + addSpecimen(root, item), 0);
    if (!value.isObject3D) return 0;
    root.add(value);
    return 1;
}

/**
 * Builds the specimen root from the factories (05 §4.6). A factory returns an Object3D,
 * an array of them or null; one that throws is logged and skipped, so a broken stream
 * never blocks the loading screen.
 * @param {object} ctx GameContext
 * @param {Array<(ctx: object) => any>} [factories] providers.warmupSpecimens
 * @returns {{ root: THREE.Group, failed: string[], strippedLights: number }}
 */
export function buildWarmupRoot(ctx, factories = ctx.providers?.warmupSpecimens ?? []) {
    const root = new THREE.Group();
    root.name = "prewarm-specimens";
    root.userData.prewarmRoot = true;
    const failed = [];
    factories.forEach((factory, index) => {
        try {
            addSpecimen(root, factory(ctx));
        } catch (error) {
            const label = factory?.specimenName || factory?.name || `#${index}`;
            failed.push(label);
            console.warn(`[ORION-9] prewarm specimen ${label} failed`, error);
        }
    });
    const strippedLights = stripLights(root);
    if (strippedLights) console.warn(`[ORION-9] prewarm: removed ${strippedLights} light(s) from specimens`);
    return { root, failed, strippedLights };
}

const _forward = new THREE.Vector3();

/** Puts `object` `distance` m in front of the camera (world space; object is a scene child). */
export function placeInFrontOf(object, camera, distance = PREWARM_DEFAULTS.specimenDistance) {
    camera.updateMatrixWorld();
    camera.getWorldDirection(_forward);
    camera.getWorldPosition(object.position);
    object.position.addScaledVector(_forward, distance);
    object.updateMatrixWorld(true);
}

const TEXTURE_KEYS = Object.freeze([
    "map", "alphaMap", "aoMap", "bumpMap", "displacementMap", "emissiveMap", "envMap", "lightMap",
    "metalnessMap", "normalMap", "roughnessMap", "specularMap", "clearcoatMap", "clearcoatNormalMap",
    "clearcoatRoughnessMap", "sheenColorMap", "sheenRoughnessMap", "transmissionMap", "thicknessMap",
    "iridescenceMap", "iridescenceThicknessMap", "anisotropyMap", "specularIntensityMap", "specularColorMap",
    "matcap", "gradientMap",
]);

/** Textures of every material below `root` (plus ShaderMaterial uniforms). */
export function collectTextures(root, out = new Set()) {
    const addMaterial = (material) => {
        if (!material) return;
        TEXTURE_KEYS.forEach((key) => {
            const texture = material[key];
            if (texture?.isTexture) out.add(texture);
        });
        if (material.uniforms) {
            Object.values(material.uniforms).forEach((uniform) => {
                if (uniform?.value?.isTexture) out.add(uniform.value);
            });
        }
    };
    root.traverse((object) => {
        if (Array.isArray(object.material)) object.material.forEach(addMaterial);
        else addMaterial(object.material);
    });
    return out;
}

/**
 * Uploads textures before the first frame that samples them (01 §4.3 a.2). Cube and
 * render-target textures are skipped (PMREM and composer targets are already on the GPU).
 */
function initTextures(renderer, textures) {
    let count = 0;
    textures.forEach((texture) => {
        if (!texture || texture.isRenderTargetTexture || texture.isCubeTexture || texture.isVideoTexture) return;
        const image = texture.image;
        if (!image && !texture.isDataTexture) return;
        try {
            renderer.initTexture(texture);
            count += 1;
        } catch (error) {
            console.warn("[ORION-9] prewarm: texture upload failed", texture.name, error);
        }
    });
    return count;
}

function legacyTextureLibrary() {
    try {
        return getVisuals().textures;
    } catch {
        return null;
    }
}

/**
 * Textures stream D can list beyond the scene (01 §4.3 a.2, request to D:
 * `forEachTexture(fn)` on the v7 TextureLibrary or the legacy one).
 */
function libraryTextures(out) {
    let v7Library = null;
    try {
        v7Library = getMaterialOverrides()?.getLibrary?.() ?? null;
    } catch {
        v7Library = null;
    }
    [v7Library, legacyTextureLibrary()].forEach((library) => {
        if (typeof library?.forEachTexture === "function") {
            library.forEachTexture((texture) => {
                if (texture?.isTexture) out.add(texture);
            });
        }
    });
    return out;
}

let fullscreenGeometry = null;

function fullscreenTriangle() {
    if (!fullscreenGeometry) {
        fullscreenGeometry = new THREE.BufferGeometry();
        fullscreenGeometry.setAttribute("position", new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
        fullscreenGeometry.setAttribute("uv", new THREE.Float32BufferAttribute([0, 2, 0, 0, 2, 0], 2));
    }
    return fullscreenGeometry;
}

/**
 * Post-processing materials (01 §4.3 a.4, request 6.3 to D): the pipeline exposes
 * `postPrewarmMaterials: Array<{ material, toScreen }>` (set by D's post chain). Off-screen
 * passes compile with a HalfFloat 4×4 target bound, the final pass with the canvas.
 * Without the hook the prewarm frame compiles the chain synchronously (loading screen).
 */
async function compilePostMaterials(ctx) {
    const entries = ctx.rendering?.postPrewarmMaterials;
    if (!Array.isArray(entries) || !entries.length) return 0;
    const { renderer } = ctx;
    const orthoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const offscreen = new THREE.Group();
    const onscreen = new THREE.Group();
    entries.forEach((entry) => {
        if (!entry?.material?.isMaterial) return;
        const mesh = new THREE.Mesh(fullscreenTriangle(), entry.material);
        mesh.frustumCulled = false;
        (entry.toScreen ? onscreen : offscreen).add(mesh);
    });
    const helperTarget = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
    try {
        if (offscreen.children.length) {
            await compileForTarget(renderer, offscreen, orthoCamera, ctx.scene, helperTarget);
        }
        if (onscreen.children.length) {
            await compileForTarget(renderer, onscreen, orthoCamera, ctx.scene, null);
        }
    } finally {
        helperTarget.dispose();
    }
    return offscreen.children.length + onscreen.children.length;
}

async function runSessionWarm(ctx, state) {
    const { renderer, scene, camera, rendering } = ctx;
    const started = now();
    const programsBefore = programCount(renderer);
    const { root, failed, strippedLights } = buildWarmupRoot(ctx);
    // The root stays in the scene for the whole session: freeze the local matrices of
    // the specimens so the per-frame matrix update only multiplies them.
    root.traverse((object) => {
        if (object === root) return;
        object.updateMatrix();
        object.matrixAutoUpdate = false;
    });
    state.root = root;
    scene.add(root);
    root.visible = true;
    placeInFrontOf(root, camera);

    const textures = libraryTextures(collectTextures(scene));
    const textureCount = initTextures(renderer, textures);

    // 01 §4.3 a.3: the specimens compile against the scene's lights and the game's target.
    await compileForTarget(renderer, root, camera, scene, sceneRenderTarget(rendering));
    const postMaterials = await compilePostMaterials(ctx);
    root.visible = false;
    const report = {
        ms: now() - started,
        specimens: root.children.length,
        failedSpecimens: failed,
        strippedLights,
        textures: textureCount,
        postMaterials,
        programsBefore,
        programsAfter: programCount(renderer),
    };
    state.report = report;
    return report;
}

/**
 * Once per renderer and session (01 §4.3 a). Safe to call early (INT: right after the
 * renderer, light pool and player exist, e.g. after login); later calls only wait.
 * @param {object} ctx GameContext (renderer, scene, camera, rendering, providers)
 * @returns {Promise<SessionWarmReport>}
 */
export function ensureSessionWarm(ctx) {
    const existing = sessions.get(ctx);
    if (existing && existing.renderer === ctx.renderer) return existing.promise;
    if (!ctx.renderer || !ctx.scene || !ctx.camera) {
        return Promise.reject(new Error("ensureSessionWarm needs the renderer, scene and camera"));
    }
    /** @type {SessionWarmState} */
    const state = { renderer: ctx.renderer, root: null, report: null, promise: null };
    sessions.set(ctx, state);
    state.promise = runSessionWarm(ctx, state).catch((error) => {
        console.error("[ORION-9] session prewarm failed", error);
        if (state.root) state.root.visible = false;
        state.report = {
            ms: 0, specimens: state.root?.children.length ?? 0, failedSpecimens: ["session"], strippedLights: 0,
            textures: 0, postMaterials: 0, programsBefore: 0, programsAfter: programCount(ctx.renderer),
        };
        return state.report;
    });
    return state.promise;
}

/** Session warm state for the test API and the debug overlay (null before the first call). */
export function sessionWarmState(ctx) {
    const state = sessions.get(ctx);
    if (!state) return null;
    return { done: Boolean(state.report), root: state.root, report: state.report };
}

function forEachRoomGroup(world, callback) {
    const groups = world?.roomGroups;
    if (!groups) return;
    if (typeof groups.forEach === "function") groups.forEach((group) => group?.isObject3D && callback(group));
    else Object.values(groups).forEach((group) => group?.isObject3D && callback(group));
}

/**
 * Shows every room the portal visibility hides (B, world/visibility.js) and returns
 * the restore function, or null. Prefers visibility.showAll() → restore; otherwise uses
 * setEnabled(false/true) of createRoomVisibility when it is on and has already hidden
 * rooms (before its first update every zone group is still visible).
 */
function revealAllRooms(visibility) {
    if (!visibility) return null;
    if (typeof visibility.showAll === "function") {
        const restore = visibility.showAll();
        return typeof restore === "function" ? restore : null;
    }
    if (typeof visibility.setEnabled !== "function") return null;
    const stats = typeof visibility.stats === "function" ? visibility.stats() : null;
    if (!stats?.enabled || !(stats.frames > 0)) return null;
    visibility.setEnabled(false);
    return () => visibility.setEnabled(true);
}

/**
 * Upload frame setup (01 §4.3 c): frustum culling off for every node, `show` objects and
 * every room group visible (world.roomGroups, world.visibility.showAll() or setEnabled), instanced meshes with
 * count ≥ 1, and (A5) every dynamic root the room culling hid (hooks.showAll(), ctx.visibility).
 * Lights are never touched (the light set stays the session's). Returns the function that
 * restores everything.
 * @param {THREE.Scene} scene
 * @param {{ show?: THREE.Object3D[], world?: object|null, hooks?: { showAll(): () => void }|null }} [options]
 * @returns {() => void}
 */
export function disableCulling(scene, { show = [], world = null, hooks = null } = {}) {
    // Culled dynamic roots first, so the traversal below also clears their frustum culling.
    let restoreHooks = null;
    try {
        restoreHooks = typeof hooks?.showAll === "function" ? hooks.showAll() : null;
    } catch (error) {
        console.warn("[ORION-9] prewarm: revealing culled objects failed", error);
    }
    const culled = [];
    const instanced = [];
    scene.traverse((object) => {
        if (object.frustumCulled) {
            culled.push(object);
            object.frustumCulled = false;
        }
        if (object.isInstancedMesh && object.count === 0 && object.instanceMatrix) {
            instanced.push(object);
            object.count = 1;
        }
    });
    const shown = [];
    const reveal = (object) => {
        if (object && !object.isLight && !object.visible) {
            shown.push(object);
            object.visible = true;
        }
    };
    show.forEach(reveal);
    forEachRoomGroup(world, reveal);
    let restoreVisibility = null;
    try {
        restoreVisibility = revealAllRooms(world?.visibility);
    } catch (error) {
        console.warn("[ORION-9] prewarm: revealing hidden rooms failed", error);
    }
    return () => {
        culled.forEach((object) => {
            object.frustumCulled = true;
        });
        instanced.forEach((object) => {
            object.count = 0;
        });
        shown.forEach((object) => {
            object.visible = false;
        });
        if (typeof restoreVisibility === "function") restoreVisibility();
        if (typeof restoreHooks === "function") restoreHooks();
    };
}

function markShadows(ctx) {
    const { renderer } = ctx;
    if (!renderer.shadowMap.enabled) return false;
    renderer.shadowMap.needsUpdate = true;
    const spot = ctx.lights?.getSpot?.(0);
    if (spot?.castShadow && spot.shadow) spot.shadow.needsUpdate = true;
    return true;
}

/**
 * providers.prewarm (05 §4.6): everything the sector can draw is compiled and uploaded
 * before the first playing frame, then the compile watchdog starts.
 * @param {object} ctx GameContext
 * @param {object|null} [level] LevelRuntime (defaults to ctx.level)
 * @param {(ratio: number) => void} [onProgress] 0..1
 * @returns {Promise<import("../game/providers.js").PrewarmReport & { session: SessionWarmReport, framesMs: number }>}
 */
export async function prewarm(ctx, level = ctx.level, onProgress = () => {}) {
    const { renderer, rendering, scene, camera } = ctx;
    if (!renderer || !rendering || !scene || !camera) throw new Error("prewarm needs the renderer (initRenderer first)");
    const started = now();
    const programsBefore = programCount(renderer);
    safeProgress(onProgress, 0.05);

    // (a) once per session; on later sectors this only waits for the finished promise.
    const session = await ensureSessionWarm(ctx);
    safeProgress(onProgress, 0.3);
    await level?.lighting?.ready;

    // (b) the sector with the game's render target (composer read buffer or canvas).
    scene.updateMatrixWorld(true);
    await compileForTarget(renderer, scene, camera, scene, sceneRenderTarget(rendering));
    safeProgress(onProgress, 0.6);

    // (c) one frame with culling off and the specimens in view: geometry and texture
    // uploads, shadow map variants, post-processing and override-material passes.
    const root = sessions.get(ctx)?.root ?? null;
    const framesStarted = now();
    if (root) placeInFrontOf(root, camera);
    const restore = disableCulling(scene, {
        show: root ? [root] : [],
        world: level?.world ?? null,
        hooks: ctx.visibility ?? null,
    });
    // A4: a pass the adaptive resolution switched off (AO below aoMinRenderScale) is drawn
    // too, so switching it back on later compiles nothing (01 §4.7: only pass.enabled).
    const restorePasses = typeof rendering.enablePassesForWarmup === "function"
        ? rendering.enablePassesForWarmup()
        : null;
    const shadows = markShadows(ctx);
    try {
        rendering.render(1 / 60);
    } finally {
        restorePasses?.();
        restore();
    }
    safeProgress(onProgress, 0.9);

    // One normal frame; the shadow map is drawn again without the specimens.
    await nextAnimationFrame();
    markShadows(ctx);
    rendering.render(1 / 60);
    perf.setProgramBaseline(renderer.info.programs);
    safeProgress(onProgress, 1);
    return {
        ms: now() - started,
        programsBefore,
        programsAfter: programCount(renderer),
        specimens: root?.children.length ?? 0,
        postPasses: Boolean(rendering.composer),
        shadows,
        framesMs: now() - framesStarted,
        session,
    };
}

/**
 * The watchdog guards one sector: when the sector is disposed the baseline ends, so the
 * next sector's build (and test runs that skip sectors without a prewarm) do not count
 * as runtime compiles; the next prewarm sets a new baseline. Counters are kept.
 * @param {object} ctx GameContext (ctx.bus)
 * @returns {() => void} unsubscribe
 */
export function attachPrewarmLifecycle(ctx) {
    if (typeof ctx.bus?.on !== "function") return () => {};
    return ctx.bus.on(EVENTS.levelDisposed, () => perf.clearProgramBaseline());
}
