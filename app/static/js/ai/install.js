// [C] Stream C install (05 §3.4, §5.2): providers.enemies and stream C's warmup
// specimens (every enemy type × {normal, elite, boss}, acid, fragments: C2). The
// modules are loaded with a dynamic import() (a failing install is rolled back by
// game/providers.js#installStreams). The manager hears ctx.noise itself (03 §7).

/**
 * Render quality of the sector (same rule as game/context.js#runtimeQuality, kept
 * local so this module stays free of static game imports).
 */
function sectorQuality(ctx) {
    return ctx.flags?.test && !ctx.flags?.fullRender ? "low" : ctx.quality;
}

/** @param {object} ctx GameContext (ctx.providers = slots) */
export async function installAi(ctx) {
    const [{ createEnemyManager }, { createEnemySpecimens }] = await Promise.all([
        import("./runtime/enemy-manager.js"),
        import("./runtime/specimens.js"),
    ]);
    ctx.providers.enemies = (gameCtx, world, config, callbacks) => (
        createEnemyManager(gameCtx, world, config, callbacks, sectorQuality(gameCtx))
    );
    // Prewarm specimens (doc 03, 16.5): every type × {normal, elite}, every material
    // variant on a SkinnedMesh, acid and a gib; built once per session by render/prewarm.js.
    const enemySpecimens = (gameCtx) => createEnemySpecimens(gameCtx);
    enemySpecimens.specimenName = "ai-v7-enemies";
    ctx.providers.warmupSpecimens.push(enemySpecimens);
}
