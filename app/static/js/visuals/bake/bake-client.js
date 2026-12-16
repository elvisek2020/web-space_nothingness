// Bake client (04 §6.3): sends the static station meshes room by room to the
// bake worker and writes the result into their `bakedIrradiance` attribute.
// Without a worker (no Worker, load or CSP failure, no answer in time) the same
// pure functions run on the main thread in batches of 4 000 vertices with a
// setTimeout(0) between the batches. One client (and one worker) per session.
//
// Also: the constant fill of the bake-off modes (test mode, degraded legacy
// world, before the bake finishes): per vertex the room bounce of the room the
// surface faces (04 §6.3 "ambientFloor + 0.22 · avgE(R)").
import { BAKED_ATTRIBUTE, ensureBakedAttribute } from "./baked-material.js";
import { BAKE_DEFAULTS, bakeField2D, bakeVerticesInto, createBakeContext, serializeOccupancy } from "./bake-core.js";
import { fromWalkGrid, OccupancyGrid } from "./occupancy.js";

/** Longest wait for the worker's first answer before the bake falls back to the main thread. */
export const WORKER_START_TIMEOUT_MS = 5000;
/**
 * CORR-9: overall watchdog of a worker bake after the sector was acknowledged: the worker
 * must answer at least every max(WORKER_WATCHDOG_MIN_MS, jobs × WORKER_WATCHDOG_PER_JOB_MS)
 * (restarted by every message), else the task fails over to the main thread instead of
 * leaving the loading screen waiting forever.
 */
export const WORKER_WATCHDOG_MIN_MS = 10000;
export const WORKER_WATCHDOG_PER_JOB_MS = 500;

const VERSION_QUERY = (() => {
    try {
        return new URL(import.meta.url).search;
    } catch {
        return "";
    }
})();

/** Module worker from 'self' (CSP script-src 'self' covers worker-src, like the texture worker). */
export function defaultBakeWorkerFactory() {
    if (typeof globalThis.Worker !== "function") return null;
    return new globalThis.Worker(new URL(`./bake-worker.js${VERSION_QUERY}`, import.meta.url), { type: "module" });
}

function now() {
    return globalThis.performance?.now?.() ?? Date.now();
}

function defaultYield() {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

/** True when a mesh draws with a baked surface material (04 §6.4). */
export function hasBakedMaterial(mesh) {
    if (!mesh?.isMesh || !mesh.material) return false;
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    return list.some((material) => Boolean(material?.userData?.bakedPatch));
}

function isIdentity(e) {
    return e[0] === 1 && e[1] === 0 && e[2] === 0 && e[3] === 0
        && e[4] === 0 && e[5] === 1 && e[6] === 0 && e[7] === 0
        && e[8] === 0 && e[9] === 0 && e[10] === 1 && e[11] === 0
        && e[12] === 0 && e[13] === 0 && e[14] === 0 && e[15] === 1;
}

/** Inverse transpose of the upper 3 × 3 of a column-major 4 × 4 matrix (normal matrix). */
function normalMatrixOf(e) {
    const a = e[0];
    const b = e[4];
    const c = e[8];
    const d = e[1];
    const f = e[5];
    const g = e[9];
    const h = e[2];
    const i = e[6];
    const j = e[10];
    const c00 = f * j - g * i;
    const c01 = -(d * j - g * h);
    const c02 = d * i - f * h;
    const det = a * c00 + b * c01 + c * c02;
    const inv = det !== 0 ? 1 / det : 0;
    // Row-major 3 × 3 of (M⁻¹)ᵀ = cofactor matrix / det.
    return [
        c00 * inv, c01 * inv, c02 * inv,
        -(b * j - c * i) * inv, (a * j - c * h) * inv, -(a * i - b * h) * inv,
        (b * g - c * f) * inv, -(a * g - c * d) * inv, (a * f - b * d) * inv,
    ];
}

function read(attribute, i, k) {
    if (attribute.isInterleavedBufferAttribute) {
        return k === 0 ? attribute.getX(i) : k === 1 ? attribute.getY(i) : attribute.getZ(i);
    }
    return attribute.array[i * attribute.itemSize + k];
}

/**
 * Copies the vertices of a mesh in world space (positions and unit normals) into
 * `positions` / `normals` from vertex `offset` on.
 * @returns {number} vertex count
 */
export function readWorldVertices(mesh, positions, normals, offset = 0) {
    const geometry = mesh.geometry;
    const position = geometry?.attributes?.position;
    if (!position) return 0;
    const normal = geometry.attributes.normal ?? null;
    const count = position.count;
    mesh.updateWorldMatrix?.(true, false);
    const e = mesh.matrixWorld?.elements ?? null;
    const identity = !e || isIdentity(e);
    const base = offset * 3;
    if (identity && !position.isInterleavedBufferAttribute && position.itemSize === 3
        && (!normal || (!normal.isInterleavedBufferAttribute && normal.itemSize === 3))) {
        positions.set(position.array.subarray(0, count * 3), base);
        if (normal) normals.set(normal.array.subarray(0, count * 3), base);
        else for (let i = 0; i < count; i += 1) normals.set([0, 1, 0], base + i * 3);
        return count;
    }
    const n = identity ? null : normalMatrixOf(e);
    for (let i = 0; i < count; i += 1) {
        const o = base + i * 3;
        const x = read(position, i, 0);
        const y = read(position, i, 1);
        const z = read(position, i, 2);
        let nx = normal ? read(normal, i, 0) : 0;
        let ny = normal ? read(normal, i, 1) : 1;
        let nz = normal ? read(normal, i, 2) : 0;
        if (identity) {
            positions[o] = x;
            positions[o + 1] = y;
            positions[o + 2] = z;
        } else {
            positions[o] = e[0] * x + e[4] * y + e[8] * z + e[12];
            positions[o + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
            positions[o + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
            const tx = n[0] * nx + n[1] * ny + n[2] * nz;
            const ty = n[3] * nx + n[4] * ny + n[5] * nz;
            const tz = n[6] * nx + n[7] * ny + n[8] * nz;
            const length = Math.hypot(tx, ty, tz) || 1;
            nx = tx / length;
            ny = ty / length;
            nz = tz / length;
        }
        normals[o] = nx;
        normals[o + 1] = ny;
        normals[o + 2] = nz;
    }
    return count;
}

/**
 * Writes linear RGB irradiance (3 floats per vertex from `offset`) into the mesh's
 * `bakedIrradiance` attribute, reusing its array when the size matches.
 */
export function writeIrradiance(mesh, irradiance, offset = 0) {
    const geometry = mesh.geometry;
    const count = geometry?.attributes?.position?.count ?? 0;
    if (!count) return false;
    let attribute = geometry.attributes[BAKED_ATTRIBUTE];
    if (!attribute || attribute.count !== count || attribute.itemSize !== 3 || attribute.isInterleavedBufferAttribute) {
        attribute = ensureBakedAttribute(geometry, 0, { force: true });
    }
    attribute.array.set(irradiance.subarray(offset * 3, (offset + count) * 3));
    attribute.needsUpdate = true;
    geometry.userData.bakedFallback = false;
    geometry.userData.baked = true;
    return true;
}

/**
 * Constant fill of the bake-off modes: every vertex gets `valueAt(x, z)` of the
 * point p + N_xz · 0.3 (the room the surface faces), or `fallback(mesh)` when the
 * value is negative. Instanced meshes get the fallback for every vertex.
 * @param {THREE.Mesh[]} meshes
 * @param {(x: number, z: number) => number} valueAt grey irradiance, < 0 = unknown
 * @param {(mesh: THREE.Mesh) => number} fallback
 * @param {{ force?: boolean, normalOffset?: number }} [options] force = overwrite existing values
 * @returns {{ meshes: number, vertices: number }}
 */
export function fillConstantIrradiance(meshes, valueAt, fallback, options = {}) {
    const force = Boolean(options.force);
    const offset = options.normalOffset ?? BAKE_DEFAULTS.normalOffset;
    let filled = 0;
    let vertices = 0;
    let scratchPositions = new Float32Array(0);
    let scratchNormals = new Float32Array(0);
    for (const mesh of meshes) {
        const geometry = mesh?.geometry;
        const count = geometry?.attributes?.position?.count ?? 0;
        if (!count) continue;
        if (!force && geometry.attributes[BAKED_ATTRIBUTE]) continue;
        const fallbackValue = fallback(mesh);
        if (mesh.isInstancedMesh) {
            ensureBakedAttribute(geometry, fallbackValue, { force: true });
            filled += 1;
            vertices += count;
            continue;
        }
        if (scratchPositions.length < count * 3) {
            scratchPositions = new Float32Array(count * 3);
            scratchNormals = new Float32Array(count * 3);
        }
        readWorldVertices(mesh, scratchPositions, scratchNormals, 0);
        const attribute = ensureBakedAttribute(geometry, fallbackValue, { force: true });
        const array = attribute.array;
        for (let i = 0; i < count; i += 1) {
            const p = i * 3;
            const value = valueAt(scratchPositions[p] + scratchNormals[p] * offset, scratchPositions[p + 2] + scratchNormals[p + 2] * offset);
            const v = value >= 0 ? value : fallbackValue;
            array[p] = v;
            array[p + 1] = v;
            array[p + 2] = v;
        }
        attribute.needsUpdate = true;
        filled += 1;
        vertices += count;
    }
    return { meshes: filled, vertices };
}

/** Number of instances of a dressing entry (instanceCenters: xyz per instance), 0 without. */
function instanceCountOf(entry) {
    const centers = entry?.instanceCenters;
    return entry?.instanceOf && centers ? Math.floor(centers.length / 3) : 0;
}

/**
 * Groups bake entries by room into jobs (vertex offsets per mesh). A dressing entry
 * may carry `instanceOf` (Int32Array per vertex, −1 = per-vertex visibility) and
 * `instanceCenters` (world xyz per instance, 04 §6.2): its instance indices are
 * shifted by the instances of the job's earlier entries.
 */
function groupJobs(entries) {
    const byRoom = new Map();
    for (const entry of entries) {
        const count = entry?.mesh?.geometry?.attributes?.position?.count ?? 0;
        if (!count) continue;
        const room = Number.isInteger(entry.room) ? entry.room : -1;
        let job = byRoom.get(room);
        if (!job) {
            job = { id: byRoom.size, room, meshes: [], count: 0, instances: 0 };
            byRoom.set(room, job);
        }
        const instances = instanceCountOf(entry);
        job.meshes.push({
            mesh: entry.mesh,
            offset: job.count,
            count,
            instanceOf: instances > 0 ? entry.instanceOf : null,
            instanceCenters: instances > 0 ? entry.instanceCenters : null,
            instanceOffset: job.instances,
        });
        job.count += count;
        job.instances += instances;
    }
    return [...byRoom.values()];
}

/** World-space vertices of a job, plus the instance table when it has dressing entries. */
function gather(job) {
    const positions = new Float32Array(job.count * 3);
    const normals = new Float32Array(job.count * 3);
    for (const item of job.meshes) readWorldVertices(item.mesh, positions, normals, item.offset);
    if (!(job.instances > 0)) return { positions, normals, instanceOf: null, instanceCenters: null };
    const instanceOf = new Int32Array(job.count).fill(-1);
    const instanceCenters = new Float32Array(job.instances * 3);
    for (const item of job.meshes) {
        if (!item.instanceOf) continue;
        const local = Math.floor(item.instanceCenters.length / 3);
        instanceCenters.set(item.instanceCenters.subarray(0, local * 3), item.instanceOffset * 3);
        for (let i = 0; i < item.count; i += 1) {
            const value = item.instanceOf[i];
            if (value >= 0 && value < local) instanceOf[item.offset + i] = item.instanceOffset + value;
        }
    }
    return { positions, normals, instanceOf, instanceCenters };
}

let sectorIds = 0;

/** One bake of one sector (BakeClient.bakeSector). */
class BakeTask {
    constructor(client, input) {
        this.client = client;
        this.input = input;
        sectorIds += 1;
        this.sector = sectorIds;
        this.cancelled = false;
        this.mode = "pending";
        this.stats = {
            mode: "pending",
            ms: 0,
            cpuMs: 0,
            vertices: 0,
            meshes: 0,
            jobs: 0,
            fieldMs: 0,
            fieldCells: 0,
            worker: false,
            cancelled: false,
            error: null,
        };
        this._pending = null; // worker phase: { resolve, reject, remaining }
        this._jobs = groupJobs(input.entries ?? []);
        this.stats.jobs = this._jobs.length;
        this.stats.meshes = this._jobs.reduce((sum, job) => sum + job.meshes.length, 0);
        this.stats.vertices = this._jobs.reduce((sum, job) => sum + job.count, 0);
        this._doneVertices = 0;
        this.done = this._run();
    }

    cancel() {
        if (this.cancelled) return;
        this.cancelled = true;
        this.stats.cancelled = true;
        this.client._drop(this);
        if (this._pending) {
            const pending = this._pending;
            this._pending = null;
            pending.resolve();
        }
    }

    _occupancy() {
        const { occupancy, walkGrid } = this.input;
        if (occupancy instanceof OccupancyGrid) return occupancy;
        return fromWalkGrid(walkGrid);
    }

    _sectorData(grid) {
        return {
            grid,
            fixtures: this.input.fixtures,
            rooms: this.input.rooms,
            ambientFloor: this.input.ambientFloor,
            options: this.input.options ?? {},
        };
    }

    _progress(vertices) {
        this._doneVertices += vertices;
        const total = this.stats.vertices || 1;
        try {
            this.input.onProgress?.(Math.min(1, this._doneVertices / total));
        } catch (error) {
            console.warn("[ORION-9] bake progress callback failed", error);
        }
    }

    _field(field, ms) {
        this.stats.fieldMs = ms;
        let cells = 0;
        for (let k = 0; k < field.luma.length; k += 1) if (field.luma[k] >= 0) cells += 1;
        this.stats.fieldCells = cells;
        try {
            this.input.onField?.(field);
        } catch (error) {
            console.warn("[ORION-9] bake field callback failed", error);
        }
    }

    _apply(job, irradiance) {
        if (this.cancelled) return;
        for (const item of job.meshes) writeIrradiance(item.mesh, irradiance, item.offset);
        this._progress(job.count);
    }

    async _run() {
        const started = now();
        await Promise.resolve(); // let the caller keep the task before any callback runs
        const grid = this._occupancy();
        let worker = this.cancelled ? null : this.client._ensureWorker();
        if (worker) {
            try {
                await this._runWorker(worker, grid);
                this.mode = "worker";
            } catch (error) {
                if (!this.cancelled) {
                    console.warn("[ORION-9] bake worker failed, baking on the main thread", error);
                    this.client._markBroken(error);
                }
                worker = null;
                this._doneVertices = 0;
            }
        }
        if (!worker && !this.cancelled) {
            await this._runMain(grid);
            this.mode = "main";
        }
        this.stats.mode = this.cancelled ? "cancelled" : this.mode;
        this.stats.worker = this.mode === "worker";
        this.stats.ms = now() - started;
        this.client._finish(this);
        return this.stats;
    }

    _runWorker(worker, grid) {
        return new Promise((resolve, reject) => {
            const jobs = this._jobs;
            let acknowledged = false;
            let settled = false;
            const timer = setTimeout(() => {
                if (!acknowledged) fail(new Error("bake worker did not answer"));
            }, this.client.startTimeoutMs);
            // CORR-9: restarted by every message once the worker acknowledged the sector.
            const watchdogMs = Math.max(this.client.watchdogMinMs, jobs.length * this.client.watchdogPerJobMs);
            let watchdog = null;
            const arm = () => {
                clearTimeout(watchdog);
                watchdog = setTimeout(() => fail(new Error(`bake worker stalled (no answer for ${watchdogMs} ms)`)), watchdogMs);
            };
            const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearTimeout(watchdog);
                this._pending = null;
                resolve();
            };
            const fail = (error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearTimeout(watchdog);
                this._pending = null;
                this.client._drop(this);
                reject(error);
            };
            let remaining = jobs.length + 1; // + field
            this._pending = {
                resolve: finish,
                reject: fail,
                onMessage: (data) => {
                    if (settled) return;
                    if (data.type === "sector") {
                        acknowledged = true;
                        arm();
                        return;
                    }
                    if (acknowledged) arm();
                    if (data.type === "error") {
                        fail(new Error(data.error || "bake worker error"));
                        return;
                    }
                    if (data.type === "field") {
                        this._field(data.field, data.ms ?? 0);
                        this.stats.cpuMs += data.ms ?? 0;
                    } else if (data.type === "bake") {
                        const job = jobs[data.id];
                        if (job) this._apply(job, data.irradiance);
                        this.stats.cpuMs += data.ms ?? 0;
                    } else {
                        return;
                    }
                    remaining -= 1;
                    if (remaining <= 0) finish();
                },
            };
            try {
                worker.postMessage({ type: "sector", sector: this.sector, ...this._sectorData(serializeOccupancy(grid)) });
                worker.postMessage({ type: "field", sector: this.sector, id: -1 });
                for (const job of jobs) {
                    const { positions, normals, instanceOf, instanceCenters } = gather(job);
                    const transfer = [positions.buffer, normals.buffer];
                    if (instanceOf) transfer.push(instanceOf.buffer, instanceCenters.buffer);
                    worker.postMessage(
                        {
                            type: "bake",
                            sector: this.sector,
                            id: job.id,
                            positions,
                            normals,
                            fallbackRoom: job.room,
                            instanceOf,
                            instanceCenters,
                        },
                        transfer,
                    );
                }
            } catch (error) {
                fail(error);
            }
        });
    }

    async _runMain(grid) {
        const context = createBakeContext(this._sectorData(grid));
        const fieldStarted = now();
        const field = bakeField2D(context);
        const fieldMs = now() - fieldStarted;
        this.stats.cpuMs += fieldMs;
        if (this.cancelled) return;
        this._field(field, fieldMs);
        const batch = Math.max(1, this.client.batchVertices);
        for (const job of this._jobs) {
            if (this.cancelled) return;
            const data = gather(job);
            const out = new Float32Array(job.count * 3);
            const input = {
                positions: data.positions,
                normals: data.normals,
                fallbackRoom: job.room,
                instanceOf: data.instanceOf,
                instanceCenters: data.instanceCenters,
            };
            for (let start = 0; start < job.count; start += batch) {
                const t0 = now();
                bakeVerticesInto(context, input, out, start, Math.min(job.count, start + batch));
                this.stats.cpuMs += now() - t0;
                await this.client.yieldToMain();
                if (this.cancelled) return;
            }
            this._apply(job, out);
        }
    }

    _onMessage(data) {
        this._pending?.onMessage(data);
    }

    _onWorkerError(error) {
        this._pending?.reject(error);
    }
}

/**
 * Session bake client (04 §6.3). The worker starts with the first bake.
 * @param {{ workerFactory?: () => Worker|null, batchVertices?: number,
 *           yieldToMain?: () => Promise<void>, startTimeoutMs?: number,
 *           watchdogMinMs?: number, watchdogPerJobMs?: number }} [options]
 */
export class BakeClient {
    constructor(options = {}) {
        this.workerFactory = options.workerFactory === undefined ? defaultBakeWorkerFactory : options.workerFactory;
        this.batchVertices = options.batchVertices ?? BAKE_DEFAULTS.batchVertices;
        this.yieldToMain = options.yieldToMain ?? defaultYield;
        this.startTimeoutMs = options.startTimeoutMs ?? WORKER_START_TIMEOUT_MS;
        this.watchdogMinMs = options.watchdogMinMs ?? WORKER_WATCHDOG_MIN_MS;
        this.watchdogPerJobMs = options.watchdogPerJobMs ?? WORKER_WATCHDOG_PER_JOB_MS;
        this.worker = null;
        this.workerBroken = false;
        this.workerError = null;
        this.tasks = new Map();
        this.bakes = 0;
        this.workerBakes = 0;
        this.mainThreadBakes = 0;
        this.lastStats = null;
        this.disposed = false;
    }

    /**
     * Bakes one sector. entries = the static meshes with their fallback Room.index; a
     * dressing entry may add `instanceOf` (Int32Array per vertex, −1 = per vertex) and
     * `instanceCenters` (world xyz per instance): visibility from the instance centre.
     * @param {{ walkGrid?: object, occupancy?: OccupancyGrid, fixtures: Float32Array, rooms: Float32Array,
     *           ambientFloor: number, options?: object,
     *           entries: { mesh: THREE.Mesh, room: number, instanceOf?: Int32Array, instanceCenters?: Float32Array }[],
     *           onField?: (field: object) => void, onProgress?: (ratio: number) => void }} input
     * @returns {{ sector: number, done: Promise<object>, stats: object, cancel(): void }}
     */
    bakeSector(input) {
        if (this.disposed) throw new Error("BakeClient is disposed");
        const task = new BakeTask(this, input);
        this.tasks.set(task.sector, task);
        this.bakes += 1;
        return task;
    }

    /**
     * Starts the module worker ahead of the first bake (production menu), so loading
     * the worker modules is not part of the first sector's loading screen.
     * @returns {boolean} true when a worker runs
     */
    prestart() {
        if (this.disposed) return false;
        return Boolean(this._ensureWorker());
    }

    _ensureWorker() {
        if (this.worker) return this.worker;
        if (this.workerBroken || !this.workerFactory) return null;
        let worker = null;
        try {
            worker = this.workerFactory();
        } catch (error) {
            this._markBroken(error);
            return null;
        }
        if (!worker) {
            this.workerBroken = true;
            return null;
        }
        worker.onmessage = (event) => {
            const data = event.data || {};
            this.tasks.get(data.sector)?._onMessage(data);
        };
        worker.onerror = (event) => {
            event?.preventDefault?.();
            const error = new Error(event?.message || "bake worker error");
            // A worker that fails while idle (e.g. its modules did not load after prestart)
            // is dropped at once, so the next bake goes to the main thread without waiting.
            if (this.tasks.size === 0) {
                console.warn("[ORION-9] bake worker failed, baking on the main thread", error);
                this._markBroken(error);
                return;
            }
            for (const task of [...this.tasks.values()]) task._onWorkerError(error);
        };
        this.worker = worker;
        return worker;
    }

    _markBroken(error) {
        this.workerBroken = true;
        this.workerError = String(error?.message || error || "unknown");
        try {
            this.worker?.terminate?.();
        } catch {
            // ignore
        }
        this.worker = null;
    }

    _drop(task) {
        this.tasks.delete(task.sector);
        try {
            this.worker?.postMessage({ type: "drop", sector: task.sector });
        } catch {
            // ignore
        }
    }

    _finish(task) {
        if (this.tasks.get(task.sector) === task) this.tasks.delete(task.sector);
        if (!task.cancelled) {
            if (task.mode === "worker") this.workerBakes += 1;
            else this.mainThreadBakes += 1;
            this.lastStats = { ...task.stats };
            // The worker keeps no sector between bakes.
            try {
                this.worker?.postMessage({ type: "drop", sector: task.sector });
            } catch {
                // ignore
            }
        }
    }

    getStats() {
        return {
            worker: Boolean(this.worker),
            workerBroken: this.workerBroken,
            workerError: this.workerError,
            bakes: this.bakes,
            workerBakes: this.workerBakes,
            mainThreadBakes: this.mainThreadBakes,
            active: this.tasks.size,
            last: this.lastStats,
        };
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        for (const task of [...this.tasks.values()]) task.cancel();
        try {
            this.worker?.terminate?.();
        } catch {
            // ignore
        }
        this.worker = null;
    }
}
