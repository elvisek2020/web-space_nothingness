// Level adapter (doc 03, 2): WorldData v7 (doc 05, 4.1) → the AI's own navigation
// data (AiNav): a CSR NavGraph with dense node indices, rooms, node tags, edge
// widths from a distance transform of walkGrid, room links for roomHops and the
// patrol routes as node index arrays (v7 generator, node kinds of table 2.1).
// Pure module: no three.js, no DOM; runs once per sector (≤ 15 ms for 1500 nodes
// and a 400 × 400 walk grid).

import { NODE_KIND, NODE_TAG, ROOM_LIGHT, SIZE_CLASS, SIZE_CLASS_WIDTH } from "./defaults.js";
import { buildNavGraph } from "./nav-graph.js";

/** v7 node kinds → internal kinds (doc 03, 2.1). */
export const V7_NODE_KINDS = Object.freeze({
    room: "room",
    waypoint: "room",
    start: "room",
    boss: "room",
    cover: "room",
    door: "door",
    corridor: "corridor",
    vent: "vent",
});

export const ADAPTER = Object.freeze({
    minEdgeWidth: 0.8, // narrower edges are dropped (validateAiNav warning)
    widthSample: 0.5, // clearance samples along an edge (m)
    ambushDoorDistance: 3,
    ceilingMaxHeight: 9,
    ceilingAnchorDistance: 3,
    nestClearanceMin: 1,
    nestClearanceMax: 2,
    noSpawnStartDistance: 15,
    junctionDoors: 3,
    darkLight: 0.3,
    // Edges longer than this get intermediate nodes every subdivideStep m, so sound
    // sources and listeners find a nav node close by (v7 graphs are dense and rarely need it).
    subdivideAbove: 4.5,
    subdivideStep: 3,
    // Vents (doc 03, 2.3-3): the grate hangs 0.05 m under the ceiling, the duct node 0.3 m;
    // the entry joins the nearest floor node ≤ 4 m (same room preferred); two ends in one
    // room ≤ 3 m apart share a grate (a vent network). Ducts fit the medium class (hunters,
    // dimmers, eels: profile.canVent decides who may enter).
    ventGrateDrop: 0.05,
    ventNodeDrop: 0.3,
    ventEntryMax: 4,
    ventShareDistance: 3,
    ventEntryClearance: 0.45,
    ventOtherRoomPenalty: 2,
    ventWidth: SIZE_CLASS_WIDTH[SIZE_CLASS.MEDIUM],
});

const NEST_ROOM_KINDS = new Set(["storage", "service", "reactor", "greenhouse"]);
const NO_SPAWN_ROOM_KINDS = new Set(["start", "airlock"]);
const SQRT2 = Math.SQRT2;

function now() {
    return globalThis.performance?.now?.() ?? 0;
}

/**
 * Two-pass chamfer distance transform of walkGrid.cells (doc 03, 2.3). Cells 0
 * (void) and 2 (floor blocked by a static collider) and everything outside the
 * grid are obstacles. Returns clearance in metres per cell: the distance from the
 * cell centre to the edge of the nearest obstacle cell (0 on obstacles).
 * @param {{ cellSize: number, cols: number, rows: number, cells: Uint8Array }} walkGrid
 * @returns {Float32Array}
 */
export function distanceTransform(walkGrid) {
    const { cols, rows, cells } = walkGrid;
    const cell = walkGrid.cellSize || 0.5;
    const total = cols * rows;
    const d = new Float32Array(total);
    const big = cols + rows + 2;
    for (let i = 0; i < total; i += 1) d[i] = cells[i] === 1 ? big : 0;
    // Forward pass (top-left → bottom-right); the border counts as an obstacle at distance 1.
    for (let r = 0; r < rows; r += 1) {
        const row = r * cols;
        for (let c = 0; c < cols; c += 1) {
            const i = row + c;
            let v = d[i];
            if (v === 0) continue;
            const left = c > 0 ? d[i - 1] + 1 : 1;
            const up = r > 0 ? d[i - cols] + 1 : 1;
            const upLeft = c > 0 && r > 0 ? d[i - cols - 1] + SQRT2 : SQRT2;
            const upRight = c < cols - 1 && r > 0 ? d[i - cols + 1] + SQRT2 : SQRT2;
            if (left < v) v = left;
            if (up < v) v = up;
            if (upLeft < v) v = upLeft;
            if (upRight < v) v = upRight;
            d[i] = v;
        }
    }
    // Backward pass.
    for (let r = rows - 1; r >= 0; r -= 1) {
        const row = r * cols;
        for (let c = cols - 1; c >= 0; c -= 1) {
            const i = row + c;
            let v = d[i];
            if (v === 0) continue;
            const right = c < cols - 1 ? d[i + 1] + 1 : 1;
            const down = r < rows - 1 ? d[i + cols] + 1 : 1;
            const downRight = c < cols - 1 && r < rows - 1 ? d[i + cols + 1] + SQRT2 : SQRT2;
            const downLeft = c > 0 && r < rows - 1 ? d[i + cols - 1] + SQRT2 : SQRT2;
            if (right < v) v = right;
            if (down < v) v = down;
            if (downRight < v) v = downRight;
            if (downLeft < v) v = downLeft;
            d[i] = v;
        }
    }
    for (let i = 0; i < total; i += 1) d[i] = d[i] > 0 ? Math.max(0, (d[i] - 0.5) * cell) : 0;
    return d;
}

/** Clearance (m) at a world point; 0 outside the grid. */
export function clearanceAt(walkGrid, clearance, x, z) {
    if (!walkGrid || !clearance) return Infinity;
    const cell = walkGrid.cellSize || 0.5;
    const c = Math.floor((x - walkGrid.originX) / cell + 1e-6);
    const r = Math.floor((z - walkGrid.originZ) / cell + 1e-6);
    if (c < 0 || r < 0 || c >= walkGrid.cols || r >= walkGrid.rows) return 0;
    return clearance[r * walkGrid.cols + c];
}

/** Smallest clearance along the segment, sampled every `step` metres (endpoints included). */
export function minClearanceAlong(walkGrid, clearance, ax, az, bx, bz, step = ADAPTER.widthSample) {
    const length = Math.sqrt((bx - ax) * (bx - ax) + (bz - az) * (bz - az));
    const samples = Math.max(1, Math.ceil(length / step));
    let best = Infinity;
    for (let i = 0; i <= samples; i += 1) {
        const t = i / samples;
        const value = clearanceAt(walkGrid, clearance, ax + (bx - ax) * t, az + (bz - az) * t);
        if (value < best) best = value;
    }
    return best;
}

function internalKind(kind) {
    return V7_NODE_KINDS[kind] ?? "room";
}

function rectArea(rect) {
    return Math.max(0, rect.maxX - rect.minX) * Math.max(0, rect.maxZ - rect.minZ);
}

function roomLight(room) {
    return ROOM_LIGHT[room?.lightProfile] ?? ROOM_LIGHT.normal;
}

/**
 * Vent entrances of a sector (doc 03, 2.2 AiVentEntrance and 2.3-3), appended to the
 * node and edge lists: per VentLink end a duct node above the grate (room −1) joined by
 * a "vent-entry" edge to the nearest floor node ≤ 4 m (same room preferred), and a
 * "vent" edge of link.length between the two duct nodes. Ends in one room ≤ 3 m apart
 * share the grate. A link with an end without a floor node is skipped (warning).
 * @returns {{ vents: object[], ventLinks: object[] }}
 */
function buildVents(world, nodes, ids, index, edges, rooms, roomIndex, warnings) {
    const vents = [];
    const ventLinks = [];
    const worldVents = world.vents ?? [];
    if (!worldVents.length) return { vents, ventLinks };
    const resolve = (end) => {
        const room = end?.roomId ? roomIndex.get(end.roomId) ?? -1 : -1;
        for (let i = 0; i < vents.length; i += 1) {
            const entrance = vents[i];
            if (entrance.roomIndex === room && Math.hypot(entrance.x - end.x, entrance.z - end.z) <= ADAPTER.ventShareDistance) {
                return { shared: entrance };
            }
        }
        let best = -1;
        let bestScore = Infinity;
        for (let i = 0; i < nodes.length; i += 1) {
            const node = nodes[i];
            if (node.kind !== "room" && node.kind !== "corridor") continue;
            const distance = Math.hypot(node.x - end.x, node.z - end.z);
            if (distance > ADAPTER.ventEntryMax) continue;
            if (Number.isFinite(node.clearance) && node.clearance < ADAPTER.ventEntryClearance) continue;
            const score = distance + (node.room === room ? 0 : ADAPTER.ventOtherRoomPenalty);
            if (score < bestScore) {
                bestScore = score;
                best = i;
            }
        }
        return best >= 0 ? { floorNode: best, room } : null;
    };
    const commit = (end, found, link, side) => {
        if (found.shared) {
            if (!found.shared.linkIds.includes(link.id)) found.shared.linkIds.push(link.id);
            return found.shared;
        }
        const room = found.room;
        const ceilingY = room >= 0 ? rooms[room].ceilingY : world.ceilingY ?? 6.85;
        const grateY = Number.isFinite(end.y) ? end.y : ceilingY - ADAPTER.ventGrateDrop;
        const ventNode = nodes.length;
        const id = `vent:${link.id}:${side}`;
        ids.push(id);
        index.set(id, ventNode);
        nodes.push({
            x: end.x,
            z: end.z,
            y: grateY - (ADAPTER.ventNodeDrop - ADAPTER.ventGrateDrop),
            kind: "vent",
            room: -1,
            clearance: Infinity,
            tags: 0,
            source: null,
            synthetic: true,
        });
        const floor = nodes[found.floorNode];
        edges.push({
            a: found.floorNode,
            b: ventNode,
            len: Math.max(0.5, Math.hypot(floor.x - end.x, floor.z - end.z)),
            width: ADAPTER.ventWidth,
            kind: "vent-entry",
            door: -1,
        });
        const entrance = {
            id: vents.length,
            linkId: link.id,
            linkIds: [link.id],
            ventNode,
            floorNode: found.floorNode,
            x: end.x,
            y: grateY,
            z: end.z,
            mount: end.mount ?? "ceiling",
            roomIndex: room,
            roomId: end.roomId ?? null,
        };
        vents.push(entrance);
        return entrance;
    };
    worldVents.forEach((link) => {
        const foundA = resolve(link.a);
        const foundB = resolve(link.b);
        if (!foundA || !foundB) {
            warnings.push(`vent ${link.id} skipped: no floor node within ${ADAPTER.ventEntryMax} m of an end`);
            return;
        }
        const a = commit(link.a, foundA, link, "a");
        const b = commit(link.b, foundB, link, "b");
        if (a === b) return;
        const straight = Math.hypot(a.x - b.x, a.z - b.z);
        const length = Number.isFinite(link.length) && link.length >= straight ? link.length : straight;
        edges.push({ a: a.ventNode, b: b.ventNode, len: length, width: ADAPTER.ventWidth, kind: "vent", door: -1 });
        ventLinks.push({ id: link.id, a: a.id, b: b.id, length });
    });
    return { vents, ventLinks };
}

/**
 * Builds the AI navigation data of a sector.
 * @param {object} world WorldData v7
 * @param {{ computeClearance?: boolean }} [options]
 * @returns {object} AiNav: { graph, ids, index, rooms, roomIndex, doors, doorIndex,
 *   clearance, startNode, startRoom, bossRoom, patrolRoutes, vents (AiVentEntrance[]),
 *   ventLinks, maxSizeClass, classReach, warnings, stats }
 */
export function fromWorldData(world, options = {}) {
    const started = now();
    const warnings = [];
    const walkGrid = world.walkGrid ?? null;
    const clearance = walkGrid && options.computeClearance !== false ? distanceTransform(walkGrid) : null;

    // --- rooms ---
    const worldRooms = world.rooms ?? [];
    const roomIndex = new Map();
    const rooms = worldRooms.map((room, index) => {
        roomIndex.set(room.id, index);
        const rects = room.rects?.length ? room.rects : room.bounds ? [room.bounds] : [];
        return {
            id: room.id,
            index,
            kind: room.kind,
            label: room.label ?? room.id,
            rects,
            bounds: room.bounds ?? rects[0] ?? null,
            center: room.center ?? { x: 0, z: 0 },
            anchor: room.anchor ?? room.center ?? { x: 0, z: 0 },
            floorY: room.floorY ?? world.floorY ?? 0,
            ceilingY: room.ceilingY ?? world.ceilingY ?? 6.85,
            nodeIds: [],
            doorNodeIds: [],
            doorCount: room.doors?.length ?? 0,
            baseLight: roomLight(room),
            area: rects.reduce((sum, rect) => sum + rectArea(rect), 0),
            isBossRoom: room.id === world.bossRoomId,
            tags: room.tags ?? [],
        };
    });

    // --- doors ---
    const worldDoors = world.doors ?? [];
    const doorIndex = new Map();
    const doors = worldDoors.map((door, index) => {
        doorIndex.set(door.id, index);
        return {
            id: door.id,
            index,
            a: roomIndex.get(door.a) ?? -1,
            b: roomIndex.get(door.b) ?? -1,
            x: door.x,
            z: door.z,
            width: door.width,
            kind: door.kind,
        };
    });
    const roomLinks = [];
    doors.forEach((door) => {
        if (door.a >= 0 && door.b >= 0 && door.a !== door.b) roomLinks.push([door.a, door.b]);
    });

    // --- nodes ---
    const navNodes = world.nav?.nodes ?? [];
    const ids = new Array(navNodes.length);
    const index = new Map();
    const nodes = navNodes.map((node, i) => {
        ids[i] = node.id;
        index.set(node.id, i);
        const room = node.roomId ? roomIndex.get(node.roomId) ?? -1 : -1;
        const kind = internalKind(node.kind);
        const floorY = room >= 0 ? rooms[room].floorY : world.floorY ?? 0;
        return {
            x: node.x,
            z: node.z,
            y: kind === "vent" && room >= 0 ? rooms[room].ceilingY - 0.3 : floorY,
            kind,
            room,
            clearance: clearance ? clearanceAt(walkGrid, clearance, node.x, node.z) : Infinity,
            tags: 0,
            source: node,
        };
    });
    nodes.forEach((node, i) => {
        if (node.room < 0) return;
        rooms[node.room].nodeIds.push(i);
        if (node.kind === "door") rooms[node.room].doorNodeIds.push(i);
    });

    // --- edges ---
    const edges = [];
    let dropped = 0;
    let subdivided = 0;
    const roomOfPoint = (x, z, fallback) => {
        if (!walkGrid?.roomIndex) return fallback;
        const cell = walkGrid.cellSize || 0.5;
        const c = Math.floor((x - walkGrid.originX) / cell + 1e-6);
        const r = Math.floor((z - walkGrid.originZ) / cell + 1e-6);
        if (c < 0 || r < 0 || c >= walkGrid.cols || r >= walkGrid.rows) return fallback;
        const value = walkGrid.roomIndex[r * walkGrid.cols + c];
        return value > 0 ? value - 1 : fallback;
    };
    /** Splits a long edge into pieces of ≤ subdivideStep m with new corridor/room nodes. */
    const pushEdge = (a, b, edge, width, kind, door) => {
        const na = nodes[a];
        const nb = nodes[b];
        const length = Number.isFinite(edge.cost) && edge.cost > 0 ? edge.cost : Math.hypot(nb.x - na.x, nb.z - na.z);
        const straight = Math.hypot(nb.x - na.x, nb.z - na.z);
        const pieces = kind !== "vent" && straight > ADAPTER.subdivideAbove ? Math.ceil(straight / ADAPTER.subdivideStep) : 1;
        if (pieces <= 1) {
            edges.push({ a, b, len: length, width, kind, door });
            return;
        }
        subdivided += 1;
        let previous = a;
        let previousRoom = na.room;
        let doorPlaced = door < 0;
        for (let k = 1; k <= pieces; k += 1) {
            let next = b;
            if (k < pieces) {
                const t = k / pieces;
                const x = na.x + (nb.x - na.x) * t;
                const z = na.z + (nb.z - na.z) * t;
                const room = roomOfPoint(x, z, t < 0.5 ? na.room : nb.room);
                next = nodes.length;
                ids.push(`${edge.from}~${edge.to}#${k}`);
                nodes.push({
                    x,
                    z,
                    y: room >= 0 ? rooms[room].floorY : world.floorY ?? 0,
                    kind: room >= 0 && rooms[room].kind !== "corridor" ? "room" : "corridor",
                    room,
                    clearance: clearance ? clearanceAt(walkGrid, clearance, x, z) : Infinity,
                    tags: 0,
                    source: null,
                    synthetic: true,
                });
            }
            const nextRoom = nodes[next].room;
            // The door sits on the piece that crosses the room boundary (else the middle piece).
            const crossing = !doorPlaced && (previousRoom !== nextRoom || k === Math.ceil(pieces / 2));
            if (crossing) doorPlaced = true;
            edges.push({ a: previous, b: next, len: length / pieces, width, kind: crossing ? kind : "walk", door: crossing ? door : -1 });
            previous = next;
            previousRoom = nextRoom;
        }
    };
    (world.nav?.edges ?? []).forEach((edge) => {
        const a = index.get(edge.from);
        const b = index.get(edge.to);
        if (a === undefined || b === undefined || a === b) {
            warnings.push(`edge ${edge.from}→${edge.to} references a missing node`);
            return;
        }
        const na = nodes[a];
        const nb = nodes[b];
        const door = edge.doorId !== undefined && edge.doorId !== null ? doorIndex.get(edge.doorId) ?? -1 : -1;
        let width = Infinity;
        if (Number.isFinite(edge.width)) width = edge.width;
        else if (door >= 0 && Number.isFinite(doors[door].width)) width = doors[door].width;
        else if (clearance) width = 2 * minClearanceAlong(walkGrid, clearance, na.x, na.z, nb.x, nb.z);
        if (width < ADAPTER.minEdgeWidth) {
            dropped += 1;
            warnings.push(`edge ${edge.from}→${edge.to} dropped: width ${width.toFixed(2)} m < ${ADAPTER.minEdgeWidth} m`);
            return;
        }
        pushEdge(a, b, edge, width, edge.ventOnly ? "vent" : door >= 0 ? "door" : "walk", door);
    });
    // Synthetic nodes join their rooms (tags below treat them like any floor node).
    for (let i = navNodes.length; i < nodes.length; i += 1) {
        const node = nodes[i];
        index.set(ids[i], i);
        if (node.room >= 0) rooms[node.room].nodeIds.push(i);
    }

    // --- vents (doc 03, 2.3-3): grate + duct node per end, vent-entry to the floor, vent between ends ---
    const { vents, ventLinks } = buildVents(world, nodes, ids, index, edges, rooms, roomIndex, warnings);

    // --- tags ---
    const start = world.playerStart ?? null;
    const ceilingAnchors = world.ceilingAnchors ?? [];
    nodes.forEach((node) => {
        const room = node.room >= 0 ? rooms[node.room] : null;
        let tags = 0;
        if (room) {
            const height = room.ceilingY - room.floorY;
            let ceilingOk = height <= ADAPTER.ceilingMaxHeight;
            if (ceilingOk && ceilingAnchors.length) {
                ceilingOk = ceilingAnchors.some((anchor) => {
                    const dx = anchor.x - node.x;
                    const dz = anchor.z - node.z;
                    return dx * dx + dz * dz <= ADAPTER.ceilingAnchorDistance * ADAPTER.ceilingAnchorDistance;
                });
            }
            if (ceilingOk) tags |= NODE_TAG.CEILING_OK;
            if (room.doorCount >= ADAPTER.junctionDoors) tags |= NODE_TAG.JUNCTION;
            if (room.baseLight <= ADAPTER.darkLight) tags |= NODE_TAG.DARK;
            if (NO_SPAWN_ROOM_KINDS.has(room.kind)) tags |= NODE_TAG.NO_SPAWN;
            // v7: the arena is locked from the start until the terminal; nobody spawns inside (C4)
            if (room.isBossRoom) tags |= NODE_TAG.NO_SPAWN;
            if (node.kind !== "door" && node.kind !== "vent") {
                for (let d = 0; d < doors.length; d += 1) {
                    const door = doors[d];
                    if (door.a !== node.room && door.b !== node.room) continue;
                    const dx = door.x - node.x;
                    const dz = door.z - node.z;
                    if (dx * dx + dz * dz <= ADAPTER.ambushDoorDistance * ADAPTER.ambushDoorDistance) {
                        tags |= NODE_TAG.AMBUSH;
                        break;
                    }
                }
            }
        } else if (node.kind !== "vent") {
            tags |= NODE_TAG.CEILING_OK;
        }
        if (start) {
            const dx = start.x - node.x;
            const dz = start.z - node.z;
            if (dx * dx + dz * dz < ADAPTER.noSpawnStartDistance * ADAPTER.noSpawnStartDistance) tags |= NODE_TAG.NO_SPAWN;
        }
        node.tags = tags;
    });
    // NEST: per nest-kind room, the node with clearance 1–2 m farthest from the room's doors.
    rooms.forEach((room) => {
        if (!NEST_ROOM_KINDS.has(room.kind)) return;
        let best = -1;
        let bestScore = -Infinity;
        room.nodeIds.forEach((i) => {
            const node = nodes[i];
            if (node.kind !== "room" || node.clearance < ADAPTER.nestClearanceMin || node.clearance > ADAPTER.nestClearanceMax) return;
            let nearestDoor = Infinity;
            doors.forEach((door) => {
                if (door.a !== room.index && door.b !== room.index) return;
                nearestDoor = Math.min(nearestDoor, Math.hypot(door.x - node.x, door.z - node.z));
            });
            const score = Number.isFinite(nearestDoor) ? nearestDoor : 0;
            if (score > bestScore) {
                bestScore = score;
                best = i;
            }
        });
        if (best >= 0) nodes[best].tags |= NODE_TAG.NEST;
    });

    const graph = buildNavGraph({
        nodes,
        edges,
        roomCount: rooms.length,
        doorCount: doors.length,
        roomLinks,
    });
    // v7: the walk grid knows the node of every floor cell (walkGrid.navNode, the same dense
    // indices as world.nav.nodes): actors are located by it, not by the Euclidean nearest node
    // that may sit behind a shelf (hotfix AI-2).
    if (walkGrid?.navNode && navNodes.every((node, i) => node.index === undefined || node.index === i)) graph.setLocator(walkGrid);
    (world.coverPoints ?? []).forEach((point) => {
        const node = graph.nearestNode(point.x, point.z);
        if (node >= 0) graph.tags[node] |= NODE_TAG.COVER;
    });

    // --- start, boss, size classes ---
    const startRoom = world.startRoomId ? roomIndex.get(world.startRoomId) ?? -1 : -1;
    const startNode = start ? graph.nearestNode(start.x, start.z) : graph.N > 0 ? 0 : -1;
    const bossRoom = world.bossRoomId ? roomIndex.get(world.bossRoomId) ?? -1 : -1;
    const classReach = SIZE_CLASS_WIDTH.map(() => 0);
    let maxSizeClass = 0;
    if (startNode >= 0) {
        // Floor nodes only: duct nodes need canVent and do not decide the size classes.
        const state = graph.createSearchState();
        let floorNodes = 0;
        for (let v = 0; v < graph.N; v += 1) if (graph.kind[v] !== NODE_KIND.VENT) floorNodes += 1;
        const reachedFloor = () => {
            let count = 0;
            for (let v = 0; v < graph.N; v += 1) if (graph.kind[v] !== NODE_KIND.VENT && state.reached(v)) count += 1;
            return count;
        };
        graph.dijkstraBounded(startNode, Infinity, { sizeClass: 0 }, state);
        const base = reachedFloor();
        classReach[0] = base;
        for (let k = 1; k < SIZE_CLASS_WIDTH.length; k += 1) {
            graph.dijkstraBounded(startNode, Infinity, { sizeClass: k }, state);
            const count = reachedFloor();
            classReach[k] = count;
            if (count === base && maxSizeClass === k - 1) maxSizeClass = k;
        }
        if (base < floorNodes) warnings.push(`${floorNodes - base} nav nodes unreachable from the start`);
    }

    // --- patrol routes ---
    const patrolRoutes = (world.patrolRoutes ?? [])
        .map((route) => {
            const list = (route.nodeIds ?? []).map((id) => index.get(id)).filter((i) => i !== undefined);
            return { id: route.id, nodes: Int32Array.from(list), loop: Boolean(route.loop) };
        })
        .filter((route) => route.nodes.length >= 2);

    const nav = {
        generator: world.generator ?? "v7",
        graph,
        ids,
        index,
        rooms,
        roomIndex,
        doors,
        doorIndex,
        walkGrid,
        clearance,
        startNode,
        startRoom,
        bossRoom,
        patrolRoutes,
        vents,
        ventLinks,
        maxSizeClass,
        classReach,
        warnings,
        stats: {
            nodes: graph.N,
            sourceNodes: navNodes.length,
            edges: edges.length,
            droppedEdges: dropped,
            subdividedEdges: subdivided,
            vents: vents.length,
            ventLinks: ventLinks.length,
            ms: 0,
        },
    };
    nav.stats.ms = now() - started;
    return nav;
}

/** Largest nav size class ≤ sizeClass that reaches the whole graph (bosses on narrow maps). */
export function navSizeClass(nav, sizeClass) {
    return Math.min(sizeClass, nav.maxSizeClass);
}

/**
 * Integrity warnings of an AiNav: unreachable nodes, dropped edges, rooms without
 * nodes. Empty array = clean.
 * @param {object} nav fromWorldData() result
 * @returns {string[]}
 */
export function validateAiNav(nav) {
    const out = [...nav.warnings];
    nav.rooms.forEach((room) => {
        if (room.nodeIds.length === 0) out.push(`room ${room.id} has no nav node`);
    });
    if (nav.startNode < 0) out.push("no start node");
    return out;
}

/** Room index of a node (−1 = none). */
export function roomOfNode(nav, node) {
    return node >= 0 ? nav.graph.room[node] : -1;
}

/** true for nodes agents may stand on (not door, not vent). */
export function isFloorNode(nav, node) {
    const kind = nav.graph.kind[node];
    return kind === NODE_KIND.ROOM || kind === NODE_KIND.CORRIDOR;
}
