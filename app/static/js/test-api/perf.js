// [A] Test API: renderer statistics, frame allocations, benchmark (05 §1.6, §3.8),
// A2: prewarm, getPerf, resetPerf, getLightPool, unlockAllWeapons (05 §3.8, 01 §4.4).
// A4: setRenderScale (01 §7) for the adaptive resolution path of the pipeline.
// REN-1 (hotfix v7.1): requestAdaptiveScaleForTest drives the deferred scale change.
// A5: renderFrames refreshes room visibility first, measureDrawCalls (N11), visibility stats.
// The factory reads ctx only inside the methods (importable and creatable in Node).
// getRenderStats().lightPool (A1) stays: getLightPool() returns the same object.
import { WEAPONS } from "../config.js";
import { getFrameAllocations, perf, resetFrameAllocations } from "../core/perf.js";

/** Lights attached to the scene graph (visible or not), 05 §3.8 getRenderStats().lights. */
export function countRenderLights(scene) {
    const lights = { point: 0, spot: 0, hemi: 0, dir: 0, shadowCasting: 0 };
    scene?.traverse?.((object) => {
        if (!object.isLight) return;
        if (object.isPointLight) lights.point += 1;
        else if (object.isSpotLight) lights.spot += 1;
        else if (object.isHemisphereLight) lights.hemi += 1;
        else if (object.isDirectionalLight) lights.dir += 1;
        if (object.castShadow) lights.shadowCasting += 1;
    });
    return lights;
}

/**
 * Light pool state (shape of 05 §3.8 getLightPool plus details), or null without a pool.
 * capacity = the pool's constant light set (null for the legacy pool, which has no budget);
 * inScene = every light in the scene graph by type, whoever created it.
 */
export function lightPoolState(ctx) {
    const pool = ctx.lights;
    if (!pool?.stats) return null;
    const stats = pool.stats({});
    const budget = pool.kind === "fixed" ? pool.budget : null;
    const inScene = { point: 0, spot: 0, ambient: 0, hemisphere: 0, shadowCasting: 0, total: 0 };
    ctx.scene?.traverse?.((object) => {
        if (!object.isLight) return;
        inScene.total += 1;
        if (object.isPointLight) inScene.point += 1;
        else if (object.isSpotLight) inScene.spot += 1;
        else if (object.isAmbientLight) inScene.ambient += 1;
        else if (object.isHemisphereLight) inScene.hemisphere += 1;
        if (object.castShadow) inScene.shadowCasting += 1;
    });
    const filter = pool.roomFilter ?? null;
    return {
        kind: pool.kind ?? "unknown",
        budget: budget ? { ...budget } : null,
        // A5: room filter in effect (room visibility of B) and the rooms of the lit anchors.
        roomFilter: filter ? [...filter] : null,
        assignedRoomIds: pool.getAssignedRoomIds ? pool.getAssignedRoomIds([]) : null,
        capacity: budget
            ? {
                point: budget.pointStatic + budget.pointTransient,
                spot: budget.spot,
                ambient: 1,
                hemisphere: 1,
                shadowCasting: budget.shadowPoint + budget.shadowSpot,
            }
            : null,
        inScene,
        activeTransient: stats.activeTransient,
        transientBindings: stats.transientBindings ?? null,
        anchors: stats.anchors,
        assigned: stats.assigned,
        assignedAnchorIds: pool.getAssignedAnchorIds ? pool.getAssignedAnchorIds([]) : null,
        // REN-1 (hotfix v7.1): the pool's focus (camera room, entry rooms), its key lights, the
        // fade of every static slot, the lights' intensities and the floor of faulty fixtures.
        focus: pool.focusState ? pool.focusState() : null,
        keyAnchorIds: pool.getKeyAnchorIds ? pool.getKeyAnchorIds([]) : null,
        slotFades: pool.getSlotFades ? pool.getSlotFades([]) : null,
        staticIntensities: Array.isArray(pool.staticLights) ? pool.staticLights.map((light) => light.intensity) : null,
        flickerFloor: stats.flickerFloor ?? null,
    };
}

/** Instanced projectile renderer (A3) state, or { instanced: false } for pooled meshes. */
export function projectileState(player) {
    const renderer = player?.projectileRenderer;
    if (!renderer) return { instanced: false, count: 0, capacity: 0, dropped: 0 };
    return { instanced: true, count: renderer.count, capacity: renderer.capacity, dropped: renderer.dropped };
}

function renderStats(ctx) {
    const stats = ctx.rendering?.getStats() || null;
    if (!stats) return null;
    return {
        ...stats,
        programs: ctx.renderer?.info?.programs?.length ?? 0,
        lights: countRenderLights(ctx.scene),
        lightPool: lightPoolState(ctx),
        projectiles: projectileState(ctx.player),
        // A5: room visibility hooks (render/visibility-hooks.js), null without lighting:pool.
        visibility: ctx.visibility?.stats?.() ?? null,
    };
}

/** Drawables (mesh, sprite, points, line) the camera would draw: visible chain, camera layers. */
function countVisibleDrawables(scene, camera) {
    let count = 0;
    scene?.traverseVisible?.((object) => {
        if (!(object.isMesh || object.isSprite || object.isPoints || object.isLine)) return;
        if (camera?.layers && object.layers && !object.layers.test(camera.layers)) return;
        count += 1;
    });
    return count;
}

/**
 * Draw calls of one frame for the current view, split like the gates of the render budget
 * (config/render-budget.js; design 01 §5, tests A5 and N11):
 * room visibility is refreshed first (as the loop does before every render), then
 *   total  = one frame with the flashlight shadow redrawn (shadows update on demand),
 *   shadow = total − the same frame without the shadow update,
 *   main   = the scene pass alone into the pipeline's scene target, post = frame − main.
 * Triangles are those of the main pass; meshes counts the drawables of the visible scene graph.
 */
export function measureDrawCalls(ctx) {
    const { renderer, rendering, scene, camera } = ctx;
    if (!renderer || !rendering || !scene || !camera) throw new Error("Renderer is not ready (call waitReady first)");
    ctx.visibility?.refresh?.();
    const info = renderer.info;
    const frame = () => (rendering.composer ? rendering.composer.render(1 / 60) : renderer.render(scene, camera));
    const callsOf = (draw) => {
        info.reset();
        draw();
        return { calls: info.render.calls, triangles: info.render.triangles };
    };
    rendering.render(1 / 60);
    const shadows = Boolean(renderer.shadowMap?.enabled);
    const spot = ctx.lights?.getSpot?.(0) ?? null;
    const withShadow = shadows
        ? callsOf(() => {
            renderer.shadowMap.needsUpdate = true;
            if (spot?.castShadow && spot.shadow) spot.shadow.needsUpdate = true;
            frame();
        })
        : null;
    const plain = callsOf(frame);
    const target = rendering.sceneRenderTarget?.() ?? null;
    const previousTarget = renderer.getRenderTarget?.() ?? null;
    const main = callsOf(() => {
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
        renderer.setRenderTarget(previousTarget);
    });
    observePrograms(ctx);
    const visibility = ctx.visibility?.stats?.() ?? null;
    return {
        total: withShadow ? withShadow.calls : plain.calls,
        main: main.calls,
        shadow: withShadow ? Math.max(0, withShadow.calls - plain.calls) : 0,
        post: Math.max(0, plain.calls - main.calls),
        triangles: main.triangles,
        shadowTriangles: withShadow ? Math.max(0, withShadow.triangles - plain.triangles) : 0,
        meshes: countVisibleDrawables(scene, camera),
        programs: renderer.info?.programs?.length ?? 0,
        visibleRooms: visibility?.visibleRooms ?? null,
        activeRooms: visibility?.activeRooms ?? null,
        totalRooms: visibility?.totalRooms ?? null,
        culledObjects: visibility?.hidden ?? 0,
        trackedObjects: visibility?.tracked ?? 0,
    };
}

/** Watchdog step after frames rendered outside GameLoop.frame() (renderFrames, prewarm). */
function observePrograms(ctx) {
    const programs = ctx.renderer?.info?.programs;
    if (programs) perf.observePrograms(programs);
}

/** PerfSnapshot (01 §4.4) with the render fields of the last frame. */
export function perfSnapshot(ctx) {
    observePrograms(ctx);
    const info = ctx.renderer?.info;
    const visibility = ctx.level?.world?.visibility;
    return perf.snapshot({
        renderScale: ctx.rendering?.renderScale ?? 1,
        pixelRatio: ctx.rendering?.pixelRatio ?? 1,
        drawCalls: info?.render?.calls ?? 0,
        triangles: info?.render?.triangles ?? 0,
        visibleRooms: visibility?.visibleCount ?? visibility?.visibleRooms?.size ?? 0,
    });
}

/** Unlocks every weapon and fills its ammo (05 §3.8); the active weapon stays. */
export function unlockAllWeapons(player) {
    if (!player) throw new Error("Player is not ready (call waitReady first)");
    const active = player.activeWeapon;
    Object.keys(WEAPONS).forEach((type) => {
        player.unlockWeapon(type);
        if (Number.isFinite(player.ammo[type])) {
            player.ammo[type] = Math.max(player.ammo[type], Math.round(WEAPONS[type].ammo * (player.ammoMultiplier ?? 1)));
        }
    });
    player.selectWeapon(active);
}

export function perfApi(ctx) {
    return {
        getFrameAllocations: () => getFrameAllocations(),
        resetFrameAllocations: () => resetFrameAllocations(),
        shoot(now = performance.now() / 1000) {
            return ctx.player.shoot(now);
        },
        getRenderStats: () => renderStats(ctx),
        /**
         * Renders n frames synchronously (rendering.render(1/60)), independent of rAF.
         * A5: room visibility (B) and room culling (A) are refreshed for the current camera
         * before every frame, as the game loop does (both are realFrameOnly systems that
         * tickGame skips).
         */
        renderFrames(n = 1) {
            if (!ctx.rendering) throw new Error("Renderer is not ready (call waitReady first)");
            const frames = Math.max(1, Math.min(600, Math.floor(Number(n)) || 1));
            for (let index = 0; index < frames; index += 1) {
                ctx.visibility?.refresh?.();
                ctx.rendering.render(1 / 60);
                observePrograms(ctx);
            }
        },
        /**
         * A5 (N11): draw calls of the current view split into main / shadow / post with the
         * main pass triangles and the visible drawables (see measureDrawCalls).
         */
        measureDrawCalls: () => measureDrawCalls(ctx),
        /**
         * providers.prewarm for the current sector (05 §4.6); in test mode the loading
         * sequence skips it, tests call this. Starts the compile watchdog.
         * @returns {Promise<object>} PrewarmReport
         */
        async prewarm() {
            if (!ctx.rendering || !ctx.level) throw new Error("No sector to prewarm (call skipToLevel first)");
            const report = await ctx.providers.prewarm(ctx, ctx.level, () => {});
            observePrograms(ctx);
            return report;
        },
        /** PerfSnapshot (01 §4.4): frame times, hitches, compileEvents since resetPerf(). */
        getPerf: () => perfSnapshot(ctx),
        /** Zeroes the counters; the prewarm baseline stays (later compiles still count). */
        resetPerf() {
            observePrograms(ctx);
            perf.reset();
        },
        /** Light pool state (05 §3.8 getLightPool, plus details); same as getRenderStats().lightPool. */
        getLightPool: () => lightPoolState(ctx),
        unlockAllWeapons() {
            unlockAllWeapons(ctx.player);
        },
        /**
         * Sets the render scale like the adaptive resolution does (01 §4.8): pixel ratio =
         * min(DPR, cap) × scale, clamped to the profile's range; AO follows the threshold.
         * @returns {{ renderScale: number, pixelRatio: number, ssao: boolean }}
         */
        setRenderScale(scale) {
            if (!ctx.rendering?.setRenderScale) throw new Error("Renderer is not ready (call waitReady first)");
            ctx.rendering.setRenderScale(scale);
            const stats = ctx.rendering.getStats();
            return { renderScale: stats.renderScale, pixelRatio: stats.pixelRatio, ssao: stats.ssao };
        },
        /**
         * REN-1: the adaptive resolution decides `scale` after the next rendered frame, on the
         * game's own path (GameLoop._measure → pipeline.sampleFrame; test mode runs without the
         * controller, so a one-shot stand-in answers once and steps aside). The pipeline applies
         * the scale with the following frame; getRenderStats() shows pendingScale, needsRedraw,
         * canvasResizes and scaleChanges.
         * @returns {number} the requested scale
         */
        requestAdaptiveScaleForTest(scale) {
            const pipeline = ctx.rendering;
            if (!pipeline?.sampleFrame) throw new Error("Renderer is not ready (call waitReady first)");
            const value = Number(scale);
            if (!Number.isFinite(value)) throw new Error(`requestAdaptiveScaleForTest needs a number, got ${scale}`);
            const previous = pipeline.adaptive ?? null;
            pipeline.adaptive = {
                scale: value,
                setTargetInterval() {},
                reset() {},
                sample() {
                    pipeline.adaptive = previous;
                    return true;
                },
            };
            return value;
        },
        benchmark(options = {}) {
            const frameCount = Math.max(10, Math.min(300, options.frames || 60));
            return new Promise((resolve) => {
                const samples = [];
                let previous = performance.now();
                const sample = (now) => {
                    samples.push(now - previous);
                    previous = now;
                    if (samples.length < frameCount) {
                        window.requestAnimationFrame(sample);
                        return;
                    }
                    const sorted = [...samples].sort((a, b) => a - b);
                    const averageMs = samples.reduce((sum, value) => sum + value, 0)
                        / samples.length;
                    resolve({
                        frames: samples.length,
                        averageMs,
                        fps: 1000 / averageMs,
                        p95Ms: sorted[Math.floor(sorted.length * 0.95)],
                        render: ctx.rendering.getStats(),
                    });
                };
                window.requestAnimationFrame(sample);
            });
        },
    };
}
