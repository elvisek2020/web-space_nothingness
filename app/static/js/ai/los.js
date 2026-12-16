// 2.5D line of sight and thick-line clearance over a uniform collider grid
// (doc 03, 7.2). Amanatides–Woo DDA, OBB slab tests, no allocations per ray.
// Pure module: colliders use the collision.js shape (cx, cz, halfW, halfD, yaw,
// minX..maxZ) plus the optional B fields `top` and `blocksSight`.

import { LOS } from "./defaults.js";

const MODE_SIGHT = 0; // 2.5D: height test against collider.top, honours blocksSight
const MODE_FLAT = 1; // 2D sight: ignores top, honours blocksSight
const MODE_THICK = 2; // movement clearance: every collider, boxes grown by r

function defaultInclude(collider) {
    return collider.type !== "hull-shell";
}

export class CollisionGrid {
    /**
     * @param {{ cellSize?: number, pad?: number, include?: (collider: object) => boolean }} [options]
     */
    constructor(options = {}) {
        this.cellSize = options.cellSize ?? LOS.cellSize;
        this.pad = options.pad ?? LOS.pad;
        this.include = options.include ?? defaultInclude;
        this._point = { x: 0, z: 0, r: 0 }; // isInside → pointInside scratch
        this.version = -1;
        this.count = 0;
        this.colliders = [];
        this.cx = new Float64Array(0);
        this.cz = new Float64Array(0);
        this.hw = new Float64Array(0);
        this.hd = new Float64Array(0);
        this.cos = new Float64Array(0);
        this.sin = new Float64Array(0);
        this.top = new Float64Array(0);
        this.sight = new Uint8Array(0);
        this.stamp = new Uint32Array(0);
        this.rayId = 0;
        this.minX = 0;
        this.minZ = 0;
        this.maxX = 0;
        this.maxZ = 0;
        this.cellsX = 1;
        this.cellsZ = 1;
        this.cellStart = new Int32Array(2);
        this.cellItems = new Int32Array(0);
        this.rays = 0; // cumulative ray / clearance queries
        this.tests = 0; // cumulative collider tests
        this.lastRayTests = 0;
        // per-query scratch (avoids closures)
        this._ax = 0;
        this._az = 0;
        this._bx = 0;
        this._bz = 0;
        this._ay = 0;
        this._by = 0;
        this._grow = 0;
        this._mode = MODE_SIGHT;
        this._t0 = 0;
        this._t1 = 0;
        this._c0 = 0;
        this._c1 = 1;
    }

    /** (Re)builds the grid. `version` mirrors WorldCollision.version when B provides it. */
    build(colliders, version = 0) {
        const list = [];
        for (let index = 0; index < colliders.length; index += 1) {
            if (this.include(colliders[index])) list.push(colliders[index]);
        }
        const n = list.length;
        this.colliders = list;
        this.count = n;
        this.version = version;
        this.cx = new Float64Array(n);
        this.cz = new Float64Array(n);
        this.hw = new Float64Array(n);
        this.hd = new Float64Array(n);
        this.cos = new Float64Array(n);
        this.sin = new Float64Array(n);
        this.top = new Float64Array(n);
        this.sight = new Uint8Array(n);
        this.stamp = new Uint32Array(n);
        this.rayId = 0;
        const minXs = new Float64Array(n);
        const maxXs = new Float64Array(n);
        const minZs = new Float64Array(n);
        const maxZs = new Float64Array(n);
        let gMinX = Infinity;
        let gMinZ = Infinity;
        let gMaxX = -Infinity;
        let gMaxZ = -Infinity;
        const pad = this.pad;
        for (let i = 0; i < n; i += 1) {
            const box = list[i];
            const yaw = box.yaw ?? 0;
            const cx = box.cx ?? (box.minX + box.maxX) / 2;
            const cz = box.cz ?? (box.minZ + box.maxZ) / 2;
            const hw = box.halfW ?? (box.maxX - box.minX) / 2;
            const hd = box.halfD ?? (box.maxZ - box.minZ) / 2;
            const cos = Math.cos(yaw);
            const sin = Math.sin(yaw);
            this.cx[i] = cx;
            this.cz[i] = cz;
            this.hw[i] = hw;
            this.hd[i] = hd;
            this.cos[i] = cos;
            this.sin[i] = sin;
            this.top[i] = Number.isFinite(box.top) ? box.top : Infinity;
            this.sight[i] = box.blocksSight === false ? 0 : 1;
            const extentX = hw * Math.abs(cos) + hd * Math.abs(sin) + pad;
            const extentZ = hw * Math.abs(sin) + hd * Math.abs(cos) + pad;
            minXs[i] = cx - extentX;
            maxXs[i] = cx + extentX;
            minZs[i] = cz - extentZ;
            maxZs[i] = cz + extentZ;
            if (minXs[i] < gMinX) gMinX = minXs[i];
            if (maxXs[i] > gMaxX) gMaxX = maxXs[i];
            if (minZs[i] < gMinZ) gMinZ = minZs[i];
            if (maxZs[i] > gMaxZ) gMaxZ = maxZs[i];
        }
        if (n === 0) {
            gMinX = 0;
            gMinZ = 0;
            gMaxX = 1;
            gMaxZ = 1;
        }
        const cs = this.cellSize;
        this.minX = gMinX;
        this.minZ = gMinZ;
        this.cellsX = Math.max(1, Math.ceil((gMaxX - gMinX) / cs));
        this.cellsZ = Math.max(1, Math.ceil((gMaxZ - gMinZ) / cs));
        this.maxX = gMinX + this.cellsX * cs;
        this.maxZ = gMinZ + this.cellsZ * cs;
        const cells = this.cellsX * this.cellsZ;
        const cellStart = new Int32Array(cells + 1);
        const range = (i, write) => {
            const x0 = Math.max(0, Math.floor((minXs[i] - gMinX) / cs));
            const x1 = Math.min(this.cellsX - 1, Math.floor((maxXs[i] - gMinX) / cs));
            const z0 = Math.max(0, Math.floor((minZs[i] - gMinZ) / cs));
            const z1 = Math.min(this.cellsZ - 1, Math.floor((maxZs[i] - gMinZ) / cs));
            for (let z = z0; z <= z1; z += 1) {
                for (let x = x0; x <= x1; x += 1) write(z * this.cellsX + x, i);
            }
        };
        for (let i = 0; i < n; i += 1) range(i, (cell) => { cellStart[cell + 1] += 1; });
        for (let c = 0; c < cells; c += 1) cellStart[c + 1] += cellStart[c];
        const fill = cellStart.slice(0, cells);
        const cellItems = new Int32Array(cellStart[cells]);
        for (let i = 0; i < n; i += 1) {
            range(i, (cell, item) => {
                cellItems[fill[cell]] = item;
                fill[cell] += 1;
            });
        }
        this.cellStart = cellStart;
        this.cellItems = cellItems;
        return this;
    }

    _nextRay() {
        this.rayId += 1;
        if (this.rayId >= 0xfffffff0) {
            this.stamp.fill(0);
            this.rayId = 1;
        }
        this.rays += 1;
        this.lastRayTests = 0;
        return this.rayId;
    }

    /**
     * Segment vs collider i in its local frame (inverse Ry(yaw), same as collision.js),
     * box grown by `grow`. On hit stores the parametric overlap in _t0/_t1.
     */
    _slab(i, ax, az, bx, bz, grow) {
        const cos = this.cos[i];
        const sin = this.sin[i];
        const dax = ax - this.cx[i];
        const daz = az - this.cz[i];
        const dbx = bx - this.cx[i];
        const dbz = bz - this.cz[i];
        const lax = dax * cos - daz * sin;
        const laz = dax * sin + daz * cos;
        const lbx = dbx * cos - dbz * sin;
        const lbz = dbx * sin + dbz * cos;
        const hx = this.hw[i] + grow;
        const hz = this.hd[i] + grow;
        let t0 = 0;
        let t1 = 1;
        const ux = lbx - lax;
        if (Math.abs(ux) < 1e-12) {
            if (lax < -hx || lax > hx) return false;
        } else {
            let enter = (-hx - lax) / ux;
            let exit = (hx - lax) / ux;
            if (enter > exit) {
                const swap = enter;
                enter = exit;
                exit = swap;
            }
            if (enter > t0) t0 = enter;
            if (exit < t1) t1 = exit;
            if (t0 > t1) return false;
        }
        const uz = lbz - laz;
        if (Math.abs(uz) < 1e-12) {
            if (laz < -hz || laz > hz) return false;
        } else {
            let enter = (-hz - laz) / uz;
            let exit = (hz - laz) / uz;
            if (enter > exit) {
                const swap = enter;
                enter = exit;
                exit = swap;
            }
            if (enter > t0) t0 = enter;
            if (exit < t1) t1 = exit;
            if (t0 > t1) return false;
        }
        this._t0 = t0;
        this._t1 = t1;
        return true;
    }

    /**
     * Per-axis distance from (x, z) to the solid box of collider i: max(|ox|, |oz|), the
     * largest growth of the (square-cornered) slab box that leaves the point outside. 0 inside.
     */
    _boxDistance(i, x, z) {
        const dx = x - this.cx[i];
        const dz = z - this.cz[i];
        const lx = dx * this.cos[i] - dz * this.sin[i];
        const lz = dx * this.sin[i] + dz * this.cos[i];
        const hw = this.hw[i];
        const hd = this.hd[i];
        const ox = Math.abs(lx - (lx < -hw ? -hw : lx > hw ? hw : lx));
        const oz = Math.abs(lz - (lz < -hd ? -hd : lz > hd ? hd : lz));
        return ox > oz ? ox : oz;
    }

    _pointInside(i, x, z, grow) {
        const dx = x - this.cx[i];
        const dz = z - this.cz[i];
        const lx = dx * this.cos[i] - dz * this.sin[i];
        const lz = dx * this.sin[i] + dz * this.cos[i];
        // Touching counts as inside (agents rest exactly r·MOVE_RADIUS_RATIO from walls).
        return Math.abs(lx) <= this.hw[i] + grow + 1e-6 && Math.abs(lz) <= this.hd[i] + grow + 1e-6;
    }

    /** True when collider i blocks the current query. */
    _blocks(i) {
        const mode = this._mode;
        if (mode !== MODE_THICK && this.sight[i] === 0) return false;
        let grow = this._grow;
        // Agents legally touch walls (clearance = r·MOVE_RADIUS_RATIO). A query that starts
        // inside the grown box is tested against the box grown by the start's own distance
        // to it: sliding along or moving away stays clear, getting closer is blocked (C4: an
        // agent pinned on a door frame must not "see" a short cut past the corner it touches).
        if (grow > 0 && this._pointInside(i, this._ax, this._az, grow)) grow = Math.max(0, this._boxDistance(i, this._ax, this._az) - 1e-4);
        if (!this._slab(i, this._ax, this._az, this._bx, this._bz, grow)) return false;
        if (mode === MODE_SIGHT) {
            const top = this.top[i];
            if (top !== Infinity) {
                const dy = this._by - this._ay;
                const y0 = this._ay + dy * this._t0;
                const y1 = this._ay + dy * this._t1;
                if (Math.min(y0, y1) >= top) return false;
            }
        }
        return true;
    }

    _testCell(cell, rayId) {
        const end = this.cellStart[cell + 1];
        for (let n = this.cellStart[cell]; n < end; n += 1) {
            const i = this.cellItems[n];
            if (this.stamp[i] === rayId) continue;
            this.stamp[i] = rayId;
            this.tests += 1;
            this.lastRayTests += 1;
            if (this._blocks(i)) return true;
        }
        return false;
    }

    _clip(p, q) {
        if (Math.abs(p) < 1e-15) return q >= 0;
        const r = q / p;
        if (p < 0) {
            if (r > this._c1) return false;
            if (r > this._c0) this._c0 = r;
        } else {
            if (r < this._c0) return false;
            if (r < this._c1) this._c1 = r;
        }
        return true;
    }

    /** DDA over the cells crossed by the current segment; true if something blocks. */
    _walk(rayId) {
        if (this.count === 0) return false;
        const ax = this._ax;
        const az = this._az;
        const dx = this._bx - ax;
        const dz = this._bz - az;
        // Liang–Barsky clip against the grid rectangle.
        this._c0 = 0;
        this._c1 = 1;
        if (
            !this._clip(-dx, ax - this.minX) ||
            !this._clip(dx, this.maxX - ax) ||
            !this._clip(-dz, az - this.minZ) ||
            !this._clip(dz, this.maxZ - az)
        ) {
            return false;
        }
        const t0 = this._c0;
        const t1 = this._c1;
        const cs = this.cellSize;
        const x0 = (ax + dx * t0 - this.minX) / cs;
        const z0 = (az + dz * t0 - this.minZ) / cs;
        const x1 = (ax + dx * t1 - this.minX) / cs;
        const z1 = (az + dz * t1 - this.minZ) / cs;
        const cellsX = this.cellsX;
        const cellsZ = this.cellsZ;
        let ix = Math.min(cellsX - 1, Math.max(0, Math.floor(x0)));
        let iz = Math.min(cellsZ - 1, Math.max(0, Math.floor(z0)));
        const endX = Math.min(cellsX - 1, Math.max(0, Math.floor(x1)));
        const endZ = Math.min(cellsZ - 1, Math.max(0, Math.floor(z1)));
        const gdx = x1 - x0;
        const gdz = z1 - z0;
        const stepX = gdx > 0 ? 1 : gdx < 0 ? -1 : 0;
        const stepZ = gdz > 0 ? 1 : gdz < 0 ? -1 : 0;
        const tDeltaX = stepX !== 0 ? 1 / Math.abs(gdx) : Infinity;
        const tDeltaZ = stepZ !== 0 ? 1 / Math.abs(gdz) : Infinity;
        let tMaxX = stepX > 0 ? (ix + 1 - x0) / gdx : stepX < 0 ? (x0 - ix) / -gdx : Infinity;
        let tMaxZ = stepZ > 0 ? (iz + 1 - z0) / gdz : stepZ < 0 ? (z0 - iz) / -gdz : Infinity;
        const maxSteps = cellsX + cellsZ + 2;
        for (let step = 0; step <= maxSteps; step += 1) {
            if (this._testCell(iz * cellsX + ix, rayId)) return true;
            if (ix === endX && iz === endZ) break;
            if (tMaxX < tMaxZ) {
                ix += stepX;
                tMaxX += tDeltaX;
            } else {
                iz += stepZ;
                tMaxZ += tDeltaZ;
            }
            if (ix < 0 || iz < 0 || ix >= cellsX || iz >= cellsZ) break;
        }
        return false;
    }

    _query(mode, ax, ay, az, bx, by, bz, grow) {
        const rayId = this._nextRay();
        this._mode = mode;
        this._ax = ax;
        this._ay = ay;
        this._az = az;
        this._bx = bx;
        this._by = by;
        this._bz = bz;
        this._grow = grow;
        return !this._walk(rayId);
    }

    /**
     * 2.5D sight line from eye (ax, ay, az) to target (bx, by, bz). A collider blocks
     * when blocksSight !== false and the line's lower height over its span is below
     * collider.top (no top = full height). True = clear.
     */
    losSegment2_5D(ax, ay, az, bx, by, bz, probe = 0) {
        return this._query(MODE_SIGHT, ax, ay, az, bx, by, bz, probe);
    }

    /** Flat 2D sight test (heights ignored). True = clear. */
    hasLineOfSight(ax, az, bx, bz, probe = 0) {
        return this._query(MODE_FLAT, ax, 0, az, bx, 0, bz, probe);
    }

    /** True when a disc of radius r can slide from a to b (boxes grown by r, all colliders). */
    thickClear(ax, az, bx, bz, r) {
        return this._query(MODE_THICK, ax, 0, az, bx, 0, bz, r);
    }

    /** True when the disc (x, z, r) overlaps a collider (wall feelers, spawn checks). */
    isInside(x, z, r = 0) {
        const point = this._point;
        point.x = x;
        point.z = z;
        point.r = r;
        return this.pointInside(point);
    }

    /**
     * isInside with the point in an object { x, z, r? } (PERF-4: the per-frame callers,
     * e.g. steering.wallFeelersFrom, reuse one point; no number crosses a call boundary).
     */
    pointInside(point) {
        if (this.count === 0) return false;
        const x = point.x;
        const z = point.z;
        const r = point.r ?? 0;
        const rayId = this._nextRay();
        const cs = this.cellSize;
        const extra = Math.max(0, r - this.pad);
        const x0 = Math.max(0, Math.floor((x - extra - this.minX) / cs));
        const x1 = Math.min(this.cellsX - 1, Math.floor((x + extra - this.minX) / cs));
        const z0 = Math.max(0, Math.floor((z - extra - this.minZ) / cs));
        const z1 = Math.min(this.cellsZ - 1, Math.floor((z + extra - this.minZ) / cs));
        for (let cz = z0; cz <= z1; cz += 1) {
            for (let cx = x0; cx <= x1; cx += 1) {
                const cell = cz * this.cellsX + cx;
                const end = this.cellStart[cell + 1];
                for (let n = this.cellStart[cell]; n < end; n += 1) {
                    const i = this.cellItems[n];
                    if (this.stamp[i] === rayId) continue;
                    this.stamp[i] = rayId;
                    this.tests += 1;
                    // _circleHits inlined
                    const dx = x - this.cx[i];
                    const dz = z - this.cz[i];
                    const lx = dx * this.cos[i] - dz * this.sin[i];
                    const lz = dx * this.sin[i] + dz * this.cos[i];
                    const hw = this.hw[i];
                    const hd = this.hd[i];
                    if (r <= 0) {
                        if (Math.abs(lx) <= hw && Math.abs(lz) <= hd) return true;
                        continue;
                    }
                    const ox = lx - (lx < -hw ? -hw : lx > hw ? hw : lx);
                    const oz = lz - (lz < -hd ? -hd : lz > hd ? hd : lz);
                    if (ox * ox + oz * oz < r * r) return true;
                }
            }
        }
        return false;
    }

    _circleHits(i, x, z, r) {
        const dx = x - this.cx[i];
        const dz = z - this.cz[i];
        const lx = dx * this.cos[i] - dz * this.sin[i];
        const lz = dx * this.sin[i] + dz * this.cos[i];
        const hw = this.hw[i];
        const hd = this.hd[i];
        const ox = lx - (lx < -hw ? -hw : lx > hw ? hw : lx);
        const oz = lz - (lz < -hd ? -hd : lz > hd ? hd : lz);
        if (r <= 0) return Math.abs(lx) <= hw && Math.abs(lz) <= hd;
        return ox * ox + oz * oz < r * r;
    }
}

/** Eye height of a floor agent (contact plane + radius·0.72 + 0.4). */
export function eyeHeight(radius, contactY = 0) {
    return contactY + radius * LOS.eyeHeightFactor + LOS.eyeHeightOffset;
}
