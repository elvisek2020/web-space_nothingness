// Light of whole rooms (04 §5.7, §5.9, §6.3): analytic room irradiance from the
// enriched anchors, the bounce field used while the bake (D7) does not run, and
// the room power ramps of setRoomPower (request C #5). Pure: no `three`, no DOM,
// no allocations in the per-frame paths.
//
//   avgE(room)    = Σ anchors w(kind) · meanFlicker(kind) · powerScale · Ē(I, h, R)
//   Ē(I, h, R)    = average of E = I·h / (r² + h²)^{3/2} over a floor disk of radius R
//                 = 2I / R² · (1 − h / sqrt(R² + h²)),  R = min(sqrt(area / π), range)
//   field(room)   = ambientFloor + bounce · avgE(room)        (04 §6.3 "bake off" value)
//
// The field is constant per room (no occlusion, no falloff inside the room); the
// bake replaces it with a real irradiance field (bakeField2D) in D7.
import { flickerFactor } from "./flicker.js";

export const ROOM_LIGHT_DEFAULTS = Object.freeze({
    bounce: 0.22, //           share of the average floor irradiance that comes back as bounce (04 §6.2)
    // avgE(R) ≤ 1.2 in the bounce field, like the bake's room term (BAKE_DEFAULTS.averageCap):
    // the flood lamps of an arena (VIS-6) average above it, and the constant fill used before
    // the bake (and on meshes the bake does not cover) must not outshine the baked surfaces.
    averageCap: 1.2,
    minHeight: 0.5, //         lower bound of the mount height (m)
    // Share of a fixture's light that reaches the floor directly, by kind: wall and
    // emergency fixtures throw most of it sideways, consoles mostly onto the desk.
    kindWeight: Object.freeze({ ceiling: 1, spot: 1, wall: 0.6, emergency: 0.5, console: 0.25 }),
});

/** Time average of flickerFactor(kind) over a long window (phase 0), per kind. */
function meanOf(kind) {
    const seconds = 120;
    const steps = seconds * 24;
    let sum = 0;
    for (let i = 0; i < steps; i += 1) {
        sum += flickerFactor(kind, (i + 0.5) / 24, 0);
    }
    return sum / steps;
}

export const MEAN_FLICKER = Object.freeze({
    none: 1,
    faulty: meanOf("faulty"),
    pulse: meanOf("pulse"),
    alarm: meanOf("alarm"),
    strobe: meanOf("strobe"),
});

/**
 * Average irradiance over a floor disk of radius `radius` centred under a point
 * light of intensity `intensity` (three units) at height `height` (Lambert, decay 2).
 */
export function diskAverageIrradiance(intensity, height, radius) {
    if (!(intensity > 0)) return 0;
    const h = Math.max(0.05, height);
    if (!(radius > 0)) return intensity / (h * h);
    const r2 = radius * radius;
    return ((2 * intensity) / r2) * (1 - h / Math.sqrt(r2 + h * h));
}

/** Floor area of a room in m² (sum of its rects, else its bounds). */
export function roomArea(room) {
    const rects = Array.isArray(room?.rects) && room.rects.length ? room.rects : room?.bounds ? [room.bounds] : [];
    let area = 0;
    for (const rect of rects) {
        area += Math.max(0, rect.maxX - rect.minX) * Math.max(0, rect.maxZ - rect.minZ);
    }
    return area;
}

/**
 * Average floor irradiance of one room from the anchors at `indices`.
 * @param {object} room Room (rects/bounds, floorY)
 * @param {object[]} anchors enriched anchors (intensity, powerScale, dead, flicker, kind, y, range)
 * @param {ArrayLike<number>} indices anchors of this room
 * @param {number} [count] how many entries of `indices` to use
 */
export function roomAverageIrradiance(room, anchors, indices, count = indices.length, options = ROOM_LIGHT_DEFAULTS) {
    const area = roomArea(room);
    const floorY = Number.isFinite(room?.floorY) ? room.floorY : 0;
    const discRadius = area > 0 ? Math.sqrt(area / Math.PI) : 0;
    const weights = options.kindWeight ?? ROOM_LIGHT_DEFAULTS.kindWeight;
    const minHeight = options.minHeight ?? ROOM_LIGHT_DEFAULTS.minHeight;
    let sum = 0;
    for (let i = 0; i < count; i += 1) {
        const anchor = anchors[indices[i]];
        if (!anchor || anchor.dead) continue;
        const power = (anchor.intensity ?? 0) * (anchor.powerScale ?? 1);
        if (!(power > 0)) continue;
        const weight = weights[anchor.kind] ?? weights.wall ?? 0.6;
        const flicker = MEAN_FLICKER[anchor.flicker] ?? 1;
        const height = Math.max(minHeight, (anchor.y ?? 0) - floorY);
        const radius = anchor.range > 0 ? Math.min(discRadius, anchor.range) : discRadius;
        sum += weight * flicker * diskAverageIrradiance(power, height, radius);
    }
    return sum;
}

/**
 * Per-room light model of a sector: room lookup on the walk grid, average floor
 * irradiance, bounce field and room power (setRoomPower / getRoomLight).
 */
export class RoomLightField {
    /**
     * @param {object} world WorldData (rooms, walkGrid)
     * @param {object[]} anchors enriched anchors (mutated: powerScale)
     * @param {{ ambientFloor?: number, bounce?: number, averageCap?: number }} [options]
     */
    constructor(world, anchors, options = {}) {
        this.rooms = Array.isArray(world?.rooms) ? world.rooms : [];
        this.anchors = Array.isArray(anchors) ? anchors : [];
        this.walkGrid = world?.walkGrid ?? null;
        this.ambientFloor = options.ambientFloor ?? 0.015;
        this.bounce = options.bounce ?? ROOM_LIGHT_DEFAULTS.bounce;
        this.averageCap = options.averageCap ?? ROOM_LIGHT_DEFAULTS.averageCap;
        const roomCount = this.rooms.length;
        /** Room id → position in `rooms`. */
        this.indexById = new Map();
        /** Room.index + 1 (walk grid value) → position in `rooms` (−1 = none). */
        this._byGridValue = new Int32Array(roomCount + 2).fill(-1);
        let maxGridValue = 0;
        this.rooms.forEach((room, position) => {
            if (!this.indexById.has(room.id)) this.indexById.set(room.id, position);
            maxGridValue = Math.max(maxGridValue, (Number.isInteger(room.index) ? room.index : position) + 1);
        });
        if (maxGridValue + 1 > this._byGridValue.length) {
            this._byGridValue = new Int32Array(maxGridValue + 1).fill(-1);
        }
        this.rooms.forEach((room, position) => {
            const value = (Number.isInteger(room.index) ? room.index : position) + 1;
            if (this._byGridValue[value] < 0) this._byGridValue[value] = position;
        });

        // Anchors grouped by room (CSR), anchors without a known room are ignored here.
        const counts = new Int32Array(roomCount);
        this.anchorRoom = new Int32Array(this.anchors.length).fill(-1);
        this.anchors.forEach((anchor, i) => {
            const position = this.indexById.get(anchor?.roomId);
            if (position === undefined) return;
            this.anchorRoom[i] = position;
            counts[position] += 1;
        });
        this.roomStart = new Int32Array(roomCount + 1);
        for (let r = 0; r < roomCount; r += 1) this.roomStart[r + 1] = this.roomStart[r] + counts[r];
        this.roomAnchors = new Int32Array(this.roomStart[roomCount]);
        const fill = this.roomStart.slice(0, roomCount);
        this.anchorRoom.forEach((position, i) => {
            if (position >= 0) {
                this.roomAnchors[fill[position]] = i;
                fill[position] += 1;
            }
        });

        /** Average floor irradiance per room. */
        this.average = new Float32Array(roomCount);
        /** Bounce field value per room (ambientFloor + bounce · average). */
        this.field = new Float32Array(roomCount);
        // Room power ramps (setRoomPower).
        this.power = new Float32Array(roomCount).fill(1);
        this._from = new Float32Array(roomCount).fill(1);
        this._to = new Float32Array(roomCount).fill(1);
        this._elapsed = new Float32Array(roomCount);
        this._duration = new Float32Array(roomCount);
        this._ramping = new Uint8Array(roomCount);
        this.rampingCount = 0;
        /** Rooms whose power changed in the last update() (1 = changed). */
        this.changed = new Uint8Array(roomCount);
        this.changedCount = 0;
        this._subset = new Int32Array(Math.max(1, this.roomAnchors.length));
        this.recomputeAll();
    }

    get roomCount() {
        return this.rooms.length;
    }

    /** Recomputes the average irradiance and the bounce field of room `position`. */
    recomputeRoom(position) {
        const start = this.roomStart[position];
        const count = this.roomStart[position + 1] - start;
        const subset = this._subset;
        for (let i = 0; i < count; i += 1) subset[i] = this.roomAnchors[start + i];
        const average = roomAverageIrradiance(this.rooms[position], this.anchors, subset, count);
        this.average[position] = average;
        this.field[position] = this.ambientFloor + this.bounce * Math.min(average, this.averageCap);
    }

    recomputeAll() {
        for (let r = 0; r < this.rooms.length; r += 1) this.recomputeRoom(r);
    }

    /** Position in `rooms` of the room at (x, z) on the walk grid, −1 outside every room. */
    roomIndexAt(x, z) {
        const grid = this.walkGrid;
        if (!grid?.roomIndex) return -1;
        const col = Math.floor((x - grid.originX) / grid.cellSize);
        const row = Math.floor((z - grid.originZ) / grid.cellSize);
        if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return -1;
        const value = grid.roomIndex[row * grid.cols + col];
        return value > 0 && value < this._byGridValue.length ? this._byGridValue[value] : -1;
    }

    /** Bounce irradiance at (x, z): the room's field, ambientFloor outside rooms. */
    sample(x, z) {
        const position = this.roomIndexAt(x, z);
        return position >= 0 ? this.field[position] : this.ambientFloor;
    }

    /** Like sample(), but −1 outside every room (AmbientTracker skips those samples). */
    sampleOrMissing(x, z) {
        const position = this.roomIndexAt(x, z);
        return position >= 0 ? this.field[position] : -1;
    }

    /**
     * Starts a linear power ramp of every anchor of the room (04 §5.9).
     * @returns {boolean} false for an unknown room
     */
    setRoomPower(roomId, factor, rampSeconds = 0) {
        const position = this.indexById.get(roomId);
        if (position === undefined) return false;
        const target = Number.isFinite(factor) ? Math.min(1, Math.max(0, factor)) : 1;
        const duration = Number.isFinite(rampSeconds) && rampSeconds > 0 ? rampSeconds : 0;
        if (duration === 0) {
            if (this._ramping[position]) {
                this._ramping[position] = 0;
                this.rampingCount -= 1;
            }
            this._applyPower(position, target);
            this._flag(position);
            return true;
        }
        this._from[position] = this.power[position];
        this._to[position] = target;
        this._elapsed[position] = 0;
        this._duration[position] = duration;
        if (!this._ramping[position]) {
            this._ramping[position] = 1;
            this.rampingCount += 1;
        }
        return true;
    }

    /**
     * Advances the power ramps. Rooms whose power changed since the last
     * clearChanged() are flagged in `changed`.
     * @returns {number} number of flagged rooms
     */
    update(dt) {
        if (this.rampingCount === 0) return this.changedCount;
        const step = dt > 0 ? dt : 0;
        for (let r = 0; r < this.rooms.length; r += 1) {
            if (!this._ramping[r]) continue;
            this._elapsed[r] += step;
            const k = Math.min(1, this._elapsed[r] / this._duration[r]);
            this._applyPower(r, this._from[r] + (this._to[r] - this._from[r]) * k);
            this._flag(r);
            if (k >= 1) {
                this._ramping[r] = 0;
                this.rampingCount -= 1;
            }
        }
        return this.changedCount;
    }

    /** Clears the `changed` flags (after the consumers handled them). */
    clearChanged() {
        if (this.changedCount === 0) return;
        this.changed.fill(0);
        this.changedCount = 0;
    }

    _flag(position) {
        if (!this.changed[position]) {
            this.changed[position] = 1;
            this.changedCount += 1;
        }
    }

    _applyPower(position, value) {
        this.power[position] = value;
        const start = this.roomStart[position];
        const end = this.roomStart[position + 1];
        for (let i = start; i < end; i += 1) {
            const anchor = this.anchors[this.roomAnchors[i]];
            if (anchor) anchor.powerScale = value;
        }
        this.recomputeRoom(position);
    }

    /**
     * Current light of a room 0..1: mean of powerScale × (1 − dead) over its anchors
     * (04 §5.9). Rooms without anchors and unknown rooms return 0.
     */
    getRoomLight(roomId) {
        const position = this.indexById.get(roomId);
        if (position === undefined) return 0;
        const start = this.roomStart[position];
        const end = this.roomStart[position + 1];
        if (end === start) return 0;
        let sum = 0;
        for (let i = start; i < end; i += 1) {
            const anchor = this.anchors[this.roomAnchors[i]];
            if (anchor && !anchor.dead) sum += anchor.powerScale ?? 1;
        }
        return sum / (end - start);
    }

    /** Area-weighted mean of the bounce field over all rooms (constant bakedIrradiance fallback). */
    meanField() {
        let weighted = 0;
        let total = 0;
        for (let r = 0; r < this.rooms.length; r += 1) {
            const area = roomArea(this.rooms[r]);
            weighted += area * this.field[r];
            total += area;
        }
        return total > 0 ? weighted / total : this.ambientFloor;
    }
}
