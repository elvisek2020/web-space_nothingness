// [D] Station dressing of one sector (04 §8): wall runs → kit plan → batched
// geometry in stream B's render groups. Built by the v7 lighting rig
// (render/lighting-rig-v7.js) before it fills the baked bounce, so the bake sees
// the dressing. Only the v7 world gets dressing (04 §3.2: the legacy octagon's
// AABB rooms do not match its walls). LOOK.kitDensity scales the kit; at density 0
// (test mode, LOOK_TEST_OVERRIDES) only the pit skirts under grated floors are built
// (kit-placer gratePit); the test API can force any density.
import { createRng } from "../../core/rng.js";
import { kitDetail } from "./kit-library.js";
import { placeKit, windowsFromQuads } from "./kit-placer.js";
import { applyDressing, batchKitPlan, renderGroupsByRoom } from "./room-batcher.js";
import { computeWallRuns } from "./wall-runs.js";

/** Seed salt of the dressing (04 §8.3): createRng(world.seed ^ 0x0D15EA5E).fork("kit"). */
export const DRESSING_SEED = 0x0d15ea5e;

const FIXTURE_INTENSITY = Object.freeze({ ff4030: 2.2 });

const now = () => globalThis.performance?.now?.() ?? Date.now();

/** Glass panes of stream B's windows (meshes with materialKey "glass"). */
function windowsOf(staticMeshes) {
    const panes = [];
    for (const mesh of staticMeshes ?? []) {
        if (mesh?.userData?.materialKey !== "glass") continue;
        const positions = mesh.geometry?.attributes?.position?.array;
        if (positions) panes.push(...windowsFromQuads(positions));
    }
    return panes;
}

/** Ceiling vent grates of the world (both ends of every vent link). */
function ventsOf(world) {
    const out = [];
    for (const link of world.vents ?? []) {
        for (const end of [link.a, link.b]) {
            if (end && Number.isFinite(end.x) && (end.mount ?? "ceiling") === "ceiling") out.push({ x: end.x, z: end.z, roomId: end.roomId });
        }
    }
    return out;
}

/**
 * Material of a dressing key: B's keys resolve to the same shared v7 material
 * objects B's builder uses (so the dressing merges into B's meshes), D's own
 * kinds to their surface materials, "label" to the session label material.
 * @param {{ surfaceMaterial: Function, labelMaterial?: Function }} materials
 */
export function dressingMaterialResolver(materials) {
    const cache = new Map();
    return (key) => {
        if (cache.has(key)) return cache.get(key);
        let material = null;
        if (key === "label") material = materials.labelMaterial?.()?.material ?? null;
        else if (key.startsWith("wall|")) material = materials.surfaceMaterial("wall", { tags: [`band:${key.slice(5)}`] });
        else if (key.startsWith("fixture:")) {
            const hex = key.slice(8);
            const color = parseInt(hex, 16);
            material = materials.surfaceMaterial("fixture", { emissive: color, emissiveIntensity: FIXTURE_INTENSITY[hex] ?? 1.4 });
        } else {
            material = materials.surfaceMaterial(key, {});
        }
        cache.set(key, material ?? null);
        return material ?? null;
    };
}

/**
 * Dresses a v7 sector.
 * @param {object} world WorldData v7 (rooms, doors, walkGrid, staticMeshes, signs, lightAnchors, vents, collision)
 * @param {object} options
 * @param {{ surfaceMaterial: Function, labelMaterial?: Function }} options.materials  v7 material factories
 * @param {number} options.density   LOOK.kitDensity
 * @param {string} [options.quality]
 * @param {number} [options.sector]
 * @returns {object|null} handle { plan, runs, meshes, merged, stats, dispose() }; null without the v7 world.
 *   Density 0 builds only the pit skirts under grated floors (no kit).
 */
export function buildStationDressing(world, options) {
    // Density 0 (test mode) still closes the grating pits at the walls (kit-placer gratePit).
    const density = Math.max(0, Number(options?.density) || 0);
    if (!world || world.generator !== "v7" || !options?.materials) return null;
    if (!Array.isArray(world.staticMeshes) || !world.staticMeshes.length || !world.walkGrid?.cells) return null;
    const t0 = now();
    const groupsByRoom = renderGroupsByRoom(world.staticMeshes);
    if (!groupsByRoom.size) return null;
    const runs = computeWallRuns(world.rooms, world.doors, world.walkGrid);
    const rng = createRng(((world.seed ?? 0) ^ DRESSING_SEED) >>> 0).fork("kit");
    const label = options.materials.labelMaterial?.() ?? null;
    const plan = placeKit({
        rooms: world.rooms,
        runs,
        doors: world.doors,
        anchors: world.lightAnchors ?? [],
        colliders: world.collision?.colliders ?? [],
        signs: world.signs ?? [],
        windows: windowsOf(world.staticMeshes),
        vents: ventsOf(world),
        walkGrid: world.walkGrid,
        start: world.features?.playerStart ?? null,
        startRoomId: world.startRoomId ?? null,
        sector: options.sector ?? 1,
        rng,
        density,
        options: { labels: Boolean(label) },
    });
    const t1 = now();
    const batches = batchKitPlan({
        items: plan.items,
        runs,
        groupOf: (item) => groupsByRoom.get(item.roomId) ?? null,
        atlas: label?.atlas ?? null,
        detail: kitDetail(options.quality ?? "high"),
    });
    const applied = applyDressing(batches, { material: dressingMaterialResolver(options.materials) });
    const t2 = now();
    const stats = {
        density,
        items: plan.stats.items,
        byKey: plan.stats.byKey,
        runs: runs.length,
        ...applied.stats,
        planMs: t1 - t0,
        buildMs: t2 - t1,
        ms: t2 - t0,
    };
    return {
        plan,
        runs,
        meshes: applied.meshes,
        merged: applied.merged,
        stats,
        dispose: () => applied.dispose(),
    };
}
