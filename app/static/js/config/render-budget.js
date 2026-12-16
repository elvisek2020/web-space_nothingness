// [A] Render budget (05 §3.6, 01 §4.2, §4.7, §5). Pure data module without
// imports, so render/light-pool.js and Node unit tests can import it directly.
//
// Per-profile keys (RENDER_BUDGET.high / .low) are the ones config/visuals.js
// merges with LOOK into VISUALS_V7.quality[q]. Budgets that are not profile keys
// live in top-level maps keyed by profile, exactly as 01 §4.2 writes them
// (`lights: { high, low }`), so the profile objects keep their shape.

function deepFreeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
}

export const RENDER_BUDGET = deepFreeze({
    high: {
        pixelRatio: 2,
        anisotropy: 8,
        msaaSamples: 4,
        shadows: true,
    },
    low: {
        pixelRatio: 1.25,
        anisotropy: 2,
        msaaSamples: 0,
        shadows: false,
    },
    // FixedLightPool (01 §4.2): every lit fragment iterates
    // pointStatic + pointTransient + spot lights, capped at 9 (high) and 5 (low).
    // Spot 0 is the flashlight (stream D); only it may cast a shadow.
    lights: {
        high: { pointStatic: 6, pointTransient: 2, spot: 1, shadowPoint: 0, shadowSpot: 1 },
        low: { pointStatic: 3, pointTransient: 1, spot: 1, shadowPoint: 0, shadowSpot: 0 },
    },
    // Shadow map of the shadow-casting spot (0 = no shadow casters in the profile).
    shadowMapSize: { high: 1024, low: 0 },
    // A4 render pipeline profiles (01 §4.7), used by render/pipeline.js. pixelRatio = DPR cap, renderScale = adaptive resolution range
    // (render/adaptive-resolution.js), composer false = draw straight into the canvas
    // with antialias: true in the context, ao = ambient occlusion allowed (stream D),
    // only while renderScale >= aoMinRenderScale. cameraFar is the near limit of the
    // far plane: a sparser fog moves it out (see render/pipeline.js#fogFarFor).
    pipeline: {
        high: {
            pixelRatio: 1.5,
            msaaSamples: 4,
            composer: true,
            shadows: true,
            anisotropy: 8,
            cameraFar: 70,
            // softMin (PERF-1): above 60 Hz the display cadence lowers the scale only this far
            // (= aoMinRenderScale, so AO stays on); below it only when 60 fps is missed.
            renderScale: { min: 0.6, max: 1, start: 1, softMin: 0.85 },
            ao: true,
            aoMinRenderScale: 0.85,
        },
        low: {
            pixelRatio: 1,
            msaaSamples: 0,
            composer: false,
            shadows: false,
            anisotropy: 2,
            cameraFar: 55,
            renderScale: { min: 0.5, max: 1, start: 0.9, softMin: 0.75 },
            ao: false,
            aoMinRenderScale: 0.85,
        },
    },
    // Frame pacing (01 §4.7, PERF-1; render/frame-pacing.js): GameLoop measures the median rAF
    // interval r of the first sampleFrames frames and renders every k-th vsync, k = the largest
    // integer with 1000 / (k · r) ≥ minFps (120 Hz → 60 fps, 144 Hz → 72, 240 Hz → 60; 90 and
    // 100 Hz render every vsync). The adaptive resolution aims at that real cadence k · r, so a
    // capped cadence is never mistaken for overload. toleranceRatio = rAF jitter slack in vsyncs.
    frameCap: { sampleFrames: 90, minFps: 57, toleranceRatio: 0.5, targetIntervalMs: 16.67 },
    // Gates of 01 §5 (measured by scripts/perf-probe.mjs and the E2E tests).
    // Draw calls: the budget binds the 95th percentile of the views (E2E N11, every sector and
    // the dense pass through doorways). The maximum is a regression guard only: ≤ 1.2 × budget
    // on the deterministic test station. Decided at the review gate (PERF-2): random stations
    // of the production game exceed that guard in a few worst views of S9 (low main up to 187,
    // 51 of 1544 views above 140; high total up to 283, 7 of 1480 above 230) and that is
    // accepted: the frame time stays in budget there, and hiding world details (signs, pipes)
    // by distance would pop visibly. The dressing already has a portal-depth LOD.
    drawCalls: {
        high: { main: 160, shadow: 50, post: 16, total: 230 },
        low: { main: 130, shadow: 0, post: 0, total: 140 },
    },
    programs: { high: 48, low: 32 },
    // WebGL textures alive (renderer.info.memory.textures, render targets included). The v6
    // table of 01 §5 said ≤ 32; the v7 look has 13 PBR sets of 3–4 maps plus the post chain.
    // Enforced by N11 in its own conditions (a sector without enemies, SwiftShader,
    // 480 × 300): 78 on high and 58 on low in every sector (R-A14, decided with PERF-5).
    // The production game on a GPU with the sector's population in view holds more (creature
    // sets, shadow and post targets): 92 (S1) to 107 (S9) on high and 72 (S1) to 87 (S9) on low
    // at the review gate. What limits the real game is the memory below, not this count.
    textures: { high: 104, low: 80 },
    // GPU allocations of textures and renderbuffers at 1280 × 800, render scale 1 (PERF-5;
    // measured by wrapping texStorage2D / renderbufferStorage, not enforced by a test: the
    // render targets grow with the canvas). Review gate: high 229 MB (S1) to 234 MB (S9),
    // low 48 MB (was ≈ 300 MB on high before PERF-5).
    gpuMemoryMB: { high: 256, low: 128 },
    // A5 (01 §5): triangles of the main pass and drawables in the visible rooms per view.
    triangles: { high: 600000, low: 350000 },
    meshes: { high: 400, low: 300 },
    // Instanced player projectiles (render/projectile-renderer.js): cores and glows.
    projectiles: { capacity: 128 },
    // GPU tiers (render/quality-detect.js, A4): integrated GPUs override the high
    // profile; software renderers start at a lower render scale (and default to low).
    tierOverrides: {
        integrated: {
            lights: { pointStatic: 5, pointTransient: 2, spot: 1, shadowPoint: 0, shadowSpot: 1 },
            shadowMapSize: 768,
            pipeline: {
                pixelRatio: 1.25,
                msaaSamples: 2,
                anisotropy: 4,
                cameraFar: 60,
                renderScale: { min: 0.6, max: 1, start: 0.8 },
                ao: false,
            },
        },
        software: {
            pipeline: { renderScale: { start: 0.7 } },
        },
    },
});

/** Hard cap of pointStatic + pointTransient + spot per profile (unit tested). */
export const MAX_LIGHTS_PER_FRAGMENT = deepFreeze({ high: 9, integrated: 9, low: 5 });

/**
 * Light budget of a quality profile for FixedLightPool, with the shadow map size.
 * Unknown profiles ("medium" until A defines it) use the high budget.
 * @param {string} quality "high" | "low"
 * @param {{ tier?: "discrete"|"integrated"|"software" }} [options] GPU tier (A4); only "integrated" changes high
 * @returns {{ pointStatic: number, pointTransient: number, spot: number, shadowPoint: number,
 *             shadowSpot: number, shadowMapSize: number }} frozen
 */
export function lightBudgetFor(quality, { tier } = {}) {
    const profile = RENDER_BUDGET.lights[quality] ? quality : "high";
    const override = profile === "high" ? RENDER_BUDGET.tierOverrides[tier] : null;
    return Object.freeze({
        ...(override?.lights ?? RENDER_BUDGET.lights[profile]),
        shadowMapSize: override?.shadowMapSize ?? RENDER_BUDGET.shadowMapSize[profile],
    });
}

/**
 * A4 pipeline profile (01 §4.7) of a quality and GPU tier. The integrated override
 * changes the high profile only; the software override (start scale) applies to
 * every profile, clamped to its renderScale range. Unknown profiles use high.
 * @param {string} quality "high" | "low"
 * @param {{ tier?: "discrete"|"integrated"|"software" }} [options]
 * @returns {{ quality: string, tier: string, pixelRatio: number, msaaSamples: number, composer: boolean,
 *   shadows: boolean, anisotropy: number, cameraFar: number, ao: boolean, aoMinRenderScale: number,
 *   renderScale: { min: number, max: number, start: number }, shadowMapSize: number }} deeply frozen
 */
export function pipelineProfileFor(quality, { tier = "discrete" } = {}) {
    const profile = RENDER_BUDGET.pipeline[quality] ? quality : "high";
    const base = RENDER_BUDGET.pipeline[profile];
    const tierOverride = RENDER_BUDGET.tierOverrides[tier]?.pipeline ?? null;
    const override = tierOverride && (profile === "high" || tier === "software") ? tierOverride : null;
    const renderScale = { ...base.renderScale, ...(override?.renderScale ?? {}) };
    renderScale.start = Math.min(renderScale.max, Math.max(renderScale.min, renderScale.start));
    return deepFreeze({
        ...base,
        ...(override ?? {}),
        quality: profile,
        tier: RENDER_BUDGET.tierOverrides[tier] ? tier : "discrete",
        renderScale,
        shadowMapSize: lightBudgetFor(profile, { tier }).shadowMapSize,
    });
}
