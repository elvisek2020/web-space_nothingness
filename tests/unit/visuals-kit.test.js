// [D] Station dressing (04 §8, §20.1): wall runs, kit placement rules, kit geometry
// and batching into stream B's render groups.
//   - no part within ±0.6 m of a door opening (except the frames of open passages),
//   - no wall part deeper than 0.30 m, parts inside their wall run,
//   - deterministic for the seed, the density scales the counts, only the forked rng,
//   - kit geometry stays inside the planned footprint, batching merges into B's meshes,
//     keeps the bake instances and restores B's geometry on dispose.
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { createRng } from "../../app/static/js/core/rng.js";
import { buildKitItem, kitDetail, rightSign } from "../../app/static/js/visuals/dressing/kit-library.js";
import {
    B_DRESSING, KIT_KEYS, KIT_RULES, OPENING_EXEMPT, placeKit, windowsFromQuads,
} from "../../app/static/js/visuals/dressing/kit-placer.js";
import { FACE, MeshData } from "../../app/static/js/visuals/dressing/mesh-data.js";
import { batchKitPlan, renderGroupsByRoom } from "../../app/static/js/visuals/dressing/room-batcher.js";
import { buildStationDressing, DRESSING_SEED } from "../../app/static/js/visuals/dressing/station-dressing.js";
import { computeWallRuns, solidSpans } from "../../app/static/js/visuals/dressing/wall-runs.js";
import { DEFAULT_LIGHT_BUDGETS, FixedLightPool } from "../../app/static/js/render/light-pool.js";
import { createLightingV7 } from "../../app/static/js/render/lighting-rig-v7.js";
import { BakeClient } from "../../app/static/js/visuals/bake/bake-client.js";
import { applyBakedPatch, BAKED_ATTRIBUTE } from "../../app/static/js/visuals/bake/baked-material.js";
import { generateStation } from "../../app/static/js/world/generator/index.js";
import { buildWorldV7, generatorOptions } from "../../app/static/js/world/level-builder.js";
import { planToWorld } from "../../app/static/js/world/plan-to-world.js";

const EPS = 1e-6;
const worlds = new Map();

/** WorldData v7 (no three meshes) of a sector and seed, cached per file. */
function worldOf(sector, seed = 424242) {
    const key = `${sector}|${seed}`;
    if (!worlds.has(key)) {
        const config = LEVEL_CONFIGS[sector - 1];
        const plan = generateStation(config.layout, sector, seed, generatorOptions(config));
        worlds.set(key, planToWorld(plan, config));
    }
    return worlds.get(key);
}

function planFor(world, { density = 1, sector = 1, rng = null, windows = [] } = {}) {
    const runs = computeWallRuns(world.rooms, world.doors, world.walkGrid);
    const plan = placeKit({
        rooms: world.rooms,
        runs,
        doors: world.doors,
        anchors: world.lightAnchors,
        colliders: world.collision.colliders,
        signs: world.signs,
        windows,
        vents: [],
        walkGrid: world.walkGrid,
        start: world.features?.playerStart ?? null,
        startRoomId: world.startRoomId,
        sector,
        rng: rng ?? createRng(((world.seed ?? 0) ^ DRESSING_SEED) >>> 0).fork("kit"),
        density,
        options: { labels: true },
    });
    return { runs, plan };
}

function overlaps(a0, a1, b0, b1) {
    return a1 > b0 + EPS && a0 < b1 - EPS;
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("wall runs (04 §8.1)", () => {
    it("finds openings with door heights, interior edges and exterior walls", () => {
        const a = { minX: 0, maxX: 6, minZ: 0, maxZ: 4 };
        const b = { minX: 0, maxX: 3, minZ: 4, maxZ: 8 }; // second rect of room 0 (L shape)
        const c = { minX: 7, maxX: 12, minZ: 0, maxZ: 4 }; // room 1 behind a 1 m wall with a door
        const cols = 28;
        const rows = 20;
        const grid = {
            cellSize: 0.5, originX: -1, originZ: -1, cols, rows,
            cells: new Uint8Array(cols * rows), roomIndex: new Uint16Array(cols * rows),
        };
        const fill = (r, code) => {
            for (let z = r.minZ; z < r.maxZ; z += 0.5) {
                for (let x = r.minX; x < r.maxX; x += 0.5) {
                    const k = Math.round((z - grid.originZ) / 0.5) * cols + Math.round((x - grid.originX) / 0.5);
                    grid.cells[k] = 1;
                    grid.roomIndex[k] = code;
                }
            }
        };
        fill(a, 1);
        fill(b, 1);
        fill(c, 2);
        fill({ minX: 6, maxX: 7, minZ: 1, maxZ: 3 }, 1); // door passage, owned by room 0
        const rooms = [
            { id: "room-0", index: 0, rects: [a, b], bounds: { minX: 0, maxX: 6, minZ: 0, maxZ: 8 }, floorY: 0, ceilingY: 4.8, hullSides: ["north"] },
            { id: "room-1", index: 1, rects: [c], bounds: c, floorY: 0, ceilingY: 6.5, hullSides: [] },
        ];
        const doors = [{ id: "door-0", a: "room-0", b: "room-1", axis: "z", kind: "bulkhead", height: 3.2, x: 6.5, z: 2, width: 2, rect: { minX: 6, maxX: 7, minZ: 1, maxZ: 3 } }];
        const runs = computeWallRuns(rooms, doors, grid);
        const east0 = runs.find((run) => run.roomId === "room-0" && run.side === "east" && run.plane === 6);
        expect(east0.openings).toEqual([{ a: 1, b: 3, top: 3.2, doorId: "door-0", kind: "bulkhead" }]);
        const west1 = runs.find((run) => run.roomId === "room-1" && run.side === "west");
        expect(west1.openings).toEqual([{ a: 1, b: 3, top: 3.2, doorId: "door-0", kind: "bulkhead" }]);
        // The edge z = 4 over x ∈ [0, 3] is shared by the two rects of room 0: no run there.
        const shared = runs.filter((run) => run.roomId === "room-0" && run.axis === "x" && run.plane === 4);
        for (const run of shared) expect(overlaps(run.a, run.b, 0, 3)).toBe(false);
        expect(shared.some((run) => run.a >= 3 - EPS)).toBe(true);
        expect(runs.find((run) => run.roomId === "room-0" && run.side === "north").hull).toBe(true);
        expect(runs.find((run) => run.roomId === "room-0" && run.side === "north").exterior).toBe(true);
        expect(west1.exterior).toBe(false);
        expect(solidSpans(east0, 0.6)).toEqual([[0, 0.4], [3.6, 4]]);
    });

    it("sees every door of the v7 station from both sides", () => {
        for (const sector of [1, 5, 9]) {
            const world = worldOf(sector);
            const runs = computeWallRuns(world.rooms, world.doors, world.walkGrid);
            const seen = new Map();
            for (const run of runs) {
                expect(run.b - run.a).toBeGreaterThan(0);
                for (const opening of run.openings) {
                    expect(opening.b).toBeGreaterThan(opening.a);
                    expect(opening.top).toBeGreaterThan(0);
                    if (opening.doorId) seen.set(opening.doorId, (seen.get(opening.doorId) ?? 0) + 1);
                }
            }
            for (const door of world.doors) expect(seen.get(door.id), `S${sector} ${door.id}`).toBe(2);
        }
    });
});

describe("kit placement (04 §8.3)", () => {
    const sectors = [1, 2, 3, 4, 5, 6, 7, 8, 9];

    it("keeps every wall part clear of door openings, ≤ 0.30 m deep and inside its run", () => {
        for (const sector of sectors) {
            for (const seed of [424242, 777]) {
                const world = worldOf(sector, seed);
                const { runs, plan } = planFor(world, { sector });
                expect(plan.items.length, `S${sector}`).toBeGreaterThan(80);
                for (const item of plan.items) {
                    expect(KIT_KEYS).toContain(item.key);
                    if (item.run < 0) continue;
                    const run = runs[item.run];
                    expect(item.d1, `${item.key} depth`).toBeLessThanOrEqual(KIT_RULES.maxDepth + EPS);
                    expect(item.a0).toBeGreaterThanOrEqual(run.a - EPS);
                    expect(item.a1).toBeLessThanOrEqual(run.b + EPS);
                    // Pit skirts reach under the floor of grated zones (to the sub-floor).
                    expect(item.y0).toBeGreaterThanOrEqual(run.floorY - (item.key === "gratePit" ? 0.4 : 0) - EPS);
                    expect(item.y1).toBeLessThanOrEqual(run.ceilingY + EPS);
                    if (OPENING_EXEMPT.has(item.key)) continue;
                    for (const opening of run.openings) {
                        const near = overlaps(item.a0, item.a1, opening.a - KIT_RULES.openingClearance, opening.b + KIT_RULES.openingClearance);
                        expect(near, `S${sector} ${item.key} at ${item.a0}..${item.a1} near ${opening.doorId ?? "step"} ${opening.a}..${opening.b}`).toBe(false);
                    }
                }
            }
        }
    });

    it("keeps wall parts out of the props, of each other and of stream B's corridor parts", () => {
        for (const sector of [1, 4, 9]) {
            const world = worldOf(sector);
            const { runs, plan } = planFor(world, { sector });
            const props = world.collision.colliders.filter((c) => c.type !== "wall");
            const wallItems = plan.items.filter((item) => item.run >= 0);
            for (const item of wallItems) {
                const run = runs[item.run];
                // World AABB of the part.
                const c0 = run.plane + run.normal * (item.d0 ?? 0);
                const c1 = run.plane + run.normal * item.d1;
                const box = run.axis === "x"
                    ? { minX: item.a0, maxX: item.a1, minZ: Math.min(c0, c1), maxZ: Math.max(c0, c1) }
                    : { minX: Math.min(c0, c1), maxX: Math.max(c0, c1), minZ: item.a0, maxZ: item.a1 };
                for (const prop of props) {
                    const hit = overlaps(box.minX, box.maxX, prop.minX, prop.maxX) && overlaps(box.minZ, box.maxZ, prop.minZ, prop.maxZ)
                        && item.y0 < (prop.top ?? run.ceilingY);
                    expect(hit, `S${sector} ${item.key} in ${prop.type}`).toBe(false);
                }
                const room = world.rooms[item.roomIndex];
                if (room.zone === "corridor" && run.side === (run.axis === "x" ? "north" : "west")) {
                    // B's cable tray side: nothing of D in the tray band.
                    if (item.key !== "portalFrame") expect(item.y1).toBeLessThanOrEqual(run.ceilingY - B_DRESSING.trayDrop - 0.1 + EPS);
                }
            }
            // Parts on one run do not intersect (frames and labels are allowed to touch).
            const byRun = new Map();
            for (const item of wallItems) byRun.set(item.run, [...(byRun.get(item.run) ?? []), item]);
            for (const list of byRun.values()) {
                for (let i = 0; i < list.length; i += 1) {
                    for (let j = i + 1; j < list.length; j += 1) {
                        const p = list[i];
                        const q = list[j];
                        // A drop joins its pipe from underneath (allowed contact).
                        const joint = [p.key, q.key].sort().join() === "pipe,pipeDrop";
                        const clash = !joint && overlaps(p.a0, p.a1, q.a0, q.a1) && overlaps(p.y0, p.y1, q.y0, q.y1) && overlaps(p.d0 ?? 0, p.d1, q.d0 ?? 0, q.d1);
                        expect(clash, `S${sector} ${p.key} × ${q.key}`).toBe(false);
                    }
                }
            }
        }
    });

    it("spaces the pilasters of big rooms on the 6 m rhythm", () => {
        const world = worldOf(9);
        const { plan } = planFor(world, { sector: 9 });
        const byRun = new Map();
        for (const item of plan.items.filter((i) => i.key === "pilaster")) byRun.set(item.run, [...(byRun.get(item.run) ?? []), (item.a0 + item.a1) / 2]);
        expect(byRun.size).toBeGreaterThan(5);
        const gaps = [];
        for (const centres of byRun.values()) {
            centres.sort((p, q) => p - q);
            for (let i = 1; i < centres.length; i += 1) gaps.push(centres[i] - centres[i - 1]);
        }
        expect(gaps.length).toBeGreaterThan(10);
        for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(KIT_RULES.pilasterSpacing - 2 * 1.2 - EPS);
        gaps.sort((p, q) => p - q);
        expect(gaps[Math.floor(gaps.length / 2)]).toBeCloseTo(KIT_RULES.pilasterSpacing, 6);
    });

    it("is deterministic for the seed and uses only the forked rng", () => {
        const world = worldOf(5);
        const random = vi.spyOn(Math, "random");
        const first = planFor(world, { sector: 5 }).plan;
        const second = planFor(world, { sector: 5 }).plan;
        expect(JSON.stringify(second.items)).toBe(JSON.stringify(first.items));
        expect(random).not.toHaveBeenCalled();
        // Only float() of the given rng is used.
        // Only float() of the given rng is used: a stand-in with nothing else must do.
        const base = createRng(123).fork("kit");
        const calls = { float: 0 };
        const spy = {
            float() {
                calls.float += 1;
                return base.float();
            },
        };
        const other = planFor(world, { sector: 5, rng: spy }).plan;
        expect(calls.float).toBeGreaterThan(100);
        expect(JSON.stringify(other.items)).not.toBe(JSON.stringify(first.items));
    });

    it("scales the amount of dressing with the density", () => {
        const world = worldOf(3);
        const count = (density) => planFor(world, { density, sector: 3 }).plan.items.filter((item) => item.key !== "gratePit").length;
        // Density 0: only the pit skirts under the grated corridor floors.
        const none = planFor(world, { density: 0, sector: 3 }).plan.items;
        expect(none.length).toBeGreaterThan(10);
        expect(none.every((item) => item.key === "gratePit")).toBe(true);
        expect(count(0)).toBe(0);
        const low = count(0.45);
        const medium = count(0.75);
        const high = count(1);
        expect(low).toBeLessThan(medium);
        expect(medium).toBeLessThan(high);
        expect(low).toBeGreaterThan(20);
    });

    it("keeps clear of window panes", () => {
        const world = worldOf(6);
        const runs = computeWallRuns(world.rooms, world.doors, world.walkGrid);
        // A pane on the first long hull run.
        const run = runs.filter((r) => r.exterior && r.b - r.a > 8)[0];
        const mid = (run.a + run.b) / 2;
        const glass = run.plane - run.normal * 0.35;
        const quad = run.axis === "x"
            ? [mid - 2, 1, glass, mid + 2, 1, glass, mid + 2, 3, glass, mid - 2, 3, glass]
            : [glass, 1, mid - 2, glass, 1, mid + 2, glass, 3, mid + 2, glass, 3, mid - 2];
        const windows = windowsFromQuads(quad);
        expect(windows).toHaveLength(1);
        const { plan } = planFor(world, { sector: 6, windows });
        for (const item of plan.items.filter((i) => i.run === run.index)) {
            const clash = overlaps(item.a0, item.a1, mid - 2.3, mid + 2.3) && overlaps(item.y0, item.y1, 0.7, 3.3);
            expect(clash, item.key).toBe(false);
        }
    });
});

/** Bounds of a writer's buffers in the item's run frame. */
function runBounds(sets, run) {
    let along = [Infinity, -Infinity];
    let depth = [Infinity, -Infinity];
    let y = [Infinity, -Infinity];
    for (const md of sets.values()) {
        const p = md.positions;
        for (let i = 0; i < md.vertexCount; i += 1) {
            const x = p[i * 3];
            const yy = p[i * 3 + 1];
            const z = p[i * 3 + 2];
            const a = run.axis === "x" ? x : z;
            const d = ((run.axis === "x" ? z : x) - run.plane) * run.normal;
            along = [Math.min(along[0], a), Math.max(along[1], a)];
            depth = [Math.min(depth[0], d), Math.max(depth[1], d)];
            y = [Math.min(y[0], yy), Math.max(y[1], yy)];
        }
    }
    return { along, depth, y };
}

describe("kit geometry (04 §8.2)", () => {
    it("writes outward-facing primitives with metric UVs and unit normals", () => {
        const md = new MeshData(16);
        md.box(0, 1, 0, 2, 0, 0.5, FACE.ALL);
        md.cylinder("x", 0, 2, 1, 0.3, 0.1, 12, 3);
        md.torus("z", 0.4, 1, 1, 0.12, 0.015, 6, 12);
        md.tube([0, 3, 0, 1, 2.8, 0, 2, 3, 0], 0.02, 5, [0, 0, 1]);
        md.orientedBox([0, 1, 0], [1, 0, 0], [0, Math.SQRT1_2, -Math.SQRT1_2], [0, Math.SQRT1_2, Math.SQRT1_2], 0.3, 0.01, 0.05);
        const { position, normal, index } = md.toArrays();
        for (let i = 0; i < normal.length; i += 3) expect(Math.hypot(normal[i], normal[i + 1], normal[i + 2])).toBeCloseTo(1, 5);
        let agree = 0;
        for (let k = 0; k < index.length; k += 3) {
            const [a, b, c] = [index[k], index[k + 1], index[k + 2]].map((v) => [position[v * 3], position[v * 3 + 1], position[v * 3 + 2]]);
            const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
            const face = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
            const v = index[k];
            const n = [normal[v * 3], normal[v * 3 + 1], normal[v * 3 + 2]];
            if (face[0] * n[0] + face[1] * n[1] + face[2] * n[2] > 0) agree += 1;
        }
        // Every non-degenerate triangle faces along its vertex normals (outwards).
        expect(agree).toBe(index.length / 3);
    });

    it("keeps every part inside its planned footprint and 0.30 m from the wall", () => {
        const world = worldOf(9);
        const { runs, plan } = planFor(world, { sector: 9 });
        const atlas = { uv: () => [0, 0, 1, 1] };
        const seen = new Set();
        for (const item of plan.items) {
            const sets = new Map();
            const writer = {
                atlas,
                detail: kitDetail("high"),
                instance() {},
                get(key) {
                    if (!sets.has(key)) sets.set(key, new MeshData(64));
                    return sets.get(key);
                },
            };
            const run = item.run >= 0 ? runs[item.run] : null;
            expect(buildKitItem(writer, item, run)).toBe(true);
            seen.add(item.key);
            if (!run) continue;
            const bounds = runBounds(sets, run);
            const slack = item.key === "label" || item.key === "pipe" ? 0.06 : 0.02;
            const ySlack = item.key === "pipe" && item.valve !== null ? 0.13 : 0.02;
            expect(bounds.depth[0], item.key).toBeGreaterThanOrEqual(-EPS);
            expect(bounds.depth[1], item.key).toBeLessThanOrEqual(Math.max(item.d1, 0) + 0.006);
            expect(bounds.depth[1], item.key).toBeLessThanOrEqual(KIT_RULES.maxDepth + 0.006);
            expect(bounds.along[0], item.key).toBeGreaterThanOrEqual(item.a0 - slack);
            expect(bounds.along[1], item.key).toBeLessThanOrEqual(item.a1 + slack);
            expect(bounds.y[0], item.key).toBeGreaterThanOrEqual(item.y0 - 0.12);
            // The conduit of an electrical box rises to conduitTop (its own keep-out box).
            expect(bounds.y[1], item.key).toBeLessThanOrEqual(Math.max(item.y1, item.conduitTop ?? 0) + ySlack);
        }
        for (const key of ["pilaster", "pipe", "cableSag", "elecBox", "panelInset", "wallTerminal", "floorHatch"]) expect(seen.has(key), key).toBe(true);
    });

    it("orients labels so they read left to right", () => {
        expect(rightSign({ axis: "x", normal: 1 })).toBe(1);
        expect(rightSign({ axis: "x", normal: -1 })).toBe(-1);
        expect(rightSign({ axis: "z", normal: 1 })).toBe(-1);
        expect(rightSign({ axis: "z", normal: -1 })).toBe(1);
    });
});

describe("dressing in stream B's render groups (04 §8.4)", () => {
    const config = LEVEL_CONFIGS[0];
    const shared = new Map();
    const material = (key) => {
        if (!shared.has(key)) shared.set(key, new THREE.MeshStandardMaterial({ name: key }));
        return shared.get(key);
    };
    const materials = {
        surfaceMaterial(kind, options = {}) {
            if (kind === "fixture") return material(`fixture:${(options.emissive >>> 0).toString(16).padStart(6, "0")}`);
            if (kind === "wall") return material(`wall|${options.tags[0].slice(5)}`);
            return material(kind);
        },
    };

    function station() {
        return buildWorldV7({ flags: { test: true }, scene: null, noise: null }, config, 424242, { quality: "high", materialFactory: material });
    }

    it("merges into B's meshes of the same material and adds few meshes per group", () => {
        const world = station();
        const originals = new Map(world.staticMeshes.map((mesh) => [mesh, { geometry: mesh.geometry, count: mesh.geometry.attributes.position.count }]));
        const groups = new Set(world.staticMeshes.map((mesh) => mesh.parent));
        const dressing = buildStationDressing(world, { materials, density: 1, quality: "high", sector: 1 });
        expect(dressing.stats.items).toBeGreaterThan(150);
        expect(dressing.stats.mergedMeshes).toBeGreaterThan(20);
        expect(dressing.stats.triangles).toBeGreaterThan(20000);
        // At most a handful of new draw calls per render group.
        for (const group of groups) {
            const added = group.children.filter((child) => child.userData?.dressing).length;
            expect(added).toBeLessThanOrEqual(6);
        }
        for (const mesh of dressing.merged) {
            const before = originals.get(mesh);
            const geometry = mesh.geometry;
            expect(geometry).not.toBe(before.geometry);
            const count = geometry.attributes.position.count;
            const { instanceOf, centers } = mesh.userData.bakeInstances;
            expect(instanceOf).toHaveLength(count);
            // B's vertices first and untouched (per-vertex visibility), then the dressing.
            expect(Array.from(geometry.attributes.position.array.subarray(0, before.count * 3)))
                .toEqual(Array.from(before.geometry.attributes.position.array.subarray(0, before.count * 3)));
            for (let i = 0; i < before.count; i += 1) expect(instanceOf[i]).toBe(-1);
            let max = -1;
            for (let i = before.count; i < count; i += 1) {
                expect(instanceOf[i]).toBeGreaterThanOrEqual(0);
                max = Math.max(max, instanceOf[i]);
            }
            expect(centers.length).toBe((max + 1) * 3);
            const index = geometry.index.array;
            for (let k = 0; k < index.length; k += 1) expect(index[k]).toBeLessThan(count);
        }
        for (const mesh of dressing.meshes) {
            expect(mesh.userData).toMatchObject({ dressing: true });
            expect(mesh.userData.bakeInstances.instanceOf).toHaveLength(mesh.geometry.attributes.position.count);
            expect(mesh.matrixAutoUpdate).toBe(false);
            expect(groups.has(mesh.parent)).toBe(true);
        }
        dressing.dispose();
        for (const [mesh, before] of originals) {
            expect(mesh.geometry).toBe(before.geometry);
            expect(mesh.userData.bakeInstances).toBeUndefined();
        }
        for (const group of groups) expect(group.children.some((child) => child.userData?.dressing)).toBe(false);
        world.runtime.dispose();
    });

    it("finds the render group of every room and is deterministic", () => {
        const world = station();
        const byRoom = renderGroupsByRoom(world.staticMeshes);
        for (const room of world.rooms) expect(byRoom.has(room.id), room.id).toBe(true);
        const runs = computeWallRuns(world.rooms, world.doors, world.walkGrid);
        const { plan } = planFor(world, { sector: 1 });
        const batches = batchKitPlan({ items: plan.items, runs, groupOf: (item) => byRoom.get(item.roomId) ?? null });
        let instances = 0;
        for (const sets of batches.values()) for (const md of sets.values()) instances += md.instanceCount;
        expect(instances).toBeGreaterThanOrEqual(plan.items.length);
        const a = buildStationDressing(world, { materials, density: 1, sector: 1 });
        const statsA = JSON.stringify({ ...a.stats, planMs: 0, buildMs: 0, ms: 0 });
        a.dispose();
        const b = buildStationDressing(world, { materials, density: 1, sector: 1 });
        expect(JSON.stringify({ ...b.stats, planMs: 0, buildMs: 0, ms: 0 })).toBe(statsA);
        b.dispose();
        const pits = buildStationDressing(world, { materials, density: 0 });
        expect(pits.stats.items).toBe(pits.stats.byKey.gratePit);
        expect(pits.stats.items).toBeGreaterThan(10);
        pits.dispose();
        expect(buildStationDressing({ ...world, generator: "legacy-octagon" }, { materials, density: 1 })).toBeNull();
        world.runtime.dispose();
    });
});

describe("dressing in the v7 lighting rig (D8 + D7)", () => {
    const config = LEVEL_CONFIGS[0];
    const shared = new Map();
    const material = (key) => {
        if (!shared.has(key)) shared.set(key, applyBakedPatch(new THREE.MeshStandardMaterial({ name: key }), {}));
        return shared.get(key);
    };
    const materials = {
        surfaceMaterial(kind, options = {}) {
            if (kind === "fixture") return material(`fixture:${(options.emissive >>> 0).toString(16).padStart(6, "0")}`);
            if (kind === "wall") return material(`wall|${options.tags[0].slice(5)}`);
            return material(kind);
        },
        getLibrary: () => null,
    };

    function rigCtx(test) {
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 180);
        scene.add(camera);
        return { scene, camera, lights: new FixedLightPool(scene, DEFAULT_LIGHT_BUDGETS.high), renderer: null, flags: { test } };
    }

    it("dresses the sector before the bake, bakes the kit per instance and restores B's meshes", async () => {
        const ctx = rigCtx(false);
        const world = buildWorldV7(ctx, config, 424242, { quality: "high", materialFactory: material });
        const bMeshes = world.staticMeshes.length;
        const bakeClient = new BakeClient({ workerFactory: null, yieldToMain: async () => {} });
        const rig = createLightingV7(ctx, world, config, { quality: "high", test: false, materials, bakeClient });
        const stats = rig.getStats();
        expect(stats.dressing.items).toBeGreaterThan(150);
        expect(stats.backdrop).toBe(true);
        expect(world.staticMeshes).toHaveLength(bMeshes);
        await rig.ready;
        const bake = rig.getStats().bake;
        expect(bake.mode).toBe("baked");
        // Every dressing vertex has the baked attribute with finite values.
        const dressed = [...rig.dressing.merged, ...rig.dressing.meshes.filter((mesh) => mesh.userData.bake !== false)];
        expect(dressed.length).toBeGreaterThan(20);
        let vertices = 0;
        for (const mesh of dressed) {
            const attribute = mesh.geometry.attributes[BAKED_ATTRIBUTE];
            expect(attribute.count).toBe(mesh.geometry.attributes.position.count);
            for (let i = 0; i < attribute.array.length; i += 1) expect(Number.isFinite(attribute.array[i])).toBe(true);
            vertices += attribute.count;
        }
        expect(bake.vertices).toBeGreaterThanOrEqual(vertices);
        // Test mode re-dressing (density 0.5) and back to none.
        const half = rig.rebuildDressing(0.5);
        expect(half.items).toBeLessThan(stats.dressing.items);
        for (const mesh of world.staticMeshes) expect(mesh.geometry.attributes[BAKED_ATTRIBUTE]).toBeDefined();
        const pits = rig.rebuildDressing(0);
        expect(pits.items).toBe(pits.byKey.gratePit);
        rig.dispose();
        // The backdrop of B is shown again, the scene has no dressing meshes left.
        const host = world.runtime.root.getObjectByName("station-backdrop");
        expect(host.children.filter((child) => child.name === "v7-space-backdrop")).toHaveLength(0);
        let left = 0;
        world.runtime.root.traverse((object) => {
            if (object.userData?.dressing) left += 1;
        });
        expect(left).toBe(0);
        world.runtime.dispose();
    }, 20_000); // dresses and bakes a whole sector: ≈ 1 s locally, 5–6 s on a shared CI runner (default limit 5 s)

    it("leaves test mode without kit (LOOK_TEST_OVERRIDES.kitDensity = 0) but with pit skirts and the backdrop", () => {
        const ctx = rigCtx(true);
        const world = buildWorldV7(ctx, config, 424242, { quality: "high", materialFactory: material });
        const rig = createLightingV7(ctx, world, config, { quality: "high", test: true, materials });
        const stats = rig.getStats().dressing;
        expect(stats.density).toBe(0);
        expect(stats.items).toBe(stats.byKey.gratePit);
        expect(stats.newMeshes).toBe(0);
        const host = world.runtime.root.getObjectByName("station-backdrop");
        expect(host.children.some((child) => child.name === "v7-space-backdrop")).toBe(true);
        expect(host.children.filter((child) => child.name !== "v7-space-backdrop").every((child) => !child.visible)).toBe(true);
        rig.dispose();
        expect(host.children.filter((child) => child.name !== "v7-space-backdrop").some((child) => child.visible)).toBe(true);
        world.runtime.dispose();
    });
});
