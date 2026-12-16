// [INT] Lost and restored WebGL context (CORR-8, PERF-5). Without a handler the game ran on
// blind while the context was lost (enemies kept attacking) and, after the browser restored
// it, every program compiled again during play. Here a loss pauses the game and locks
// "Pokračovat"; a restore runs the streams' restore hooks (providers.contextRestoreHooks,
// e.g. stream D's render targets and baked textures), then the session warm-up and the
// prewarm of the current sector, and only then unlocks "Pokračovat".
// Dependencies are injected (session.js wires the real ones), so the module has no import
// cycle with game/session.js and runs in Node with a fake canvas.

export const CONTEXT_RESTORED_HINT = "Grafika obnovena. Pokračuj kliknutím nebo klávesou Enter.";

function defaultWarn(message, error) {
    if (error === undefined) console.warn(message);
    else console.warn(message, error);
}

/**
 * @typedef {object} ContextLossDeps
 * @property {(ctx: object) => void} pause          pauses the run with the "context lost" text
 * @property {(text: string) => void} setHint       pause screen text (ui/screens.js#setPauseHint)
 * @property {Document|null} [document]             for the resume button and the pointer lock
 * @property {(message: string, error?: unknown) => void} [warn]
 */

function setResumeLocked(doc, locked) {
    const button = doc?.getElementById?.("resume-btn");
    if (!button) return;
    button.disabled = locked;
    if (locked) button.setAttribute?.("aria-busy", "true");
    else button.removeAttribute?.("aria-busy");
}

/**
 * Runs the restore steps in order: every hook of providers.contextRestoreHooks (awaited one
 * after another, a failing hook is logged and skipped), the session warm-up, the prewarm of
 * the current sector. Never rejects.
 * @param {object} ctx GameContext
 * @param {(message: string, error?: unknown) => void} [warn]
 * @returns {Promise<{ hooks: number, failedHooks: number, prewarm: object|null }>}
 */
export async function restoreGraphics(ctx, warn = defaultWarn) {
    const providers = ctx.providers ?? {};
    const hooks = Array.isArray(providers.contextRestoreHooks) ? [...providers.contextRestoreHooks] : [];
    let failedHooks = 0;
    for (const hook of hooks) {
        try {
            await hook(ctx);
        } catch (error) {
            failedHooks += 1;
            warn("[ORION-9] context restore hook failed", error);
        }
    }
    try {
        await providers.prewarm?.ensureSessionWarm?.(ctx);
    } catch (error) {
        warn("[ORION-9] session warm-up after context restore failed", error);
    }
    let prewarm = null;
    if (ctx.level && typeof providers.prewarm === "function" && !providers.prewarm.missing) {
        try {
            prewarm = await providers.prewarm(ctx, ctx.level, () => {});
        } catch (error) {
            warn("[ORION-9] sector prewarm after context restore failed", error);
        }
    }
    return { hooks: hooks.length, failedHooks, prewarm };
}

/**
 * Registers "webglcontextlost" / "webglcontextrestored" on the game canvas once per canvas.
 * State on ctx: graphicsLost (boolean, read by session.js pauseGame/resumeGame) and
 * graphicsRestoring (the restore promise while it runs, for tests).
 * @param {object} ctx GameContext (canvas, providers, level, session)
 * @param {ContextLossDeps} deps
 * @returns {() => void} removes the listeners
 */
export function installContextLossHandlers(ctx, deps) {
    const canvas = ctx.renderer?.domElement ?? ctx.canvas;
    if (!canvas?.addEventListener) return () => {};
    if (canvas.__orionContextLoss) return canvas.__orionContextLoss;
    const doc = deps.document ?? globalThis.document ?? null;
    const warn = deps.warn ?? defaultWarn;
    ctx.graphicsLost = false;
    ctx.graphicsRestoring = null;

    const onLost = (event) => {
        // Without preventDefault the browser never fires "webglcontextrestored".
        event.preventDefault?.();
        if (ctx.graphicsLost) return;
        ctx.graphicsLost = true;
        warn("[ORION-9] WebGL context lost; the game is paused until it is restored");
        setResumeLocked(doc, true);
        if (doc?.pointerLockElement && doc.pointerLockElement === ctx.canvas) doc.exitPointerLock?.();
        deps.pause(ctx);
    };

    const onRestored = () => {
        if (ctx.graphicsRestoring) return;
        ctx.graphicsRestoring = restoreGraphics(ctx, warn).finally(() => {
            ctx.graphicsLost = false;
            ctx.graphicsRestoring = null;
            setResumeLocked(doc, false);
            deps.setHint(CONTEXT_RESTORED_HINT);
        });
    };

    canvas.addEventListener("webglcontextlost", onLost, false);
    canvas.addEventListener("webglcontextrestored", onRestored, false);
    const dispose = () => {
        canvas.removeEventListener("webglcontextlost", onLost, false);
        canvas.removeEventListener("webglcontextrestored", onRestored, false);
        delete canvas.__orionContextLoss;
    };
    canvas.__orionContextLoss = dispose;
    return dispose;
}
