// [D] Procedural first-person weapons of the v7 look (04 §11.2, D10): pulse rifle
// M41, shotgun SG-12 and flamethrower FX-3, built once per session from primitives
// (RoundedBox, Lathe, Cylinder, Torus, Tube) and merged per material, so every weapon
// draws in ≤ 4 calls (A5): body (+ pump of the shotgun), glow (heat fins / pilot
// flame), screen (display + flashlight lens in one canvas texture).
//
// Materials (one set per session, shared, prewarmed):
//   body   MeshPhysicalMaterial, RGBA vertex colours: rgb = albedo, a = class
//          (1 gunmetal: metal 1, roughness 0.35 · 0.5 polymer: 0.6 · 0 rubber: 0.85),
//          clearcoat 0.2; ignores the weapon-mounted flashlight (orion-viewmodel-v1 patch).
//   glow   MeshStandardMaterial with live emissive (heat² × 3, 900 K → 1500 K; blue pilot flame).
//   screen MeshBasicMaterial over a 128 × 64 canvas (heat %, shells, fuel; lens patch).
// Ejected shotgun shells: a pool of 16 plain meshes with the body material in the scene
// (layer VFX, no extra program), simple ballistic flight with a floor bounce, 2 s.
//
// The weapon lives in layer VIEWMODEL (StationScenePass draws it last with its own
// camera after clearing depth, so it never clips into walls). Animation: lower/raise
// on switch (0.25 s), mouse sway and walk figure eight, recoil springs (springs.js),
// shotgun pump. No allocation per frame.
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { VIEWMODEL_FX } from "../../config/visuals.js";
import { LAYERS, setLayerRecursive } from "../layers.js";
import { applyViewmodelLighting } from "./viewmodel-lighting.js";
import { Spring, approach, noise1D } from "./springs.js";
import { kelvinToLinearRGB } from "../photometry.js";

export const VIEWMODEL_WEAPONS = Object.freeze(["pulse", "shotgun", "flamethrower"]);
export const VIEWMODEL_BODY_KEY = "orion-viewmodel-body-v1";

const DEG = Math.PI / 180;
const CLASS = Object.freeze({ metal: 1, polymer: 0.5, rubber: 0 });

// Linear albedo of the parts.
const PALETTE = Object.freeze({
    gunmetal: [0.18, 0.19, 0.21, CLASS.metal],
    steel: [0.42, 0.43, 0.45, CLASS.metal],
    brass: [0.55, 0.42, 0.18, CLASS.metal],
    polymer: [0.03, 0.033, 0.036, CLASS.polymer],
    olive: [0.06, 0.068, 0.045, CLASS.polymer],
    rubber: [0.018, 0.018, 0.018, CLASS.rubber],
    hazard: [0.5, 0.33, 0.02, CLASS.polymer],
    tank: [0.32, 0.07, 0.03, CLASS.polymer],
    shellRed: [0.42, 0.03, 0.025, CLASS.polymer],
});

// --- materials -----------------------------------------------------------------------

/**
 * Body patch: metalness and roughness from the class in the vertex alpha. VIS-4: the
 * roughness of the class is modulated by the darkMetal detail map (G of its ORM, mean ≈ 0.5,
 * chips 0.35), so worn edges and wear break up the flat vertex colours.
 */
export function patchBodyShader(shader) {
    shader.fragmentShader = shader.fragmentShader.replace(
        "#include <metalnessmap_fragment>",
        `#include <metalnessmap_fragment>
    float vmClass = vColor.a;
    float vmDetail = clamp(roughnessFactor * 1.6, 0.6, 1.4);
    metalnessFactor = vmClass > 0.75 ? 1.0 : 0.0;
    roughnessFactor = (vmClass > 0.75 ? 0.35 : (vmClass > 0.25 ? 0.6 : 0.85)) * vmDetail;`,
    );
    return shader;
}

/** 4×4 flat stand-ins of the detail maps (same program as with the real darkMetal set). */
function flatDetailMap(r, g, b, colorSpace) {
    const data = new Uint8Array(4 * 4 * 4);
    for (let index = 0; index < 16; index += 1) data.set([r, g, b, 255], index * 4);
    const texture = new THREE.DataTexture(data, 4, 4);
    texture.colorSpace = colorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.needsUpdate = true;
    texture.userData.sharedVisual = true;
    return texture;
}

function shared(material) {
    material.userData.sharedVisual = true;
    return material;
}

/**
 * The session's viewmodel materials (built once; also used by the prewarm specimen).
 * @param {{ document?: Document|null }} [options]
 */
export function createViewmodelMaterials(options = {}) {
    // VIS-4: the darkMetal detail set (normal + ORM) of the texture library, shared by all
    // three weapons (one program); flat stand-ins without a library (Node tests).
    const detail = options.detail ?? null;
    const body = shared(new THREE.MeshPhysicalMaterial({
        name: "viewmodel-body",
        vertexColors: true,
        metalness: 1,
        roughness: 1,
        normalMap: detail?.normal ?? flatDetailMap(128, 128, 255, THREE.NoColorSpace),
        normalScale: new THREE.Vector2(0.6, 0.6),
        roughnessMap: detail?.orm ?? flatDetailMap(255, 128, 0, THREE.NoColorSpace),
        clearcoat: 0.2,
        clearcoatRoughness: 0.35,
        envMapIntensity: 1,
        fog: false,
    }));
    applyViewmodelLighting(body);
    const viewmodelCompile = body.onBeforeCompile;
    body.onBeforeCompile = (shader, renderer) => {
        viewmodelCompile.call(body, shader, renderer);
        patchBodyShader(shader);
    };
    body.customProgramCacheKey = () => VIEWMODEL_BODY_KEY;

    // fog stays on (default): at 0.5 m it changes nothing, and the material then has the
    // parameters of the legacy weapon accent (same program while both exist in F1).
    const glow = shared(new THREE.MeshStandardMaterial({
        name: "viewmodel-glow",
        color: 0x141414,
        metalness: 0.6,
        roughness: 0.45,
        emissive: 0x000000,
        emissiveIntensity: 1,
    }));
    applyViewmodelLighting(glow);

    const display = createDisplay(options.document ?? (typeof document !== "undefined" ? document : null));
    const screen = shared(new THREE.MeshBasicMaterial({
        name: "viewmodel-screen",
        map: display.texture,
        fog: false,
    }));
    screen.color.setRGB(1.8, 1.8, 1.8); // HDR: the lens patch blooms, the text stays readable
    return { body, glow, screen, display };
}

// --- display canvas ------------------------------------------------------------------

const DISPLAY_LABELS = Object.freeze({ pulse: "TEPLO", shotgun: "NÁBOJE", flamethrower: "PALIVO" });
const LENS_UV = Object.freeze([112 / 128, 0.5]);

function createDisplay(doc) {
    const { width, height } = VIEWMODEL_FX.display;
    const canvas = doc?.createElement?.("canvas") ?? null;
    const context = canvas?.getContext?.("2d") ?? null;
    let texture;
    if (canvas && context) {
        canvas.width = width;
        canvas.height = height;
        texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
    } else {
        texture = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(160), 4, 4);
        texture.needsUpdate = true;
    }
    texture.name = "viewmodel-display";
    texture.generateMipmaps = false;
    texture.minFilter = THREE.LinearFilter;
    texture.userData.sharedVisual = true;
    const numbers = [];
    const numberText = (value) => {
        const index = Math.max(0, Math.min(999, Math.round(value)));
        numbers[index] ??= String(index);
        return numbers[index];
    };
    const state = { weapon: "", value: -1, lens: -1, draws: 0 };
    return {
        texture,
        canvas,
        get draws() {
            return state.draws;
        },
        /** Redraws only when something visible changed. value: percent (pulse, fuel) or count. */
        draw(weapon, value, lensOn) {
            const rounded = Number.isFinite(value) ? Math.round(value) : 999;
            const lens = lensOn ? 1 : 0;
            if (state.weapon === weapon && state.value === rounded && state.lens === lens) return false;
            state.weapon = weapon;
            state.value = rounded;
            state.lens = lens;
            if (!context) return false;
            context.fillStyle = "#020b0a";
            context.fillRect(0, 0, width, height);
            context.fillStyle = "#0c2a26";
            context.fillRect(4, 4, 88, 56);
            const warn = weapon === "pulse" ? rounded >= 80 : rounded <= 20;
            context.fillStyle = warn ? "#ff9a3a" : "#7affe9";
            context.font = "bold 13px monospace";
            context.textBaseline = "top";
            context.fillText(DISPLAY_LABELS[weapon] ?? "", 9, 8);
            context.font = "bold 26px monospace";
            const text = rounded >= 999 ? "∞" : weapon === "shotgun" ? numberText(rounded) : numberText(rounded);
            context.fillText(text, 9, 24);
            if (weapon !== "shotgun") {
                context.font = "bold 14px monospace";
                context.fillText("%", 70, 33);
                const bar = Math.max(0, Math.min(1, rounded / 100));
                context.fillStyle = "#0a3c35";
                context.fillRect(9, 52, 78, 5);
                context.fillStyle = warn ? "#ff9a3a" : "#7affe9";
                context.fillRect(9, 52, Math.round(78 * bar), 5);
            }
            // Flashlight lens patch.
            context.fillStyle = lens ? "#ffffff" : "#151a1c";
            context.fillRect(100, 20, 24, 24);
            texture.needsUpdate = true;
            state.draws += 1;
            return true;
        },
    };
}

// --- geometry helpers ----------------------------------------------------------------

const _holder = new THREE.Object3D();

function place(geometry, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) {
    _holder.position.set(x, y, z);
    _holder.rotation.set(rx, ry, rz);
    _holder.scale.set(1, 1, 1);
    _holder.updateMatrix();
    return geometry.applyMatrix4(_holder.matrix);
}

/** Non-indexed copy (RoundedBoxGeometry is non-indexed; merged parts must all match). */
function flat(geometry) {
    if (geometry.index === null) return geometry;
    const result = geometry.toNonIndexed();
    geometry.dispose();
    return result;
}

/** Paints a part: RGBA vertex colours (albedo + class); the UVs stay for the detail maps (VIS-4). */
function paint(source, color) {
    const geometry = flat(source);
    const count = geometry.attributes.position.count;
    const colors = new Float32Array(count * 4);
    for (let index = 0; index < count; index += 1) colors.set(color, index * 4);
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 4));
    return geometry;
}

/** Plain part for the glow material (position + normal). */
function plain(source) {
    const geometry = flat(source);
    geometry.deleteAttribute("uv");
    return geometry;
}

function box(w, h, d, radius, color, x, y, z, rx = 0, ry = 0, rz = 0) {
    const r = Math.min(radius, w / 2 - 1e-4, h / 2 - 1e-4, d / 2 - 1e-4);
    const geometry = r > 0.0005 ? new RoundedBoxGeometry(w, h, d, 2, r) : new THREE.BoxGeometry(w, h, d);
    return place(paint(geometry, color), x, y, z, rx, ry, rz);
}

/** Cylinder along −Z from z0 to z1 (z0 > z1) at (x, y). */
function tubeZ(radiusFront, radiusBack, z0, z1, color, x, y, segments = 16, open = false) {
    const length = Math.abs(z0 - z1);
    const geometry = new THREE.CylinderGeometry(radiusFront, radiusBack, length, segments, 1, open);
    return place(paint(geometry, color), x, y, (z0 + z1) / 2, -Math.PI / 2);
}

/** Lathe profile [[radius, along]] revolved around −Z (direction −1) or +Z (+1), starting at z0. */
function latheZ(profile, color, x, y, z0, segments = 18, direction = -1) {
    const points = profile.map(([r, along]) => new THREE.Vector2(r, along));
    const geometry = new THREE.LatheGeometry(points, segments);
    return place(paint(geometry, color), x, y, z0, direction < 0 ? -Math.PI / 2 : Math.PI / 2);
}

function mergeParts(parts, name) {
    const merged = mergeGeometries(parts, false);
    if (!merged) throw new Error(`viewmodel ${name}: incompatible parts`);
    parts.forEach((geometry) => geometry.dispose());
    merged.computeBoundingSphere();
    merged.name = name;
    return merged;
}

/** Display plane (u over the display area of the canvas) and the lens disc (lens patch UV). */
function screenGeometry(display, lens) {
    const parts = [];
    if (display) {
        const plane = new THREE.PlaneGeometry(display.w, display.h);
        const uv = plane.attributes.uv;
        for (let index = 0; index < uv.count; index += 1) uv.setX(index, uv.getX(index) * (96 / 128));
        parts.push(place(flat(plane), display.x, display.y, display.z, display.rx ?? 0, display.ry ?? 0, 0));
    }
    if (lens) {
        // Lens facing forward (−Z) and a small indicator on the back facing the player.
        const disc = new THREE.CircleGeometry(lens.r, 16);
        const led = new THREE.CircleGeometry(0.0045, 10);
        for (const geometry of [disc, led]) {
            const uv = geometry.attributes.uv;
            for (let index = 0; index < uv.count; index += 1) uv.setXY(index, LENS_UV[0], LENS_UV[1]);
        }
        parts.push(place(flat(disc), lens.x, lens.y, lens.z, 0, Math.PI, 0));
        parts.push(place(flat(led), lens.x, lens.y + 0.008, lens.back + 0.0005, 0, 0, 0));
    }
    return mergeParts(parts, "viewmodel-screen");
}

/** Flashlight (body parts) under the barrel and its lens facing −Z. */
function flashlightParts(parts, x, y, z) {
    parts.push(tubeZ(0.018, 0.018, z, z - 0.08, PALETTE.gunmetal, x, y));
    parts.push(tubeZ(0.022, 0.02, z - 0.08, z - 0.1, PALETTE.steel, x, y));
    parts.push(box(0.012, 0.03, 0.05, 0.003, PALETTE.polymer, x - 0.012, y + 0.025, z - 0.03));
    return { r: 0.017, x, y, z: z - 0.1005, back: z };
}

// --- weapon models -------------------------------------------------------------------

function buildPulse(materials) {
    const body = [];
    // VIS-4: a narrow, bevelled receiver with a slim Picatinny rail and a reflex optic (the
    // old 0.1 m top cover with six full-width ribs read as a flat ribbed plate from above).
    body.push(box(0.075, 0.105, 0.42, 0.016, PALETTE.olive, 0, 0, -0.05));
    body.push(box(0.068, 0.05, 0.46, 0.018, PALETTE.gunmetal, 0, 0.07, -0.08));
    // Picatinny rail: base 0.022 m wide with low teeth.
    body.push(box(0.022, 0.008, 0.36, 0.002, PALETTE.gunmetal, 0, 0.099, -0.1));
    for (let index = 0; index < 14; index += 1) {
        body.push(box(0.026, 0.004, 0.009, 0.001, PALETTE.steel, 0, 0.105, -0.26 + index * 0.024));
    }
    // Reflex optic on two mounts, rear sight block.
    body.push(box(0.022, 0.02, 0.02, 0.004, PALETTE.gunmetal, 0, 0.116, -0.04));
    body.push(box(0.022, 0.02, 0.02, 0.004, PALETTE.gunmetal, 0, 0.116, -0.13));
    body.push(tubeZ(0.019, 0.017, -0.02, -0.15, PALETTE.gunmetal, 0, 0.142, 18));
    body.push(tubeZ(0.021, 0.021, -0.145, -0.16, PALETTE.steel, 0, 0.142, 18, true));
    body.push(box(0.03, 0.022, 0.035, 0.005, PALETTE.gunmetal, 0, 0.11, 0.12));
    body.push(box(0.008, 0.034, 0.062, 0.002, PALETTE.polymer, -0.04, 0.03, 0.03)); // display bezel
    // Barrel with a 3-ring muzzle brake.
    body.push(latheZ([[0.014, 0], [0.014, 0.32]], PALETTE.gunmetal, 0, 0.035, -0.27, 14));
    for (let index = 0; index < 3; index += 1) {
        const ring = new THREE.TorusGeometry(0.019, 0.005, 8, 18);
        body.push(place(paint(ring, PALETTE.steel), 0, 0.035, -0.55 - index * 0.018));
    }
    body.push(tubeZ(0.02, 0.02, -0.53, -0.6, PALETTE.gunmetal, 0, 0.035, 16, true));
    // Handguard under the barrel.
    body.push(box(0.07, 0.05, 0.16, 0.01, PALETTE.polymer, 0, -0.005, -0.33));
    // Magazine (8° forward tilt), grip (15°), trigger guard.
    body.push(box(0.04, 0.13, 0.07, 0.006, PALETTE.polymer, 0, -0.105, -0.12, 8 * DEG));
    body.push(box(0.035, 0.11, 0.045, 0.008, PALETTE.rubber, 0, -0.095, 0.06, -15 * DEG));
    body.push(box(0.012, 0.012, 0.07, 0.004, PALETTE.gunmetal, 0, -0.06, -0.01));
    // Skeleton stock: two rods and a butt pad.
    body.push(tubeZ(0.007, 0.007, 0.17, 0.36, PALETTE.gunmetal, 0, 0.02, 10));
    body.push(tubeZ(0.007, 0.007, 0.17, 0.36, PALETTE.gunmetal, 0, -0.035, 10));
    body.push(box(0.04, 0.1, 0.025, 0.008, PALETTE.rubber, 0, -0.005, 0.37));
    // Hazard stripe on the receiver side.
    body.push(box(0.077, 0.012, 0.06, 0.002, PALETTE.hazard, 0, -0.035, -0.2));
    const lens = flashlightParts(body, 0.04, -0.035, -0.26);

    const glow = [];
    for (let index = 0; index < 8; index += 1) {
        const fin = new THREE.CylinderGeometry(0.026, 0.026, 0.004, 18);
        glow.push(place(plain(fin), 0, 0.035, -0.3 - index * 0.022, Math.PI / 2));
    }
    return {
        body: mergeParts(body, "viewmodel-pulse-body"),
        glow: mergeParts(glow, "viewmodel-pulse-fins"),
        screen: screenGeometry({ w: 0.05, h: 0.025, x: -0.0445, y: 0.03, z: 0.03, ry: -1.15 }, lens),
        muzzle: [0, 0.035, -0.61],
    };
}

function buildShotgun() {
    const body = [];
    body.push(box(0.08, 0.1, 0.3, 0.01, PALETTE.gunmetal, 0, 0, -0.02));
    body.push(tubeZ(0.018, 0.018, -0.12, -0.67, PALETTE.gunmetal, 0, 0.03, 16));
    body.push(tubeZ(0.021, 0.021, -0.64, -0.68, PALETTE.steel, 0, 0.03, 16, true));
    body.push(tubeZ(0.014, 0.014, -0.12, -0.58, PALETTE.gunmetal, 0, -0.012, 14));
    body.push(box(0.012, 0.01, 0.24, 0.003, PALETTE.steel, 0, 0.055, -0.2)); // vent rib
    body.push(box(0.03, 0.1, 0.05, 0.008, PALETTE.polymer, 0, -0.09, 0.08, -18 * DEG)); // grip
    body.push(box(0.012, 0.012, 0.06, 0.004, PALETTE.gunmetal, 0, -0.06, 0.03));
    body.push(box(0.05, 0.09, 0.22, 0.015, PALETTE.polymer, 0, -0.03, 0.24, 6 * DEG)); // stock
    body.push(box(0.052, 0.1, 0.02, 0.006, PALETTE.rubber, 0, -0.04, 0.355, 6 * DEG));
    body.push(box(0.082, 0.025, 0.06, 0.004, PALETTE.shellRed, 0, -0.01, 0.06)); // shell carrier
    const lens = flashlightParts(body, 0.04, -0.04, -0.2);
    const pump = [];
    pump.push(box(0.06, 0.05, 0.18, 0.012, PALETTE.polymer, 0, -0.014, 0));
    for (let index = 0; index < 5; index += 1) pump.push(box(0.062, 0.006, 0.012, 0.002, PALETTE.rubber, 0, -0.04, -0.07 + index * 0.035));
    return {
        body: mergeParts(body, "viewmodel-shotgun-body"),
        pump: mergeParts(pump, "viewmodel-shotgun-pump"),
        pumpRest: [0, 0, -0.37],
        screen: screenGeometry({ w: 0.045, h: 0.022, x: -0.0415, y: 0.01, z: 0.0, ry: -1.15 }, lens),
        muzzle: [0, 0.03, -0.69],
        ejector: [0.045, 0.02, -0.05],
    };
}

function buildFlamethrower() {
    const body = [];
    body.push(box(0.085, 0.1, 0.34, 0.012, PALETTE.gunmetal, 0, 0, -0.04));
    body.push(latheZ([[0.03, 0], [0.032, 0.08], [0.024, 0.14], [0.02, 0.22], [0.026, 0.24], [0.022, 0.26]], PALETTE.steel, 0, 0.02, -0.21, 18));
    body.push(tubeZ(0.04, 0.04, -0.18, -0.22, PALETTE.gunmetal, 0, 0.02, 18));
    // Fuel tank under the body (r 0.07; 04 asks for r 0.12, too big next to the camera), two straps.
    const tankX = 0.01;
    const tankY = -0.15;
    body.push(tubeZ(0.07, 0.07, 0.1, -0.26, PALETTE.tank, tankX, tankY, 20));
    body.push(latheZ([[0.07, 0], [0.055, 0.03], [0.0, 0.045]], PALETTE.tank, tankX, tankY, -0.26, 20));
    body.push(latheZ([[0.07, 0], [0.055, 0.03], [0.0, 0.045]], PALETTE.tank, tankX, tankY, 0.1, 20, 1));
    for (const z of [-0.17, 0.03]) body.push(tubeZ(0.073, 0.073, z + 0.012, z - 0.012, PALETTE.hazard, tankX, tankY, 20));
    body.push(box(0.02, 0.06, 0.03, 0.004, PALETTE.gunmetal, tankX, -0.075, -0.2)); // tank mount
    // Hose from the tank's valve to the receiver.
    const curve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(tankX - 0.03, tankY + 0.02, -0.3),
        new THREE.Vector3(-0.05, -0.1, -0.36),
        new THREE.Vector3(-0.045, -0.03, -0.3),
        new THREE.Vector3(-0.03, -0.01, -0.2),
    ]);
    body.push(paint(new THREE.TubeGeometry(curve, 24, 0.012, 8, false), PALETTE.rubber));
    // Grips: rear pistol grip and a front vertical grip.
    body.push(box(0.035, 0.11, 0.045, 0.008, PALETTE.rubber, 0, -0.1, 0.19, -15 * DEG));
    body.push(box(0.03, 0.05, 0.12, 0.008, PALETTE.rubber, 0.05, -0.02, -0.12)); // side handle
    body.push(box(0.05, 0.08, 0.16, 0.012, PALETTE.polymer, 0, -0.01, 0.2));
    const lens = flashlightParts(body, 0.045, -0.035, -0.14);
    const glow = [];
    const flame = new THREE.SphereGeometry(0.012, 10, 8);
    flame.scale(1, 1, 2.2);
    glow.push(place(plain(flame), 0, -0.012, -0.47));
    glow.push(place(plain(new THREE.CylinderGeometry(0.003, 0.003, 0.03, 6)), 0, -0.012, -0.445, Math.PI / 2));
    return {
        body: mergeParts(body, "viewmodel-flamethrower-body"),
        glow: mergeParts(glow, "viewmodel-flamethrower-pilot"),
        screen: screenGeometry({ w: 0.05, h: 0.025, x: -0.044, y: 0.01, z: 0.0, ry: -1.15 }, lens),
        muzzle: [0, 0.02, -0.48],
    };
}

const BUILDERS = Object.freeze({ pulse: buildPulse, shotgun: buildShotgun, flamethrower: buildFlamethrower });

function weaponMesh(geometry, material, name) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    return mesh;
}

function buildModel(type, materials) {
    const parts = BUILDERS[type](materials);
    const model = new THREE.Group();
    model.name = `viewmodel-${type}`;
    const body = weaponMesh(parts.body, materials.body, `viewmodel-${type}-body`);
    model.add(body);
    let pump = null;
    if (parts.pump) {
        pump = weaponMesh(parts.pump, materials.body, `viewmodel-${type}-pump`);
        pump.position.set(...parts.pumpRest);
        model.add(pump);
    }
    const glow = parts.glow ? weaponMesh(parts.glow, materials.glow, `viewmodel-${type}-glow`) : null;
    if (glow) model.add(glow);
    const screen = weaponMesh(parts.screen, materials.screen, `viewmodel-${type}-screen`);
    model.add(screen);
    const muzzle = new THREE.Object3D();
    muzzle.name = `viewmodel-${type}-muzzle`;
    muzzle.position.set(...parts.muzzle);
    model.add(muzzle);
    const ejector = parts.ejector ? new THREE.Vector3(...parts.ejector) : null;
    return { type, model, body, pump, pumpRest: parts.pumpRest ? parts.pumpRest[2] : 0, glow, screen, muzzle, ejector };
}

// --- shells ----------------------------------------------------------------------------

function shellGeometry() {
    const hull = paint(new THREE.CylinderGeometry(0.0105, 0.0105, 0.055, 10), PALETTE.shellRed);
    hull.translate(0, 0.0075, 0);
    const base = paint(new THREE.CylinderGeometry(0.011, 0.011, 0.015, 10), PALETTE.brass);
    base.translate(0, -0.0275, 0);
    return mergeParts([hull, base], "viewmodel-shell");
}

class ShellPool {
    // Plain meshes over the body material (the viewmodel body program, no instanced variant);
    // at most ~3 fly at once (shotgun cooldown 0.72 s, life 2 s), each visible one is a draw call.
    constructor(material, capacity) {
        this.capacity = capacity;
        this.geometry = shellGeometry();
        this.object = new THREE.Group();
        this.object.name = "viewmodel-shells";
        this.meshes = [];
        for (let index = 0; index < capacity; index += 1) {
            const mesh = new THREE.Mesh(this.geometry, material);
            mesh.name = "viewmodel-shell";
            mesh.visible = false;
            mesh.castShadow = false;
            mesh.frustumCulled = false;
            mesh.matrixAutoUpdate = false;
            mesh.layers.set(LAYERS.VFX);
            this.meshes.push(mesh);
            this.object.add(mesh);
        }
        this.position = new Float32Array(capacity * 3);
        this.velocity = new Float32Array(capacity * 3);
        this.spin = new Float32Array(capacity * 3);
        this.angle = new Float32Array(capacity * 3);
        this.age = new Float32Array(capacity);
        this.count = 0;
        this.cursor = 0;
        this.ejected = 0;
        this._euler = new THREE.Euler();
        this._quaternion = new THREE.Quaternion();
        this._position = new THREE.Vector3();
        this._scale = new THREE.Vector3(1, 1, 1);
    }

    eject(x, y, z, vx, vy, vz, random) {
        const index = this.count < this.capacity ? this.count++ : (this.cursor = (this.cursor + 1) % this.capacity);
        const p = index * 3;
        this.position[p] = x;
        this.position[p + 1] = y;
        this.position[p + 2] = z;
        this.velocity[p] = vx;
        this.velocity[p + 1] = vy;
        this.velocity[p + 2] = vz;
        this.spin[p] = (random() - 0.5) * 30;
        this.spin[p + 1] = (random() - 0.5) * 10;
        this.spin[p + 2] = (random() - 0.5) * 30;
        this.angle[p] = 0;
        this.angle[p + 1] = 0;
        this.angle[p + 2] = Math.PI / 2;
        this.age[index] = 0;
        this.ejected += 1;
    }

    update(dt, floorY) {
        const config = VIEWMODEL_FX.shells;
        let index = 0;
        while (index < this.count) {
            this.age[index] += dt;
            if (this.age[index] >= config.life) {
                this.count -= 1;
                if (index !== this.count) {
                    for (let k = 0; k < 3; k += 1) {
                        this.position[index * 3 + k] = this.position[this.count * 3 + k];
                        this.velocity[index * 3 + k] = this.velocity[this.count * 3 + k];
                        this.spin[index * 3 + k] = this.spin[this.count * 3 + k];
                        this.angle[index * 3 + k] = this.angle[this.count * 3 + k];
                    }
                    this.age[index] = this.age[this.count];
                }
                continue;
            }
            const p = index * 3;
            this.velocity[p + 1] -= config.gravity * dt;
            for (let k = 0; k < 3; k += 1) {
                this.position[p + k] += this.velocity[p + k] * dt;
                this.angle[p + k] += this.spin[p + k] * dt;
            }
            if (this.position[p + 1] < floorY + 0.011) {
                this.position[p + 1] = floorY + 0.011;
                if (this.velocity[p + 1] < 0) this.velocity[p + 1] *= -config.restitution;
                this.velocity[p] *= 0.6;
                this.velocity[p + 2] *= 0.6;
                this.spin[p] *= 0.5;
                this.spin[p + 2] *= 0.5;
            }
            const mesh = this.meshes[index];
            this._euler.set(this.angle[p], this.angle[p + 1], this.angle[p + 2]);
            this._quaternion.setFromEuler(this._euler);
            this._position.set(this.position[p], this.position[p + 1], this.position[p + 2]);
            mesh.matrix.compose(this._position, this._quaternion, this._scale);
            mesh.matrixWorldNeedsUpdate = true;
            mesh.visible = true;
            index += 1;
        }
        for (let k = this.count; k < this.capacity; k += 1) {
            if (this.meshes[k].visible) this.meshes[k].visible = false;
        }
    }

    clear() {
        this.count = 0;
        for (const mesh of this.meshes) mesh.visible = false;
    }
}

// --- controller --------------------------------------------------------------------------

const HEAT_COLD = kelvinToLinearRGB(900);
const HEAT_HOT = kelvinToLinearRGB(1500);
const PILOT = new THREE.Color(0.25, 0.5, 1.6);
const _world = new THREE.Vector3();
const _direction = new THREE.Vector3();
const _right = new THREE.Vector3();
const FLASH_COLORS = Object.freeze({ pulse: [1.2, 3.4, 3.8], shotgun: [4.2, 2.6, 0.9], flamethrower: VIEWMODEL_FX.nozzleFlame.color });
// Tiles of the particle atlas (visuals/fx/fx-atlas.js PARTICLE_TILES) used by the flash quad.
const FLASH_TILES = Object.freeze({ star4: 5, star6: 6, flame0: 11, flame1: 12 });

/** Default per-frame input (reused when update() gets none). */
export function createViewmodelInput() {
    return { speed: 0, lookDX: 0, lookDY: 0, heat: 0, ammoRatio: 1, ammo: Infinity, flashlightOn: true, firing: false, floorY: 0 };
}

export class ViewmodelController {
    /**
     * @param {object} ctx GameContext (camera, scene, visuals.fx for the muzzle flash star)
     * @param {{ materials?: object, random?: () => number, flashMaterial?: THREE.Material|null }} [options]
     */
    constructor(ctx, options = {}) {
        this.ctx = ctx;
        this.random = options.random ?? Math.random;
        this.materials = options.materials ?? createViewmodelMaterials({ detail: options.detail ?? null });
        this.root = new THREE.Group();
        this.root.name = "viewmodel";
        this.root.position.set(...VIEWMODEL_FX.position);
        this.root.rotation.set(...VIEWMODEL_FX.rotation);
        this.sway = new THREE.Group();
        this.sway.name = "viewmodel-sway";
        this.recoil = new THREE.Group();
        this.recoil.name = "viewmodel-recoil";
        this.root.add(this.sway);
        this.sway.add(this.recoil);
        this.weapons = {};
        for (const type of VIEWMODEL_WEAPONS) {
            const weapon = buildModel(type, this.materials);
            weapon.model.visible = false;
            this.weapons[type] = weapon;
            this.recoil.add(weapon.model);
        }
        // One anchor at the active muzzle for the light pool's muzzle slot (player.js binds
        // lights.attachTransient(viewmodel.muzzleAnchor, …) once, R-A6).
        this.muzzleAnchor = new THREE.Object3D();
        this.muzzleAnchor.name = "viewmodel-muzzle-anchor";
        this.recoil.add(this.muzzleAnchor);
        // Muzzle flash star (2 frames) with the glow particles' material (same program).
        this.flash = options.flashMaterial ? this._createFlash(options.flashMaterial) : null;
        setLayerRecursive(this.root, LAYERS.VIEWMODEL);
        this.shells = new ShellPool(this.materials.body, VIEWMODEL_FX.shells.capacity);

        const sway = VIEWMODEL_FX.sway;
        this.springs = {
            swayX: new Spring(sway.omega),
            swayY: new Spring(sway.omega),
            swayYaw: new Spring(sway.omega),
            swayPitch: new Spring(sway.omega),
            back: new Spring(18),
            pitch: new Spring(18),
            yaw: new Spring(18),
        };
        this.active = "pulse";
        this.pending = null;
        this.switchTime = 0;
        this.walkPhase = 0;
        this.walkAmplitude = 0;
        this.time = 0;
        this.pumpTime = -1;
        this.shellPending = false;
        this.flashFrames = 0;
        this.firingTime = 0;
        this._input = createViewmodelInput();
        this._displayTimer = 0;
        this.stats = { shots: 0, switches: 0 };
        this.weapons.pulse.model.visible = true;
        this.muzzleAnchor.position.copy(this.weapons.pulse.muzzle.position);
        this.materials.display.draw("pulse", 0, true);
    }

    _createFlash(material) {
        const geometry = new THREE.InstancedBufferGeometry();
        const quad = new THREE.PlaneGeometry(1, 1);
        geometry.setIndex(quad.index);
        geometry.setAttribute("position", quad.attributes.position);
        geometry.setAttribute("uv", quad.attributes.uv);
        const attribute = (name, values) => geometry.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(values), values.length));
        attribute("aPosSize", [0, 0, 0, 0.12]);
        attribute("aColor", [3, 3, 3, 1]);
        attribute("aVelRot", [0, 0, 0, 0]);
        attribute("aParams", [5, 0, 0]);
        geometry.instanceCount = 1;
        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = "viewmodel-muzzle-flash";
        mesh.layers.set(LAYERS.VIEWMODEL); // added to a muzzle only on the first shot
        mesh.frustumCulled = false;
        mesh.visible = false;
        mesh.renderOrder = 50;
        return mesh;
    }

    /** Attaches the weapon to the camera and the shells to the scene (idempotent). */
    attach(camera, scene) {
        if (camera && this.root.parent !== camera) camera.add(this.root);
        if (scene && this.shells.object.parent !== scene) scene.add(this.shells.object);
        camera?.layers?.enable?.(LAYERS.VIEWMODEL); // drawn by the main camera without the v7 post chain
        this.ctx.rendering?.post?.scenePass?.invalidateLayers?.();
        return this;
    }

    detach() {
        this.root.removeFromParent();
        this.shells.object.removeFromParent();
        this.shells.clear();
    }

    get weaponType() {
        return this.active;
    }

    /** Switches weapons without allocation: lower 0.125 s, swap, raise 0.125 s. */
    setWeapon(type) {
        if (!this.weapons[type]) return false;
        if (type === this.active && this.pending === null) return true;
        this.pending = type;
        this.switchTime = 0;
        this.stats.switches += 1;
        return true;
    }

    /** Shot of `type`: recoil kick, flash star, shotgun pump and shell. */
    onShot(type = this.active) {
        const recoil = VIEWMODEL_FX.recoil[type] ?? VIEWMODEL_FX.recoil.pulse;
        this.stats.shots += 1;
        const springs = this.springs;
        springs.back.omega = recoil.omega;
        springs.pitch.omega = recoil.omega;
        springs.yaw.omega = recoil.omega;
        if (recoil.vibration) {
            this.firingTime = 0.12;
        } else {
            springs.back.kick(recoil.back);
            springs.pitch.kick(recoil.pitchDeg * DEG);
            springs.yaw.kick((this.random() * 2 - 1) * recoil.yawDeg * DEG);
        }
        if (this.flash) {
            const weapon = this.weapons[type] ?? this.weapons[this.active];
            if (this.flash.parent !== weapon.muzzle) weapon.muzzle.add(this.flash);
            const color = FLASH_COLORS[type] ?? FLASH_COLORS.pulse;
            const attributes = this.flash.geometry.attributes;
            attributes.aColor.array[0] = color[0];
            attributes.aColor.array[1] = color[1];
            attributes.aColor.array[2] = color[2];
            const flame = type === "flamethrower";
            const nozzle = VIEWMODEL_FX.nozzleFlame;
            attributes.aColor.array[3] = flame ? nozzle.alpha : 1;
            // VIS-7: the flamethrower's "flash" is a flame at the nozzle that burns while firing
            // (flame tile, in front of the nozzle), so the stream starts at the gun; the world
            // tongues of the projectile renderer take over ≈ 0.8 m ahead.
            attributes.aPosSize.array[2] = flame ? -nozzle.ahead : 0;
            const flashSize = VIEWMODEL_FX.flashSize ?? { pulse: 0.12, shotgun: 0.2 };
            attributes.aPosSize.array[3] = type === "shotgun" ? flashSize.shotgun : flame ? nozzle.size[0] + (nozzle.size[1] - nozzle.size[0]) * this.random() : flashSize.pulse;
            attributes.aVelRot.array[3] = this.random() * Math.PI;
            attributes.aParams.array[0] = type === "shotgun" ? FLASH_TILES.star6 : flame ? (this.random() < 0.5 ? FLASH_TILES.flame0 : FLASH_TILES.flame1) : FLASH_TILES.star4;
            attributes.aColor.needsUpdate = true;
            attributes.aPosSize.needsUpdate = true;
            attributes.aVelRot.needsUpdate = true;
            attributes.aParams.needsUpdate = true;
            this.flash.visible = true;
            this.flashFrames = flame ? nozzle.frames : 2;
        }
        if (type === "shotgun") {
            this.pumpTime = 0;
            this.shellPending = true;
        }
    }

    /** World position of the active muzzle. */
    muzzleWorldPosition(out) {
        return this.weapons[this.active].muzzle.getWorldPosition(out);
    }

    /**
     * Per frame (no allocation).
     * @param {number} dt
     * @param {{ speed: number, lookDX: number, lookDY: number, heat: number, ammoRatio: number,
     *           ammo: number, flashlightOn: boolean, floorY?: number }} s
     */
    update(dt, s = this._input) {
        if (!(dt > 0)) return;
        const step = Math.min(dt, 0.1);
        this.time += step;
        const springs = this.springs;
        const sway = VIEWMODEL_FX.sway;

        // Switch animation.
        let lower = 0;
        if (this.pending !== null) {
            const half = VIEWMODEL_FX.switchSeconds / 2;
            this.switchTime += step;
            if (this.switchTime < half) {
                lower = this.switchTime / half;
            } else {
                if (this.pending !== this.active) {
                    this.weapons[this.active].model.visible = false;
                    this.active = this.pending;
                    this.weapons[this.active].model.visible = true;
                    this.muzzleAnchor.position.copy(this.weapons[this.active].muzzle.position);
                    if (this.flash) this.flash.visible = false;
                }
                lower = Math.max(0, 1 - (this.switchTime - half) / half);
                if (this.switchTime >= VIEWMODEL_FX.switchSeconds) {
                    this.pending = null;
                    lower = 0;
                }
            }
        }

        // Sway opposite to the turn, clamped.
        const dx = Number.isFinite(s.lookDX) ? s.lookDX : 0;
        const dy = Number.isFinite(s.lookDY) ? s.lookDY : 0;
        springs.swayX.target = Math.max(-sway.maxOffset, Math.min(sway.maxOffset, -dx * sway.perPixel));
        springs.swayY.target = Math.max(-sway.maxOffset, Math.min(sway.maxOffset, dy * sway.perPixel));
        springs.swayYaw.target = Math.max(-sway.maxDeg, Math.min(sway.maxDeg, -dx * sway.perPixel * 60)) * DEG;
        springs.swayPitch.target = Math.max(-sway.maxDeg, Math.min(sway.maxDeg, -dy * sway.perPixel * 60)) * DEG;
        springs.swayX.step(step);
        springs.swayY.step(step);
        springs.swayYaw.step(step);
        springs.swayPitch.step(step);

        // Walk figure eight.
        const speed = Number.isFinite(s.speed) ? s.speed : 0;
        this.walkPhase += speed * step * 2.6;
        this.walkAmplitude = approach(this.walkAmplitude, Math.min(1, speed / 5), 8, step);
        const walkX = VIEWMODEL_FX.walk.x * Math.sin(this.walkPhase) * this.walkAmplitude;
        const walkY = VIEWMODEL_FX.walk.y * Math.sin(this.walkPhase * 2) * this.walkAmplitude;

        // Recoil (flamethrower: vibration while firing).
        let vibration = 0;
        if (this.firingTime > 0) {
            this.firingTime -= step;
            vibration = 1;
        }
        springs.back.step(step);
        springs.pitch.step(step);
        springs.yaw.step(step);
        const flame = VIEWMODEL_FX.recoil.flamethrower;

        this.sway.position.set(springs.swayX.value + walkX, springs.swayY.value + walkY - lower * 0.22, 0);
        this.sway.rotation.set(springs.swayPitch.value - lower * 0.6, springs.swayYaw.value, springs.swayYaw.value * 0.5);
        this.recoil.position.set(
            vibration * flame.back * noise1D(7, this.time * 60),
            vibration * flame.back * noise1D(8, this.time * 60),
            springs.back.value + vibration * flame.back * 0.5 * (1 + noise1D(9, this.time * 40)),
        );
        this.recoil.rotation.set(springs.pitch.value + vibration * flame.pitchDeg * DEG * noise1D(10, this.time * 30), springs.yaw.value, 0);

        // Shotgun pump and shell.
        const shotgun = this.weapons.shotgun;
        if (this.pumpTime >= 0) {
            this.pumpTime += step;
            const pump = VIEWMODEL_FX.pump;
            const t = (this.pumpTime - pump.delay) / pump.seconds;
            const travel = t <= 0 || t >= 1 ? 0 : Math.sin(Math.PI * t);
            shotgun.pump.position.z = shotgun.pumpRest + travel * pump.distance;
            if (this.shellPending && t >= 0.5) {
                this.shellPending = false;
                this._ejectShell(shotgun);
            }
            if (t >= 1) this.pumpTime = -1;
        }
        this.shells.update(step, Number.isFinite(s.floorY) ? s.floorY : 0);

        // Heat fins (pulse) or pilot flame (flamethrower) on the shared glow material.
        const glow = this.materials.glow;
        if (this.active === "pulse") {
            const heat = Math.max(0, Math.min(1, s.heat ?? 0));
            glow.emissive.setRGB(
                HEAT_COLD.r + (HEAT_HOT.r - HEAT_COLD.r) * heat,
                HEAT_COLD.g + (HEAT_HOT.g - HEAT_COLD.g) * heat,
                HEAT_COLD.b + (HEAT_HOT.b - HEAT_COLD.b) * heat,
            );
            glow.emissiveIntensity = heat * heat * VIEWMODEL_FX.heat.finsPower;
        } else if (this.active === "flamethrower") {
            glow.emissive.copy(PILOT);
            glow.emissiveIntensity = 1.4 + 0.5 * noise1D(11, this.time * 9);
            const pilot = this.weapons.flamethrower.glow;
            pilot.scale.set(1, 1, 0.85 + 0.3 * (0.5 + 0.5 * noise1D(12, this.time * 14)));
        } else {
            glow.emissiveIntensity = 0;
        }

        // Display: heat %, shells, fuel %.
        const value = this.active === "pulse"
            ? Math.round((s.heat ?? 0) * 100)
            : this.active === "shotgun"
                ? (Number.isFinite(s.ammo) ? s.ammo : 999)
                : Math.round((Number.isFinite(s.ammoRatio) ? s.ammoRatio : 1) * 100);
        this._displayTimer -= step;
        if (this._displayTimer <= 0 || this.pending !== null) {
            if (this.materials.display.draw(this.active, value, s.flashlightOn !== false)) this._displayTimer = 1 / 15;
        }

        if (this.flash && this.flashFrames > 0) {
            this.flashFrames -= 1;
            if (this.flashFrames === 0) this.flash.visible = false;
        }
    }

    _ejectShell(shotgun) {
        if (!shotgun.ejector || !this.shells.object.parent) return;
        shotgun.model.updateWorldMatrix(true, false);
        _world.copy(shotgun.ejector).applyMatrix4(shotgun.model.matrixWorld);
        const camera = this.ctx.camera;
        _right.set(1, 0, 0);
        _direction.set(0, 1, 0);
        if (camera) {
            _right.applyQuaternion(camera.quaternion);
            _direction.applyQuaternion(camera.quaternion);
        }
        const r = this.random;
        this.shells.eject(
            _world.x, _world.y, _world.z,
            _right.x * (1.6 + r()) + _direction.x * 1.2,
            _right.y * (1.6 + r()) + _direction.y * 1.2 + 0.8,
            _right.z * (1.6 + r()) + _direction.z * 1.2,
            r,
        );
    }

    /**
     * Prewarm specimens (04 §16.2 item 3): copies of the three weapons and a shell, in
     * the VIEWMODEL layer and once more in WORLD (compile does not depend on the layer).
     */
    createWarmupSpecimen() {
        const group = new THREE.Group();
        group.name = "viewmodel-specimens";
        [LAYERS.VIEWMODEL, LAYERS.WORLD].forEach((layer, row) => {
            VIEWMODEL_WEAPONS.forEach((type, column) => {
                const source = this.weapons[type].model;
                const copy = new THREE.Group();
                source.children.forEach((child) => {
                    if (!child.isMesh) return;
                    const mesh = new THREE.Mesh(child.geometry, child.material);
                    mesh.position.copy(child.position);
                    copy.add(mesh);
                });
                copy.position.set(column * 0.5, row * 0.4, 0);
                setLayerRecursive(copy, layer);
                group.add(copy);
            });
        });
        const shell = new THREE.Mesh(this.shells.geometry, this.materials.body);
        shell.layers.set(LAYERS.VFX);
        shell.frustumCulled = false;
        group.add(shell);
        if (this.flash) {
            const flash = new THREE.Mesh(this.flash.geometry, this.flash.material);
            flash.layers.set(LAYERS.VIEWMODEL);
            flash.frustumCulled = false;
            group.add(flash);
        }
        return group;
    }

    /** Draw calls of the active weapon (meshes that render). */
    drawCalls(type = this.active) {
        let calls = 0;
        this.weapons[type].model.traverseVisible((object) => {
            if (object.isMesh) calls += 1;
        });
        return calls;
    }

    getStats() {
        return {
            weapon: this.active,
            switching: this.pending !== null,
            drawCalls: this.drawCalls(),
            shells: this.shells.count,
            shellsEjected: this.shells.ejected,
            displayDraws: this.materials.display.draws,
            glow: this.materials.glow.emissiveIntensity,
            recoil: this.springs.back.value,
            ...this.stats,
        };
    }

    dispose() {
        this.detach();
        for (const type of VIEWMODEL_WEAPONS) {
            this.weapons[type].model.traverse((object) => {
                if (object.isMesh && object !== this.flash) object.geometry.dispose();
            });
        }
        this.shells.geometry.dispose();
    }
}

/** createViewmodel(ctx) (04 §3.3, R-A6): the session's procedural weapons. */
export function createViewmodel(ctx, options = {}) {
    return new ViewmodelController(ctx, options);
}
