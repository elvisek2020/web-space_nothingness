// [D] FinalPass ("output", 04 §9.3): the last pass of the v7 chain, drawn to the
// canvas. Display-space colour grading (ASC CDL of the sector theme, contrast,
// saturation), brightness black lift, vignette, film grain, subtle chromatic
// aberration and the hit effects (damage tint, heal glow, low-health desaturation)
// that replace the CSS #damage-vignette / #heal-flash while the chain runs.
// Raw GLSL ES 3.0: the program key does not depend on lights, fog or the target, so
// one program serves the whole session; every effect is a uniform.
import * as THREE from "three";
import { FullScreenQuad, Pass } from "three/addons/postprocessing/Pass.js";

export const FinalShader = Object.freeze({
    name: "OrionFinalShader",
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
uniform sampler2D tDiffuse;
uniform float uTime;
uniform vec3 uSlope;
uniform vec3 uOffset;
uniform vec3 uPower;
uniform float uSaturation;
uniform float uContrast;
uniform float uUserLift;
uniform float uVignette;
uniform float uGrain;
uniform float uAberration;
uniform float uDamage;
uniform float uHeal;
uniform float uDesaturate;
in vec2 vUv;
out vec4 outColor;
float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}
void main() {
    vec2 c = vUv - 0.5;
    float r2 = dot(c, c);
    vec2 off = c * (uAberration + uDamage * 0.004) * r2 * 4.0;
    vec3 col = vec3(texture(tDiffuse, vUv + off).r, texture(tDiffuse, vUv).g, texture(tDiffuse, vUv - off).b);
    col = pow(max(col * uSlope + uOffset + uUserLift, 0.0), uPower);
    col = (col - 0.5) * uContrast + 0.5;
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, uSaturation * (1.0 - uDesaturate));
    float edge = smoothstep(0.15, 0.55, r2);
    col = mix(col, col * vec3(1.0, 0.25, 0.22) + vec3(0.12, 0.0, 0.0), uDamage * edge);
    col += vec3(0.05, 0.22, 0.09) * uHeal * edge;
    col *= 1.0 - uVignette * smoothstep(0.08, 0.6, r2);
    float n = hash12(gl_FragCoord.xy + fract(uTime * 61.0) * 1000.0) - 0.5;
    col += n * uGrain * (1.0 - clamp(l, 0.0, 1.0) * 0.7);
    col += (hash12(gl_FragCoord.xy * 1.37 + 17.0) - 0.5) / 255.0;
    outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
});

export function createFinalMaterial() {
    return new THREE.RawShaderMaterial({
        name: FinalShader.name,
        glslVersion: THREE.GLSL3,
        uniforms: {
            tDiffuse: { value: null },
            uTime: { value: 0 },
            uSlope: { value: new THREE.Vector3(1, 1, 1) },
            uOffset: { value: new THREE.Vector3(0, 0, 0) },
            uPower: { value: new THREE.Vector3(1, 1, 1) },
            uSaturation: { value: 1 },
            uContrast: { value: 1 },
            uUserLift: { value: 0 },
            uVignette: { value: 0 },
            uGrain: { value: 0 },
            uAberration: { value: 0 },
            uDamage: { value: 0 },
            uHeal: { value: 0 },
            uDesaturate: { value: 0 },
        },
        vertexShader: FinalShader.vertexShader,
        fragmentShader: FinalShader.fragmentShader,
        blending: THREE.NoBlending,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
    });
}

export class FinalPass extends Pass {
    /**
     * @param {{ vignette?: number, grain?: number, aberration?: number }} [look] LOOK[q] values
     */
    constructor(look = {}) {
        super();
        this.name = "output";
        this.needsSwap = true;
        this.material = createFinalMaterial();
        this.uniforms = this.material.uniforms;
        this.uniforms.uVignette.value = look.vignette ?? 0;
        this.uniforms.uGrain.value = look.grain ?? 0;
        this.uniforms.uAberration.value = look.aberration ?? 0;
        this.quad = new FullScreenQuad(this.material);
        this.time = 0;
    }

    /**
     * Grading of a theme (visuals/post/post-effects.js#gradeOf result), with optional
     * global multipliers of the look (POST.grade: contrast, saturation).
     * @param {{ slope: number[], offset: number[], power: number[], saturation: number, contrast: number }} grade
     * @param {{ contrast?: number, saturation?: number }} [multipliers]
     */
    setGrade(grade, multipliers = null) {
        const u = this.uniforms;
        u.uSlope.value.set(grade.slope[0], grade.slope[1], grade.slope[2]);
        u.uOffset.value.set(grade.offset[0], grade.offset[1], grade.offset[2]);
        u.uPower.value.set(grade.power[0], grade.power[1], grade.power[2]);
        u.uSaturation.value = grade.saturation * (multipliers?.saturation ?? 1);
        u.uContrast.value = grade.contrast * (multipliers?.contrast ?? 1);
    }

    /** Hit effects and low-health desaturation (visuals/post/post-effects.js#HitEffects). */
    setHit(damage, heal, desaturate) {
        this.uniforms.uDamage.value = damage;
        this.uniforms.uHeal.value = heal;
        this.uniforms.uDesaturate.value = desaturate;
    }

    render(renderer, writeBuffer, readBuffer, deltaTime = 0) {
        this.time = (this.time + (Number.isFinite(deltaTime) ? deltaTime : 0)) % 1000;
        this.uniforms.uTime.value = this.time;
        this.uniforms.tDiffuse.value = readBuffer.texture;
        renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
        this.quad.render(renderer);
    }

    dispose() {
        this.material.dispose();
    }
}
