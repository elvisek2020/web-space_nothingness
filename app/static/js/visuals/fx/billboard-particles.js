// [D] Billboard particles (04 §10.1, 01 §4.6): one InstancedBufferGeometry quad per
// system, CPU simulation in structure-of-arrays Float32Arrays, one draw call for any
// number of particles. Two systems per session (smoke: normal blending, glow:
// additive), both permanently in the scene (layer VFX, frustumCulled false); the
// mesh hides itself while empty so the scene pass skips the VFX render then. Both
// systems share one shader program (see createParticleMaterial).
//
// Hot path (spawn/update): no allocation. Dead particles swap with the last live one;
// a full system overwrites its oldest particle. The instance buffers upload whole
// while particles live (three.js sorts update ranges with a new closure per upload).
import * as THREE from "three";
import { LAYERS } from "../layers.js";

export const PARTICLE_PROGRAM_NAME = "OrionBillboardParticles";

/** Soft particles (VIS-7): alpha fades over this distance in front of the scene depth (m). */
export const SOFT_PARTICLE_DISTANCE = 0.3;

let farDepthTexture = null;
/**
 * 1×1 depth of the far plane: the scene depth while no depth texture is bound (low draws
 * without a composer). A texture value, not a define, so both cases share one program.
 */
export function farDepthPlaceholder() {
    if (!farDepthTexture) {
        farDepthTexture = new THREE.DataTexture(new Float32Array([1, 1, 1, 1]), 1, 1, THREE.RGBAFormat, THREE.FloatType);
        farDepthTexture.name = "orion-far-depth";
        farDepthTexture.needsUpdate = true;
        farDepthTexture.userData.sharedVisual = true;
    }
    return farDepthTexture;
}

/**
 * Shared lighting uniforms of the lit effects (smoke, droplets, fragments, dust):
 * the pool's ambient and the flashlight spot (04 §10.1, §10.3). One object per
 * session; every effect material references the same { value } objects.
 */
export function createFxLightUniforms() {
    return {
        uAmbient: { value: new THREE.Color(0.02, 0.02, 0.02) },
        uSpotPos: { value: new THREE.Vector3() },
        uSpotDir: { value: new THREE.Vector3(0, 0, -1) },
        uSpotColor: { value: new THREE.Color(0, 0, 0) },
        // cos(outer), cos(inner), range, unused
        uSpotCone: { value: new THREE.Vector4(0.9, 0.95, 36, 0) },
        uLightScale: { value: 1 / Math.PI },
        uTime: { value: 0 },
        // Soft particles (VIS-7): the post chain binds StationScenePass's depth texture and
        // the camera planes every frame; without a chain the far placeholder keeps alpha 1.
        uSceneDepth: { value: farDepthPlaceholder() },
        uDepthInvSize: { value: new THREE.Vector2(1, 1) },
        uCameraNearFar: { value: new THREE.Vector2(0.05, 180) },
        uSoftDistance: { value: SOFT_PARTICLE_DISTANCE },
    };
}

const VERTEX_SHADER = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
attribute vec4 aPosSize;
attribute vec4 aColor;
attribute vec4 aVelRot;
attribute vec3 aParams;
uniform vec3 uAmbient;
uniform vec3 uSpotPos;
uniform vec3 uSpotDir;
uniform vec3 uSpotColor;
uniform vec4 uSpotCone;
uniform float uLightScale;
varying vec2 vUv;
varying vec4 vColor;
varying float vViewZ;
void main() {
    vec4 mvPosition = modelViewMatrix * vec4(aPosSize.xyz, 1.0);
    vec2 corner = position.xy;
    float size = aPosSize.w;
    float stretch = aParams.z;
    vec2 offset;
    if (stretch > 0.0) {
        vec3 velocity = (modelViewMatrix * vec4(aVelRot.xyz, 0.0)).xyz;
        float speed = length(velocity.xy);
        vec2 dir = speed > 1e-4 ? velocity.xy / speed : vec2(0.0, 1.0);
        vec2 side = vec2(-dir.y, dir.x);
        offset = side * corner.x * size + dir * corner.y * (size + speed * stretch);
    } else {
        float c = cos(aVelRot.w);
        float s = sin(aVelRot.w);
        offset = vec2(c * corner.x - s * corner.y, s * corner.x + c * corner.y) * size;
    }
    mvPosition.xy += offset;
    vViewZ = mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
    float tile = aParams.x;
    vUv = (vec2(mod(tile, 4.0), floor(tile * 0.25)) + uv) * 0.25;
    vec3 light = vec3(1.0);
    if (aParams.y > 0.0) {
        vec3 toSpot = uSpotPos - aPosSize.xyz;
        float d2 = max(dot(toSpot, toSpot), 0.04);
        vec3 l = toSpot * inversesqrt(d2);
        float cone = smoothstep(uSpotCone.x, uSpotCone.y, dot(-l, uSpotDir));
        float range = uSpotCone.z;
        float window = range > 0.0 ? clamp(1.0 - pow(d2 / (range * range), 2.0), 0.0, 1.0) : 1.0;
        light = (vec3(aParams.y) + uAmbient + uSpotColor * (cone * window / d2)) * uLightScale;
    }
    vColor = vec4(aColor.rgb * light, aColor.a);
    #include <fog_vertex>
}`;

const FRAGMENT_SHADER = /* glsl */ `
#include <common>
#include <packing>
#include <fog_pars_fragment>
uniform sampler2D uAtlas;
uniform float uAdditive;
uniform sampler2D uSceneDepth;
uniform vec2 uDepthInvSize;
uniform vec2 uCameraNearFar;
uniform float uSoftDistance;
varying vec2 vUv;
varying vec4 vColor;
varying float vViewZ;
void main() {
    vec4 tex = texture2D(uAtlas, vUv);
    vec4 color = vec4(vColor.rgb * tex.rgb, vColor.a * tex.a);
    // Soft particles (VIS-7): fade where the quad meets the world instead of a hard cut.
    float sceneDepth = texture2D(uSceneDepth, gl_FragCoord.xy * uDepthInvSize).r;
    float sceneZ = perspectiveDepthToViewZ(sceneDepth, uCameraNearFar.x, uCameraNearFar.y);
    color.a *= clamp((vViewZ - sceneZ) / uSoftDistance, 0.0, 1.0);
    if (color.a < 0.002) discard;
    gl_FragColor = color;
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #ifdef USE_FOG
        #ifdef FOG_EXP2
            float fogFactor = 1.0 - exp(- fogDensity * fogDensity * vFogDepth * vFogDepth);
        #else
            float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
        #endif
        // Additive particles fade to black (adding nothing), blended ones to the fog colour.
        gl_FragColor.rgb = mix(mix(gl_FragColor.rgb, fogColor, fogFactor), gl_FragColor.rgb * (1.0 - fogFactor), uAdditive);
    #endif
}`;

/**
 * Particle material (one per blending mode and session; shared by the system and its
 * prewarm specimen). Both modes have the same code and defines (the fog behaviour is the
 * uniform uAdditive, the blending is render state), so smoke and glow share one program.
 * @param {{ blending: "normal"|"additive", atlas: THREE.Texture|null, light: object }} options
 */
export function createParticleMaterial({ blending = "normal", atlas = null, light = createFxLightUniforms() } = {}) {
    const additive = blending === "additive";
    const material = new THREE.ShaderMaterial({
        name: `${PARTICLE_PROGRAM_NAME}-${additive ? "glow" : "smoke"}`,
        uniforms: {
            ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
            uAtlas: { value: atlas },
            uAdditive: { value: additive ? 1 : 0 },
            uAmbient: light.uAmbient,
            uSpotPos: light.uSpotPos,
            uSpotDir: light.uSpotDir,
            uSpotColor: light.uSpotColor,
            uSpotCone: light.uSpotCone,
            uLightScale: light.uLightScale,
            uSceneDepth: light.uSceneDepth ?? { value: farDepthPlaceholder() },
            uDepthInvSize: light.uDepthInvSize ?? { value: new THREE.Vector2(1, 1) },
            uCameraNearFar: light.uCameraNearFar ?? { value: new THREE.Vector2(0.05, 180) },
            uSoftDistance: light.uSoftDistance ?? { value: SOFT_PARTICLE_DISTANCE },
        },
        vertexShader: VERTEX_SHADER,
        fragmentShader: FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        depthTest: true,
        blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
        fog: true,
    });
    material.userData.sharedVisual = true;
    return material;
}

const QUAD = new THREE.PlaneGeometry(1, 1);

function quadGeometry(capacity) {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(QUAD.index);
    geometry.setAttribute("position", QUAD.attributes.position);
    geometry.setAttribute("uv", QUAD.attributes.uv);
    const attribute = (name, size) => {
        const value = new THREE.InstancedBufferAttribute(new Float32Array(capacity * size), size);
        value.setUsage(THREE.DynamicDrawUsage);
        geometry.setAttribute(name, value);
        return value;
    };
    return {
        geometry,
        posSize: attribute("aPosSize", 4),
        color: attribute("aColor", 4),
        velRot: attribute("aVelRot", 4),
        params: attribute("aParams", 3),
    };
}

/** Reusable spawn record (fill the fields, pass it to spawn(); never keep the reference). */
export function createParticleSpawn() {
    return {
        x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
        life: 1, size0: 0.1, size1: 0.1, rot: 0, rotSpeed: 0,
        color0: [1, 1, 1, 1], color1: [1, 1, 1, 0],
        drag: 0, gravity: 0, stretch: 0, tile: 15, lit: 0, fadeIn: 0,
    };
}

export class BillboardParticles {
    /**
     * @param {{ capacity: number, blending?: "normal"|"additive", atlas?: THREE.Texture|null,
     *           light?: object, material?: THREE.Material, name?: string, renderOrder?: number,
     *           onActivate?: () => void }} options
     */
    constructor(options) {
        const capacity = Math.max(1, Math.floor(options.capacity ?? 64));
        this.capacity = capacity;
        this.blending = options.blending === "additive" ? "additive" : "normal";
        this.onActivate = options.onActivate ?? null;
        this.material = options.material ?? createParticleMaterial({
            blending: this.blending,
            atlas: options.atlas ?? null,
            light: options.light,
        });
        const buffers = quadGeometry(capacity);
        this.geometry = buffers.geometry;
        this.geometry.instanceCount = 0;
        this._posSize = buffers.posSize;
        this._color = buffers.color;
        this._velRot = buffers.velRot;
        this._params = buffers.params;
        this.mesh = new THREE.Mesh(this.geometry, this.material);
        this.mesh.name = options.name ?? `fx-particles-${this.blending}`;
        this.mesh.frustumCulled = false;
        this.mesh.castShadow = false;
        this.mesh.receiveShadow = false;
        this.mesh.renderOrder = options.renderOrder ?? (this.blending === "additive" ? 31 : 30);
        this.mesh.layers.set(LAYERS.VFX);
        this.mesh.visible = false;
        this.mesh.matrixAutoUpdate = false;

        // Simulation state (SoA).
        this.px = new Float32Array(capacity);
        this.py = new Float32Array(capacity);
        this.pz = new Float32Array(capacity);
        this.vx = new Float32Array(capacity);
        this.vy = new Float32Array(capacity);
        this.vz = new Float32Array(capacity);
        this.age = new Float32Array(capacity);
        this.life = new Float32Array(capacity);
        this.size0 = new Float32Array(capacity);
        this.size1 = new Float32Array(capacity);
        this.rot = new Float32Array(capacity);
        this.rotSpeed = new Float32Array(capacity);
        this.color0 = new Float32Array(capacity * 4);
        this.color1 = new Float32Array(capacity * 4);
        this.drag = new Float32Array(capacity);
        this.gravity = new Float32Array(capacity);
        this.stretch = new Float32Array(capacity);
        this.tile = new Float32Array(capacity);
        this.lit = new Float32Array(capacity);
        this.fadeIn = new Float32Array(capacity);

        this.count = 0;
        this.peak = 0;
        this.spawned = 0;
        this.overwritten = 0;
        this._dirty = false;
    }

    /**
     * Adds a particle (fields of a createParticleSpawn() record). A full system
     * overwrites its oldest particle.
     * @returns {number} index of the particle
     */
    spawn(p) {
        let index;
        if (this.count < this.capacity) {
            index = this.count;
            this.count += 1;
        } else {
            index = this._oldest();
            this.overwritten += 1;
        }
        this.px[index] = p.x;
        this.py[index] = p.y;
        this.pz[index] = p.z;
        this.vx[index] = p.vx;
        this.vy[index] = p.vy;
        this.vz[index] = p.vz;
        this.age[index] = 0;
        this.life[index] = p.life > 0 ? p.life : 0.001;
        this.size0[index] = p.size0;
        this.size1[index] = p.size1;
        this.rot[index] = p.rot;
        this.rotSpeed[index] = p.rotSpeed;
        const c0 = p.color0;
        const c1 = p.color1;
        const o = index * 4;
        this.color0[o] = c0[0];
        this.color0[o + 1] = c0[1];
        this.color0[o + 2] = c0[2];
        this.color0[o + 3] = c0[3];
        this.color1[o] = c1[0];
        this.color1[o + 1] = c1[1];
        this.color1[o + 2] = c1[2];
        this.color1[o + 3] = c1[3];
        this.drag[index] = p.drag;
        this.gravity[index] = p.gravity;
        this.stretch[index] = p.stretch;
        this.tile[index] = p.tile;
        this.lit[index] = p.lit;
        this.fadeIn[index] = p.fadeIn ?? 0;
        this.spawned += 1;
        if (this.count > this.peak) this.peak = this.count;
        if (!this.mesh.visible) {
            this.mesh.visible = true;
            this.onActivate?.();
        }
        this._dirty = true;
        return index;
    }

    _oldest() {
        let best = 0;
        let bestShare = -Infinity;
        for (let index = 0; index < this.count; index += 1) {
            const share = this.age[index] / this.life[index];
            if (share > bestShare) {
                bestShare = share;
                best = index;
            }
        }
        return best;
    }

    _copy(from, to) {
        this.px[to] = this.px[from];
        this.py[to] = this.py[from];
        this.pz[to] = this.pz[from];
        this.vx[to] = this.vx[from];
        this.vy[to] = this.vy[from];
        this.vz[to] = this.vz[from];
        this.age[to] = this.age[from];
        this.life[to] = this.life[from];
        this.size0[to] = this.size0[from];
        this.size1[to] = this.size1[from];
        this.rot[to] = this.rot[from];
        this.rotSpeed[to] = this.rotSpeed[from];
        const f = from * 4;
        const t = to * 4;
        for (let k = 0; k < 4; k += 1) {
            this.color0[t + k] = this.color0[f + k];
            this.color1[t + k] = this.color1[f + k];
        }
        this.drag[to] = this.drag[from];
        this.gravity[to] = this.gravity[from];
        this.stretch[to] = this.stretch[from];
        this.tile[to] = this.tile[from];
        this.lit[to] = this.lit[from];
        this.fadeIn[to] = this.fadeIn[from];
    }

    /** Simulates and writes the live range; hides the mesh when the last particle dies. */
    update(dt) {
        const step = dt > 0 ? Math.min(dt, 0.1) : 0;
        let index = 0;
        while (index < this.count) {
            const age = this.age[index] + step;
            if (age >= this.life[index]) {
                this.count -= 1;
                if (index !== this.count) this._copy(this.count, index);
                continue;
            }
            this.age[index] = age;
            const damping = this.drag[index] > 0 ? Math.max(0, 1 - this.drag[index] * step) : 1;
            this.vx[index] *= damping;
            this.vz[index] *= damping;
            this.vy[index] = this.vy[index] * damping - this.gravity[index] * step;
            this.px[index] += this.vx[index] * step;
            this.py[index] += this.vy[index] * step;
            this.pz[index] += this.vz[index] * step;
            this.rot[index] += this.rotSpeed[index] * step;
            index += 1;
        }
        if (this.count > 0 || this._dirty) this._write();
        if (this.count === 0 && this.mesh.visible) this.mesh.visible = false;
    }

    _write() {
        const posSize = this._posSize.array;
        const color = this._color.array;
        const velRot = this._velRot.array;
        const params = this._params.array;
        for (let index = 0; index < this.count; index += 1) {
            const t = this.age[index] / this.life[index];
            const o = index * 4;
            posSize[o] = this.px[index];
            posSize[o + 1] = this.py[index];
            posSize[o + 2] = this.pz[index];
            posSize[o + 3] = this.size0[index] + (this.size1[index] - this.size0[index]) * t;
            const fade = this.fadeIn[index] > 0 ? Math.min(1, t / this.fadeIn[index]) : 1;
            color[o] = this.color0[o] + (this.color1[o] - this.color0[o]) * t;
            color[o + 1] = this.color0[o + 1] + (this.color1[o + 1] - this.color0[o + 1]) * t;
            color[o + 2] = this.color0[o + 2] + (this.color1[o + 2] - this.color0[o + 2]) * t;
            color[o + 3] = (this.color0[o + 3] + (this.color1[o + 3] - this.color0[o + 3]) * t) * fade;
            velRot[o] = this.vx[index];
            velRot[o + 1] = this.vy[index];
            velRot[o + 2] = this.vz[index];
            velRot[o + 3] = this.rot[index];
            const p = index * 3;
            params[p] = this.tile[index];
            params[p + 1] = this.lit[index];
            params[p + 2] = this.stretch[index];
        }
        this.geometry.instanceCount = this.count;
        this._posSize.needsUpdate = true;
        this._color.needsUpdate = true;
        this._velRot.needsUpdate = true;
        this._params.needsUpdate = true;
        this._dirty = false;
    }

    /** Removes every particle. */
    clear() {
        this.count = 0;
        this.geometry.instanceCount = 0;
        this.mesh.visible = false;
        this._dirty = false;
    }

    /**
     * Prewarm specimen (05 §4.6, 04 §16.2): a mesh with the same material and attribute
     * set, one visible particle (count ≥ 1, A's request).
     */
    createWarmupSpecimen() {
        const buffers = quadGeometry(1);
        buffers.posSize.array.set([0, 0, 0, 0.2]);
        buffers.color.array.set([1, 1, 1, 0.5]);
        buffers.params.array.set([0, this.blending === "additive" ? 0 : 0.5, 0]);
        buffers.geometry.instanceCount = 1;
        const mesh = new THREE.Mesh(buffers.geometry, this.material);
        mesh.name = `${this.mesh.name}-specimen`;
        mesh.frustumCulled = false;
        mesh.layers.set(LAYERS.VFX);
        return mesh;
    }

    getStats() {
        return { count: this.count, peak: this.peak, capacity: this.capacity, spawned: this.spawned, overwritten: this.overwritten };
    }

    dispose() {
        this.mesh.removeFromParent();
        this.geometry.dispose();
    }
}
