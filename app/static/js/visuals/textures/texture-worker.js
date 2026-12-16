// Module worker of the TextureLibrary v2 (04 §7.2): generates one PBR set per
// message off the main thread. Imports only the pure recipe modules (import
// maps do not apply inside workers, 05 §4.1).
//
// Request:  { id, recipe, size, ormSize, seed }
// Response: { id, recipe, size, ormSize, seed, albedo, normal, orm, emissive?, ms }
//           (Uint8ClampedArray buffers are transferred), or { id, recipe, error }.

import { generateRecipe } from "./recipes.js";

const scope = globalThis;

function now() {
    return scope.performance?.now?.() ?? Date.now();
}

export function handleTextureJob(job) {
    const started = now();
    const result = generateRecipe(job.recipe, { size: job.size, ormSize: job.ormSize, seed: job.seed });
    const message = {
        id: job.id,
        recipe: job.recipe,
        size: result.size,
        ormSize: result.ormSize,
        seed: result.seed,
        albedo: result.albedo,
        normal: result.normal,
        orm: result.orm,
        ms: now() - started,
    };
    const transfer = [result.albedo.buffer, result.normal.buffer, result.orm.buffer];
    if (result.emissive) {
        message.emissive = result.emissive;
        message.emissiveSize = result.emissiveSize;
        transfer.push(result.emissive.buffer);
    }
    return { message, transfer };
}

if (typeof scope.WorkerGlobalScope !== "undefined" && scope instanceof scope.WorkerGlobalScope) {
    scope.onmessage = (event) => {
        const job = event.data || {};
        try {
            const { message, transfer } = handleTextureJob(job);
            scope.postMessage(message, transfer);
        } catch (error) {
            scope.postMessage({ id: job.id, recipe: job.recipe, error: String(error?.message || error) });
        }
    };
}
