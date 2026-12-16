// Spatial hash for agents (4 m cells), rebuilt every frame into preallocated
// typed arrays (doc 03, 6.1 and 16.3). Pure module.

import { AGENT_HASH_CELL } from "./defaults.js";

function nextPowerOfTwo(value) {
    let size = 1;
    while (size < value) size <<= 1;
    return size;
}

export class AgentHash {
    /**
     * @param {{ cellSize?: number, capacity?: number, tableSize?: number }} [options]
     */
    constructor(options = {}) {
        this.cellSize = options.cellSize ?? AGENT_HASH_CELL;
        this.tableSize = nextPowerOfTwo(options.tableSize ?? 1024);
        this.mask = this.tableSize - 1;
        this.head = new Int32Array(this.tableSize).fill(-1);
        this._allocate(options.capacity ?? 128);
        this.count = 0;
        this._input = { x: 0, z: 0, range: 0 };
    }

    _allocate(capacity) {
        const old = this.capacity ?? 0;
        const next = new Int32Array(capacity);
        const ids = new Int32Array(capacity);
        const cellX = new Int32Array(capacity);
        const cellZ = new Int32Array(capacity);
        const xs = new Float32Array(capacity);
        const zs = new Float32Array(capacity);
        if (old > 0) {
            next.set(this.next);
            ids.set(this.ids);
            cellX.set(this.cellX);
            cellZ.set(this.cellZ);
            xs.set(this.xs);
            zs.set(this.zs);
        }
        this.capacity = capacity;
        this.next = next;
        this.ids = ids;
        this.cellX = cellX;
        this.cellZ = cellZ;
        this.xs = xs;
        this.zs = zs;
    }

    _bucket(cx, cz) {
        return (Math.imul(cx, 73856093) ^ Math.imul(cz, 19349663)) & this.mask;
    }

    /** Starts a rebuild (clears all entries). */
    begin() {
        this.head.fill(-1);
        this.count = 0;
    }

    /** Adds an agent (id = caller's index, e.g. into the enemies array). */
    insert(id, x, z) {
        if (this.count === this.capacity) this._allocate(this.capacity * 2);
        const slot = this.count;
        this.count += 1;
        const cx = Math.floor(x / this.cellSize);
        const cz = Math.floor(z / this.cellSize);
        const bucket = this._bucket(cx, cz);
        this.ids[slot] = id;
        this.xs[slot] = x;
        this.zs[slot] = z;
        this.cellX[slot] = cx;
        this.cellZ[slot] = cz;
        this.next[slot] = this.head[bucket];
        this.head[bucket] = slot;
        return slot;
    }

    /** Convenience rebuild from typed or plain arrays of positions (id = index). */
    rebuild(xs, zs, count = xs.length) {
        this.begin();
        for (let index = 0; index < count; index += 1) this.insert(index, xs[index], zs[index]);
        return this;
    }

    /**
     * Ids of agents with distance ≤ radius from (x, z), written into `out`
     * (array or Int32Array; stops when a typed array is full). Returns the count.
     * excludeId skips one agent (the asking agent itself).
     */
    query(x, z, radius, out, excludeId = -1) {
        const input = this._input;
        input.x = x;
        input.z = z;
        input.range = radius;
        return this.queryFrom(input, out, excludeId);
    }

    /**
     * query() with the centre and radius in an object { x, z, range } (PERF-4: per-frame
     * callers reuse one object, so no number crosses a call boundary).
     */
    queryFrom(input, out, excludeId = -1) {
        const x = input.x;
        const z = input.z;
        const radius = input.range;
        const cs = this.cellSize;
        const x0 = Math.floor((x - radius) / cs);
        const x1 = Math.floor((x + radius) / cs);
        const z0 = Math.floor((z - radius) / cs);
        const z1 = Math.floor((z + radius) / cs);
        const limit = ArrayBuffer.isView(out) ? out.length : Infinity;
        const r2 = radius * radius;
        let found = 0;
        if ((x1 - x0 + 1) * (z1 - z0 + 1) > this.count) {
            // Huge radius: a linear scan is cheaper than visiting empty cells.
            for (let slot = 0; slot < this.count; slot += 1) {
                const id = this.ids[slot];
                if (id === excludeId) continue;
                const dx = this.xs[slot] - x;
                const dz = this.zs[slot] - z;
                if (dx * dx + dz * dz > r2) continue;
                if (found >= limit) return found;
                out[found] = id;
                found += 1;
            }
            return found;
        }
        for (let cz = z0; cz <= z1; cz += 1) {
            for (let cx = x0; cx <= x1; cx += 1) {
                for (let slot = this.head[this._bucket(cx, cz)]; slot !== -1; slot = this.next[slot]) {
                    if (this.cellX[slot] !== cx || this.cellZ[slot] !== cz) continue;
                    const id = this.ids[slot];
                    if (id === excludeId) continue;
                    const dx = this.xs[slot] - x;
                    const dz = this.zs[slot] - z;
                    if (dx * dx + dz * dz > r2) continue;
                    if (found >= limit) return found;
                    out[found] = id;
                    found += 1;
                }
            }
        }
        return found;
    }
}
