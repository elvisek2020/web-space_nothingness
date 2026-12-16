// [INT in F0, B from F1] WorldData v7 contract (05 §4.1, extended by 02 §11.2):
// shared constants, validateWorldData() and helpers of the world provider
// (world/plan-to-world.js for the v7 generator).
// No three.js, no DOM: importable in Node.
import { FEATURES, SPAWN_SAFE_RADIUS } from "../config.js";

/**
 * @typedef {{ x: number, z: number }} Vec2
 * @typedef {{ x: number, y: number, z: number }} Vec3
 * @typedef {{ minX: number, maxX: number, minZ: number, maxZ: number }} Bounds
 *
 * @typedef {object} Room
 * @property {string} id            unique ("room-N")
 * @property {number} index         position in world.rooms (walkGrid.roomIndex = index + 1)
 * @property {string} kind          ROOM_KINDS (unknown kinds are read as "hall")
 * @property {string} label         Czech label for HUD and minimap (v7: "C-07 OŠETŘOVNA", "CHODBA C-3")
 * @property {Bounds[]} rects       1..4 axis-aligned rectangles, coordinates in multiples of 0.5 m (v7: exactly 1)
 * @property {Bounds} bounds        union of rects
 * @property {Vec2} center
 * @property {Vec2} anchor          free point (aims for ≥ 1.0 m clearance; validated at 0.45 m)
 * @property {number} floorY
 * @property {number} ceilingY
 * @property {string[]} doors       door ids
 * @property {string[]} tags
 * @property {"normal"|"emergency"|"dark"|"flicker"} lightProfile
 * v7 additions (02 §11.2):
 * @property {string} [zone]        ZONE_KINDS: "room" | "corridor" | "junction" | "shaft"
 * @property {string} [type]        fine type (ROOM_TYPES / ZONE_TYPES key, e.g. "medbay", "mainCorridor")
 * @property {string} [code]        "C-07", "C-C3", "C-X2", "C-S1"
 * @property {number} [area]        m² of the zone rectangle
 * @property {string[]} [hullSides] sides touching the hull ("north" | "south" | "west" | "east")
 * @property {Vec2[]} [patrolPoints] anchor + up to 5 idle points (03 §8.4)
 * @property {number} [baseLight]   1.0 normal, 0.6 flicker, 0.55 emergency, 0.2 dark (03 §2.3-4)
 *
 * @typedef {object} Door
 * @property {string} id
 * @property {string} a             room id
 * @property {string} b             room id
 * @property {number} x
 * @property {number} z
 * @property {number} width
 * @property {"x"|"z"} axis         axis the opening lies along
 * @property {"open"|"bulkhead"|"airlock"} kind
 * v7 additions (02 §11.2):
 * @property {number} [index]       position in world.doors (collision.setDoorState index)
 * @property {string} [variant]     DOOR_VARIANTS
 * @property {number} [height]      opening height (m)
 * @property {"arena"|null} [lockGroup]
 * @property {Bounds} [rect]        passage in world coordinates; zero depth (minX === maxX or minZ === maxZ)
 *                                  for portals and hatches between a corridor segment and a junction
 *
 * @typedef {object} NavNode        05 §4.1 + v7 `index` (dense 0..N−1, id = "nav-<index>"), `clearance` (m),
 *                                  `doorId` on door nodes
 * @typedef {object} NavEdge        05 §4.1 + v7 `width` (Door.width on door edges, else 2 · min clearance, ≤ 8 m)
 * @typedef {object} Collider       collision.js#createCollider shape + v7 `top` (m) and `blocksSight` (03 §2.5-1);
 *                                  v7 colliders are all axis-aligned (yaw 0)
 * @typedef {object} VentLink       { id, a: { x, z, roomId, y, mount }, b: { … }, length } (02 §9.4, 03 §2.5-3)
 *
 * @typedef {object} WalkGrid       row-major, index = row * cols + col, row ↔ z, col ↔ x;
 *                                  cell (col, row) centre = (originX + (col + 0.5) * cellSize, originZ + (row + 0.5) * cellSize)
 * @property {0.5} cellSize
 * @property {number} originX
 * @property {number} originZ
 * @property {number} cols
 * @property {number} rows
 * @property {Uint8Array} cells      WALK_CELL: 0 empty, 1 floor, 2 floor blocked by static collision
 * @property {Uint16Array} roomIndex 0 = no room, otherwise Room.index + 1
 * @property {Float32Array} [clearance] v7: distance (m) to the nearest blocked cell (chamfer 3-4)
 * @property {Int16Array} [navNode]  v7: geodesically nearest nav node index, −1 = none
 *
 * @typedef {object} WorldRuntime   Non-serialised handle a world provider attaches as world.runtime
 *                                  (non-enumerable, see attachWorldRuntime). Not part of 05 §4.1:
 *                                  LevelRuntime needs a way to animate and dispose the sector geometry.
 * @property {((t: number) => void)|null} update          build animation of the sector (system "level", order 200)
 * @property {() => void} dispose                          removes the sector geometry from the scene
 *
 * WorldData itself: see 05 §4.1 (v7 part and game points as THREE.Vector3; the legacy
 * compatibility fields colliders, segmentParts, layoutGraph, navNodes and layout are gone since F2).
 * v7 additions on WorldData (02 §11.2, see world/plan-to-world.js): `features` (start yaw, terminal,
 * arena with doorIds, airlock with ventDirection, oxygen zone, survivors, escape), `objectives`
 * (static steps of 10.1), `spawnMeta` (aligned with spawnPoints), `signs`, `planStats`; runtime
 * `exploration` (minimap, 14.4) and `worldHooks` (doors/vents, 12.6) are attached by later steps.
 */

export const WORLD_GENERATORS = Object.freeze(["v7"]);

export const ROOM_KINDS = Object.freeze([
    "start", "corridor", "junction", "hall", "lab", "storage", "hangar",
    "greenhouse", "service", "command", "reactor", "cupola", "airlock", "boss",
    // v7 (02 §11.2); older consumers read unknown kinds as "hall"
    "medbay", "quarters", "shaft",
]);
/** v7 zone of a room (02 §4.5): every walkable area belongs to exactly one zone. */
export const ZONE_KINDS = Object.freeze(["room", "corridor", "junction", "shaft"]);
export const DOOR_KINDS = Object.freeze(["open", "bulkhead", "airlock"]);
export const DOOR_VARIANTS = Object.freeze(["standard", "wide", "blast", "hatch", "suite", "portal"]);
/** Runtime door state codes (same values as ai/defaults.js DOOR_STATE); kind "open" never closes. */
export const DOOR_STATE = Object.freeze({ OPEN: 0, CLOSED: 1, LOCKED: 2 });
export const DOOR_STATE_NAMES = Object.freeze(["open", "closed", "locked"]);
/** Minimum door widths of the v7 contract (02 §11.2, 05 §4.1). */
export const MIN_DOOR_WIDTH = 1.8;
export const MIN_ARENA_DOOR_WIDTH = 3.6;
export const DOOR_AXES = Object.freeze(["x", "z"]);
export const LIGHT_PROFILES = Object.freeze(["normal", "emergency", "dark", "flicker"]);
export const LIGHT_ANCHOR_KINDS = Object.freeze(["ceiling", "wall", "emergency", "console", "spot"]);
export const LIGHT_FLICKER_KINDS = Object.freeze(["none", "faulty", "pulse", "alarm"]);
export const NAV_NODE_KINDS = Object.freeze(["room", "door", "waypoint", "cover", "vent", "start", "boss"]);

export const WALK_CELL = Object.freeze({ EMPTY: 0, FLOOR: 1, BLOCKED: 2 });
export const WALK_CELL_SIZE = 0.5;
/** Radius the consistency rule (05 §4.1, rule 4) probes points with. */
export const CONTRACT_CLEARANCE = 0.45;
/** Steps of the sector objective flow in order (02 §10.1); terminal and escape are optional. */
export const OBJECTIVE_STEP_IDS = Object.freeze(["terminal", "arena", "boss", "clear", "escape"]);
/** Interaction reach of the objective terminal (02 §10.1: player ≤ 1.6 m from the terminal). */
export const TERMINAL_RADIUS = 1.6;
/** Survivors wait in a free corner (02 §10.6): walk-grid clearance at their point. */
export const SURVIVOR_CLEARANCE = 1.0;

export const COLLISION_METHODS = Object.freeze([
    "moveCircle", "isBlocked", "isWalkable", "roomAt", "hasLineOfSight",
    "nearbyColliders", "addDynamic", "removeDynamic",
]);
/**
 * Extra WorldCollision methods of the v7 grid implementation (02 §13; raycastCircle 01 §6.1 #4, B6;
 * isDoorShotBlocked(x, z, radius): only closed/locked door blockers, R1 of the v7 review).
 * Optional, not validated: moveCircleFrom(input, out) = moveCircle with the input in one record
 * (PERF-4); callers test for it and fall back to moveCircle.
 */
export const V7_COLLISION_METHODS = Object.freeze(["isShotBlocked", "isDoorShotBlocked", "setDoorState", "getDoorState", "raycastCircle"]);

/** Fields that never take part in the determinism comparison (rule 1). */
const SERIALIZE_OMIT = new Set([
    "collision", // live object with methods (05 §4.1 rule 1: "bez collision")
    "genMs", "buildMs", // timings
    "runtime", // WorldRuntime handle (non-enumerable anyway)
    "exploration", "worldHooks", "visibility", // v7 runtime state attached after generation
    "staticMeshes", // three.js meshes of the v7 build (04 R-B2)
]);

const MAX_ERRORS = 60;

/** walkGrid cell index of a world point, or -1 outside the grid. */
export function walkCellIndex(grid, x, z) {
    if (!grid) return -1;
    const col = Math.floor((x - grid.originX) / grid.cellSize);
    const row = Math.floor((z - grid.originZ) / grid.cellSize);
    if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return -1;
    return row * grid.cols + col;
}

/** Room id at a world point through walkGrid.roomIndex (O(1)); null outside every room. */
export function roomIdAt(grid, rooms, x, z) {
    const index = walkCellIndex(grid, x, z);
    if (index < 0) return null;
    const room = grid.roomIndex[index];
    return room ? rooms[room - 1]?.id ?? null : null;
}

/**
 * Attaches the provider's runtime handle as a non-enumerable `world.runtime`, so
 * JSON.stringify and the determinism test never see it.
 * @param {object} world
 * @param {WorldRuntime} runtime
 */
export function attachWorldRuntime(world, runtime) {
    Object.defineProperty(world, "runtime", {
        value: runtime,
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return world;
}

/**
 * Canonical JSON of a WorldData for the determinism rule (05 §4.1, rule 1):
 * without `collision`, timings and the runtime/three.js objects; Vector3 → {x, y, z},
 * typed arrays → plain arrays.
 * @returns {string}
 */
export function serializeWorldData(world) {
    const plain = {};
    Object.keys(world).forEach((key) => {
        if (!SERIALIZE_OMIT.has(key)) plain[key] = world[key];
    });
    return JSON.stringify(plain, (key, value) => {
        if (ArrayBuffer.isView(value)) return Array.from(value);
        if (typeof value === "function") return undefined;
        return value;
    });
}

function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}

function isHalfMetre(value) {
    return isFiniteNumber(value) && Math.abs(value * 2 - Math.round(value * 2)) < 1e-6;
}

function isBounds(value) {
    return Boolean(value)
        && isFiniteNumber(value.minX) && isFiniteNumber(value.maxX)
        && isFiniteNumber(value.minZ) && isFiniteNumber(value.maxZ)
        && value.minX <= value.maxX && value.minZ <= value.maxZ;
}

function isPoint(value) {
    return Boolean(value) && isFiniteNumber(value.x) && isFiniteNumber(value.z);
}

/**
 * Checks the binding rules of the WorldData v7 contract (05 §4.1): shape,
 * reachability (rule 3), consistency (rule 4) and safe start (rule 5).
 * Determinism (rule 1), purity (rule 2) and the time budget (rule 6) are
 * checked by tests/unit/world-contract.test.js, not at runtime.
 *
 * @param {object} world WorldData
 * @param {{ spawnSafeRadius?: number, clearance?: number, strictPoints?: boolean }} [options]
 *   strictPoints: rule-4 failures of gameplay points are errors (default true; false = warnings)
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function validateWorldData(world, options = {}) {
    const spawnSafeRadius = options.spawnSafeRadius ?? SPAWN_SAFE_RADIUS;
    const clearance = options.clearance ?? CONTRACT_CLEARANCE;
    const strictPoints = options.strictPoints ?? true;
    const errors = [];
    const warnings = [];
    const error = (message) => {
        if (errors.length < MAX_ERRORS) errors.push(message);
    };
    const warn = (message) => {
        if (warnings.length < MAX_ERRORS) warnings.push(message);
    };

    if (!world || typeof world !== "object") {
        return { ok: false, errors: ["world is not an object"], warnings };
    }
    if (!WORLD_GENERATORS.includes(world.generator)) error(`unknown generator ${world.generator}`);
    if (!isFiniteNumber(world.seed)) error("seed must be a finite number");
    if (!isFiniteNumber(world.genMs) || !isFiniteNumber(world.buildMs)) error("genMs/buildMs must be finite");

    // --- collision (05 §4.2) ---
    const collision = world.collision;
    const collisionOk = Boolean(collision) && COLLISION_METHODS.every((name) => typeof collision[name] === "function");
    if (!collisionOk) error("collision must implement WorldCollision (05 §4.2)");
    else {
        if (!isBounds(collision.bounds)) error("collision.bounds must be Bounds");
        if (!Array.isArray(collision.colliders)) error("collision.colliders must be an array");
        if (!isFiniteNumber(collision.version)) error("collision.version must be a finite number (03 §2.5-2)");
    }

    // --- rooms ---
    const rooms = Array.isArray(world.rooms) ? world.rooms : [];
    if (!rooms.length) error("rooms must be a non-empty array");
    const roomById = new Map();
    rooms.forEach((room, index) => {
        const name = `room ${room?.id ?? index}`;
        if (!room || typeof room.id !== "string" || !room.id) {
            error(`room #${index} needs a string id`);
            return;
        }
        if (roomById.has(room.id)) error(`duplicate room id ${room.id}`);
        roomById.set(room.id, room);
        if (room.index !== index) error(`${name}: index ${room.index} ≠ position ${index}`);
        if (!ROOM_KINDS.includes(room.kind)) warn(`${name}: unknown kind ${room.kind} (read as hall)`);
        if (typeof room.label !== "string" || !room.label) error(`${name}: label must be a non-empty string`);
        if (!Array.isArray(room.rects) || room.rects.length < 1 || room.rects.length > 4) {
            error(`${name}: rects must hold 1–4 rectangles`);
        } else {
            room.rects.forEach((rect) => {
                if (!isBounds(rect)) error(`${name}: invalid rect`);
                else if (![rect.minX, rect.maxX, rect.minZ, rect.maxZ].every(isHalfMetre)) {
                    error(`${name}: rect not on the 0.5 m grid`);
                }
            });
        }
        if (!isBounds(room.bounds)) error(`${name}: invalid bounds`);
        if (!isPoint(room.center)) error(`${name}: invalid center`);
        if (!isPoint(room.anchor)) error(`${name}: invalid anchor`);
        if (!isFiniteNumber(room.floorY) || !isFiniteNumber(room.ceilingY) || room.ceilingY <= room.floorY) {
            error(`${name}: invalid floorY/ceilingY`);
        }
        if (!Array.isArray(room.doors)) error(`${name}: doors must be an array`);
        if (!Array.isArray(room.tags)) error(`${name}: tags must be an array`);
        if (!LIGHT_PROFILES.includes(room.lightProfile)) error(`${name}: invalid lightProfile ${room.lightProfile}`);
    });

    // --- doors ---
    const doors = Array.isArray(world.doors) ? world.doors : null;
    const doorById = new Map();
    if (!doors) error("doors must be an array");
    (doors || []).forEach((door, index) => {
        const name = `door ${door?.id ?? index}`;
        if (!door || typeof door.id !== "string") {
            error(`door #${index} needs a string id`);
            return;
        }
        if (doorById.has(door.id)) error(`duplicate door id ${door.id}`);
        doorById.set(door.id, door);
        if (!roomById.has(door.a) || !roomById.has(door.b)) error(`${name}: a/b must be existing rooms`);
        if (door.a === door.b) error(`${name}: connects a room with itself`);
        if (!isPoint(door)) error(`${name}: invalid position`);
        if (!isFiniteNumber(door.width) || door.width <= 0) error(`${name}: width must be positive`);
        if (!DOOR_AXES.includes(door.axis)) error(`${name}: axis must be "x" or "z"`);
        if (!DOOR_KINDS.includes(door.kind)) error(`${name}: invalid kind ${door.kind}`);
    });
    rooms.forEach((room) => {
        (room?.doors || []).forEach((doorId) => {
            const door = doorById.get(doorId);
            if (!door) error(`room ${room.id}: unknown door ${doorId}`);
            else if (door.a !== room.id && door.b !== room.id) error(`room ${room.id}: door ${doorId} does not touch it`);
        });
    });

    // --- nav ---
    const nodes = Array.isArray(world.nav?.nodes) ? world.nav.nodes : [];
    const edges = Array.isArray(world.nav?.edges) ? world.nav.edges : [];
    if (!nodes.length) error("nav.nodes must be a non-empty array");
    const nodeById = new Map();
    nodes.forEach((node, index) => {
        if (!node || typeof node.id !== "string") {
            error(`nav node #${index} needs a string id`);
            return;
        }
        if (nodeById.has(node.id)) error(`duplicate nav node ${node.id}`);
        nodeById.set(node.id, node);
        if (!isPoint(node)) error(`nav node ${node.id}: invalid position`);
        if (node.roomId !== null && !roomById.has(node.roomId)) error(`nav node ${node.id}: unknown room ${node.roomId}`);
        if (!NAV_NODE_KINDS.includes(node.kind)) warn(`nav node ${node.id}: unknown kind ${node.kind}`);
    });
    const adjacency = new Map();
    edges.forEach((edge, index) => {
        if (!edge || !nodeById.has(edge.from) || !nodeById.has(edge.to)) {
            error(`nav edge #${index}: from/to must be existing nodes`);
            return;
        }
        if (!isFiniteNumber(edge.cost) || edge.cost < 0) error(`nav edge #${index}: cost must be ≥ 0`);
        if (edge.doorId !== undefined && !doorById.has(edge.doorId)) error(`nav edge #${index}: unknown door ${edge.doorId}`);
        if (edge.ventOnly) return;
        if (!adjacency.has(edge.from)) adjacency.set(edge.from, []);
        if (!adjacency.has(edge.to)) adjacency.set(edge.to, []);
        adjacency.get(edge.from).push(edge.to);
        adjacency.get(edge.to).push(edge.from);
    });

    // --- start / boss ---
    if (!roomById.has(world.startRoomId)) error(`startRoomId ${world.startRoomId} is not a room`);
    if (world.bossRoomId !== null && !roomById.has(world.bossRoomId)) error(`bossRoomId ${world.bossRoomId} is not a room`);

    // Rule 3: every room reachable from the start room over walkable edges.
    if (roomById.has(world.startRoomId) && nodes.length) {
        const queue = nodes.filter((node) => node.roomId === world.startRoomId).map((node) => node.id);
        if (!queue.length) error(`start room ${world.startRoomId} has no nav node`);
        const seen = new Set(queue);
        for (let head = 0; head < queue.length; head += 1) {
            (adjacency.get(queue[head]) || []).forEach((next) => {
                if (!seen.has(next)) {
                    seen.add(next);
                    queue.push(next);
                }
            });
        }
        const reachedRooms = new Set();
        seen.forEach((id) => {
            const roomId = nodeById.get(id)?.roomId;
            if (roomId) reachedRooms.add(roomId);
        });
        rooms.forEach((room) => {
            if (room?.id && !reachedRooms.has(room.id)) error(`room ${room.id} is not reachable from the start room`);
        });
    }

    // --- patrol routes, cover, vents, ceiling anchors ---
    if (!Array.isArray(world.patrolRoutes)) error("patrolRoutes must be an array");
    (world.patrolRoutes || []).forEach((route, index) => {
        if (!route || typeof route.id !== "string") error(`patrol route #${index} needs an id`);
        if (!Array.isArray(route?.nodeIds) || !route.nodeIds.every((id) => nodeById.has(id))) {
            error(`patrol route ${route?.id ?? index}: nodeIds must be nav nodes`);
        }
        if (!Array.isArray(route?.roomIds) || !route.roomIds.every((id) => roomById.has(id))) {
            error(`patrol route ${route?.id ?? index}: roomIds must be rooms`);
        }
        if (typeof route?.loop !== "boolean") error(`patrol route ${route?.id ?? index}: loop must be boolean`);
    });
    if (!Array.isArray(world.coverPoints)) error("coverPoints must be an array");
    if (!Array.isArray(world.vents)) error("vents must be an array");
    if (!Array.isArray(world.ceilingAnchors) || !world.ceilingAnchors.every((p) => isPoint(p) && isFiniteNumber(p.y))) {
        error("ceilingAnchors must be Vec3[]");
    }

    // --- light anchors (05 §4.4) ---
    const anchorIds = new Set();
    if (!Array.isArray(world.lightAnchors)) error("lightAnchors must be an array");
    (world.lightAnchors || []).forEach((anchor, index) => {
        const name = `light anchor ${anchor?.id ?? index}`;
        if (!anchor || typeof anchor.id !== "string") {
            error(`light anchor #${index} needs an id`);
            return;
        }
        if (anchorIds.has(anchor.id)) error(`duplicate light anchor ${anchor.id}`);
        anchorIds.add(anchor.id);
        if (!isPoint(anchor) || !isFiniteNumber(anchor.y)) error(`${name}: invalid position`);
        if (!roomById.has(anchor.roomId)) error(`${name}: unknown room ${anchor.roomId}`);
        if (!LIGHT_ANCHOR_KINDS.includes(anchor.kind)) error(`${name}: invalid kind ${anchor.kind}`);
        if (!Number.isInteger(anchor.color) || anchor.color < 0) error(`${name}: color must be an integer`);
        if (!isFiniteNumber(anchor.intensity) || anchor.intensity < 0) error(`${name}: intensity must be ≥ 0`);
        if (!isFiniteNumber(anchor.range) || anchor.range <= 0) error(`${name}: range must be positive`);
        if (anchor.decay !== 2) error(`${name}: decay must be 2`);
        if (!LIGHT_FLICKER_KINDS.includes(anchor.flicker)) error(`${name}: invalid flicker ${anchor.flicker}`);
        if (typeof anchor.castShadow !== "boolean") error(`${name}: castShadow must be boolean`);
        if (anchor.fixtureId !== null && typeof anchor.fixtureId !== "string") error(`${name}: fixtureId must be string|null`);
    });

    // --- walk grid ---
    const grid = world.walkGrid;
    if (!grid || grid.cellSize !== WALK_CELL_SIZE) error("walkGrid.cellSize must be 0.5");
    else if (!Number.isInteger(grid.cols) || !Number.isInteger(grid.rows) || grid.cols < 1 || grid.rows < 1
        || !isFiniteNumber(grid.originX) || !isFiniteNumber(grid.originZ)) {
        error("walkGrid needs integer cols/rows and a finite origin");
    } else {
        const size = grid.cols * grid.rows;
        if (!(grid.cells instanceof Uint8Array) || grid.cells.length !== size) error("walkGrid.cells must be a Uint8Array of cols × rows");
        if (!(grid.roomIndex instanceof Uint16Array) || grid.roomIndex.length !== size) {
            error("walkGrid.roomIndex must be a Uint16Array of cols × rows");
        } else {
            for (let index = 0; index < size; index += 1) {
                if (grid.roomIndex[index] > rooms.length) {
                    error("walkGrid.roomIndex points past world.rooms");
                    break;
                }
            }
        }
        if (grid.cells instanceof Uint8Array) {
            for (let index = 0; index < grid.cells.length; index += 1) {
                if (grid.cells[index] > WALK_CELL.BLOCKED) {
                    error("walkGrid.cells holds values other than 0, 1, 2");
                    break;
                }
            }
        }
    }

    // --- size, validation, game points ---
    if (!world.size || !isFiniteNumber(world.size.width) || !isFiniteNumber(world.size.depth)
        || !isFiniteNumber(world.size.walkableArea) || world.size.walkableArea <= 0) {
        error("size needs finite width, depth and a positive walkableArea");
    }
    if (!world.layoutValidation || typeof world.layoutValidation.ok !== "boolean" || !Array.isArray(world.layoutValidation.errors)) {
        error("layoutValidation must be { ok, errors }");
    }
    if (!isBounds(world.bounds)) error("bounds must be Bounds");
    if (!isFiniteNumber(world.floorY) || !isFiniteNumber(world.ceilingY)) error("floorY/ceilingY must be finite");
    ["spawnPoints", "pickupPoints", "floorPoints", "barrelPoints", "survivorPoints", "ammoPoints"]
        .forEach((key) => {
            if (!Array.isArray(world[key])) error(`${key} must be an array`);
        });
    if (world.bossArena) {
        if (!isPoint(world.bossArena.center) || !isFiniteNumber(world.bossArena.radius)) error("bossArena needs center and radius");
        if (world.bossArena.roomId !== world.bossRoomId) error("bossArena.roomId must equal bossRoomId");
    } else if (world.bossArena !== null) {
        error("bossArena must be an object or null");
    }

    if (world.generator === "v7") {
        validateV7Additions(world, { rooms, roomById, doors: doors || [], doorById, nodes, edges, collisionOk, error, warn });
    }

    // Rule 4: gameplay points on the floor and not blocked at 0.45 m.
    if (collisionOk) {
        const checkPoint = (label, point, strict = strictPoints) => {
            if (!isPoint(point)) {
                error(`${label}: invalid point`);
                return;
            }
            const report = strict ? error : warn;
            if (!collision.isWalkable(point.x, point.z)) report(`${label} (${point.x.toFixed(2)}, ${point.z.toFixed(2)}) is not on the floor`);
            else if (collision.isBlocked(point.x, point.z, clearance)) {
                report(`${label} (${point.x.toFixed(2)}, ${point.z.toFixed(2)}) is blocked at ${clearance} m`);
            }
        };
        // Room anchors come from the provider itself: always strict.
        rooms.forEach((room) => room && isPoint(room.anchor) && checkPoint(`room ${room.id} anchor`, room.anchor, true));
        checkPoint("playerStart", world.playerStart);
        (world.spawnPoints || []).forEach((point, index) => checkPoint(`spawnPoints[${index}]`, point));
        (world.pickupPoints || []).forEach((point, index) => checkPoint(`pickupPoints[${index}]`, point));
        (world.barrelPoints || []).forEach((point, index) => checkPoint(`barrelPoints[${index}]`, point));
        (world.survivorPoints || []).forEach((point, index) => checkPoint(`survivorPoints[${index}]`, point));
        if (world.oxygenZone) checkPoint("oxygenZone centre", { x: world.oxygenZone.centerX, z: world.oxygenZone.centerZ });
        if (world.escapePoint) checkPoint("escapePoint", world.escapePoint);
        if (world.bossArena && isPoint(world.bossArena.center)) checkPoint("bossArena centre", world.bossArena.center);
        if (isPoint(world.playerStart) && roomById.has(world.startRoomId)) {
            const startRoom = collision.roomAt(world.playerStart.x, world.playerStart.z);
            if (startRoom !== world.startRoomId) warn(`playerStart lies in ${startRoom}, startRoomId is ${world.startRoomId}`);
        }
    }

    // Rule 5: safe start.
    if (isPoint(world.playerStart)) {
        (world.spawnPoints || []).forEach((point, index) => {
            if (!isPoint(point)) return;
            const distance = Math.hypot(point.x - world.playerStart.x, point.z - world.playerStart.z);
            if (distance < spawnSafeRadius - 1e-9) {
                error(`spawnPoints[${index}] is ${distance.toFixed(2)} m from playerStart (< ${spawnSafeRadius} m)`);
            }
        });
    }

    return { ok: errors.length === 0, errors, warnings };
}

function isRectOverlap(a, b) {
    return a.minX < b.maxX - 1e-9 && b.minX < a.maxX - 1e-9 && a.minZ < b.maxZ - 1e-9 && b.minZ < a.maxZ - 1e-9;
}

/**
 * v7-only rules (02 §11.2): one rect per zone, zones do not overlap, door widths
 * (≥ 1.8 m, arena ≥ 3.6 m) and the shape of the additive fields.
 */
function validateV7Additions(world, { rooms, roomById, doors, doorById, nodes, edges, collisionOk, error, warn }) {
    // --- rooms / zones ---
    rooms.forEach((room) => {
        if (!room || typeof room.id !== "string") return;
        const name = `room ${room.id}`;
        if (!Array.isArray(room.rects) || room.rects.length !== 1) error(`v7: ${name} must have exactly one rect`);
        if (!ZONE_KINDS.includes(room.zone)) error(`v7: ${name}: invalid zone ${room.zone}`);
        if (typeof room.type !== "string" || !room.type) error(`v7: ${name}: type must be a string`);
        if (typeof room.code !== "string" || !room.code) error(`v7: ${name}: code must be a string`);
        if (!isFiniteNumber(room.area) || room.area <= 0) error(`v7: ${name}: area must be positive`);
        if (!Array.isArray(room.hullSides)) error(`v7: ${name}: hullSides must be an array`);
        if (!Array.isArray(room.patrolPoints) || !room.patrolPoints.every(isPoint)) error(`v7: ${name}: patrolPoints must be Vec2[]`);
        if (!isFiniteNumber(room.baseLight)) error(`v7: ${name}: baseLight must be finite`);
    });
    for (let i = 0; i < rooms.length; i += 1) {
        const a = rooms[i]?.rects?.[0];
        if (!isBounds(a)) continue;
        for (let j = i + 1; j < rooms.length; j += 1) {
            const b = rooms[j]?.rects?.[0];
            if (isBounds(b) && isRectOverlap(a, b)) error(`v7: zones ${rooms[i].id} and ${rooms[j].id} overlap`);
        }
    }

    // --- doors ---
    doors.forEach((door, index) => {
        if (!door || typeof door.id !== "string") return;
        const name = `door ${door.id}`;
        const arena = world.bossRoomId !== null && (door.a === world.bossRoomId || door.b === world.bossRoomId);
        const min = arena ? MIN_ARENA_DOOR_WIDTH : MIN_DOOR_WIDTH;
        if (isFiniteNumber(door.width) && door.width < min - 1e-9) error(`v7: ${name}: width ${door.width} < ${min} m`);
        if (door.index !== index) error(`v7: ${name}: index ${door.index} ≠ position ${index}`);
        if (!DOOR_VARIANTS.includes(door.variant)) error(`v7: ${name}: invalid variant ${door.variant}`);
        if (!isFiniteNumber(door.height) || door.height <= 0) error(`v7: ${name}: height must be positive`);
        if (door.lockGroup !== null && door.lockGroup !== "arena") error(`v7: ${name}: lockGroup must be "arena" or null`);
        if (!isBounds(door.rect)) error(`v7: ${name}: rect must be Bounds`);
    });

    // --- nav ---
    nodes.forEach((node, index) => {
        if (!node || typeof node.id !== "string") return;
        if (node.index !== index) error(`v7: nav node ${node.id}: index ${node.index} ≠ position ${index}`);
        if (!isFiniteNumber(node.clearance) || node.clearance < 0) error(`v7: nav node ${node.id}: clearance must be ≥ 0`);
        if (node.doorId !== undefined && !doorById.has(node.doorId)) error(`v7: nav node ${node.id}: unknown door ${node.doorId}`);
    });
    edges.forEach((edge, index) => {
        if (edge && (!isFiniteNumber(edge.width) || edge.width <= 0)) error(`v7: nav edge #${index}: width must be positive`);
    });

    // --- colliders (03 §2.5-1) ---
    if (collisionOk && Array.isArray(world.collision.colliders)) {
        world.collision.colliders.forEach((collider, index) => {
            const name = `collider ${collider?.id ?? index}`;
            if (!isBounds(collider)) {
                error(`v7: ${name}: invalid AABB`);
                return;
            }
            if ((collider.yaw ?? 0) !== 0) error(`v7: ${name}: must be axis-aligned (yaw 0)`);
            if (!isFiniteNumber(collider.top)) error(`v7: ${name}: top must be finite`);
            if (typeof collider.blocksSight !== "boolean") error(`v7: ${name}: blocksSight must be boolean`);
        });
        V7_COLLISION_METHODS.forEach((method) => {
            if (typeof world.collision[method] !== "function") error(`v7: collision.${method} is missing`);
        });
    }

    // --- walk grid additions ---
    const grid = world.walkGrid;
    if (grid && Number.isInteger(grid.cols) && Number.isInteger(grid.rows)) {
        const size = grid.cols * grid.rows;
        if (!(grid.clearance instanceof Float32Array) || grid.clearance.length !== size) error("v7: walkGrid.clearance must be a Float32Array of cols × rows");
        if (!(grid.navNode instanceof Int16Array) || grid.navNode.length !== size) error("v7: walkGrid.navNode must be an Int16Array of cols × rows");
        else {
            for (let k = 0; k < size; k += 1) {
                if (grid.navNode[k] >= nodes.length) {
                    error("v7: walkGrid.navNode points past nav.nodes");
                    break;
                }
            }
        }
    }

    // --- vents (02 §9.4, 03 §2.5-3) and cover ---
    (Array.isArray(world.vents) ? world.vents : []).forEach((link, index) => {
        const name = `vent ${link?.id ?? index}`;
        if (!link || typeof link.id !== "string") error(`v7: vent #${index} needs an id`);
        ["a", "b"].forEach((end) => {
            const point = link?.[end];
            if (!isPoint(point) || !isFiniteNumber(point.y) || typeof point.mount !== "string") error(`v7: ${name}.${end}: needs x, z, y and mount`);
            else if (!roomById.has(point.roomId)) error(`v7: ${name}.${end}: unknown room ${point.roomId}`);
        });
        if (!isFiniteNumber(link?.length) || link.length <= 0) error(`v7: ${name}: length must be positive`);
    });
    (Array.isArray(world.coverPoints) ? world.coverPoints : []).forEach((point, index) => {
        if (!isPoint(point) || !isFiniteNumber(point.nx) || !isFiniteNumber(point.nz) || !roomById.has(point.roomId)) {
            error(`v7: coverPoints[${index}] needs x, z, nx, nz and an existing roomId`);
        }
    });

    // --- features, objectives, spawn meta, signs (02 §10, §11.2) ---
    const features = world.features;
    if (!features || typeof features !== "object") error("v7: features must be an object");
    else {
        if (!isPoint(features.playerStart) || !isFiniteNumber(features.playerStart.yaw)) error("v7: features.playerStart needs x, z and yaw");
        const arena = features.arena;
        if (world.bossRoomId !== null) {
            if (!arena || arena.roomId !== world.bossRoomId) error("v7: features.arena.roomId must equal bossRoomId");
            else if (!Array.isArray(arena.doorIds) || !arena.doorIds.length || !arena.doorIds.every((id) => doorById.has(id))) {
                error("v7: features.arena.doorIds must be existing doors");
            }
        }
        if (features.objective !== null) {
            if (!features.objective || !roomById.has(features.objective.roomId) || !isPoint(features.objective.terminal)
                || !isPoint(features.objective.interact)) {
                error("v7: features.objective needs roomId, terminal and interact");
            }
        }
        if (features.airlock !== null && features.airlock !== undefined) {
            const airlock = features.airlock;
            if (!roomById.has(airlock.roomId) || !doorById.has(airlock.doorId) || !isPoint(airlock.panel) || !isPoint(airlock.ventDirection)) {
                error("v7: features.airlock needs roomId, doorId, panel and ventDirection");
            }
        }
        (Array.isArray(features.survivors) ? features.survivors : []).forEach((survivor, index) => {
            if (!isPoint(survivor) || !roomById.has(survivor.roomId)) error(`v7: features.survivors[${index}] needs x, z and roomId`);
        });
    }
    if (!Array.isArray(world.objectives) || !world.objectives.length
        || !world.objectives.every((step) => step && typeof step.id === "string" && typeof step.label === "string" && step.label)) {
        error("v7: objectives must be a non-empty array of { id, label }");
    }
    if (!Array.isArray(world.spawnMeta) || world.spawnMeta.length !== (world.spawnPoints || []).length) {
        error("v7: spawnMeta must align with spawnPoints");
    } else {
        world.spawnMeta.forEach((meta, index) => {
            if (!meta || !roomById.has(meta.roomId) || !isFiniteNumber(meta.weight) || typeof meta.stalkerOk !== "boolean") {
                error(`v7: spawnMeta[${index}] needs roomId, weight and stalkerOk`);
            }
        });
    }
    if (!Array.isArray(world.signs)) error("v7: signs must be an array");
    if (world.exploration !== undefined && (world.exploration === null || typeof world.exploration !== "object")) warn("v7: exploration should be an object");
    validateV7Features(world, { roomById, doorById, collisionOk, error });
}

function samePoint(a, b) {
    return Boolean(a && b) && Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.z - b.z) < 1e-6;
}

/**
 * Sector features of the v7 world (02 §10.1–10.7, B4): arena doors, terminal, airlock,
 * oxygen zone, survivors, escape and the objective steps agree with each other, with the
 * rooms and with the game points (airlockPosition, oxygenZone, survivorPoints, escapePoint).
 */
function validateV7Features(world, { roomById, doorById, collisionOk, error }) {
    const features = world.features;
    if (!features || typeof features !== "object") return;
    const collision = collisionOk ? world.collision : null;
    const roomAt = (point) => collision?.roomAt(point.x, point.z) ?? null;
    const free = (label, point, roomId) => {
        if (!collision || !isPoint(point)) return;
        if (!collision.isWalkable(point.x, point.z)) error(`v7: ${label} is not on the floor`);
        else if (collision.isBlocked(point.x, point.z, CONTRACT_CLEARANCE)) error(`v7: ${label} is blocked at ${CONTRACT_CLEARANCE} m`);
        if (roomId !== undefined && roomAt(point) !== roomId) error(`v7: ${label} lies in ${roomAt(point)}, not in ${roomId}`);
    };

    // Arena (10.2): exactly the doors of the boss room, all lockable (kind ≠ open, lockGroup "arena").
    const arena = features.arena;
    if (arena && world.bossRoomId !== null && roomById.has(arena.roomId)) {
        const touching = [];
        doorById.forEach((door) => {
            if (door.a === arena.roomId || door.b === arena.roomId) touching.push(door.id);
        });
        const listed = Array.isArray(arena.doorIds) ? [...arena.doorIds] : [];
        if (touching.sort().join("|") !== listed.sort().join("|")) error("v7: features.arena.doorIds must be exactly the doors of the arena");
        listed.forEach((id) => {
            const door = doorById.get(id);
            if (door && (door.kind === "open" || door.lockGroup !== "arena")) {
                error(`v7: arena door ${id} must be lockable (kind not "open", lockGroup "arena")`);
            }
        });
        if (!isFiniteNumber(arena.radius) || arena.radius <= 0) error("v7: features.arena.radius must be positive");
    }

    // Terminal (10.1): own room (not the start, not the arena), free interaction point within reach.
    const objective = features.objective;
    if (objective && roomById.has(objective.roomId) && isPoint(objective.terminal) && isPoint(objective.interact)) {
        if (objective.roomId === world.bossRoomId || objective.roomId === world.startRoomId) {
            error("v7: the objective terminal must not stand in the start room or the arena");
        }
        free("features.objective.interact", objective.interact, objective.roomId);
        const reach = Math.hypot(objective.interact.x - objective.terminal.x, objective.interact.z - objective.terminal.z);
        if (reach > TERMINAL_RADIUS) error(`v7: the terminal interaction point is ${reach.toFixed(2)} m from the terminal (> ${TERMINAL_RADIUS} m)`);
    }

    // Airlock (10.4): airlock room with one airlock door; the panel stands on the corridor side.
    const airlock = features.airlock;
    if (airlock && roomById.has(airlock.roomId) && doorById.has(airlock.doorId) && isPoint(airlock.panel)) {
        const room = roomById.get(airlock.roomId);
        const door = doorById.get(airlock.doorId);
        if (room.kind !== "airlock" && !(room.tags || []).includes("airlock")) error("v7: features.airlock.roomId must be an airlock room");
        if (door.kind !== "airlock" || (door.a !== airlock.roomId && door.b !== airlock.roomId)) {
            error("v7: features.airlock.doorId must be the airlock door of the airlock room");
        } else {
            const corridor = door.a === airlock.roomId ? door.b : door.a;
            if (collision && roomAt(airlock.panel) !== corridor) error("v7: the airlock panel must stand on the corridor side of the airlock door");
        }
        if (!samePoint(world.airlockPosition, airlock.panel)) error("v7: airlockPosition must be the airlock panel");
        if (isPoint(airlock.interact)) {
            free("features.airlock.interact", airlock.interact);
            const reach = Math.hypot(airlock.interact.x - airlock.panel.x, airlock.interact.z - airlock.panel.z);
            if (reach > FEATURES.airlock.interactionRadius) error("v7: the airlock interaction point is out of the panel's reach");
        } else {
            error("v7: features.airlock.interact must be a point");
        }
        const vent = airlock.ventDirection;
        if (!isPoint(vent) || Math.abs(vent.x) + Math.abs(vent.z) !== 1 || vent.x * vent.z !== 0) {
            error("v7: features.airlock.ventDirection must be an axis unit vector");
        }
    } else if (!airlock && world.airlockPosition) {
        error("v7: airlockPosition without features.airlock");
    }

    // Oxygen zone (10.5): the noOxygen room shrunk by 0.5 m, centre = room anchor.
    const oxygen = features.oxygenZone;
    if (oxygen) {
        const room = roomById.get(oxygen.roomId);
        if (!room || !(room.tags || []).includes("noOxygen")) {
            error("v7: features.oxygenZone.roomId must be a room tagged noOxygen");
        } else if (isBounds(room.bounds)) {
            const b = room.bounds;
            if (!(oxygen.minX >= b.minX && oxygen.maxX <= b.maxX && oxygen.minZ >= b.minZ && oxygen.maxZ <= b.maxZ
                && oxygen.minX < oxygen.maxX && oxygen.minZ < oxygen.maxZ)) {
                error("v7: the oxygen zone must lie inside its room");
            }
            if (!(oxygen.centerX >= oxygen.minX && oxygen.centerX <= oxygen.maxX && oxygen.centerZ >= oxygen.minZ && oxygen.centerZ <= oxygen.maxZ)) {
                error("v7: the oxygen zone centre must lie inside the zone");
            }
        }
        const zone = world.oxygenZone;
        if (!zone || ["minX", "maxX", "minZ", "maxZ", "centerX", "centerZ"].some((key) => zone[key] !== oxygen[key])) {
            error("v7: oxygenZone must equal features.oxygenZone");
        }
    } else if (world.oxygenZone) {
        error("v7: oxygenZone without features.oxygenZone");
    }

    // Survivors (10.6): one per survivor room, never in the arena or without oxygen, in a free corner.
    const survivors = Array.isArray(features.survivors) ? features.survivors : [];
    const survivorRooms = new Set();
    const grid = world.walkGrid;
    survivors.forEach((survivor, index) => {
        if (!isPoint(survivor) || !roomById.has(survivor.roomId)) return;
        const label = `features.survivors[${index}]`;
        const room = roomById.get(survivor.roomId);
        if (survivorRooms.has(survivor.roomId)) error(`v7: two survivors wait in ${survivor.roomId}`);
        survivorRooms.add(survivor.roomId);
        if (!(room.tags || []).includes("survivor")) error(`v7: ${label} must wait in a room tagged survivor`);
        if (survivor.roomId === world.bossRoomId || (room.tags || []).includes("noOxygen")) {
            error(`v7: ${label} must not wait in the arena or without oxygen`);
        }
        free(label, survivor, survivor.roomId);
        if (grid?.clearance instanceof Float32Array) {
            const cell = walkCellIndex(grid, survivor.x, survivor.z);
            if (cell < 0 || grid.clearance[cell] < SURVIVOR_CLEARANCE - 1e-6) error(`v7: ${label} needs ${SURVIVOR_CLEARANCE} m of clearance`);
        }
    });
    (Array.isArray(world.survivorPoints) ? world.survivorPoints : []).forEach((point, index) => {
        if (!samePoint(point, survivors[index])) error(`v7: survivorPoints[${index}] must be features.survivors[${index}]`);
    });

    // Escape (10.7): the escape bay outside the arena, the escapePoint and the step "escape".
    const escape = features.escape;
    const steps = Array.isArray(world.objectives) ? world.objectives : [];
    if (escape) {
        const room = roomById.get(escape.roomId);
        if (!room || !(room.tags || []).includes("escape")) error("v7: features.escape.roomId must be the escape bay (tag escape)");
        if (escape.roomId === world.bossRoomId) error("v7: the escape bay must not be the arena");
        if (!samePoint(world.escapePoint, escape)) error("v7: escapePoint must be features.escape");
    } else if (world.escapePoint) {
        error("v7: escapePoint without features.escape");
    }

    // Objective steps (10.1): terminal?, arena, boss, clear, escape?
    if (steps.length) {
        const expected = OBJECTIVE_STEP_IDS.filter((id) => (id === "terminal" ? Boolean(objective) : id === "escape" ? Boolean(escape) : true));
        const ids = steps.map((step) => step?.id);
        if (ids.join("|") !== expected.join("|")) error(`v7: objective steps must be ${expected.join(", ")} (got ${ids.join(", ")})`);
        const arenaStep = steps.find((step) => step?.id === "arena");
        if (arenaStep && arenaStep.roomId !== world.bossRoomId) error("v7: the arena step must lead to the boss room");
        const terminalStep = steps.find((step) => step?.id === "terminal");
        if (terminalStep && objective && !samePoint(terminalStep.target, objective.interact)) {
            error("v7: the terminal step must lead to the terminal's interaction point");
        }
        const escapeStep = steps.find((step) => step?.id === "escape");
        if (escapeStep && escape && !samePoint(escapeStep.target, escape)) error("v7: the escape step must lead to the escape point");
    }
}
