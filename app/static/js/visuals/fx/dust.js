// [D] Dust motes in the flashlight beam (04 §10.3): LOOK.dustMotes points in a
// 16 × 6 × 16 m box that wraps around the camera in the vertex shader (no CPU work
// per mote). Brightness = the flashlight's cone term (shared FxLightUniforms) × 1/d²
// plus a faint ambient, so the motes only show inside the beam. One draw call,
// layer VFX, additive, no depth write. Absent on low and in test mode (count 0).
import * as THREE from "three";
import { LAYERS } from "../layers.js";
import { mulberry32 } from "../textures/noise.js";

export const DUST_BOX = Object.freeze([16, 6, 16]);

const VERTEX_SHADER = /* glsl */ `
attribute float aSeed;
uniform vec3 uCamera;
uniform vec3 uBox;
uniform vec3 uDrift;
uniform float uTime;
uniform float uViewHeight;
uniform float uSize;
uniform vec3 uAmbient;
uniform vec3 uSpotPos;
uniform vec3 uSpotDir;
uniform vec3 uSpotColor;
uniform vec4 uSpotCone;
uniform float uGain;
varying vec3 vColor;
void main() {
    float phase = aSeed * 6.2831853;
    vec3 wobble = vec3(sin(uTime * 0.31 + phase), sin(uTime * 0.23 + phase * 1.7), cos(uTime * 0.27 + phase * 0.6)) * 0.25;
    vec3 p = mod(position + uDrift * uTime + wobble - uCamera + uBox * 0.5, uBox) + uCamera - uBox * 0.5;
    vec4 mvPosition = viewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    gl_PointSize = clamp(uSize * projectionMatrix[1][1] * uViewHeight * 0.5 / max(-mvPosition.z, 0.05), 1.0, 6.0);
    vec3 toSpot = uSpotPos - p;
    float d2 = max(dot(toSpot, toSpot), 0.09);
    vec3 l = toSpot * inversesqrt(d2);
    float cone = smoothstep(uSpotCone.x, uSpotCone.y, dot(-l, uSpotDir));
    vec3 light = uSpotColor * (cone / d2) * 0.035 + uAmbient * 0.02 + vec3(0.002);
    vColor = min(light * uGain, vec3(2.0));
}`;

const FRAGMENT_SHADER = /* glsl */ `
uniform float uAlpha;
varying vec3 vColor;
void main() {
    vec2 d = gl_PointCoord - 0.5;
    float r2 = dot(d, d);
    if (r2 > 0.25) discard;
    float alpha = uAlpha * (1.0 - r2 * 4.0);
    gl_FragColor = vec4(vColor * alpha, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}`;

export class DustMotes {
    /**
     * @param {{ count: number, light: object, haze?: boolean, seed?: number }} options
     *   light = createFxLightUniforms() (shared with the particles)
     */
    constructor({ count, light, haze = false, seed = 0x5eed }) {
        this.count = Math.max(1, Math.floor(count));
        const random = mulberry32(seed);
        const positions = new Float32Array(this.count * 3);
        const seeds = new Float32Array(this.count);
        for (let index = 0; index < this.count; index += 1) {
            positions[index * 3] = random() * DUST_BOX[0];
            positions[index * 3 + 1] = random() * DUST_BOX[1];
            positions[index * 3 + 2] = random() * DUST_BOX[2];
            seeds[index] = random();
        }
        this.geometry = new THREE.BufferGeometry();
        this.geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        this.geometry.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 1));
        this.material = new THREE.ShaderMaterial({
            name: "OrionDustMotes",
            uniforms: {
                uCamera: { value: new THREE.Vector3() },
                uBox: { value: new THREE.Vector3(...DUST_BOX) },
                uDrift: { value: new THREE.Vector3(0.05, 0.012, 0.03) },
                uTime: light.uTime,
                uViewHeight: { value: 720 },
                uSize: { value: 0.012 },
                uAlpha: { value: 0.35 },
                uGain: { value: haze ? 1.6 : 1 },
                uAmbient: light.uAmbient,
                uSpotPos: light.uSpotPos,
                uSpotDir: light.uSpotDir,
                uSpotColor: light.uSpotColor,
                uSpotCone: light.uSpotCone,
            },
            vertexShader: VERTEX_SHADER,
            fragmentShader: FRAGMENT_SHADER,
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            fog: false,
        });
        this.material.userData.sharedVisual = true;
        this.points = new THREE.Points(this.geometry, this.material);
        this.points.name = "fx-dust";
        this.points.frustumCulled = false;
        this.points.matrixAutoUpdate = false;
        this.points.layers.set(LAYERS.VFX);
        this.points.renderOrder = 32;
        this._size = new THREE.Vector2();
    }

    /** Dust density follows the sector theme (×1.6 with haze, 04 §10.3). */
    setHaze(haze) {
        this.material.uniforms.uGain.value = haze ? 1.6 : 1;
    }

    /** Per frame: camera position and the drawing-buffer height (uniforms only). */
    update(camera, renderer) {
        if (camera) this.material.uniforms.uCamera.value.setFromMatrixPosition(camera.matrixWorld);
        if (renderer?.getDrawingBufferSize) {
            renderer.getDrawingBufferSize(this._size);
            if (this._size.y > 0) this.material.uniforms.uViewHeight.value = this._size.y;
        }
    }

    /** Prewarm specimen: 16 points with the same material. */
    createWarmupSpecimen() {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(16 * 3), 3));
        geometry.setAttribute("aSeed", new THREE.BufferAttribute(new Float32Array(16), 1));
        const points = new THREE.Points(geometry, this.material);
        points.name = "fx-dust-specimen";
        points.frustumCulled = false;
        points.layers.set(LAYERS.VFX);
        return points;
    }

    dispose() {
        this.points.removeFromParent();
        this.geometry.dispose();
    }
}
