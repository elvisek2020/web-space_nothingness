// [D] Ring allocator of fixed slots (04 §3.1, §10): pooled effects (decals, legacy
// burst handles) take a slot, give it back, and when every slot is taken the
// oldest one is overwritten. Pure (no `three`, no DOM): Vitest and workers.
//
// Every slot carries the sequence number of its allocation (0 = free), so the
// oldest live slot is the one with the smallest number. Eviction scans the slots
// (O(capacity), only when full); alloc and release are O(1). No allocation after
// construction.

export class RingAllocator {
    /** @param {number} capacity number of slots (≥ 1) */
    constructor(capacity) {
        const size = Math.max(1, Math.floor(Number(capacity) || 0));
        this.capacity = size;
        /** Allocation sequence number per slot; 0 = free. */
        this.sequence = new Float64Array(size);
        this._free = new Int32Array(size);
        this._freeCount = 0;
        this._counter = 0;
        /** Live slots. */
        this.count = 0;
        /** Slots overwritten because the ring was full (lifetime counter). */
        this.evictions = 0;
        /** Slot overwritten by the last alloc(), -1 when it took a free slot. */
        this.lastEvicted = -1;
        this.clear();
    }

    /**
     * Takes a free slot (lowest index first after clear()) or, when full, overwrites
     * the oldest live slot (`lastEvicted`).
     * @returns {number} slot index
     */
    alloc() {
        let index;
        if (this._freeCount > 0) {
            this._freeCount -= 1;
            index = this._free[this._freeCount];
            this.count += 1;
            this.lastEvicted = -1;
        } else {
            index = this.oldest();
            this.evictions += 1;
            this.lastEvicted = index;
        }
        this._counter += 1;
        this.sequence[index] = this._counter;
        return index;
    }

    /** Frees `index`. @returns {boolean} false when it was not live */
    release(index) {
        if (!(index >= 0 && index < this.capacity) || this.sequence[index] === 0) return false;
        this.sequence[index] = 0;
        this._free[this._freeCount] = index;
        this._freeCount += 1;
        this.count -= 1;
        return true;
    }

    /** True when `index` holds a live allocation. */
    isAlive(index) {
        return index >= 0 && index < this.capacity && this.sequence[index] !== 0;
    }

    /** Oldest live slot (smallest sequence number), -1 when empty. */
    oldest() {
        let best = -1;
        let bestSequence = Infinity;
        const sequence = this.sequence;
        for (let index = 0; index < this.capacity; index += 1) {
            const value = sequence[index];
            if (value !== 0 && value < bestSequence) {
                bestSequence = value;
                best = index;
            }
        }
        return best;
    }

    /** Frees every slot; the next allocations take 0, 1, 2 … */
    clear() {
        this.sequence.fill(0);
        for (let index = 0; index < this.capacity; index += 1) {
            this._free[index] = this.capacity - 1 - index;
        }
        this._freeCount = this.capacity;
        this.count = 0;
        this.lastEvicted = -1;
    }
}
