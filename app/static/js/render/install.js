// [A] Stream A install (05 §3.4, §5.2): providers.lightPool, providers.prewarm and
// stream A's warmup specimens; A3/A4: instanced projectiles (player.js), pipeline
// profiles with the GPU tier and adaptive resolution (render/pipeline.js), 60 fps cap
// (game/loop.js); A5: room visibility hooks.
// The modules are loaded with a dynamic import() (main.js wires the UI first; a failing
// install is rolled back by game/providers.js#installStreams). Module-level hooks
// (configurePipeline, configureProjectileRenderer) are set only after every import
// succeeded, so a failed install leaves them untouched.

/**
 * Flicker curves of stream D (04 R-A4), so fixture lenses and pool lights blink in
 * sync. A missing or broken visuals/flicker.js keeps the pool's own curves.
 * @returns {Promise<{ flickerFactor: Function, anchorPhase: Function }|null>}
 */
async function loadFlickerFunctions() {
    try {
        const { flickerFactor, anchorPhase } = await import("../visuals/flicker.js");
        if (typeof flickerFactor === "function" && typeof anchorPhase === "function") {
            return { flickerFactor, anchorPhase };
        }
    } catch (error) {
        console.warn("[ORION-9] visuals/flicker.js unavailable, light pool keeps its own flicker", error);
    }
    return null;
}

/** ?debug=1&fps=uncapped turns the 60 fps cap off (01 §4.7, §10 risk 10). */
function uncappedFps(ctx) {
    if (!ctx.flags?.debug) return false;
    try {
        return new URLSearchParams(globalThis.location?.search ?? "").get("fps") === "uncapped";
    } catch {
        return false;
    }
}

/** @param {object} ctx GameContext (ctx.providers = slots) */
export async function installRender(ctx) {
    const [
        { FixedLightPool },
        { RENDER_BUDGET, lightBudgetFor },
        { configurePipeline },
        { detectGpuTier },
        { AdaptiveResolution },
        { FrameRateCap },
        { ProjectileRenderer },
        { configureProjectileRenderer },
        { getVisuals },
        { createVisibilityHooks, createRoomCullingFactory },
    ] = await Promise.all([
        import("./light-pool.js"),
        import("../config/render-budget.js"),
        import("./pipeline.js"),
        import("./quality-detect.js"),
        import("./adaptive-resolution.js"),
        import("./frame-pacing.js"),
        import("./projectile-renderer.js"),
        import("../player.js"),
        import("../visual-utils.js"),
        import("./visibility-hooks.js"),
    ]);
    const flicker = await loadFlickerFunctions();
    const test = Boolean(ctx.flags?.test);

    // A1: one FixedLightPool per renderer (01 §4.2). initRenderer calls the slot right
    // after creating the pipeline, whose quality is the runtime quality of the session
    // (test runs: low unless ?render=full) and whose GPU tier (A4) picks the
    // integrated override of the high budget.
    ctx.providers.lightPool = (gameCtx) => {
        const quality = gameCtx.rendering?.quality === "low" ? "low" : "high";
        const tier = gameCtx.rendering?.tier ?? undefined;
        return new FixedLightPool(gameCtx.scene, lightBudgetFor(quality, { tier }), flicker ?? {});
    };

    // A2: prewarm with the game's render target, specimens and the compile watchdog
    // (01 §4.3); it relies on the constant light set of the pool.
    const { attachPrewarmLifecycle, ensureSessionWarm, prewarm } = await import("./prewarm.js");
    const prewarmProvider = (gameCtx, level, onProgress) => prewarm(gameCtx, level, onProgress);
    // 01 §6.7: game/session.js#prepareRenderer calls it right after initRenderer at login,
    // so the session part compiles on the menu screen.
    prewarmProvider.ensureSessionWarm = (gameCtx) => ensureSessionWarm(gameCtx);
    ctx.providers.prewarm = prewarmProvider;
    attachPrewarmLifecycle(ctx);
    // Stream A's specimens (01 §4.3): projectiles and the player's weapon effects.
    const playerSpecimens = (gameCtx) => gameCtx.player?.createWarmupSpecimens?.() ?? null;
    playerSpecimens.specimenName = "player";
    ctx.providers.warmupSpecimens.push(playerSpecimens);

    // A4 (01 §4.7): the default quality from the GPU tier (no stored choice) is set by
    // game/context.js#initialQuality, before the menu shows the quality toggle.

    // A4: pipeline profiles for the renderer created at the first start (initRenderer):
    // DPR cap, MSAA, low without a composer, tier overrides, adaptive resolution (not in
    // test mode, where the render scale stays 1 unless the test API sets it).
    configurePipeline({ detectTier: detectGpuTier, AdaptiveResolution, adaptive: !test, test });

    // A4: 60 fps cap on displays of 80 Hz or more (01 §4.7); test runs render every frame.
    if (ctx.loop && !test) {
        ctx.loop.frameCap = new FrameRateCap({ ...RENDER_BUDGET.frameCap, enabled: !uncappedFps(ctx) });
    }

    // A5 (01 §4.5, §6.2): room visibility hooks over stream B's portal visibility
    // (world/visibility.js, which sets ctx.lights.setRoomFilter(activeRooms) itself):
    // ctx.visibility.isRoomActive(roomIndex) for the AI LOD of stream C, track()/untrack()
    // and the "roomCulling" system (1260) that hides dynamic roots in rooms nobody sees.
    ctx.visibility = createVisibilityHooks(ctx);
    ctx.providers.levelSystems.push(createRoomCullingFactory(ctx.visibility));

    // A3 (01 §4.6): instanced projectiles without lights; player.js creates one renderer
    // per player and draws every projectile through it.
    configureProjectileRenderer((scene) => {
        let glowTexture = null;
        try {
            glowTexture = getVisuals().textures.getRadialSprite("glow");
        } catch {
            // Visuals not initialised (unit tests): the glow quads draw untextured.
        }
        // VIS-7: the flame tongues hand their positions to stream D's effects for the smoke.
        const onFlame = (x, y, z, vx, vy, vz, t, size) => ctx.visuals?.fx?.flameTrail?.(x, y, z, vx, vy, vz, t, size);
        return new ProjectileRenderer(scene, { capacity: RENDER_BUDGET.projectiles.capacity, glowTexture, onFlame });
    });
}
