// [C] Creature material sets (doc 03, 13.2; doc 05, 4.5). One shared set per
// (type, variant): the rigs swap mesh.material between its members for the hit
// flash, burning and the charged glow; nothing is cloned per enemy and no property
// of a shared material changes at run time.
//
// With visuals:v7 stream D's creatureMaterials() already returns a shared, frozen
// set with every variant (shell, dark/flesh, eye/glow, glowCharged, shellHit/hit,
// shellBurn/burnt, plate, sac). The legacy factory returns new, unshared materials
// without the variants; for it this module caches one set per variant and derives
// the missing members once (the same program as the base material, so switching
// never compiles a shader).
import * as THREE from "three";
import { ENEMY_TYPES } from "../../config.js";
import { creatureMaterials, getMaterialOverrides } from "../../render/materials.js";

const cache = new Map();

function markShared(material) {
    if (material?.userData) material.userData.sharedVisual = true;
    return material;
}

function derive(base, name, apply) {
    const material = base.clone();
    material.name = name;
    apply(material);
    return markShared(material);
}

/** Legacy elite tint (EnemyManager.spawn): lerp to gold by 0.35. */
export function eliteTint(color) {
    return new THREE.Color(color).lerp(new THREE.Color(0xffe066), 0.35).getHex();
}

/**
 * Completes a legacy set: vertex colours on the chitin, shared derived variants.
 * Mutating these materials is safe: the legacy factory created them for this call only.
 */
function completeLegacy(raw, key) {
    const shell = markShared(raw.shell);
    shell.vertexColors = true;
    // The vertex paint carries the plates, joints and belly: a flat emissive tint would
    // wash it out, so the legacy chitin glows less on the rigs (the glow parts carry it).
    shell.emissiveIntensity *= 0.3;
    shell.name = `${key}:shell`;
    const flesh = markShared(raw.dark);
    flesh.vertexColors = true;
    flesh.color.setHex(0xffffff);
    flesh.name = `${key}:flesh`;
    const glow = markShared(raw.eye);
    glow.name = `${key}:glow`;
    const hit = derive(shell, `${key}:hit`, (material) => {
        material.emissive.setHex(0xd9ffd0);
        material.emissiveIntensity = 2.5;
    });
    const burnt = derive(shell, `${key}:burnt`, (material) => {
        material.color.multiply(new THREE.Color(0x1a1210));
        material.emissive.setHex(0xff5a1a);
        material.emissiveIntensity = 0.6;
    });
    const glowCharged = derive(glow, `${key}:glow-charged`, (material) => {
        material.emissiveIntensity = glow.emissiveIntensity * 2.5;
    });
    const plate = markShared(new THREE.MeshStandardMaterial({ color: 0x5d666e, metalness: 0.8, roughness: 0.45 }));
    plate.name = `${key}:plate`;
    const set = { shell, flesh, dark: flesh, glow, eye: glow, glowCharged, hit, burnt, plate };
    if (raw.sac) {
        set.sac = markShared(raw.sac);
        set.sac.name = `${key}:sac`;
        set.sac.emissiveIntensity *= SAC_EMISSION_SCALE;
    }
    return Object.freeze(set);
}

const wrapped = new WeakMap();

/**
 * Emission of the acid sac on the rigs (doc 03, 13.2: the look of the creature materials
 * is C's call). The sac is a large translucent abdomen, not a gland: at full emission it
 * reads as a light bulb under bloom. Both factories get the same scale (C2 visual review).
 */
export const SAC_EMISSION_SCALE = 0.35;

/**
 * The sac of a set with C's emission, one shared clone per source material (same
 * parameters otherwise, so the same program as the source; prewarm specimens include it).
 */
const tonedSacs = new WeakMap();
function tonedSac(source, name) {
    if (!source) return null;
    let sac = tonedSacs.get(source);
    if (!sac) {
        sac = source.clone();
        sac.name = name;
        sac.emissiveIntensity = source.emissiveIntensity * SAC_EMISSION_SCALE;
        markShared(sac);
        tonedSacs.set(source, sac);
    }
    return sac;
}

/** View of D's v7 set with the names the rig uses (D caches the set per variant). */
function wrapV7(raw) {
    let set = wrapped.get(raw);
    if (!set) {
        set = Object.freeze({
            shell: raw.shell,
            flesh: raw.flesh ?? raw.dark,
            glow: raw.glow ?? raw.eye,
            glowCharged: raw.glowCharged ?? raw.glow ?? raw.eye,
            hit: raw.hit ?? raw.shellHit,
            burnt: raw.burnt ?? raw.shellBurn ?? raw.shell,
            plate: raw.plate ?? raw.shell,
            sac: tonedSac(raw.sac, `${raw.sac?.name || "creature"}:c-sac`) ?? raw.glow ?? raw.eye,
            v7: true,
        });
        wrapped.set(raw, set);
    }
    return set;
}

/**
 * Shared material set of a creature variant.
 * @param {string} type ENEMY_TYPES key
 * @param {object} variant { elite, boss?, ranged? }
 * @param {Function|null} [factory] creatureMaterials stand-in (tests pass a stub)
 */
export function getCreatureMaterialSet(type, variant = {}, factory = null) {
    const definition = ENEMY_TYPES[type] ?? {};
    const elite = Boolean(variant.elite);
    const boss = Boolean(variant.boss ?? definition.boss);
    const ranged = Boolean(variant.ranged ?? definition.ranged);
    const color = definition.color ?? 0x7f9a6a;
    const make = factory ?? creatureMaterials;
    const key = `${type}|${elite ? 1 : 0}|${boss ? 1 : 0}|${ranged ? 1 : 0}`;
    const legacy = factory === null && !getMaterialOverrides()?.creatureMaterials;
    if (legacy && cache.has(key)) return cache.get(key);
    const raw = make(type, { elite, boss, ranged, color, vertexColors: true });
    // D's v7 sets are shared and complete: use them as they are.
    if (raw.shellHit || raw.hit) return wrapV7(raw);
    const cacheKey = factory === null ? key : null;
    if (cacheKey && cache.has(cacheKey)) {
        disposeUnused(raw);
        return cache.get(cacheKey);
    }
    // Legacy look: elites keep the gold-tinted chitin of the legacy spawn.
    let source = raw;
    if (elite) {
        disposeUnused(raw);
        source = make(type, { elite, boss, ranged, color: eliteTint(color), vertexColors: true });
    }
    const set = completeLegacy(source, `creature:${key}`);
    if (cacheKey) cache.set(cacheKey, set);
    return set;
}

function disposeUnused(raw) {
    Object.values(raw).forEach((material) => material?.dispose?.());
}

/** Every material of a set (for prewarm specimens and stats), without duplicates. */
export function materialsOfSet(set) {
    return [...new Set([set.shell, set.flesh, set.glow, set.glowCharged, set.hit, set.burnt, set.plate, set.sac].filter(Boolean))];
}

/** Test hook: forget the legacy cache (unit tests switch factories). */
export function clearCreatureMaterialCache() {
    cache.clear();
}
