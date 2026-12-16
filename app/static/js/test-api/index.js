// [INT] Test API window.__game (05 §3.8). main.js loads this module with a
// dynamic import() only in test mode, so production never downloads it (or the
// part files). Each stream fills only its own factory; nobody but INT edits this file.
import { aiApi } from "./ai.js";
import { coreApi } from "./core.js";
import { perfApi } from "./perf.js";
import { visualsApi } from "./visuals.js";
import { worldApi } from "./world.js";

/** [name, factory(ctx)] in merge order; owners: core INT, world B, ai C, perf A, visuals D. */
export const TEST_API_PARTS = Object.freeze([
    ["core", coreApi],
    ["world", worldApi],
    ["ai", aiApi],
    ["perf", perfApi],
    ["visuals", visualsApi],
]);

/**
 * Merges the part objects; a key defined by two parts is an error (a silent
 * override would hide one stream's method behind another's).
 * @param {Array<[string, object]>} parts
 * @returns {object}
 */
export function mergeTestApis(parts) {
    const api = {};
    const owners = {};
    parts.forEach(([name, part]) => {
        Object.keys(part).forEach((key) => {
            if (Object.prototype.hasOwnProperty.call(api, key)) {
                throw new Error(`Test API key "${key}" is defined by both "${owners[key]}" and "${name}"`);
            }
            api[key] = part[key];
            owners[key] = name;
        });
    });
    return api;
}

/** Builds the merged API; factories read ctx only when a method is called. */
export function createTestApi(ctx) {
    return mergeTestApis(TEST_API_PARTS.map(([name, factory]) => [name, factory(ctx)]));
}

export function exposeTestApi(ctx) {
    if (!ctx.flags.test) return;
    window.__game = createTestApi(ctx);
}
