// Viewmodel lighting (04 §5.6, §11.2): the flashlight is mounted on the weapon,
// so its spot (pool spot 0) must not light the weapon model itself. At 0.3–1.8 m
// from the lamp the weapon would get E ≈ 30–600 and burn out to white. The patch
// compiles the spot-light loop out of the weapon materials; they keep the point
// lights, ambient and environment. One program key per material type
// ("orion-viewmodel-v1"), set before the first compile (prewarm-safe).
// D10 (procedural viewmodels) keeps using it for its own materials.
import * as THREE from "three";

export const VIEWMODEL_PROGRAM_KEY = "orion-viewmodel-v1";
const SPOT_BLOCK = "#if ( NUM_SPOT_LIGHTS > 0 ) && defined( RE_Direct )";
const LIGHTS_INCLUDE = "#include <lights_fragment_begin>";

/** Fragment chunk without the direct spot-light loop (exported for tests). */
export function viewmodelLightsChunk() {
    const chunk = THREE.ShaderChunk.lights_fragment_begin;
    if (!chunk.includes(SPOT_BLOCK)) {
        throw new Error("viewmodel patch: spot light block not found in lights_fragment_begin");
    }
    return chunk.replace(SPOT_BLOCK, "#if 0 // orion: the viewmodel ignores the flashlight spot");
}

/** Applies the patch to a compile-time shader object (exported for tests). */
export function patchViewmodelShader(shader) {
    if (shader.fragmentShader.includes(LIGHTS_INCLUDE)) {
        shader.fragmentShader = shader.fragmentShader.replace(LIGHTS_INCLUDE, viewmodelLightsChunk());
    }
    return shader;
}

// Patched materials. Not a userData flag: Material.clone() copies userData but
// neither onBeforeCompile nor the customProgramCacheKey override, so a clone of a
// patched material (the weapon's ammo indicators clone the accent) must be patched again.
const patched = new WeakSet();

/**
 * Makes a lit material ignore spot lights (the weapon-mounted flashlight).
 * Idempotent per material object (clones are patched again); an existing
 * onBeforeCompile runs first.
 * @param {THREE.Material} material
 * @returns {THREE.Material}
 */
export function applyViewmodelLighting(material) {
    if (!material || patched.has(material)) return material;
    patched.add(material);
    const previous = material.onBeforeCompile;
    const chained = previous && previous !== THREE.Material.prototype.onBeforeCompile ? previous : null;
    material.onBeforeCompile = (shader, renderer) => {
        chained?.call(material, shader, renderer);
        patchViewmodelShader(shader);
    };
    material.customProgramCacheKey = () => VIEWMODEL_PROGRAM_KEY;
    material.userData.viewmodelLighting = true;
    return material;
}
