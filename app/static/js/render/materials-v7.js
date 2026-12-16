// [D] v7 material factories (04 §7.1, §12, §13; 05 §4.5), installed by
// render/visuals-install.js through render/materials.js#setMaterialOverrides.
// Callers keep using surfaceMaterial / creatureMaterials / propMaterial /
// effectMaterial from render/materials.js; a factory returning null falls back to
// the plain factory there.
//
// Every material made here is shared (one per key, userData.sharedVisual = true,
// never disposed during the session, so disposeObject3D skips it and its program
// stays alive, 04 §16.3). Textures come from one TextureLibrary v2 per session.
import * as THREE from "three";
import { ENEMY_TYPES, LEVEL_CONFIGS, visualProfile } from "../config.js";
import { applyBakedPatch, BAKED_PROGRAM_KEY, ensureBakedAttribute } from "../visuals/bake/baked-material.js";
import { createLabelAtlas } from "../visuals/textures/canvas-art.js";
import { SCREEN_ART_TILE_M } from "../visuals/textures/screen-art.js";
import { TextureLibrary } from "../visuals/textures/texture-library.js";
import { applyViewmodelLighting } from "../visuals/view/viewmodel-lighting.js";
import { themeForLevel } from "../visuals/themes.js";

// Typical room bounce 0.22 · avgE (avgE ≈ 0.42, 04 §6.2) added to the theme's ambientFloor.
export const FALLBACK_ROOM_BOUNCE = 0.092;

/** Constant baked irradiance of a sector while the bake does not run (04 §6.3). */
export function fallbackIrradiance(levelConfig) {
    return themeForLevel(levelConfig).ambientFloor + FALLBACK_ROOM_BOUNCE;
}

/**
 * Gives every mesh with a baked surface material under `roots` a constant
 * `bakedIrradiance` (once per geometry), so no mesh renders a frame without it.
 * @param {THREE.Object3D|THREE.Object3D[]} roots world.staticMeshes or the scene
 * @param {number} value linear grey
 * @returns {number} geometries that got the attribute
 */
export function fillBakedFallback(roots, value) {
    let filled = 0;
    const visit = (object) => {
        if (!object.isMesh || !object.geometry || object.geometry.attributes.bakedIrradiance) return;
        const list = Array.isArray(object.material) ? object.material : [object.material];
        if (!list.some((material) => material?.userData?.bakedPatch)) return;
        if (ensureBakedAttribute(object.geometry, value)) filled += 1;
    };
    (Array.isArray(roots) ? roots : [roots]).forEach((root) => root?.traverse?.(visit));
    return filled;
}

/**
 * Surface table (04 §7.1). set = TextureLibrary set, tile = metres per repeat,
 * tint = linear albedo multiplier, macro = [albedo, roughness] macro strength.
 */
export const SURFACE_SPECS = Object.freeze({
    // Round 2: roomTint = strength of the room palette (visuals/shell/room-tint.js), stain =
    // world-space blotches (the per-tile stain of hullPanel repeated on every 2 m panel).
    "wall|lower": Object.freeze({ set: "darkMetal", tile: 1, normalScale: 0.8, baseGrime: 0.8, roomTint: 0.45, stain: 0.12 }),
    // VIS-12: tint 0.7 and a room-scale macro variation of 0.35 (albedo) so the painted band
    // stops reading as clean white tiles.
    "wall|mid": Object.freeze({ set: "hullPanel", tile: 2, normalScale: 1.0, baseGrime: 0.45, tint: Object.freeze([0.69, 0.7, 0.7]), macro: Object.freeze([0.35, 0.18]), roomTint: 1, stain: 0.3 }),
    "wall|upper": Object.freeze({ set: "ceilingPanel", tile: 2, normalScale: 0.8, baseGrime: 0, tint: 0.7, roomTint: 0.8, stain: 0.14 }),
    floor: Object.freeze({ set: "floorPlate", tile: 2, normalScale: 1.0, baseGrime: 0, macro: Object.freeze([0.22, 0.16]), roomTint: 0.55, stain: 0.2 }),
    ceiling: Object.freeze({ set: "ceilingPanel", tile: 2, normalScale: 0.8, baseGrime: 0, roomTint: 0.5 }),
    trim: Object.freeze({ set: "darkMetal", tile: 1, normalScale: 0.8, baseGrime: 0.2 }),
    pipe: Object.freeze({ set: "bareMetal", tile: 1, normalScale: 0.6, baseGrime: 0 }),
    door: Object.freeze({ set: "hullPanel", tile: 2, normalScale: 1.0, baseGrime: 0.3, tint: 0.85 }),
    hazard: Object.freeze({ set: "hazardPaint", tile: 1, normalScale: 0.8, baseGrime: 0.4 }),
    grate: Object.freeze({ set: "grate", tile: 1, normalScale: 1.0, baseGrime: 0, alphaTest: 0.5, doubleSide: true }),
    // "hullPanel alt (sat. −10 %)": a multiply cannot desaturate, a cool grey tint comes close.
    panel: Object.freeze({ set: "hullPanel", tile: 2, normalScale: 1.0, baseGrime: 0.2, tint: Object.freeze([0.9, 0.92, 0.95]) }),
    // Round 2: cargo paint instead of bare light grey (the set's 0xb8b8b8 base read as white
    // placeholder cubes): a worn olive drab and a rust orange alternative, both picking up
    // some of the room palette; dirt at the foot of the cases.
    crate: Object.freeze({ set: "crate", tile: 1, normalScale: 1.2, baseGrime: 0.5, tint: Object.freeze([0.5, 0.55, 0.42]), roomTint: 0.45, stain: 0.25 }),
    crateAlt: Object.freeze({ set: "crate", tile: 1, normalScale: 1.2, baseGrime: 0.5, tint: Object.freeze([0.86, 0.4, 0.16]), roomTint: 0.2, stain: 0.3 }),
    barrel: Object.freeze({ set: "barrelPaint", tile: 1, normalScale: 1.0, baseGrime: 0 }),
    console: Object.freeze({ set: "darkMetal", tile: 1, normalScale: 0.8, baseGrime: 0 }),
    fixture: Object.freeze({ set: "darkMetal", tile: 1, normalScale: 0.8, baseGrime: 0 }),
    // D8 dressing kinds (visuals/dressing/*, not in 05 §4.5's SurfaceKind): cables and painted
    // service pipes. Paint = the neutral grey "crate" set (metal 0, roughness 0.55) tinted to
    // the pipe colour (linear target / 0.43, the set's mean albedo); same program as every surface.
    rubber: Object.freeze({ set: "rubber", tile: 0.5, normalScale: 0.5, baseGrime: 0 }),
    pipeGas: Object.freeze({ set: "crate", tile: 2, normalScale: 0.12, baseGrime: 0, tint: Object.freeze([1.36, 0.84, 0.05]) }),
    pipeWater: Object.freeze({ set: "crate", tile: 2, normalScale: 0.12, baseGrime: 0, tint: Object.freeze([0.07, 0.36, 0.79]) }),
    pipeFire: Object.freeze({ set: "crate", tile: 2, normalScale: 0.12, baseGrime: 0, tint: Object.freeze([0.85, 0.04, 0.03]) }),
    pipeAir: Object.freeze({ set: "crate", tile: 2, normalScale: 0.12, baseGrime: 0, tint: Object.freeze([0.11, 0.45, 0.16]) }),
    // VIS-9 (world-ui props.js emits these keys, V1): plants, console screens and cryo glass.
    // Foliage: the organic set (grey, ribbed, roughness 0.35–0.6) tinted dark green, no emission.
    foliage: Object.freeze({ set: "organic", tile: 0.8, normalScale: 0.7, baseGrime: 0, tint: Object.freeze([0.11, 0.22, 0.07]), macro: Object.freeze([0.3, 0.1]) }),
    // Screens: dark glossy glass with the procedural UI (screen-art.js, 0.6 m tiles) as the
    // emissive map; screenWarm = the same program with an amber emission.
    screen: Object.freeze({ set: "glassDirt", tile: 1, normalScale: 0.3, baseGrime: 0, tint: 0.035, emissive: 0x8fd0ff, emissiveIntensity: 0.65, screenArt: true, macro: Object.freeze([0, 0]) }),
    screenWarm: Object.freeze({ set: "glassDirt", tile: 1, normalScale: 0.3, baseGrime: 0, tint: 0.035, emissive: 0xffb45a, emissiveIntensity: 0.6, screenArt: true, macro: Object.freeze([0, 0]) }),
    // Cryo pod glass: frosted pale cyan glass with a cold inner glow (uniform emission, no map)
    // and the macro noise as the inner gradient. Opaque on purpose: a transparent baked
    // surface compiles its own program (three's OPAQUE define); the low profile sits at its
    // budget of 32 programs (high: 45 of 48).
    cryoGlass: Object.freeze({ set: "glassDirt", tile: 1, normalScale: 0.4, baseGrime: 0, tint: Object.freeze([0.36, 0.52, 0.58]), emissive: 0x3f9fc0, emissiveIntensity: 0.3, macro: Object.freeze([0.4, 0.3]) }),
});

export const DEFAULT_MACRO_STRENGTH = Object.freeze([0.18, 0.12]);
export const WALL_BANDS = Object.freeze(["lower", "mid", "upper"]);

/** Band of a wall surface from SurfaceOptions.tags ("band:lower|mid|upper"), "mid" by default; "" for other kinds. */
export function surfaceBand(kind, tags) {
    if (kind !== "wall") return "";
    const tag = (tags || []).find((item) => typeof item === "string" && item.startsWith("band:"));
    const band = tag ? tag.slice(5) : "mid";
    return WALL_BANDS.includes(band) ? band : "mid";
}

/** Surface spec of a kind and band (unknown kinds render like trim). */
export function surfaceSpec(kind, band = surfaceBand(kind)) {
    if (kind === "wall") return SURFACE_SPECS[`wall|${band || "mid"}`];
    return SURFACE_SPECS[kind] ?? SURFACE_SPECS.trim;
}

function tintColor(tint) {
    if (tint === undefined) return new THREE.Color(1, 1, 1);
    return Array.isArray(tint) ? new THREE.Color(tint[0], tint[1], tint[2]) : new THREE.Color(tint, tint, tint);
}

function round(value) {
    return Math.round(value * 1e4) / 1e4;
}

/**
 * Cache key of a surface material: `${kind}|${band}|${roomKind ?? "*"}` (04 §7.1),
 * plus an explicit repeat and emission when given.
 */
export function surfaceKey(kind, options = {}, repeat = null) {
    let key = `${kind}|${surfaceBand(kind, options.tags)}|${options.roomKind ?? "*"}`;
    if (repeat) key += `|r${round(repeat[0])}x${round(repeat[1])}`;
    if (options.emissive !== undefined || options.emissiveIntensity !== undefined) {
        key += `|e${(options.emissive ?? 0).toString(16)}:${round(options.emissiveIntensity ?? 1)}`;
    }
    return key;
}

/**
 * Creature look (VIS-3, 04 §12; round 2 of the realism review). Shell = the desaturated type
 * colour lerped `chitinMix` towards near-black chitin. The surface relief carries the look:
 * the organic normal map at `normalScale`, also on the clearcoat (`clearcoatNormalScale`), so
 * highlights break up over ribs, cracks and pores instead of running clean over smooth
 * capsules (the "vinyl toy" look of roughness 0.28 × ORM under a mirror clearcoat 1.0 / 0.08).
 * The roughness map of the organic set spans matte patches and wet ridges (recipes.js).
 * Glands are the only body emission (× elite 1.4, boss 1.6); eyes 2.2 and the charged glow
 * 5.5 stay the bright points.
 */
export const CREATURE_LOOK = Object.freeze({
    chitin: 0x0d0f10,
    chitinMix: 0.93,
    desaturate: 0.75, // share of the type colour's saturation removed before the mix
    // Organic tile repeats per UV unit (the rigs' box UVs span 1.6 units per body length):
    // ribs ≈ 1.2 cm and crack cells ≈ 9 cm on a 1 m creature, readable from 3 m.
    repeat: 1.2,
    roughness: 0.55, // × the organic roughness map (0.3–0.95): wet ridges ≈ 0.17, dry patches ≈ 0.5
    normalScale: 1.2,
    clearcoat: 0.4,
    clearcoatRoughness: 0.25,
    clearcoatNormalScale: 0.8,
    sheen: 0.08,
    sheenColor: 0x202428,
    glandIntensity: 0.15,
    // Hit flash: the glands flare (the shell's own gland mask at `intensity`, the type colour
    // mixed `whiten` towards white) instead of the whole silhouette turning flat white (was a
    // white emissive map × 2.5). The droplets and sparks of fx.enemyHit carry the impact.
    hit: Object.freeze({ whiten: 0.6, intensity: 2.4 }),
    burn: Object.freeze({ color: 0xff5a1a, intensity: 0.9 }),
    // Sac: murky translucent abdomen. Emission 0.09 × SAC_EMISSION_SCALE 0.35 of the AI ≈ 0.03
    // in a dull olive: with 0.2 × neon 0x7dff3a the auto exposure of a dark room (1.8–2.3)
    // turned it into the brightest object of the scene. The gloss carries the translucency.
    sac: Object.freeze({ color: 0x1c2613, emissive: 0x4f7a2a, emissiveIntensity: 0.09, opacity: 0.8, roughness: 0.12 }),
});

/**
 * Window and prop glass (REN-2, hotfix v7.1): a dark, clear pane with a faint glint.
 *
 * The pane is alpha blended (no transmission pass): the picture gets `opacity` × what the
 * pane itself sends to the eye. The pool's point lights and the flashlight mirrored in it as
 * highlights of a radiance in the hundreds: a point light has no size, so the GGX peak
 * 1 / (π α²) ≈ 24 000 at roughness 0.06 goes straight into the pixel. The result were burnt
 * white dots with a bloom halo, and the ceiling strips of the environment map as bright bars
 * in grazing views. Real fixtures are area lights; their mirror image in glass is F × their
 * radiance, a few percent.
 *
 * `maxReflection` is the scene-linear ceiling of the specular light of the pane (lights and
 * environment together), a soft knee in the pane's own shader: s' = s · m / (|s| + m). The
 * picture gains at most opacity × maxReflection (0.2 × 0.18 = 0.036 scene-linear, a glint
 * of ≈ 20 % display brightness on black space) whatever is mirrored (flashlight point
 * blank, muzzle flash, explosion): far below the bloom threshold (6 / exposure ≥ 2.5).
 * The roughness stays low on purpose: the glint keeps the size of a lamp's mirror image
 * (the knee would turn a wide lobe into a large milky disc).
 * The knee is a patch of the glass program (one program, as before: the glass is the only
 * transparent MeshPhysicalMaterial without maps); it compiles with the sector prewarm.
 */
export const GLASS_LOOK = Object.freeze({
    color: 0x10161b,
    opacity: 0.2,
    roughness: 0.06,
    maxReflection: 0.18,
});

export const GLASS_PROGRAM_KEY = "orion-glass-v1";

const GLASS_SPECULAR = "vec3 totalSpecular = reflectedLight.directSpecular + reflectedLight.indirectSpecular;";

/**
 * Limits the specular light of a MeshPhysicalMaterial to `maxReflection` (scene-linear) with
 * a soft knee on its luminance, so the highlight keeps its colour and a smooth edge. One
 * uniform object per material: the ceiling can be tuned at run time without a new program.
 * @param {THREE.MeshPhysicalMaterial} material
 * @param {number} maxReflection
 * @returns {THREE.MeshPhysicalMaterial}
 */
export function applyGlassPatch(material, maxReflection = GLASS_LOOK.maxReflection) {
    const uniform = { value: maxReflection };
    material.userData.glassPatch = true;
    material.userData.glassMaxReflection = uniform;
    material.onBeforeCompile = (shader) => {
        shader.uniforms.uGlassMaxReflection = uniform;
        if (!shader.fragmentShader.includes(GLASS_SPECULAR)) {
            // A three.js update moved the line: the pane keeps its parameters, only the knee is gone.
            console.warn("[ORION-9] glass patch: the specular line of the physical shader was not found");
            return;
        }
        shader.fragmentShader = shader.fragmentShader
            .replace("#include <common>", "#include <common>\nuniform float uGlassMaxReflection;")
            .replace(GLASS_SPECULAR, `${GLASS_SPECULAR}
	float orionGlassLuma = max( dot( totalSpecular, vec3( 0.2126, 0.7152, 0.0722 ) ), 0.0 );
	totalSpecular *= uGlassMaxReflection / ( orionGlassLuma + uGlassMaxReflection );`);
    };
    material.customProgramCacheKey = () => GLASS_PROGRAM_KEY;
    return material;
}

/** Type colour with `amount` of its saturation removed (linear luminance kept). */
export function desaturated(color, amount) {
    const out = new THREE.Color(color);
    const lum = 0.2126 * out.r + 0.7152 * out.g + 0.0722 * out.b;
    return out.lerp(new THREE.Color(lum, lum, lum), Math.min(1, Math.max(0, amount)));
}

// Prop keys with a v7 look (04 §13). Other keys keep the caller's factory: e.g.
// "airlock-wind" is created once per page and held by systems.js (CORR-3: disposing
// it released its shader program, which then compiled again on the next activation),
// "weapon-accent:*" is cloned per ammo indicator (a clone of a shared material would
// inherit sharedVisual and never be disposed). A material taken from this cache is
// never disposed by its caller.
/** Survivor look (VIS-8): material parameters of the suit, the reflective stripe and the visor. */
export const SURVIVOR_LOOK = Object.freeze({
    suit: Object.freeze({ color: 0x3b4046, roughness: 0.85, metalness: 0 }),
    stripe: Object.freeze({ color: 0xb5b9bb, roughness: 0.4, metalness: 0, emissive: 0xdde4e8, emissiveIntensity: 0.1 }),
    visor: Object.freeze({ color: 0x1c2a30, roughness: 0.08, metalness: 0.2, emissive: 0x39bfff, emissiveIntensity: 0.25, clearcoat: 1, clearcoatRoughness: 0.05 }),
});

/** Pickup mark colours (VIS-8) and their faint emission (≤ 0.3). */
export const PICKUP_CROSS_TINTS = Object.freeze({
    health: 0xa8231c,
    ammo: 0xc49a2a,
    weapon: 0xc9cdd0,
    oxygen: 0x8cc4ea,
    turret: 0xd9772a,
});
export const PICKUP_CROSS_EMISSION = 0.25;

const PICKUP_TINTS = Object.freeze({
    health: 0xe9ecec,
    ammo: 0x737a46,
    weapon: 0x4a5257,
    oxygen: 0x4f7fae,
    turret: 0x9a9d9f,
});

/**
 * @typedef {object} MaterialsV7Env
 * @property {() => string} quality      runtime quality ("low" | "medium" | "high")
 * @property {() => boolean} [test]      test mode (LOOK_TEST_OVERRIDES)
 * @property {() => object|null} [renderer]
 * @property {object} [libraryOptions]   extra TextureLibrary options (tests: workerFactory, workers)
 * @property {() => boolean} [cpuRelease] PERF-5: free the CPU copies of the textures after their
 *   upload (true only when restoreTextures() is registered as a context restore hook)
 */

/**
 * Creates the v7 factories (one instance per page; installed as material overrides).
 * @param {MaterialsV7Env} env
 */
export function createMaterialsV7(env) {
    const state = {
        library: null,
        libraryKey: null,
        locked: false,
        surfaces: new Map(),
        creatures: new Map(),
        props: new Map(),
        label: undefined,
    };
    const isTest = () => Boolean(env.test?.());

    function profile() {
        return visualProfile(env.quality?.() ?? "high", { visuals: "v7", test: isTest() });
    }

    function share(material, name) {
        material.name = name;
        material.userData.sharedVisual = true;
        return material;
    }

    /** The session TextureLibrary; its profile is fixed once a material uses it. */
    function library() {
        const current = profile();
        const key = `${current.textureSize}|${current.textureSizeSecondary}|${current.ormScale}|${current.anisotropy}|${isTest()}`;
        if (!state.library || (key !== state.libraryKey && !state.locked)) {
            state.library?.dispose();
            state.library = new TextureLibrary(null, current, { test: isTest(), ...(env.libraryOptions ?? {}) });
            state.libraryKey = key;
            if (env.cpuRelease?.()) state.library.enableCpuRelease();
        }
        const renderer = env.renderer?.();
        if (renderer) state.library.attachRenderer(renderer);
        return state.library;
    }

    function lockedLibrary() {
        const lib = library();
        state.locked = true;
        return lib;
    }

    // --- surfaces (04 §7.1) --------------------------------------------------

    function glassMaterial(key) {
        // No bake patch, no transmission (an extra pass); the caller puts the mesh on LAYERS.VFX.
        // Dark, clear pane (D8): mostly Fresnel reflections, so the stars behind the
        // windows stay visible; a light diffuse colour made the panes look milky.
        // REN-2: a faint glint instead of burnt mirror images of the point lights (GLASS_LOOK).
        return share(applyGlassPatch(new THREE.MeshPhysicalMaterial({
            color: GLASS_LOOK.color,
            roughness: GLASS_LOOK.roughness,
            metalness: 0,
            transparent: true,
            opacity: GLASS_LOOK.opacity,
            depthWrite: false,
        })), `v7-surface:${key}`);
    }

    function surfaceMaterial(kind, options = {}) {
        let repeat = null;
        if (options.repeatX !== undefined || options.repeatY !== undefined) {
            repeat = [options.repeatX ?? options.repeatY ?? 1, options.repeatY ?? options.repeatX ?? 1];
        }
        const key = surfaceKey(kind, options, kind === "glass" ? null : repeat);
        const cached = state.surfaces.get(key);
        if (cached) return cached;
        let material;
        if (kind === "glass") {
            material = glassMaterial(key);
        } else {
            const band = surfaceBand(kind, options.tags);
            const spec = surfaceSpec(kind, band);
            const lib = lockedLibrary();
            // UV in metres: repeat = 1 / tile; an explicit repeat (UVs 0–1): the caller's repeat, no macro noise.
            const set = repeat ? lib.getTiledSet(spec.set, repeat[0], repeat[1]) : lib.getTiledSet(spec.set, 1 / spec.tile);
            const parameters = {
                color: tintColor(spec.tint),
                map: set.albedo,
                normalMap: set.normal,
                normalScale: new THREE.Vector2(spec.normalScale, spec.normalScale),
                roughnessMap: set.orm,
                metalnessMap: set.orm,
                aoMap: set.orm,
                roughness: 1,
                metalness: 1,
                aoMapIntensity: 1,
            };
            if (spec.emissive !== undefined) {
                parameters.emissive = spec.emissive;
                parameters.emissiveIntensity = spec.emissiveIntensity ?? 1;
            }
            if (options.emissive !== undefined || options.emissiveIntensity !== undefined) {
                parameters.emissive = options.emissive ?? 0x000000;
                parameters.emissiveIntensity = options.emissiveIntensity ?? 1;
            }
            if (spec.screenArt) {
                // One texture for every screen key; the clone carries the 0.6 m repeat (shared Source).
                const art = lib.getScreenArt().clone();
                art.repeat.set(1 / SCREEN_ART_TILE_M, 1 / SCREEN_ART_TILE_M);
                parameters.emissiveMap = art;
            }
            if (spec.alphaTest) parameters.alphaTest = spec.alphaTest;
            if (spec.doubleSide) parameters.side = THREE.DoubleSide;
            material = share(new THREE.MeshStandardMaterial(parameters), `v7-surface:${key}`);
            applyBakedPatch(material, {
                macroNoise: lib.getMacroNoise(),
                macroStrength: repeat ? [0, 0] : (spec.macro ?? DEFAULT_MACRO_STRENGTH),
                baseGrime: spec.baseGrime,
                roomTint: repeat ? 0 : (spec.roomTint ?? 0),
                stain: repeat ? 0 : (spec.stain ?? 0),
            });
            material.userData.surface = kind;
        }
        state.surfaces.set(key, material);
        return material;
    }

    // --- creatures (04 §12, 03 §13.2) ------------------------------------------

    function creatureShell(MaterialClass, base, shading, extra) {
        const parameters = { ...base, ...extra };
        if (shading !== "standard") {
            parameters.clearcoat = CREATURE_LOOK.clearcoat;
            parameters.clearcoatRoughness = CREATURE_LOOK.clearcoatRoughness;
            // The coat follows the relief (same texture and repeat as normalMap).
            parameters.clearcoatNormalMap = parameters.normalMap;
            parameters.clearcoatNormalScale = new THREE.Vector2(CREATURE_LOOK.clearcoatNormalScale, CREATURE_LOOK.clearcoatNormalScale);
        }
        return new MaterialClass(parameters);
    }

    function creatureMaterials(type, variant = {}) {
        const definition = ENEMY_TYPES[type] || {};
        const elite = Boolean(variant.elite);
        const boss = Boolean(variant.boss ?? definition.boss);
        const color = variant.color ?? definition.color ?? 0x7f9a6a;
        const ranged = Boolean(variant.ranged ?? definition.ranged);
        const vertexColors = Boolean(variant.vertexColors);
        const shading = profile().creatureShading;
        const key = [type, elite ? 1 : 0, boss ? 1 : 0, color.toString(16), ranged ? 1 : 0, vertexColors ? 1 : 0, shading].join("|");
        const cached = state.creatures.get(key);
        if (cached) return cached;

        const lib = lockedLibrary();
        const organic = lib.getTiledSet("organic", CREATURE_LOOK.repeat, CREATURE_LOOK.repeat);
        const darkMetal = lib.getTiledSet("darkMetal", 1, 1);
        const glands = organic.emissive ?? lib.getFlat(0x161616); // organicGlands, same repeat as the normal map
        const physical = shading !== "standard";
        const sheen = shading === "physical-sheen";
        const Shell = physical ? THREE.MeshPhysicalMaterial : THREE.MeshStandardMaterial;
        const typeColor = new THREE.Color(color);
        const emission = (boss ? 1.6 : 1) * (elite ? 1.4 : 1);
        const name = (part) => `v7-creature:${key}:${part}`;
        // VIS-3: dark, wet biomechanical chitin; the type colour is only a tint (ENEMY_TYPES
        // colours stay for the HUD and the AI), the light only in points (glands, eyes, sacs).
        const chitin = desaturated(typeColor, CREATURE_LOOK.desaturate).lerp(new THREE.Color(CREATURE_LOOK.chitin), CREATURE_LOOK.chitinMix);

        const shellBase = {
            color: chitin,
            vertexColors,
            roughness: CREATURE_LOOK.roughness,
            metalness: 0.05,
            normalMap: organic.normal,
            normalScale: new THREE.Vector2(CREATURE_LOOK.normalScale, CREATURE_LOOK.normalScale),
            roughnessMap: organic.orm,
            emissiveMap: glands,
            emissive: typeColor.clone(),
            emissiveIntensity: CREATURE_LOOK.glandIntensity * emission,
        };
        // Neutral dark sheen, small but > 0 so the program keeps its sheen variant.
        const sheenParams = sheen
            ? {
                sheen: CREATURE_LOOK.sheen,
                sheenRoughness: 0.5,
                sheenColor: new THREE.Color(CREATURE_LOOK.sheenColor),
            }
            : {};
        const shell = share(creatureShell(Shell, shellBase, shading, sheenParams), name("shell"));
        // Hit flash and burning are swaps to shared variants (05 §4.5); same maps → same program as shell.
        const shellHit = share(creatureShell(Shell, {
            ...shellBase,
            emissiveMap: glands,
            emissive: typeColor.clone().lerp(new THREE.Color(0xffffff), CREATURE_LOOK.hit.whiten),
            emissiveIntensity: CREATURE_LOOK.hit.intensity * emission,
        }, shading, sheenParams), name("hit"));
        const burnColor = new THREE.Color(0x1a1210);
        const shellBurn = share(creatureShell(Shell, {
            ...shellBase,
            color: typeColor.clone().multiply(burnColor),
            emissiveMap: organic.albedo,
            emissive: new THREE.Color(CREATURE_LOOK.burn.color),
            emissiveIntensity: CREATURE_LOOK.burn.intensity,
        }, shading, sheenParams), name("burnt"));

        const darkParams = {
            color: vertexColors ? 0xffffff : 0x14181b,
            vertexColors,
            roughness: 0.7,
            metalness: 0.05,
        };
        if (physical) {
            darkParams.clearcoat = 0.2;
            darkParams.clearcoatRoughness = 0.4;
        }
        if (sheen) {
            darkParams.sheen = 0.25;
            darkParams.sheenRoughness = 0.5;
            darkParams.sheenColor = new THREE.Color(0x5a3a36);
        }
        const dark = share(new Shell(darkParams), name("dark"));

        const glowParams = (intensity) => ({
            color: typeColor.clone().multiplyScalar(0.2),
            emissive: typeColor.clone(),
            emissiveIntensity: intensity,
            roughness: 0.2,
            metalness: 0,
        });
        const eye = share(new THREE.MeshStandardMaterial(glowParams(2.2)), name("eye"));
        const glowCharged = share(new THREE.MeshStandardMaterial(glowParams(5.5)), name("glow-charged"));
        const plate = share(new THREE.MeshStandardMaterial({
            color: 0x5d666e,
            metalness: 0.8,
            roughness: 0.45,
            normalMap: darkMetal.normal,
            normalScale: new THREE.Vector2(0.8, 0.8),
        }), name("plate"));

        const materials = {
            shell,
            dark,
            eye,
            plate,
            shellHit,
            shellBurn,
            // 03 §13.2 names of the same objects
            flesh: dark,
            glow: eye,
            glowCharged,
            hit: shellHit,
            burnt: shellBurn,
        };
        if (ranged) {
            // VIS-3: a murky translucent sac (CREATURE_LOOK.sac; the AI scales its emission × 0.35).
            const sacParams = {
                color: CREATURE_LOOK.sac.color,
                emissive: CREATURE_LOOK.sac.emissive,
                emissiveIntensity: CREATURE_LOOK.sac.emissiveIntensity,
                roughness: CREATURE_LOOK.sac.roughness,
                metalness: 0,
                transparent: true,
                opacity: CREATURE_LOOK.sac.opacity,
            };
            if (physical) {
                // Veined membrane instead of a smooth glass ball (medium / high only: the low
                // profile sits at its program budget and keeps the map-less sac).
                sacParams.normalMap = organic.normal;
                sacParams.normalScale = new THREE.Vector2(0.9, 0.9);
                sacParams.roughnessMap = organic.orm;
                sacParams.roughness = 0.5;
            }
            materials.sac = share(new THREE.MeshStandardMaterial(sacParams), name("sac"));
        }
        Object.freeze(materials);
        state.creatures.set(key, materials);
        return materials;
    }

    // --- props (04 §13) -----------------------------------------------------------

    function pbrProp(setName, repeatX, repeatY, parameters = {}) {
        const set = lockedLibrary().getTiledSet(setName, repeatX, repeatY);
        return new THREE.MeshStandardMaterial({
            map: set.albedo,
            normalMap: set.normal,
            roughnessMap: set.orm,
            metalnessMap: set.orm,
            aoMap: set.orm,
            roughness: 1,
            metalness: 1,
            ...parameters,
        });
    }

    function propBuilder(key) {
        if (key === "barrel-shell") return () => pbrProp("barrelPaint", 3, 1.4);
        if (key === "barrel-band") return () => pbrProp("darkMetal", 3, 1, { color: new THREE.Color(0.8, 0.8, 0.8) });
        // Burnt wreck of an exploded barrel (round 2): the band's maps with a sooty tint (same program).
        if (key === "barrel-wreck") return () => pbrProp("darkMetal", 3, 1, { color: new THREE.Color(0.2, 0.18, 0.17) });
        if (key === "turret-metal") return () => pbrProp("bareMetal", 1, 1);
        if (key === "escape-hull") {
            return () => pbrProp("hullPanel", 4, 2, { emissive: 0x35ff8b, emissiveIntensity: 0.12 });
        }
        // Dark brushed gunmetal (the procedural viewmodel of D10 replaces the weapon).
        if (key === "weapon-dark") return () => pbrProp("bareMetal", 0.5, 0.5, { color: new THREE.Color(0.16, 0.18, 0.2) });
        // VIS-8 (V5): survivors in a worn dark grey work suit with a light grey reflective
        // stripe and a barely lit visor; nothing on them glows into the room. No new programs
        // (the low profile sits at its budget of 32): suit and stripe are plain standard
        // materials without maps (the program of the map-less standard props and specimens),
        // the visor is a clearcoat-only physical material (the program of the glossy map-less
        // physical parts). A sheen on the suit would compile a program of its own.
        if (key === "survivor-suit") {
            return () => new THREE.MeshStandardMaterial({ ...SURVIVOR_LOOK.suit });
        }
        if (key === "survivor-stripe") {
            return () => new THREE.MeshStandardMaterial({ ...SURVIVOR_LOOK.stripe });
        }
        if (key === "survivor-visor") {
            return () => new THREE.MeshPhysicalMaterial({ ...SURVIVOR_LOOK.visor });
        }
        const pickup = /^pickup-case:(\w+)$/.exec(key);
        if (pickup) {
            const tint = new THREE.Color(PICKUP_TINTS[pickup[1]] ?? 0x9a9d9f);
            return () => pbrProp("crate", 1, 1, { color: tint });
        }
        // VIS-8: the mark on the case is printed paint (crate set tinted per kind) with a faint
        // emission (≤ 0.3) instead of a light-strip glow that flooded the room.
        const cross = /^pickup-cross:(\w+)$/.exec(key);
        if (cross) {
            const tint = new THREE.Color(PICKUP_CROSS_TINTS[cross[1]] ?? 0xd0d4d6);
            return () => pbrProp("crate", 1, 1, { color: tint, emissive: tint.clone(), emissiveIntensity: PICKUP_CROSS_EMISSION });
        }
        return null;
    }

    function propMaterial(key, factory) {
        const cached = state.props.get(key);
        if (cached) return cached;
        const build = propBuilder(key);
        const weapon = key.startsWith("weapon-");
        // Weapon parts outside the allowlist keep their legacy look, but like every
        // weapon material they must ignore the weapon-mounted flashlight (D5).
        if (!build && !(weapon && typeof factory === "function")) return null;
        const material = share(build ? build() : factory(), `v7-prop:${key}`);
        if (weapon) applyViewmodelLighting(material);
        state.props.set(key, material);
        return material;
    }

    // --- effects ---------------------------------------------------------------------

    // Effects keep the legacy materials until the pooled effects of D9 (billboard
    // particles, decals, impact fx) replace them: projectiles and acid are already
    // shared, fragments, glow, smoke and sparks fade per instance.
    function effectMaterial(_key, _options) {
        return null;
    }

    // --- labels of the dressing (D8) ------------------------------------------------

    /**
     * Session label atlas and its material (warning plates, pipe labels, sector stencils,
     * visuals/textures/canvas-art.js). The parameters match stream B's sign material
     * (map + emissiveMap, MeshStandardMaterial without the bake patch), so labels share
     * its program. Null without a DOM (Node tests, workers).
     * @returns {{ material: THREE.MeshStandardMaterial, atlas: { uv: (key: string) => number[]|null }, texture: THREE.Texture }|null}
     */
    function labelMaterial() {
        if (state.label !== undefined) return state.label;
        const doc = env.document?.() ?? (typeof document !== "undefined" ? document : null);
        const atlas = createLabelAtlas(doc, { sectorNames: LEVEL_CONFIGS.map((config) => config.name) });
        if (!atlas) {
            state.label = null;
            return null;
        }
        const texture = new THREE.CanvasTexture(atlas.canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.anisotropy = Math.min(8, profile().anisotropy ?? 4);
        texture.name = "v7-label-atlas";
        texture.userData.sharedVisual = true;
        const material = share(new THREE.MeshStandardMaterial({
            map: texture,
            emissiveMap: texture,
            emissive: 0xffffff,
            emissiveIntensity: 0.05,
            roughness: 0.6,
            metalness: 0.05,
        }), "v7-label");
        state.label = Object.freeze({ material, atlas, texture });
        return state.label;
    }

    // --- prewarm and stats ---------------------------------------------------------

    /**
     * Prewarm specimen (05 §4.6, 04 §16.2 item 1): one box per surface kind and
     * wall band, including grate (alphaTest) and glass.
     */
    function createWarmupSpecimen() {
        const group = new THREE.Group();
        group.name = "v7-surface-specimens";
        const geometry = new THREE.BoxGeometry(0.2, 0.2, 0.2);
        ensureBakedAttribute(geometry);
        geometry.userData.sharedVisual = true;
        const kinds = ["wall|lower", "wall|mid", "wall|upper", ...Object.keys(SURFACE_SPECS).filter((k) => !k.startsWith("wall|")), "glass"];
        kinds.forEach((entry, index) => {
            const [kind, band] = entry.split("|");
            const material = surfaceMaterial(kind, band ? { tags: [`band:${band}`] } : {});
            const mesh = new THREE.Mesh(geometry, material);
            mesh.position.set((index % 6) * 0.25, Math.floor(index / 6) * 0.25, 0);
            group.add(mesh);
        });
        // Dressing labels (D8): same program as B's signs, own material (texture upload).
        const label = labelMaterial();
        if (label) {
            const mesh = new THREE.Mesh(geometry, label.material);
            mesh.position.set(-0.25, 0, 0);
            mesh.name = "v7-label-specimen";
            group.add(mesh);
        }
        return group;
    }

    function prefetch() {
        return library().prefetch();
    }

    function getStats() {
        return {
            programKey: BAKED_PROGRAM_KEY,
            surfaces: state.surfaces.size,
            creatures: state.creatures.size,
            props: state.props.size,
            labels: state.label ? state.label.atlas.keys.length : 0,
            textures: state.library?.getStats() ?? null,
        };
    }

    function dispose() {
        const disposeMaterial = (material) => material.dispose();
        state.surfaces.forEach(disposeMaterial);
        state.props.forEach(disposeMaterial);
        state.creatures.forEach((set) => new Set(Object.values(set)).forEach(disposeMaterial));
        state.surfaces.clear();
        state.props.clear();
        state.creatures.clear();
        if (state.label) {
            state.label.material.dispose();
            state.label.texture.dispose();
        }
        state.label = undefined;
        state.library?.dispose();
        state.library = null;
        state.libraryKey = null;
        state.locked = false;
    }

    return Object.freeze({
        version: "v7",
        surfaceMaterial,
        creatureMaterials,
        propMaterial,
        effectMaterial,
        labelMaterial,
        getLibrary: library,
        /** PERF-5: regenerates the texture data freed after upload (context restore hook). */
        restoreTextures: () => state.library?.restoreCpuData() ?? Promise.resolve(0),
        prefetch,
        createWarmupSpecimen,
        getStats,
        dispose,
    });
}
