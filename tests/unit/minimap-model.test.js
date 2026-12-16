// [B] Minimap model (02 §14.4, §14.8, §18.1): toLocalView against THREE.Camera in 8
// directions, toMinimap / clampToEdge, exploration (fog of war, knowAll, monotonic
// revealed ratio, visited ids), reveal through doors (closed doors reveal nothing,
// corridor passages up to depth 2), the room raster of the walk grid, the route to the
// objective and the minimap LevelSystem in Node (no DOM: model only). MAP-1: the sensor
// mask (contacts only in revealed rooms; the terminal's plan reveals none), the enemy
// markers of the station map and the corner redraw in the frame of a reveal (fake canvas).
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { LEVEL_LAYOUTS } from "../../app/static/js/config/level-layouts.js";
import { EventBus, EVENTS } from "../../app/static/js/core/events.js";
import {
    buildRoomRaster,
    clampToEdge,
    createNodeLocator,
    createSensorMask,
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
import { createMinimapProvider, createMinimapSystem, MAP_LEGEND, MINIMAP_SYSTEM_ORDER } from "../../app/static/js/ui/minimap.js";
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

describe("createSensorMask (MAP-1: contacts only in revealed rooms)", () => {
    // 6 × 3 cells of 1 m:   # A A d B #     A = room 0, B = room 1, d = door passage, # = wall
    function tiny() {
        const cols = 6;
        const rows = 3;
        const cells = new Uint8Array(cols * rows);
        const roomIndex = new Uint16Array(cols * rows);
        const at = (col, row = 1) => row * cols + col;
        [1, 2].forEach((col) => { cells[at(col)] = 1; roomIndex[at(col)] = 1; });
        cells[at(3)] = 1; // door passage: floor without a room
        cells[at(4)] = 2; // furniture cell of room B: still floor of the room
        roomIndex[at(4)] = 2;
        const raster = buildRoomRaster({ cols, rows, cellSize: 1, originX: 10, originZ: -5, cells, roomIndex }, 2);
        const model = new ExplorationModel([{ area: raster.area[0] }, { area: raster.area[1] }], raster.totalArea);
        return { raster, model, mask: createSensorMask(raster, model), point: (col, row = 1) => ({ x: 10 + col + 0.5, z: -5 + row + 0.5 }) };
    }

    it("maps a point to the room that owns its map cell; walls and the outside own nothing", () => {
        const { mask, point } = tiny();
        expect(mask.roomAt(point(1))).toBe(0);
        expect(mask.roomAt(point(2))).toBe(0);
        expect(mask.roomAt(point(4))).toBe(1);
        // The door passage is painted with one of the rooms it connects (here the first reached).
        expect([0, 1]).toContain(mask.roomAt(point(3)));
        expect(mask.roomAt(point(0))).toBe(-1); // wall
        expect(mask.roomAt(point(5))).toBe(-1);
        expect(mask.roomAt(point(2, 0))).toBe(-1); // row of walls above
        expect(mask.roomAt({ x: 9.99, z: -4 })).toBe(-1); // off the grid
        expect(mask.roomAt({ x: 16.01, z: -4 })).toBe(-1);
        expect(mask.roomAt({ x: 11.5, z: -5.01 })).toBe(-1);
        expect(mask.roomAt({ x: 11.5, z: -1.99 })).toBe(-1);
        expect(mask.roomAt({ x: NaN, z: -4 })).toBe(-1);
        expect(mask.roomAt({ x: 11.5, z: undefined })).toBe(-1);
    });

    it("shows nothing in an unrevealed room, then follows the reveal room by room", () => {
        const { mask, model, point } = tiny();
        expect(mask.shows(point(1))).toBe(false);
        expect(mask.shows(point(4))).toBe(false);
        model.visit(0);
        expect(mask.shows(point(1))).toBe(true);
        expect(mask.shows(point(2))).toBe(true);
        expect(mask.shows(point(4))).toBe(false); // the neighbour is still black
        expect(mask.shows(point(3))).toBe(mask.roomAt(point(3)) === 0);
        model.reveal(1); // seen through the open door
        expect(mask.shows(point(4))).toBe(true);
        expect(mask.shows(point(0))).toBe(false); // a wall never shows a contact
        expect(mask.shows({ x: 0, z: 0 })).toBe(false);
    });

    it("the plan download (knowAll) reveals no contact: rooms known only as outlines stay masked", () => {
        const { mask, model, point } = tiny();
        model.knowAll();
        expect(model.revealedCount).toBe(0);
        expect([...model.known]).toEqual([1, 1]);
        // Outline and "?" on the map, not explored: the sensor shows nothing there.
        expect(mask.shows(point(1))).toBe(false);
        expect(mask.shows(point(4))).toBe(false);
        // Revealing one of them afterwards shows its contacts, the other stays masked.
        model.reveal(1);
        expect(mask.shows(point(4))).toBe(true);
        expect(mask.shows(point(1))).toBe(false);
        expect(mask.shows(point(5))).toBe(false);
        model.visit(0);
        expect(mask.shows(point(1))).toBe(true);
    });

    it("the plan before or after a visit changes nothing: only the revealed flag counts", () => {
        const first = tiny();
        first.model.visit(0);
        first.model.knowAll();
        const second = tiny();
        second.model.knowAll();
        second.model.visit(0);
        for (const { mask, point } of [first, second]) {
            expect(mask.shows(point(1))).toBe(true);
            expect(mask.shows(point(2))).toBe(true);
            expect(mask.shows(point(4))).toBe(false);
        }
    });

    it.each([1, 5, 9])("S%i: agrees with the revealed rooms on every cell, with and without the plan", (sector) => {
        const world = v7World(sector);
        const grid = world.walkGrid;
        const raster = buildRoomRaster(grid, world.rooms.length);
        const model = new ExplorationModel(world.rooms.map((room, index) => ({ area: raster.area[index] })), raster.totalArea);
        const mask = createSensorMask(raster, model);
        const start = world.rooms.findIndex((room) => room.id === world.startRoomId);
        model.visit(start);
        const point = { x: 0, z: 0 };
        const shownArea = () => {
            let shown = 0;
            for (let row = 0; row < grid.rows; row += 1) {
                for (let col = 0; col < grid.cols; col += 1) {
                    point.x = grid.originX + (col + 0.5) * grid.cellSize;
                    point.z = grid.originZ + (row + 0.5) * grid.cellSize;
                    const owner = raster.owner[row * grid.cols + col];
                    if (mask.roomAt(point) !== owner) throw new Error(`owner of cell ${col},${row}`);
                    const expected = owner >= 0 && model.revealed[owner] === 1;
                    if (mask.shows(point) !== expected) throw new Error(`cell ${col},${row}`);
                    if (expected) shown += 1;
                }
            }
            return shown * grid.cellSize * grid.cellSize;
        };
        // Exactly the start room's cells (its door passages included) show contacts.
        expect(shownArea()).toBeCloseTo(raster.area[start], 6);
        // The terminal's plan makes every room known and adds not a single cell.
        model.knowAll();
        expect(model.knownCount).toBe(world.rooms.length);
        expect(shownArea()).toBeCloseTo(raster.area[start], 6);
        // The explored share and the sensor's area are the same thing (02 §14.4).
        expect(shownArea() / raster.totalArea).toBeCloseTo(model.revealedRatio(), 9);
        const next = world.rooms.findIndex((room, index) => index !== start && raster.area[index] > 0);
        model.reveal(next);
        expect(shownArea()).toBeCloseTo(raster.area[start] + raster.area[next], 6);
        expect(shownArea() / raster.totalArea).toBeCloseTo(model.revealedRatio(), 9);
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
        expect(before.markers).toEqual({ objective: null, pickups: 0, survivors: 0, lastAliens: 0, enemies: 0, enemiesHidden: 0 });
        expect(before.revealedRoomIds).toContain(world.startRoomId);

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

    it("MAP-1: an enemy in an unrevealed room is no contact; it appears when the room is revealed", () => {
        const world = freshWorld(2);
        const ctx = fakeCtx(world);
        const start = world.playerStart;
        const startIndex = world.rooms.findIndex((room) => room.id === world.startRoomId);
        // A room within radar range that the start room cannot see (not revealed at the start).
        const probe = createMinimapSystem(ctx, world, { document: null, window: null });
        const hiddenIndex = world.rooms.findIndex((room, index) => index !== startIndex
            && !probe.model.revealed[index]
            && Math.hypot(room.anchor.x - start.x, room.anchor.z - start.z) < 30
            && probe.sensorMask.roomAt(room.anchor) === index);
        probe.dispose();
        expect(hiddenIndex).toBeGreaterThanOrEqual(0);
        const hiddenRoom = world.rooms[hiddenIndex];
        const entity = (position, extra = {}) => ({ position, boss: false, ceiling: false, inVent: false, speed: 1, family: "crawler", ...extra });
        const inStart = entity({ x: start.x, z: start.z });
        const inHidden = entity({ x: hiddenRoom.anchor.x, z: hiddenRoom.anchor.z }, { boss: true });
        const inDuct = entity({ x: start.x, z: start.z }, { inVent: true });
        const outOfRange = entity({ x: start.x + 500, z: start.z });
        const radar = [inStart, inHidden, inDuct, outOfRange];
        ctx.level = { enemies: { getRadarEntities: () => radar } };
        const system = createMinimapSystem(ctx, world, { document: null, window: null });
        expect(system.sensorMask.shows(inStart.position)).toBe(true);
        expect(system.sensorMask.shows(inHidden.position)).toBe(false);
        // Only the enemy in the revealed start room; the black room and the duct hide theirs.
        expect(system.state().markers).toMatchObject({ enemies: 1, enemiesHidden: 2 });
        expect(system.state().revealedRoomIds).not.toContain(hiddenRoom.id);

        // Revealed (seen through a door or entered): the contact appears.
        system.model.reveal(hiddenIndex);
        expect(system.sensorMask.shows(inHidden.position)).toBe(true);
        expect(system.state().markers).toMatchObject({ enemies: 2, enemiesHidden: 1 });
        expect(system.state().revealedRoomIds).toContain(hiddenRoom.id);
        // A duct is never a room of the map, even under a revealed room.
        inDuct.position = { x: hiddenRoom.anchor.x, z: hiddenRoom.anchor.z };
        expect(system.state().markers).toMatchObject({ enemies: 2, enemiesHidden: 1 });
        system.dispose();
    });

    it("MAP-1: the terminal's plan adds no contact; the last aliens are never masked (GAME-3)", () => {
        const world = freshWorld(2);
        const ctx = fakeCtx(world);
        const start = world.playerStart;
        const startIndex = world.rooms.findIndex((room) => room.id === world.startRoomId);
        const far = world.rooms.find((room, index) => index !== startIndex
            && Math.hypot(room.anchor.x - start.x, room.anchor.z - start.z) > 40);
        const probe = createMinimapSystem(ctx, world, { document: null, window: null });
        // A room in radar range that the start room does not reveal (no open door in sight).
        const nearIndex = world.rooms.findIndex((room, index) => index !== startIndex
            && !probe.model.revealed[index]
            && Math.hypot(room.anchor.x - start.x, room.anchor.z - start.z) < 30
            && probe.sensorMask.roomAt(room.anchor) === index);
        probe.dispose();
        expect(nearIndex).toBeGreaterThanOrEqual(0);
        const near = world.rooms[nearIndex];
        const radar = [
            { position: { x: near.anchor.x, z: near.anchor.z }, boss: false, ceiling: false, inVent: false, speed: 0 },
            { position: { x: start.x, z: start.z }, boss: false, ceiling: false, inVent: false, speed: 1 },
        ];
        const contacts = [
            { x: far.anchor.x, z: far.anchor.z, countsForClear: true },
            { x: near.anchor.x, z: near.anchor.z, countsForClear: false }, // sessile shrieker: not hunted
        ];
        ctx.level = { enemies: { getRadarEntities: () => radar, getMinimapContacts: () => contacts } };
        world.worldHooks = { objectives: { current: null, changes: 0, showLastAliens: true } };
        const system = createMinimapSystem(ctx, world, { document: null, window: null });
        const before = system.state();
        expect(before.markers).toMatchObject({ enemies: 1, enemiesHidden: 1, lastAliens: 1 });
        // The deliberate exception: the last alien lies in a black room beyond radar range.
        expect(system.sensorMask.shows({ x: far.anchor.x, z: far.anchor.z })).toBe(false);

        // The plan from the terminal: every room is known (outline, "?"), none more revealed.
        world.exploration.knowAll();
        const planned = system.state();
        expect(planned.knownAll).toBe(true);
        expect(planned.knownRooms).toBe(world.rooms.length);
        expect(planned.revealedRoomIds).toEqual(before.revealedRoomIds);
        expect(planned.revealedRoomIds).not.toContain(near.id);
        expect(system.sensorMask.shows(radar[0].position)).toBe(false);
        expect(planned.markers).toMatchObject({ enemies: 1, enemiesHidden: 1, lastAliens: 1 });

        // The player gets there (or sees in through a door): now the contact shows.
        system.model.reveal(nearIndex);
        expect(system.state().markers).toMatchObject({ enemies: 2, enemiesHidden: 0, lastAliens: 1 });
        system.dispose();
    });

    it("MAP-1: the legend says where the sensor shows enemies; the last aliens keep their row", () => {
        const rows = new Map(MAP_LEGEND);
        // "Prozkoumané" is the legend's own word for revealed ("Prozkoumáno N %" below it):
        // the rooms the plan draws as an outline with "?" are not explored.
        expect(rows.get("enemy")).toBe("Vetřelci v dosahu senzoru (jen prozkoumané prostory)");
        expect(rows.get("last")).toBe("Poslední vetřelci");
        expect(MAP_LEGEND).toHaveLength(11);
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

describe("minimap level system with a fake corner canvas (MAP-1: paint before the contact)", () => {
    /** A 2D context that accepts every call and property (the test counts draws, not pixels). */
    function fakeContext() {
        const store = {};
        return new Proxy(store, {
            get: (target, key) => (key in target ? target[key] : () => {}),
            set: (target, key, value) => {
                target[key] = value;
                return true;
            },
        });
    }

    function fakeCanvas() {
        const context = fakeContext();
        return {
            width: 0,
            height: 0,
            clientWidth: 220,
            classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
            setAttribute() {},
            getContext: () => context,
        };
    }

    /** Only the corner view exists (#minimap); the station map and the legend are missing. */
    function fakeDocument() {
        const corner = fakeCanvas();
        return {
            pointerLockElement: null,
            getElementById: (id) => (id === "minimap" ? corner : null),
            createElement: () => fakeCanvas(),
            addEventListener() {},
            removeEventListener() {},
        };
    }

    it("a room revealed through an opened door forces the corner draw in that very frame", () => {
        const world = freshWorld(1);
        const { collision, rooms, doors } = world;
        const startIndex = rooms.findIndex((room) => room.id === world.startRoomId);
        const doorIndex = doors.findIndex((door) => door.kind !== "open"
            && (door.a === world.startRoomId || door.b === world.startRoomId));
        const door = doors[doorIndex];
        const other = rooms.findIndex((room) => room.id === (door.a === world.startRoomId ? door.b : door.a));
        // 1.5 m inside the start room, in front of the door, along its normal.
        const start = rooms[startIndex];
        const nx = door.axis === "x" ? 0 : Math.sign(start.center.x - door.x) || 1;
        const nz = door.axis === "x" ? Math.sign(start.center.z - door.z) || 1 : 0;
        const depth = door.rect ? (door.axis === "x" ? door.rect.maxZ - door.rect.minZ : door.rect.maxX - door.rect.minX) : 0;
        const position = { x: door.x + nx * (depth / 2 + 1.5), y: 1.7, z: door.z + nz * (depth / 2 + 1.5) };
        expect(collision.roomAt(position.x, position.z)).toBe(world.startRoomId);
        collision.setDoorState(doorIndex, DOOR_STATE.CLOSED);

        const ctx = { bus: new EventBus({ rethrow: true }), player: { camera: { position }, yaw: 0 }, level: null };
        // No periodic draw in this test: every draw below is a forced one.
        const rules = { ...MINIMAP_RULES, drawInterval: 1e9 };
        const system = createMinimapSystem(ctx, world, { document: fakeDocument(), window: null, rules, now: () => 0 });
        const frame = { player: ctx.player, level: null, realFrame: true };
        const dt = 1 / 60;
        let t = 0;
        const tick = () => {
            t += dt;
            system.update(dt, t, frame);
        };
        tick(); // the first frame draws (sector start)
        expect(system.state().cornerDraws).toBe(1);
        expect(system.model.revealed[other]).toBe(0);
        // The door stays closed for a second: reveal ticks find nothing new, nothing is drawn.
        for (let i = 0; i < 60; i += 1) tick();
        expect(system.state().cornerDraws).toBe(1);
        expect(system.sensorMask.shows(rooms[other].anchor)).toBe(false);

        // The door opens. The next 5 Hz reveal tick reveals the room behind it …
        collision.setDoorState(doorIndex, DOOR_STATE.OPEN);
        let frames = 0;
        while (!system.model.revealed[other] && frames < 30) {
            expect(system.state().cornerDraws).toBe(1);
            tick();
            frames += 1;
        }
        expect(system.model.revealed[other]).toBe(1);
        expect(frames).toBeLessThanOrEqual(13); // ≤ one reveal interval (0.2 s at 60 fps)
        // … and the corner is painted in the same update, before the sensor (order 1200 of
        // the next frame) may show a contact there.
        expect(system.state().cornerDraws).toBe(2);
        expect(system.sensorMask.shows(rooms[other].anchor)).toBe(system.sensorMask.roomAt(rooms[other].anchor) === other);
        // Nothing new afterwards: no further forced draw.
        for (let i = 0; i < 60; i += 1) tick();
        expect(system.state().cornerDraws).toBe(2);
        system.dispose();
    });

    it("tickGame steps (no real frame) keep the forced draw for the next real frame", () => {
        const world = freshWorld(1);
        const start = world.playerStart;
        const ctx = { bus: new EventBus({ rethrow: true }), player: { camera: { position: { x: start.x, y: 1.7, z: start.z } }, yaw: 0 }, level: null };
        const rules = { ...MINIMAP_RULES, drawInterval: 1e9 };
        const system = createMinimapSystem(ctx, world, { document: fakeDocument(), window: null, rules, now: () => 0 });
        const real = { player: ctx.player, level: null, realFrame: true };
        const simulated = { player: ctx.player, level: null, realFrame: false };
        system.update(1 / 60, 0, real);
        expect(system.state().cornerDraws).toBe(1);
        // A simulated step into the next room: revealed in the model, drawn by no one yet.
        const door = world.doors.find((item) => item.a === world.startRoomId || item.b === world.startRoomId);
        const next = world.rooms.find((room) => room.id === (door.a === world.startRoomId ? door.b : door.a));
        ctx.player.camera.position.x = next.anchor.x;
        ctx.player.camera.position.z = next.anchor.z;
        system.update(0.2, 0.2, simulated);
        expect(system.state().revealedRoomIds).toContain(next.id);
        expect(system.state().cornerDraws).toBe(1);
        system.update(1 / 60, 0.22, real);
        expect(system.state().cornerDraws).toBe(2);
        system.dispose();
    });
});
