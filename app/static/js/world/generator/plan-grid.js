// [B] PlanGrid (1 m cells) and pure grid helpers for the v7 generator (02 §4.1).
// Rects are cell rects { x0, z0, x1, z1 } with exclusive x1/z1.

export const CELL = Object.freeze({
    VOID: 0,
    ROOM: 1,
    CORRIDOR: 2,
    SHAFT: 3,
    DOOR: 4,
    OBSTACLE: 5,
});

/** Expected generation failure: the attempt is discarded and retried. */
export class GenerationError extends Error {
    constructor(message) {
        super(message);
        this.name = "GenerationError";
    }
}

/** Passable plan cells: ROOM, CORRIDOR, SHAFT, DOOR. */
export function isPassable(type) {
    return type >= CELL.ROOM && type <= CELL.DOOR;
}

/** Corridor-like cells a room door can open into. */
export function isCorridorCell(type) {
    return type === CELL.CORRIDOR || type === CELL.SHAFT;
}

export function createPlanGrid(cols, rows) {
    const size = cols * rows;
    return {
        cellSize: 1,
        cols,
        rows,
        originX: -cols / 2,
        originZ: -rows / 2,
        cell: new Uint8Array(size),
        zone: new Int16Array(size).fill(-1),
        door: new Int16Array(size).fill(-1),
    };
}

export function inBounds(grid, x, z) {
    return x >= 0 && z >= 0 && x < grid.cols && z < grid.rows;
}

/** Cell type, VOID outside the grid. */
export function getCell(grid, x, z) {
    return inBounds(grid, x, z) ? grid.cell[z * grid.cols + x] : CELL.VOID;
}

/** Writes a cell; the outermost ring stays VOID (hull, V1). Returns success. */
export function setCell(grid, x, z, type) {
    if (x < 1 || z < 1 || x >= grid.cols - 1 || z >= grid.rows - 1) return false;
    grid.cell[z * grid.cols + x] = type;
    return true;
}

export function paintRect(grid, rect, type) {
    const x0 = Math.max(1, rect.x0);
    const z0 = Math.max(1, rect.z0);
    const x1 = Math.min(grid.cols - 1, rect.x1);
    const z1 = Math.min(grid.rows - 1, rect.z1);
    for (let z = z0; z < z1; z++) {
        const row = z * grid.cols;
        for (let x = x0; x < x1; x++) grid.cell[row + x] = type;
    }
}

/** Fill a typed array (zone/door/…) over a rect, clipped to the grid. */
export function fillRect(grid, array, rect, value) {
    const x0 = Math.max(0, rect.x0);
    const z0 = Math.max(0, rect.z0);
    const x1 = Math.min(grid.cols, rect.x1);
    const z1 = Math.min(grid.rows, rect.z1);
    for (let z = z0; z < z1; z++) {
        const row = z * grid.cols;
        for (let x = x0; x < x1; x++) array[row + x] = value;
    }
}

export function rectW(r) {
    return r.x1 - r.x0;
}

export function rectD(r) {
    return r.z1 - r.z0;
}

export function rectArea(r) {
    return Math.max(0, r.x1 - r.x0) * Math.max(0, r.z1 - r.z0);
}

export function rectsOverlap(a, b) {
    return a.x0 < b.x1 && b.x0 < a.x1 && a.z0 < b.z1 && b.z0 < a.z1;
}

export function copyRect(r) {
    return { x0: r.x0, z0: r.z0, x1: r.x1, z1: r.z1 };
}

/** Centre cell (integer) of a rect. */
export function centerCell(r) {
    return { x: Math.floor((r.x0 + r.x1) / 2), z: Math.floor((r.z0 + r.z1) / 2) };
}

/** World-space centre of a cell rect (metres, multiples of 0.5). */
export function rectWorldCenter(grid, r) {
    return { x: grid.originX + (r.x0 + r.x1) / 2, z: grid.originZ + (r.z0 + r.z1) / 2 };
}

/** World-space bounds of a cell rect. */
export function rectToWorld(grid, r) {
    return {
        minX: grid.originX + r.x0,
        maxX: grid.originX + r.x1,
        minZ: grid.originZ + r.z0,
        maxZ: grid.originZ + r.z1,
    };
}

/**
 * Ring of cells around a rect (8-neighbourhood) contains no passable cell.
 * Used to keep a 1-cell wall between zones that are not joined by a door.
 */
export function ringIsClear(grid, r) {
    for (let x = r.x0 - 1; x <= r.x1; x++) {
        if (isPassable(getCell(grid, x, r.z0 - 1)) || isPassable(getCell(grid, x, r.z1))) return false;
    }
    for (let z = r.z0; z < r.z1; z++) {
        if (isPassable(getCell(grid, r.x0 - 1, z)) || isPassable(getCell(grid, r.x1, z))) return false;
    }
    return true;
}

/**
 * 4-neighbourhood BFS over cells accepted by `passable(type)`.
 * Returns Int32Array of step distances (−1 = unreachable).
 */
export function bfsCells(grid, startX, startZ, passable = isPassable, out = null) {
    const size = grid.cols * grid.rows;
    const dist = out && out.length === size ? out : new Int32Array(size);
    dist.fill(-1);
    if (!inBounds(grid, startX, startZ)) return dist;
    const start = startZ * grid.cols + startX;
    if (!passable(grid.cell[start])) return dist;
    const queue = new Int32Array(size);
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    dist[start] = 0;
    const cols = grid.cols;
    while (head < tail) {
        const k = queue[head++];
        const x = k % cols;
        const d = dist[k] + 1;
        if (x > 0 && dist[k - 1] < 0 && passable(grid.cell[k - 1])) {
            dist[k - 1] = d;
            queue[tail++] = k - 1;
        }
        if (x < cols - 1 && dist[k + 1] < 0 && passable(grid.cell[k + 1])) {
            dist[k + 1] = d;
            queue[tail++] = k + 1;
        }
        if (k >= cols && dist[k - cols] < 0 && passable(grid.cell[k - cols])) {
            dist[k - cols] = d;
            queue[tail++] = k - cols;
        }
        if (k + cols < size && dist[k + cols] < 0 && passable(grid.cell[k + cols])) {
            dist[k + cols] = d;
            queue[tail++] = k + cols;
        }
    }
    return dist;
}

/** Count cells matching a predicate over cell types. */
export function countCells(grid, predicate = isPassable) {
    let n = 0;
    for (let i = 0; i < grid.cell.length; i++) if (predicate(grid.cell[i])) n++;
    return n;
}

/**
 * Greedy merge of a cell mask into maximal rectangles (02 G16): row runs grow
 * downwards while the next row has the same X range. Deterministic order.
 * @param {(x:number, z:number) => boolean} mask
 */
export function mergeRects(cols, rows, mask) {
    const used = new Uint8Array(cols * rows);
    const out = [];
    for (let z = 0; z < rows; z++) {
        for (let x = 0; x < cols; x++) {
            const k = z * cols + x;
            if (used[k] || !mask(x, z)) continue;
            let x1 = x + 1;
            while (x1 < cols && !used[z * cols + x1] && mask(x1, z)) x1++;
            let z1 = z + 1;
            for (;;) {
                if (z1 >= rows) break;
                let full = true;
                for (let xx = x; xx < x1; xx++) {
                    if (used[z1 * cols + xx] || !mask(xx, z1)) {
                        full = false;
                        break;
                    }
                }
                if (!full) break;
                z1++;
            }
            for (let zz = z; zz < z1; zz++) for (let xx = x; xx < x1; xx++) used[zz * cols + xx] = 1;
            out.push({ x0: x, z0: z, x1, z1 });
        }
    }
    return out;
}
