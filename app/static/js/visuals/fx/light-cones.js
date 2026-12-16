// [D] Fake volumetric light cones (04 §10.4): one InstancedMesh of open cones (apex
// at the origin, axis −Y, unit height and radius) assigned every frame to the
// nearest live anchors in hazy rooms (theme.haze or the room tag "vent"; VIS-2: not
// "damaged", which means broken lights and sparks, 04 §346). At most CONE_LIMITS.maxActive
// narrow cones (height × 0.3, spot × 0.25) at a low gain, faded by the camera distance
// (full in 2–8 m) and hidden while the camera stands inside a cone, so they read as a
// faint shaft instead of a milky layer over the upper half of the room (VIS-2).
// Additive ShaderMaterial without depth write:
// alpha = k · (1 − v)^1.5 · |N·V|^1.5 · smoothstep(0, 0.25, height above floor / cone
// height) · flicker · powerScale, so the cone fades out before it meets the floor
// (no hard intersection line). One draw call for all cones; no allocation per frame.
import * as THREE from "three";
import { LAYERS } from "../layers.js";
import { flickerFactor } from "../flicker.js";
import { hexToLinearRGB } from "../photometry.js";

const MAX_CANDIDATES = 512;

/** Shape and visibility of the cones (VIS-2). Distances in metres. */
export const CONE_LIMITS = Object.freeze({
    maxActive: 6,
    radiusRatio: 0.3,
    spotRadiusRatio: 0.25,
    strength: 0.02,
    nearFull: 2,
    farFull: 8,
    farZero: 14,
    insideMargin: 0.6,
});

function smoothstep(edge0, edge1, x) {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
}

/**
 * Visibility of one cone for a camera (pure, unit tested): 0 inside the cone's volume (with
 * a soft margin), fading in from nearFull / 2 to nearFull, 1 up to farFull, 0 at farZero.
 * @param {number} horizontal horizontal distance camera – cone axis
 * @param {number} depth camera depth below the apex (apex y − camera y)
 * @param {number} height cone height
 * @param {number} radius cone radius at the floor
 */
export function coneVisibility(horizontal, depth, height, radius, limits = CONE_LIMITS) {
    const far = 1 - smoothstep(limits.farFull, limits.farZero, horizontal);
    if (far <= 0) return 0;
    const near = smoothstep(limits.nearFull * 0.5, limits.nearFull, horizontal);
    let inside = 1;
    if (depth > 0 && depth < height) {
        const local = radius * (depth / height);
        inside = smoothstep(local, local + limits.insideMargin, horizontal);
    }
    return far * near * inside;
}

const VERTEX_SHADER = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
attribute vec4 aCone;
varying float vAxial;
varying vec3 vNormalW;
varying vec3 vViewW;
varying vec3 vWorld;
varying vec3 vColor;
void main() {
    mat4 instance = mat4(1.0);
    #ifdef USE_INSTANCING
        instance = instanceMatrix;
    #endif
    vec4 world = modelMatrix * instance * vec4(position, 1.0);
    float sx = max(length(instance[0].xyz), 1e-4);
    float sy = max(length(instance[1].xyz), 1e-4);
    vNormalW = normalize(vec3(normal.x / sx, normal.y / sy, normal.z / sx));
    vAxial = clamp(-position.y, 0.0, 1.0);
    vViewW = cameraPosition - world.xyz;
    vWorld = world.xyz;
    vColor = aCone.rgb;
    vec4 mvPosition = viewMatrix * world;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
}`;

const FRAGMENT_SHADER = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
uniform float uTime;
varying float vAxial;
varying vec3 vNormalW;
varying vec3 vViewW;
varying vec3 vWorld;
varying vec3 vColor;
void main() {
    float v = vAxial;
    float facing = pow(abs(dot(normalize(vNormalW), normalize(vViewW))), 1.5);
    float shape = pow(1.0 - v, 1.5) * smoothstep(0.0, 0.25, 1.0 - v) * smoothstep(0.0, 0.06, v);
    float drift = 0.82 + 0.18 * sin(vWorld.x * 2.3 + uTime * 0.35) * sin(vWorld.z * 1.9 - uTime * 0.27 + vWorld.y * 1.3);
    vec3 color = vColor * shape * facing * drift;
    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #ifdef USE_FOG
        #ifdef FOG_EXP2
            float fogFactor = 1.0 - exp(- fogDensity * fogDensity * vFogDepth * vFogDepth);
        #else
            float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
        #endif
        gl_FragColor.rgb *= 1.0 - fogFactor;
    #endif
}`;

function coneGeometry() {
    const geometry = new THREE.ConeGeometry(1, 1, 24, 1, true);
    // ConeGeometry has its apex at +0.5: move it to the origin with the axis down.
    geometry.rotateX(Math.PI);
    geometry.translate(0, -0.5, 0);
    return geometry;
}

export function createConeMaterial(time) {
    const material = new THREE.ShaderMaterial({
        name: "OrionLightCones",
        uniforms: {
            ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
            uTime: time ?? { value: 0 },
        },
        vertexShader: VERTEX_SHADER,
        fragmentShader: FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: true,
    });
    material.userData.sharedVisual = true;
    return material;
}

const _matrix = new THREE.Matrix4();
const _color = { r: 0, g: 0, b: 0 };

export class LightCones {
    /**
     * @param {{ capacity: number, time?: { value: number }, strength?: number }} options
     */
    constructor({ capacity, time, strength = CONE_LIMITS.strength }) {
        this.capacity = Math.max(1, Math.min(CONE_LIMITS.maxActive, Math.floor(capacity)));
        this.strength = strength;
        this.material = createConeMaterial(time);
        this.geometry = coneGeometry();
        const cone = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 4), 4);
        cone.setUsage(THREE.DynamicDrawUsage);
        this.geometry.setAttribute("aCone", cone);
        this.mesh = new THREE.InstancedMesh(this.geometry, this.material, this.capacity);
        this.mesh.name = "fx-light-cones";
        this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        this.mesh.count = 0;
        this.mesh.visible = false;
        this.mesh.frustumCulled = false;
        this.mesh.castShadow = false;
        this.mesh.receiveShadow = false;
        this.mesh.renderOrder = 33;
        this.mesh.layers.set(LAYERS.VFX);
        // Candidates (anchors of hazy rooms), fixed arrays.
        this._anchors = new Array(MAX_CANDIDATES).fill(null);
        this._height = new Float32Array(MAX_CANDIDATES);
        this._radius = new Float32Array(MAX_CANDIDATES);
        this._candidates = 0;
        this._best = new Int32Array(this.capacity);
        this._bestDistance = new Float32Array(this.capacity);
        this.assigned = 0;
    }

    /**
     * Candidate anchors (04 §10.4): live ceiling and spot anchors of rooms with haze.
     * @param {object[]} anchors EnrichedAnchor[] (read live: powerScale, dead)
     * @param {(anchor: object) => { haze: boolean, floorY: number }} roomOf
     */
    setAnchors(anchors, roomOf) {
        this._candidates = 0;
        if (!Array.isArray(anchors)) return 0;
        for (const anchor of anchors) {
            if (this._candidates >= MAX_CANDIDATES) break;
            if (!anchor || anchor.dead || !(anchor.intensity > 0)) continue;
            if (anchor.kind !== "ceiling" && anchor.kind !== "spot") continue;
            const room = roomOf(anchor);
            if (!room?.haze) continue;
            const height = anchor.y - (room.floorY ?? 0) - 0.05;
            if (!(height > 0.8)) continue;
            const index = this._candidates;
            this._anchors[index] = anchor;
            this._height[index] = height;
            this._radius[index] = height * (anchor.kind === "spot" ? CONE_LIMITS.spotRadiusRatio : CONE_LIMITS.radiusRatio);
            this._candidates += 1;
        }
        for (let index = this._candidates; index < MAX_CANDIDATES; index += 1) this._anchors[index] = null;
        return this._candidates;
    }

    get candidates() {
        return this._candidates;
    }

    /**
     * Assigns the cones to the nearest candidates and writes their colours (no allocation).
     * @param {number} cameraX
     * @param {number} cameraZ
     * @param {number} time
     * @param {number} [cameraY] eye height (default 1.6 above the floor at y 0)
     */
    update(cameraX, cameraZ, time, cameraY = 1.6) {
        const best = this._best;
        const bestDistance = this._bestDistance;
        const farSq = CONE_LIMITS.farZero * CONE_LIMITS.farZero;
        let found = 0;
        for (let index = 0; index < this._candidates; index += 1) {
            const anchor = this._anchors[index];
            const dx = anchor.x - cameraX;
            const dz = anchor.z - cameraZ;
            const distance = dx * dx + dz * dz;
            if (distance > farSq) continue;
            if (found < this.capacity) {
                best[found] = index;
                bestDistance[found] = distance;
                found += 1;
                continue;
            }
            let worst = 0;
            for (let k = 1; k < found; k += 1) if (bestDistance[k] > bestDistance[worst]) worst = k;
            if (distance < bestDistance[worst]) {
                best[worst] = index;
                bestDistance[worst] = distance;
            }
        }
        const cone = this.geometry.attributes.aCone.array;
        for (let k = 0; k < found; k += 1) {
            const index = best[k];
            const anchor = this._anchors[index];
            const height = this._height[index];
            const radius = this._radius[index];
            _matrix.makeScale(radius, height, radius);
            _matrix.setPosition(anchor.x, anchor.y - 0.05, anchor.z);
            this.mesh.setMatrixAt(k, _matrix);
            hexToLinearRGB(anchor.color ?? 0xffffff, _color);
            const flicker = flickerFactor(anchor.flicker ?? "none", time, anchor.phase ?? 0);
            const power = (anchor.powerScale ?? 1) * (anchor.dead ? 0 : 1);
            const visibility = coneVisibility(Math.sqrt(bestDistance[k]), anchor.y - 0.05 - cameraY, height, radius);
            const gain = this.strength * Math.min(1.5, Math.sqrt(Math.max(0, anchor.intensity)) / 6) * flicker * power * visibility;
            cone[k * 4] = _color.r * gain;
            cone[k * 4 + 1] = _color.g * gain;
            cone[k * 4 + 2] = _color.b * gain;
            cone[k * 4 + 3] = height;
        }
        this.assigned = found;
        this.mesh.count = found;
        this.mesh.visible = found > 0;
        if (found > 0) {
            this.mesh.instanceMatrix.needsUpdate = true;
            this.geometry.attributes.aCone.needsUpdate = true;
        }
        return found;
    }

    /** Prewarm specimen: one cone instance with the same material. */
    createWarmupSpecimen() {
        const geometry = coneGeometry();
        geometry.setAttribute("aCone", new THREE.InstancedBufferAttribute(new Float32Array([0.1, 0.1, 0.1, 1]), 4));
        const mesh = new THREE.InstancedMesh(geometry, this.material, 1);
        mesh.setMatrixAt(0, _matrix.makeScale(0.3, 0.5, 0.3));
        mesh.name = "fx-light-cone-specimen";
        mesh.frustumCulled = false;
        mesh.layers.set(LAYERS.VFX);
        return mesh;
    }

    clear() {
        this._candidates = 0;
        this._anchors.fill(null);
        this.mesh.count = 0;
        this.mesh.visible = false;
    }

    dispose() {
        this.mesh.removeFromParent();
        this.geometry.dispose();
    }
}
