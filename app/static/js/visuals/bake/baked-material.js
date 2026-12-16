// Shader patch of the station surfaces (04 §6.4): baked indirect light per
// vertex (`bakedIrradiance`), macro noise against tiling, grime at the base of
// the walls. One program for every surface material (customProgramCacheKey
// "orion-baked-v1"), no extra defines.
//
// Static surfaces get only the baked bounce + the direct light of the pool; the
// ambient term is subtracted so the AmbientTracker's ambient is not applied twice.
// Geometry without the attribute gets a constant one the first time it renders
// (BAKED_DEFAULT_IRRADIANCE, 04 §6.3 "bake off" value); the bake (D7) or the
// lighting rig overwrites it with ensureBakedAttribute / setBakedIrradiance.
import * as THREE from "three";

export const BAKED_PROGRAM_KEY = "orion-baked-v1";
export const BAKED_ATTRIBUTE = "bakedIrradiance";
// ambientFloor (≈ 0.016) + 0.22 · avgE (≈ 0.42) of a typical room (04 §6.2, §6.3).
export const BAKED_DEFAULT_IRRADIANCE = 0.11;

const VERTEX_COMMON = `#include <common>
attribute vec3 bakedIrradiance;
uniform vec4 uRoomTintRect;
varying vec3 vBaked;
varying vec3 vOrionWorldPos;
varying vec2 vOrionTintUv;`;

const VERTEX_WORLDPOS = `#include <worldpos_vertex>
vBaked = bakedIrradiance;
vec4 orionWorld = vec4( transformed, 1.0 );
#ifdef USE_BATCHING
	orionWorld = batchingMatrix * orionWorld;
#endif
#ifdef USE_INSTANCING
	orionWorld = instanceMatrix * orionWorld;
#endif
vOrionWorldPos = ( modelMatrix * orionWorld ).xyz;
// Room tint lookup: 0.4 m into the room along the surface normal, so a wall face on the
// boundary of two rooms reads the texels of the room it faces.
vec3 orionWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );
vOrionTintUv = ( vOrionWorldPos.xz + orionWorldNormal.xz * 0.4 ) * uRoomTintRect.xy + uRoomTintRect.zw;`;

const FRAGMENT_COMMON = `#include <common>
uniform sampler2D uMacroNoise;
uniform vec2 uMacroStrength;
uniform float uBaseGrime;
uniform sampler2D uRoomTint;
uniform vec2 uTintStain;
varying vec3 vBaked;
varying vec3 vOrionWorldPos;
varying vec2 vOrionTintUv;
float orionMacro;`;

const FRAGMENT_MAP = `#include <map_fragment>
orionMacro = texture2D( uMacroNoise, vOrionWorldPos.xz * 0.045 + vec2( vOrionWorldPos.y * 0.031, -vOrionWorldPos.y * 0.027 ) ).r;
diffuseColor.rgb *= mix( 1.0 - uMacroStrength.x, 1.0 + 0.5 * uMacroStrength.x, orionMacro );
diffuseColor.rgb *= 1.0 - uBaseGrime * 0.45 * ( 1.0 - smoothstep( 0.0, 0.9, vOrionWorldPos.y ) );
// Room palette (uTintStain.x = strength; the texture stores the tint / 2) and world-space
// stains (uTintStain.y; ≈ 1.2 m blotches that do not repeat with the 2 m tile).
diffuseColor.rgb *= mix( vec3( 1.0 ), texture2D( uRoomTint, vOrionTintUv ).rgb * 2.0, uTintStain.x );
float orionStain = texture2D( uMacroNoise, vOrionWorldPos.xz * 0.21 + vec2( vOrionWorldPos.y * 0.17, -vOrionWorldPos.y * 0.13 ) ).r;
diffuseColor.rgb *= 1.0 - uTintStain.y * smoothstep( 0.52, 0.8, orionStain );`;

const FRAGMENT_ROUGHNESS = `#include <roughnessmap_fragment>
roughnessFactor = clamp( roughnessFactor + ( orionMacro - 0.5 ) * uMacroStrength.y, 0.04, 1.0 );`;

const FRAGMENT_LIGHTS = `#include <lights_fragment_maps>
irradiance = max( irradiance + vBaked - ambientLightColor, vec3( 0.0 ) );`;

// --- room tint (round 2 of the realism review) ------------------------------------------
// One small RGBA texture for the whole sector: texel = palette tint of the room at that
// spot / 2 (128 = neutral). Every baked surface material shares the two uniform objects, so
// a sector switch only rewrites the texture and the rectangle (no program, no material).
export const ROOM_TINT_SIZE = 256;
const roomTintData = new Uint8Array(ROOM_TINT_SIZE * ROOM_TINT_SIZE * 4).fill(128);
const roomTintTexture = new THREE.DataTexture(roomTintData, ROOM_TINT_SIZE, ROOM_TINT_SIZE, THREE.RGBAFormat);
roomTintTexture.name = "orion-room-tint";
roomTintTexture.colorSpace = THREE.NoColorSpace;
roomTintTexture.magFilter = THREE.LinearFilter;
roomTintTexture.minFilter = THREE.LinearFilter;
roomTintTexture.generateMipmaps = false;
roomTintTexture.wrapS = THREE.ClampToEdgeWrapping;
roomTintTexture.wrapT = THREE.ClampToEdgeWrapping;
roomTintTexture.flipY = false;
roomTintTexture.userData.sharedVisual = true;
roomTintTexture.needsUpdate = true;
const ROOM_TINT_UNIFORMS = Object.freeze({
    uRoomTint: { value: roomTintTexture },
    uRoomTintRect: { value: new THREE.Vector4(0, 0, 0.5, 0.5) },
});

/** The shared room tint texture (stats, tests). */
export function getRoomTintTexture() {
    return roomTintTexture;
}

/**
 * Writes the room tint grid of a sector (visuals/shell/room-tint.js buildRoomTintGrid).
 * @param {{ data: Uint8Array, size: number, scale: number, offsetX: number, offsetZ: number }|null} grid
 *   null = neutral (no tint)
 */
export function setRoomTint(grid) {
    if (!grid || grid.size !== ROOM_TINT_SIZE || grid.data.length !== roomTintData.length) {
        roomTintData.fill(128);
        ROOM_TINT_UNIFORMS.uRoomTintRect.value.set(0, 0, 0.5, 0.5);
    } else {
        roomTintData.set(grid.data);
        ROOM_TINT_UNIFORMS.uRoomTintRect.value.set(grid.scale, grid.scale, grid.offsetX, grid.offsetZ);
    }
    roomTintTexture.needsUpdate = true;
}

function replaceOnce(source, token, replacement) {
    if (!source.includes(token)) {
        throw new Error(`baked patch: shader chunk ${token} not found`);
    }
    return source.replace(token, replacement);
}

/** Applies the shader replacements to a compile-time shader object (exported for tests). */
export function patchBakedShader(shader, uniforms) {
    Object.assign(shader.uniforms, uniforms);
    let vertex = replaceOnce(shader.vertexShader, "#include <common>", VERTEX_COMMON);
    vertex = replaceOnce(vertex, "#include <worldpos_vertex>", VERTEX_WORLDPOS);
    let fragment = replaceOnce(shader.fragmentShader, "#include <common>", FRAGMENT_COMMON);
    fragment = replaceOnce(fragment, "#include <map_fragment>", FRAGMENT_MAP);
    fragment = replaceOnce(fragment, "#include <roughnessmap_fragment>", FRAGMENT_ROUGHNESS);
    fragment = replaceOnce(fragment, "#include <lights_fragment_maps>", FRAGMENT_LIGHTS);
    shader.vertexShader = vertex;
    shader.fragmentShader = fragment;
    return shader;
}

/**
 * Constant `bakedIrradiance` for geometry that has none (or `force`).
 * @param {THREE.BufferGeometry} geometry
 * @param {number|number[]} [value=BAKED_DEFAULT_IRRADIANCE] grey or [r, g, b] (linear)
 * @param {{ force?: boolean }} [options]
 * @returns {THREE.BufferAttribute|null}
 */
export function ensureBakedAttribute(geometry, value = BAKED_DEFAULT_IRRADIANCE, { force = false } = {}) {
    const position = geometry?.attributes?.position;
    if (!position) return null;
    const existing = geometry.attributes[BAKED_ATTRIBUTE];
    if (existing && !force) return existing;
    const [r, g, b] = Array.isArray(value) ? value : [value, value, value];
    const array = new Float32Array(position.count * 3);
    if (r === g && g === b) {
        array.fill(r);
    } else {
        for (let i = 0; i < array.length; i += 3) {
            array[i] = r;
            array[i + 1] = g;
            array[i + 2] = b;
        }
    }
    const attribute = new THREE.BufferAttribute(array, 3);
    geometry.setAttribute(BAKED_ATTRIBUTE, attribute);
    // Constant values: the bake (D7) replaces this attribute with real irradiance.
    geometry.userData.bakedFallback = true;
    return attribute;
}

// Safety net: geometry that reaches the renderer without the attribute gets the
// constant one (once per geometry; uploaded with the next frame).
function onBeforeRenderBaked(_renderer, _scene, _camera, geometry) {
    if (geometry && !geometry.attributes[BAKED_ATTRIBUTE]) ensureBakedAttribute(geometry);
}

/**
 * Patches a MeshStandardMaterial with the baked surface shader (04 §6.4).
 * Uniform objects live on material.userData.bakedUniforms and stay editable.
 * @param {THREE.MeshStandardMaterial} material
 * @param {{ macroNoise: THREE.Texture|null, macroStrength?: number[], baseGrime?: number, roomTint?: number, stain?: number }} options
 * @returns {THREE.MeshStandardMaterial}
 */
export function applyBakedPatch(material, { macroNoise = null, macroStrength = [0.18, 0.12], baseGrime = 0, roomTint = 0, stain = 0 } = {}) {
    const uniforms = {
        uMacroNoise: { value: macroNoise },
        uMacroStrength: { value: new THREE.Vector2(macroStrength[0], macroStrength[1]) },
        uBaseGrime: { value: baseGrime },
        // x = room palette strength, y = world-space stain strength
        uTintStain: { value: new THREE.Vector2(roomTint, stain) },
        uRoomTint: ROOM_TINT_UNIFORMS.uRoomTint,
        uRoomTintRect: ROOM_TINT_UNIFORMS.uRoomTintRect,
    };
    material.userData.bakedUniforms = uniforms;
    material.userData.bakedPatch = BAKED_PROGRAM_KEY;
    material.customProgramCacheKey = () => BAKED_PROGRAM_KEY;
    material.onBeforeCompile = (shader) => {
        patchBakedShader(shader, uniforms);
    };
    material.onBeforeRender = onBeforeRenderBaked;
    return material;
}
