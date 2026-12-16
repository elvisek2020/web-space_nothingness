// [INT] Provider slots (05 §3.4): the integration points of the four streams.
// createProviders() returns empty slots plus INT's own warmup specimens; the stream
// installs (main.js) fill them before the first sector. A required slot that no
// install filled throws a clear error when the game first needs it.
import { createPickupWarmupSpecimen } from "../pickups.js";
import { createSystemWarmupSpecimen } from "../systems.js";

/**
 * @typedef {object} LevelSystem      Partial<GameSystem> + dispose (05 §3.4)
 * @property {string} [id]
 * @property {number} [order]
 * @property {boolean} [realFrameOnly]
 * @property {(dt: number, t: number, frame: object) => void} [update]
 * @property {() => void} dispose
 *
 * @typedef {object} LevelSystemFactory
 * @property {string} id
 * @property {number} order
 * @property {(ctx: object, level: object) => LevelSystem|null} create
 *
 * @typedef {object} PrewarmReport    05 §4.6
 * @property {number} ms
 * @property {number} programsBefore
 * @property {number} programsAfter
 * @property {number} specimens
 * @property {boolean} postPasses
 * @property {boolean} shadows
 *
 * @typedef {object} Providers
 * @property {(ctx: object, config: object, seed: number) => object} world                 [B] WorldData (05 §4.1)
 * @property {(ctx: object, world: object) => LevelSystem|null} minimap                   [B]
 * @property {(ctx: object, world: object, config: object, callbacks: object) => object} enemies   [C] EnemyManagerLike (05 §4.7)
 * @property {(ctx: object, world: object, config: object) => LevelSystem} lighting        [D] order 250
 * @property {(ctx: object) => LevelSystem|null} flashlight                                [D]
 * @property {(ctx: object) => object} lightPool                                           [A] LightPool (05 §4.4), once per renderer
 * @property {(ctx: object, level: object, onProgress: (ratio: number) => void) => Promise<PrewarmReport>} prewarm   [A]
 * @property {(pipeline: object, profile: object) => void} postChain                       [D] passes after the RenderPass (render/pipeline.js#_createComposer)
 * @property {Array<(ctx: object) => object>} warmupSpecimens                              [A collects; INT, B, C, D add]
 * @property {LevelSystemFactory[]} levelSystems                                           [any stream]
 * @property {Array<(ctx: object) => void|Promise<void>>} contextRestoreHooks              [any stream; CORR-8, PERF-5]
 *   Called one after another (awaited) after "webglcontextrestored", before the session warm-up
 *   and the sector prewarm (game/context-loss.js). Register with
 *   `(ctx.providers.contextRestoreHooks ??= []).push(fn)`.
 */

/** Slots a stream install must fill (05 §5.2); the optional ones default to "no system". */
export const REQUIRED_SLOTS = Object.freeze(["world", "enemies", "lighting", "lightPool", "prewarm", "postChain"]);

function missing(slot) {
    const provider = () => {
        throw new Error(`[ORION-9] provider slot "${slot}" was not installed (game/providers.js, main.js)`);
    };
    provider.missing = true;
    return provider;
}

/** INT's sector objects that appear only during play (01 §4.3): every pickup kind, turret, escape module. */
function intSpecimenFactories() {
    const pickups = () => createPickupWarmupSpecimen();
    pickups.specimenName = "int-pickups";
    const systems = () => createSystemWarmupSpecimen();
    systems.specimenName = "int-systems";
    return [pickups, systems];
}

export function createProviders() {
    const providers = {
        minimap: () => null,
        flashlight: () => null,
        warmupSpecimens: intSpecimenFactories(),
        levelSystems: [],
        contextRestoreHooks: [],
    };
    REQUIRED_SLOTS.forEach((slot) => {
        providers[slot] = missing(slot);
    });
    return providers;
}

function cloneProviders(providers) {
    return {
        ...providers,
        warmupSpecimens: [...providers.warmupSpecimens],
        levelSystems: [...providers.levelSystems],
        contextRestoreHooks: [...(providers.contextRestoreHooks ?? [])],
    };
}

/**
 * Runs the stream installers one after another; each may `await import()` its modules.
 * A failing installer is logged and its partial changes to ctx.providers are rolled back,
 * so the other streams stay consistent; the game then reports the slot it lacks.
 * @param {object} ctx GameContext
 * @param {Array<[string, (ctx: object) => Promise<void>|void]>} installers
 * @returns {Promise<string[]>} names of the installers that failed
 */
export async function installStreams(ctx, installers) {
    const failed = [];
    for (const [name, install] of installers) {
        const before = cloneProviders(ctx.providers);
        try {
            await install(ctx);
        } catch (error) {
            ctx.providers = before;
            failed.push(name);
            console.error(`[ORION-9] stream install "${name}" failed`, error);
        }
    }
    return failed;
}
