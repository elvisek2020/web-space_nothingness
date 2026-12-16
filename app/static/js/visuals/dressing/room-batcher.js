// [D] Batching of the station dressing (04 §8.4): the kit plan is written per
// render group (stream B's zone groups, culled by world/visibility.js) and per
// material into MeshData buffers, then
//   - merged into B's mesh of the same group and material when there is one
//     (no extra draw call: the dressing rides on B's trim, pipe, hazard … meshes),
//   - otherwise added as a new mesh to the group (one per group and material).
// Every vertex of the dressing carries its kit instance; the meshes get
// userData.bakeInstances = { instanceOf, centers } for the bake (D7, 04 §6.2):
// B's own vertices are −1 (per-vertex visibility), dressing vertices use the
// visibility of their instance centre.
//
// dispose() restores B's original geometries and removes the new meshes, so a
// sector can be re-dressed (test API) and B's world dispose stays unchanged.
import * as THREE from "three";
import { AUTO_DEFAULTS, AUTO_SCREEN, buildKitItem, fixtureKey, kitDetail, runWorld } from "./kit-library.js";
import { MeshData } from "./mesh-data.js";

const MERGE_ATTRIBUTES = new Set(["position", "normal", "uv", "bakedIrradiance"]);

/** Material keys that never cast shadows or take the bake (emissive or flat on the floor). */
const NO_SHADOW = new Set(["label", "grate"]);
const NO_BAKE = new Set(["label"]);

function isFixture(key) {
    return key.startsWith("fixture:");
}

/** Surface kind of a dressing material key (mesh.userData.surface, as B's surfaceOfKey). */
export function surfaceOfDressingKey(key) {
    if (isFixture(key)) return "fixture";
    if (key === "label") return "panel";
    return key;
}

/**
 * Render group of every room from stream B's static meshes (zone groups and the
 * clusters of corridor zones, userData.roomId / roomIds).
 * @param {THREE.Mesh[]} staticMeshes
 * @returns {Map<string, THREE.Object3D>} room id → group
 */
export function renderGroupsByRoom(staticMeshes) {
    const groups = new Map();
    for (const mesh of staticMeshes ?? []) {
        const group = mesh?.parent;
        if (!group) continue;
        const ids = mesh.userData?.roomIds ?? group.userData?.roomIds ?? [mesh.userData?.roomId ?? group.userData?.roomId];
        for (const id of ids) if (id && !groups.has(id)) groups.set(id, group);
    }
    return groups;
}

/**
 * Writes the plan into buffers per (group, material key).
 * @param {object} options
 * @param {object[]} options.items        kit-placer items
 * @param {object[]} options.runs         wall runs (by item.run)
 * @param {(item: object) => object|null} options.groupOf  render group of an item (null: skipped)
 * @param {{ uv: (key: string) => number[]|null }|null} [options.atlas]
 * @param {{ segments: number, cableSides: number }} [options.detail]
 * @returns {Map<object, Map<string, MeshData>>}
 */
export function batchKitPlan({ items, runs, groupOf, atlas = null, detail = kitDetail("high") }) {
    const batches = new Map();
    let token = 0;
    let centre = [0, 0, 0];
    for (const item of items) {
        const group = groupOf(item);
        if (!group) continue;
        let sets = batches.get(group);
        if (!sets) {
            sets = new Map();
            batches.set(group, sets);
        }
        const writer = {
            atlas,
            detail,
            instance(x, y, z) {
                token += 1;
                centre = [x, y, z];
            },
            get(key) {
                let md = sets.get(key);
                if (!md) {
                    md = new MeshData(256);
                    md.token = -1;
                    sets.set(key, md);
                }
                if (md.token !== token) {
                    md.beginInstance(centre[0], centre[1], centre[2]);
                    md.token = token;
                }
                return md;
            },
        };
        // Default bake centre of the item (builders start their own instances for long parts).
        const run = item.run >= 0 ? runs[item.run] ?? null : null;
        token += 1;
        centre = run
            ? runWorld(run, (item.a0 + item.a1) / 2, (item.y0 + item.y1) / 2, Math.max(0.05, (item.d1 ?? 0.1) / 2))
            : [((item.x0 ?? 0) + (item.x1 ?? 0)) / 2, 0.05, ((item.z0 ?? 0) + (item.z1 ?? 0)) / 2];
        buildKitItem(writer, item, run);
    }
    for (const [group, sets] of batches) {
        for (const [key, md] of sets) if (md.empty) sets.delete(key);
        resolveAutoKeys(group, sets);
    }
    return batches;
}

/**
 * Emissive AUTO_* keys take the colour of an emissive mesh the group already has
 * (stream B's strips, screens and LEDs), so they merge into it; screens prefer the
 * screen blue. Without one they use their default colour.
 */
function resolveAutoKeys(group, sets) {
    const present = [];
    for (const child of group.children ?? []) {
        const key = child.userData?.materialKey;
        if (child.isMesh && !child.isInstancedMesh && !child.userData?.dressing && typeof key === "string" && key.startsWith("fixture:")) present.push(key);
    }
    for (const [auto, color] of Object.entries(AUTO_DEFAULTS)) {
        const md = sets.get(auto);
        if (!md) continue;
        sets.delete(auto);
        const preferred = fixtureKey(color);
        let key = present.includes(preferred) ? preferred : null;
        if (!key && auto !== AUTO_SCREEN) key = present.find((k) => k !== fixtureKey(0xff4030) && k !== fixtureKey(0x3e9b4f)) ?? null;
        if (!key) key = [...sets.keys()].find((k) => k.startsWith("fixture:")) ?? preferred;
        const target = sets.get(key);
        if (target) target.concat(md);
        else sets.set(key, md);
    }
}

/** Mesh of `group` (direct child) drawn with `material` that dressing geometry can be merged into. */
function mergeTarget(group, material) {
    for (const child of group.children) {
        if (!child.isMesh || child.isInstancedMesh || child.isSkinnedMesh) continue;
        if (child.material !== material) continue;
        if (child.userData?.materialKey === "sign" || child.userData?.dressing) continue;
        const geometry = child.geometry;
        if (!geometry?.index || !geometry.attributes.position || !geometry.attributes.normal || !geometry.attributes.uv) continue;
        if (Object.keys(geometry.attributes).some((name) => !MERGE_ATTRIBUTES.has(name))) continue;
        if (geometry.morphAttributes && Object.keys(geometry.morphAttributes).length) continue;
        if (!child.matrixWorld.equals(IDENTITY)) continue;
        return child;
    }
    return null;
}

const IDENTITY = new THREE.Matrix4();

/**
 * BufferGeometry of buffers, optionally appended to `base` (its position/normal/uv/index).
 * @returns {{ geometry: THREE.BufferGeometry, bakeInstances: { instanceOf: Int32Array, centers: Float32Array }, vertices: number, triangles: number }}
 */
export function dressingGeometry(md, base = null) {
    const arrays = md.toArrays();
    const baseVertices = base ? base.attributes.position.count : 0;
    const baseIndex = base ? base.index.array : null;
    const vertices = baseVertices + md.vertexCount;
    const position = new Float32Array(vertices * 3);
    const normal = new Float32Array(vertices * 3);
    const uv = new Float32Array(vertices * 2);
    const index = new Uint32Array((baseIndex ? baseIndex.length : 0) + md.indexCount);
    const instanceOf = new Int32Array(vertices).fill(-1);
    if (base) {
        position.set(base.attributes.position.array.subarray(0, baseVertices * 3));
        normal.set(base.attributes.normal.array.subarray(0, baseVertices * 3));
        uv.set(base.attributes.uv.array.subarray(0, baseVertices * 2));
        index.set(baseIndex);
    }
    position.set(arrays.position, baseVertices * 3);
    normal.set(arrays.normal, baseVertices * 3);
    uv.set(arrays.uv, baseVertices * 2);
    const offset = baseIndex ? baseIndex.length : 0;
    for (let k = 0; k < arrays.index.length; k += 1) index[offset + k] = arrays.index[k] + baseVertices;
    instanceOf.set(arrays.instance, baseVertices);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(position, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(normal, 3));
    geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return {
        geometry,
        bakeInstances: { instanceOf, centers: arrays.centers },
        vertices: md.vertexCount,
        triangles: md.triangleCount,
    };
}

/**
 * Applies batched buffers to the scene groups.
 * @param {Map<object, Map<string, MeshData>>} batches
 * @param {{ material: (key: string) => THREE.Material|null, merge?: boolean }} options
 * @returns {{ meshes: THREE.Mesh[], merged: THREE.Mesh[], stats: object, dispose: () => void }}
 */
export function applyDressing(batches, { material, merge = true }) {
    const meshes = [];
    const merged = [];
    const restores = [];
    const stats = { groups: 0, newMeshes: 0, mergedMeshes: 0, vertices: 0, triangles: 0, byMaterial: {}, skipped: 0 };
    for (const [group, sets] of batches) {
        stats.groups += 1;
        for (const [key, md] of sets) {
            const mat = material(key);
            if (!mat) {
                stats.skipped += md.triangleCount;
                continue;
            }
            const target = merge ? mergeTarget(group, mat) : null;
            const built = dressingGeometry(md, target ? target.geometry : null);
            stats.vertices += built.vertices;
            stats.triangles += built.triangles;
            const entry = stats.byMaterial[key] ?? { triangles: 0, meshes: 0, merged: 0 };
            entry.triangles += built.triangles;
            stats.byMaterial[key] = entry;
            if (target) {
                const original = target.geometry;
                target.geometry = built.geometry;
                const previous = target.userData.bakeInstances ?? null;
                target.userData.bakeInstances = built.bakeInstances;
                restores.push({ mesh: target, original, geometry: built.geometry, previous });
                merged.push(target);
                stats.mergedMeshes += 1;
                entry.merged += 1;
                continue;
            }
            const mesh = new THREE.Mesh(built.geometry, mat);
            mesh.name = `${group.name || "group"}:dressing:${key}`;
            mesh.userData = {
                surface: surfaceOfDressingKey(key),
                roomId: group.userData?.roomId ?? null,
                bake: !NO_BAKE.has(key) && !isFixture(key),
                materialKey: key,
                dressing: true,
                bakeInstances: built.bakeInstances,
            };
            if (group.userData?.roomIds) mesh.userData.roomIds = group.userData.roomIds;
            const lit = !isFixture(key) && key !== "label";
            mesh.castShadow = lit && !NO_SHADOW.has(key);
            mesh.receiveShadow = lit;
            mesh.matrixAutoUpdate = false;
            group.add(mesh);
            mesh.updateMatrixWorld(true);
            mesh.matrixWorldAutoUpdate = false;
            meshes.push(mesh);
            stats.newMeshes += 1;
            entry.meshes += 1;
        }
    }
    let disposed = false;
    return {
        meshes,
        merged,
        stats,
        dispose() {
            if (disposed) return;
            disposed = true;
            for (const { mesh, original, geometry, previous } of restores) {
                if (mesh.geometry === geometry) mesh.geometry = original;
                if (previous) mesh.userData.bakeInstances = previous;
                else delete mesh.userData.bakeInstances;
                geometry.dispose();
            }
            for (const mesh of meshes) {
                mesh.removeFromParent();
                mesh.geometry.dispose();
            }
            meshes.length = 0;
            merged.length = 0;
        },
    };
}
