// [B] World provider v7 (02 §12, 05 §3.4 providers.world): generator → WorldData →
// 3D build (structure, dressing, props, signs, backdrop) → doors → room visibility.
// Loaded only by world/install.js (dynamic import()).
//
// Materials come only from stream D's facade render/materials.js (05 §4.5):
// surfaceMaterial(kind, options) and propMaterial(key, factory). With the v7 look
// installed (getMaterialOverrides().version === "v7") surfaces are shared, tile by
// metres and are never disposed here; with the legacy look every key gets one
// material per sector (legacy repeat over metric UVs, neutral colours instead of
// the sector accent) that is disposed with the sector.
import * as THREE from "three";
import { FEATURES, LOOK, SPAWN_SAFE_RADIUS } from "../config.js";
import { getMaterialOverrides, propMaterial, surfaceMaterial } from "../render/materials.js";
import { disposeObject3D } from "../visual-utils.js";
import { buildBackdrop } from "./build/backdrop.js";
import { buildDressing } from "./build/dressing.js";
import { buildProps } from "./build/props.js";
import { buildSignage, createDirectionBoards } from "./build/signage.js";
import { renderClusters } from "./build/render-clusters.js";
import { buildStructure, STRUCTURE_KEYS } from "./build/structure.js";
import { WriterSet } from "./build/geometry-writer.js";
import { attachWorldRuntime } from "./contract.js";
import { createDoorRuntime, createVentHooks } from "./doors.js";
import { generateStation } from "./generator/index.js";
import { planToWorld } from "./plan-to-world.js";
import { createRoomVisibility } from "./visibility.js";

const now = () => globalThis.performance?.now?.() ?? Date.now();
const sumValues = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);

/** Surface kind of a material key (mesh.userData.surface). */
export function surfaceOfKey(key) {
    if (key.startsWith("wall|")) return "wall";
    if (key.startsWith("fixture:")) return "fixture";
    if (key === "sign") return "panel";
    return key;
}

/** Emissive intensity of a fixture colour (bright reactor lenses; foliage and screens have own keys, VIS-9). */
const FIXTURE_INTENSITY = Object.freeze({
    "ff4030": 2.2, // reactor
});

/**
 * Legacy look of the prop keys that stream D serves as own surfaces in the v7 look (R4):
 * leaves as a dark green non-emissive trim, displays and cryo hoods as dim fixtures.
 */
const LEGACY_PROP_KEYS = Object.freeze({
    foliage: { kind: "trim", accent: 0x2f4a2a },
    screen: { kind: "fixture", accent: 0x5fc8ff, emissiveIntensity: 0.35 },
    screenWarm: { kind: "fixture", accent: 0xffc27a, emissiveIntensity: 0.35 },
    cryoGlass: { kind: "glass" },
});

// Legacy look: neutral colours for plain kinds (the legacy branch colours them with `accent`).
const LEGACY_PLAIN = Object.freeze({
    trim: 0x3b454c,
    pipe: 0x7f898f,
    console: 0x2b3338,
    panel: 0x8b959b,
    door: 0x5b666d,
});
const LEGACY_REPEAT = Object.freeze({ floor: 0.5, grate: 0.5, ceiling: 0.5, wall: 0.5, crate: 1, hazard: 1 });

/**
 * Key prefix of the door leaf materials ("leaf:door", "leaf:hazard"): the same surface as
 * the static key, but a material object of its own. three.js switches the program of a
 * material drawn both as an InstancedMesh (door leaves) and as a plain Mesh (frames, lift
 * doors) on every such draw (getProgram + getParameters per frame, ~0.4 MB/s, B6).
 */
export const LEAF_PREFIX = "leaf:";

/**
 * Material resolver of one sector: one material per key.
 * @param {{ accent?: number, v7Look?: boolean, factory?: (key: string) => THREE.Material|null }} options
 *   `factory` (tests) replaces both looks
 */
export function createSectorMaterials({ accent = 0x39ffc8, v7Look = false, factory = null } = {}) {
    const cache = new Map();
    const textures = { sign: null };

    function legacyMaterial(key) {
        // The legacy facade makes a new material on every call: same look, own object.
        if (key.startsWith(LEAF_PREFIX)) return legacyMaterial(key.slice(LEAF_PREFIX.length));
        if (key.startsWith("fixture:")) {
            const color = parseInt(key.slice(8), 16);
            return surfaceMaterial("fixture", { accent: color, emissive: color, emissiveIntensity: FIXTURE_INTENSITY[key.slice(8)] ?? 1.4 });
        }
        const prop = LEGACY_PROP_KEYS[key];
        if (prop?.kind === "glass") return glassFallback();
        if (prop?.kind === "fixture") return surfaceMaterial("fixture", { accent: prop.accent, emissive: prop.accent, emissiveIntensity: prop.emissiveIntensity });
        if (prop) return surfaceMaterial(prop.kind, { accent: prop.accent });
        if (key.startsWith("wall|")) {
            return surfaceMaterial("wall", { accent, repeatX: LEGACY_REPEAT.wall, repeatY: LEGACY_REPEAT.wall, tags: [`band:${key.slice(5)}`] });
        }
        if (key === "grate") return surfaceMaterial("floor", { accent, repeatX: LEGACY_REPEAT.grate, repeatY: LEGACY_REPEAT.grate });
        if (LEGACY_REPEAT[key]) return surfaceMaterial(key, { accent, repeatX: LEGACY_REPEAT[key], repeatY: LEGACY_REPEAT[key] });
        if (LEGACY_PLAIN[key] !== undefined) return surfaceMaterial(key, { accent: LEGACY_PLAIN[key] });
        if (key === "glass") return glassFallback();
        return surfaceMaterial("trim", { accent: LEGACY_PLAIN.trim });
    }

    function v7Material(key) {
        // A separate shared material of D (cache key kind|band|roomKind), same program.
        if (key.startsWith(LEAF_PREFIX)) return surfaceMaterial(key.slice(LEAF_PREFIX.length), { roomKind: "door-leaf" });
        if (key.startsWith("fixture:")) {
            const color = parseInt(key.slice(8), 16);
            return surfaceMaterial("fixture", { emissive: color, emissiveIntensity: FIXTURE_INTENSITY[key.slice(8)] ?? 1.4 });
        }
        if (key.startsWith("wall|")) return surfaceMaterial("wall", { tags: [`band:${key.slice(5)}`] });
        return surfaceMaterial(key, {});
    }

    function glassFallback() {
        return propMaterial("world-glass", () => new THREE.MeshStandardMaterial({
            color: 0x9fc6d6,
            roughness: 0.08,
            metalness: 0.1,
            transparent: true,
            opacity: 0.2,
            depthWrite: false,
        }));
    }

    function special(key) {
        if (key === "sign") {
            const map = textures.sign;
            return propMaterial("world-signs", () => new THREE.MeshStandardMaterial({
                map,
                emissiveMap: map,
                emissive: 0xffffff,
                emissiveIntensity: 0.7,
                roughness: 0.55,
                metalness: 0.1,
            }));
        }
        if (key === "status") {
            return propMaterial("world-door-status", () => new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
        }
        return null;
    }

    return {
        v7Look,
        textures,
        get(key) {
            let material = cache.get(key);
            if (material) return material;
            material = (factory && factory(key)) || special(key) || (v7Look ? v7Material(key) : legacyMaterial(key));
            cache.set(key, material);
            return material;
        },
        materials: () => [...cache.values()],
        dispose() {
            cache.forEach((material) => {
                if (!material.userData?.sharedVisual) material.dispose();
            });
            cache.clear();
        },
    };
}

/** Generator options from the sector configuration (as tests/unit/world-helpers.js#optionsFor). */
export function generatorOptions(config) {
    const index = config.number - 1;
    return {
        survivors: FEATURES.survivors.countByLevel[index] ?? 0,
        airlock: Boolean(config.airlock),
        oxygenZone: Boolean(config.oxygenZone),
        enemies: sumValues(config.enemies) + sumValues(config.elite),
        barrels: FEATURES.barrels.countByLevel[index] ?? 0,
        pickups: config.pickups ?? 0,
        ammoPickups: (config.ammoPickups ?? []).length,
        spawnSafeRadius: SPAWN_SAFE_RADIUS,
    };
}

/** Bake/mesh cell of a quality (LOOK[q].meshCell of stream D, 04 §7.5). */
export function meshCellFor(quality) {
    return LOOK?.[quality]?.meshCell ?? (quality === "low" ? 2 : 1);
}

/**
 * Surfaces that receive but never cast shadows (01 §6.1: floor and ceiling do not cast;
 * displays sit flush on their consoles).
 */
const NO_SHADOW_CAST = new Set(["floor", "grate", "ceiling", "screen", "screenWarm"]);
/** See-through surfaces: no shadows, drawn after the opaque ones (window glass, cryo pod hoods). */
const GLASS_KEYS = new Set(["glass", "cryoGlass"]);

function makeMesh(writer, material, key, roomId, roomIds = null) {
    const geometry = writer.toGeometry();
    const mesh = new THREE.Mesh(geometry, material);
    const surface = surfaceOfKey(key);
    const glass = GLASS_KEYS.has(key);
    mesh.name = `${roomId}:${key}`;
    mesh.userData = { surface, roomId, bake: !(key.startsWith("fixture:") || glass || key === "sign"), materialKey: key };
    if (roomIds) mesh.userData.roomIds = roomIds;
    const lit = surface !== "fixture" && !glass && key !== "sign";
    mesh.castShadow = lit && !NO_SHADOW_CAST.has(key);
    mesh.receiveShadow = lit;
    if (glass) mesh.renderOrder = 2;
    // Static geometry (01 §6.1): matrices are computed once, after the group is placed.
    mesh.matrixAutoUpdate = false;
    return mesh;
}

/**
 * Freezes a static group and its meshes (01 §6.1): matrices are computed once here.
 * three.js r185 still walks the children every frame (the scene forces the update),
 * but frozen nodes skip the matrix products.
 */
function freezeStatic(group) {
    group.matrixAutoUpdate = false;
    group.updateMatrix();
    group.updateMatrixWorld(true);
    group.matrixWorldAutoUpdate = false;
    for (const child of group.children) child.matrixWorldAutoUpdate = false;
}

/**
 * 3D build of a generated plan (no doors runtime, no visibility): Node-testable.
 *
 * Render groups (B6): every room is a group of its own (`zone-<index>`); neighbouring
 * corridor and junction zones form render clusters (build/render-clusters.js) that share
 * one mesh per material (`zone-<i>+<j>+…`). Door passages go into the zones on their
 * sides (no door groups). zoneGroups[i] is the render group of zone i (shared by the
 * members of a cluster).
 * @param {object} plan StationPlan
 * @param {object} world WorldData v7 from planToWorld(plan)
 * @param {{ materials: ReturnType<typeof createSectorMaterials>, meshCell?: number, accent?: number,
 *           createTexture?: (canvas: object) => THREE.Texture, clusters?: object|false }} options
 *   clusters: rules for renderClusters, false = one group per zone
 */
export function buildStationMeshes(plan, world, options) {
    const { materials } = options;
    const meshCell = options.meshCell ?? 1;
    const root = new THREE.Group();
    root.name = `station-v7-S${plan.sector}`;
    const cluster = options.clusters === false
        ? { clusterOf: Int32Array.from(plan.rooms, (zone, index) => index), clusters: plan.rooms.map((zone, index) => [index]) }
        : renderClusters(plan.rooms, plan.doors, options.clusters ?? {});
    const clusterSets = cluster.clusters.map(() => new WriterSet());
    const structure = buildStructure(plan, { meshCell, sets: plan.rooms.map((zone, index) => clusterSets[cluster.clusterOf[index]]) });
    const sets = structure.zones;
    buildDressing(plan, sets, structure.runs, { accent: options.accent, legacyLenses: !materials.v7Look });
    const props = buildProps(plan, sets);
    const signage = buildSignage(plan, sets, { createTexture: options.createTexture });
    materials.textures.sign = signage.texture;

    const zoneGroups = new Array(sets.length).fill(null);
    const renderGroups = [];
    const staticMeshes = [];
    const signMeshes = new Map(); // zone index → mesh of the "sign" material (direction boards, B4)
    const stats = {
        zones: sets.length,
        renderGroups: cluster.clusters.length,
        clusteredZones: 0,
        structureTriangles: 0,
        detailTriangles: 0,
        doorTriangles: structure.doorTriangles,
        meshes: 0,
        maxStructureMeshesPerZone: 0,
        maxMeshesPerGroup: 0,
        maxMeshesPerRoom: 0,
        props: props.props,
        signs: signage.signs,
        windows: structure.windows,
    };
    cluster.clusters.forEach((members, clusterIndex) => {
        const set = clusterSets[clusterIndex];
        const room = world.rooms[members[0]];
        const roomIds = members.length > 1 ? Object.freeze(members.map((index) => world.rooms[index].id)) : null;
        const group = new THREE.Group();
        group.name = `zone-${members.join("+")}`;
        group.userData.roomId = room.id;
        if (roomIds) group.userData.roomIds = roomIds;
        let structureMeshes = 0;
        for (const [key, writer] of set.entries()) {
            const mesh = makeMesh(writer, materials.get(key), key, room.id, roomIds);
            group.add(mesh);
            staticMeshes.push(mesh);
            if (key === "sign") members.forEach((index) => signMeshes.set(index, mesh));
            if (STRUCTURE_KEYS.includes(key)) {
                structureMeshes += 1;
                stats.structureTriangles += writer.triangleCount;
            } else {
                stats.detailTriangles += writer.triangleCount;
            }
        }
        stats.maxStructureMeshesPerZone = Math.max(stats.maxStructureMeshesPerZone, structureMeshes);
        stats.maxMeshesPerGroup = Math.max(stats.maxMeshesPerGroup, group.children.length);
        if (members.length === 1 && room.zone === "room") stats.maxMeshesPerRoom = Math.max(stats.maxMeshesPerRoom, group.children.length);
        if (members.length > 1) stats.clusteredZones += members.length;
        stats.meshes += group.children.length;
        root.add(group);
        freezeStatic(group);
        renderGroups.push(group);
        members.forEach((index) => {
            zoneGroups[index] = group;
        });
    });
    // Door passages are part of the zone meshes (B6): reported apart from the details.
    stats.detailTriangles -= stats.doorTriangles;
    const geometries = staticMeshes.map((mesh) => mesh.geometry);
    const directionBoards = createDirectionBoards(
        signage.boards,
        (zoneIndex) => signMeshes.get(zoneIndex)?.geometry.attributes.uv ?? null,
    );
    return {
        root,
        zoneGroups,
        renderGroups,
        clusters: cluster,
        staticMeshes,
        geometries,
        floorCoverage: structure.floorCoverage,
        signTexture: signage.texture,
        directionBoards,
        stats,
        dispose() {
            disposeObject3D(root);
            signage.texture?.dispose?.();
        },
    };
}

/** CanvasTexture for the sign atlas (sRGB, mipmaps). */
function canvasTexture(canvas) {
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    return texture;
}

/**
 * providers.world (installed by world/install.js).
 * @param {object} ctx GameContext (scene, camera, noise, flags)
 * @param {object} config LEVEL_CONFIGS[i]
 * @param {number} seed level seed
 * @param {{ quality?: string, materialFactory?: (key: string) => THREE.Material|null }} [options]
 * @returns {object} WorldData v7 with runtime, worldHooks, visibility and staticMeshes
 */
export function buildWorldV7(ctx, config, seed, options = {}) {
    const quality = options.quality ?? "high";
    const strict = Boolean(ctx.flags?.test || ctx.flags?.debug);
    const t0 = now();
    const plan = generateStation(config.layout, config.number, seed, { ...generatorOptions(config), throwOnFailure: strict });
    const genMs = now() - t0;
    if (!plan.validation.ok) {
        console.error(`[ORION-9] v7 station S${config.number} seed ${seed} failed validation`, plan.validation.errors);
    }
    const t1 = now();
    const world = planToWorld(plan, config, { vec3: (x, y, z) => new THREE.Vector3(x, y, z), genMs });
    const v7Look = getMaterialOverrides()?.version === "v7";
    const materials = createSectorMaterials({ accent: config.accent, v7Look, factory: options.materialFactory ?? null });
    const built = buildStationMeshes(plan, world, {
        materials,
        meshCell: meshCellFor(quality),
        accent: config.accent,
        createTexture: canvasTexture,
    });
    const doors = createDoorRuntime(world, {
        materials: {
            door: materials.get(`${LEAF_PREFIX}door`),
            blast: materials.get(`${LEAF_PREFIX}hazard`),
            status: materials.get("status"),
        },
        noise: ctx.noise ?? null,
    });
    built.root.add(doors.group);
    const backdrop = buildBackdrop({ sector: config.number, seed, quality });
    built.root.add(backdrop.group);
    const visibility = createRoomVisibility(world, {
        zoneGroups: built.zoneGroups,
        isDoorOpen: (index) => doors.isVisuallyOpen(index),
        backdrop: backdrop.group,
        alwaysVisibleMeshes: doors.meshes.length + backdrop.group.children.length,
    });
    ctx.scene?.add(built.root);
    world.buildMs = now() - t1;
    world.staticMeshes = built.staticMeshes;
    world.worldHooks = { doors: doors.hooks, vents: createVentHooks() };
    world.visibility = visibility;
    let disposed = false;
    return attachWorldRuntime(world, {
        update: null,
        doors,
        visibility,
        /** Junction direction boards: setTarget("terminal" | "arena" | "escape") (objective flow, B4). */
        signs: built.directionBoards,
        floorCoverage: built.floorCoverage,
        stats: { ...built.stats, doors: doors.animatedCount, genMs, buildMs: world.buildMs },
        root: built.root,
        dispose() {
            if (disposed) return;
            disposed = true;
            doors.dispose();
            built.dispose();
            backdrop.textures.forEach((texture) => texture.dispose());
            materials.dispose();
            world.staticMeshes = [];
        },
    });
}

/**
 * Prewarm specimens of stream B (05 §4.6): door leaves (all variants) and status
 * lights, glass, the sign material and the prop materials that are not in every sector.
 * @param {object} ctx GameContext
 */
export function createWorldWarmupSpecimen(ctx) {
    void ctx;
    const v7Look = getMaterialOverrides()?.version === "v7";
    const materials = createSectorMaterials({ v7Look });
    // The sign material is built with the sector's atlas (map + emissiveMap): a 1 × 1
    // stand-in gives the same program.
    const atlas = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    atlas.colorSpace = THREE.SRGBColorSpace;
    atlas.needsUpdate = true;
    materials.textures.sign = atlas;
    const group = new THREE.Group();
    group.name = "world-v7-specimens";
    const geometry = new THREE.BoxGeometry(0.2, 0.2, 0.2);
    const keys = [
        "floor", "grate", "ceiling", "wall|lower", "wall|mid", "wall|upper", "trim", "pipe", "console", "panel",
        "crate", "hazard", "door", "glass", "sign", "fixture:e8f0ff", "fixture:5fc8ff",
        "fixture:ff4030", "fixture:8ff3ff", "foliage", "screen", "screenWarm", "cryoGlass", "rubber",
    ];
    keys.forEach((key, index) => {
        const mesh = new THREE.Mesh(geometry, materials.get(key));
        mesh.position.set((index % 6) * 0.25, Math.floor(index / 6) * 0.25, 0);
        mesh.name = `world-specimen:${key}`;
        group.add(mesh);
    });
    // Door leaves (standard and blast, own "leaf:" materials) and status lights are
    // InstancedMesh in the game (world/doors.js): leaves without, status lights with instance colours.
    [[`${LEAF_PREFIX}door`, false], [`${LEAF_PREFIX}hazard`, false], ["status", true]].forEach(([key, colored], index) => {
        const instanced = new THREE.InstancedMesh(geometry, materials.get(key), 2);
        if (colored) instanced.setColorAt(0, new THREE.Color(0xff2a2a));
        instanced.position.set(index * 0.25, -0.25, 0);
        instanced.name = `world-specimen:instanced-${key}`;
        group.add(instanced);
    });
    return group;
}
