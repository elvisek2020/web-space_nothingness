// Module worker of the bake (04 §6.3): bakes the per-vertex bounce light and the
// 2D bounce field off the main thread. Imports only the pure bake modules (import
// maps do not apply inside workers, 05 §4.1).
//
// Messages (in order of a sector):
//   { type: "sector", sector, grid, fixtures, rooms, ambientFloor, options? } → { type: "sector", sector, ok }
//   { type: "field", sector, id }                                             → { type: "field", sector, id, field, ms }
//   { type: "bake", sector, id, positions, normals, roomOf?, fallbackRoom?,
//     instanceOf?, instanceCenters? }                                         → { type: "bake", sector, id, irradiance, ms }
//   { type: "drop", sector }   drops the sector and its queued jobs (no answer)
// Failures answer { type: "error", sector, id, error }. Jobs run one per task so a
// "drop" overtakes the queued jobs of a cancelled sector. Buffers are transferred.

import { bakeField2D, bakeVertices, createBakeContext } from "./bake-core.js";

const scope = globalThis;

function now() {
    return scope.performance?.now?.() ?? Date.now();
}

/** Worker state: the current sector context (one at a time). */
export function createBakeWorkerState() {
    return { sector: null, context: null, dropped: new Set() };
}

/**
 * Handles one message synchronously (exported for tests).
 * @returns {{ message: object, transfer: ArrayBuffer[] } | null}
 */
export function handleBakeMessage(state, data) {
    const type = data?.type;
    if (type === "drop") {
        state.dropped.add(data.sector);
        if (state.sector === data.sector) {
            state.sector = null;
            state.context = null;
        }
        return null;
    }
    if (state.dropped.has(data?.sector)) return null;
    if (type === "sector") {
        state.context = createBakeContext(data);
        state.sector = data.sector;
        return { message: { type: "sector", sector: data.sector, ok: true }, transfer: [] };
    }
    if (state.sector !== data?.sector || !state.context) {
        return {
            message: { type: "error", sector: data?.sector, id: data?.id, error: "unknown sector" },
            transfer: [],
        };
    }
    if (type === "field") {
        const field = bakeField2D(state.context);
        return {
            message: { type: "field", sector: data.sector, id: data.id, field, ms: field.ms },
            transfer: [field.rgb.buffer, field.luma.buffer],
        };
    }
    if (type === "bake") {
        const started = now();
        const { irradiance } = bakeVertices({ ...data, context: state.context });
        return {
            message: { type: "bake", sector: data.sector, id: data.id, irradiance, ms: now() - started },
            transfer: [irradiance.buffer],
        };
    }
    return { message: { type: "error", sector: data?.sector, id: data?.id, error: `unknown message ${type}` }, transfer: [] };
}

if (typeof scope.WorkerGlobalScope !== "undefined" && scope instanceof scope.WorkerGlobalScope) {
    const state = createBakeWorkerState();
    const queue = [];
    let scheduled = false;
    // Yield between jobs through a MessageChannel: nested setTimeout(0) is clamped to
    // 4 ms, which would add ~0.4 s to a sector of ~100 jobs.
    let schedule = (fn) => setTimeout(fn, 0);
    if (typeof scope.MessageChannel === "function") {
        const channel = new scope.MessageChannel();
        let pending = null;
        channel.port1.onmessage = () => {
            const fn = pending;
            pending = null;
            fn?.();
        };
        schedule = (fn) => {
            pending = fn;
            channel.port2.postMessage(0);
        };
    }
    const pump = () => {
        scheduled = false;
        const data = queue.shift();
        if (data) {
            try {
                const answer = handleBakeMessage(state, data);
                if (answer) scope.postMessage(answer.message, answer.transfer);
            } catch (error) {
                scope.postMessage({ type: "error", sector: data.sector, id: data.id, error: String(error?.message || error) });
            }
        }
        if (queue.length && !scheduled) {
            scheduled = true;
            schedule(pump);
        }
    };
    scope.onmessage = (event) => {
        const data = event.data || {};
        if (data.type === "drop") {
            // Drop at once, including the jobs still queued for that sector.
            handleBakeMessage(state, data);
            for (let i = queue.length - 1; i >= 0; i -= 1) if (queue[i].sector === data.sector) queue.splice(i, 1);
            return;
        }
        queue.push(data);
        if (!scheduled) {
            scheduled = true;
            schedule(pump);
        }
    };
}
