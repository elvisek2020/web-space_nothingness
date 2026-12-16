// 2D light occupancy of a sector for the bake (04 §6.2): the walk grid's 0.5 m
// cells, where only empty cells (walkGrid.cells == 0: walls, hull, outside) stop
// light. Static props (cells == 2) let light through, doors count as open.
// Line of sight is a grid DDA (Amanatides–Woo). Pure: no `three`, no DOM, no
// allocations per query; runs in Vitest and in the bake worker.

export const OCCUPANCY_CELL = 0.5;

/** walkGrid.cells values (02 §8: 0 empty, 1 floor, 2 floor under a static prop). */
export const WALK_EMPTY = 0;

/**
 * Cell visit order of the "nearest open cell" search around a start point:
 * own cell, the 4 edge neighbours, then the 4 corners (deterministic).
 */
const NEIGHBOURS = Object.freeze([
    [0, 0], [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1],
]);

const EPS = 1e-9;

export class OccupancyGrid {
    /**
     * @param {{ cols: number, rows: number, originX: number, originZ: number, cell?: number,
     *           solid: Uint8Array, roomIndex?: ArrayLike<number>|null }} data
     *   solid[k] = 1 blocks light; roomIndex = walkGrid.roomIndex (Room.index + 1, 0 = none)
     */
    constructor({ cols, rows, originX = 0, originZ = 0, cell = OCCUPANCY_CELL, solid, roomIndex = null }) {
        if (!(cols > 0 && rows > 0)) throw new RangeError("OccupancyGrid needs cols and rows");
        if (!solid || solid.length < cols * rows) throw new RangeError("OccupancyGrid needs solid[cols × rows]");
        this.cols = cols;
        this.rows = rows;
        this.originX = originX;
        this.originZ = originZ;
        this.cell = cell;
        this.inverseCell = 1 / cell;
        this.solid = solid;
        this.roomIndex = roomIndex;
        /** Rays traced since construction (diagnostics, bake statistics). */
        this.rays = 0;
        /** Cells stepped through by those rays. */
        this.steps = 0;
    }

    get size() {
        return this.cols * this.rows;
    }

    /** Column of world x (may be outside 0..cols−1). */
    colOf(x) {
        return Math.floor((x - this.originX) * this.inverseCell);
    }

    /** Row of world z (may be outside 0..rows−1). */
    rowOf(z) {
        return Math.floor((z - this.originZ) * this.inverseCell);
    }

    /** Cell index of (x, z), −1 outside the grid. */
    cellAt(x, z) {
        const col = this.colOf(x);
        const row = this.rowOf(z);
        if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return -1;
        return row * this.cols + col;
    }

    /** True when cell (col, row) stops light; cells outside the grid do. */
    blocked(col, row) {
        if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return true;
        return this.solid[row * this.cols + col] !== 0;
    }

    /** World x of the centre of column `col`. */
    centerX(col) {
        return this.originX + (col + 0.5) * this.cell;
    }

    /** World z of the centre of row `row`. */
    centerZ(row) {
        return this.originZ + (row + 0.5) * this.cell;
    }

    /** Room.index of a cell (walkGrid.roomIndex − 1), −1 for none. */
    roomOfCell(k) {
        if (!this.roomIndex || k < 0 || k >= this.size) return -1;
        return this.roomIndex[k] - 1;
    }

    /** Room.index at (x, z), −1 outside rooms (doorways, walls, outside). */
    roomAt(x, z) {
        return this.roomOfCell(this.cellAt(x, z));
    }

    /**
     * Cell a ray from (x, z) starts in: the cell of the point when it lets light
     * through, else the nearest open cell of its 3 × 3 neighbourhood (a vertex on
     * the edge of a floor may round into the wall cell). −1 outside the grid.
     */
    openCellNear(x, z) {
        const col = this.colOf(x);
        const row = this.rowOf(z);
        if (!this.blocked(col, row)) return row * this.cols + col;
        let best = -1;
        let bestD = Infinity;
        for (let i = 1; i < NEIGHBOURS.length; i += 1) {
            const c = col + NEIGHBOURS[i][0];
            const r = row + NEIGHBOURS[i][1];
            if (this.blocked(c, r)) continue;
            const dx = this.centerX(c) - x;
            const dz = this.centerZ(r) - z;
            const d = dx * dx + dz * dz;
            if (d < bestD - EPS) {
                bestD = d;
                best = r * this.cols + c;
            }
        }
        if (best >= 0) return best;
        return col < 0 || row < 0 || col >= this.cols || row >= this.rows ? -1 : row * this.cols + col;
    }

    /**
     * 2D line of sight from (x0, z0) to (x1, z1) through the grid (Amanatides–Woo).
     * The start and end cells never block (a ray starts at a surface and ends at a
     * fixture mounted on a wall). A ray through an exact lattice corner is blocked
     * only when both cells beside the corner block (no leak through a diagonal
     * wall seam, but a ray may graze a single convex corner).
     * @returns {boolean} true when no blocking cell lies between the two points
     */
    lineOfSight(x0, z0, x1, z1) {
        this.rays += 1;
        const gx0 = (x0 - this.originX) * this.inverseCell;
        const gz0 = (z0 - this.originZ) * this.inverseCell;
        const gx1 = (x1 - this.originX) * this.inverseCell;
        const gz1 = (z1 - this.originZ) * this.inverseCell;
        let col = Math.floor(gx0);
        let row = Math.floor(gz0);
        const endCol = Math.floor(gx1);
        const endRow = Math.floor(gz1);
        if (col === endCol && row === endRow) return true;
        const dx = gx1 - gx0;
        const dz = gz1 - gz0;
        const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
        const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
        const tDeltaX = stepX !== 0 ? 1 / Math.abs(dx) : Infinity;
        const tDeltaZ = stepZ !== 0 ? 1 / Math.abs(dz) : Infinity;
        let tMaxX = stepX > 0 ? (col + 1 - gx0) * tDeltaX : stepX < 0 ? (gx0 - col) * tDeltaX : Infinity;
        let tMaxZ = stepZ > 0 ? (row + 1 - gz0) * tDeltaZ : stepZ < 0 ? (gz0 - row) * tDeltaZ : Infinity;
        // Each step moves one column or row (two at a corner): never more than this.
        let remaining = Math.abs(endCol - col) + Math.abs(endRow - row);
        let steps = 0;
        while (remaining > 0) {
            const diff = tMaxX - tMaxZ;
            if (diff < -EPS) {
                col += stepX;
                tMaxX += tDeltaX;
                remaining -= 1;
            } else if (diff > EPS) {
                row += stepZ;
                tMaxZ += tDeltaZ;
                remaining -= 1;
            } else {
                // Exact corner: blocked only when both side cells block.
                if (this.blocked(col + stepX, row) && this.blocked(col, row + stepZ)) {
                    this.steps += steps + 1;
                    return false;
                }
                col += stepX;
                row += stepZ;
                tMaxX += tDeltaX;
                tMaxZ += tDeltaZ;
                remaining -= 2;
            }
            steps += 1;
            if (col === endCol && row === endRow) break;
            if (remaining <= 0) break;
            if (this.blocked(col, row)) {
                this.steps += steps;
                return false;
            }
        }
        this.steps += steps;
        return true;
    }
}

/**
 * Occupancy of a walk grid (WorldData.walkGrid, 05 §4.1): cells == 0 block light,
 * floor (1) and props (2) do not. The walk grid is only read (it is shared with
 * the plan and the collision); `solid` is a new array.
 * @param {{ cellSize?: number, originX: number, originZ: number, cols: number, rows: number,
 *           cells: ArrayLike<number>, roomIndex?: ArrayLike<number> }} walkGrid
 * @returns {OccupancyGrid}
 */
export function fromWalkGrid(walkGrid) {
    if (!walkGrid?.cells) throw new TypeError("fromWalkGrid needs walkGrid.cells");
    const { cols, rows } = walkGrid;
    const size = cols * rows;
    const solid = new Uint8Array(size);
    const cells = walkGrid.cells;
    for (let k = 0; k < size; k += 1) solid[k] = cells[k] === WALK_EMPTY ? 1 : 0;
    return new OccupancyGrid({
        cols,
        rows,
        originX: walkGrid.originX ?? 0,
        originZ: walkGrid.originZ ?? 0,
        cell: walkGrid.cellSize ?? walkGrid.cell ?? OCCUPANCY_CELL,
        solid,
        roomIndex: walkGrid.roomIndex ?? null,
    });
}
