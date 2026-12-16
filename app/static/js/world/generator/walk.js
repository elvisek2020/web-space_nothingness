// [B] G14 walk grid of the v7 generator (02 §4.1, §7 G14, 05 §4.1 WalkGrid).
//
// walkGrid: 0.5 m cells, cols/rows = 2 × PlanGrid, same origin.
//   cells      0 = empty, 1 = floor, 2 = floor blocked by a static collider (prop)
//   roomIndex  0 = none, else RoomPlan.index + 1
//   clearance  distance (m) from the cell centre to the centre of the nearest
//              cell with value 0 or 2 (chamfer 3-4, two passes)
//   navNode    geodesically nearest nav node (multi-source BFS), −1 = none
//
// Points placed with clearance ≥ 1.0 are ≥ 0.5 m from every wall and prop
// (props are rasterised conservatively: every cell the AABB overlaps).
// Pure: no three, no DOM.

import { isPassable } from "./plan-grid.js";

export const WALK_CELL = 0.5;
export const WALK = Object.freeze({ EMPTY: 0, FLOOR: 1, BLOCKED: 2 });

const CHAMFER_ORTHO = 3;
const CHAMFER_DIAG = 4;
const CHAMFER_SCALE = WALK_CELL / CHAMFER_ORTHO;
const EPS = 1e-6;
const FAR = 0x3fffffff;

// Reused BFS queue (the generator is synchronous and reachMask is not re-entrant).
let scratchQueue = new Int32Array(0);
function queueFor(size) {
    if (scratchQueue.length < size) scratchQueue = new Int32Array(size);
    return scratchQueue;
}

/** Empty walk grid matching a PlanGrid (2 × 2 walk cells per plan cell). */
export function createWalkGrid(grid) {
    const cols = grid.cols * 2;
    const rows = grid.rows * 2;
    const size = cols * rows;
    return {
        cellSize: WALK_CELL,
        cols,
        rows,
        originX: grid.originX,
        originZ: grid.originZ,
        cells: new Uint8Array(size),
        roomIndex: new Uint16Array(size),
        clearance: new Float32Array(size),
        navNode: new Int16Array(size).fill(-1),
    };
}

/** Walk cell index of a world point, −1 outside the grid. */
export function walkIndex(walk, x, z) {
    const wx = Math.floor((x - walk.originX) / WALK_CELL + EPS);
    const wz = Math.floor((z - walk.originZ) / WALK_CELL + EPS);
    if (wx < 0 || wz < 0 || wx >= walk.cols || wz >= walk.rows) return -1;
    return wz * walk.cols + wx;
}

/** World centre of a walk cell. */
export function walkCellCenter(walk, k) {
    const wx = k % walk.cols;
    const wz = (k - wx) / walk.cols;
    return { x: walk.originX + (wx + 0.5) * WALK_CELL, z: walk.originZ + (wz + 0.5) * WALK_CELL };
}

export function clearanceAt(walk, x, z) {
    const k = walkIndex(walk, x, z);
    return k < 0 ? 0 : walk.clearance[k];
}

/** Walk cell range [w0, w1) overlapped by a world interval (open overlap). */
export function walkSpan(origin, lo, hi, limit) {
    const a = Math.max(0, Math.floor((lo - origin) / WALK_CELL + EPS));
    const b = Math.min(limit, Math.ceil((hi - origin) / WALK_CELL - EPS));
    return [a, b];
}

/** Step 1 + 2: passable plan cells → floor, room index = zone + 1. */
export function rasterizePlan(walk, grid) {
    const { cols } = walk;
    for (let cz = 0; cz < grid.rows; cz++) {
        for (let cx = 0; cx < grid.cols; cx++) {
            const k = cz * grid.cols + cx;
            const passable = isPassable(grid.cell[k]);
            const value = passable ? WALK.FLOOR : WALK.EMPTY;
            const room = passable && grid.zone[k] >= 0 ? grid.zone[k] + 1 : 0;
            const base = cz * 2 * cols + cx * 2;
            walk.cells[base] = value;
            walk.cells[base + 1] = value;
            walk.cells[base + cols] = value;
            walk.cells[base + cols + 1] = value;
            walk.roomIndex[base] = room;
            walk.roomIndex[base + 1] = room;
            walk.roomIndex[base + cols] = room;
            walk.roomIndex[base + cols + 1] = room;
        }
    }
}

/**
 * Colliding props → value 2 on every floor cell their AABB overlaps
 * (conservative; deviation from the cell-centre rule of 02 G14, see progress/b.md).
 */
export function rasterizeProps(walk, props) {
    for (const p of props) {
        if (!p.collide) continue;
        const [x0, x1] = walkSpan(walk.originX, p.x - p.w / 2, p.x + p.w / 2, walk.cols);
        const [z0, z1] = walkSpan(walk.originZ, p.z - p.d / 2, p.z + p.d / 2, walk.rows);
        for (let z = z0; z < z1; z++) {
            for (let x = x0; x < x1; x++) {
                const k = z * walk.cols + x;
                if (walk.cells[k] === WALK.FLOOR) walk.cells[k] = WALK.BLOCKED;
            }
        }
    }
}

/**
 * Chamfer 3-4 distance transform in chamfer units (3 = one orthogonal cell).
 * Sources are cells with value 0 or 2; outside the grid counts as blocked.
 * Exact chamfer distance to the nearest source (min over sources).
 */
export function chamferUnits(cols, rows, cells, out = null) {
    const size = cols * rows;
    const d = out && out.length === size ? out : new Int32Array(size);
    for (let k = 0; k < size; k++) d[k] = cells[k] === WALK.FLOOR ? FAR : 0;
    // Forward pass (left, up-left, up, up-right).
    for (let z = 0; z < rows; z++) {
        for (let x = 0; x < cols; x++) {
            const k = z * cols + x;
            let v = d[k];
            if (v === 0) continue;
            const left = x > 0 ? d[k - 1] : 0;
            const up = z > 0 ? d[k - cols] : 0;
            const ul = x > 0 && z > 0 ? d[k - cols - 1] : 0;
            const ur = x < cols - 1 && z > 0 ? d[k - cols + 1] : 0;
            if (left + CHAMFER_ORTHO < v) v = left + CHAMFER_ORTHO;
            if (up + CHAMFER_ORTHO < v) v = up + CHAMFER_ORTHO;
            if (ul + CHAMFER_DIAG < v) v = ul + CHAMFER_DIAG;
            if (ur + CHAMFER_DIAG < v) v = ur + CHAMFER_DIAG;
            d[k] = v;
        }
    }
    // Backward pass (right, down-right, down, down-left).
    for (let z = rows - 1; z >= 0; z--) {
        for (let x = cols - 1; x >= 0; x--) {
            const k = z * cols + x;
            let v = d[k];
            if (v === 0) continue;
            const right = x < cols - 1 ? d[k + 1] : 0;
            const down = z < rows - 1 ? d[k + cols] : 0;
            const dr = x < cols - 1 && z < rows - 1 ? d[k + cols + 1] : 0;
            const dl = x > 0 && z < rows - 1 ? d[k + cols - 1] : 0;
            if (right + CHAMFER_ORTHO < v) v = right + CHAMFER_ORTHO;
            if (down + CHAMFER_ORTHO < v) v = down + CHAMFER_ORTHO;
            if (dr + CHAMFER_DIAG < v) v = dr + CHAMFER_DIAG;
            if (dl + CHAMFER_DIAG < v) v = dl + CHAMFER_DIAG;
            d[k] = v;
        }
    }
    return d;
}

/** Step 3: clearance (m) = chamfer units × 0.5 / 3. */
export function computeClearance(walk) {
    const units = chamferUnits(walk.cols, walk.rows, walk.cells);
    for (let k = 0; k < units.length; k++) walk.clearance[k] = units[k] * CHAMFER_SCALE;
    return walk;
}

/** Full G14 build: plan cells, props, clearance. */
export function buildWalkGrid(grid, props) {
    const walk = createWalkGrid(grid);
    rasterizePlan(walk, grid);
    rasterizeProps(walk, props);
    computeClearance(walk);
    return walk;
}

/**
 * 4-neighbourhood BFS over cells with clearance ≥ minClearance from `startK`.
 * Returns Uint8Array mask (1 = reached). Optional `allow(k)` restricts cells.
 */
export function reachMask(walk, startK, minClearance, allow = null) {
    const { cols, clearance } = walk;
    const size = cols * walk.rows;
    const seen = new Uint8Array(size);
    const lim = minClearance - EPS;
    if (startK < 0 || clearance[startK] < lim || (allow && !allow(startK))) return seen;
    const queue = queueFor(size);
    let head = 0;
    let tail = 0;
    queue[tail++] = startK;
    seen[startK] = 1;
    const visit = (n) => {
        if (seen[n] || clearance[n] < lim || (allow !== null && !allow(n))) return;
        seen[n] = 1;
        queue[tail++] = n;
    };
    while (head < tail) {
        const k = queue[head++];
        const x = k % cols;
        if (x > 0) visit(k - 1);
        if (x < cols - 1) visit(k + 1);
        if (k >= cols) visit(k - cols);
        if (k + cols < size) visit(k + cols);
    }
    return seen;
}

/**
 * Multi-source BFS from the nav nodes → walk.navNode (geodesically nearest
 * node, reachable without rays). Expands through floor cells (1); blocked
 * cells (2) get a node from a neighbour but never pass it on.
 */
export function assignNavNodes(walk, nodes) {
    const { cols, rows, cells, navNode } = walk;
    const size = cols * rows;
    navNode.fill(-1);
    const queue = new Int32Array(size);
    let head = 0;
    let tail = 0;
    for (const node of nodes) {
        const k = walkIndex(walk, node.x, node.z);
        if (k < 0 || cells[k] === WALK.EMPTY || navNode[k] >= 0) continue;
        navNode[k] = node.index;
        queue[tail++] = k;
    }
    while (head < tail) {
        const k = queue[head++];
        if (cells[k] !== WALK.FLOOR) continue;
        const x = k % cols;
        const v = navNode[k];
        if (x > 0 && navNode[k - 1] < 0 && cells[k - 1] !== WALK.EMPTY) {
            navNode[k - 1] = v;
            queue[tail++] = k - 1;
        }
        if (x < cols - 1 && navNode[k + 1] < 0 && cells[k + 1] !== WALK.EMPTY) {
            navNode[k + 1] = v;
            queue[tail++] = k + 1;
        }
        if (k >= cols && navNode[k - cols] < 0 && cells[k - cols] !== WALK.EMPTY) {
            navNode[k - cols] = v;
            queue[tail++] = k - cols;
        }
        if (k + cols < size && navNode[k + cols] < 0 && cells[k + cols] !== WALK.EMPTY) {
            navNode[k + cols] = v;
            queue[tail++] = k + cols;
        }
    }
    return walk;
}

/**
 * Minimum clearance along a segment sampled every `step` m (ends included).
 * Returns 0 when a sample leaves the grid.
 */
export function segmentClearance(walk, ax, az, bx, bz, step = 0.25) {
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.sqrt(dx * dx + dz * dz);
    const n = Math.max(1, Math.ceil(len / step));
    let min = Infinity;
    for (let i = 0; i <= n; i++) {
        const t = i / n;
        const c = clearanceAt(walk, ax + dx * t, az + dz * t);
        if (c < min) min = c;
        if (min === 0) break;
    }
    return min;
}
