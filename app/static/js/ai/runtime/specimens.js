// [C] Prewarm specimens of the v7 enemies (doc 03, 16.5; doc 05, 4.6): for every type
// and variant {normal, elite} (boss types are their own boss variant) one SkinnedMesh
// per member of the shared material set (shell, flesh, glow, glowCharged, hit, burnt,
// plate/sac), the main one casting a shadow on high; plus the acid projectile and a
// gib. Real production geometry (LOD 2) and materials, no lights, no pool bindings.
// All specimens share one identity skeleton: the bone count is not part of a program key
// (bones live in a texture), so one skeleton compiles the same programs as the game's.
// C3: the swarm is an InstancedMesh (shell, hit, burnt per variant; no shadow, see
// SwarmBody.setShadow) and the acid puddle is a flat disc with the acid material.
import * as THREE from "three";
import { ENEMY_TYPES } from "../../config.js";
import { effectMaterial } from "../../render/materials.js";
import { createGlowSprite, getVisuals } from "../../visual-utils.js";
import { buildAllCreatureTemplates, isInstancedType } from "../models/catalog.js";
import { swarmMiteGeometry } from "../models/creatures/swarm.js";
import { createPuddleMesh } from "./combat.js";
import { getCreatureMaterialSet } from "../models/creature-materials.js";
import { templateGeometry } from "../models/rig.js";

const IDENTITY = new THREE.Matrix4();

function specimenQuality(ctx) {
    return ctx?.rendering?.quality === "low" ? "low" : "high";
}

/**
 * @param {object} ctx GameContext (rendering.quality decides the shadow specimens)
 * @returns {THREE.Group}
 */
export function createEnemySpecimens(ctx) {
    const quality = specimenQuality(ctx);
    const group = new THREE.Group();
    group.name = "enemy-v7-specimens";
    // LOD 0 comes with every template; LOD 1 (tier T1) is built here as well, during the
    // loading prewarm, so the first tier switch in combat never builds geometry.
    const templates = buildAllCreatureTemplates({ lods: [1, 2] });
    const boneCount = templates.reduce((max, template) => Math.max(max, template.bones.length), 1);
    const bones = [];
    for (let i = 0; i < boneCount; i += 1) {
        const bone = new THREE.Bone();
        group.add(bone);
        bones.push(bone);
    }
    const skeleton = new THREE.Skeleton(bones, bones.map(() => new THREE.Matrix4()));
    let index = 0;
    templates.forEach((template) => {
        const definition = ENEMY_TYPES[template.type] ?? {};
        const set = getCreatureMaterialSet(template.type, { elite: template.elite, boss: Boolean(definition.boss), ranged: Boolean(definition.ranged) });
        const geometry = templateGeometry(template, 2);
        const glowGeometry = geometry.glow ?? geometry.shell;
        const extraGeometry = geometry.extra ?? geometry.shell;
        const entries = [
            [geometry.shell, set.shell, true],
            [geometry.shell, set.hit, false],
            [geometry.shell, set.burnt, false],
            [geometry.shell, set.flesh, false],
            [glowGeometry, set.glow, false],
            [glowGeometry, set.glowCharged, false],
        ];
        if (template.extraKind === "plate") entries.push([extraGeometry, set.plate, false]);
        if (template.extraKind === "sac") entries.push([extraGeometry, set.sac, false]);
        const seen = new Set();
        entries.forEach(([geo, material, main]) => {
            if (!geo || !material || seen.has(material)) return;
            seen.add(material);
            const mesh = new THREE.SkinnedMesh(geo, material);
            mesh.name = `specimen:${template.key}:${material.name || "material"}`;
            mesh.bind(skeleton, IDENTITY);
            mesh.frustumCulled = false;
            mesh.castShadow = main && quality === "high";
            mesh.position.set((index % 12) * 0.05, 0, Math.floor(index / 12) * 0.05);
            mesh.scale.setScalar(0.1);
            group.add(mesh);
            index += 1;
        });
    });
    // instanced swarm bodies: every variant's shell / hit / burnt on an InstancedMesh
    Object.keys(ENEMY_TYPES).filter(isInstancedType).forEach((type) => {
        const definition = ENEMY_TYPES[type];
        [false, true].forEach((elite) => {
            const set = getCreatureMaterialSet(type, { elite, boss: Boolean(definition.boss), ranged: Boolean(definition.ranged) });
            const geometry = swarmMiteGeometry(2, elite);
            const seen = new Set();
            [set.shell, set.hit, set.burnt].forEach((material) => {
                if (!material || seen.has(material)) return;
                seen.add(material);
                const mesh = new THREE.InstancedMesh(geometry, material, 2);
                mesh.name = `specimen:swarm${elite ? "-elite" : ""}:${material.name || "material"}`;
                mesh.setMatrixAt(0, IDENTITY);
                mesh.setMatrixAt(1, IDENTITY);
                mesh.frustumCulled = false;
                mesh.castShadow = false; // the swarm never casts a shadow (SwarmBody.setShadow)
                mesh.position.set((index % 12) * 0.05, 0, Math.floor(index / 12) * 0.05);
                mesh.scale.setScalar(0.1);
                group.add(mesh);
                index += 1;
            });
        });
    });
    // acid projectile (no light), the acid puddle and a gib fragment
    for (const boss of [false, true]) {
        const acid = new THREE.Mesh(
            getVisuals().getGeometry(`acid-${boss ? "boss" : "normal"}`, () => new THREE.SphereGeometry(boss ? 0.24 : 0.17, 7, 6)),
            effectMaterial("acid"),
        );
        acid.add(createGlowSprite(0x8dff1f, boss ? 1.2 : 0.8, 0.8));
        acid.scale.setScalar(0.2);
        group.add(acid);
    }
    const puddle = createPuddleMesh();
    puddle.scale.setScalar(0.2);
    group.add(puddle);
    const gib = new THREE.Mesh(
        getVisuals().getGeometry("gib-small", () => new THREE.TetrahedronGeometry(0.18)),
        effectMaterial("fragment", { color: 0xffffff, large: false }),
    );
    gib.scale.setScalar(0.2);
    group.add(gib);
    group.userData.skeleton = skeleton;
    return group;
}
