// Baked bounce light (04 §6.2, §6.3): per-vertex indirect irradiance of the
// static station surfaces and the 2D bounce field for the AmbientTracker.
// Pure: no `three`, no DOM, only relative imports; runs in Vitest, in the bake
// worker and (fallback) on the main thread in batches.
//
// For a vertex p with normal N in room R (linear RGB):
//   E(p) = ambientFloor
//        + Σ_{f ∈ F_bake, d < 1.5·range_f} 0.18 · I_f · D_f(θ) · wrap(N·L, 0.6) · win(d, 1.5·range_f) · vis(f, p) / (d² + 1) · color_f
//        + 0.22 · avgE(R) · (0.7 + 0.3 · max(0, −N_y)) · avgColor(R)
//   L = (f.pos − p) / d,  D_f(θ) = max(0, dot(−L, f.direction))^k  (k = 0 → 1)
//   wrap(x, w) = max(0, (x + w) / (1 + w)),  win(d, R) = clamp(1 − (d/R)^4, 0, 1)^2
// vis(f, p) = 2D line of sight on the occupancy grid from the 0.5 m cell of
// p + N_xz · 0.3 (its centre) to the fixture. It is cached per (fixture, cell),
// so the result does not depend on the order or the batching of the vertices.
import { fromWalkGrid, OccupancyGrid } from "./occupancy.js";

/** Floats per packed fixture: x, y, z, dx, dy, dz, r, g, b, I, range, k, roomIndex. */
export const FIXTURE_STRIDE = 13;

export const BAKE_DEFAULTS = Object.freeze({
    localGain: 0.18, //      first bounce of a fixture near the surface (04 §6.2)
    roomGain: 0.22, //       mean bounce of the room
    wrap: 0.6, //            wrap lighting of the local bounce
    reachScale: 1.5, //      local term up to 1.5 × range
    normalOffset: 0.3, //    ray start p + N_xz · 0.3 (the own wall must not block)
    roomBase: 0.7, //        room term 0.7 + 0.3 · max(0, −N_y): ceilings see the lit floor
    roomDown: 0.3,
    averageCap: 1.2, //      avgE(R) ≤ 1.2
    hashCell: 8, //          spatial hash of the fixtures (m)
    fieldCell: 1, //         bakeField2D cell (m)
    fieldHeight: 1.2, //     bakeField2D sample height (m)
    // bakeField2D has no surface normal: the mean of wrap(N·L, 0.6) over the sphere
    // is 0.4 and the mean of the room factor 0.7 + 0.3 · max(0, −N_y) is 0.775.
    fieldLocalWeight: 0.4,
    fieldRoomWeight: 0.775,
    batchVertices: 4000, //  main-thread fallback batch (04 §6.3)
});

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

/** wrap(x, w) = max(0, (x + w) / (1 + w)) (04 §6.2). */
export function wrapLight(x, w = BAKE_DEFAULTS.wrap) {
    const value = (x + w) / (1 + w);
    return value > 0 ? value : 0;
}

/** win(d, R) = clamp(1 − (d/R)^4, 0, 1)^2: 1 at the fixture, 0 from R on (04 §6.2). */
export function windowFalloff(d, reach) {
    if (!(reach > 0)) return 0;
    const q = d / reach;
    const q2 = q * q;
    const value = 1 - q2 * q2;
    if (value <= 0) return 0;
    return value >= 1 ? 1 : value * value;
}

/** sRGB 0..1 → linear (same curve as THREE.SRGBToLinear). */
export function srgbToLinearChannel(c) {
    return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

function hexToLinear(hex, out, offset) {
    const value = Number.isFinite(hex) ? hex : 0xffffff;
    out[offset] = srgbToLinearChannel(((value >> 16) & 255) / 255);
    out[offset + 1] = srgbToLinearChannel(((value >> 8) & 255) / 255);
    out[offset + 2] = srgbToLinearChannel((value & 255) / 255);
}

/** Rec. 709 luminance of linear RGB. */
export function lumaOf(r, g, b) {
    return LUMA_R * r + LUMA_G * g + LUMA_B * b;
}

/** Fixtures that take part in the local bounce: bake anchors that shine (04 §6.1). */
export function isBakeFixture(anchor) {
    if (!anchor || anchor.bake !== true || anchor.dead) return false;
    return (anchor.intensity ?? 0) * (anchor.powerScale ?? 1) > 0;
}

/**
 * Packs the bake fixtures of enriched anchors (EnrichedAnchor, 04 §5.3).
 * @param {object[]} anchors enriched anchors (x, y, z, direction, color sRGB hex, intensity,
 *   powerScale, range, distribution, roomId, bake, dead)
 * @param {(roomId: string) => number} [roomIndexOf] Room.index of a room id (−1 unknown)
 * @returns {{ fixtures: Float32Array, ids: string[], count: number }}
 */
export function packFixtures(anchors, roomIndexOf = () => -1) {
    const list = (Array.isArray(anchors) ? anchors : []).filter(isBakeFixture);
    const fixtures = new Float32Array(list.length * FIXTURE_STRIDE);
    list.forEach((anchor, i) => {
        const o = i * FIXTURE_STRIDE;
        const direction = anchor.direction ?? { x: 0, y: -1, z: 0 };
        const length = Math.hypot(direction.x ?? 0, direction.y ?? 0, direction.z ?? 0) || 1;
        fixtures[o] = anchor.x;
        fixtures[o + 1] = anchor.y ?? 0;
        fixtures[o + 2] = anchor.z;
        fixtures[o + 3] = (direction.x ?? 0) / length;
        fixtures[o + 4] = (direction.y ?? 0) / length;
        fixtures[o + 5] = (direction.z ?? 0) / length;
        hexToLinear(anchor.color, fixtures, o + 6);
        fixtures[o + 9] = anchor.intensity * (anchor.powerScale ?? 1);
        fixtures[o + 10] = anchor.range > 0 ? anchor.range : 0;
        fixtures[o + 11] = anchor.distribution > 0 ? anchor.distribution : 0;
        const room = roomIndexOf(anchor.roomId);
        fixtures[o + 12] = Number.isInteger(room) ? room : -1;
    });
    return { fixtures, ids: list.map((anchor) => anchor.id), count: list.length };
}

/**
 * Room term table (BakeJob.rooms): per Room.index, avgE(R) · avgColor(R) in linear RGB.
 * avgColor = intensity-weighted mean colour of the room's shining anchors.
 * @param {object[]} rooms Room[] (index)
 * @param {object[]} anchors enriched anchors (roomId, color, intensity, powerScale, dead)
 * @param {ArrayLike<number>} averages avgE per position in `rooms` (RoomLightField.average)
 * @param {{ averageCap?: number }} [options]
 * @returns {Float32Array} 3 floats per Room.index (size = (max index + 1) · 3)
 */
export function roomBounceTable(rooms, anchors, averages, options = {}) {
    const cap = options.averageCap ?? BAKE_DEFAULTS.averageCap;
    const list = Array.isArray(rooms) ? rooms : [];
    let size = 0;
    list.forEach((room, position) => {
        size = Math.max(size, (Number.isInteger(room?.index) ? room.index : position) + 1);
    });
    const table = new Float32Array(size * 3);
    const positionById = new Map();
    list.forEach((room, position) => {
        if (room?.id !== undefined && !positionById.has(room.id)) positionById.set(room.id, position);
    });
    const colour = new Float64Array(list.length * 3);
    const weight = new Float64Array(list.length);
    const rgb = new Float32Array(3);
    for (const anchor of Array.isArray(anchors) ? anchors : []) {
        if (!anchor || anchor.dead) continue;
        const power = (anchor.intensity ?? 0) * (anchor.powerScale ?? 1);
        if (!(power > 0)) continue;
        const position = positionById.get(anchor.roomId);
        if (position === undefined) continue;
        hexToLinear(anchor.color, rgb, 0);
        colour[position * 3] += power * rgb[0];
        colour[position * 3 + 1] += power * rgb[1];
        colour[position * 3 + 2] += power * rgb[2];
        weight[position] += power;
    }
    list.forEach((room, position) => {
        const index = Number.isInteger(room?.index) ? room.index : position;
        const average = Math.min(cap, Math.max(0, averages?.[position] ?? 0));
        const w = weight[position];
        const o = index * 3;
        table[o] = average * (w > 0 ? colour[position * 3] / w : 1);
        table[o + 1] = average * (w > 0 ? colour[position * 3 + 1] / w : 1);
        table[o + 2] = average * (w > 0 ? colour[position * 3 + 2] / w : 1);
    });
    return table;
}

function occupancyOf(grid) {
    if (grid instanceof OccupancyGrid) return grid;
    if (grid?.solid) return new OccupancyGrid(grid);
    return fromWalkGrid(grid);
}

/** Plain data of an occupancy grid for postMessage (structured clone copies the arrays). */
export function serializeOccupancy(grid) {
    return {
        cols: grid.cols,
        rows: grid.rows,
        originX: grid.originX,
        originZ: grid.originZ,
        cell: grid.cell,
        solid: grid.solid,
        roomIndex: grid.roomIndex ?? null,
    };
}

/**
 * Sector data shared by every bake job: occupancy, fixtures with a spatial hash
 * (8 m buckets, each fixture listed in every bucket its reach touches) and the
 * per-fixture visibility cache.
 * @param {{ grid: object, fixtures: Float32Array, rooms: Float32Array, ambientFloor: number,
 *           options?: Partial<typeof BAKE_DEFAULTS> }} sector
 *   grid = OccupancyGrid, its serialized form or a walk grid
 */
export function createBakeContext({ grid, fixtures, rooms, ambientFloor = 0.015, options = {} }) {
    const occupancy = occupancyOf(grid);
    const settings = Object.freeze({ ...BAKE_DEFAULTS, ...options });
    const packed = fixtures instanceof Float32Array ? fixtures : new Float32Array(fixtures ?? []);
    const count = Math.floor(packed.length / FIXTURE_STRIDE);
    const reach = new Float32Array(count);
    const reach2 = new Float32Array(count);
    for (let f = 0; f < count; f += 1) {
        reach[f] = packed[f * FIXTURE_STRIDE + 10] * settings.reachScale;
        reach2[f] = reach[f] * reach[f];
    }

    // Spatial hash over the grid extent.
    const hashCell = settings.hashCell;
    const minX = occupancy.originX;
    const minZ = occupancy.originZ;
    const hashCols = Math.max(1, Math.ceil((occupancy.cols * occupancy.cell) / hashCell));
    const hashRows = Math.max(1, Math.ceil((occupancy.rows * occupancy.cell) / hashCell));
    const bucketCount = hashCols * hashRows;
    const clampCol = (value) => (value < 0 ? 0 : value >= hashCols ? hashCols - 1 : value);
    const clampRow = (value) => (value < 0 ? 0 : value >= hashRows ? hashRows - 1 : value);
    const ranges = new Int32Array(count * 4);
    const counts = new Int32Array(bucketCount + 1);
    for (let f = 0; f < count; f += 1) {
        const o = f * FIXTURE_STRIDE;
        const c0 = clampCol(Math.floor((packed[o] - reach[f] - minX) / hashCell));
        const c1 = clampCol(Math.floor((packed[o] + reach[f] - minX) / hashCell));
        const r0 = clampRow(Math.floor((packed[o + 2] - reach[f] - minZ) / hashCell));
        const r1 = clampRow(Math.floor((packed[o + 2] + reach[f] - minZ) / hashCell));
        ranges.set([c0, c1, r0, r1], f * 4);
        if (!(reach[f] > 0)) continue;
        for (let r = r0; r <= r1; r += 1) for (let c = c0; c <= c1; c += 1) counts[r * hashCols + c + 1] += 1;
    }
    for (let b = 0; b < bucketCount; b += 1) counts[b + 1] += counts[b];
    const items = new Int32Array(counts[bucketCount]);
    const fill = counts.slice(0, bucketCount);
    for (let f = 0; f < count; f += 1) {
        if (!(reach[f] > 0)) continue;
        const [c0, c1, r0, r1] = ranges.subarray(f * 4, f * 4 + 4);
        for (let r = r0; r <= r1; r += 1) {
            for (let c = c0; c <= c1; c += 1) {
                const b = r * hashCols + c;
                items[fill[b]] = f;
                fill[b] += 1;
            }
        }
    }

    // Visibility cache per fixture over the grid cells its reach covers.
    const windows = new Int32Array(count * 4);
    for (let f = 0; f < count; f += 1) {
        const o = f * FIXTURE_STRIDE;
        const c0 = Math.max(0, occupancy.colOf(packed[o] - reach[f]));
        const c1 = Math.min(occupancy.cols - 1, occupancy.colOf(packed[o] + reach[f]));
        const r0 = Math.max(0, occupancy.rowOf(packed[o + 2] - reach[f]));
        const r1 = Math.min(occupancy.rows - 1, occupancy.rowOf(packed[o + 2] + reach[f]));
        windows[f * 4] = c0;
        windows[f * 4 + 1] = r0;
        windows[f * 4 + 2] = Math.max(0, c1 - c0 + 1);
        windows[f * 4 + 3] = Math.max(0, r1 - r0 + 1);
    }

    const roomTable = rooms instanceof Float32Array ? rooms : new Float32Array(rooms ?? []);
    return {
        grid: occupancy,
        fixtures: packed,
        count,
        reach,
        reach2,
        rooms: roomTable,
        roomCount: Math.floor(roomTable.length / 3),
        ambientFloor,
        options: settings,
        hash: { cell: hashCell, cols: hashCols, rows: hashRows, originX: minX, originZ: minZ, start: counts, items },
        windows,
        visibility: new Array(count).fill(null),
        stats: { rays: 0, cacheHits: 0 },
    };
}

/** Bucket of the spatial hash at (x, z) (clamped to the grid extent). */
function bucketAt(hash, x, z) {
    let c = Math.floor((x - hash.originX) / hash.cell);
    let r = Math.floor((z - hash.originZ) / hash.cell);
    if (c < 0) c = 0;
    else if (c >= hash.cols) c = hash.cols - 1;
    if (r < 0) r = 0;
    else if (r >= hash.rows) r = hash.rows - 1;
    return r * hash.cols + c;
}

/**
 * vis(f, cell): line of sight from the centre of grid cell `cell` to fixture f,
 * cached per (fixture, cell). Cells outside every room grid (−1) see everything.
 */
function visible(context, f, cell) {
    if (cell < 0) return true;
    const grid = context.grid;
    const col = cell % grid.cols;
    const row = (cell - col) / grid.cols;
    const o = f * FIXTURE_STRIDE;
    const w4 = f * 4;
    const lc = col - context.windows[w4];
    const lr = row - context.windows[w4 + 1];
    const width = context.windows[w4 + 2];
    const height = context.windows[w4 + 3];
    if (lc >= 0 && lr >= 0 && lc < width && lr < height) {
        let cache = context.visibility[f];
        if (!cache) {
            cache = new Uint8Array(width * height);
            context.visibility[f] = cache;
        }
        const k = lr * width + lc;
        const value = cache[k];
        if (value !== 0) {
            context.stats.cacheHits += 1;
            return value === 1;
        }
        context.stats.rays += 1;
        const result = grid.lineOfSight(grid.centerX(col), grid.centerZ(row), context.fixtures[o], context.fixtures[o + 2]);
        cache[k] = result ? 1 : 2;
        return result;
    }
    context.stats.rays += 1;
    return grid.lineOfSight(grid.centerX(col), grid.centerZ(row), context.fixtures[o], context.fixtures[o + 2]);
}

/**
 * Bakes vertices [start, end) of a job into `out` (3 floats per vertex, linear RGB).
 * @param {ReturnType<typeof createBakeContext>} context
 * @param {{ positions: Float32Array, normals: Float32Array, roomOf?: ArrayLike<number>|null,
 *           fallbackRoom?: number, instanceOf?: Int32Array|null, instanceCenters?: Float32Array|null }} job
 *   roomOf = Room.index per vertex (≥ 0xffff or < 0 = none: the room of the ray start cell,
 *   else fallbackRoom); instanceOf ≥ 0 = vis from that instance centre (dressing, 04 §6.2)
 * @param {Float32Array} out
 * @param {number} [start]
 * @param {number} [end]
 * @returns {Float32Array} out
 */
export function bakeVerticesInto(context, job, out, start = 0, end = Math.floor(job.positions.length / 3)) {
    const { grid, fixtures, reach, reach2, rooms, roomCount, ambientFloor, hash, options } = context;
    const { positions, normals } = job;
    const roomOf = job.roomOf ?? null;
    const instanceOf = job.instanceOf ?? null;
    const centers = job.instanceCenters ?? null;
    const fallbackRoom = Number.isInteger(job.fallbackRoom) ? job.fallbackRoom : -1;
    const { localGain, roomGain, wrap, normalOffset, roomBase, roomDown } = options;
    const wrapScale = 1 / (1 + wrap);
    const items = hash.items;
    const bucketStart = hash.start;
    for (let i = start; i < end; i += 1) {
        const p = i * 3;
        const px = positions[p];
        const py = positions[p + 1];
        const pz = positions[p + 2];
        const nx = normals[p];
        const ny = normals[p + 1];
        const nz = normals[p + 2];
        let r = ambientFloor;
        let g = ambientFloor;
        let b = ambientFloor;
        // Ray start: p + N_xz · 0.3, or the centre of the dressing instance.
        const instance = instanceOf ? instanceOf[i] : -1;
        let sx = px + nx * normalOffset;
        let sz = pz + nz * normalOffset;
        if (instance >= 0 && centers) {
            sx = centers[instance * 3];
            sz = centers[instance * 3 + 2];
        }
        const startCell = grid.openCellNear(sx, sz);
        // Local first bounce of the fixtures within reach.
        const bucket = bucketAt(hash, px, pz);
        for (let j = bucketStart[bucket], last = bucketStart[bucket + 1]; j < last; j += 1) {
            const f = items[j];
            const o = f * FIXTURE_STRIDE;
            const dx = fixtures[o] - px;
            const dy = fixtures[o + 1] - py;
            const dz = fixtures[o + 2] - pz;
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 >= reach2[f]) continue;
            const d = Math.sqrt(d2);
            let lx = 0;
            let ly = 1;
            let lz = 0;
            if (d > 1e-6) {
                lx = dx / d;
                ly = dy / d;
                lz = dz / d;
            }
            const w = (nx * lx + ny * ly + nz * lz + wrap) * wrapScale;
            if (w <= 0) continue;
            const k = fixtures[o + 11];
            let distribution = 1;
            if (k > 0) {
                const c = -(lx * fixtures[o + 3] + ly * fixtures[o + 4] + lz * fixtures[o + 5]);
                if (c <= 0) continue;
                distribution = k === 1 ? c : Math.pow(c, k);
            }
            const q = d / reach[f];
            const q2 = q * q;
            let falloff = 1 - q2 * q2;
            if (falloff <= 0) continue;
            falloff *= falloff;
            if (!visible(context, f, startCell)) continue;
            const s = (localGain * fixtures[o + 9] * distribution * w * falloff) / (d2 + 1);
            r += s * fixtures[o + 6];
            g += s * fixtures[o + 7];
            b += s * fixtures[o + 8];
        }
        // Mean bounce of the room.
        let room = roomOf ? roomOf[i] : -1;
        if (!(room >= 0 && room < 0xffff)) room = grid.roomOfCell(startCell);
        if (room < 0) room = fallbackRoom;
        if (room >= 0 && room < roomCount) {
            const t = roomGain * (roomBase + roomDown * (ny < 0 ? -ny : 0));
            r += t * rooms[room * 3];
            g += t * rooms[room * 3 + 1];
            b += t * rooms[room * 3 + 2];
        }
        out[p] = r;
        out[p + 1] = g;
        out[p + 2] = b;
    }
    return out;
}

function now() {
    return globalThis.performance?.now?.() ?? Date.now();
}

/**
 * BakeJob → BakeResult (04 §6.3). `job` carries either a prepared `context` or the
 * sector data (grid, fixtures, rooms, ambientFloor) plus positions and normals.
 * @returns {{ irradiance: Float32Array, ms: number }}
 */
export function bakeVertices(job) {
    const started = now();
    const context = job.context ?? createBakeContext(job);
    const count = Math.floor(job.positions.length / 3);
    const irradiance = new Float32Array(count * 3);
    bakeVerticesInto(context, job, irradiance, 0, count);
    return { irradiance, ms: now() - started };
}

/** Room of a field cell: first room among its walk cells, else of the ring around them. */
function fieldRoom(grid, c0, r0, ratio) {
    for (let pass = 0; pass < 2; pass += 1) {
        const pad = pass === 0 ? 0 : 1;
        for (let r = r0 - pad; r < r0 + ratio + pad; r += 1) {
            if (r < 0 || r >= grid.rows) continue;
            for (let c = c0 - pad; c < c0 + ratio + pad; c += 1) {
                if (c < 0 || c >= grid.cols) continue;
                const room = grid.roomOfCell(r * grid.cols + c);
                if (room >= 0) return room;
            }
        }
    }
    return -1;
}

/**
 * bakeField2D (04 §5.7, §6.3): bounce irradiance at `fieldHeight` on a `fieldCell`
 * grid for the AmbientTracker, without a surface normal (sphere means of the wrap
 * and room factors). Cells without floor are −1.
 * @param {ReturnType<typeof createBakeContext> | { context?: object, grid?: object, fixtures?: Float32Array,
 *          rooms?: Float32Array, ambientFloor?: number, cell?: number, height?: number }} input
 * @returns {{ cols: number, rows: number, originX: number, originZ: number, cell: number,
 *             rgb: Float32Array, luma: Float32Array, ms: number }}
 */
export function bakeField2D(input) {
    const started = now();
    const context = input?.hash ? input : input?.context ?? createBakeContext(input);
    const { grid, fixtures, reach, reach2, rooms, roomCount, ambientFloor, hash, options } = context;
    const cell = input?.cell ?? options.fieldCell;
    const height = input?.height ?? options.fieldHeight;
    const ratio = Math.max(1, Math.round(cell / grid.cell));
    const cols = Math.ceil(grid.cols / ratio);
    const rows = Math.ceil(grid.rows / ratio);
    const rgb = new Float32Array(cols * rows * 3);
    const luma = new Float32Array(cols * rows);
    const { localGain, roomGain, fieldLocalWeight, fieldRoomWeight } = options;
    const items = hash.items;
    const bucketStart = hash.start;
    for (let fr = 0; fr < rows; fr += 1) {
        for (let fc = 0; fc < cols; fc += 1) {
            const k = fr * cols + fc;
            const c0 = fc * ratio;
            const r0 = fr * ratio;
            // First walk cell of the field cell that lets light through (ray start).
            let startCell = -1;
            for (let r = r0; r < r0 + ratio && startCell < 0; r += 1) {
                if (r >= grid.rows) break;
                for (let c = c0; c < c0 + ratio; c += 1) {
                    if (c >= grid.cols) break;
                    if (!grid.blocked(c, r)) {
                        startCell = r * grid.cols + c;
                        break;
                    }
                }
            }
            if (startCell < 0) {
                rgb[k * 3] = -1;
                rgb[k * 3 + 1] = -1;
                rgb[k * 3 + 2] = -1;
                luma[k] = -1;
                continue;
            }
            const px = grid.originX + (c0 + ratio / 2) * grid.cell;
            const pz = grid.originZ + (r0 + ratio / 2) * grid.cell;
            let r = ambientFloor;
            let g = ambientFloor;
            let b = ambientFloor;
            const bucket = bucketAt(hash, px, pz);
            for (let j = bucketStart[bucket], last = bucketStart[bucket + 1]; j < last; j += 1) {
                const f = items[j];
                const o = f * FIXTURE_STRIDE;
                const dx = fixtures[o] - px;
                const dy = fixtures[o + 1] - height;
                const dz = fixtures[o + 2] - pz;
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 >= reach2[f]) continue;
                const d = Math.sqrt(d2);
                const kExp = fixtures[o + 11];
                let distribution = 1;
                if (kExp > 0 && d > 1e-6) {
                    const c = -(dx * fixtures[o + 3] + dy * fixtures[o + 4] + dz * fixtures[o + 5]) / d;
                    if (c <= 0) continue;
                    distribution = kExp === 1 ? c : Math.pow(c, kExp);
                }
                const q = d / reach[f];
                const q2 = q * q;
                let falloff = 1 - q2 * q2;
                if (falloff <= 0) continue;
                falloff *= falloff;
                if (!visible(context, f, startCell)) continue;
                const s = (localGain * fieldLocalWeight * fixtures[o + 9] * distribution * falloff) / (d2 + 1);
                r += s * fixtures[o + 6];
                g += s * fixtures[o + 7];
                b += s * fixtures[o + 8];
            }
            const room = fieldRoom(grid, c0, r0, ratio);
            if (room >= 0 && room < roomCount) {
                const t = roomGain * fieldRoomWeight;
                r += t * rooms[room * 3];
                g += t * rooms[room * 3 + 1];
                b += t * rooms[room * 3 + 2];
            }
            rgb[k * 3] = r;
            rgb[k * 3 + 1] = g;
            rgb[k * 3 + 2] = b;
            luma[k] = lumaOf(r, g, b);
        }
    }
    return {
        cols,
        rows,
        originX: grid.originX,
        originZ: grid.originZ,
        cell: ratio * grid.cell,
        rgb,
        luma,
        ms: now() - started,
    };
}

/**
 * Sampler over a bakeField2D result (AmbientTracker, sampleIrradiance): bilinear
 * luminance over the valid cells, −1 where no cell around the point has floor.
 * No allocations per sample.
 */
export class IrradianceField {
    /** @param {ReturnType<typeof bakeField2D>} field */
    constructor(field) {
        this.cols = field.cols;
        this.rows = field.rows;
        this.originX = field.originX;
        this.originZ = field.originZ;
        this.cell = field.cell;
        this.rgb = field.rgb;
        this.luma = field.luma;
        let valid = 0;
        let sum = 0;
        for (let k = 0; k < this.luma.length; k += 1) {
            if (this.luma[k] >= 0) {
                valid += 1;
                sum += this.luma[k];
            }
        }
        /** Cells with floor. */
        this.validCells = valid;
        /** Mean luminance over the cells with floor. */
        this.mean = valid > 0 ? sum / valid : 0;
    }

    /** Luminance of cell (col, row), −1 outside or without floor. */
    cellValue(col, row) {
        if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return -1;
        return this.luma[row * this.cols + col];
    }

    /** Bilinear luminance at (x, z) over the valid cells; −1 when none of the 4 is valid. */
    sample(x, z) {
        const u = (x - this.originX) / this.cell - 0.5;
        const v = (z - this.originZ) / this.cell - 0.5;
        const c = Math.floor(u);
        const r = Math.floor(v);
        const fu = u - c;
        const fv = v - r;
        let sum = 0;
        let weight = 0;
        let value = this.cellValue(c, r);
        let w = (1 - fu) * (1 - fv);
        if (value >= 0 && w > 0) {
            sum += value * w;
            weight += w;
        }
        value = this.cellValue(c + 1, r);
        w = fu * (1 - fv);
        if (value >= 0 && w > 0) {
            sum += value * w;
            weight += w;
        }
        value = this.cellValue(c, r + 1);
        w = (1 - fu) * fv;
        if (value >= 0 && w > 0) {
            sum += value * w;
            weight += w;
        }
        value = this.cellValue(c + 1, r + 1);
        w = fu * fv;
        if (value >= 0 && w > 0) {
            sum += value * w;
            weight += w;
        }
        if (weight > 1e-6) return sum / weight;
        const nearest = this.cellValue(Math.round(u), Math.round(v));
        return nearest >= 0 ? nearest : -1;
    }
}
