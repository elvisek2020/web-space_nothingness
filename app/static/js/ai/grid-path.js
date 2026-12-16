// Local path planner on the world's walk grid (hotfix AI-2). The navigation graph is sparse
// in rooms (a node every ≈ 6 m), so the first and the last leg of a route (agent → first
// node, last node → the goal point, a chaser → the player behind a shelf) used to be a
// straight line, and a prop in that line pinned the agent. GridPath plans those legs over
// the 0.5 m floor cells around the props: breadth-first search over the cells the body fits
// on, then string pulling over the cell path.
// Pure module: no three.js, no DOM; every buffer is allocated once per sector.

export const GRID_PATH = Object.freeze({
    maxExpand: 6000, // cells one search may expand
    maxPoints: 48, // waypoints of one result
    snapRings: 4, // start / goal are moved to a fitting cell at most this many cells away
    sampleStep: 0.25, // line tests sample the grid every this many metres
    margin: 0.04, // clearance required on top of the body radius (m)
    span: 10, // the search stays within this many metres around the start–goal box (a local leg)
    partialGain: 0.75, // a partial result must bring the body at least this much closer (m)
    barrierPad: 2.2, // barriers (locked door leaves) are stamped this far around: above every body radius
    barrierBare: 0.3, // a bare line is cut by a barrier this close to a cell centre (m)
});

const DX = [1, -1, 0, 0, 1, 1, -1, -1];
const DZ = [0, 0, 1, -1, 1, -1, 1, -1];

export class GridPath {
    /**
     * @param {{ cellSize: number, originX: number, originZ: number, cols: number, rows: number, cells: Uint8Array }} walkGrid
     *   cells: 1 = free floor, 2 = floor under a static collider, 0 = void
     * @param {Float32Array} clearance metres from the cell centre to the nearest obstacle cell
     *   (level-adapter.js distanceTransform)
     */
    constructor(walkGrid, clearance, options = {}) {
        this.grid = walkGrid;
        this.clearance = clearance;
        this.cell = walkGrid.cellSize || 0.5;
        this.cols = walkGrid.cols;
        this.rows = walkGrid.rows;
        this.maxExpand = options.maxExpand ?? GRID_PATH.maxExpand;
        const size = this.cols * this.rows;
        this._parent = new Int32Array(size);
        this._stamp = new Uint32Array(size);
        this._mark = 0;
        this._queue = new Int32Array(Math.min(size, this.maxExpand + 16));
        this._cells = new Int32Array(Math.min(size, this.maxExpand + 16));
        const points = options.maxPoints ?? GRID_PATH.maxPoints;
        /** Result of the last find(): xs[0..count), zs[0..count) (the start is not included). */
        this.xs = new Float32Array(points);
        this.zs = new Float32Array(points);
        this.count = 0;
        this.stats = { searches: 0, expanded: 0, failed: 0, exact: 0 };
        this.lastExpanded = 0;
        /** true when the last result needed the exact pass (a narrow gap between props). */
        this.tight = false;
        /** true when the last result ends at the reachable cell nearest to the goal, not at the goal. */
        this.partial = false;
        this._tail = 0;
        // the test of the running pass: clearance ≥ _r, or the caller's exact body test
        this._r = 0;
        this._exact = null;
        // exact.fit(cell) answers are kept while exact.key stays the same (same body radius,
        // same colliders): the exact pass asks the collision once per cell, not per search
        this._memo = new Uint32Array(size);
        this._memoVal = new Uint8Array(size);
        this._memoMark = 1;
        this._memoKey = NaN;
        // Barriers: boxes that are not in the walk grid (locked door leaves are dynamic
        // colliders). _barrier[k] = metres from the cell centre to the nearest box (Infinity
        // far away); allocated with the first barrier.
        this._barrier = null;
        this._barrierList = [];
        this.barriers = 0;
        /** Distance of the cell found by the last nearestReached() to its point (m). */
        this.nearestDist = Infinity;
    }

    /**
     * Boxes ({ minX, maxX, minZ, maxZ }) no body may cross although the walk grid shows free
     * floor there: colliders added at runtime (the leaves of locked doors, barrels, a turret).
     * Hotfix AI-3: a leg through a locked arena door used to be planned and then thrown away
     * as a whole, and the boss stood; a leg through a barrel pinned it against the barrel.
     * A cell counts as blocked for a body of radius r when its centre is closer than r to a
     * box. Called when the collision changes, never per frame.
     */
    setBarriers(boxes) {
        const list = this._barrierList;
        let field = this._barrier;
        if (field !== null) for (let i = 0; i < list.length; i += 1) field[list[i]] = Infinity;
        list.length = 0;
        this.barriers = boxes ? boxes.length : 0;
        if (this.barriers === 0) return 0;
        if (field === null) {
            field = new Float32Array(this.cols * this.rows).fill(Infinity);
            this._barrier = field;
        }
        const pad = GRID_PATH.barrierPad;
        const cell = this.cell;
        const cells = this.grid.cells;
        for (let b = 0; b < boxes.length; b += 1) {
            const box = boxes[b];
            const c0 = Math.max(0, Math.floor((box.minX - pad - this.grid.originX) / cell));
            const c1 = Math.min(this.cols - 1, Math.floor((box.maxX + pad - this.grid.originX) / cell));
            const r0 = Math.max(0, Math.floor((box.minZ - pad - this.grid.originZ) / cell));
            const r1 = Math.min(this.rows - 1, Math.floor((box.maxZ + pad - this.grid.originZ) / cell));
            for (let r = r0; r <= r1; r += 1) {
                const z = this.grid.originZ + (r + 0.5) * cell;
                const dz = z < box.minZ ? box.minZ - z : z > box.maxZ ? z - box.maxZ : 0;
                for (let c = c0; c <= c1; c += 1) {
                    const k = r * this.cols + c;
                    if (cells[k] !== 1) continue;
                    const x = this.grid.originX + (c + 0.5) * cell;
                    const dx = x < box.minX ? box.minX - x : x > box.maxX ? x - box.maxX : 0;
                    const d = Math.sqrt(dx * dx + dz * dz);
                    if (d >= pad) continue;
                    if (field[k] === Infinity) list.push(k);
                    if (d < field[k]) field[k] = d;
                }
            }
        }
        return list.length;
    }

    /** Cell index of a point, −1 outside the grid. */
    cellOf(x, z) {
        const c = Math.floor((x - this.grid.originX) / this.cell + 1e-6);
        const r = Math.floor((z - this.grid.originZ) / this.cell + 1e-6);
        if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return -1;
        return r * this.cols + c;
    }

    cellX(k) {
        return this.grid.originX + ((k % this.cols) + 0.5) * this.cell;
    }

    cellZ(k) {
        return this.grid.originZ + (Math.floor(k / this.cols) + 0.5) * this.cell;
    }

    /** Free floor cell a body of radius r fits on by the clearance field. */
    fits(k, r) {
        return k >= 0 && this.grid.cells[k] === 1 && this.clearance[k] >= r && (this._barrier === null || this._barrier[k] >= r);
    }

    /**
     * true when the straight segment stays on free floor with clearance ≥ r (sampled every
     * 0.25 m, ends included). r = 0 tests the bare line: floor cells only.
     */
    lineClear(ax, az, bx, bz, r = 0) {
        const dx = bx - ax;
        const dz = bz - az;
        const length = Math.sqrt(dx * dx + dz * dz);
        const steps = Math.max(1, Math.ceil(length / GRID_PATH.sampleStep));
        const barrier = this._barrier;
        const keep = Math.max(r, GRID_PATH.barrierBare);
        for (let i = 0; i <= steps; i += 1) {
            const t = i / steps;
            const k = this.cellOf(ax + dx * t, az + dz * t);
            if (k < 0 || this.grid.cells[k] !== 1 || this.clearance[k] < r) return false;
            if (barrier !== null && barrier[k] < keep) return false;
        }
        return true;
    }

    /**
     * true when no wall (void cell) lies on the straight segment; props on the floor
     * (cells 2) do not count. Sound and the proximity sense pass over a shelf, not a wall.
     */
    openAir(ax, az, bx, bz) {
        const dx = bx - ax;
        const dz = bz - az;
        const length = Math.sqrt(dx * dx + dz * dz);
        const steps = Math.max(1, Math.ceil(length / GRID_PATH.sampleStep));
        for (let i = 0; i <= steps; i += 1) {
            const t = i / steps;
            const k = this.cellOf(ax + dx * t, az + dz * t);
            if (k < 0 || this.grid.cells[k] === 0) return false;
        }
        return true;
    }

    /** exact.fit(k), asked once per cell while exact.key is unchanged. */
    _fit(k) {
        if (this._memo[k] === this._memoMark) return this._memoVal[k] === 1;
        const fits = this._exact.fit(k);
        this._memo[k] = this._memoMark;
        this._memoVal[k] = fits ? 1 : 0;
        return fits;
    }

    /** The body fits on cell k in the running pass. */
    _ok(k) {
        if (this.grid.cells[k] !== 1) return false;
        if (this._barrier !== null && this._barrier[k] < this._r) return false;
        return this._exact === null ? this.clearance[k] >= this._r : this._fit(k);
    }

    /** The body walks the straight segment in the running pass. */
    _line(ax, az, bx, bz) {
        return this._exact === null ? this.lineClear(ax, az, bx, bz, this._r) : this._exact.clear(ax, az, bx, bz);
    }

    /**
     * Cell the body fits on nearest to (x, z), at most snapRings cells away and joined to the
     * point by a bare line over free floor (never the far side of a shelf). −1 = none.
     * With r given it tests the clearance field (also outside a search).
     * throughBarrier = true: the point may lie inside a barrier (a body caught in the passage
     * of a locked door): the line to the cell is not cut by the barrier it starts in.
     */
    snap(x, z, r = NaN, throughBarrier = false) {
        if (r === r) {
            this._r = r;
            this._exact = null;
        }
        const k0 = this.cellOf(x, z);
        if (k0 < 0) return -1;
        if (this._ok(k0)) return k0;
        const c0 = k0 % this.cols;
        const r0 = (k0 - c0) / this.cols;
        const rings = GRID_PATH.snapRings;
        let best = -1;
        let bestD = Infinity;
        for (let dz = -rings; dz <= rings; dz += 1) {
            const rr = r0 + dz;
            if (rr < 0 || rr >= this.rows) continue;
            for (let dx = -rings; dx <= rings; dx += 1) {
                const cc = c0 + dx;
                if (cc < 0 || cc >= this.cols) continue;
                const k = rr * this.cols + cc;
                if (this.grid.cells[k] !== 1) continue;
                const px = this.cellX(k) - x;
                const pz = this.cellZ(k) - z;
                const d = px * px + pz * pz;
                if (d >= bestD || !this._ok(k)) continue;
                if (!this._bareLine(x, z, this.cellX(k), this.cellZ(k), !throughBarrier)) continue;
                bestD = d;
                best = k;
            }
        }
        return best;
    }

    /**
     * Line over cells that are not obstacles (nor, with barriers = true, under a barrier); the
     * first point's own cell is not tested.
     */
    _bareLine(ax, az, bx, bz, barriers = true) {
        const dx = bx - ax;
        const dz = bz - az;
        const length = Math.sqrt(dx * dx + dz * dz);
        const steps = Math.max(1, Math.ceil(length / GRID_PATH.sampleStep));
        const own = this.cellOf(ax, az);
        const barrier = barriers ? this._barrier : null;
        for (let i = 1; i <= steps; i += 1) {
            const t = i / steps;
            const k = this.cellOf(ax + dx * t, az + dz * t);
            if (k === own) continue;
            if (k < 0 || this.grid.cells[k] !== 1) return false;
            if (barrier !== null && barrier[k] < GRID_PATH.barrierBare) return false;
        }
        return true;
    }

    /**
     * Plans a way for a body of radius `radius` from (ax, az) to (bx, bz). Returns the number
     * of waypoints in xs / zs (the last one is the goal, or the fitting cell next to it when
     * the goal itself is too close to an obstacle); 0 = no way within the search span.
     *
     * First pass: cells whose clearance covers the body. A cell touched by a collider counts
     * as blocked, so a gap of 1–1.5 m between two props (a crate stack by the end of a shelf)
     * has no such cell although the body fits. When the caller gives `exact`
     * ({ key, fit(cell) → boolean, clear(ax, az, bx, bz) → boolean }: the real body against
     * the real colliders; key changes with the body radius and the colliders), a second pass
     * tests every free floor cell with it.
     *
     * partial = true: when the goal cannot be reached (a pocket behind a gap too narrow for
     * this body), the result leads to the reachable cell nearest to the goal, if that is at
     * least partialGain m closer than the start (this.partial = true).
     */
    find(ax, az, bx, bz, radius, exact = null, partial = false) {
        this.stats.searches += 1;
        this.tight = false;
        this.partial = false;
        this._r = radius + GRID_PATH.margin;
        this._exact = null;
        let count = this._search(ax, az, bx, bz);
        if (count === 0 && exact !== null) {
            this.stats.exact += 1;
            this._useExact(exact);
            count = this._search(ax, az, bx, bz);
            this.tight = count > 0;
            if (count === 0 && partial) count = this._nearest(ax, az, bx, bz);
            this._exact = null;
        } else if (count === 0 && partial) {
            count = this._nearest(ax, az, bx, bz);
        }
        if (count === 0) this.stats.failed += 1;
        return count;
    }

    /** Switches the running pass to the caller's exact body test (null = the clearance field). */
    _useExact(exact) {
        this._exact = exact;
        if (exact === null || exact.key === this._memoKey) return;
        this._memoKey = exact.key;
        this._memoMark += 1;
        if (this._memoMark === 0xffffffff) {
            this._memo.fill(0);
            this._memoMark = 1;
        }
    }

    /**
     * Floods the floor a body of radius `radius` walks to from (ax, az), at most `range` m
     * away along either axis (hotfix AI-3: one search answers "is there a way to the player,
     * to a graph node that leads on, or at least closer" for a body that left its graph).
     * Returns the number of cells reached. reached(), nearestReached() and traceTo() read the
     * result until the next find(), flood() or snap(…, r). exact: the body test of find()'s
     * second pass, used instead of the clearance field when given.
     */
    flood(ax, az, radius, range, exact = null) {
        this.stats.searches += 1;
        this.count = 0;
        this._tail = 0;
        this.partial = false;
        this.tight = exact !== null;
        this._r = radius + GRID_PATH.margin;
        this._useExact(exact);
        if (exact !== null) this.stats.exact += 1;
        const start = this.snap(ax, az);
        if (start < 0) {
            // nothing is reached: reached() must not see the cells of an older search
            this._mark += 1;
            return 0;
        }
        const pad = Math.ceil(range / this.cell);
        const sc = start % this.cols;
        const sr = (start - sc) / this.cols;
        this._bfs(start, -1, Math.max(0, sc - pad), Math.min(this.cols - 1, sc + pad), Math.max(0, sr - pad), Math.min(this.rows - 1, sr + pad));
        return this._tail;
    }

    /** Cell k was reached by the last search (flood() or find()). */
    reached(k) {
        return k >= 0 && this._stamp[k] === this._mark;
    }

    /** Reached cell nearest to (x, z) by the straight line (−1 = none); the distance lands in nearestDist. */
    nearestReached(x, z) {
        const queue = this._queue;
        let best = -1;
        let bestD = Infinity;
        for (let i = 0; i < this._tail; i += 1) {
            const k = queue[i];
            const dx = this.cellX(k) - x;
            const dz = this.cellZ(k) - z;
            const d = dx * dx + dz * dz;
            if (d < bestD) {
                bestD = d;
                best = k;
            }
        }
        this.nearestDist = Math.sqrt(bestD);
        return best;
    }

    /**
     * Waypoints from (ax, az) (the point the last search started at) to reached cell k, string
     * pulled; (bx, bz) = an exact point behind the cell (NaN = the cell centre). Returns the
     * count in xs / zs, 0 when the cell was not reached or the way is longer than maxPoints.
     */
    traceTo(k, ax, az, bx = NaN, bz = NaN) {
        this.count = 0;
        if (!this.reached(k)) return 0;
        return this._trace(k, ax, az, bx, bz);
    }

    /** After a failed search: the way to the flooded cell nearest to the goal point (0 = no gain). */
    _nearest(ax, az, bx, bz) {
        const queue = this._queue;
        let best = -1;
        let bestD = Infinity;
        for (let i = 0; i < this._tail; i += 1) {
            const k = queue[i];
            const dx = this.cellX(k) - bx;
            const dz = this.cellZ(k) - bz;
            const d = dx * dx + dz * dz;
            if (d < bestD) {
                bestD = d;
                best = k;
            }
        }
        if (best < 0) return 0;
        const fromStart = Math.sqrt((ax - bx) * (ax - bx) + (az - bz) * (az - bz));
        if (Math.sqrt(bestD) > fromStart - GRID_PATH.partialGain) return 0;
        const count = this._trace(best, ax, az, NaN, NaN);
        this.partial = count > 0;
        return count;
    }

    _search(ax, az, bx, bz) {
        this.count = 0;
        this._tail = 0;
        const start = this.snap(ax, az);
        if (start < 0) return 0;
        const goal = this.snap(bx, bz);
        const cols = this.cols;
        // a local leg: nothing outside the start–goal box grown by the span is expanded
        const pad = Math.ceil(GRID_PATH.span / this.cell);
        const sc = start % cols;
        const sr = (start - sc) / cols;
        const target = goal >= 0 ? goal : this.cellOf(bx, bz); // no fitting cell at the goal: flood towards it
        const gc = target >= 0 ? target % cols : sc;
        const gr = target >= 0 ? (target - gc) / cols : sr;
        const minC = Math.max(0, Math.min(sc, gc) - pad);
        const maxC = Math.min(cols - 1, Math.max(sc, gc) + pad);
        const minR = Math.max(0, Math.min(sr, gr) - pad);
        const maxR = Math.min(this.rows - 1, Math.max(sr, gr) + pad);
        if (!this._bfs(start, goal, minC, maxC, minR, maxR)) return 0;
        return this._trace(goal, ax, az, bx, bz);
    }

    /**
     * Breadth-first search from cell `start` over the cells the body of the running pass fits
     * on, inside the cell box; stops at `goal` (−1 = flood the whole box). Leaves the parents,
     * the stamps (reached cells) and the queue (cells in the order they were reached).
     */
    _bfs(start, goal, minC, maxC, minR, maxR) {
        const cols = this.cols;
        const cells = this.grid.cells;
        const clearance = this.clearance;
        const barrier = this._barrier;
        const exact = this._exact;
        const r = this._r;
        const parent = this._parent;
        const stamp = this._stamp;
        const queue = this._queue;
        this._mark += 1;
        if (this._mark === 0xffffffff) {
            stamp.fill(0);
            this._mark = 1;
        }
        const mark = this._mark;
        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        stamp[start] = mark;
        parent[start] = -1;
        let found = start === goal;
        const limit = Math.min(queue.length - 8, this.maxExpand);
        while (!found && head < tail && head < limit) {
            const k = queue[head++];
            const c = k % cols;
            const rr = (k - c) / cols;
            for (let n = 0; n < 8; n += 1) {
                const cc = c + DX[n];
                const rn = rr + DZ[n];
                if (cc < minC || rn < minR || cc > maxC || rn > maxR) continue;
                const u = rn * cols + cc;
                if (stamp[u] === mark || cells[u] !== 1) continue;
                if (barrier !== null && barrier[u] < r) continue;
                if (exact === null ? clearance[u] < r : !this._fit(u)) continue;
                // a diagonal step needs both of its orthogonal neighbours (no corner cutting)
                if (n >= 4) {
                    const a = rr * cols + cc;
                    const b = rn * cols + c;
                    if (cells[a] !== 1 || cells[b] !== 1) continue;
                    if (barrier !== null && (barrier[a] < r || barrier[b] < r)) continue;
                    if (exact === null ? clearance[a] < r || clearance[b] < r : !this._fit(a) || !this._fit(b)) continue;
                }
                stamp[u] = mark;
                parent[u] = k;
                if (u === goal) {
                    found = true;
                    break;
                }
                if (tail < queue.length) queue[tail++] = u;
            }
        }
        this._tail = tail;
        this.lastExpanded = head;
        this.stats.expanded += head;
        return found;
    }

    /**
     * Waypoints from (ax, az) along the parents of the last search to cell `end`, string
     * pulled; (bx, bz) = the exact goal behind the last cell (NaN = none). Returns the count.
     */
    _trace(end, ax, az, bx, bz) {
        const parent = this._parent;
        const cells = this.grid.cells;
        const path = this._cells;
        let length = 0;
        for (let k = end; k >= 0 && length < path.length; k = parent[k]) path[length++] = k;
        const start = path[length - 1];
        const xs = this.xs;
        const zs = this.zs;
        const max = xs.length - 1;
        let count = 0;
        let fromX = ax;
        let fromZ = az;
        let prevX = ax;
        let prevZ = az;
        if (start !== this.cellOf(ax, az)) {
            // the body stands too close to an obstacle: step onto the fitting cell first
            fromX = this.cellX(start);
            fromZ = this.cellZ(start);
            xs[count] = fromX;
            zs[count] = fromZ;
            count += 1;
        }
        let index = length - 1; // path[index] = the cell the body is on now
        while (index > 0 && count < max) {
            // the farthest cell of the path in a clear line from here
            let pick = index - 1;
            for (let probe = 0; probe < index - 1; probe += 1) {
                if (this._line(fromX, fromZ, this.cellX(path[probe]), this.cellZ(path[probe]))) {
                    pick = probe;
                    break;
                }
            }
            prevX = fromX;
            prevZ = fromZ;
            fromX = this.cellX(path[pick]);
            fromZ = this.cellZ(path[pick]);
            xs[count] = fromX;
            zs[count] = fromZ;
            count += 1;
            index = pick;
        }
        if (index > 0) return 0; // ran out of waypoints: longer than a local leg
        // The exact goal behind the last cell centre (or instead of it when the line allows).
        if (bx === bx) {
            const gx = bx - fromX;
            const gz = bz - fromZ;
            const gk = this.cellOf(bx, bz);
            if (gx * gx + gz * gz > 0.01 && gk >= 0 && cells[gk] !== 0 && this._bareLine(bx, bz, fromX, fromZ)) {
                if (count > 0 && this._ok(gk) && this._line(prevX, prevZ, bx, bz)) count -= 1;
                xs[count] = bx;
                zs[count] = bz;
                count += 1;
            }
        }
        this.count = count;
        return count;
    }
}
