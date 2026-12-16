// [B] Minimap model (02 §14.4, §14.8, §18.1): toLocalView against THREE.Camera in 8
// directions, toMinimap / clampToEdge, exploration (fog of war, knowAll, monotonic
// revealed ratio, visited ids), reveal through doors (closed doors reveal nothing,
// corridor passages up to depth 2), the room raster of the walk grid, the route to the
// objective and the minimap LevelSystem in Node (no DOM: model only).
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { LEVEL_LAYOUTS } from "../../app/static/js/config/level-layouts.js";
import { EventBus, EVENTS } from "../../app/static/js/core/events.js";
import {
    buildRoomRaster,
    clampToEdge,
    createNodeLocator,
    ExplorationModel,
    MINIMAP_RULES,
    revealCandidates,
    rgba,
    roomFillColor,
    routeNodes,
    routeToObjective,
    toLocalView,
    toMinimap,
    zoneOf,
} from "../../app/static/js/ui/minimap-model.js";
import { createMinimapProvider, createMinimapSystem, MINIMAP_SYSTEM_ORDER } from "../../app/static/js/ui/minimap.js";
import { DOOR_STATE, WALK_CELL } from "../../app/static/js/world/contract.js";
import { generateStation } from "../../app/static/js/world/generator/index.js";
import { installWorld, WORLD_SYSTEM_ORDER } from "../../app/static/js/world/install.js";
import { planToWorld } from "../../app/static/js/world/plan-to-world.js";
import { optionsFor } from "./world-helpers.js";

const SEED = 616161;
const worlds = new Map();

/** v7 WorldData of a sector (plain vec3, no three), generated once per sector. */
function v7World(sector) {
    if (!worlds.has(sector)) {
        const plan = generateStation(LEVEL_LAYOUTS[sector - 1], sector, SEED + sector, optionsFor(sector));
        worlds.set(sector, planToWorld(plan, LEVEL_CONFIGS[sector - 1]));
    }
    return worlds.get(sector);
}

/** A fresh copy of the world with its own collision door states (tests change them). */
function freshWorld(sector) {
    const plan = generateStation(LEVEL_LAYOUTS[sector - 1], sector, SEED + sector, optionsFor(sector));
    return planToWorld(plan, LEVEL_CONFIGS[sector - 1]);
}

const close = (value, expected) => expect(value).toBeCloseTo(expected, 9);

describe("toLocalView (radar fix, 02 §14.8)", () => {
    const camera = new THREE.PerspectiveCamera(70, 1, 0.1, 100);
    const yaws = Array.from({ length: 8 }, (_, k) => -Math.PI + (k * Math.PI) / 4);

    it.each(yaws)("matches THREE.Camera at yaw %f: forward = (0, −d), right = (d, 0)", (yaw) => {
        camera.position.set(3, 1.7, -4);
        camera.rotation.set(0, yaw, 0, "YXZ");
        camera.updateMatrixWorld(true);
        const d = 10;
        const forward = new THREE.Vector3();
        camera.getWorldDirection(forward);
        const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
        const ahead = toLocalView(forward.x * d, forward.z * d, yaw);
        close(ahead.right, 0);
        close(ahead.down, -d);
        const side = toLocalView(right.x * d, right.z * d, yaw);
        close(side.right, d);
        close(side.down, 0);
        // Any point: radar right/down are the camera-space x and z.
        const point = new THREE.Vector3(7.5, 1.7, 2.25);
        const local = point.clone().applyMatrix4(camera.matrixWorldInverse);
        const view = toLocalView(point.x - camera.position.x, point.z - camera.position.z, yaw);
        close(view.right, local.x);
        close(view.down, local.z);
    });

    it("documents the mirrored legacy formula of hud.js#updateRadar (yaw π/2)", () => {
        const yaw = Math.PI / 2;
        // 10 m ahead of a camera facing west (−x).
        const legacyDown = -10 * Math.sin(-yaw) + 0 * Math.cos(-yaw);
        expect(legacyDown).toBeCloseTo(10, 9); // legacy: behind the player
        expect(toLocalView(-10, 0, yaw).down).toBeCloseTo(-10, 9); // fixed: ahead
    });

    it("reuses the out object", () => {
        const out = { right: 0, down: 0 };
        expect(toLocalView(1, 2, 0.3, out)).toBe(out);
    });
});

describe("toMinimap and clampToEdge", () => {
    it("maps north up: +x right, +z down, scaled around the centre", () => {
        const out = { px: 0, py: 0 };
        expect(toMinimap(12, -6, 10, -2, 2.5, out)).toBe(out);
        expect(out).toEqual({ px: 5, py: -10 });
        expect(toMinimap(10, -2, 10, -2, 2.5)).toEqual({ px: 0, py: 0 });
    });

    it("keeps points inside and pulls outside points onto the square edge", () => {
        expect(clampToEdge(40, -30, 110, 12)).toEqual({ px: 40, py: -30, clamped: false });
        const out = { px: 0, py: 0, clamped: false };
        clampToEdge(300, 150, 110, 10, out);
        expect(out.clamped).toBe(true);
        close(out.px, 100);
        close(out.py, 50);
        clampToEdge(-20, -400, 110, 10, out);
        close(out.py, -100);
        close(out.px, -5);
        expect(Math.max(Math.abs(out.px), Math.abs(out.py))).toBeCloseTo(100, 9);
        expect(clampToEdge(0, 0, 110, 10).clamped).toBe(false);
    });
});

describe("ExplorationModel", () => {
    const rooms = [
        { index: 0, area: 64, zone: "room" },
        { index: 1, area: 36, zone: "corridor" },
        { index: 2, area: 100, zone: "room" },
    ];

    it("visit reveals, reports the first visit only, and queues the room for painting", () => {
        const model = new ExplorationModel(rooms);
        expect(model.totalArea).toBe(200);
        expect(model.revealedRatio()).toBe(0);
        expect(model.visit(1)).toBe(true);
        expect(model.visit(1)).toBe(false);
        expect(model.revealed[1]).toBe(1);
        expect(model.known[1]).toBe(1);
        expect(model.pendingCount).toBe(1);
        expect(model.pending[0]).toBe(1);
        expect(model.revealedRatio()).toBeCloseTo(0.18, 9);
        expect(model.visit(7)).toBe(false);
        expect(model.visit(-1)).toBe(false);
    });

    it("reveal without a visit, knowAll and a monotonic revealed ratio", () => {
        const model = new ExplorationModel(rooms, 400);
        let last = model.revealedRatio();
        const version = model.version;
        for (const index of [2, 2, 0, 1, 0]) {
            model.reveal(index);
            const ratio = model.revealedRatio();
            expect(ratio).toBeGreaterThanOrEqual(last);
            last = ratio;
        }
        expect(model.version).toBeGreaterThan(version);
        expect(last).toBeCloseTo(0.5, 9);
        expect(model.visitedCount).toBe(0);
        const fresh = new ExplorationModel(rooms);
        fresh.visit(0);
        fresh.knowAll();
        expect(fresh.allKnown).toBe(true);
        expect([...fresh.known]).toEqual([1, 1, 1]);
        expect([...fresh.revealed]).toEqual([1, 0, 0]);
        expect(fresh.knownCount).toBe(3);
        expect(fresh.revealedRatio()).toBeCloseTo(0.32, 9);
        const knownVersion = fresh.knownVersion;
        fresh.knowAll();
        expect(fresh.knownVersion).toBe(knownVersion);
    });

    it("visitedIds lists the visited rooms in room order", () => {
        const ids = [{ id: "room-0" }, { id: "room-1" }, { id: "room-2" }];
        const model = new ExplorationModel(rooms);
        model.visit(2);
        model.reveal(1);
        model.visit(0);
        expect(model.visitedIds(ids)).toEqual(["room-0", "room-2"]);
        expect(model.revealedIds(ids)).toEqual(["room-0", "room-1", "room-2"]);
    });
});

describe("revealCandidates", () => {
    // room A —bulkhead— corridor B —passage— junction C —passage— corridor D —bulkhead— room E
    //                                          └—bulkhead— room F
    const rooms = [
        { id: "A", kind: "lab", zone: "room" },
        { id: "B", kind: "corridor", zone: "corridor" },
        { id: "C", kind: "junction", zone: "junction" },
        { id: "D", kind: "corridor", zone: "corridor" },
        { id: "E", kind: "storage", zone: "room" },
        { id: "F", kind: "medbay", zone: "room" },
    ];
    const doors = [
        { id: "d0", a: "A", b: "B", x: 0, z: 0, kind: "bulkhead" },
        { id: "d1", a: "B", b: "C", x: 4, z: 0, kind: "open" },
        { id: "d2", a: "C", b: "D", x: 8, z: 0, kind: "open" },
        { id: "d3", a: "D", b: "E", x: 12, z: 0, kind: "bulkhead" },
        { id: "d4", a: "C", b: "F", x: 6, z: 3, kind: "bulkhead" },
    ];
    const open = () => true;
    const see = () => true;
    const ids = (list) => list.map((index) => rooms[index].id).sort();

    it("reveals the room and its neighbours, past depth 1 only through corridor passages", () => {
        const out = [];
        const result = revealCandidates(1, { x: 2, z: 0 }, rooms, doors, open, see, 14, out);
        expect(result).toBe(out);
        expect(out[0]).toBe(1);
        // B: A (door), C (passage, depth 1), then through the junction D and F (depth 2); E is depth 3.
        expect(ids(out)).toEqual(["A", "B", "C", "D", "F"]);
        // From room A the corridor behind the bulkhead is depth 1, nothing behind it.
        expect(ids(revealCandidates(0, { x: -1, z: 0 }, rooms, doors, open, see))).toEqual(["A", "B"]);
        expect(ids(revealCandidates(1, { x: 2, z: 0 }, rooms, doors, open, see, 14, [], 1))).toEqual(["A", "B", "C"]);
    });

    it("closed doors, distance and line of sight stop the reveal", () => {
        const shut = (index) => doors[index].kind === "open";
        expect(ids(revealCandidates(1, { x: 2, z: 0 }, rooms, doors, shut, see))).toEqual(["B", "C", "D"]);
        expect(ids(revealCandidates(0, { x: -1, z: 0 }, rooms, doors, () => false, see))).toEqual(["A"]);
        expect(ids(revealCandidates(1, { x: 2, z: 0 }, rooms, doors, open, see, 3))).toEqual(["A", "B", "C"]);
        const blocked = (ax, az, bx) => bx < 5;
        expect(ids(revealCandidates(1, { x: 2, z: 0 }, rooms, doors, open, blocked))).toEqual(["A", "B", "C"]);
        expect(revealCandidates(-1, { x: 0, z: 0 }, rooms, doors, open, see)).toEqual([]);
    });

    it("works on a v7 sector with collision door states and line of sight", () => {
        const world = freshWorld(1);
        const { collision, rooms: worldRooms, doors: worldDoors } = world;
        const startIndex = worldRooms.findIndex((room) => room.id === world.startRoomId);
        const doorIndex = worldDoors.findIndex((door) => door.kind !== "open"
            && (door.a === world.startRoomId || door.b === world.startRoomId));
        expect(doorIndex).toBeGreaterThanOrEqual(0);
        const door = worldDoors[doorIndex];
        const otherId = door.a === world.startRoomId ? door.b : door.a;
        const other = worldRooms.findIndex((room) => room.id === otherId);
        // 1.5 m inside the start room, in front of the door, along its normal.
        const start = worldRooms[startIndex];
        const nx = door.axis === "x" ? 0 : Math.sign(start.center.x - door.x) || 1;
        const nz = door.axis === "x" ? Math.sign(start.center.z - door.z) || 1 : 0;
        const depth = door.rect ? (door.axis === "x" ? door.rect.maxZ - door.rect.minZ : door.rect.maxX - door.rect.minX) : 0;
        const player = { x: door.x + nx * (depth / 2 + 1.5), z: door.z + nz * (depth / 2 + 1.5) };
        expect(collision.roomAt(player.x, player.z)).toBe(world.startRoomId);
        const isOpen = (index) => collision.getDoorState(index) === DOOR_STATE.OPEN;
        const los = (ax, az, bx, bz) => collision.hasLineOfSight(ax, az, bx, bz);
        collision.setDoorState(doorIndex, DOOR_STATE.CLOSED);
        expect(revealCandidates(startIndex, player, worldRooms, worldDoors, isOpen, los)).not.toContain(other);
        collision.setDoorState(doorIndex, DOOR_STATE.OPEN);
        const seen = revealCandidates(startIndex, player, worldRooms, worldDoors, isOpen, los);
        expect(seen[0]).toBe(startIndex);
        expect(seen).toContain(other);
    });
});

describe("buildRoomRaster", () => {
    it.each([1, 5, 9])("S%i: every floor cell belongs to a room, areas and runs agree, walls close the rooms", (sector) => {
        const world = v7World(sector);
        const grid = world.walkGrid;
        const raster = buildRoomRaster(grid, world.rooms.length);
        let floor = 0;
        let owned = 0;
        for (let k = 0; k < grid.cells.length; k += 1) {
            if (grid.cells[k] < WALK_CELL.FLOOR) {
                expect(raster.owner[k]).toBe(-1);
                continue;
            }
            floor += 1;
            if (raster.owner[k] >= 0) owned += 1;
            if (grid.roomIndex[k] > 0) expect(raster.owner[k]).toBe(grid.roomIndex[k] - 1);
        }
        expect(owned).toBe(floor);
        const cellArea = grid.cellSize * grid.cellSize;
        expect(raster.totalArea).toBeCloseTo(floor * cellArea, 6);
        let runCells = 0;
        raster.runs.forEach((runs, room) => {
            let cells = 0;
            for (let i = 0; i < runs.length; i += 3) {
                expect(runs[i + 2]).toBeGreaterThan(runs[i + 1]);
                cells += runs[i + 2] - runs[i + 1];
                for (let col = runs[i + 1]; col < runs[i + 2]; col += 1) expect(raster.owner[runs[i] * grid.cols + col]).toBe(room);
            }
            runCells += cells;
            expect(raster.area[room]).toBeCloseTo(cells * cellArea, 6);
            expect(raster.area[room]).toBeGreaterThan(0);
            // Four-way junctions border corridors on every side and have no wall of their own.
            if (world.rooms[room].zone !== "junction") expect(raster.walls[room].length).toBeGreaterThan(0);
            expect(raster.walls[room].length % 4).toBe(0);
        });
        expect(runCells).toBe(floor);
        // Door passages (roomIndex 0) go to one of the rooms the door connects.
        const indexById = new Map(world.rooms.map((room, index) => [room.id, index]));
        for (const door of world.doors) {
            const col = Math.floor((door.x - grid.originX) / grid.cellSize);
            const row = Math.floor((door.z - grid.originZ) / grid.cellSize);
            const k = row * grid.cols + col;
            if (grid.cells[k] < WALK_CELL.FLOOR || grid.roomIndex[k] > 0) continue;
            expect([indexById.get(door.a), indexById.get(door.b)]).toContain(raster.owner[k]);
        }
        // Walls lie on grid lines between floor and empty cells.
        const walls = raster.walls[indexById.get(world.startRoomId)];
        for (let i = 0; i < walls.length; i += 4) {
            expect(walls[i] === walls[i + 2] || walls[i + 1] === walls[i + 3]).toBe(true);
        }
    });

    it("merges wall edges into runs on a hand-made 4 × 3 grid", () => {
        // . . . .
        // . A A .      (one room of two cells, empty around)
        // . . . .
        const cells = new Uint8Array(12);
        const roomIndex = new Uint16Array(12);
        cells[5] = 1;
        cells[6] = 2;
        roomIndex[5] = 1;
        roomIndex[6] = 1;
        const raster = buildRoomRaster({ cols: 4, rows: 3, cellSize: 0.5, originX: 0, originZ: 0, cells, roomIndex }, 1);
        expect([...raster.runs[0]]).toEqual([1, 1, 3]);
        expect([...raster.props[0]]).toEqual([1, 2, 3]);
        expect(raster.area[0]).toBeCloseTo(0.5, 9);
        expect([...raster.cellBounds]).toEqual([1, 1, 3, 2]);
        // Top, bottom (2 cells long each), left, right.
        expect([...raster.walls[0]]).toEqual([1, 1, 3, 1, 1, 2, 3, 2, 1, 1, 1, 2, 3, 1, 3, 2]);
    });
});

describe("routeToObjective", () => {
    it("routes over the nav graph from the player's node to the objective", () => {
        const world = v7World(3);
        const locate = createNodeLocator(world);
        const start = world.rooms.find((room) => room.id === world.startRoomId).anchor;
        const boss = world.rooms.find((room) => room.id === world.bossRoomId).anchor;
        const path = routeToObjective(world.nav, locate, start, boss);
        expect(path.length).toBeGreaterThan(3);
        expect(path[0]).toEqual({ x: start.x, z: start.z });
        expect(path.at(-1)).toEqual({ x: boss.x, z: boss.z });
        const edges = new Set(world.nav.edges.filter((edge) => !edge.ventOnly).flatMap((edge) => {
            const a = world.nav.nodes.find((node) => node.id === edge.from);
            const b = world.nav.nodes.find((node) => node.id === edge.to);
            return [`${a.x},${a.z}|${b.x},${b.z}`, `${b.x},${b.z}|${a.x},${a.z}`];
        }));
        for (let i = 1; i < path.length - 2; i += 1) {
            expect(edges.has(`${path[i].x},${path[i].z}|${path[i + 1].x},${path[i + 1].z}`)).toBe(true);
        }
        // Without a locator: nearest node by distance, same route ends.
        const plain = routeToObjective(world.nav, null, start, boss);
        expect(plain.at(-1)).toEqual(path.at(-1));
    });

    it("locked arena doors make the arena unreachable", () => {
        const world = v7World(3);
        const arenaDoors = new Set(world.features.arena.doorIds);
        const locked = (edge) => arenaDoors.has(edge.doorId);
        const start = world.rooms.find((room) => room.id === world.startRoomId).anchor;
        const boss = world.rooms.find((room) => room.id === world.bossRoomId).anchor;
        expect(routeToObjective(world.nav, createNodeLocator(world), start, boss, { isEdgeBlocked: locked })).toEqual([]);
        expect(routeNodes(world.nav, 0, 0)).toBe(1);
        expect(routeNodes(world.nav, -1, 0)).toBe(0);
        expect(routeToObjective({ nodes: [], edges: [] }, null, start, boss)).toEqual([]);
    });
});

describe("room colours", () => {
    it("follows 02 §14.2 by kind, corridors by zone", () => {
        expect(roomFillColor({ kind: "storage" })).toBe("#c9a46a");
        expect(roomFillColor({ kind: "medbay" })).toBe(roomFillColor({ kind: "lab" }));
        expect(roomFillColor({ kind: "boss" })).toBe("#ff4057");
        expect(roomFillColor({ kind: "shaft", zone: "shaft" })).toBe("#20e3d2");
        expect(zoneOf({ kind: "junction" })).toBe("junction");
        expect(zoneOf({ kind: "lab" })).toBe("room");
        expect(rgba("#20e3d2", 0.22)).toBe("rgba(32, 227, 210, 0.22)");
    });
});

describe("minimap level system (Node, no DOM)", () => {
    function fakeCtx(world) {
        const start = world.playerStart;
        return {
            bus: new EventBus({ rethrow: true }),
            player: { camera: { position: { x: start.x, y: 1.7, z: start.z } }, yaw: 0 },
            level: null,
        };
    }

    it("tracks rooms, reveals, toggles on input:map and cleans up on dispose", () => {
        const world = freshWorld(1);
        const ctx = fakeCtx(world);
        const system = createMinimapSystem(ctx, world, { document: null, window: null });
        expect(system.order).toBe(MINIMAP_SYSTEM_ORDER);
        expect(system.order).toBe(WORLD_SYSTEM_ORDER.minimap);
        expect(world.exploration).toBe(system.model);
        const before = system.state();
        expect(before.enabled).toBe(true);
        expect(before.visible).toBe(false); // no DOM
        expect(before.playerRoomId).toBe(world.startRoomId);
        expect(before.visitedRoomIds).toEqual([world.startRoomId]);
        expect(before.revealedRatio).toBeGreaterThan(0);
        expect(before.markers).toEqual({ objective: null, pickups: 0, survivors: 0, lastAliens: 0 });

        // Walk into the room behind an open start door (doors start open in collision).
        const door = world.doors.find((item) => item.a === world.startRoomId || item.b === world.startRoomId);
        const next = world.rooms.find((room) => room.id === (door.a === world.startRoomId ? door.b : door.a));
        const frame = { player: ctx.player, level: null, realFrame: false };
        ctx.player.camera.position.x = next.anchor.x;
        ctx.player.camera.position.z = next.anchor.z;
        system.update(1 / 60, 1, frame);
        const after = system.state();
        expect(after.playerRoomId).toBe(next.id);
        expect(after.visitedRoomIds).toContain(next.id);
        expect(after.visitedRoomIds).toContain(world.startRoomId);
        expect(after.revealedRatio).toBeGreaterThan(before.revealedRatio);
        expect(after.drawCount).toBe(0); // tickGame frames never draw

        ctx.bus.emit(EVENTS.inputMap, {});
        expect(system.state().expanded).toBe(true);
        expect(system.toggle()).toBe(false);
        expect(system.toggle(true)).toBe(true);
        expect(system.toggle(true)).toBe(true);
        ctx.bus.emit(EVENTS.levelCleared, { index: 0 });
        expect(system.expanded).toBe(false);

        // The terminal (world/objectives.js) calls world.exploration.knowAll().
        world.exploration.knowAll();
        const known = system.state();
        expect(known.knownAll).toBe(true);
        expect(known.knownRooms).toBe(world.rooms.length);
        expect(known.revealedRatio).toBe(after.revealedRatio);

        system.dispose();
        expect(world.exploration).toBeUndefined();
        expect(ctx.bus.listenerCount(EVENTS.inputMap)).toBe(0);
        expect(system.toggle(true)).toBe(false);
        expect(system.state().enabled).toBe(false);
    });

    it("marks pickups in radar range, survivors in revealed rooms and the objective target", () => {
        const world = freshWorld(2);
        const ctx = fakeCtx(world);
        const start = world.playerStart;
        const near = { collected: false, group: { position: { x: start.x + 5, z: start.z } } };
        const far = { collected: false, group: { position: { x: start.x + 500, z: start.z } } };
        const taken = { collected: true, group: { position: { x: start.x, z: start.z } } };
        const survivor = { rescued: false, group: { position: { x: start.x, z: start.z + 1 } } };
        ctx.level = { pickups: { pickups: [near, far, taken] }, survivors: { survivors: [survivor] } };
        world.worldHooks = { objectives: { current: { target: { x: 3, z: 4 } }, changes: 1 } };
        const system = createMinimapSystem(ctx, world, { document: null, window: null });
        const state = system.state();
        expect(state.markers.pickups).toBe(1);
        expect(state.markers.survivors).toBe(1);
        expect(state.markers.objective).toEqual({ x: 3, z: 4 });
        system.dispose();
    });

    it("returns null without rooms or walk grid; the provider wraps the factory", () => {
        expect(createMinimapSystem({}, { rooms: [], walkGrid: null }, { document: null })).toBeNull();
        const provider = createMinimapProvider({ document: null, window: null });
        const world = freshWorld(1);
        const system = provider(fakeCtx(world), world);
        expect(system.id).toBe("minimap");
        system.dispose();
    });

    it("installWorld always sets providers.minimap (F2: no minimap flag)", async () => {
        const providers = () => ({ minimap: () => null, levelSystems: [], warmupSpecimens: [] });
        const ctx = { providers: providers() };
        const defaultMinimap = ctx.providers.minimap;
        await installWorld(ctx);
        expect(ctx.providers.minimap).not.toBe(defaultMinimap);
        const world = freshWorld(1);
        const system = ctx.providers.minimap(fakeCtx(world), world);
        expect(system.order).toBe(1250);
        system.dispose();
    });

    it("keeps the reveal tick at 5 Hz", () => {
        expect(MINIMAP_RULES.revealInterval).toBeCloseTo(0.2, 9);
        expect(MINIMAP_RULES.drawInterval).toBeCloseTo(1 / 15, 9);
        expect(MINIMAP_RULES.revealDistance).toBe(14);
    });
});
