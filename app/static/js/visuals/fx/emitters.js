// [D] Ambient emitters of the dressing (04 §10.6): steam leaks on pipes and sparking
// junction boxes. Only the nearest LOOK.emitters within 25 m run; the active set is
// recomputed twice a second. Pure (no `three`): the effects facade passes a sink with
// steam(...) and sparks(...) callbacks, Vitest drives it with a fake sink.
//
// Fixed typed arrays, no allocation after setCandidates().

export const EMITTER_RULES = Object.freeze({
    range: 25,
    reselectSeconds: 0.5,
    steamRate: 6, // particles per second
    sparkInterval: Object.freeze([3, 9]), // seconds between bursts (rng)
    maxCandidates: 256,
});

const STEAM = 0;
const SPARKS = 1;

export class Emitters {
    /**
     * @param {{ capacity: number, sink: { steam(x, y, z, dx, dy, dz): void, sparks(x, y, z, dx, dy, dz): void },
     *           random?: () => number }} options
     */
    constructor({ capacity, sink, random = Math.random }) {
        this.capacity = Math.max(0, Math.floor(capacity));
        this.sink = sink;
        this.random = random;
        const max = EMITTER_RULES.maxCandidates;
        this.kind = new Uint8Array(max);
        this.position = new Float32Array(max * 3);
        this.direction = new Float32Array(max * 3);
        this.timer = new Float32Array(max);
        this.count = 0;
        this.active = new Int32Array(Math.max(1, this.capacity));
        this.activeCount = 0;
        this._distance = new Float32Array(Math.max(1, this.capacity));
        this._reselect = 0;
        this.emitted = { steam: 0, sparks: 0 };
    }

    /**
     * @param {Array<{ kind: "steam"|"sparks", x: number, y: number, z: number, dx: number, dy: number, dz: number }>} list
     */
    setCandidates(list) {
        this.count = 0;
        this.activeCount = 0;
        this._reselect = 0;
        for (const item of list ?? []) {
            if (this.count >= EMITTER_RULES.maxCandidates) break;
            const index = this.count;
            this.kind[index] = item.kind === "sparks" ? SPARKS : STEAM;
            this.position[index * 3] = item.x;
            this.position[index * 3 + 1] = item.y;
            this.position[index * 3 + 2] = item.z;
            this.direction[index * 3] = item.dx ?? 0;
            this.direction[index * 3 + 1] = item.dy ?? 0;
            this.direction[index * 3 + 2] = item.dz ?? 0;
            this.timer[index] = this._nextSpark() * this.random();
            this.count += 1;
        }
        return this.count;
    }

    _nextSpark() {
        const interval = EMITTER_RULES.sparkInterval;
        return interval[0] + (interval[1] - interval[0]) * this.random();
    }

    _select(cameraX, cameraZ) {
        const range2 = EMITTER_RULES.range * EMITTER_RULES.range;
        let found = 0;
        for (let index = 0; index < this.count; index += 1) {
            const dx = this.position[index * 3] - cameraX;
            const dz = this.position[index * 3 + 2] - cameraZ;
            const distance = dx * dx + dz * dz;
            if (distance > range2) continue;
            if (found < this.capacity) {
                this.active[found] = index;
                this._distance[found] = distance;
                found += 1;
                continue;
            }
            let worst = 0;
            for (let k = 1; k < found; k += 1) if (this._distance[k] > this._distance[worst]) worst = k;
            if (distance < this._distance[worst]) {
                this.active[worst] = index;
                this._distance[worst] = distance;
            }
        }
        this.activeCount = found;
    }

    update(dt, cameraX, cameraZ) {
        if (this.capacity === 0 || this.count === 0 || !(dt > 0)) return;
        this._reselect -= dt;
        if (this._reselect <= 0) {
            this._reselect = EMITTER_RULES.reselectSeconds;
            this._select(cameraX, cameraZ);
        }
        for (let k = 0; k < this.activeCount; k += 1) {
            const index = this.active[k];
            const p = index * 3;
            if (this.kind[index] === STEAM) {
                this.timer[index] += dt * EMITTER_RULES.steamRate;
                while (this.timer[index] >= 1) {
                    this.timer[index] -= 1;
                    this.emitted.steam += 1;
                    this.sink.steam(this.position[p], this.position[p + 1], this.position[p + 2],
                        this.direction[p], this.direction[p + 1], this.direction[p + 2]);
                }
            } else {
                this.timer[index] -= dt;
                if (this.timer[index] <= 0) {
                    this.timer[index] = this._nextSpark();
                    this.emitted.sparks += 1;
                    this.sink.sparks(this.position[p], this.position[p + 1], this.position[p + 2],
                        this.direction[p], this.direction[p + 1], this.direction[p + 2]);
                }
            }
        }
    }

    clear() {
        this.count = 0;
        this.activeCount = 0;
    }
}
