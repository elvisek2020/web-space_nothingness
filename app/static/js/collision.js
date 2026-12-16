/**
 * Collider shape (XZ plane):
 * - Optional yaw (radians around Y). yaw === 0 → classic AABB via min/max.
 * - halfW / halfD local half-extents; if omitted, derived from min/max.
 * - minX/maxX/minZ/maxZ always store a world AABB hull (broadphase / debug).
 */

export function colliderCenter(box) {
    return {
        x: box.cx ?? (box.minX + box.maxX) / 2,
        z: box.cz ?? (box.minZ + box.maxZ) / 2,
    };
}

export function colliderHalfExtents(box) {
    if (box.halfW != null && box.halfD != null) {
        return { halfW: box.halfW, halfD: box.halfD };
    }
    return {
        halfW: (box.maxX - box.minX) / 2,
        halfD: (box.maxZ - box.minZ) / 2,
    };
}

/** World AABB hull covering a yawed OBB (for spatial grids). */
export function worldAabbFromObb(cx, cz, halfW, halfD, yaw = 0) {
    const cos = Math.abs(Math.cos(yaw));
    const sin = Math.abs(Math.sin(yaw));
    const extentX = halfW * cos + halfD * sin;
    const extentZ = halfW * sin + halfD * cos;
    return {
        minX: cx - extentX,
        maxX: cx + extentX,
        minZ: cz - extentZ,
        maxZ: cz + extentZ,
    };
}

export function createCollider(fields) {
    const yaw = fields.yaw ?? 0;
    const cx = fields.cx ?? (fields.minX + fields.maxX) / 2;
    const cz = fields.cz ?? (fields.minZ + fields.maxZ) / 2;
    const halfW = fields.halfW ?? (fields.maxX - fields.minX) / 2;
    const halfD = fields.halfD ?? (fields.maxZ - fields.minZ) / 2;
    const hull = worldAabbFromObb(cx, cz, halfW, halfD, yaw);
    return {
        id: fields.id,
        type: fields.type,
        yaw,
        cx,
        cz,
        halfW,
        halfD,
        minX: hull.minX,
        maxX: hull.maxX,
        minZ: hull.minZ,
        maxZ: hull.maxZ,
    };
}

export function circleIntersectsAabb(x, z, radius, box) {
    const closestX = Math.max(box.minX, Math.min(x, box.maxX));
    const closestZ = Math.max(box.minZ, Math.min(z, box.maxZ));
    const dx = x - closestX;
    const dz = z - closestZ;
    return dx * dx + dz * dz < radius * radius;
}

/** Circle vs oriented box (yaw around Y). Falls back to AABB when yaw ≈ 0. */
export function circleIntersectsObb(x, z, radius, box) {
    const yaw = box.yaw ?? 0;
    if (!yaw) return circleIntersectsAabb(x, z, radius, box);

    const { x: cx, z: cz } = colliderCenter(box);
    const { halfW, halfD } = colliderHalfExtents(box);
    const dx = x - cx;
    const dz = z - cz;
    // Inverse of Three.js Ry(yaw): local X/Z match mesh.rotation.y.
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const localX = dx * cos - dz * sin;
    const localZ = dx * sin + dz * cos;
    const closestX = Math.max(-halfW, Math.min(localX, halfW));
    const closestZ = Math.max(-halfD, Math.min(localZ, halfD));
    const ox = localX - closestX;
    const oz = localZ - closestZ;
    return ox * ox + oz * oz < radius * radius;
}

export function circleIntersectsCollider(x, z, radius, box) {
    return circleIntersectsObb(x, z, radius, box);
}

export function isInsideAnyCollider(position, radius, colliders) {
    return colliders.some((box) => circleIntersectsObb(position.x, position.z, radius, box));
}

/** Hull shell is a void-escape safety net — exclude from normal walk/spawn collision. */
export function gameplayColliders(colliders) {
    return colliders.filter((box) => box.type !== "hull-shell");
}

export function clampToBounds(position, radius, bounds) {
    if (!bounds) return { x: position.x, z: position.z };
    return {
        x: Math.max(bounds.minX + radius, Math.min(position.x, bounds.maxX - radius)),
        z: Math.max(bounds.minZ + radius, Math.min(position.z, bounds.maxZ - radius)),
    };
}

export function resolveAxisSeparatedMove(position, delta, radius, colliders, bounds) {
    const result = { x: position.x, z: position.z };
    const nextX = { x: result.x + delta.x, z: result.z };
    if (!isInsideAnyCollider(nextX, radius, colliders)) result.x = nextX.x;
    const nextZ = { x: result.x, z: result.z + delta.z };
    if (!isInsideAnyCollider(nextZ, radius, colliders)) result.z = nextZ.z;
    return clampToBounds(result, radius, bounds);
}

export function moveWithSubsteps(
    position,
    delta,
    radius,
    colliders,
    bounds,
    maxStep = 0.12,
) {
    const distance = Math.hypot(delta.x, delta.z);
    const steps = Math.max(1, Math.ceil(distance / maxStep));
    const step = { x: delta.x / steps, z: delta.z / steps };
    let result = { x: position.x, z: position.z };
    for (let index = 0; index < steps; index += 1) {
        result = resolveAxisSeparatedMove(result, step, radius, colliders, bounds);
    }
    return result;
}

/** Segment-local → world point of an oriented box (Three.js Ry(yaw) around the transform origin). */
export function localToWorld(lx, lz, transform) {
    const cos = Math.cos(transform.yaw);
    const sin = Math.sin(transform.yaw);
    return {
        x: transform.x + lx * cos + lz * sin,
        z: transform.z - lx * sin + lz * cos,
    };
}

// --- Static spatial grid (v7 WorldCollision, 02 §13) ---------------------------
// Built once per sector over the static colliders: a uniform grid of `cell` m
// buckets stored as CSR (`starts` / `items` Int32Arrays of collider indexes).
// Queries are allocation-free: results go into a caller-owned array and
// duplicates (a collider in several buckets) are skipped with a stamp array.

/** Default bucket size of the static collision grid (m), 05 §4.2. */
export const STATIC_GRID_CELL = 6;

/**
 * Uniform bucket grid over collider AABBs (minX/maxX/minZ/maxZ, closed intervals).
 * @param {Array<{minX: number, maxX: number, minZ: number, maxZ: number}>} colliders
 * @param {number} [cell] bucket size in metres
 * @returns {{ cell: number, originX: number, originZ: number, cols: number, rows: number,
 *             starts: Int32Array, items: Int32Array, colliders: object[], stamp: Uint32Array, mark: number }}
 */
export function buildStaticGrid(colliders, cell = STATIC_GRID_CELL) {
    const list = colliders.slice();
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (let index = 0; index < list.length; index += 1) {
        const box = list[index];
        if (box.minX < minX) minX = box.minX;
        if (box.minZ < minZ) minZ = box.minZ;
        if (box.maxX > maxX) maxX = box.maxX;
        if (box.maxZ > maxZ) maxZ = box.maxZ;
    }
    if (!list.length) {
        minX = 0;
        minZ = 0;
        maxX = 0;
        maxZ = 0;
    }
    const originX = Math.floor(minX / cell) * cell;
    const originZ = Math.floor(minZ / cell) * cell;
    const cols = Math.max(1, Math.floor((maxX - originX) / cell) + 1);
    const rows = Math.max(1, Math.floor((maxZ - originZ) / cell) + 1);
    const counts = new Int32Array(cols * rows + 1);
    const span = (box) => [
        Math.max(0, Math.floor((box.minX - originX) / cell)),
        Math.min(cols - 1, Math.floor((box.maxX - originX) / cell)),
        Math.max(0, Math.floor((box.minZ - originZ) / cell)),
        Math.min(rows - 1, Math.floor((box.maxZ - originZ) / cell)),
    ];
    const spans = list.map(span);
    spans.forEach(([c0, c1, r0, r1]) => {
        for (let row = r0; row <= r1; row += 1) {
            for (let col = c0; col <= c1; col += 1) counts[row * cols + col + 1] += 1;
        }
    });
    const starts = new Int32Array(cols * rows + 1);
    for (let bucket = 0; bucket < cols * rows; bucket += 1) starts[bucket + 1] = starts[bucket] + counts[bucket + 1];
    const items = new Int32Array(starts[cols * rows]);
    const fill = starts.slice(0, cols * rows);
    spans.forEach(([c0, c1, r0, r1], index) => {
        for (let row = r0; row <= r1; row += 1) {
            for (let col = c0; col <= c1; col += 1) {
                const bucket = row * cols + col;
                items[fill[bucket]] = index;
                fill[bucket] += 1;
            }
        }
    });
    return { cell, originX, originZ, cols, rows, starts, items, colliders: list, stamp: new Uint32Array(list.length), mark: 0 };
}

/**
 * Colliders whose AABB overlaps the closed rectangle box = [minX, maxX, minZ, maxZ]
 * (a Float64Array or array; same answer as a brute-force scan, order unspecified).
 * Writes them into `out` and returns the count. No allocation; taking the rectangle
 * as an array keeps doubles unboxed when the call is not inlined. `trim = false`
 * leaves out.length alone (hot paths that read only the first `count` entries).
 */
export function queryStaticGridBox(grid, box, out, trim = true) {
    const minX = box[0];
    const maxX = box[1];
    const minZ = box[2];
    const maxZ = box[3];
    let count = 0;
    if (grid.mark >= 0xfffffffe) {
        grid.stamp.fill(0);
        grid.mark = 0;
    }
    grid.mark += 1;
    const { cell, originX, originZ, cols, rows, starts, items, colliders, stamp, mark } = grid;
    const c0 = Math.max(0, Math.floor((minX - originX) / cell));
    const c1 = Math.min(cols - 1, Math.floor((maxX - originX) / cell));
    const r0 = Math.max(0, Math.floor((minZ - originZ) / cell));
    const r1 = Math.min(rows - 1, Math.floor((maxZ - originZ) / cell));
    for (let row = r0; row <= r1; row += 1) {
        for (let col = c0; col <= c1; col += 1) {
            const bucket = row * cols + col;
            for (let item = starts[bucket]; item < starts[bucket + 1]; item += 1) {
                const index = items[item];
                if (stamp[index] === mark) continue;
                stamp[index] = mark;
                const candidate = colliders[index];
                if (candidate.maxX < minX || candidate.minX > maxX || candidate.maxZ < minZ || candidate.minZ > maxZ) continue;
                out[count] = candidate;
                count += 1;
            }
        }
    }
    if (trim) out.length = count;
    return count;
}

const QUERY_BOX = new Float64Array(4);

/** queryStaticGridBox over the closed rectangle [minX, maxX] × [minZ, maxZ]. No allocation. */
export function queryStaticGridRect(grid, minX, maxX, minZ, maxZ, out, trim = true) {
    QUERY_BOX[0] = minX;
    QUERY_BOX[1] = maxX;
    QUERY_BOX[2] = minZ;
    QUERY_BOX[3] = maxZ;
    return queryStaticGridBox(grid, QUERY_BOX, out, trim);
}

/** Colliders whose AABB overlaps the square of half-size `radius` around (x, z). No allocation. */
export function queryStaticGrid(grid, x, z, radius, out, trim = true) {
    QUERY_BOX[0] = x - radius;
    QUERY_BOX[1] = x + radius;
    QUERY_BOX[2] = z - radius;
    QUERY_BOX[3] = z + radius;
    return queryStaticGridBox(grid, QUERY_BOX, out, trim);
}
