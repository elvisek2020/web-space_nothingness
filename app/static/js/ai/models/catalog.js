// [C] Creature model catalog (doc 03, 13.1–13.3): ENEMY_TYPES key → model factory and
// scale. Templates (skeleton + skinned geometry per LOD) are built once per (type,
// elite) and shared by every instance; createCreatureRig() makes one Rig with the
// shared material set of its variant.
import { ENEMY_TYPES } from "../../config.js";
import { createSwarmState } from "../swarm-sim.js";
import { getCreatureMaterialSet } from "./creature-materials.js";
import { counterTint } from "./geometry-kit.js";
import { createRigTemplate, Rig, templateDrawCalls, templateGeometry } from "./rig.js";
import { crawlerModel } from "./creatures/crawler.js";
import { dimmerModel } from "./creatures/dimmer.js";
import { eelModel } from "./creatures/eel.js";
import { hunterModel } from "./creatures/hunter.js";
import { queenModel } from "./creatures/queen.js";
import { ramModel } from "./creatures/ram.js";
import { shriekerModel } from "./creatures/shrieker.js";
import { spitterModel } from "./creatures/spitter.js";
import { stalkerModel } from "./creatures/stalker.js";
import { SwarmBody, swarmMiteGeometry, swarmModelInfo } from "./creatures/swarm.js";

/** Model of every enemy type: factory and scale (bosses reuse family rigs, doc 03 10.3). */
export const CREATURE_MODELS = Object.freeze({
    crawler: { family: "crawler", scale: 1, factory: () => crawlerModel() },
    CEILING_STALKER: { family: "stalker", scale: 1, factory: () => stalkerModel() },
    hunter: { family: "hunter", scale: 1, factory: () => hunterModel() },
    spitter: { family: "spitter", scale: 1, factory: () => spitterModel() },
    alpha: { family: "crawler", scale: 2.2, factory: () => crawlerModel({ legPairs: 4, crest: true, seed: 31 }) },
    motherStalker: { family: "stalker", scale: 1.8, factory: () => stalkerModel({ eggSac: true, seed: 71 }) },
    praetorian: { family: "hunter", scale: 1.6, factory: () => hunterModel({ shield: true, heavy: true, seed: 81 }) },
    mutant: { family: "spitter", scale: 1.8, factory: () => spitterModel({ sideSacs: true, seed: 91 }) },
    queen: { family: "queen", scale: 1, factory: () => queenModel() },
    // C3 (doc 03, 10.2): the swarm is an InstancedMesh body, not a rig
    swarm: { family: "swarm", scale: 1, instanced: true, factory: null },
    shrieker: { family: "shrieker", scale: 1, factory: () => shriekerModel() },
    ram: { family: "ram", scale: 1, factory: () => ramModel() },
    eel: { family: "eel", scale: 1, factory: () => eelModel() },
    dimmer: { family: "dimmer", scale: 1, factory: () => dimmerModel() },
});

/** Types drawn with a skinned rig (every type except the instanced swarm). */
export const RIG_TYPES = Object.freeze(Object.keys(CREATURE_MODELS).filter((type) => !CREATURE_MODELS[type].instanced));

/** true for types drawn as an instanced body (swarm). */
export function isInstancedType(type) {
    return Boolean(CREATURE_MODELS[type]?.instanced);
}

const templates = new Map();

/** Fallback type colour (creature-materials.js uses the same for unknown types). */
const DEFAULT_TYPE_COLOR = 0x7f9a6a;

/**
 * Vertex-colour multiplier of a type's shell (VIS-3, geometry-kit counterTint): caps the
 * luminance of bright types; the hint of the type colour comes from the shell material
 * (stream D desaturates it), so the multiplier is hue-neutral (COUNTER_TINT.strength 0).
 * ENEMY_TYPES colours stay (radar, HUD, glow).
 */
export function shellTintOf(type) {
    return counterTint(ENEMY_TYPES[type]?.color ?? DEFAULT_TYPE_COLOR);
}

function modelOf(type) {
    const model = CREATURE_MODELS[type];
    return model && !model.instanced ? model : CREATURE_MODELS.crawler;
}

/** Shared template of a type and variant (built on first use). */
export function getCreatureTemplate(type, elite = false) {
    const key = `${type}|${elite ? 1 : 0}`;
    let template = templates.get(key);
    if (!template) {
        const model = modelOf(type);
        template = createRigTemplate(`enemy-${type}${elite ? "-elite" : ""}`, model.factory(), { scale: model.scale, elite, shellTint: shellTintOf(type) });
        template.type = type;
        template.family = model.family;
        templates.set(key, template);
    }
    return template;
}

/** Builds every LOD of every type and variant (prewarm, tests). */
export function buildAllCreatureTemplates({ lods = [0, 1, 2] } = {}) {
    const out = [];
    Object.keys(ENEMY_TYPES).forEach((type) => {
        if (isInstancedType(type)) {
            [false, true].forEach((elite) => lods.concat(0).forEach((lod) => swarmMiteGeometry(lod, elite)));
            return;
        }
        [false, true].forEach((elite) => {
            const template = getCreatureTemplate(type, elite);
            lods.forEach((lod) => templateGeometry(template, lod));
            out.push(template);
        });
    });
    return out;
}

/**
 * A rig instance for an enemy.
 * @param {string} type ENEMY_TYPES key
 * @param {object} [options] { elite, quality, lod, rng, phase, runSpeed, materials, materialFactory }
 */
export function createCreatureRig(type, options = {}) {
    const elite = Boolean(options.elite);
    const definition = ENEMY_TYPES[type] ?? {};
    const materials = options.materials
        ?? getCreatureMaterialSet(type, { elite, boss: Boolean(definition.boss), ranged: Boolean(definition.ranged) }, options.materialFactory ?? null);
    if (isInstancedType(type)) {
        // swarm: the runtime passes its boids state (options.swarm), tests get a fresh one
        const sim = options.swarm ?? createSwarmState(swarmParams(definition), options.rng ?? (() => 0.5));
        return new SwarmBody(sim, materials, { elite, quality: options.quality, type });
    }
    const template = getCreatureTemplate(type, elite);
    return new Rig(template, materials, {
        quality: options.quality,
        lod: options.lod ?? 0,
        rng: options.rng,
        phase: options.phase,
        runSpeed: options.runSpeed ?? definition.speed ?? 4,
    });
}

/** Swarm parameters of a definition (boids + the nibble attack's bite numbers). */
export function swarmParams(definition) {
    const swarm = definition.swarm ?? ENEMY_TYPES.swarm.swarm;
    return { ...swarm, biteRange: 0.5, biteInterval: 0.6, maxBiters: 6, ...(definition.swarmBite ?? {}) };
}

/** Model facts for tests and the test API (vertices per LOD, draw calls, spheres). */
export function creatureModelInfo(type, elite = false) {
    if (isInstancedType(type)) return swarmModelInfo(swarmParams(ENEMY_TYPES[type] ?? {}), elite);
    const template = getCreatureTemplate(type, elite);
    [0, 1, 2].forEach((lod) => templateGeometry(template, lod));
    return {
        type,
        family: template.family,
        bones: template.bones.length,
        legs: template.legs.length,
        vertices: template.vertices.slice(),
        drawCalls: templateDrawCalls(template),
        spheres: template.spheres.map((sphere) => ({ name: sphere.name, radius: sphere.radius })),
        boundingRadius: template.boundingRadius,
        extraKind: template.extraKind,
    };
}
