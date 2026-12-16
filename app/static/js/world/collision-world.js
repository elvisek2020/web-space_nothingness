// [B] WorldCollision (05 §4.2): one collision interface for the player, AI, systems
// and the test API. createGridCollision: the v7 world (02 §13): static 6 m grid,
// walkGrid queries, DDA line of sight with door states, allocation-free hot paths.
// No three.js (the v7 WorldData is built and tested in Node without it).
import { GAME_CONFIG } from "../config.js";
import { buildStaticGrid, queryStaticGridBox, STATIC_GRID_CELL } from "../collision.js";
import { DOOR_STATE, DOOR_STATE_NAMES, roomIdAt, WALK_CELL, walkCellIndex } from "./contract.js";

/**
 * @typedef {object} WorldCollision
 * @property {object} bounds
 * @property {object[]} colliders            createCollider() shapes (static + dynamic)
 * @property {number} version                bumps on addDynamic/removeDynamic (03 §2.5-2, additive)
 * @property {(x: number, z: number, dx: number, dz: number, radius: number, out?: {x: number, z: number}) => {x: number, z: number}} moveCircle
 * @property {(x: number, z: number, radius: number) => boolean} isBlocked
 * @property {(x: number, z: number) => boolean} isWalkable
 * @property {(x: number, z: number) => string|null} roomAt
 * @property {(ax: number, az: number, bx: number, bz: number, probeRadius?: number) => boolean} hasLineOfSight
 * @property {(x: number, z: number, radius: number, out: object[]) => number} nearbyColliders
 * @property {(collider: object) => void} addDynamic
 * @property {(collider: object) => void} removeDynamic
 * v7 additions (02 §13):
 * @property {(x: number, z: number, radius: number) => boolean} isShotBlocked   isBlocked + closed doors
 * @property {(x: number, z: number, radius: number) => boolean} isDoorShotBlocked only closed/locked doors (R1)
 * @property {(input: {x: number, z: number, dx: number, dz: number, radius: number}, out?: {x: number, z: number}) => {x: number, z: number}} moveCircleFrom
 *   moveCircle with the input in one record (no doubles across the call, PERF-4)
 * @property {(door: number|string, state: number|string) => boolean} setDoorState  DOOR_STATE code or name
 * @property {(door: number|string) => number} getDoorState                      DOOR_STATE code
 */

// ------------------------------------------------------------------ v7 grid

/** Depth (m) on each side of a zero-depth door line that blocks shots while the door is closed. */
const THIN_DOOR_SHOT_DEPTH = 0.5;
/** Probe radius above which hasLineOfSight also casts two parallel rays at ±probe (02 §13). */
const THICK_RAY_PROBE = 0.25;
const EPS = 1e-9;

function isThinRect(rect) {
    return rect.maxX - rect.minX < EPS || rect.maxZ - rect.minZ < EPS;
}

// Typed scratch of the hot paths (PERF-4). Code that runs a few times per frame stays in V8's
// mid tier (Maglev) for tens of seconds after a sector loads, and there every double costs a
// heap number when it is passed to a call that is not inlined, merged by a branch or carried
// around a loop (a phi), or read from records of more than one hidden class. So the tests
// below take no double arguments and keep their doubles in these arrays: clamps are
// Math.min/Math.max (no branches), accumulators are array slots, counters are integers.

/** sweepSlab input: [0, 1] start, [2, 3] delta, [4..7] box minX, maxX, minZ, maxZ (already grown). */
const SLAB = new Float64Array(8);
/** sweepSlab result: [0] entry time, [1, 2] entry face normal (box axes). */
const SWEEP = new Float64Array(3);
/** Entry and exit times of the slabs of the running test: [0, 1] x, [2, 3] z. */
const SPAN = new Float64Array(4);
/** Current sight ray: [0, 1] from, [2, 3] to. */
const RAY = new Float64Array(4);
/** DDA state of the current sight ray: [0, 1] next crossing on x / z, [2, 3] crossing steps. */
const DDA = new Float64Array(4);

/** Slots per dynamic collider: hull minX, maxX, minZ, maxZ, centre x, z, half width, depth, cos, sin. */
const DYN_STRIDE = 10;
const DYN_ROTATED = 1;
const DYN_SIGHT = 2;

/**
 * Slab test of the segment SLAB[0, 1] + t·SLAB[2, 3], t ∈ [0, 1], against the axis-aligned box
 * SLAB[4..7] (already grown by the circle radius). A start inside the box hits at t = 0 with
 * the normal of the nearest face. Fills SWEEP.
 * @returns {boolean}
 */
function sweepSlab() {
    const ax = SLAB[0];
    const az = SLAB[1];
    const dx = SLAB[2];
    const dz = SLAB[3];
    const minX = SLAB[4];
    const maxX = SLAB[5];
    const minZ = SLAB[6];
    const maxZ = SLAB[7];
    if (ax > minX && ax < maxX && az > minZ && az < maxZ) {
        const left = ax - minX;
        const right = maxX - ax;
        const near = az - minZ;
        const far = maxZ - az;
        const best = Math.min(left, right, near, far);
        const nx = best === left ? -1 : best === right ? 1 : 0;
        SWEEP[0] = 0;
        SWEEP[1] = nx;
        SWEEP[2] = nx !== 0 ? 0 : best === near ? -1 : 1;
        return true;
    }
    // Entry and exit time per slab; a segment parallel to a slab is inside it for every t.
    let normalX = 0;
    let normalZ = 0;
    SPAN[0] = -Infinity;
    SPAN[1] = Infinity;
    SPAN[2] = -Infinity;
    SPAN[3] = Infinity;
    if (Math.abs(dx) < 1e-12) {
        if (ax <= minX || ax >= maxX) return false;
    } else {
        const inv = 1 / dx;
        const ta = (minX - ax) * inv;
        const tb = (maxX - ax) * inv;
        SPAN[0] = Math.min(ta, tb);
        SPAN[1] = Math.max(ta, tb);
        normalX = ta > tb ? 1 : -1;
    }
    const enterX = SPAN[0];
    const afterX = Math.max(0, enterX);
    if (afterX > Math.min(1, SPAN[1])) return false;
    if (Math.abs(dz) < 1e-12) {
        if (az <= minZ || az >= maxZ) return false;
    } else {
        const inv = 1 / dz;
        const ta = (minZ - az) * inv;
        const tb = (maxZ - az) * inv;
        SPAN[2] = Math.min(ta, tb);
        SPAN[3] = Math.max(ta, tb);
        normalZ = ta > tb ? 1 : -1;
    }
    const enterZ = SPAN[2];
    const entry = Math.max(afterX, enterZ);
    if (entry > Math.min(1, SPAN[1], SPAN[3])) return false;
    // The z face is the entry face only when it is crossed after the x face (two successive clips).
    const nz = enterZ > afterX ? normalZ : 0;
    const nx = nz === 0 && enterX > 0 ? normalX : 0;
    if (nx === 0 && nz === 0) return false;
    SWEEP[0] = entry;
    SWEEP[1] = nx;
    SWEEP[2] = nz;
    return true;
}

/**
 * The sight ray RAY overlaps the open interior of the AABB boxes[o..o + 3] = minX, maxX, minZ,
 * maxZ (Liang–Barsky; grazing a face or a corner is free).
 * @param {Float64Array} boxes
 * @param {number} o offset of the box
 */
function rayHitsAt(boxes, o) {
    const ax = RAY[0];
    const az = RAY[1];
    const dx = RAY[2] - ax;
    const dz = RAY[3] - az;
    const minX = boxes[o];
    const maxX = boxes[o + 1];
    const minZ = boxes[o + 2];
    const maxZ = boxes[o + 3];
    SPAN[0] = 0;
    SPAN[1] = 1;
    if (Math.abs(dx) < 1e-12) {
        if (ax <= minX || ax >= maxX) return false;
    } else {
        const ta = (minX - ax) / dx;
        const tb = (maxX - ax) / dx;
        SPAN[0] = Math.max(0, Math.min(ta, tb));
        SPAN[1] = Math.min(1, Math.max(ta, tb));
        if (SPAN[0] >= SPAN[1]) return false;
    }
    if (Math.abs(dz) < 1e-12) {
        if (az <= minZ || az >= maxZ) return false;
    } else {
        const ta = (minZ - az) / dz;
        const tb = (maxZ - az) / dz;
        SPAN[0] = Math.max(SPAN[0], Math.min(ta, tb));
        SPAN[1] = Math.min(SPAN[1], Math.max(ta, tb));
    }
    return SPAN[0] < SPAN[1];
}

/**
 * The sight ray RAY crosses the segment lines[o..o + 3] = cx, cz, dx, dz (end points included,
 * parallel segments never cross).
 * @param {Float64Array} lines
 * @param {number} o offset of the segment
 */
function rayCrossesAt(lines, o) {
    const ax = RAY[0];
    const az = RAY[1];
    const rx = RAY[2] - ax;
    const rz = RAY[3] - az;
    const cx = lines[o];
    const cz = lines[o + 1];
    const sx = lines[o + 2] - cx;
    const sz = lines[o + 3] - cz;
    const denom = rx * sz - rz * sx;
    if (Math.abs(denom) < 1e-12) return false;
    const qx = cx - ax;
    const qz = cz - az;
    const t = (qx * sz - qz * sx) / denom;
    const u = (qx * rz - qz * rx) / denom;
    return t >= -EPS && t <= 1 + EPS && u >= -EPS && u <= 1 + EPS;
}

/** Door state code from a code or a name ("open" | "closed" | "locked"); -1 when unknown. */
function doorStateCode(state) {
    if (typeof state === "number") return state >= DOOR_STATE.OPEN && state <= DOOR_STATE.LOCKED ? state : -1;
    return DOOR_STATE_NAMES.indexOf(state);
}

/**
 * v7 WorldCollision (02 §13, 05 §4.2) over WorldData parts.
 *
 * - Static colliders (all axis-aligned) are indexed once in a 6 m grid
 *   (collision.js#buildStaticGrid); dynamic ones (barrels, turret, locked doors)
 *   live in a small list scanned linearly. `version` bumps on addDynamic/removeDynamic.
 * - moveCircle: axis-separated sub-steps (GAME_CONFIG.world.collisionSubstep),
 *   the same arithmetic as collision.js#moveWithSubsteps, candidates gathered once
 *   per call into a reused array. No allocation when `out` is passed.
 * - isWalkable / roomAt: O(1) through walkGrid.
 * - hasLineOfSight: DDA (Amanatides–Woo) over walkGrid cells. Blocks: empty cells (0),
 *   cells under a static collider with blocksSight (exact segment × AABB test), closed or
 *   locked doors (exact crossing of the door leaf; zero-depth hatches are tested by their
 *   line), dynamic colliders with blocksSight. probe > 0.25 adds two rays at ±probe.
 * - isShotBlocked: isBlocked + closed/locked doors (deep doors: the whole passage,
 *   zero-depth doors: ±0.5 m around the line). isDoorShotBlocked: only that door part (R1).
 * - Door states start open; the door runtime (B3) drives them through setDoorState.
 *   Doors of kind "open" never close.
 *
 * @param {{ bounds: object, colliders: object[], walkGrid: object, rooms?: object[], doors?: object[] }} source
 *   WorldData parts. `colliders` is shared: addDynamic pushes into it (world.colliders === collision.colliders).
 *   Doors: { id, kind, axis, x, z, width, rect? } (rect = passage in world coordinates; without it the door
 *   is a zero-depth line of `width` along `axis` through (x, z)).
 * @param {{ substep?: number, cell?: number }} [options]
 * @returns {object} WorldCollision + isShotBlocked, setDoorState, getDoorState, doorVersion, staticGrid
 */
export function createGridCollision({ bounds, colliders, walkGrid, rooms = [], doors = [] }, options = {}) {
    const substep = options.substep ?? GAME_CONFIG.world.collisionSubstep;
    const statics = colliders.slice();
    const staticGrid = buildStaticGrid(statics, options.cell ?? STATIC_GRID_CELL);
    const dynamic = [];
    const scratch = [];
    const doorScratch = [];

    const { cols, rows, cells, cellSize, originX, originZ } = walkGrid;
    const size = cols * rows;

    // Sight-blocking static colliders per walk cell (open overlap, non-empty cells), CSR:
    // statics[sightItems[sightStart[k] .. sightStart[k + 1])].
    const cellSpan = (lo, hi, origin, limit) => [
        Math.max(0, Math.floor((lo - origin) / cellSize + 1e-6)),
        Math.min(limit, Math.ceil((hi - origin) / cellSize - 1e-6)),
    ];
    const forSightCells = (visit) => {
        statics.forEach((box, index) => {
            if (box.blocksSight !== true) return;
            const [c0, c1] = cellSpan(box.minX, box.maxX, originX, cols);
            const [r0, r1] = cellSpan(box.minZ, box.maxZ, originZ, rows);
            for (let row = r0; row < r1; row += 1) {
                for (let col = c0; col < c1; col += 1) {
                    const k = row * cols + col;
                    if (cells[k] !== WALK_CELL.EMPTY) visit(k, index);
                }
            }
        });
    };
    const sightStart = new Int32Array(size + 1);
    forSightCells((k) => {
        sightStart[k + 1] += 1;
    });
    for (let k = 0; k < size; k += 1) sightStart[k + 1] += sightStart[k];
    const sightItems = new Int32Array(sightStart[size]);
    const sightFill = sightStart.slice(0, size);
    forSightCells((k, index) => {
        sightItems[sightFill[k]] = index;
        sightFill[k] += 1;
    });

    // Doors: state, leaf line, passage cells (deep doors) or line list (zero-depth doors).
    const doorCount = doors.length;
    const doorState = new Uint8Array(doorCount);
    const doorCloses = new Uint8Array(doorCount);
    const leaf = new Float64Array(doorCount * 4);
    const doorCell = new Int16Array(size).fill(-1);
    const doorIndexById = new Map();
    const thin = [];
    const shotBlockers = [];
    doors.forEach((door, index) => {
        doorIndexById.set(door.id, index);
        if (door.kind === "open") return;
        doorCloses[index] = 1;
        const half = door.width / 2;
        const rect = door.rect ?? (door.axis === "x"
            ? { minX: door.x - half, maxX: door.x + half, minZ: door.z, maxZ: door.z }
            : { minX: door.x, maxX: door.x, minZ: door.z - half, maxZ: door.z + half });
        if (door.axis === "x") {
            leaf[index * 4] = rect.minX;
            leaf[index * 4 + 1] = door.z;
            leaf[index * 4 + 2] = rect.maxX;
            leaf[index * 4 + 3] = door.z;
        } else {
            leaf[index * 4] = door.x;
            leaf[index * 4 + 1] = rect.minZ;
            leaf[index * 4 + 2] = door.x;
            leaf[index * 4 + 3] = rect.maxZ;
        }
        if (isThinRect(rect)) {
            thin.push(index);
            const d = THIN_DOOR_SHOT_DEPTH;
            shotBlockers.push(door.axis === "x"
                ? { door: index, minX: rect.minX, maxX: rect.maxX, minZ: door.z - d, maxZ: door.z + d }
                : { door: index, minX: door.x - d, maxX: door.x + d, minZ: rect.minZ, maxZ: rect.maxZ });
            return;
        }
        shotBlockers.push({ door: index, minX: rect.minX, maxX: rect.maxX, minZ: rect.minZ, maxZ: rect.maxZ });
        const [c0, c1] = cellSpan(rect.minX, rect.maxX, originX, cols);
        const [r0, r1] = cellSpan(rect.minZ, rect.maxZ, originZ, rows);
        for (let row = r0; row < r1; row += 1) {
            for (let col = c0; col < c1; col += 1) doorCell[row * cols + col] = index;
        }
    });
    const thinDoors = Int32Array.from(thin);
    const doorGrid = buildStaticGrid(shotBlockers, options.cell ?? STATIC_GRID_CELL);

    // Static boxes as [minX, maxX, minZ, maxZ] per collider (sight tests read no records).
    const staticBoxes = new Float64Array(statics.length * 4);
    statics.forEach((box, index) => {
        staticBoxes[index * 4] = box.minX;
        staticBoxes[index * 4 + 1] = box.maxX;
        staticBoxes[index * 4 + 2] = box.minZ;
        staticBoxes[index * 4 + 3] = box.maxZ;
    });

    // Dynamic colliders mirrored into typed arrays (DYN_STRIDE slots each), rebuilt on
    // addDynamic/removeDynamic: barrels, the turret and door locks are records of different
    // shapes, and reading their doubles field by field allocates in V8's mid tier (PERF-4).
    // A collider does not move while it is in the world (callers remove and add it again).
    const mirror = { boxes: new Float64Array(16 * DYN_STRIDE), flags: new Uint8Array(16), count: 0 };
    const syncDynamic = () => {
        const count = dynamic.length;
        if (count > mirror.flags.length) {
            const capacity = Math.max(count, mirror.flags.length * 2);
            mirror.boxes = new Float64Array(capacity * DYN_STRIDE);
            mirror.flags = new Uint8Array(capacity);
        }
        const data = mirror.boxes;
        for (let index = 0; index < count; index += 1) {
            const box = dynamic[index];
            const o = index * DYN_STRIDE;
            const yaw = box.yaw ?? 0;
            data[o] = box.minX;
            data[o + 1] = box.maxX;
            data[o + 2] = box.minZ;
            data[o + 3] = box.maxZ;
            data[o + 4] = box.cx ?? (box.minX + box.maxX) / 2;
            data[o + 5] = box.cz ?? (box.minZ + box.maxZ) / 2;
            data[o + 6] = box.halfW ?? (box.maxX - box.minX) / 2;
            data[o + 7] = box.halfD ?? (box.maxZ - box.minZ) / 2;
            data[o + 8] = Math.cos(yaw);
            data[o + 9] = Math.sin(yaw);
            mirror.flags[index] = (yaw ? DYN_ROTATED : 0) | (box.blocksSight === true ? DYN_SIGHT : 0);
        }
        mirror.count = count;
    };

    // Query rectangle [minX, maxX, minZ, maxZ] for collision.js#queryStaticGridBox.
    const queryBox = new Float64Array(4);
    const queryAround = (grid, x, z, radius, out) => {
        queryBox[0] = x - radius;
        queryBox[1] = x + radius;
        queryBox[2] = z - radius;
        queryBox[3] = z + radius;
        return queryStaticGridBox(grid, queryBox, out, false);
    };

    // Circle probe in a typed array (PERF-4): [0, 1] tested point, [2] radius, [3, 4] the circle
    // moved by moveCircle. The test takes no double arguments, so nothing gets boxed into a
    // heap number (≈ 0.125 MB/s in combat before).
    const probe = new Float64Array(5);
    /**
     * The circle in `probe` overlaps one of the first `count` static candidates in `scratch`
     * (all axis-aligned, one hidden class) or a dynamic collider (mirror; rotated ones as
     * collision.js#circleIntersectsObb: inverse of three.js Ry(yaw)).
     */
    const probeBlocked = (count) => {
        const x = probe[0];
        const z = probe[1];
        const r2 = probe[2] * probe[2];
        for (let index = 0; index < count; index += 1) {
            const box = scratch[index];
            const dx = x - Math.max(box.minX, Math.min(x, box.maxX));
            const dz = z - Math.max(box.minZ, Math.min(z, box.maxZ));
            if (dx * dx + dz * dz < r2) return true;
        }
        const data = mirror.boxes;
        const flags = mirror.flags;
        const dynamicCount = mirror.count;
        for (let index = 0; index < dynamicCount; index += 1) {
            const o = index * DYN_STRIDE;
            if ((flags[index] & DYN_ROTATED) === 0) {
                const dx = x - Math.max(data[o], Math.min(x, data[o + 1]));
                const dz = z - Math.max(data[o + 2], Math.min(z, data[o + 3]));
                if (dx * dx + dz * dz < r2) return true;
                continue;
            }
            const ox = x - data[o + 4];
            const oz = z - data[o + 5];
            const cos = data[o + 8];
            const sin = data[o + 9];
            const lx = ox * cos - oz * sin;
            const lz = ox * sin + oz * cos;
            const hw = data[o + 6];
            const hd = data[o + 7];
            const qx = lx - Math.max(-hw, Math.min(lx, hw));
            const qz = lz - Math.max(-hd, Math.min(lz, hd));
            if (qx * qx + qz * qz < r2) return true;
        }
        return false;
    };

    /** Closed or locked door blockers (shot depth) overlapping the circle in `probe`. */
    const probeDoorBlocked = (count) => {
        const x = probe[0];
        const z = probe[1];
        const r2 = probe[2] * probe[2];
        for (let index = 0; index < count; index += 1) {
            const blocker = doorScratch[index];
            if (doorState[blocker.door] === DOOR_STATE.OPEN) continue;
            const dx = x - Math.max(blocker.minX, Math.min(x, blocker.maxX));
            const dz = z - Math.max(blocker.minZ, Math.min(z, blocker.maxZ));
            if (dx * dx + dz * dz < r2) return true;
        }
        return false;
    };

    /** Best hit of the running raycastCircle: [0] t, [1, 2] face normal. */
    const nearest = new Float64Array(3);

    const cellClear = (col, row) => {
        if (col < 0 || row < 0 || col >= cols || row >= rows) return false;
        const k = row * cols + col;
        if (cells[k] === WALK_CELL.EMPTY) return false;
        for (let item = sightStart[k]; item < sightStart[k + 1]; item += 1) {
            if (rayHitsAt(staticBoxes, sightItems[item] * 4)) return false;
        }
        const door = doorCell[k];
        if (door >= 0 && doorState[door] !== DOOR_STATE.OPEN && rayCrossesAt(leaf, door * 4)) return false;
        return true;
    };

    /** Is the ray stored in RAY clear? DDA over walk cells + zero-depth doors + dynamic sight blockers. */
    const rayClear = () => {
        for (let index = 0; index < thinDoors.length; index += 1) {
            const door = thinDoors[index];
            if (doorState[door] !== DOOR_STATE.OPEN && rayCrossesAt(leaf, door * 4)) return false;
        }
        const flags = mirror.flags;
        const dynamicCount = mirror.count;
        for (let index = 0; index < dynamicCount; index += 1) {
            if ((flags[index] & DYN_SIGHT) !== 0 && rayHitsAt(mirror.boxes, index * DYN_STRIDE)) return false;
        }
        const fx = (RAY[0] - originX) / cellSize;
        const fz = (RAY[1] - originZ) / cellSize;
        const tx = (RAY[2] - originX) / cellSize;
        const tz = (RAY[3] - originZ) / cellSize;
        // Cell indices and steps are integers; the crossing times live in DDA (no doubles in loop variables).
        let col = Math.floor(fx) | 0;
        let row = Math.floor(fz) | 0;
        const endCol = Math.floor(tx) | 0;
        const endRow = Math.floor(tz) | 0;
        const dx = tx - fx;
        const dz = tz - fz;
        const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
        const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
        DDA[0] = Infinity;
        DDA[1] = Infinity;
        DDA[2] = Infinity;
        DDA[3] = Infinity;
        if (stepX !== 0) {
            DDA[0] = ((stepX > 0 ? col + 1 : col) - fx) / dx;
            DDA[2] = Math.abs(1 / dx);
        }
        if (stepZ !== 0) {
            DDA[1] = ((stepZ > 0 ? row + 1 : row) - fz) / dz;
            DDA[3] = Math.abs(1 / dz);
        }
        let remaining = Math.abs(endCol - col) + Math.abs(endRow - row);
        for (;;) {
            if (!cellClear(col, row)) return false;
            if (remaining === 0) return true;
            remaining -= 1;
            // Never step past the end cell on one axis (float noise at grid corners).
            if (col === endCol || (row !== endRow && DDA[1] <= DDA[0])) {
                row += stepZ;
                DDA[1] += DDA[3];
            } else {
                col += stepX;
                DDA[0] += DDA[2];
            }
        }
    };

    // Input of the running move: [0, 1] start, [2, 3] delta, [4] radius. moveCircle and
    // moveCircleFrom write it; moveStored takes no double arguments (PERF-4).
    const move = new Float64Array(5);
    /** Moves the circle in `move`; the end position is left in probe[3..4]. */
    const moveStored = () => {
        const x = move[0];
        const z = move[1];
        const dx = move[2];
        const dz = move[3];
        const radius = move[4];
        const distance = Math.sqrt(dx * dx + dz * dz);
        const steps = Math.max(1, Math.ceil(distance / substep));
        const stepX = dx / steps;
        const stepZ = dz / steps;
        // Candidates once per call: the swept box (incl. bounds clamping) grown by radius + one step.
        queryBox[0] = Math.min(x, x + dx);
        queryBox[1] = Math.max(x, x + dx);
        queryBox[2] = Math.min(z, z + dz);
        queryBox[3] = Math.max(z, z + dz);
        if (bounds) {
            const cx0 = Math.max(bounds.minX + radius, Math.min(x, bounds.maxX - radius));
            const cx1 = Math.max(bounds.minX + radius, Math.min(x + dx, bounds.maxX - radius));
            const cz0 = Math.max(bounds.minZ + radius, Math.min(z, bounds.maxZ - radius));
            const cz1 = Math.max(bounds.minZ + radius, Math.min(z + dz, bounds.maxZ - radius));
            queryBox[0] = Math.min(queryBox[0], cx0, cx1);
            queryBox[1] = Math.max(queryBox[1], cx0, cx1);
            queryBox[2] = Math.min(queryBox[2], cz0, cz1);
            queryBox[3] = Math.max(queryBox[3], cz0, cz1);
        }
        const margin = radius + Math.abs(stepX) + Math.abs(stepZ) + 1e-6;
        queryBox[0] -= margin;
        queryBox[1] += margin;
        queryBox[2] -= margin;
        queryBox[3] += margin;
        const count = queryStaticGridBox(staticGrid, queryBox, scratch, false);
        // The circle's position lives in probe[3..4] (float64 slots, PERF-4): as loop
        // variables V8 boxed every new position into a heap number (≈ 32–64 B per call).
        probe[2] = radius;
        probe[3] = x;
        probe[4] = z;
        for (let index = 0; index < steps; index += 1) {
            probe[0] = probe[3] + stepX;
            probe[1] = probe[4];
            if (!probeBlocked(count)) probe[3] = probe[0];
            probe[0] = probe[3];
            probe[1] = probe[4] + stepZ;
            if (!probeBlocked(count)) probe[4] = probe[1];
            if (bounds) {
                probe[3] = Math.max(bounds.minX + radius, Math.min(probe[3], bounds.maxX - radius));
                probe[4] = Math.max(bounds.minZ + radius, Math.min(probe[4], bounds.maxZ - radius));
            }
        }
    };

    const resolveDoor = (door) => (typeof door === "number" ? door : doorIndexById.get(door) ?? -1);

    const collision = {
        kind: "v7",
        bounds,
        colliders,
        version: 0,
        /** Bumps on every effective setDoorState (line of sight and shots changed). */
        doorVersion: 0,
        walkGrid,
        staticGrid,
        doorCount,

        moveCircle(x, z, dx, dz, radius, out = { x: 0, z: 0 }) {
            move[0] = x;
            move[1] = z;
            move[2] = dx;
            move[3] = dz;
            move[4] = radius;
            moveStored();
            out.x = probe[3];
            out.z = probe[4];
            return out;
        },

        /**
         * moveCircle with the input in one record (PERF-4): a caller that keeps x, z, dx, dz and
         * radius in an object of one shape passes no doubles across the call, so nothing is
         * boxed in V8's lower tiers. `out` may be the input record itself.
         * @param {{ x: number, z: number, dx: number, dz: number, radius: number }} input
         * @param {{ x: number, z: number }} [out]
         */
        moveCircleFrom(input, out = { x: 0, z: 0 }) {
            move[0] = input.x;
            move[1] = input.z;
            move[2] = input.dx;
            move[3] = input.dz;
            move[4] = input.radius;
            moveStored();
            out.x = probe[3];
            out.z = probe[4];
            return out;
        },

        isBlocked(x, z, radius) {
            const count = queryAround(staticGrid, x, z, radius, scratch);
            probe[0] = x;
            probe[1] = z;
            probe[2] = radius;
            return probeBlocked(count);
        },

        isShotBlocked(x, z, radius) {
            const count = queryAround(staticGrid, x, z, radius, scratch);
            probe[0] = x;
            probe[1] = z;
            probe[2] = radius;
            if (probeBlocked(count)) return true;
            return probeDoorBlocked(queryAround(doorGrid, x, z, radius, doorScratch));
        },

        /**
         * Only the door part of isShotBlocked (R1, GAME-1): the circle overlaps the blocker of a
         * door that is not OPEN (closed or locked; deep doors: the whole passage, zero-depth doors:
         * ±0.5 m around the line). Static and dynamic colliders are ignored, so low props do not
         * stop a shot here. No allocation.
         * @returns {boolean}
         */
        isDoorShotBlocked(x, z, radius) {
            const count = queryAround(doorGrid, x, z, radius, doorScratch);
            if (count === 0) return false;
            probe[0] = x;
            probe[1] = z;
            probe[2] = radius;
            return probeDoorBlocked(count);
        },

        /**
         * Nearest hit of a circle swept from (ax, az) to (bx, bz) (01 §6.1 #4): the same obstacles
         * as isShotBlocked (static and dynamic colliders, closed and locked doors), boxes grown
         * by `radius` (slab test). Candidates come from the static grid around the segment's
         * box: projectile steps are short, so no DDA. No allocation.
         * @param {{ t: number, x: number, z: number, nx: number, nz: number, colliderType: string }} [out]
         *   t ∈ [0, 1] along the segment, (x, z) = circle centre at the hit, (nx, nz) = face normal
         * @returns {boolean} hit
         */
        raycastCircle(ax, az, bx, bz, radius = 0, out = null) {
            const dx = bx - ax;
            const dz = bz - az;
            const r = Math.max(0, radius);
            queryBox[0] = Math.min(ax, bx) - r;
            queryBox[1] = Math.max(ax, bx) + r;
            queryBox[2] = Math.min(az, bz) - r;
            queryBox[3] = Math.max(az, bz) + r;
            // Best hit so far in `nearest` ([0] t, [1, 2] normal): no doubles in loop variables (PERF-4).
            nearest[0] = Infinity;
            let bestType = null;
            SLAB[0] = ax;
            SLAB[1] = az;
            SLAB[2] = dx;
            SLAB[3] = dz;
            const count = queryStaticGridBox(staticGrid, queryBox, scratch, false);
            for (let index = 0; index < count; index += 1) {
                const box = scratch[index];
                SLAB[4] = box.minX - r;
                SLAB[5] = box.maxX + r;
                SLAB[6] = box.minZ - r;
                SLAB[7] = box.maxZ + r;
                if (sweepSlab() && SWEEP[0] < nearest[0]) {
                    nearest[0] = SWEEP[0];
                    nearest[1] = SWEEP[1];
                    nearest[2] = SWEEP[2];
                    bestType = box.type ?? "static";
                }
            }
            const data = mirror.boxes;
            const flags = mirror.flags;
            const dynamicCount = mirror.count;
            for (let index = 0; index < dynamicCount; index += 1) {
                const o = index * DYN_STRIDE;
                if (data[o + 1] < queryBox[0] || data[o] > queryBox[1] || data[o + 3] < queryBox[2] || data[o + 2] > queryBox[3]) continue;
                if ((flags[index] & DYN_ROTATED) === 0) {
                    SLAB[4] = data[o] - r;
                    SLAB[5] = data[o + 1] + r;
                    SLAB[6] = data[o + 2] - r;
                    SLAB[7] = data[o + 3] + r;
                    if (!sweepSlab()) continue;
                } else {
                    // World → box frame as collision.js#circleIntersectsObb (inverse of three.js Ry(yaw)),
                    // the entry normal back to the world.
                    const cos = data[o + 8];
                    const sin = data[o + 9];
                    const ox = ax - data[o + 4];
                    const oz = az - data[o + 5];
                    const hw = data[o + 6] + r;
                    const hd = data[o + 7] + r;
                    SLAB[0] = ox * cos - oz * sin;
                    SLAB[1] = ox * sin + oz * cos;
                    SLAB[2] = dx * cos - dz * sin;
                    SLAB[3] = dx * sin + dz * cos;
                    SLAB[4] = -hw;
                    SLAB[5] = hw;
                    SLAB[6] = -hd;
                    SLAB[7] = hd;
                    const hitBox = sweepSlab();
                    SLAB[0] = ax;
                    SLAB[1] = az;
                    SLAB[2] = dx;
                    SLAB[3] = dz;
                    if (!hitBox) continue;
                    const nx = SWEEP[1];
                    const nz = SWEEP[2];
                    SWEEP[1] = nx * cos + nz * sin;
                    SWEEP[2] = -nx * sin + nz * cos;
                }
                if (SWEEP[0] < nearest[0]) {
                    nearest[0] = SWEEP[0];
                    nearest[1] = SWEEP[1];
                    nearest[2] = SWEEP[2];
                    bestType = dynamic[index].type ?? "dynamic";
                }
            }
            const doorsFound = queryStaticGridBox(doorGrid, queryBox, doorScratch, false);
            for (let index = 0; index < doorsFound; index += 1) {
                const blocker = doorScratch[index];
                if (doorState[blocker.door] === DOOR_STATE.OPEN) continue;
                SLAB[4] = blocker.minX - r;
                SLAB[5] = blocker.maxX + r;
                SLAB[6] = blocker.minZ - r;
                SLAB[7] = blocker.maxZ + r;
                if (sweepSlab() && SWEEP[0] < nearest[0]) {
                    nearest[0] = SWEEP[0];
                    nearest[1] = SWEEP[1];
                    nearest[2] = SWEEP[2];
                    bestType = "door";
                }
            }
            if (bestType === null) return false;
            if (out) {
                const t = nearest[0];
                out.t = t;
                out.x = ax + dx * t;
                out.z = az + dz * t;
                out.nx = nearest[1];
                out.nz = nearest[2];
                out.colliderType = bestType;
            }
            return true;
        },

        isWalkable(x, z) {
            const k = walkCellIndex(walkGrid, x, z);
            return k >= 0 && cells[k] >= WALK_CELL.FLOOR;
        },

        roomAt(x, z) {
            return roomIdAt(walkGrid, rooms, x, z);
        },

        hasLineOfSight(ax, az, bx, bz, probeRadius = 0.2) {
            RAY[0] = ax;
            RAY[1] = az;
            RAY[2] = bx;
            RAY[3] = bz;
            if (!rayClear()) return false;
            if (probeRadius > THICK_RAY_PROBE) {
                const dx = bx - ax;
                const dz = bz - az;
                const length = Math.sqrt(dx * dx + dz * dz);
                if (length < 1e-9) return true;
                const ox = (-dz / length) * probeRadius;
                const oz = (dx / length) * probeRadius;
                RAY[0] = ax + ox;
                RAY[1] = az + oz;
                RAY[2] = bx + ox;
                RAY[3] = bz + oz;
                if (!rayClear()) return false;
                RAY[0] = ax - ox;
                RAY[1] = az - oz;
                RAY[2] = bx - ox;
                RAY[3] = bz - oz;
                if (!rayClear()) return false;
            }
            return true;
        },

        nearbyColliders(x, z, radius, out) {
            let count = queryAround(staticGrid, x, z, radius, out);
            const data = mirror.boxes;
            const dynamicCount = mirror.count;
            for (let index = 0; index < dynamicCount; index += 1) {
                const o = index * DYN_STRIDE;
                if (data[o + 1] < x - radius || data[o] > x + radius || data[o + 3] < z - radius || data[o + 2] > z + radius) continue;
                out[count] = dynamic[index];
                count += 1;
            }
            out.length = count;
            return count;
        },

        addDynamic(collider) {
            dynamic.push(collider);
            colliders.push(collider);
            syncDynamic();
            collision.version += 1;
        },

        removeDynamic(collider) {
            const index = dynamic.indexOf(collider);
            if (index >= 0) {
                dynamic.splice(index, 1);
                const shared = colliders.indexOf(collider);
                if (shared >= 0) colliders.splice(shared, 1);
                syncDynamic();
            }
            collision.version += 1;
        },

        /**
         * Door runtime hook (B3 doors.js, 12.6): DOOR_STATE code or name. Doors of kind
         * "open" stay open. Returns true when the state changed.
         */
        setDoorState(door, state) {
            const index = resolveDoor(door);
            const code = doorStateCode(state);
            if (index < 0 || index >= doorCount || code < 0 || !doorCloses[index]) return false;
            if (doorState[index] === code) return false;
            doorState[index] = code;
            collision.doorVersion += 1;
            return true;
        },

        getDoorState(door) {
            const index = resolveDoor(door);
            return index >= 0 && index < doorCount ? doorState[index] : DOOR_STATE.OPEN;
        },
    };
    return collision;
}
