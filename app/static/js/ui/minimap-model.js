// [B] Minimap model (02 §14.4, 05 §4.8): the pure part of the corner minimap and the
// station map.
//
// - ExplorationModel: fog of war per room (visited ⊂ revealed ⊂ known after the terminal).
// - revealCandidates: the player's room plus the rooms seen through open doors and
//   passages (corridor passages up to depth 2), door centre ≤ 14 m and in line of sight.
// - buildRoomRaster: per-room fill runs, prop runs and merged wall segments from the
//   walk grid of the v7 world. Door passage cells
//   (roomIndex 0) are split between the rooms they connect.
// - toMinimap / clampToEdge / toLocalView: view transforms (north up; radar fix of 14.8).
// - routeToObjective: A* over WorldData.nav from the player's node to the objective.
//
// No three, no DOM, no Math.random: importable in Node. Hot paths take `out` objects and
// reuse cached scratch arrays (no allocation per call).

export const MINIMAP_RULES = Object.freeze({
    /** CSS px per metre of the corner minimap (view radius ≈ 44 m). */
    cornerScale: 2.5,
    /** Reveal tick (5 Hz). */
    revealInterval: 0.2,
    /** A door centre farther than this from the player reveals nothing (m). */
    revealDistance: 14,
    /** Hops from the player's room; past depth 1 only through passages of corridor zones. */
    revealDepth: 2,
    /** Drawing at most 15× per second (05 §4.8). */
    drawInterval: 1 / 15,
    /** Route to the objective on the station map: recomputed 2× per second. */
    routeInterval: 0.5,
    /** aria-label updates at most once per second (02 §14.7). */
    ariaInterval: 1,
    /** CSS px around the station on the station map. */
    mapMargin: 40,
    /** CSS px between a clamped objective marker and the minimap edge. */
    edgeMargin: 13,
    /** Backing store: CSS size × min(devicePixelRatio, 2). */
    maxPixelRatio: 2,
});

/** Zone kinds the reveal walks through past depth 1 (corridor passages, 02 §14.4). */
const CORRIDOR_ZONES = new Set(["corridor", "junction", "shaft"]);

/** Zone of a room: v7 `zone`, else by kind (corridor and junction, else room). */
export function zoneOf(room) {
    if (room?.zone) return room.zone;
    return room?.kind === "corridor" || room?.kind === "junction" ? room.kind : "room";
}

/** Fill colours by room kind (02 §14.2); drawn with alpha 0.22. */
export const ROOM_FILL_COLORS = Object.freeze({
    corridor: "#20e3d2",
    junction: "#20e3d2",
    shaft: "#20e3d2",
    storage: "#c9a46a",
    lab: "#7cff9a",
    medbay: "#7cff9a",
    command: "#56c7ff",
    service: "#ffb13d",
    reactor: "#ffb13d",
    hangar: "#a8b4c0",
    greenhouse: "#8dff5a",
    quarters: "#d6b2ff",
    boss: "#ff4057",
    airlock: "#39ff72",
    start: "#ffffff",
    hall: "#8fd9e6",
    cupola: "#9fb8ff",
});
export const DEFAULT_ROOM_COLOR = "#8fd9e6";
export const ROOM_FILL_ALPHA = 0.22;

/** Fill colour of a room (kind first; zone for corridors without a known kind). */
export function roomFillColor(room) {
    return ROOM_FILL_COLORS[room?.kind] ?? ROOM_FILL_COLORS[zoneOf(room)] ?? DEFAULT_ROOM_COLOR;
}

/** "#rrggbb" + alpha → "rgba(r, g, b, a)" (built once per sector, not per frame). */
export function rgba(hex, alpha) {
    const value = Number.parseInt(String(hex).replace("#", ""), 16);
    const r = (value >> 16) & 255;
    const g = (value >> 8) & 255;
    const b = value & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// ------------------------------------------------------------------ exploration

/**
 * Fog of war per room index. visit() reveals, reveal() makes known; knowAll() is the
 * terminal's plan download (outlines of every room, 02 §10.1). revealedRatio() is the
 * revealed walkable area over the total and never decreases.
 */
export class ExplorationModel {
    /**
     * @param {Array<{ index?: number, area?: number, zone?: string }>} rooms per room index
     * @param {number} [totalArea] m²; defaults to the sum of the room areas
     */
    constructor(rooms, totalArea) {
        const list = Array.isArray(rooms) ? rooms : [];
        const count = list.length;
        this.count = count;
        this.area = new Float64Array(count);
        let sum = 0;
        for (let index = 0; index < count; index += 1) {
            const area = Number(list[index]?.area);
            this.area[index] = Number.isFinite(area) && area > 0 ? area : 0;
            sum += this.area[index];
        }
        this.totalArea = Number.isFinite(totalArea) && totalArea > 0 ? totalArea : sum;
        this.revealed = new Uint8Array(count);
        this.known = new Uint8Array(count);
        this.visited = new Uint8Array(count);
        this.revealedArea = 0;
        this.revealedCount = 0;
        this.knownCount = 0;
        this.visitedCount = 0;
        this.allKnown = false;
        /** Bumps on every change (layers and the station map redraw). */
        this.version = 0;
        /** Bumps when rooms become known without being revealed (knowAll). */
        this.knownVersion = 0;
        /** Rooms revealed since the consumer last painted them (pendingCount entries). */
        this.pending = new Int32Array(count);
        this.pendingCount = 0;
    }

    _valid(index) {
        return Number.isInteger(index) && index >= 0 && index < this.count;
    }

    /** The player entered the room: reveals it; true on the first visit. */
    visit(index) {
        if (!this._valid(index)) return false;
        this.reveal(index);
        if (this.visited[index]) return false;
        this.visited[index] = 1;
        this.visitedCount += 1;
        this.version += 1;
        return true;
    }

    /** Fill and walls become visible on the map; true when the room was not revealed yet. */
    reveal(index) {
        if (!this._valid(index) || this.revealed[index]) return false;
        this.revealed[index] = 1;
        if (!this.known[index]) {
            this.known[index] = 1;
            this.knownCount += 1;
        }
        this.revealedCount += 1;
        this.revealedArea += this.area[index];
        this.pending[this.pendingCount] = index;
        this.pendingCount += 1;
        this.version += 1;
        return true;
    }

    /** Terminal: every room becomes known (outline only, 02 §14.2). */
    knowAll() {
        let changed = false;
        for (let index = 0; index < this.count; index += 1) {
            if (this.known[index]) continue;
            this.known[index] = 1;
            this.knownCount += 1;
            changed = true;
        }
        if (!this.allKnown || changed) {
            this.allKnown = true;
            this.knownVersion += 1;
            this.version += 1;
        }
    }

    /** Revealed walkable area / total walkable area, 0..1. */
    revealedRatio() {
        return this.totalArea > 0 ? Math.min(1, this.revealedArea / this.totalArea) : 0;
    }

    /** Ids of the visited rooms in room order (allocates: test API and legend only). */
    visitedIds(rooms) {
        return idsOf(this.visited, rooms);
    }

    /** Ids of the revealed rooms in room order (allocates). */
    revealedIds(rooms) {
        return idsOf(this.revealed, rooms);
    }
}

function idsOf(flags, rooms) {
    const ids = [];
    for (let index = 0; index < flags.length; index += 1) if (flags[index] && rooms?.[index]) ids.push(rooms[index].id);
    return ids;
}

// ------------------------------------------------------------------ reveal through doors

/** Door adjacency of the rooms, cached per doors array (02 §14.4 reveal). */
const revealGraphs = new WeakMap();

function revealGraphOf(rooms, doors) {
    const cached = revealGraphs.get(doors);
    if (cached && cached.rooms === rooms) return cached;
    const roomCount = rooms.length;
    const indexById = new Map();
    for (let index = 0; index < roomCount; index += 1) indexById.set(rooms[index].id, index);
    const doorRoomA = new Int32Array(doors.length).fill(-1);
    const doorRoomB = new Int32Array(doors.length).fill(-1);
    const degree = new Int32Array(roomCount);
    for (let d = 0; d < doors.length; d += 1) {
        const a = indexById.get(doors[d].a) ?? -1;
        const b = indexById.get(doors[d].b) ?? -1;
        if (a < 0 || b < 0 || a === b) continue;
        doorRoomA[d] = a;
        doorRoomB[d] = b;
        degree[a] += 1;
        degree[b] += 1;
    }
    const offsets = new Int32Array(roomCount + 1);
    for (let index = 0; index < roomCount; index += 1) offsets[index + 1] = offsets[index] + degree[index];
    const fill = offsets.slice(0, roomCount);
    const doorAt = new Int32Array(offsets[roomCount]);
    const otherAt = new Int32Array(offsets[roomCount]);
    for (let d = 0; d < doors.length; d += 1) {
        const a = doorRoomA[d];
        const b = doorRoomB[d];
        if (a < 0) continue;
        doorAt[fill[a]] = d;
        otherAt[fill[a]] = b;
        fill[a] += 1;
        doorAt[fill[b]] = d;
        otherAt[fill[b]] = a;
        fill[b] += 1;
    }
    const passage = new Uint8Array(doors.length);
    for (let d = 0; d < doors.length; d += 1) passage[d] = doors[d].kind === "open" ? 1 : 0;
    const corridorLike = new Uint8Array(roomCount);
    for (let index = 0; index < roomCount; index += 1) corridorLike[index] = CORRIDOR_ZONES.has(zoneOf(rooms[index])) ? 1 : 0;
    const graph = {
        rooms,
        offsets,
        doorAt,
        otherAt,
        passage,
        corridorLike,
        mark: new Uint32Array(roomCount),
        stamp: 0,
        queue: new Int32Array(roomCount),
        depth: new Int32Array(roomCount),
        expand: new Uint8Array(roomCount),
    };
    revealGraphs.set(doors, graph);
    return graph;
}

/**
 * Rooms the player can see from `player` in `playerRoom` (02 §14.4): the room itself and
 * the rooms behind its open doors and passages whose centre is ≤ maxDist away and in line
 * of sight; past depth 1 only through passages (kind "open") into corridor zones.
 *
 * @param {number} playerRoom room index (−1 = none: empty result)
 * @param {{ x: number, z: number }} player
 * @param {object[]} rooms WorldData.rooms
 * @param {object[]} doors WorldData.doors (x, z, a, b, kind)
 * @param {(doorIndex: number) => boolean} isDoorOpen
 * @param {(ax: number, az: number, bx: number, bz: number) => boolean} los
 * @param {number} [maxDist]
 * @param {number[]} [out] reused result array
 * @param {number} [maxDepth]
 * @returns {number[]} room indices (out), player's room first
 */
export function revealCandidates(
    playerRoom,
    player,
    rooms,
    doors,
    isDoorOpen,
    los,
    maxDist = MINIMAP_RULES.revealDistance,
    out = [],
    maxDepth = MINIMAP_RULES.revealDepth,
) {
    out.length = 0;
    if (!Array.isArray(rooms) || !(playerRoom >= 0 && playerRoom < rooms.length)) return out;
    out.push(playerRoom);
    if (!Array.isArray(doors) || !doors.length || !player || maxDepth < 1) return out;
    const graph = revealGraphOf(rooms, doors);
    graph.stamp = (graph.stamp + 1) >>> 0;
    if (graph.stamp === 0) {
        graph.mark.fill(0);
        graph.stamp = 1;
    }
    const { mark, queue, depth, expand, offsets, doorAt, otherAt, passage, corridorLike } = graph;
    const stamp = graph.stamp;
    const reach = maxDist * maxDist;
    mark[playerRoom] = stamp;
    let head = 0;
    let tail = 0;
    queue[tail] = playerRoom;
    depth[tail] = 0;
    expand[tail] = 1;
    tail += 1;
    while (head < tail) {
        const room = queue[head];
        const level = depth[head];
        const canExpand = expand[head];
        head += 1;
        if (!canExpand || level >= maxDepth) continue;
        for (let k = offsets[room]; k < offsets[room + 1]; k += 1) {
            const other = otherAt[k];
            if (mark[other] === stamp) continue;
            const d = doorAt[k];
            const door = doors[d];
            const dx = door.x - player.x;
            const dz = door.z - player.z;
            if (dx * dx + dz * dz > reach) continue;
            if (!isDoorOpen(d)) continue;
            if (!los(player.x, player.z, door.x, door.z)) continue;
            mark[other] = stamp;
            out.push(other);
            queue[tail] = other;
            depth[tail] = level + 1;
            expand[tail] = passage[d] && corridorLike[other] ? 1 : 0;
            tail += 1;
        }
    }
    return out;
}

// ------------------------------------------------------------------ room raster

/**
 * Per-room drawing data from the walk grid (built once per sector).
 *
 * - owner[cell]: room index of every floor cell; floor cells outside every room (door
 *   passages) go to the nearest room by a multi-source BFS, so a passage is split between
 *   the two rooms it connects.
 * - runs[r]: Int32Array [row, col0, col1, …] of floor cells (col1 exclusive).
 * - props[r]: the same for cells blocked by static collision (furniture).
 * - walls[r]: Int32Array [col0, row0, col1, row1, …] of merged cell edges between floor
 *   and empty space, in cell units (grid lines).
 * - cellBounds[r * 4 …]: minCol, minRow, maxCol + 1, maxRow + 1 (−1 for empty rooms).
 * - area[r]: m² of the owned floor cells; totalArea their sum.
 *
 * @param {{ cols: number, rows: number, cellSize: number, originX: number, originZ: number,
 *   cells: Uint8Array, roomIndex: Uint16Array }} walkGrid
 * @param {number} roomCount
 */
export function buildRoomRaster(walkGrid, roomCount) {
    const { cols, rows, cells, roomIndex } = walkGrid;
    const cellSize = walkGrid.cellSize;
    const n = cols * rows;
    const owner = new Int32Array(n).fill(-1);
    const queue = new Int32Array(n);
    let tail = 0;
    for (let k = 0; k < n; k += 1) {
        const room = roomIndex[k];
        if (cells[k] >= 1 && room > 0 && room <= roomCount) {
            owner[k] = room - 1;
            queue[tail] = k;
            tail += 1;
        }
    }
    for (let head = 0; head < tail; head += 1) {
        const k = queue[head];
        const col = k % cols;
        const value = owner[k];
        if (col > 0 && cells[k - 1] >= 1 && owner[k - 1] < 0) {
            owner[k - 1] = value;
            queue[tail++] = k - 1;
        }
        if (col < cols - 1 && cells[k + 1] >= 1 && owner[k + 1] < 0) {
            owner[k + 1] = value;
            queue[tail++] = k + 1;
        }
        if (k >= cols && cells[k - cols] >= 1 && owner[k - cols] < 0) {
            owner[k - cols] = value;
            queue[tail++] = k - cols;
        }
        if (k + cols < n && cells[k + cols] >= 1 && owner[k + cols] < 0) {
            owner[k + cols] = value;
            queue[tail++] = k + cols;
        }
    }

    const cellArea = cellSize * cellSize;
    const area = new Float64Array(roomCount);
    const cellBounds = new Int32Array(roomCount * 4).fill(-1);
    const runLists = Array.from({ length: roomCount }, () => []);
    const propLists = Array.from({ length: roomCount }, () => []);
    const wallLists = Array.from({ length: roomCount }, () => []);
    let totalArea = 0;

    for (let row = 0; row < rows; row += 1) {
        const base = row * cols;
        let col = 0;
        while (col < cols) {
            const room = owner[base + col];
            if (room < 0) {
                col += 1;
                continue;
            }
            const start = col;
            while (col + 1 < cols && owner[base + col + 1] === room) col += 1;
            runLists[room].push(row, start, col + 1);
            const cells0 = col + 1 - start;
            area[room] += cells0 * cellArea;
            totalArea += cells0 * cellArea;
            const b = room * 4;
            if (cellBounds[b] < 0 || start < cellBounds[b]) cellBounds[b] = start;
            if (cellBounds[b + 1] < 0) cellBounds[b + 1] = row;
            if (col + 1 > cellBounds[b + 2]) cellBounds[b + 2] = col + 1;
            if (row + 1 > cellBounds[b + 3]) cellBounds[b + 3] = row + 1;
            col += 1;
        }
        col = 0;
        while (col < cols) {
            const room = owner[base + col];
            if (room < 0 || cells[base + col] !== 2) {
                col += 1;
                continue;
            }
            const start = col;
            while (col + 1 < cols && owner[base + col + 1] === room && cells[base + col + 1] === 2) col += 1;
            propLists[room].push(row, start, col + 1);
            col += 1;
        }
    }

    const isFloor = (k) => k >= 0 && cells[k] >= 1;
    // Horizontal grid lines: y = line, between row line − 1 (above) and row line (below).
    for (let line = 0; line <= rows; line += 1) {
        let open = -1;
        let openRoom = -1;
        let openSide = 0;
        for (let col = 0; col <= cols; col += 1) {
            let room = -1;
            let side = 0;
            if (col < cols) {
                const above = line > 0 ? (line - 1) * cols + col : -1;
                const below = line < rows ? line * cols + col : -1;
                const fa = isFloor(above);
                const fb = isFloor(below);
                if (fa !== fb) {
                    room = owner[fa ? above : below];
                    side = fa ? 1 : 2;
                }
            }
            if (open >= 0 && (room !== openRoom || side !== openSide)) {
                wallLists[openRoom].push(open, line, col, line);
                open = -1;
            }
            if (open < 0 && room >= 0) {
                open = col;
                openRoom = room;
                openSide = side;
            }
        }
    }
    // Vertical grid lines: x = line, between col line − 1 (left) and col line (right).
    for (let line = 0; line <= cols; line += 1) {
        let open = -1;
        let openRoom = -1;
        let openSide = 0;
        for (let row = 0; row <= rows; row += 1) {
            let room = -1;
            let side = 0;
            if (row < rows) {
                const left = line > 0 ? row * cols + line - 1 : -1;
                const right = line < cols ? row * cols + line : -1;
                const fl = isFloor(left);
                const fr = isFloor(right);
                if (fl !== fr) {
                    room = owner[fl ? left : right];
                    side = fl ? 1 : 2;
                }
            }
            if (open >= 0 && (room !== openRoom || side !== openSide)) {
                wallLists[openRoom].push(line, open, line, row);
                open = -1;
            }
            if (open < 0 && room >= 0) {
                open = row;
                openRoom = room;
                openSide = side;
            }
        }
    }

    return {
        cols,
        rows,
        cellSize,
        originX: walkGrid.originX,
        originZ: walkGrid.originZ,
        roomCount,
        owner,
        area,
        totalArea,
        cellBounds,
        runs: runLists.map((list) => Int32Array.from(list)),
        props: propLists.map((list) => Int32Array.from(list)),
        walls: wallLists.map((list) => Int32Array.from(list)),
    };
}

// ------------------------------------------------------------------ view transforms

/**
 * World point → minimap pixels relative to the view centre (north up: +x right, +z down).
 * @param {{ px: number, py: number }} [out]
 */
export function toMinimap(x, z, cx, cz, scale, out = { px: 0, py: 0 }) {
    out.px = (x - cx) * scale;
    out.py = (z - cz) * scale;
    return out;
}

/**
 * Pulls a point (relative to the centre) onto the square of half-size `half − margin`
 * when it lies outside (objective marker off the minimap, 02 §14.2).
 * @param {{ px: number, py: number, clamped: boolean }} [out]
 */
export function clampToEdge(px, py, half, margin, out = { px: 0, py: 0, clamped: false }) {
    const limit = Math.max(0, half - margin);
    const extent = Math.max(Math.abs(px), Math.abs(py));
    if (extent <= limit || extent === 0) {
        out.px = px;
        out.py = py;
        out.clamped = false;
        return out;
    }
    const k = limit / extent;
    out.px = px * k;
    out.py = py * k;
    out.clamped = true;
    return out;
}

/**
 * World offset (dx, dz) → view-relative radar coordinates for a camera with
 * rotation.y = yaw (order YXZ): right = +, down (behind) = + (02 §14.8). The legacy
 * hud.js#updateRadar mirrors every heading except 0 and π.
 * @param {{ right: number, down: number }} [out]
 */
export function toLocalView(dx, dz, yaw, out = { right: 0, down: 0 }) {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    out.right = dx * c - dz * s;
    out.down = dx * s + dz * c;
    return out;
}

// ------------------------------------------------------------------ motion sensor (GAME-4)

/**
 * The motion sensor is a layer of the corner minimap (hud.js#updateRadar, GAME-4): north up,
 * the same CSS scale as the minimap, so a contact sits on the same pixel in both. The scale
 * fits the radar range into the corner (small HUD heights shrink the minimap, 02 §14.1).
 */
export const SENSOR_RULES = Object.freeze({
    /** Contacts at or below this speed (m/s) are drawn dimmed (they wait, they do not move). */
    stillSpeed: 0.3,
    /** CSS px between the radar range circle and the corner edge. */
    rangeMargin: 4,
});

export const SENSOR_FLAG = Object.freeze({ BOSS: 1, CEILING: 2, STILL: 4 });

/** Class names of every flag combination (8): no string building per dot and frame. */
const SENSOR_CLASSES = Object.freeze(Array.from({ length: 8 }, (_, flags) => [
    "radar-dot radar-enemy",
    flags & SENSOR_FLAG.BOSS ? " radar-boss" : "",
    flags & SENSOR_FLAG.CEILING ? " radar-ceiling" : "",
    flags & SENSOR_FLAG.STILL ? " radar-still" : "",
].join("")));

/** Flags of a radar entity (boss, on the ceiling, standing). */
export function sensorFlags(boss, ceiling, speed) {
    return (boss ? SENSOR_FLAG.BOSS : 0)
        | (ceiling ? SENSOR_FLAG.CEILING : 0)
        | (!(speed > SENSOR_RULES.stillSpeed) ? SENSOR_FLAG.STILL : 0);
}

/** The cached class attribute of a flag set (0–7). */
export function sensorClassName(flags) {
    return SENSOR_CLASSES[flags & 7];
}

/**
 * CSS px per metre of the corner minimap of `cssSize` px: MINIMAP_RULES.cornerScale, or less
 * when the radar range circle would not fit (small HUD heights).
 */
export function cornerScaleFor(cssSize, range, rules = MINIMAP_RULES) {
    const fit = (cssSize / 2 - SENSOR_RULES.rangeMargin) / Math.max(1, range);
    return Math.max(0.5, Math.min(rules.cornerScale, fit));
}

/**
 * Sensor dot of an offset (dx, dz) from the player in whole CSS px from the corner's top left
 * (half = half the corner's CSS size): toMinimap at the same scale, rounded.
 * @param {{ left: number, top: number }} [out]
 */
export function sensorPixel(dx, dz, scale, half, out = { left: 0, top: 0 }) {
    // Math.floor(v + 0.5) = Math.round(v) without the −0 of small negative offsets (hud.js).
    out.left = half + Math.floor(dx * scale + 0.5);
    out.top = half + Math.floor(dz * scale + 0.5);
    return out;
}

/**
 * MAP-1: the motion sensor shows a contact only in the explored part of the map. The mask
 * answers "is the room under this point revealed?" from the raster's cell owner (door
 * passages belong to the room they were split to) and the exploration model's `revealed`
 * flags: rooms and corridors the player entered or saw through an open door, the same set
 * that counts into "Prozkoumáno %". A room known only from the terminal's plan (outline and
 * "?", ExplorationModel#knowAll) is NOT revealed: the plan is a floor plan, not a scan, so
 * it shows no contact there until the player reveals the room. A point off the floor (walls,
 * outside the station) is never shown. Enemies in the ducts are filtered by their `inVent`
 * flag at the call sites (a duct is no room of the map).
 *
 * `shows` takes the point object, not two numbers: no double crosses a call (PERF-4), so
 * the per-frame loop of hud.js#updateRadar stays free of heap numbers.
 *
 * @param {{ cols: number, rows: number, cellSize: number, originX: number, originZ: number,
 *   owner: Int32Array }} raster buildRoomRaster
 * @param {{ revealed: Uint8Array }} model ExplorationModel
 * @returns {{ roomAt(point: { x: number, z: number }): number, shows(point: { x: number, z: number }): boolean }}
 */
export function createSensorMask(raster, model) {
    const { cols, rows, owner } = raster;
    const originX = raster.originX;
    const originZ = raster.originZ;
    const invCell = 1 / raster.cellSize;
    // The typed array itself (never replaced by the model): one load per question.
    const revealed = model.revealed;
    /** Room index owning the map cell under the point; −1 off the floor or off the grid. */
    function roomAt(point) {
        const col = Math.floor((point.x - originX) * invCell);
        const row = Math.floor((point.z - originZ) * invCell);
        // NaN coordinates fail every comparison below except this one.
        if (!(col >= 0 && row >= 0 && col < cols && row < rows)) return -1;
        return owner[row * cols + col];
    }
    return {
        roomAt,
        /** True when the room under the point is revealed (known from the plan is not enough). */
        shows(point) {
            const room = roomAt(point);
            return room >= 0 && revealed[room] === 1;
        },
    };
}

// ------------------------------------------------------------------ route to the objective

/** CSR adjacency + A* scratch of a nav graph, cached per nav object. */
const routeGraphs = new WeakMap();

function routeGraphOf(nav) {
    const cached = routeGraphs.get(nav);
    if (cached) return cached;
    const nodes = nav.nodes ?? [];
    const edges = nav.edges ?? [];
    const count = nodes.length;
    const indexById = new Map();
    for (let index = 0; index < count; index += 1) indexById.set(nodes[index].id, index);
    const resolve = (value) => (typeof value === "number" ? (value >= 0 && value < count ? value : -1) : indexById.get(value) ?? -1);
    const x = new Float64Array(count);
    const z = new Float64Array(count);
    for (let index = 0; index < count; index += 1) {
        x[index] = nodes[index].x;
        z[index] = nodes[index].z;
    }
    const from = new Int32Array(edges.length).fill(-1);
    const to = new Int32Array(edges.length).fill(-1);
    const degree = new Int32Array(count);
    for (let e = 0; e < edges.length; e += 1) {
        const edge = edges[e];
        if (edge.ventOnly) continue;
        const a = resolve(edge.from);
        const b = resolve(edge.to);
        if (a < 0 || b < 0 || a === b) continue;
        from[e] = a;
        to[e] = b;
        degree[a] += 1;
        degree[b] += 1;
    }
    const offsets = new Int32Array(count + 1);
    for (let index = 0; index < count; index += 1) offsets[index + 1] = offsets[index] + degree[index];
    const fill = offsets.slice(0, count);
    const size = offsets[count];
    const target = new Int32Array(size);
    const cost = new Float64Array(size);
    const edgeOf = new Int32Array(size);
    for (let e = 0; e < edges.length; e += 1) {
        const a = from[e];
        const b = to[e];
        if (a < 0) continue;
        const value = Number.isFinite(edges[e].cost) ? edges[e].cost : Math.hypot(x[a] - x[b], z[a] - z[b]);
        target[fill[a]] = b;
        cost[fill[a]] = value;
        edgeOf[fill[a]] = e;
        fill[a] += 1;
        target[fill[b]] = a;
        cost[fill[b]] = value;
        edgeOf[fill[b]] = e;
        fill[b] += 1;
    }
    const graph = {
        nodes,
        edges,
        count,
        x,
        z,
        offsets,
        target,
        cost,
        edgeOf,
        g: new Float64Array(count),
        came: new Int32Array(count),
        state: new Uint8Array(count),
        heapNode: new Int32Array(size + 1),
        heapKey: new Float64Array(size + 1),
        path: new Int32Array(count),
    };
    routeGraphs.set(nav, graph);
    return graph;
}

function heapPush(graph, size, node, key) {
    const { heapNode, heapKey } = graph;
    let index = size;
    while (index > 0) {
        const parent = (index - 1) >> 1;
        if (heapKey[parent] <= key) break;
        heapNode[index] = heapNode[parent];
        heapKey[index] = heapKey[parent];
        index = parent;
    }
    heapNode[index] = node;
    heapKey[index] = key;
    return size + 1;
}

function heapPop(graph, size) {
    const { heapNode, heapKey } = graph;
    const last = size - 1;
    const node = heapNode[last];
    const key = heapKey[last];
    let index = 0;
    for (;;) {
        let child = index * 2 + 1;
        if (child >= last) break;
        if (child + 1 < last && heapKey[child + 1] < heapKey[child]) child += 1;
        if (heapKey[child] >= key) break;
        heapNode[index] = heapNode[child];
        heapKey[index] = heapKey[child];
        index = child;
    }
    heapNode[index] = node;
    heapKey[index] = key;
    return last;
}

/** Index of the nav node nearest to (x, z) (linear scan; −1 without nodes). */
export function nearestNavNode(nav, x, z) {
    const nodes = nav?.nodes ?? [];
    let best = -1;
    let bestDistance = Infinity;
    for (let index = 0; index < nodes.length; index += 1) {
        const dx = nodes[index].x - x;
        const dz = nodes[index].z - z;
        const distance = dx * dx + dz * dz;
        if (distance < bestDistance) {
            bestDistance = distance;
            best = index;
        }
    }
    return best;
}

/**
 * Node locator of a world: v7 reads walkGrid.navNode (geodesically nearest node of the
 * cell, O(1)); otherwise, or when the cell has none, the nearest node by distance.
 * @returns {(x: number, z: number) => number}
 */
export function createNodeLocator(world) {
    const nav = world?.nav ?? null;
    const grid = world?.walkGrid ?? null;
    const navNode = grid?.navNode ?? null;
    return (x, z) => {
        if (navNode) {
            const col = Math.floor((x - grid.originX) / grid.cellSize);
            const row = Math.floor((z - grid.originZ) / grid.cellSize);
            if (col >= 0 && row >= 0 && col < grid.cols && row < grid.rows) {
                const node = navNode[row * grid.cols + col];
                if (node >= 0) return node;
            }
        }
        return nearestNavNode(nav, x, z);
    };
}

/**
 * A* over the nav graph (edges without ventOnly). The node indices from `start` to `goal`
 * are left in the cached graph's `path` (see routePathOf); allocation-free after the
 * first call per nav.
 * @param {object} nav WorldData.nav { nodes, edges }
 * @param {number} start node index
 * @param {number} goal node index
 * @param {((edge: object) => boolean) | null} [isEdgeBlocked] e.g. locked doors
 * @returns {number} node count of the path (0 = unreachable)
 */
export function routeNodes(nav, start, goal, isEdgeBlocked = null) {
    if (!nav?.nodes?.length) return 0;
    const graph = routeGraphOf(nav);
    const { count, x, z, offsets, target, cost, edgeOf, g, came, state, path } = graph;
    if (!(start >= 0 && start < count && goal >= 0 && goal < count)) return 0;
    if (start === goal) {
        path[0] = start;
        return 1;
    }
    state.fill(0);
    came.fill(-1);
    g.fill(Infinity);
    g[start] = 0;
    const gx = x[goal];
    const gz = z[goal];
    let size = heapPush(graph, 0, start, Math.hypot(x[start] - gx, z[start] - gz));
    state[start] = 1;
    let found = false;
    while (size > 0) {
        const node = graph.heapNode[0];
        size = heapPop(graph, size);
        if (state[node] === 2) continue;
        state[node] = 2;
        if (node === goal) {
            found = true;
            break;
        }
        for (let k = offsets[node]; k < offsets[node + 1]; k += 1) {
            const next = target[k];
            if (state[next] === 2) continue;
            if (isEdgeBlocked && isEdgeBlocked(graph.edges[edgeOf[k]])) continue;
            const value = g[node] + cost[k];
            if (value >= g[next]) continue;
            g[next] = value;
            came[next] = node;
            state[next] = 1;
            if (size < graph.heapNode.length) size = heapPush(graph, size, next, value + Math.hypot(x[next] - gx, z[next] - gz));
        }
    }
    if (!found) return 0;
    let length = 0;
    for (let node = goal; node >= 0; node = came[node]) {
        path[length] = node;
        length += 1;
        if (node === start || length >= count) break;
    }
    // Reverse into start → goal order.
    for (let i = 0, j = length - 1; i < j; i += 1, j -= 1) {
        const swap = path[i];
        path[i] = path[j];
        path[j] = swap;
    }
    return length;
}

/** The node index buffer routeNodes() fills for `nav` (read `count` entries). */
export function routePathOf(nav) {
    return nav?.nodes?.length ? routeGraphOf(nav).path : null;
}

/**
 * Route from `from` to `to` over the nav graph (02 §14.3): the start point, the nodes and
 * the target point. [] when either end has no node or the target is unreachable.
 * @param {object} nav WorldData.nav
 * @param {((x: number, z: number) => number) | null} nodeAtCell locator (createNodeLocator)
 * @param {{ x: number, z: number }} from
 * @param {{ x: number, z: number }} to
 * @param {{ isEdgeBlocked?: (edge: object) => boolean }} [options]
 * @returns {Array<{ x: number, z: number }>}
 */
export function routeToObjective(nav, nodeAtCell, from, to, options = {}) {
    if (!nav?.nodes?.length || !from || !to) return [];
    const locate = typeof nodeAtCell === "function" ? nodeAtCell : (x, z) => nearestNavNode(nav, x, z);
    const start = locate(from.x, from.z);
    const goal = locate(to.x, to.z);
    const count = routeNodes(nav, start, goal, options.isEdgeBlocked ?? null);
    if (count === 0) return [];
    const path = routePathOf(nav);
    const points = [{ x: from.x, z: from.z }];
    for (let index = 0; index < count; index += 1) {
        const node = nav.nodes[path[index]];
        points.push({ x: node.x, z: node.z });
    }
    points.push({ x: to.x, z: to.z });
    return points;
}
