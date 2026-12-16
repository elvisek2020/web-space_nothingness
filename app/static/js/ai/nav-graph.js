// Navigation graph in CSR typed arrays + allocation-free searches (doc 03, 5.1).
// Pure module: no three.js, no DOM.

import {
    DOOR_STATE,
    EDGE_KIND,
    MAX_ROOM_HOPS,
    NAV_COST,
    NAV_GRID_CELL,
    NODE_KIND,
    SIZE_CLASS_WIDTH,
    SOUND_COST,
} from "./defaults.js";
import { len2 } from "./math.js";

const NODE_KIND_BY_NAME = {
    room: NODE_KIND.ROOM,
    waypoint: NODE_KIND.ROOM,
    start: NODE_KIND.ROOM,
    boss: NODE_KIND.ROOM,
    cover: NODE_KIND.ROOM,
    door: NODE_KIND.DOOR,
    corridor: NODE_KIND.CORRIDOR,
    vent: NODE_KIND.VENT,
};

const EDGE_KIND_BY_NAME = {
    walk: EDGE_KIND.WALK,
    door: EDGE_KIND.DOOR,
    vent: EDGE_KIND.VENT,
    "vent-entry": EDGE_KIND.VENT_ENTRY,
};

export const SEARCH_MODE = Object.freeze({ WALK: 0, SOUND: 1 });

/** Default search options (walk, small class, no vents, no penalty). Treat as read-only. */
export const DEFAULT_SEARCH = Object.freeze({
    sizeClass: 0,
    canVent: false,
    penalty: null,
    mode: SEARCH_MODE.WALK,
    maxExpansions: Infinity,
});

export const SOUND_SEARCH = Object.freeze({ ...DEFAULT_SEARCH, mode: SEARCH_MODE.SOUND });

function kindIndex(value, table, fallback) {
    if (typeof value === "number") return value;
    if (value == null) return fallback;
    return table[value] ?? fallback;
}

/** Binary min-heap of (item, key) with lazy deletion by the caller. Grows only if full. */
export class MinHeap {
    constructor(capacity = 64) {
        this.items = new Int32Array(Math.max(4, capacity));
        this.keys = new Float64Array(Math.max(4, capacity));
        this.size = 0;
        this.lastKey = Infinity;
    }

    clear() {
        this.size = 0;
    }

    get capacity() {
        return this.items.length;
    }

    peekKey() {
        return this.size > 0 ? this.keys[0] : Infinity;
    }

    push(item, key) {
        if (this.size === this.items.length) this._grow();
        let index = this.size;
        this.size += 1;
        const items = this.items;
        const keys = this.keys;
        while (index > 0) {
            const parent = (index - 1) >> 1;
            if (keys[parent] <= key) break;
            items[index] = items[parent];
            keys[index] = keys[parent];
            index = parent;
        }
        items[index] = item;
        keys[index] = key;
    }

    /** Removes the minimum; returns its item (or -1). The key is left in `lastKey`. */
    pop() {
        if (this.size === 0) {
            this.lastKey = Infinity;
            return -1;
        }
        const items = this.items;
        const keys = this.keys;
        const top = items[0];
        this.lastKey = keys[0];
        this.size -= 1;
        const count = this.size;
        if (count > 0) {
            const item = items[count];
            const key = keys[count];
            let index = 0;
            for (;;) {
                let child = index * 2 + 1;
                if (child >= count) break;
                if (child + 1 < count && keys[child + 1] < keys[child]) child += 1;
                if (keys[child] >= key) break;
                items[index] = items[child];
                keys[index] = keys[child];
                index = child;
            }
            items[index] = item;
            keys[index] = key;
        }
        return top;
    }

    _grow() {
        const items = new Int32Array(this.items.length * 2);
        const keys = new Float64Array(this.keys.length * 2);
        items.set(this.items);
        keys.set(this.keys);
        this.items = items;
        this.keys = keys;
    }
}

/**
 * Work arrays of one search. A generation counter replaces clearing:
 * a node belongs to the current search only when stamp[v] === gen.
 */
export class SearchState {
    constructor(nodeCount) {
        this.g = new Float64Array(nodeCount);
        this.prev = new Int32Array(nodeCount);
        this.stamp = new Uint32Array(nodeCount);
        this.closed = new Uint32Array(nodeCount);
        this.gen = 0;
        this.settled = 0;
        this.expanded = 0;
    }

    begin() {
        this.gen += 1;
        if (this.gen >= 0xfffffff0) {
            this.stamp.fill(0);
            this.closed.fill(0);
            this.gen = 1;
        }
        this.settled = 0;
        this.expanded = 0;
    }

    reached(node) {
        return node >= 0 && this.stamp[node] === this.gen;
    }

    dist(node) {
        return node >= 0 && this.stamp[node] === this.gen ? this.g[node] : Infinity;
    }

    prevOf(node) {
        return node >= 0 && this.stamp[node] === this.gen ? this.prev[node] : -1;
    }
}

export class NavGraph {
    /**
     * @param {object} data CSR arrays: x, z, y, kind, room, clearance, tags (length N),
     *   off (N+1), to, len, width, ekind, door (length M); roomCount, doorCount, roomLinks?
     */
    constructor(data) {
        this.N = data.x.length;
        this.M = data.to.length;
        this.x = data.x;
        this.z = data.z;
        this.y = data.y;
        this.kind = data.kind;
        this.room = data.room;
        this.clearance = data.clearance;
        this.tags = data.tags;
        this.off = data.off;
        this.to = data.to;
        this.len = data.len;
        this.width = data.width;
        this.ekind = data.ekind;
        this.door = data.door;
        this.roomCount = data.roomCount ?? 0;
        this.doorCount = data.doorCount ?? 0;
        this.doorState = new Uint8Array(Math.max(1, this.doorCount));
        // Acoustic-only "leaf closed" flag (C4): the v7 door runtime opens and closes doors
        // for enemies all the time; sound pays the closed-door cost without touching the
        // walk costs (no navVersion bump, path caches and flow fields stay valid).
        this.doorClosed = new Uint8Array(Math.max(1, this.doorCount));
        this.navVersion = 0;

        // Heuristic scale keeps A* admissible even when an edge is shorter than
        // the straight XZ distance (e.g. a vent link with a hand-set length).
        this.hScale = 1;
        for (let u = 0; u < this.N; u += 1) {
            for (let k = this.off[u]; k < this.off[u + 1]; k += 1) {
                const v = this.to[k];
                const euclid = len2(this.x[v] - this.x[u], this.z[v] - this.z[u]);
                if (euclid > 1e-9) this.hScale = Math.min(this.hScale, this.len[k] / euclid);
            }
        }
        this.hScale = Math.max(0, this.hScale);

        this.heap = new MinHeap(this.M + this.N + 4);
        this.search = new SearchState(this.N);
        this.pathBuf = new Int32Array(Math.max(1, this.N));
        this.lastPathCost = Infinity;
        this.lastExpanded = 0;
        this.lastNearestDist = Infinity;
        this._best = -1;
        this._bestD2 = Infinity;
        this.stats = { astar: 0, dijkstra: 0, expanded: 0 };

        this._buildNodeGrid(data.gridCell ?? NAV_GRID_CELL);
        this.roomHops = this._computeRoomHops(data.roomLinks ?? null);
        // Walk grid of the world (setLocator): which node a point on the floor belongs to.
        this.locator = null;
    }

    /**
     * Installs the world's walk grid (v7: { cellSize, originX, originZ, cols, rows, cells,
     * navNode }) as the point → node map. walkGrid.navNode holds the geodesically nearest
     * node of every floor cell (reachable on foot without crossing a wall or a prop), with
     * the same dense indices as this graph. Without it nodeAt() is the Euclidean nearest.
     */
    setLocator(walkGrid) {
        const ok = walkGrid?.navNode && walkGrid.cells && walkGrid.cols > 0 && walkGrid.rows > 0;
        this.locator = ok ? walkGrid : null;
        return this.locator !== null;
    }

    /** Walk-grid cell index of a point, −1 outside the grid or without a locator. */
    _locatorCell(x, z) {
        const grid = this.locator;
        if (grid === null) return -1;
        const cell = grid.cellSize || 0.5;
        const c = Math.floor((x - grid.originX) / cell + 1e-6);
        const r = Math.floor((z - grid.originZ) / cell + 1e-6);
        if (c < 0 || r < 0 || c >= grid.cols || r >= grid.rows) return -1;
        return r * grid.cols + c;
    }

    /** true when (x, z) lies on free floor of the walk grid (false without a locator). */
    floorAt(x, z) {
        const k = this._locatorCell(x, z);
        return k >= 0 && this.locator.cells[k] === 1;
    }

    /**
     * Walks the straight line a → b over the walk grid and stops in front of the first cell
     * that is not free floor (wall, prop, outside). out = the last free point; returns true
     * when the whole segment is free. Without a locator the line is never cut.
     */
    walkRay(ax, az, bx, bz, out) {
        out.x = bx;
        out.z = bz;
        if (this.locator === null) return true;
        const dx = bx - ax;
        const dz = bz - az;
        const length = Math.sqrt(dx * dx + dz * dz);
        const steps = Math.max(1, Math.ceil(length / 0.25));
        const cells = this.locator.cells;
        const own = this._locatorCell(ax, az);
        let lastX = ax;
        let lastZ = az;
        for (let i = 1; i <= steps; i += 1) {
            const t = i / steps;
            const x = ax + dx * t;
            const z = az + dz * t;
            const k = this._locatorCell(x, z);
            if (k !== own && (k < 0 || cells[k] !== 1)) {
                out.x = lastX;
                out.z = lastZ;
                return false;
            }
            lastX = x;
            lastZ = z;
        }
        return true;
    }

    /**
     * Node of an actor standing at (x, z): the node its floor cell belongs to (hotfix AI-2:
     * the Euclidean nearest node may sit behind a shelf or a wall, and a path that starts or
     * ends there leads straight into the obstacle). Falls back to nearestNode() off the floor
     * or without a locator. The straight distance to the node lands in lastNearestDist.
     */
    nodeAt(x, z) {
        const k = this._locatorCell(x, z);
        if (k >= 0) {
            const v = this.locator.navNode[k];
            if (v >= 0 && v < this.N && this.kind[v] !== NODE_KIND.VENT) {
                const dx = this.x[v] - x;
                const dz = this.z[v] - z;
                this.lastNearestDist = Math.sqrt(dx * dx + dz * dz);
                return v;
            }
        }
        return this.nearestNode(x, z);
    }

    createSearchState() {
        return new SearchState(this.N);
    }

    /** Changes a runtime door state; bumps navVersion (path caches invalidate). */
    setDoorState(doorIndex, state) {
        if (doorIndex < 0 || doorIndex >= this.doorCount) return false;
        if (this.doorState[doorIndex] === state) return false;
        this.doorState[doorIndex] = state;
        this.navVersion += 1;
        return true;
    }

    /**
     * Acoustics of a door leaf (C4): closed = +SOUND_COST.doorLeaf for sound, walking
     * unchanged. Does not bump navVersion. Returns true when the flag changed.
     */
    setDoorAcoustics(doorIndex, closed) {
        if (doorIndex < 0 || doorIndex >= this.doorCount) return false;
        const value = closed ? 1 : 0;
        if (this.doorClosed[doorIndex] === value) return false;
        this.doorClosed[doorIndex] = value;
        return true;
    }

    bumpVersion() {
        this.navVersion += 1;
    }

    /** Directed edge index from u to v, or -1. */
    edgeBetween(u, v) {
        for (let k = this.off[u]; k < this.off[u + 1]; k += 1) {
            if (this.to[k] === v) return k;
        }
        return -1;
    }

    /** Cost of a directed edge for walking agents (Infinity = impassable). */
    walkCost(k, sizeClass = 0, canVent = false, penalty = null) {
        if (this.width[k] < SIZE_CLASS_WIDTH[sizeClass] - 1e-6) return Infinity;
        const kind = this.ekind[k];
        let cost = this.len[k];
        if (kind === EDGE_KIND.VENT) {
            if (!canVent) return Infinity;
        } else if (kind === EDGE_KIND.VENT_ENTRY) {
            if (!canVent) return Infinity;
            cost += NAV_COST.ventEntry;
        }
        const door = this.door[k];
        if (door >= 0) {
            const state = this.doorState[door];
            if (state === DOOR_STATE.LOCKED) return Infinity;
            if (state === DOOR_STATE.CLOSED) cost += NAV_COST.doorClosed;
        }
        if (penalty !== null) cost += penalty(k);
        return cost;
    }

    /** Cost of a directed edge for sound: vents ×0.7, closed doors +8, locked +14. */
    soundCost(k) {
        let cost = this.len[k];
        if (this.ekind[k] === EDGE_KIND.VENT) cost *= SOUND_COST.vent;
        const door = this.door[k];
        if (door >= 0) {
            const state = this.doorState[door];
            if (state === DOOR_STATE.LOCKED) cost += SOUND_COST.doorLocked;
            else if (state === DOOR_STATE.CLOSED) cost += SOUND_COST.doorClosed;
            else if (this.doorClosed[door] === 1) cost += SOUND_COST.doorLeaf;
        }
        return cost;
    }

    _edgeCost(k, mode, sizeClass, canVent, penalty) {
        return mode === SEARCH_MODE.SOUND ? this.soundCost(k) : this.walkCost(k, sizeClass, canVent, penalty);
    }

    /**
     * Weighted A* without allocations. Returns the number of nodes of the path
     * (0 = unreachable); the nodes are in this.pathBuf[0..length).
     */
    astar(start, goal, opts = DEFAULT_SEARCH, state = this.search) {
        this.stats.astar += 1;
        this.lastPathCost = Infinity;
        this.lastExpanded = 0;
        if (start < 0 || goal < 0 || start >= this.N || goal >= this.N) return 0;
        const sizeClass = opts.sizeClass ?? 0;
        const canVent = Boolean(opts.canVent);
        const penalty = opts.penalty ?? null;
        const maxExpansions = opts.maxExpansions ?? Infinity;
        const { x, z, off, to } = this;
        const hScale = this.hScale;
        const gx = x[goal];
        const gz = z[goal];
        const heap = this.heap;
        state.begin();
        heap.clear();
        const gen = state.gen;
        const g = state.g;
        const prev = state.prev;
        const stamp = state.stamp;
        const closed = state.closed;

        g[start] = 0;
        prev[start] = -1;
        stamp[start] = gen;
        heap.push(start, hScale * len2(x[start] - gx, z[start] - gz));
        let expanded = 0;
        let found = false;
        while (heap.size > 0) {
            const u = heap.pop();
            if (closed[u] === gen) continue;
            closed[u] = gen;
            expanded += 1;
            if (u === goal) {
                found = true;
                break;
            }
            if (expanded > maxExpansions) break;
            const gu = g[u];
            for (let k = off[u]; k < off[u + 1]; k += 1) {
                const v = to[k];
                if (closed[v] === gen) continue;
                const cost = this.walkCost(k, sizeClass, canVent, penalty);
                if (cost === Infinity) continue;
                const next = gu + cost;
                if (stamp[v] !== gen || next < g[v]) {
                    stamp[v] = gen;
                    g[v] = next;
                    prev[v] = u;
                    const dx = x[v] - gx;
                    const dz = z[v] - gz;
                    heap.push(v, next + hScale * Math.sqrt(dx * dx + dz * dz));
                }
            }
        }
        state.expanded = expanded;
        this.lastExpanded = expanded;
        this.stats.expanded += expanded;
        if (!found) return 0;
        let length = 0;
        for (let v = goal; v !== -1; v = prev[v]) length += 1;
        let index = length;
        for (let v = goal; v !== -1; v = prev[v]) {
            index -= 1;
            this.pathBuf[index] = v;
        }
        this.lastPathCost = g[goal];
        return length;
    }

    /** Allocating convenience wrapper around astar(): Int32Array of nodes or null. */
    findPath(start, goal, opts = DEFAULT_SEARCH) {
        const length = this.astar(start, goal, opts);
        return length > 0 ? this.pathBuf.slice(0, length) : null;
    }

    /**
     * Bounded multi-source Dijkstra. `sources` is a node index (distance 0) or a
     * flat array [node0, d0, node1, d1, ...]. Distances end up in `state`
     * (state.dist(v), state.prevOf(v) = one step towards the nearest source).
     * Nodes farther than maxDist stay unreached. Returns the settled count.
     */
    dijkstraBounded(sources, maxDist = Infinity, opts = DEFAULT_SEARCH, state = this.search) {
        this.stats.dijkstra += 1;
        const mode = opts.mode ?? SEARCH_MODE.WALK;
        const sizeClass = opts.sizeClass ?? 0;
        const canVent = Boolean(opts.canVent);
        const penalty = opts.penalty ?? null;
        const { off, to } = this;
        const heap = this.heap;
        state.begin();
        heap.clear();
        const gen = state.gen;
        const g = state.g;
        const prev = state.prev;
        const stamp = state.stamp;
        const closed = state.closed;

        if (typeof sources === "number") {
            this._seed(state, sources, 0, maxDist);
        } else {
            for (let index = 0; index + 1 < sources.length; index += 2) {
                this._seed(state, sources[index], sources[index + 1], maxDist);
            }
        }
        let settled = 0;
        while (heap.size > 0) {
            const u = heap.pop();
            if (closed[u] === gen) continue;
            closed[u] = gen;
            settled += 1;
            const gu = g[u];
            for (let k = off[u]; k < off[u + 1]; k += 1) {
                const v = to[k];
                if (closed[v] === gen) continue;
                const cost = this._edgeCost(k, mode, sizeClass, canVent, penalty);
                if (cost === Infinity) continue;
                const next = gu + cost;
                if (next > maxDist) continue;
                if (stamp[v] !== gen || next < g[v]) {
                    stamp[v] = gen;
                    g[v] = next;
                    prev[v] = u;
                    heap.push(v, next);
                }
            }
        }
        state.settled = settled;
        this.stats.expanded += settled;
        return settled;
    }

    _seed(state, node, distance, maxDist) {
        node |= 0;
        if (node < 0 || node >= this.N || !(distance <= maxDist)) return;
        if (state.stamp[node] !== state.gen || distance < state.g[node]) {
            state.stamp[node] = state.gen;
            state.g[node] = distance;
            state.prev[node] = -1;
            this.heap.push(node, distance);
        }
    }

    _buildNodeGrid(cellSize) {
        const N = this.N;
        let minX = Infinity;
        let minZ = Infinity;
        let maxX = -Infinity;
        let maxZ = -Infinity;
        for (let v = 0; v < N; v += 1) {
            if (this.x[v] < minX) minX = this.x[v];
            if (this.x[v] > maxX) maxX = this.x[v];
            if (this.z[v] < minZ) minZ = this.z[v];
            if (this.z[v] > maxZ) maxZ = this.z[v];
        }
        if (N === 0) {
            minX = 0;
            minZ = 0;
            maxX = 0;
            maxZ = 0;
        }
        const cellsX = Math.max(1, Math.floor((maxX - minX) / cellSize) + 1);
        const cellsZ = Math.max(1, Math.floor((maxZ - minZ) / cellSize) + 1);
        const cellStart = new Int32Array(cellsX * cellsZ + 1);
        const cellOf = new Int32Array(N);
        // Vent nodes sit above the grates (same XZ as the floor below): they never answer
        // nearestNode, or an agent under a grate would plan from inside the duct (C4).
        let indexed = 0;
        for (let v = 0; v < N; v += 1) {
            if (this.kind[v] === NODE_KIND.VENT) {
                cellOf[v] = -1;
                continue;
            }
            const cx = Math.min(cellsX - 1, Math.floor((this.x[v] - minX) / cellSize));
            const cz = Math.min(cellsZ - 1, Math.floor((this.z[v] - minZ) / cellSize));
            cellOf[v] = cz * cellsX + cx;
            cellStart[cellOf[v] + 1] += 1;
            indexed += 1;
        }
        for (let c = 0; c < cellsX * cellsZ; c += 1) cellStart[c + 1] += cellStart[c];
        const fill = cellStart.slice(0, cellsX * cellsZ);
        const cellItems = new Int32Array(Math.max(1, indexed));
        for (let v = 0; v < N; v += 1) {
            if (cellOf[v] < 0) continue;
            cellItems[fill[cellOf[v]]] = v;
            fill[cellOf[v]] += 1;
        }
        this.grid = { cellSize, minX, minZ, cellsX, cellsZ, cellStart, cellItems };
    }

    /**
     * Nearest node to (x, z) that passes `filter(node)` (optional), within maxDist.
     * Exact (ring search over a 4 m grid). Returns -1 if none; distance in lastNearestDist.
     */
    nearestNode(x, z, filter = null, maxDist = Infinity) {
        const { cellSize, minX, minZ, cellsX, cellsZ } = this.grid;
        const cx = Math.floor((x - minX) / cellSize);
        const cz = Math.floor((z - minZ) / cellSize);
        this._best = -1;
        this._bestD2 = Infinity;
        // Rings that do not touch the grid are empty: start at the first one that does.
        const firstRing = Math.max(0, cx - (cellsX - 1), -cx, cz - (cellsZ - 1), -cz);
        for (let ring = firstRing; ; ring += 1) {
            const x0 = cx - ring;
            const x1 = cx + ring;
            const z0 = cz - ring;
            const z1 = cz + ring;
            const jEnd = Math.min(z1, cellsZ - 1);
            for (let j = Math.max(z0, 0); j <= jEnd; j += 1) {
                if (j === z0 || j === z1) {
                    const iEnd = Math.min(x1, cellsX - 1);
                    for (let i = Math.max(x0, 0); i <= iEnd; i += 1) this._scanCell(j * cellsX + i, x, z, filter);
                } else {
                    if (x0 >= 0 && x0 < cellsX) this._scanCell(j * cellsX + x0, x, z, filter);
                    if (x1 >= 0 && x1 < cellsX) this._scanCell(j * cellsX + x1, x, z, filter);
                }
            }
            // Every point of ring + 1 is farther than ring · cellSize from (x, z).
            const covered = ring * cellSize;
            if (this._best >= 0 && this._bestD2 <= covered * covered) break;
            if (covered > maxDist) break;
            if (x0 <= 0 && z0 <= 0 && x1 >= cellsX - 1 && z1 >= cellsZ - 1) break;
        }
        let best = this._best;
        if (best >= 0 && this._bestD2 > maxDist * maxDist) best = -1;
        this.lastNearestDist = best >= 0 ? Math.sqrt(this._bestD2) : Infinity;
        return best;
    }

    _scanCell(cell, x, z, filter) {
        const { cellStart, cellItems } = this.grid;
        const end = cellStart[cell + 1];
        for (let n = cellStart[cell]; n < end; n += 1) {
            const v = cellItems[n];
            const dx = this.x[v] - x;
            const dz = this.z[v] - z;
            const d2 = dx * dx + dz * dz;
            if (d2 > this._bestD2 || (d2 === this._bestD2 && v > this._best)) continue;
            if (filter !== null && !filter(v)) continue;
            this._best = v;
            this._bestD2 = d2;
        }
    }

    /** Room-to-room hop count (255 = more than MAX_ROOM_HOPS or not connected). */
    hops(roomA, roomB) {
        if (roomA < 0 || roomB < 0 || roomA >= this.roomCount || roomB >= this.roomCount) return 255;
        return this.roomHops[roomA * this.roomCount + roomB];
    }

    _computeRoomHops(roomLinks) {
        const R = this.roomCount;
        const hops = new Uint8Array(R * R).fill(255);
        if (R === 0) return hops;
        const adjacency = new Uint8Array(R * R);
        const link = (a, b) => {
            if (a < 0 || b < 0 || a >= R || b >= R || a === b) return;
            adjacency[a * R + b] = 1;
            adjacency[b * R + a] = 1;
        };
        const isSightEdge = (k) => this.ekind[k] !== EDGE_KIND.VENT && this.ekind[k] !== EDGE_KIND.VENT_ENTRY;
        if (roomLinks) {
            roomLinks.forEach(([a, b]) => link(a, b));
        } else {
            for (let u = 0; u < this.N; u += 1) {
                const ru = this.room[u];
                if (ru < 0 || this.kind[u] === NODE_KIND.VENT) continue;
                for (let k = this.off[u]; k < this.off[u + 1]; k += 1) {
                    if (!isSightEdge(k)) continue;
                    const rv = this.room[this.to[k]];
                    if (rv >= 0) link(ru, rv);
                }
            }
            // Doorway / corridor nodes without a room connect every room they touch.
            const component = new Int32Array(this.N).fill(-1);
            const stack = [];
            const touched = [];
            for (let seed = 0; seed < this.N; seed += 1) {
                if (this.room[seed] >= 0 || this.kind[seed] === NODE_KIND.VENT || component[seed] >= 0) continue;
                touched.length = 0;
                component[seed] = seed;
                stack.push(seed);
                while (stack.length) {
                    const u = stack.pop();
                    for (let k = this.off[u]; k < this.off[u + 1]; k += 1) {
                        if (!isSightEdge(k)) continue;
                        const v = this.to[k];
                        const rv = this.room[v];
                        if (rv >= 0) {
                            if (!touched.includes(rv)) touched.push(rv);
                        } else if (this.kind[v] !== NODE_KIND.VENT && component[v] < 0) {
                            component[v] = seed;
                            stack.push(v);
                        }
                    }
                }
                for (let a = 0; a < touched.length; a += 1) {
                    for (let b = a + 1; b < touched.length; b += 1) link(touched[a], touched[b]);
                }
            }
        }
        const queue = new Int32Array(R);
        for (let source = 0; source < R; source += 1) {
            const row = source * R;
            hops[row + source] = 0;
            let head = 0;
            let tail = 0;
            queue[tail++] = source;
            while (head < tail) {
                const a = queue[head++];
                const depth = hops[row + a];
                if (depth >= MAX_ROOM_HOPS) continue;
                for (let b = 0; b < R; b += 1) {
                    if (adjacency[a * R + b] && hops[row + b] === 255) {
                        hops[row + b] = depth + 1;
                        queue[tail++] = b;
                    }
                }
            }
        }
        return hops;
    }
}

/**
 * Builds a NavGraph from plain node/edge lists (edges are undirected unless oneWay).
 * nodes: { x, z, y?, kind?, room?, clearance?, tags? }
 * edges: { a, b, len?, width?, kind?, door?, oneWay? }  (a, b = node indices)
 */
export function buildNavGraph({ nodes, edges, roomCount, doorCount, roomLinks = null, gridCell } = {}) {
    const N = nodes.length;
    const x = new Float32Array(N);
    const z = new Float32Array(N);
    const y = new Float32Array(N);
    const kind = new Uint8Array(N);
    const room = new Int16Array(N);
    const clearance = new Float32Array(N);
    const tags = new Uint8Array(N);
    let maxRoom = -1;
    nodes.forEach((node, index) => {
        x[index] = node.x;
        z[index] = node.z;
        y[index] = node.y ?? 0;
        kind[index] = kindIndex(node.kind, NODE_KIND_BY_NAME, NODE_KIND.ROOM);
        room[index] = node.room ?? -1;
        clearance[index] = node.clearance ?? Infinity;
        tags[index] = node.tags ?? 0;
        if (room[index] > maxRoom) maxRoom = room[index];
    });

    const degree = new Int32Array(N + 1);
    let directed = 0;
    let maxDoor = -1;
    edges.forEach((edge) => {
        degree[edge.a + 1] += 1;
        directed += 1;
        if (!edge.oneWay) {
            degree[edge.b + 1] += 1;
            directed += 1;
        }
        if ((edge.door ?? -1) > maxDoor) maxDoor = edge.door;
    });
    for (let v = 0; v < N; v += 1) degree[v + 1] += degree[v];
    const off = degree;
    const fill = off.slice(0, N);
    const to = new Int32Array(directed);
    const len = new Float32Array(directed);
    const width = new Float32Array(directed);
    const ekind = new Uint8Array(directed);
    const door = new Int16Array(directed);
    const put = (from, target, edge, length) => {
        const k = fill[from];
        fill[from] += 1;
        to[k] = target;
        len[k] = length;
        width[k] = edge.width ?? Infinity;
        ekind[k] = kindIndex(edge.kind, EDGE_KIND_BY_NAME, EDGE_KIND.WALK);
        door[k] = edge.door ?? -1;
    };
    edges.forEach((edge) => {
        const length = edge.len ?? Math.hypot(x[edge.b] - x[edge.a], y[edge.b] - y[edge.a], z[edge.b] - z[edge.a]);
        put(edge.a, edge.b, edge, length);
        if (!edge.oneWay) put(edge.b, edge.a, edge, length);
    });

    return new NavGraph({
        x,
        z,
        y,
        kind,
        room,
        clearance,
        tags,
        off,
        to,
        len,
        width,
        ekind,
        door,
        roomCount: roomCount ?? maxRoom + 1,
        doorCount: doorCount ?? maxDoor + 1,
        roomLinks,
        gridCell,
    });
}
