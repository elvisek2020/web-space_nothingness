// [D] Test API: look, post-processing and flashlight (05 §3.8). The factory
// reads ctx only inside the methods (importable and creatable in Node).
import * as THREE from "three";
import { programLabel } from "../core/perf.js";
import { getMaterialOverrides } from "../render/materials.js";

const TONE_MAPPING_NAMES = new Map([
    [THREE.NoToneMapping, "none"],
    [THREE.LinearToneMapping, "linear"],
    [THREE.ReinhardToneMapping, "reinhard"],
    [THREE.CineonToneMapping, "cineon"],
    [THREE.ACESFilmicToneMapping, "aces"],
    [THREE.CustomToneMapping, "custom"],
    [THREE.AgXToneMapping, "agx"],
    [THREE.NeutralToneMapping, "neutral"],
]);

const NO_FLASHLIGHT = Object.freeze({ available: false, on: false, castShadow: false });

/** Flashlight state (05 §3.8): the session controller of the v7 look, else unavailable. */
function flashlightState(ctx) {
    return ctx.visuals?.flashlight?.state?.() ?? { ...NO_FLASHLIGHT };
}

/**
 * Post-processing passes by name (empty without composer): the v7 chain's names
 * ("ao" inside "scene", 04 §9.1), else the legacy chain's list, else the composer's passes.
 */
function postPasses(rendering) {
    if (typeof rendering?.post?.names === "function") return rendering.post.names();
    if (!rendering?.composer) return [];
    if (Array.isArray(rendering.postPasses)) return [...rendering.postPasses];
    return rendering.composer.passes.map((pass) => pass.name || pass.constructor?.name || "pass");
}

/** Ambient occlusion technique currently running (05 §3.8). */
function aoMode(rendering) {
    if (typeof rendering?.post?.aoMode === "string") return rendering.post.aoMode;
    return rendering?.gtaoPass ? "gtao" : rendering?.ssaoPass ? "ssao" : "off";
}

/** Baked surface meshes of the scene (v7 surfaceMaterial) and their programs. */
function sceneSurfaces(scene) {
    const materials = new Set();
    const programKeys = new Set();
    let meshes = 0;
    let withAttribute = 0;
    scene?.traverse?.((object) => {
        if (!object.isMesh || !object.material) return;
        const list = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of list) {
            if (!material.userData?.bakedPatch) continue;
            meshes += 1;
            materials.add(material);
            programKeys.add(material.customProgramCacheKey());
            if (object.geometry?.attributes?.bakedIrradiance) withAttribute += 1;
        }
    });
    return {
        meshes,
        materials: materials.size,
        shared: [...materials].every((material) => material.userData.sharedVisual === true),
        programKeys: [...programKeys],
        withAttribute,
    };
}

/**
 * Live shader programs of the renderer (D11): id, label (material name or shader id),
 * the stream-specific program key when there is one, and the use count.
 */
function programList(renderer) {
    const programs = renderer?.info?.programs ?? [];
    return Array.from(programs, (program) => {
        const key = typeof program.cacheKey === "string" ? program.cacheKey : "";
        const custom = /orion-[a-z0-9-]+/.exec(key)?.[0] ?? null;
        return { id: program.id, label: programLabel(program), custom, usedTimes: program.usedTimes ?? 0 };
    });
}

export function visualsApi(ctx) {
    return {
        /**
         * Switches the flashlight (05 §3.8, E2E N9) like the Q key, without the fade.
         * @returns {boolean} the new state; false when there is no flashlight (legacy pool)
         */
        setFlashlight(on) {
            const flashlight = ctx.visuals?.flashlight;
            if (!flashlight?.state?.().available) return false;
            return flashlight.setOn(Boolean(on), { fade: false });
        },

        /**
         * Switches the v7 ambient occlusion like the adaptive resolution does (uniforms only,
         * no program is compiled). @returns {boolean} AO state; false without the v7 chain or AO
         */
        setAmbientOcclusion(on) {
            const rendering = ctx.rendering;
            const post = rendering?.post;
            if (typeof post?.setAoEnabled !== "function") return false;
            // Through the pipeline when it tracks the state (A4: overlay SSAO ON|OFF, adaptive AO).
            if (typeof rendering.setAoEnabled === "function") return rendering.setAoEnabled(Boolean(on));
            return post.setAoEnabled(Boolean(on));
        },

        /** Look profile of the running renderer (05 §3.8); `post` = v7 chain statistics or null. */
        getVisualProfile() {
            const rendering = ctx.rendering ?? null;
            const lighting = ctx.level?.lighting ?? null;
            return {
                aoMode: aoMode(rendering),
                postPasses: postPasses(rendering),
                toneMapping: TONE_MAPPING_NAMES.get(ctx.renderer?.toneMapping) ?? "unknown",
                exposure: Number.isFinite(lighting?.exposure) ? lighting.exposure : 1,
                flashlight: flashlightState(ctx),
                post: rendering?.post?.getStats?.() ?? null,
            };
        },

        /**
         * Bakes the current sector now (04 §6.3) through the session's bake worker, also
         * in test mode where LOOK_TEST_OVERRIDES switch the bake off.
         * @returns {Promise<object|null>} rig bake statistics (getStats().bake) plus the
         *   client's (`client`), null without the v7 rig or static baked meshes
         */
        async runBakeForTest() {
            const lighting = ctx.level?.lighting;
            if (typeof lighting?.rebake !== "function") return null;
            const stats = await lighting.rebake();
            if (!stats) return null;
            return { ...lighting.getStats().bake, client: ctx.visuals?.bake?.getStats?.() ?? null };
        },

        /**
         * Dresses the current sector at `density` (04 §8, D8), also in test mode where
         * LOOK_TEST_OVERRIDES.kitDensity = 0; 0 removes the dressing. The constant bounce is
         * refilled (runBakeForTest() bakes it per vertex).
         * @returns {object|null} dressing statistics (items, byKey, newMeshes, mergedMeshes,
         *   triangles, byMaterial, ms …), null without the v7 rig or the v7 world
         */
        rebuildDressingForTest(density = 1) {
            const lighting = ctx.level?.lighting;
            if (typeof lighting?.rebuildDressing !== "function") return null;
            const stats = lighting.rebuildDressing(Number(density));
            if (ctx.renderer?.shadowMap) ctx.renderer.shadowMap.needsUpdate = true;
            return stats;
        },

        /**
         * Baked bounce of the static meshes (04 §6): attribute value ranges over the
         * baked meshes of the scene, for checks that the bake wrote real values.
         */
        getBakeSample() {
            let meshes = 0;
            let vertices = 0;
            let min = Infinity;
            let max = -Infinity;
            let sum = 0;
            const distinct = new Set();
            ctx.scene?.traverse?.((object) => {
                const attribute = object.isMesh ? object.geometry?.attributes?.bakedIrradiance : null;
                if (!attribute) return;
                meshes += 1;
                const array = attribute.array;
                for (let i = 0; i < array.length; i += 3) {
                    const value = (array[i] + array[i + 1] + array[i + 2]) / 3;
                    if (value < min) min = value;
                    if (value > max) max = value;
                    sum += value;
                    vertices += 1;
                    if (distinct.size < 4096) distinct.add(Math.round(value * 1e4));
                }
            });
            return {
                meshes,
                vertices,
                min: vertices ? min : 0,
                max: vertices ? max : 0,
                mean: vertices ? sum / vertices : 0,
                distinct: distinct.size,
            };
        },

        /**
         * Triggers a v7 effect directly (D9, 04 §10.5) — the bus events of R-INT2 do not exist yet.
         * kind: "impact" { x, y, z, nx, ny, nz, weapon, surface } | "explosion" { x, y, z, radius }
         * | "acid" { x, y, z, size } | "death" { x, z, boss } | "hit" { x, y, z, dirX, dirZ, weapon }
         * | "clear". @returns {object|null} effects statistics, null without the v7 effects
         */
        fxForTest(kind, options = {}) {
            const fx = ctx.visuals?.fx;
            if (!fx) return null;
            const o = options ?? {};
            if (kind === "impact") fx.impact({ nx: 0, ny: 0, nz: 1, y: 1.4, weapon: "pulse", surface: "metal", ...o });
            else if (kind === "explosion") fx.explosion(o.x ?? 0, o.y ?? 0.5, o.z ?? 0, o.radius ?? 6, { legacy: Boolean(o.legacy) });
            else if (kind === "acid") fx.acidSplash(o.x ?? 0, o.y ?? 0, o.z ?? 0, o.size ?? 0.6);
            else if (kind === "death") fx.enemyDeath({ x: o.x ?? 0, z: o.z ?? 0, boss: Boolean(o.boss), type: o.type ?? "crawler" });
            else if (kind === "hit") fx.enemyHit({ x: o.x ?? 0, y: o.y ?? 1, z: o.z ?? 0, dirX: o.dirX ?? 0, dirZ: o.dirZ ?? 0, weapon: o.weapon ?? "pulse" });
            else if (kind === "clear") fx.clearLevel();
            else throw new Error(`fxForTest: unknown kind ${kind}`);
            return fx.getStats();
        },

        /**
         * Shows the procedural v7 viewmodel (D10) in place of the player's legacy weapon,
         * driven from the player's state (F1: player.js keeps its own weapon, R-A6).
         * @returns {object|false} viewmodel statistics, false without the v7 look
         */
        setViewmodelForTest(on = true, pose = null) {
            if (typeof ctx.visuals?.setViewmodel !== "function") return false;
            const state = ctx.visuals.setViewmodel(Boolean(on));
            const root = ctx.visuals.viewmodel?.root;
            if (root && Array.isArray(pose?.position)) root.position.fromArray(pose.position);
            if (root && Array.isArray(pose?.rotation)) root.rotation.fromArray(pose.rotation);
            return { on: state, ...(ctx.visuals.viewmodel?.getStats() ?? {}) };
        },

        /**
         * Switches the v7 camera effects (D10: bob, shake, FOV kick, punch), which are off in
         * test mode; `trauma` adds shake right away. @returns {object|null} CameraFX statistics
         */
        setCameraFxForTest(on = true, trauma = 0) {
            const cameraFX = ctx.visuals?.cameraFX;
            if (!cameraFX) return null;
            cameraFX.enabled = Boolean(on);
            if (trauma > 0) cameraFX.addTrauma(trauma);
            return cameraFX.getStats();
        },

        /**
         * Stream D counters (04 §20.2; decals and particles follow with D8–D9).
         * visuals = active look ("legacy" | "v7"); lighting = v7 rig statistics or null.
         * `{ programs: true }` adds `programList`: the live shader programs (D11 budget check).
         */
        getVisualStats(options = {}) {
            const overrides = getMaterialOverrides();
            const stats = overrides?.getStats?.() ?? null;
            const textures = stats?.textures ?? null;
            const lighting = ctx.level?.lighting?.getStats?.() ?? null;
            const fxStats = ctx.visuals?.fx?.getStats?.() ?? null;
            return {
                visuals: "v7",
                materialsV7: Boolean(stats),
                programKey: stats?.programKey ?? null,
                surfaceMaterials: stats?.surfaces ?? 0,
                creatureMaterialSets: stats?.creatures ?? 0,
                propMaterials: stats?.props ?? 0,
                textureSets: textures?.textureSets ?? 0,
                texturePending: textures?.pending ?? 0,
                textureMs: textures?.textureMs ?? 0,
                textureWorkers: textures?.workers ?? 0,
                sceneSurfaces: sceneSurfaces(ctx.scene),
                theme: lighting?.theme ?? null,
                anchors: lighting?.anchors ?? 0,
                deadAnchors: lighting?.deadAnchors ?? 0,
                exposure: lighting?.exposure ?? 1,
                envIntensity: lighting?.envIntensity ?? 0,
                bakeMs: lighting?.bake?.ms ?? 0,
                bake: lighting?.bake ?? null,
                dressing: lighting?.dressing ?? null,
                labels: stats?.labels ?? 0,
                lighting,
                flashlight: flashlightState(ctx),
                decals: fxStats?.decals.count ?? 0,
                particlesPeak: fxStats?.particlesPeak ?? 0,
                fx: fxStats,
                cameraFX: ctx.visuals?.cameraFX?.getStats?.() ?? null,
                viewmodel: ctx.visuals?.viewmodel?.getStats?.() ?? null,
                bridge: ctx.visuals?.bridge?.getStats?.() ?? null,
                atmosphere: ctx.visuals?.atmosphere?.getStats?.() ?? null,
                ...(options?.programs ? { programList: programList(ctx.renderer) } : {}),
            };
        },
    };
}
