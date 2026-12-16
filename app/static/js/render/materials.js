// [D] Material factories (05 §4.5): the entry point every world, creature, prop and
// effect material goes through. The v7 factories (render/materials-v7.js, shared
// materials over the TextureLibrary v2) are installed by render/visuals-install.js
// through setMaterialOverrides(); a factory returning null falls back to the plain
// materials below (props outside the v7 allowlist, the effects until D9 takes them,
// unit tests without overrides).
//
// The game modules import this file statically; keep it importable in Node and free
// of side effects.
import * as THREE from "three";
import { ENEMY_TYPES, VISUALS, WEAPONS } from "../config.js";
import { getVisuals } from "../visual-utils.js";

/** 05 §4.5 SurfaceKind. */
export const SURFACE_KINDS = Object.freeze([
    "wall", "floor", "ceiling", "trim", "pipe", "door", "glass", "hazard",
    "grate", "panel", "crate", "barrel", "console", "fixture",
]);

/** 05 §4.5 effectMaterial keys. */
export const EFFECT_KEYS = Object.freeze([
    "projectile-pulse", "projectile-shotgun", "projectile-flamethrower",
    "acid", "fragment", "smoke", "glow", "spark",
]);

/**
 * @typedef {object} MaterialOverrides  installed by stream D; each may return null to fall back to the plain factory
 * @property {(kind: string, options: object) => THREE.Material|null} [surfaceMaterial]
 * @property {(type: string, variant: object) => object|null} [creatureMaterials]
 * @property {(key: string, factory: () => THREE.Material) => THREE.Material|null} [propMaterial]
 * @property {(key: string, options: object) => THREE.Material|null} [effectMaterial]
 */
let overrides = null;

/** Installs the v7 factories (null removes them). Called by render/visuals-install.js only. */
export function setMaterialOverrides(next) {
    overrides = next || null;
}

/** The currently installed overrides (null = plain factories). */
export function getMaterialOverrides() {
    return overrides;
}

/**
 * Plain MeshStandardMaterial with the v6 defaults (fallback of the factories).
 * @param {number} color
 * @param {object} [options] roughness, metalness, envMapIntensity, emissive,
 *   emissiveIntensity, map, roughnessMap, normalMap
 */
export function standardMaterial(color, options = {}) {
    const parameters = {
        color,
        roughness: options.roughness ?? 0.72,
        metalness: options.metalness ?? 0.48,
        envMapIntensity: options.envMapIntensity ?? 0.72,
        emissive: options.emissive ?? 0x000000,
        emissiveIntensity: options.emissiveIntensity ?? 0,
        map: options.map ?? null,
        roughnessMap: options.roughnessMap ?? null,
        normalMap: options.normalMap ?? null,
    };
    // Passing `normalScale: undefined` makes three.js warn for every material.
    if (options.normalMap) parameters.normalScale = new THREE.Vector2(0.45, 0.45);
    // Other keys are ignored.
    return new THREE.MeshStandardMaterial(parameters);
}

/**
 * Station surface material (05 §4.5): the shared v7 material of the kind (materials-v7.js).
 * Without overrides (unit tests) a plain material: trim with VISUALS.materials.trim, other
 * kinds the accent colour.
 * @param {string} kind SurfaceKind
 * @param {{ roomKind?: string, repeatX?: number, repeatY?: number, accent?: number,
 *   emissive?: number, emissiveIntensity?: number, tags?: string[] }} [options]
 * @returns {THREE.Material}
 */
export function surfaceMaterial(kind, options = {}) {
    const custom = overrides?.surfaceMaterial?.(kind, options);
    if (custom) return custom;
    const { accent, emissive, emissiveIntensity } = options;
    if (kind === "trim") {
        return standardMaterial(accent, {
            emissive: emissive ?? accent,
            emissiveIntensity: emissiveIntensity ?? 0,
            ...VISUALS.materials.trim,
        });
    }
    return standardMaterial(accent ?? 0xffffff, { emissive, emissiveIntensity });
}

/**
 * Creature materials (05 §4.5): the shared v7 set (materials-v7.js); without overrides plain materials.
 * @param {string} type ENEMY_TYPES key
 * @param {{ elite: boolean, boss: boolean, color: number, ranged?: boolean }} variant
 *   ranged defaults to ENEMY_TYPES[type].ranged (acid sac)
 * @returns {{ shell: THREE.Material, dark: THREE.Material, eye: THREE.Material, sac?: THREE.Material }}
 *   plain fallback: new materials per call
 */
export function creatureMaterials(type, variant) {
    const custom = overrides?.creatureMaterials?.(type, variant);
    if (custom) return custom;
    const { elite = false, boss = false, color } = variant;
    const shell = new THREE.MeshPhysicalMaterial({
        color,
        ...VISUALS.materials.alien,
        emissive: color,
        emissiveIntensity: boss ? 0.42 : (elite ? 0.28 : 0.12),
    });
    const dark = new THREE.MeshPhysicalMaterial({
        color: 0x080c0f,
        roughness: 0.24,
        metalness: 0.12,
        clearcoat: 0.72,
        clearcoatRoughness: 0.2,
    });
    const eyeColor = creatureEyeColor(variant);
    const eye = new THREE.MeshStandardMaterial({
        color: eyeColor,
        emissive: eyeColor,
        emissiveIntensity: VISUALS.emissive.eyeIntensity,
        roughness: 0.15,
        toneMapped: true,
    });
    const materials = { shell, dark, eye };
    if (variant.ranged ?? ENEMY_TYPES[type]?.ranged) {
        materials.sac = new THREE.MeshStandardMaterial({
            color: 0xb7e83b,
            emissive: 0x5b8f00,
            emissiveIntensity: 0.7,
        });
    }
    return materials;
}

/** Eye colour of the plain creature materials. */
function creatureEyeColor(variant) {
    return variant.boss ? 0xff243d : 0xa5ff46;
}

/**
 * Prop material (05 §4.5) for systems, barrels, pickups and the player's weapon.
 * factory() (new material per call, disposed with the object) unless the v7 override
 * shares the key (materials-v7.js allowlist).
 * @param {string} key stable name, e.g. "barrel-shell", "pickup-cross:weapon"
 * @param {() => THREE.Material} factory the caller's own parameters
 */
export function propMaterial(key, factory) {
    const custom = overrides?.propMaterial?.(key, factory);
    if (custom) return custom;
    return factory();
}

function projectileMaterial(type) {
    const definition = WEAPONS[type];
    return getVisuals().getMaterial(`projectile-mat-${type}`, () => new THREE.MeshStandardMaterial({
        color: definition.color,
        emissive: definition.color,
        emissiveIntensity: VISUALS.emissive.projectileIntensity,
        roughness: 0.12,
        transparent: type === "flamethrower",
        opacity: type === "flamethrower" ? 0.78 : 1,
        toneMapped: true,
    }));
}

/**
 * Effect material (05 §4.5).
 * - projectile-*: shared per weapon (getVisuals().getMaterial("projectile-mat-<type>"), as Player._projectileMaterial)
 * - acid: shared ("acid-projectile", the acid projectiles of stream C)
 * - fragment: new per burst; options { color, large }
 * - glow / smoke: new SpriteMaterial like createGlowSprite / createSmokeSprite; options { color, opacity }
 * - spark: new additive PointsMaterial like the particle bursts; options { color, size }
 * @param {string} key EFFECT_KEYS
 * @param {object} [options]
 */
export function effectMaterial(key, options = {}) {
    const custom = overrides?.effectMaterial?.(key, options);
    if (custom) return custom;
    switch (key) {
        case "projectile-pulse":
            return projectileMaterial("pulse");
        case "projectile-shotgun":
            return projectileMaterial("shotgun");
        case "projectile-flamethrower":
            return projectileMaterial("flamethrower");
        case "acid":
            return getVisuals().getMaterial("acid-projectile", () => new THREE.MeshStandardMaterial({
                color: 0xd8ff62,
                emissive: 0x79ff19,
                emissiveIntensity: VISUALS.emissive.projectileIntensity,
                roughness: 0.18,
                toneMapped: true,
            }));
        case "fragment": {
            const { color, large = false } = options;
            return new THREE.MeshPhysicalMaterial({
                color,
                emissive: color,
                emissiveIntensity: large ? 2.6 : 1.5,
                ...VISUALS.materials.alien,
            });
        }
        case "glow":
            return new THREE.SpriteMaterial({
                map: getVisuals().textures.getRadialSprite("glow"),
                color: options.color ?? 0xffffff,
                opacity: options.opacity ?? 1,
                transparent: true,
                blending: THREE.AdditiveBlending,
                depthWrite: false,
                toneMapped: false,
            });
        case "smoke":
            return new THREE.SpriteMaterial({
                map: getVisuals().textures.getRadialSprite("smoke"),
                color: options.color ?? 0x89979d,
                opacity: options.opacity ?? 0.45,
                transparent: true,
                depthWrite: false,
            });
        case "spark":
            return new THREE.PointsMaterial({
                map: getVisuals().textures.getRadialSprite("glow"),
                color: options.color ?? 0xffffff,
                size: options.size ?? 0.1,
                transparent: true,
                opacity: 1,
                depthWrite: false,
                blending: THREE.AdditiveBlending,
                toneMapped: false,
            });
        default:
            throw new RangeError(`Unknown effect material "${key}"`);
    }
}
