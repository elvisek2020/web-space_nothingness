// [D] Space behind the station windows (04 §8.5): a procedural star sphere and a
// gas giant, both drawn at the far plane (clip z = w), so they never depend on
// the camera far distance (55–70 m with the A4 profiles; stream B's star sphere
// of r 150 m fell outside it) and every wall hides them. Drawn after the opaque
// world (renderOrder) with depth test and without depth write: only the pixels
// seen through windows run the shaders. Two ShaderMaterials per session
// (constant programs, prewarmed by createBackdropWarmupSpecimen), sector
// parameters are uniforms.
//
// With the v7 world, stream B's backdrop group (world/build/backdrop.js, it
// follows the camera through world/visibility.js) is reused: its points and
// sprite are hidden while D's meshes are attached, and shown again on dispose.
import * as THREE from "three";

export const BACKDROP_RADIUS = 20;
export const BACKDROP_RENDER_ORDER = 40;
/** Planet direction per sector: east, south, west, north (world/build/backdrop.js, interior.js PLANET_SIDE). */
const PLANET_DIRECTIONS = Object.freeze([[1, 0], [0, 1], [-1, 0], [0, -1]]);
/** Planet palettes (linear-ish sRGB hex): bright, mid, dark band colours and the atmosphere rim. */
const PLANET_PALETTES = Object.freeze([
    Object.freeze({ a: 0xb9d4e8, b: 0x4f7ea3, c: 0x1c3550, rim: 0x8fc4ff }),
    Object.freeze({ a: 0xe8c89a, b: 0xa86a3c, c: 0x4a2a16, rim: 0xffc890 }),
    Object.freeze({ a: 0xc9e3b0, b: 0x5f8f5a, c: 0x243d26, rim: 0xa8f0c0 }),
    Object.freeze({ a: 0xdcc0e8, b: 0x7a4f96, c: 0x2b1838, rim: 0xd8a8ff }),
]);

const STAR_VERTEX = /* glsl */ `
varying vec3 vDir;
void main() {
    vDir = normalize(position);
    vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    clip.z = clip.w;
    gl_Position = clip;
}`;

const STAR_FRAGMENT = /* glsl */ `
uniform float uGain;
uniform float uDense;
uniform vec3 uNebula;
uniform float uNebulaStrength;
uniform vec3 uSeed;
varying vec3 vDir;

float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
}
vec3 hash33(vec3 p) {
    p = fract(p * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.xxy + p.yxx) * p.zyx);
}
float valueNoise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float n000 = hash13(i);
    float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
    float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
    float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
    float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
    float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
    float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
    float n111 = hash13(i + vec3(1.0, 1.0, 1.0));
    return mix(mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y), mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y), f.z);
}
vec2 hash23(vec3 p) {
    vec3 q = fract(p * vec3(0.1031, 0.1030, 0.0973));
    q += dot(q, q.yzx + 33.33);
    return fract((q.xx + q.yz) * q.zy);
}
// Stars on a cube-map grid: every star lies on the sphere (no radial offset), its cell
// is a 2D cell of one cube face. Footprint from the continuous direction derivative.
vec3 starLayer(vec3 dir, float scale, float probability, float gain, float salt) {
    vec3 a = abs(dir);
    vec2 uv;
    float face;
    float major;
    if (a.x >= a.y && a.x >= a.z) {
        uv = dir.yz / a.x;
        face = dir.x > 0.0 ? 0.0 : 1.0;
        major = a.x;
    } else if (a.y >= a.z) {
        uv = dir.xz / a.y;
        face = dir.y > 0.0 ? 2.0 : 3.0;
        major = a.y;
    } else {
        uv = dir.xy / a.z;
        face = dir.z > 0.0 ? 4.0 : 5.0;
        major = a.z;
    }
    vec2 p = uv * scale;
    vec2 cell = floor(p);
    vec3 key = vec3(cell, face * 131.0 + salt) + uSeed;
    if (hash13(key) > probability) return vec3(0.0);
    vec2 star = hash23(key + 7.13) * 0.5 + 0.25;
    float footprint = length(fwidth(dir)) * scale / max(major, 0.5);
    float core = max(0.05, footprint * 0.8);
    float d = length(p - cell - star);
    float energy = pow(hash13(key + 3.71), 4.0) * 0.95 + 0.05;
    float intensity = gain * energy * (0.05 * 0.05) / (core * core) * (1.0 - smoothstep(0.0, core, d));
    float temperature = hash13(key + 1.37);
    vec3 tint = mix(vec3(1.0, 0.8, 0.62), vec3(0.78, 0.87, 1.0), temperature);
    return tint * intensity;
}
void main() {
    vec3 dir = normalize(vDir);
    vec3 color = starLayer(dir, 34.0, 0.3, 6.0 * uGain, 0.0);
    color += starLayer(dir, 90.0, 0.25, 3.0 * uGain, 17.0);
    if (uDense > 0.5) color += starLayer(dir, 200.0, 0.2, 1.5 * uGain, 29.0);
    // Faint nebula band: low-frequency noise around a tilted great circle.
    float band = exp(-pow(dot(dir, normalize(vec3(0.25, 0.92, -0.3))) * 3.2, 2.0));
    float cloud = valueNoise(dir * 3.0 + uSeed * 0.01) * 0.6 + valueNoise(dir * 7.0 - uSeed * 0.02) * 0.4;
    color += uNebula * uNebulaStrength * band * smoothstep(0.35, 0.9, cloud);
    gl_FragColor = vec4(min(color, vec3(2.0)), 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}`;

const PLANET_VERTEX = /* glsl */ `
varying vec2 vDisc;
void main() {
    vDisc = uv * 2.0 - 1.0;
    vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    clip.z = clip.w;
    gl_Position = clip;
}`;

const PLANET_FRAGMENT = /* glsl */ `
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform vec3 uColorC;
uniform vec3 uRim;
uniform vec3 uSun;
uniform float uSeed;
uniform float uRadius;
varying vec2 vDisc;

float hash12(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}
float noise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
    vec2 p = vDisc / uRadius;
    float r2 = dot(p, p);
    float r = sqrt(r2);
    if (r > 1.16) discard;
    vec3 sun = normalize(uSun);
    if (r <= 1.0) {
        vec3 n = vec3(p, sqrt(max(0.0, 1.0 - r2)));
        float lat = n.y * 0.94 + n.x * 0.12;
        float lon = atan(n.x, n.z);
        float turbulence = noise2(vec2(lon * 3.0, lat * 14.0) + uSeed) * 0.6 + noise2(vec2(lon * 9.0, lat * 40.0) - uSeed) * 0.4;
        float bands = 0.5 + 0.5 * sin(lat * 22.0 + turbulence * 3.2 + uSeed);
        vec3 albedo = mix(uColorC, mix(uColorB, uColorA, bands), smoothstep(0.1, 0.9, bands * 0.7 + turbulence * 0.5));
        float storm = smoothstep(0.08, 0.0, length(vec2(lon - 0.6, lat + 0.32) * vec2(1.0, 2.2)));
        albedo = mix(albedo, uColorA * 1.1, storm * 0.8);
        float lambert = max(dot(n, sun), 0.0);
        float terminator = smoothstep(-0.08, 0.3, dot(n, sun));
        float limb = pow(1.0 - n.z, 3.0);
        vec3 color = albedo * (0.004 + 1.25 * lambert * terminator);
        color += uRim * limb * 0.9 * smoothstep(-0.25, 0.4, dot(n, sun));
        gl_FragColor = vec4(color, 1.0);
    } else {
        // Atmosphere glow just outside the disc, on the lit side.
        vec2 dir = p / r;
        float lit = smoothstep(-0.4, 0.6, dot(dir, normalize(sun.xy + vec2(1e-4))));
        float glow = exp(-(r - 1.0) * 28.0) * lit;
        gl_FragColor = vec4(uRim * glow * 0.8, 1.0);
    }
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}`;

let shared = null;

/** Session-wide geometries and materials of the backdrop (sharedVisual, never disposed per sector). */
export function backdropResources() {
    if (shared) return shared;
    const starGeometry = new THREE.SphereGeometry(BACKDROP_RADIUS, 24, 12);
    const planetGeometry = new THREE.PlaneGeometry(1, 1);
    const starMaterial = new THREE.ShaderMaterial({
        name: "v7-backdrop-stars",
        uniforms: {
            uGain: { value: 1 },
            uDense: { value: 1 },
            uNebula: { value: new THREE.Color(0x3a4a7a) },
            uNebulaStrength: { value: 0.05 },
            uSeed: { value: new THREE.Vector3(11, 23, 37) },
        },
        vertexShader: STAR_VERTEX,
        fragmentShader: STAR_FRAGMENT,
        side: THREE.BackSide,
        depthWrite: false,
        depthTest: true,
        fog: false,
    });
    const planetMaterial = new THREE.ShaderMaterial({
        name: "v7-backdrop-planet",
        uniforms: {
            uColorA: { value: new THREE.Color() },
            uColorB: { value: new THREE.Color() },
            uColorC: { value: new THREE.Color() },
            uRim: { value: new THREE.Color() },
            uSun: { value: new THREE.Vector3(-0.6, 0.35, 0.7) },
            uSeed: { value: 0 },
            uRadius: { value: 0.86 },
        },
        vertexShader: PLANET_VERTEX,
        fragmentShader: PLANET_FRAGMENT,
        depthWrite: false,
        depthTest: true,
        fog: false,
    });
    for (const resource of [starGeometry, planetGeometry, starMaterial, planetMaterial]) resource.userData.sharedVisual = true;
    shared = { starGeometry, planetGeometry, starMaterial, planetMaterial };
    return shared;
}

/** Deterministic 0..1 from the sector seed (visual only). */
function seeded(seed, salt) {
    let h = Math.imul((seed ^ salt) >>> 0, 0x9e3779b1) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
    return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

/** Sets the sector parameters of the shared backdrop materials (uniforms only). */
export function configureBackdrop({ sector = 1, seed = 0, quality = "high", accent = 0x39ffc8 } = {}) {
    const { starMaterial, planetMaterial } = backdropResources();
    const index = (Math.max(1, sector) - 1) % PLANET_PALETTES.length;
    const palette = PLANET_PALETTES[index];
    const u = starMaterial.uniforms;
    u.uGain.value = 1;
    u.uDense.value = quality === "low" ? 0 : 1;
    u.uSeed.value.set(seeded(seed, 0x51) * 97, seeded(seed, 0x52) * 97, seeded(seed, 0x53) * 97);
    u.uNebula.value.setHex(accent).lerp(new THREE.Color(0x30406a), 0.6);
    u.uNebulaStrength.value = 0.045;
    const p = planetMaterial.uniforms;
    p.uColorA.value.setHex(palette.a);
    p.uColorB.value.setHex(palette.b);
    p.uColorC.value.setHex(palette.c);
    p.uRim.value.setHex(palette.rim);
    p.uSeed.value = seeded(seed, 0x61) * 40;
    p.uSun.value.set(-0.55 + seeded(seed, 0x62) * 0.3, 0.25 + seeded(seed, 0x63) * 0.3, 0.75).normalize();
    return { planetDirection: PLANET_DIRECTIONS[index] };
}

/**
 * Backdrop meshes of one sector (shared geometry and materials).
 * @param {{ sector?: number, seed?: number, quality?: string, accent?: number }} options
 * @returns {{ group: THREE.Group, stars: THREE.Mesh, planet: THREE.Mesh }}
 */
export function createSpaceBackdrop(options = {}) {
    const { starGeometry, planetGeometry, starMaterial, planetMaterial } = backdropResources();
    const { planetDirection } = configureBackdrop(options);
    const group = new THREE.Group();
    group.name = "v7-space-backdrop";
    const stars = new THREE.Mesh(starGeometry, starMaterial);
    stars.name = "v7-stars";
    stars.frustumCulled = false;
    stars.renderOrder = BACKDROP_RENDER_ORDER;
    stars.castShadow = false;
    stars.receiveShadow = false;
    group.add(stars);
    const planet = new THREE.Mesh(planetGeometry, planetMaterial);
    planet.name = "v7-planet";
    planet.frustumCulled = false;
    planet.renderOrder = BACKDROP_RENDER_ORDER + 1;
    const [dx, dz] = planetDirection;
    const direction = new THREE.Vector3(dx, 0.14, dz).normalize();
    const distance = BACKDROP_RADIUS * 0.9;
    planet.position.copy(direction).multiplyScalar(distance);
    // Face the group origin (the camera): the plane's +z towards −direction.
    planet.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), direction.clone().negate());
    // Angular diameter about 30° (radius ≈ 0.86 of the half quad, the rest is atmosphere).
    planet.scale.setScalar(2 * distance * Math.tan((17 * Math.PI) / 180));
    group.add(planet);
    return { group, stars, planet };
}

/**
 * Replaces the look of stream B's backdrop group (v7 world) with the D backdrop.
 * @param {object} world WorldData v7 (runtime.root holds B's "station-backdrop" group)
 * @param {{ sector?: number, seed?: number, quality?: string, accent?: number }} options
 * @returns {{ group: THREE.Group, dispose: () => void }|null} null without B's backdrop group
 */
export function attachSpaceBackdrop(world, options = {}) {
    const root = world?.runtime?.root ?? null;
    const host = root?.getObjectByName?.("station-backdrop") ?? null;
    if (!host) return null;
    const hidden = [];
    for (const child of host.children) {
        if (child.visible) {
            child.visible = false;
            hidden.push(child);
        }
    }
    const backdrop = createSpaceBackdrop(options);
    host.add(backdrop.group);
    let disposed = false;
    return {
        group: backdrop.group,
        stars: backdrop.stars,
        planet: backdrop.planet,
        dispose() {
            if (disposed) return;
            disposed = true;
            backdrop.group.removeFromParent();
            for (const child of hidden) child.visible = true;
        },
    };
}

/** Prewarm specimen (04 §16.2 item 6): both backdrop programs. */
export function createBackdropWarmupSpecimen() {
    const { group } = createSpaceBackdrop({ sector: 1, seed: 1 });
    group.name = "v7-backdrop-specimen";
    group.scale.setScalar(0.01);
    return group;
}
