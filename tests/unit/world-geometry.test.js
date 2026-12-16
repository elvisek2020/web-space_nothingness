// [B] 3D build of the v7 station in Node (02 §18.1 world-geometry): geometry without NaN,
// ≤ 6 structure meshes per zone, structure budget, floor under every walkable cell,
// dispose() releases every geometry; door runtime (02 §12.6) and room visibility
// (02 §12.7) on a real sector; render clusters and static mesh flags (B6, 01 §5, §6.1).
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { DOOR_STATE } from "../../app/static/js/world/contract.js";
import { DOOR_RULES } from "../../app/static/js/world/doors.js";
import {
    createDoorsSystemFactory,
    createVisibilitySystemFactory,
    installWorld,
    WORLD_SYSTEM_ORDER,
} from "../../app/static/js/world/install.js";
import {
    buildStationMeshes,
    buildWorldV7,
    createSectorMaterials,
    generatorOptions,
    meshCellFor,
} from "../../app/static/js/world/level-builder.js";
import { doorSides, STRUCTURE_KEYS } from "../../app/static/js/world/build/structure.js";
import { RENDER_CLUSTER, renderClusters } from "../../app/static/js/world/build/render-clusters.js";
import { generateStation } from "../../app/static/js/world/generator/index.js";
import { planToWorld } from "../../app/static/js/world/plan-to-world.js";

const SEED = 424242;
const testMaterial = () => new THREE.MeshBasicMaterial();

function noiseSpy() {
    const samples = [];
    return { samples, emit: (...args) => samples.push(args) };
}

function build(sector, { quality = "high", seed = SEED + sector - 1, noise = null } = {}) {
    const config = LEVEL_CONFIGS[sector - 1];
    const ctx = { flags: { test: true }, scene: null, noise };
    const world = buildWorldV7(ctx, config, seed, { quality, materialFactory: testMaterial });
    return { config, world };
}

/** Render groups of the station root (zones and render clusters: names "zone-<i>[+<j>…]"). */
function renderGroupsOf(world) {
    return world.runtime.root.children.filter((group) => group.name.startsWith("zone-"));
}

function membersOf(group) {
    return group.name.slice(5).split("+").map(Number);
}

function geometriesOf(world) {
    const set = new Set();
    world.runtime.root.traverse((object) => {
        if (object.geometry) set.add(object.geometry);
    });
    return [...set];
}

function hasNaN(geometry) {
    for (const name of Object.keys(geometry.attributes)) {
        const array = geometry.attributes[name].array;
        for (let i = 0; i < array.length; i += 1) if (!Number.isFinite(array[i])) return true;
    }
    return false;
}

/** Walk cells (0.5 m) covered by upward floor faces at y = 0 of the static meshes. */
function floorRaster(world) {
    const walk = world.walkGrid;
    const covered = new Uint8Array(walk.cols * walk.rows);
    for (const mesh of world.staticMeshes) {
        const position = mesh.geometry.attributes.position.array;
        const index = mesh.geometry.index.array;
        for (let t = 0; t < index.length; t += 3) {
            let minX = Infinity;
            let maxX = -Infinity;
            let minZ = Infinity;
            let maxZ = -Infinity;
            let flat = true;
            for (let k = 0; k < 3; k += 1) {
                const v = index[t + k] * 3;
                if (Math.abs(position[v + 1]) > 1e-4) flat = false;
                minX = Math.min(minX, position[v]);
                maxX = Math.max(maxX, position[v]);
                minZ = Math.min(minZ, position[v + 2]);
                maxZ = Math.max(maxZ, position[v + 2]);
            }
            if (!flat) continue;
            const normal = mesh.geometry.attributes.normal.array[index[t] * 3 + 1];
            if (normal < 0.5) continue;
            const c0 = Math.ceil((minX - walk.originX) / walk.cellSize - 0.5 - 1e-6);
            const c1 = Math.floor((maxX - walk.originX) / walk.cellSize - 0.5 + 1e-6);
            const r0 = Math.ceil((minZ - walk.originZ) / walk.cellSize - 0.5 - 1e-6);
            const r1 = Math.floor((maxZ - walk.originZ) / walk.cellSize - 0.5 + 1e-6);
            for (let r = Math.max(0, r0); r <= Math.min(walk.rows - 1, r1); r += 1) {
                for (let c = Math.max(0, c0); c <= Math.min(walk.cols - 1, c1); c += 1) covered[r * walk.cols + c] = 1;
            }
        }
    }
    return covered;
}

describe("world v7 3D build", () => {
    for (const sector of [1, 9]) {
        it(`S${sector}: geometry is finite, ≤ 6 structure meshes per zone, floor under every walkable cell`, () => {
            const { world } = build(sector);
            const stats = world.runtime.stats;
            expect(stats.zones).toBe(world.rooms.length);
            expect(stats.maxStructureMeshesPerZone).toBeLessThanOrEqual(6);
            // Every zone in exactly one render group; no door groups (B6).
            const groups = renderGroupsOf(world);
            expect(groups.length).toBe(stats.renderGroups);
            expect(groups.length).toBeLessThan(world.rooms.length);
            expect(groups.flatMap(membersOf).sort((a, b) => a - b)).toEqual(world.rooms.map((room, index) => index));
            expect(world.runtime.root.children.some((group) => group.name.startsWith("door-"))).toBe(false);
            const geometries = geometriesOf(world);
            expect(geometries.length).toBeGreaterThan(world.rooms.length);
            geometries.forEach((geometry) => expect(hasNaN(geometry), geometry.uuid).toBe(false));
            world.staticMeshes.forEach((mesh) => {
                expect(mesh.geometry.attributes.uv, mesh.name).toBeTruthy();
                expect(mesh.geometry.attributes.normal, mesh.name).toBeTruthy();
            });
            // Structure meshes per render group (02 §12.3) and their userData (04 R-B2).
            for (const group of groups) {
                const structure = group.children.filter((mesh) => STRUCTURE_KEYS.includes(mesh.userData.materialKey));
                expect(structure.length).toBeLessThanOrEqual(6);
                const members = membersOf(group);
                expect(group.userData.roomId).toBe(world.rooms[members[0]].id);
                if (members.length > 1) {
                    expect(group.userData.roomIds).toEqual(members.map((index) => world.rooms[index].id));
                    members.forEach((index) => expect(RENDER_CLUSTER.zones).toContain(world.rooms[index].zone));
                }
                group.children.forEach((mesh) => {
                    expect(mesh.userData.roomId).toBe(group.userData.roomId);
                    expect(typeof mesh.userData.surface).toBe("string");
                });
            }
            expect(world.staticMeshes.length).toBeGreaterThan(0);
            // Floor under every walkable cell (geometry, not the coverage mask).
            const covered = floorRaster(world);
            const walk = world.walkGrid;
            let holes = 0;
            for (let k = 0; k < walk.cells.length; k += 1) {
                if (walk.cells[k] >= 1 && !covered[k]) holes += 1;
                if (walk.cells[k] >= 1) expect(world.runtime.floorCoverage[k]).toBe(1);
            }
            expect(holes).toBe(0);
            world.runtime.dispose();
        });
    }

    it("S9 structure stays within the triangle budget on high (≤ 80 k) and builds fast", () => {
        const { world } = build(9);
        const stats = world.runtime.stats;
        expect(stats.structureTriangles).toBeLessThanOrEqual(80_000);
        expect(stats.structureTriangles + stats.detailTriangles + stats.doorTriangles).toBeLessThanOrEqual(250_000);
        expect(world.buildMs).toBeLessThan(2000);
        world.runtime.dispose();
    });

    it("mesh cell follows the quality (LOOK.meshCell): low has fewer structure triangles", () => {
        expect(meshCellFor("high")).toBeLessThanOrEqual(1);
        expect(meshCellFor("low")).toBeGreaterThan(meshCellFor("high"));
        const high = build(1, { quality: "high" }).world;
        const low = build(1, { quality: "low" }).world;
        expect(low.runtime.stats.structureTriangles).toBeLessThan(high.runtime.stats.structureTriangles);
        high.runtime.dispose();
        low.runtime.dispose();
    });

    it("dispose() releases every geometry and per-sector material", () => {
        const { world } = build(1);
        const geometries = geometriesOf(world);
        const disposed = new Set();
        geometries.forEach((geometry) => geometry.addEventListener("dispose", () => disposed.add(geometry)));
        const materials = new Set();
        world.runtime.root.traverse((object) => {
            if (object.material) materials.add(object.material);
        });
        const disposedMaterials = new Set();
        materials.forEach((material) => material.addEventListener("dispose", () => disposedMaterials.add(material)));
        world.runtime.dispose();
        expect(disposed.size).toBe(geometries.length);
        expect(disposedMaterials.size).toBe(materials.size);
        expect(world.staticMeshes).toEqual([]);
        world.runtime.dispose(); // idempotent
    });

    it("is deterministic: same seed → same build statistics", () => {
        const a = build(4).world;
        const b = build(4).world;
        const pick = (stats) => ({ ...stats, genMs: 0, buildMs: 0 });
        expect(pick(a.runtime.stats)).toEqual(pick(b.runtime.stats));
        a.runtime.dispose();
        b.runtime.dispose();
    });

    it("static meshes: floors and ceilings receive but do not cast shadows, matrices are frozen (01 §6.1)", () => {
        const { world } = build(1);
        const byKey = new Map();
        world.staticMeshes.forEach((mesh) => byKey.set(mesh.userData.materialKey, mesh));
        for (const key of ["floor", "grate", "ceiling"]) {
            const mesh = byKey.get(key);
            expect(mesh, key).toBeTruthy();
            expect(mesh.castShadow, key).toBe(false);
            expect(mesh.receiveShadow, key).toBe(true);
        }
        for (const key of ["wall|mid", "trim"]) expect(byKey.get(key).castShadow, key).toBe(true);
        for (const group of renderGroupsOf(world)) {
            expect(group.matrixAutoUpdate).toBe(false);
            expect(group.matrixWorldAutoUpdate).toBe(false);
            group.children.forEach((mesh) => {
                expect(mesh.matrixAutoUpdate).toBe(false);
                expect(mesh.matrixWorldAutoUpdate).toBe(false);
            });
        }
        world.runtime.dispose();
    });

    it("shared materials of stream D are not disposed with the sector", () => {
        const shared = new THREE.MeshBasicMaterial();
        shared.userData.sharedVisual = true;
        let disposedShared = 0;
        shared.addEventListener("dispose", () => {
            disposedShared += 1;
        });
        const materials = createSectorMaterials({ factory: () => shared });
        expect(materials.get("wall|lower")).toBe(shared);
        materials.dispose();
        expect(disposedShared).toBe(0);
    });
});

describe("world v7 render clusters (B6, 01 §5 draw calls)", () => {
    function plan(sector, seed = SEED + sector - 1) {
        const config = LEVEL_CONFIGS[sector - 1];
        return generateStation(config.layout, sector, seed, generatorOptions(config));
    }

    it("join only corridors and junctions over open passages, within the extent and member limits", () => {
        for (const sector of [1, 5, 9]) {
            for (const seed of [11, 4242, 90210]) {
                const station = plan(sector, seed);
                const { clusterOf, clusters } = renderClusters(station.rooms, station.doors);
                expect(clusters.flat().sort((a, b) => a - b)).toEqual(station.rooms.map((room, index) => index));
                clusters.forEach((members, id) => {
                    members.forEach((index) => expect(clusterOf[index]).toBe(id));
                    expect(members.length).toBeLessThanOrEqual(RENDER_CLUSTER.maxMembers);
                    if (members.length === 1) return;
                    const rects = members.map((index) => station.rooms[index].rect);
                    const extent = Math.max(
                        Math.max(...rects.map((r) => r.x1)) - Math.min(...rects.map((r) => r.x0)),
                        Math.max(...rects.map((r) => r.z1)) - Math.min(...rects.map((r) => r.z0)),
                    );
                    expect(extent).toBeLessThanOrEqual(RENDER_CLUSTER.maxExtent);
                    members.forEach((index) => expect(RENDER_CLUSTER.zones).toContain(station.rooms[index].zone));
                    // Connected through open passages inside the cluster.
                    const inside = new Set(members);
                    const reached = new Set([members[0]]);
                    const queue = [members[0]];
                    while (queue.length) {
                        const zone = queue.shift();
                        for (const door of station.doors) {
                            if (door.kind !== "open") continue;
                            const other = door.a === zone ? door.b : door.b === zone ? door.a : -1;
                            if (inside.has(other) && !reached.has(other)) {
                                reached.add(other);
                                queue.push(other);
                            }
                        }
                    }
                    expect(reached.size).toBe(members.length);
                });
                const rooms = station.rooms.filter((room) => room.zone === "room").length;
                expect(clusters.length).toBeLessThan(station.rooms.length);
                expect(clusters.length).toBeGreaterThanOrEqual(rooms);
            }
        }
    });

    it("is deterministic and maps world ids through indexOf", () => {
        const station = plan(9);
        const a = renderClusters(station.rooms, station.doors);
        const b = renderClusters(station.rooms, station.doors);
        expect(b.clusters).toEqual(a.clusters);
        const config = LEVEL_CONFIGS[8];
        const world = planToWorld(station, config, { vec3: (x, y, z) => ({ x, y, z }) });
        const ids = new Map(world.rooms.map((room, index) => [room.id, index]));
        const c = renderClusters(world.rooms, world.doors, { indexOf: (id) => ids.get(id) ?? -1 });
        expect(c.clusters).toEqual(a.clusters);
    });

    it("cut the station meshes by a third; door passages split at the leaf into the zones on their sides", () => {
        const station = plan(9);
        const config = LEVEL_CONFIGS[8];
        const make = (clusters) => {
            const world = planToWorld(station, config, { vec3: (x, y, z) => new THREE.Vector3(x, y, z) });
            const materials = createSectorMaterials({ factory: testMaterial });
            return buildStationMeshes(station, world, { materials, meshCell: 1, clusters });
        };
        const zoned = make(false);
        const clustered = make(undefined);
        expect(zoned.stats.renderGroups).toBe(station.rooms.length);
        expect(clustered.stats.renderGroups).toBeLessThan(station.rooms.length);
        expect(clustered.stats.meshes).toBeLessThanOrEqual(0.7 * zoned.stats.meshes);
        // Same geometry either way.
        expect(clustered.stats.structureTriangles).toBe(zoned.stats.structureTriangles);
        expect(clustered.stats.detailTriangles).toBe(zoned.stats.detailTriangles);
        expect(clustered.stats.doorTriangles).toBe(zoned.stats.doorTriangles);
        expect(clustered.stats.doorTriangles).toBeGreaterThan(0);
        // A deep door: its frames and passage halves sit in the zones on either side.
        const door = station.doors.find((item) => item.kind !== "open" && item.rect.x1 - item.rect.x0 === 1 && item.axis === "z");
        const [lo, hi] = doorSides(station, door);
        const loRect = station.rooms[lo].rect;
        const hiRect = station.rooms[hi].rect;
        expect((loRect.x0 + loRect.x1) / 2).toBeLessThan((hiRect.x0 + hiRect.x1) / 2);
        const trimOf = (zone) => zoned.zoneGroups[zone].children.find((mesh) => mesh.userData.materialKey === (door.variant === "blast" ? "hazard" : "trim"));
        const xs = (mesh) => {
            const position = mesh.geometry.attributes.position;
            const values = [];
            for (let i = 0; i < position.count; i += 1) {
                const x = position.getX(i);
                const z = position.getZ(i);
                if (Math.abs(z - door.z) <= door.width / 2 + 0.2 && position.getY(i) <= door.height + 0.3) values.push(x);
            }
            return values;
        };
        const rect = { minX: station.grid.originX + door.rect.x0, maxX: station.grid.originX + door.rect.x1 };
        // Low side: frame at the low face (protruding to −x); high side: frame at the high face.
        expect(xs(trimOf(lo)).some((x) => Math.abs(x - (rect.minX - 0.1)) < 1e-6)).toBe(true);
        expect(xs(trimOf(hi)).some((x) => Math.abs(x - (rect.maxX + 0.1)) < 1e-6)).toBe(true);
        expect(xs(trimOf(lo)).some((x) => Math.abs(x - (rect.maxX + 0.1)) < 1e-6)).toBe(false);
        zoned.dispose();
        clustered.dispose();
    });
});

describe("world v7 doors (02 §12.6)", () => {
    function standardDoorNearStart(world) {
        const start = world.rooms.find((room) => room.id === world.startRoomId);
        return world.doors
            .filter((door) => door.kind !== "open" && door.variant === "standard")
            .sort((a, b) => Math.hypot(a.x - start.anchor.x, a.z - start.anchor.z)
                - Math.hypot(b.x - start.anchor.x, b.z - start.anchor.z))[0];
    }

    it("start closed, open for the player within the trigger radius, close after the delay", () => {
        const noise = noiseSpy();
        const { world } = build(1, { noise });
        const doors = world.runtime.doors;
        const hooks = world.worldHooks.doors;
        const door = standardDoorNearStart(world);
        expect(hooks.getState(door.id)).toBe("closed");
        expect(world.collision.getDoorState(door.id)).toBe(DOOR_STATE.CLOSED);
        const changes = [];
        const off = hooks.onChange((id, state) => changes.push([id, state]));
        const far = { x: door.x + 50, z: door.z + 50 };
        doors.update(0.5, far, null);
        expect(hooks.getState(door.id)).toBe("closed");
        const near = { x: door.x, z: door.z };
        for (let i = 0; i < 30; i += 1) doors.update(1 / 60, near, null);
        expect(hooks.getState(door.id)).toBe("open");
        expect(hooks.getOpenness(door.id)).toBeGreaterThanOrEqual(DOOR_RULES.closedBelow);
        expect(world.collision.getDoorState(door.id)).toBe(DOOR_STATE.OPEN);
        expect(noise.samples.some(([kind, x, z]) => kind === "door" && x === door.x && z === door.z)).toBe(true);
        expect(changes).toContainEqual([door.id, "open"]);
        // Away: stays open for the close delay, then closes.
        doors.update(DOOR_RULES.closeDelay * 0.5, far, null);
        expect(hooks.getState(door.id)).toBe("open");
        for (let i = 0; i < 180; i += 1) doors.update(1 / 60, far, null);
        expect(hooks.getState(door.id)).toBe("closed");
        off();
        world.runtime.dispose();
    });

    it("living enemies open doors, enemies in vents and dead ones do not", () => {
        const { world } = build(1);
        const doors = world.runtime.doors;
        const door = standardDoorNearStart(world);
        const enemy = (extra) => ({ dead: false, aiState: "patrol", group: { position: { x: door.x, z: door.z } }, ...extra });
        for (let i = 0; i < 30; i += 1) doors.update(1 / 60, null, [enemy({ dead: true }), enemy({ aiState: "vent" })]);
        expect(world.worldHooks.doors.getState(door.id)).toBe("closed");
        for (let i = 0; i < 30; i += 1) doors.update(1 / 60, null, [enemy()]);
        expect(world.worldHooks.doors.getState(door.id)).toBe("open");
        world.runtime.dispose();
    });

    it("requestOpen opens a door without an actor; locked doors block movement, sight and shots", () => {
        const { world } = build(1);
        const doors = world.runtime.doors;
        const hooks = world.worldHooks.doors;
        const door = standardDoorNearStart(world);
        expect(hooks.requestOpen(door.id)).toBe(true);
        for (let i = 0; i < 30; i += 1) doors.update(1 / 60, null, null);
        expect(hooks.getState(door.id)).toBe("open");
        const version = world.collision.version;
        expect(hooks.setLocked(door.id, true)).toBe(true);
        expect(hooks.getState(door.id)).toBe("locked");
        expect(hooks.isLocked(door.id)).toBe(true);
        expect(world.collision.version).toBeGreaterThan(version);
        expect(world.collision.isBlocked(door.x, door.z, 0.45)).toBe(true);
        expect(world.collision.isShotBlocked(door.x, door.z, 0.1)).toBe(true);
        expect(hooks.requestOpen(door.id)).toBe(false);
        for (let i = 0; i < 60; i += 1) doors.update(1 / 60, { x: door.x, z: door.z }, null);
        expect(hooks.getOpenness(door.id)).toBe(0);
        expect(hooks.setLocked(door.id, false)).toBe(true);
        expect(world.collision.isBlocked(door.x, door.z, 0.45)).toBe(false);
        expect(hooks.getState(door.id)).toBe("closed");
        world.runtime.dispose();
    });

    it("open passages (kind open) have no leaves and are always open", () => {
        const { world } = build(9);
        const open = world.doors.find((door) => door.kind === "open");
        if (open) {
            expect(world.worldHooks.doors.getState(open.id)).toBe("open");
            expect(world.worldHooks.doors.requestOpen(open.id)).toBe(false);
        }
        const animated = world.doors.filter((door) => door.kind !== "open").length;
        expect(world.runtime.doors.animatedCount).toBe(animated);
        world.runtime.dispose();
    });

    it("the doors system runs every step and reads the player camera and the enemies", () => {
        const { world } = build(1);
        const door = standardDoorNearStart(world);
        const level = { world, enemies: { enemies: [] } };
        const system = createDoorsSystemFactory().create({}, level);
        expect(system.order).toBe(WORLD_SYSTEM_ORDER.doors);
        expect(system.realFrameOnly).toBeUndefined();
        const frame = { level, player: { active: true, camera: { position: { x: door.x, y: 1.7, z: door.z } } } };
        for (let i = 0; i < 30; i += 1) system.update(1 / 60, i / 60, frame);
        expect(world.worldHooks.doors.getState(door.id)).toBe("open");
        expect(createDoorsSystemFactory().create({}, { world: { runtime: {} } })).toBeNull();
        world.runtime.dispose();
    });
});

describe("world v7 room visibility (02 §12.7)", () => {
    function cameraAt(x, z, yaw) {
        const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.05, 180);
        camera.position.set(x, 1.7, z);
        camera.rotation.set(0, yaw, 0, "YXZ");
        camera.updateMatrixWorld();
        return camera;
    }

    it("closed doors keep the start room alone; showAll() reveals every zone until restored", () => {
        const { world } = build(9);
        const visibility = world.visibility;
        const start = world.playerStart;
        const yaw = world.features.playerStart.yaw;
        visibility.update(cameraAt(start.x, start.z, yaw), world.collision, 100);
        const stats = visibility.stats();
        expect(stats.enabled).toBe(true);
        expect(stats.totalRooms).toBe(world.rooms.length);
        const startIndex = world.rooms.findIndex((room) => room.id === world.startRoomId);
        expect(visibility.isRoomVisible(startIndex)).toBe(true);
        expect(stats.visibleRooms).toBeLessThanOrEqual(0.4 * stats.totalRooms);
        const zoneGroups = renderGroupsOf(world);
        const hidden = zoneGroups.filter((group) => !group.visible).length;
        expect(hidden).toBeGreaterThan(0);
        // A render group is shown exactly when one of its zones is visible.
        zoneGroups.forEach((group) => {
            expect(group.visible, group.name).toBe(membersOf(group).some((index) => visibility.isRoomVisible(index)));
        });
        expect(stats.visibleGroups).toBe(zoneGroups.length - hidden);
        expect(stats.totalGroups).toBe(zoneGroups.length);
        const restore = visibility.showAll();
        expect(zoneGroups.every((group) => group.visible)).toBe(true);
        restore();
        expect(zoneGroups.filter((group) => !group.visible).length).toBe(hidden);
        world.runtime.dispose();
    });

    it("an open door lets the traversal through; the active set feeds the light pool filter", () => {
        const { world } = build(1);
        const doors = world.runtime.doors;
        const door = world.doors.find((item) => item.kind !== "open" && (item.a === world.startRoomId || item.b === world.startRoomId))
            ?? world.doors.find((item) => item.kind !== "open");
        const inside = world.rooms.find((room) => room.id === door.a);
        // Stand in room a, 3 m from the door, looking at it.
        const dx = inside.center.x - door.x;
        const dz = inside.center.z - door.z;
        const length = Math.hypot(dx, dz) || 1;
        const x = door.x + (dx / length) * Math.min(3, length);
        const z = door.z + (dz / length) * Math.min(3, length);
        const yaw = Math.atan2(-(door.x - x), -(door.z - z));
        const camera = cameraAt(x, z, yaw);
        const bIndex = world.rooms.findIndex((room) => room.id === door.b);
        world.visibility.update(camera, world.collision, 100);
        expect(world.visibility.isRoomVisible(bIndex)).toBe(false);
        for (let i = 0; i < 40; i += 1) doors.update(1 / 60, { x: door.x, z: door.z }, null);
        world.visibility.update(camera, world.collision, 100);
        expect(world.visibility.isRoomVisible(bIndex)).toBe(true);
        expect(world.visibility.visibleRooms.has(door.b)).toBe(true);
        expect(world.visibility.activeRooms.has(door.a)).toBe(true);

        const filters = [];
        const ctx = { lights: { setRoomFilter: (set) => filters.push(set) }, scene: { fog: { far: 70 } }, camera };
        const level = { world };
        const system = createVisibilitySystemFactory().create(ctx, level);
        expect(system.realFrameOnly).toBe(true);
        expect(system.order).toBe(WORLD_SYSTEM_ORDER.visibility);
        expect(filters[0]).toBe(world.visibility.activeRooms);
        system.update(1 / 60, 0, { ctx, level });
        system.dispose();
        expect(filters.at(-1)).toBeNull();
        world.runtime.dispose();
    });
});

describe("world install (05 §3.4)", () => {
    it("fills the world and minimap slots and adds systems and specimens (F2: no flags)", async () => {
        const providers = { world: null, minimap: null, levelSystems: [], warmupSpecimens: [] };
        await installWorld({ providers });
        expect(typeof providers.world).toBe("function");
        expect(typeof providers.minimap).toBe("function");
        expect(providers.levelSystems.map((factory) => factory.id))
            .toEqual(["worldTracking", "doors", "objectives", "visibility"]);
        expect(providers.warmupSpecimens).toHaveLength(1);
    });

    it("generator options come from the sector configuration", () => {
        const options = generatorOptions(LEVEL_CONFIGS[8]);
        expect(options.barrels).toBeGreaterThan(0);
        expect(options.enemies).toBeGreaterThan(0);
        expect(options.spawnSafeRadius).toBe(15);
    });
});
