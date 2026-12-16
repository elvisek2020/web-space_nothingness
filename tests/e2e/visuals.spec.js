// [D] Stream D look (04 §20.2): v7 materials, textures, lighting, flashlight, post chain,
// bake, dressing, effects and the viewmodel. F2 deleted the legacy look and its tests.
import { expect, test } from "@playwright/test";
import { RENDER_BUDGET } from "../../app/static/js/config/render-budget.js";
import { openTestGame } from "./helpers.js";

function collectErrors(page) {
    const errors = [];
    page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));
    return errors;
}

test("v7 materials build sectors from shared baked surfaces [D]", async ({ page }) => {
    test.setTimeout(60_000);
    const errors = collectErrors(page);
    await openTestGame(page);
    const sectors = await page.evaluate(async () => {
        const result = [];
        for (const level of [1, 5, 9]) {
            await window.__game.skipToLevel(level);
            await window.__game.renderFrames(2);
            result.push({ level, stats: window.__game.getVisualStats() });
        }
        return result;
    });
    for (const { level, stats } of sectors) {
        expect(stats.visuals, `S${level}`).toBe("v7");
        expect(stats.materialsV7).toBe(true);
        expect(stats.programKey).toBe("orion-baked-v1");
        expect(stats.sceneSurfaces.meshes, `S${level}`).toBeGreaterThan(20);
        expect(stats.sceneSurfaces.shared).toBe(true);
        expect(stats.sceneSurfaces.programKeys).toEqual(["orion-baked-v1"]);
        // Shared per kind: a handful of materials, not one per mesh.
        // 26 since round 2 of the realism review (second cargo paint "crateAlt", rack and shuttle details).
        expect(stats.sceneSurfaces.materials, `S${level}`).toBeLessThanOrEqual(26);
        expect(stats.sceneSurfaces.withAttribute).toBe(stats.sceneSurfaces.meshes);
        expect(stats.textureSets).toBeGreaterThanOrEqual(4);
        expect(stats.texturePending).toBe(0); // test mode: synchronous 128² sets
    }
    // Materials survive sector changes (shared for the session).
    expect(sectors[2].stats.surfaceMaterials).toBeGreaterThanOrEqual(sectors[0].stats.surfaceMaterials);
    expect(errors).toEqual([]);
});

// Test 7 with the v7 look and its post chain (04 §20.2): resources stay bounded across rebuilds.
test("v7 full render draws with stable programs and bounded resources [D]", async ({ page }) => {
    test.setTimeout(60_000);
    const errors = collectErrors(page);
    await openTestGame(page, { render: "full" });
    const result = await page.evaluate(async () => {
        await window.__game.skipToLevel(1);
        await window.__game.renderFrames(3);
        const first = window.__game.getRenderStats();
        for (let index = 0; index < 2; index += 1) {
            await window.__game.skipToLevel(2);
            await window.__game.skipToLevel(1);
        }
        await window.__game.renderFrames(3);
        const again = window.__game.getRenderStats();
        return { first, again, stats: window.__game.getVisualStats() };
    });
    expect(result.first.composer).toBe(true);
    expect(result.again.programs).toBe(result.first.programs);
    expect(result.again.geometries).toBeLessThanOrEqual(result.first.geometries + 8);
    expect(result.again.textures).toBeLessThanOrEqual(result.first.textures + 16);
    expect(result.stats.sceneSurfaces.meshes).toBeGreaterThan(20);
    expect(errors).toEqual([]);
});

test("v7 production start generates textures in module workers under the CSP [D]", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = collectErrors(page);
    const workerRequests = [];
    page.on("request", (request) => {
        if (/texture-worker\.js/.test(request.url())) workerRequests.push(request.url());
    });
    await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
            window.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
        });
    });
    // High first: without a stored choice SwiftShader (software tier) would start on low.
    await page.addInitScript(() => {
        if (!localStorage.getItem("orion_quality")) localStorage.setItem("orion_quality", "high");
    });
    // F2 defaults (v7 world, pool pipeline): high draws through the composer, low straight
    // into the canvas (A4 profile "LOW · DIRECT").
    const startDebugGame = async (token = "COMPOSER") => {
        await page.goto("/?debug=1");
        await expect.poll(() => workerRequests.length, { timeout: 15_000 }).toBeGreaterThan(0);
        await page.locator("#player-name").fill("Textury QA");
        await page.locator("#join-btn").click();
        await page.locator("#start-btn").click();
        await expect(page.locator("#render-stats")).toContainText(token, { timeout: 45_000 });
    };
    // Test 3 with the v7 look (04 §20.2): the overlay tokens keep their meaning, SSAO = any AO.
    await startDebugGame();
    // A4 pool pipeline: SwiftShader (software tier) starts at render scale 0.7, below the AO
    // threshold, so the AO state depends on the tier (as in render-perf's A4 test).
    await expect(page.locator("#render-stats")).toContainText(/SSAO (ON|OFF)/);
    await expect(page.locator("#render-stats")).toContainText("SHADOW ON");
    // The final pass draws the hit effects, the CSS vignette gives way (R-INT6).
    await expect(page.locator("body")).toHaveClass(/post-fx/);
    await expect(page.locator("#damage-vignette")).toBeHidden();
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);

    await page.evaluate(() => localStorage.setItem("orion_quality", "low"));
    workerRequests.length = 0;
    await startDebugGame("LOW · DIRECT");
    await expect(page.locator("#render-stats")).toContainText("SSAO OFF");
    await expect(page.locator("#render-stats")).toContainText("SHADOW OFF");
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    expect(errors.filter((text) => /Content Security Policy|Refused to|texture|post chain/i.test(text))).toEqual([]);
});

// N10 [D] (05 §7.1): ?render=full builds the v7 chain: scene pass with GTAO, bloom, AgX
// tone mapping, final pass on the canvas; 30 benchmark frames run without an exception.
test("N10 full render profile builds the post chain [D]", async ({ page }) => {
    test.setTimeout(60_000);
    const errors = collectErrors(page);
    await openTestGame(page, { render: "full", level: 1 });
    const result = await page.evaluate(async () => {
        const game = window.__game;
        game.renderFrames(3);
        const profile = game.getVisualProfile();
        const benchmark = await game.benchmark({ frames: 30 });
        return { profile, benchmark, render: game.getRenderStats(), after: game.getVisualProfile().post };
    });
    const { profile } = result;
    expect(profile.postPasses.at(-1)).toBe("output");
    expect(profile.postPasses).toContain("ao");
    expect(profile.postPasses).toContain("bloom");
    expect(profile.postPasses).toEqual(["scene", "ao", "bloom", "tonemap", "output"]);
    expect(profile.aoMode).toBe("gtao");
    expect(profile.toneMapping).toBe("agx");
    expect(profile.post).toMatchObject({ version: "v7", toneMapping: "agx", aoMode: "gtao", grade: "dock" });
    expect(profile.post.msaa).toBeGreaterThan(0); // high: MSAA inside the scene pass, no FXAA/SMAA
    expect(result.render.composer).toBe(true);
    expect(result.render.ssao).toBe(true);
    expect(result.benchmark.frames).toBe(30);
    expect(result.benchmark.fps).toBeGreaterThan(1);
    expect(result.after.frames).toBeGreaterThan(profile.post.frames);
    expect(result.after.aoFrames).toBeGreaterThan(0);
    await expect(page.locator("body")).toHaveClass(/post-fx/);
    expect(errors).toEqual([]);
});

// D6: after prewarm the v7 post chain compiles nothing: AO switched off and on, all
// weapons, a hit on the player, a barrel explosion and the flashlight only change
// uniforms (04 §16.3, 01 §4.3).
test("v7 lighting follows the sector themes with a constant light set [D]", async ({ page }) => {
    test.setTimeout(90_000);
    const errors = collectErrors(page);
    await openTestGame(page, { render: "full" });
    const result = await page.evaluate(async () => {
        const game = window.__game;
        const sectors = [];
        for (const level of [1, 4, 9, 1]) {
            await game.skipToLevel(level);
            for (let i = 0; i < 20; i += 1) game.tickGame(1 / 60);
            game.renderFrames(3);
            const render = game.getRenderStats();
            sectors.push({
                level,
                stats: game.getVisualStats(),
                inScene: render.lightPool.inScene,
                lights: render.lights,
                programs: render.programs,
                assigned: render.lightPool.assigned,
                geometries: render.geometries,
                textures: render.textures,
            });
        }
        return sectors;
    });
    expect(result.map((sector) => sector.stats.theme)).toEqual(["dock", "greenhouse", "reactor", "dock"]);
    for (const sector of result) {
        const { lighting } = sector.stats;
        expect(lighting.pool, `S${sector.level}`).toBe("fixed");
        expect(lighting.anchors).toBeGreaterThan(5);
        expect(lighting.lenses).toBeGreaterThanOrEqual(lighting.anchors);
        expect(lighting.fog.density).toBeGreaterThan(0.01);
        expect(lighting.ambient).toBeGreaterThan(0);
        expect(lighting.exposure).toBeGreaterThanOrEqual(0.8);
        expect(lighting.exposure).toBeLessThanOrEqual(1.8);
        expect(sector.assigned).toBeGreaterThan(0);
        // The pool's set of lights never changes (05 §4.4), the hemisphere stays dark.
        expect(sector.inScene).toEqual(result[0].inScene);
        expect(sector.lights.hemi).toBe(1);
    }
    expect(result[1].stats.lighting.fog.color).not.toBe(result[0].stats.lighting.fog.color);
    // Same sector again: no new programs, resources bounded (env map and lenses are replaced).
    // Programs are session objects and compile on first sight without a prewarm, so the
    // count only grows: S9 adds what S1 never shows (e.g. the screens of the control rooms,
    // production content since TEST-1) and the second visit of S1 must add nothing to that.
    expect(result[2].programs).toBeGreaterThanOrEqual(result[0].programs);
    expect(result[3].programs).toBe(result[2].programs);
    expect(result[3].geometries).toBeLessThanOrEqual(result[0].geometries + 8);
    expect(result[3].textures).toBeLessThanOrEqual(result[0].textures + 16);
    expect(errors).toEqual([]);
});

test("N9 flashlight toggles without changing the light count [D]", async ({ page }) => {
    test.setTimeout(60_000);
    const errors = collectErrors(page);
    await openTestGame(page);
    const read = () => page.evaluate(() => ({
        flashlight: window.__game.getVisualProfile().flashlight,
        inScene: window.__game.getRenderStats().lightPool.inScene,
    }));
    const start = await read();
    // A new run starts with the flashlight on.
    expect(start.flashlight).toMatchObject({ available: true, on: true, castShadow: false });
    await expect(page.locator("#flashlight-indicator")).toBeVisible();
    await expect(page.locator("#flashlight-value")).toHaveText("ZAP");
    expect(start.inScene.spot).toBe(1);

    expect(await page.evaluate(() => window.__game.setFlashlight(false))).toBe(false);
    await expect(page.locator("#flashlight-value")).toHaveText("VYP");

    await page.keyboard.press("KeyQ");
    await page.evaluate(() => window.__game.renderFrames(3));
    const on = await read();
    expect(on.flashlight.on).toBe(true);
    await expect(page.locator("#flashlight-indicator")).toContainText("ZAP");
    expect(on.inScene).toEqual(start.inScene);

    await page.keyboard.press("KeyQ");
    await page.evaluate(() => window.__game.renderFrames(3));
    const off = await read();
    expect(off.flashlight.on).toBe(false);
    await expect(page.locator("#flashlight-indicator")).toContainText("VYP");
    expect(off.inScene).toEqual(start.inScene);

    // The state carries over to the next sector; sector 1 (a new run) starts switched on.
    const carried = await page.evaluate(async () => {
        await window.__game.skipToLevel(3);
        const next = window.__game.getVisualProfile().flashlight.on;
        await window.__game.skipToLevel(1);
        return { next, first: window.__game.getVisualProfile().flashlight.on };
    });
    expect(carried).toEqual({ next: false, first: true });
    expect(errors).toEqual([]);
});

// D7 (04 §6.3, §19): the bake runs in a module worker under the CSP. Test mode switches
// the bake off (LOOK_TEST_OVERRIDES: constant room bounce), runBakeForTest bakes anyway.
test("v7 bake writes the bounce light from a module worker without new programs [D]", async ({ page }) => {
    test.setTimeout(90_000);
    const errors = collectErrors(page);
    const workerRequests = [];
    page.on("request", (request) => {
        if (/bake-worker\.js/.test(request.url())) workerRequests.push(request.url());
    });
    await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
            window.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
        });
    });
    await openTestGame(page, { level: 9 });
    const result = await page.evaluate(async () => {
        const game = window.__game;
        await game.renderFrames(2);
        const constant = { stats: game.getVisualStats().bake, sample: game.getBakeSample(), programs: game.getRenderStats().programs };
        const baked = await game.runBakeForTest();
        await game.renderFrames(3);
        return {
            constant,
            baked,
            after: { stats: game.getVisualStats(), sample: game.getBakeSample(), programs: game.getRenderStats().programs },
        };
    });
    // Test mode: every static baked mesh has the constant bounce of its room.
    expect(result.constant.stats.mode).toBe("constant");
    expect(result.constant.stats.constantMeshes).toBeGreaterThan(100);
    expect(result.constant.sample.meshes).toBeGreaterThanOrEqual(result.constant.stats.constantMeshes);
    // The bake: worker, all static meshes, real per-vertex values.
    expect(result.baked.mode).toBe("baked");
    expect(result.baked.worker).toBe(true);
    expect(result.baked.vertices).toBeGreaterThan(50_000);
    expect(result.baked.fixtures).toBeGreaterThan(10);
    expect(result.baked.fieldCells).toBeGreaterThan(1000);
    expect(result.baked.ms).toBeGreaterThan(0);
    // 04 §19 D7: ≤ 0.6 s on S9 (measured on the developer GPU machine); here only a loose bound
    // because parallel test runs share the CPU.
    expect(result.baked.ms).toBeLessThan(5_000);
    expect(result.after.stats.bakeMs).toBe(result.baked.ms);
    expect(result.after.sample.distinct).toBeGreaterThan(result.constant.sample.distinct * 4);
    expect(result.after.sample.max).toBeGreaterThan(result.constant.sample.max);
    expect(result.after.programs).toBe(result.constant.programs);
    expect(workerRequests.length).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    expect(errors).toEqual([]);
});

// N12 [D] (04 §20.2) with the v7 world: the production loading screen waits for the bake.
test("N12 v7 production start bakes the sector before the game screen [D]", async ({ page }) => {
    test.setTimeout(150_000);
    const errors = collectErrors(page);
    const bakes = [];
    page.on("console", async (message) => {
        if (!message.text().startsWith("[ORION-9] bake")) return;
        const value = await message.args()[1]?.jsonValue().catch(() => null);
        if (value) bakes.push(value);
    });
    const workerRequests = [];
    page.on("request", (request) => {
        if (/bake-worker\.js/.test(request.url())) workerRequests.push(request.url());
    });
    await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
            window.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
        });
        // Order of events: the debug bake log against the end of the loading screen.
        window.__bakeLoggedAt = [];
        const info = console.info.bind(console);
        console.info = (...args) => {
            if (typeof args[0] === "string" && args[0].startsWith("[ORION-9] bake")) {
                window.__bakeLoggedAt.push(performance.now());
            }
            info(...args);
        };
        window.__loading = { shownAt: null, hiddenAt: null };
        document.addEventListener("DOMContentLoaded", () => {
            const screen = document.getElementById("loading-screen");
            new MutationObserver(() => {
                const hidden = screen.classList.contains("hidden");
                if (!hidden && window.__loading.shownAt === null) window.__loading.shownAt = performance.now();
                if (hidden && window.__loading.shownAt !== null && window.__loading.hiddenAt === null) {
                    window.__loading.hiddenAt = performance.now();
                }
            }).observe(screen, { attributes: true, attributeFilter: ["class"] });
        });
    });
    await page.goto("/?debug=1");
    await page.locator("#player-name").fill("Pečení QA");
    // main.js wires the menu only after every stream install (R-INT8); the v7 world and
    // look load their modules first, so an early click can go unheard: retry it.
    await expect(async () => {
        await page.locator("#join-btn").click();
        await expect(page.locator("#start-btn")).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 30_000 });
    await page.locator("#start-btn").click();
    // The loading sequence awaits level.lighting.ready (bake) before the prewarm and the
    // game screen. Headless Chromium cannot lock the pointer, so the game may land on the
    // pause screen right after the game screen: wait for the end of the loading screen.
    // (A's GPU tier picks LOW · DIRECT in SwiftShader with the pool pipeline: no composer.)
    await page.waitForFunction(() => window.__loading.hiddenAt !== null, null, { timeout: 90_000 });
    await expect(page.locator("#render-stats")).toContainText("FPS", { timeout: 30_000 });
    await expect.poll(() => bakes.length, { timeout: 10_000 }).toBeGreaterThan(0);
    const order = await page.evaluate(() => ({ bakes: window.__bakeLoggedAt, loading: window.__loading }));
    expect(order.bakes.length).toBeGreaterThan(0);
    expect(order.bakes[0]).toBeGreaterThan(order.loading.shownAt);
    expect(order.bakes[0]).toBeLessThan(order.loading.hiddenAt);
    expect(bakes[0]).toMatchObject({ level: 1, mode: "worker" });
    expect(bakes[0].ms).toBeGreaterThan(0);
    // SwiftShader runs the low profile (A's GPU tier): coarser 2 m shell cells than high.
    expect(bakes[0].vertices).toBeGreaterThan(20_000);
    expect(bakes[0].fixtures).toBeGreaterThan(10);
    expect(workerRequests.length).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    expect(errors.filter((text) => /Content Security Policy|Refused to|bake|texture|post chain/i.test(text))).toEqual([]);
});

// TEST-1: ?test=1&render=full draws the PRODUCTION content (LOOK without LOOK_TEST_OVERRIDES):
// textures from the module workers at the profile size, the baked bounce light from the bake
// worker, the dressing kit, light cones and dust. Plain ?test=1 keeps the lean test profile.
// GPU gates (scripts/perf-probe.mjs, N1, N11) and visual checks therefore see what the game
// draws. Sector 5 was the review's example: its kit density read 0 with 76 pit skirts only.
test("TEST-1 render=full builds the production content, plain test mode the lean profile [D]", async ({ page }) => {
    test.setTimeout(180_000);
    const errors = collectErrors(page);
    await page.setViewportSize({ width: 640, height: 400 });
    await page.addInitScript(() => localStorage.setItem("orion_quality", "high"));
    const read = () => page.evaluate(async () => {
        const game = window.__game;
        await game.skipToLevel(5);
        // Production content arrives from workers: wait for the texture sets and the bake.
        const started = performance.now();
        while (performance.now() - started < 60_000) {
            const stats = game.getVisualStats();
            if (stats.bake?.mode !== "pending" && !(stats.texturePending > 0)) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        game.renderFrames(3);
        const stats = game.getVisualStats();
        return {
            look: stats.lighting.look,
            bake: stats.bake,
            dressing: stats.dressing,
            texturePending: stats.texturePending,
            textureWorkers: stats.textureWorkers,
            quality: game.getRenderStats().quality,
            waitedMs: Math.round(performance.now() - started),
        };
    });

    await openTestGame(page, { render: "full" });
    const full = await read();
    console.log(`[TEST-1] full: ${JSON.stringify({ look: full.look, bake: full.bake?.mode, items: full.dressing?.items, waitedMs: full.waitedMs })}`);
    expect(full.quality).toBe("high");
    expect(full.look.lean).toBe(false);
    expect(full.look.textureSize).toBeGreaterThanOrEqual(512);
    expect(full.look.kitDensity).toBeGreaterThan(0);
    expect(full.look.lightCones).toBeGreaterThan(0);
    expect(full.look.dustMotes).toBeGreaterThan(0);
    expect(full.texturePending).toBe(0);
    expect(full.textureWorkers).toBeGreaterThan(0);
    // The bake ran (worker, or the main-thread fallback when the worker failed): never "constant".
    expect(full.bake.mode).toBe("baked");
    expect(full.dressing.density).toBeGreaterThan(0);
    expect(full.dressing.items).toBeGreaterThan(full.dressing.byKey.gratePit + 100);
    for (const key of ["pipe", "panelInset", "wallVent"]) {
        expect(full.dressing.byKey[key], key).toBeGreaterThan(0);
    }

    await openTestGame(page);
    const lean = await read();
    expect(lean.look.lean).toBe(true);
    expect(lean.look.textureSize).toBeLessThanOrEqual(128);
    expect(lean.look).toMatchObject({ kitDensity: 0, bake: false, lightCones: 0, dustMotes: 0 });
    expect(lean.bake.mode).toBe("constant");
    expect(lean.dressing.items).toBe(lean.dressing.byKey.gratePit);
    expect(errors).toEqual([]);
});

// D8 [D] (04 §19, 01 §5): the dressing of the v7 station keeps the high profile in the
// draw-call budget. ?render=full builds the production dressing with the sector (TEST-1); the
// test strips it (density 0) to bake once without the kit and then dresses S9 again at the
// high density through the test API. Gates of
// RENDER_BUDGET: room views of S9 after prewarm, main ≤ budget, shadow ≤ budget,
// main + shadow ≤ total − post (the post chain is counted by D6/A). Labels and kit materials
// compile nothing new, the bake takes the kit (module worker), the space backdrop is
// drawn behind the windows, and the page has no CSP violation.
test("D8 v7 dressing details sector 9 within the draw-call budget [D]", async ({ page }) => {
    test.setTimeout(240_000);
    const errors = collectErrors(page);
    await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
            window.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
        });
    });
    await page.setViewportSize({ width: 480, height: 300 });
    await page.addInitScript(() => localStorage.setItem("orion_quality", "high"));
    await openTestGame(page, { render: "full" });
    const calls = RENDER_BUDGET.drawCalls.high;
    const result = await page.evaluate(async () => {
        const game = window.__game;
        await game.skipToLevel(9);
        // TEST-1: the sector arrives with the production dressing of the high profile.
        const production = game.getVisualStats();
        // Bake once without the dressing: starts the module worker and gives the vertex count.
        game.rebuildDressingForTest(0);
        const plain = await game.runBakeForTest();
        await game.prewarm();
        const before = game.getVisualStats();
        const dressing = game.rebuildDressingForTest(1);
        game.renderFrames(2);
        game.resetPerf();
        const programs0 = game.getRenderStats().programs;
        const rooms = game.getRooms();
        const views = [];
        const points = 8;
        for (let k = 0; k < points; k += 1) {
            const room = rooms[Math.round((k * (rooms.length - 1)) / (points - 1))];
            game.setPlayerPos(room.anchor.x, room.anchor.z);
            for (let dir = 0; dir < 4; dir += 1) {
                game.setViewForTest((dir * Math.PI) / 2, 0);
                const measured = game.measureDrawCalls();
                views.push({ room: room.id, kind: room.kind, dir, main: measured.main, shadow: measured.shadow, total: measured.total, post: measured.post, triangles: measured.triangles });
            }
        }
        const perf = game.getPerf();
        const programs1 = game.getRenderStats().programs;
        const baked = await game.runBakeForTest();
        game.renderFrames(2);
        return {
            plain: { vertices: plain.vertices, worker: plain.worker },
            production: { dressing: production.dressing, look: production.lighting.look },
            before: { dressing: before.dressing, labels: before.labels },
            dressing,
            after: game.getVisualStats(),
            views,
            programs0,
            programs1,
            programs2: game.getRenderStats().programs,
            compileEvents: perf.compileEvents,
            recentCompiles: perf.recentCompiles,
            baked,
        };
    });
    // ?render=full: the production kit of the high profile is there from the start (TEST-1).
    expect(result.production.look).toMatchObject({ lean: false, kitDensity: 1, bake: true });
    expect(result.production.dressing.items).toBeGreaterThan(250);
    // Density 0: no kit (only the pit skirts under grated floors).
    expect(result.before.dressing.items).toBe(result.before.dressing.byKey.gratePit);
    // The rebuild at density 1 gives the production kit again. Not item for item: the first
    // build runs while the sector is being put together and places a few parts differently
    // than a rebuild of the finished sector (643 vs 649 parts in S9).
    expect(Math.abs(result.dressing.items - result.production.dressing.items))
        .toBeLessThanOrEqual(Math.ceil(result.production.dressing.items * 0.05));
    expect(result.dressing.items).toBeGreaterThan(250);
    expect(result.dressing.mergedMeshes).toBeGreaterThan(50);
    for (const key of ["pilaster", "pipe", "cableSag", "elecBox", "wallTerminal", "panelInset", "wallVent", "label", "floorHatch"]) {
        expect(result.dressing.byKey[key], key).toBeGreaterThan(0);
    }
    expect(result.after.labels).toBeGreaterThan(10);
    expect(result.after.lighting.backdrop).toBe(true);
    // Draw calls with the dressing (01 §5 gates of the high profile).
    const max = (key) => Math.max(...result.views.map((view) => view[key]));
    const worst = (key) => JSON.stringify(result.views.reduce((a, b) => (b[key] > a[key] ? b : a)));
    const summary = `main ${max("main")} shadow ${max("shadow")} post ${max("post")} total ${max("total")} triangles ${max("triangles")} `
        + `programs ${result.programs1}, ${result.dressing.items} parts, +${result.dressing.newMeshes} meshes, ${result.dressing.mergedMeshes} merged`;
    test.info().annotations.push({ type: "D8 S9 high", description: summary });
    console.log(`[D8] ${summary}`);
    expect(max("main"), worst("main")).toBeLessThanOrEqual(calls.main);
    expect(max("shadow"), worst("shadow")).toBeLessThanOrEqual(calls.shadow);
    expect(Math.max(...result.views.map((view) => view.main + view.shadow))).toBeLessThanOrEqual(calls.total - calls.post);
    expect(max("triangles")).toBeLessThanOrEqual(RENDER_BUDGET.triangles.high);
    // No program compiles for the kit, the labels or the backdrop after prewarm.
    expect(result.programs1).toBe(result.programs0);
    expect(result.compileEvents, JSON.stringify(result.recentCompiles)).toBe(0);
    expect(result.programs1).toBeLessThanOrEqual(RENDER_BUDGET.programs.high);
    // The bake takes the dressing (module worker, more vertices than without it).
    expect(result.baked.mode, JSON.stringify(result.baked)).toBe("baked");
    expect(result.baked.worker, JSON.stringify(result.baked.client)).toBe(true);
    expect(result.baked.vertices).toBeGreaterThan(result.plain.vertices + 50_000);
    expect(result.programs2).toBe(result.programs0);
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    expect(errors).toEqual([]);
});

// D9 (04 §20.2 "N11 [D]", 01 §4.9 test 15): with the v7 effects (particle and decal pools,
// pooled legacy sprites and burst handles) and the procedural viewmodel, sustained fire of
// every weapon into the walls and a barrel explosion allocate nothing after the warm-up;
// decals and particles were really drawn.
test("D9 visual systems allocate nothing while firing (04 N11) [D]", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = collectErrors(page);
    // Light, program and allocation counts do not depend on the resolution; a small viewport
    // keeps SwiftShader fast (F2-4, suite time budget of 05 §7.4).
    await page.setViewportSize({ width: 640, height: 400 });
    await openTestGame(page, { render: "full" });
    await page.evaluate(async () => {
        const game = window.__game;
        game.setGodmode(true);
        // The weapons join the prewarm only when the session uses them (F2: player.js).
        if (!game.setViewmodelForTest(true)?.on) throw new Error("no v7 viewmodel");
        await game.prewarm();
        game.unlockAllWeapons();
        window.__n11 = { clock: 5000 };
    });
    const burst = (count) => page.evaluate(async (shots) => {
        const game = window.__game;
        const frame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));
        const samples = [];
        for (let index = 0; index < shots; index += 1) {
            window.__n11.clock += 1;
            game.shoot(window.__n11.clock);
            game.resetFrameAllocations();
            await frame();
            await frame();
            samples.push(game.getFrameAllocations());
            game.tickGame(0.12); // projectiles reach the walls, the pulse rifle cools down
        }
        return samples;
    }, count);
    // Warm-up of every weapon (pools of the player and of the effects fill).
    for (const key of ["Digit1", "Digit2", "Digit3"]) {
        await page.keyboard.press(key);
        await burst(6);
    }
    await page.keyboard.press("Digit1");
    await page.evaluate(() => window.__game.resetPerf());
    const samples = [];
    for (const key of ["Digit1", "Digit2", "Digit3", "Digit1"]) {
        await page.keyboard.press(key);
        samples.push(...await burst(8));
    }
    const result = await page.evaluate(async () => {
        const game = window.__game;
        const frame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));
        const exploded = game.shootBarrel(0);
        for (let index = 0; index < 4; index += 1) {
            game.tickGame(1 / 30);
            await frame();
        }
        const stats = game.getVisualStats();
        return { exploded, perf: game.getPerf(), stats, lights: game.getRenderStats().lights };
    });
    expect(Math.max(...samples)).toBe(0);
    expect(result.perf.allocations).toBe(0);
    expect(result.exploded).toBe(true);
    expect(result.stats.decals).toBeGreaterThan(0);
    expect(result.stats.particlesPeak).toBeGreaterThan(0);
    expect(result.stats.fx.impacts).toBeGreaterThan(0);
    // F2 (R-INT2): the barrel emits the bus event "explosion"; no legacy shockwave any more.
    expect(result.stats.fx.explosions).toBeGreaterThanOrEqual(1);
    expect(result.stats.fx.legacyShockwaves).toBe(0);
    expect(result.stats.fx.handleAllocations).toBe(0);
    expect(result.stats.viewmodel.shots).toBeGreaterThan(20);
    expect(result.stats.viewmodel.drawCalls).toBeLessThanOrEqual(4);
    expect(errors).toEqual([]);
});

// D9/D10 + N1 (05 §7.1, 04 §16): after prewarm with ?render=full, the effects pools (every
// decal kind, smoke, glow, fragments, steam), the legacy adapter, the viewmodel (three
// weapons, flash star, shells, display) and enemy deaths compile no shader program.

// N1 [D] (05 §7.1, 04 §19 D11): A's N1 sequence with the v7 look in the lean test profile and
// with ?render=full (composer, shadows, high). prewarm() compiles every D specimen (surfaces,
// lenses, effect pools and sprites, v7 viewmodel, post chain); after it nothing compiles through
// the AO switch (full), every weapon of the v7 viewmodel, every enemy type (elite and normal,
// with the death effects), the airlock, a barrel explosion, the turret, the self-destruct sequence, every
// D9 effect, the flashlight and a hit on the player (full). The light set stays the session's
// and the full profile stays within RENDER_BUDGET.programs.high. Replaces the D6 and D9/D10
// prewarm tests of F1 (same steps, now in one sequence per profile) and, since F2-4, A's copy
// of N1 in render-perf.spec.js (same steps without the D extras; its prewarm asserts are here).
for (const [profile, render] of [
    ["lean test profile", undefined],
    ["full render profile", "full"],
]) {
    test(`N1 no shader compilation after prewarm with the v7 look (${profile}) [D]`, async ({ page }) => {
        test.setTimeout(300_000);
        const errors = collectErrors(page);
        // Program counts do not depend on the resolution; a small viewport keeps SwiftShader fast.
        await page.setViewportSize({ width: 640, height: 400 });
        await openTestGame(page, { render });
        const prewarm = await page.evaluate(async () => {
            const game = window.__game;
            game.setGodmode(true);
            await game.skipToLevel(9, { spawnEnemies: true });
            // F1: the v7 viewmodel joins the prewarm when the session uses it (F2: player.js, R-A6).
            if (!game.setViewmodelForTest(true)?.on) throw new Error("no v7 viewmodel");
            const report = await game.prewarm();
            game.renderFrames(3);
            const stats = game.getRenderStats();
            const state = {
                p0: stats.programs,
                quality: stats.quality,
                l0: game.getLightPool().inScene,
                clock: 1000,
                growth: [],
                check(step) {
                    const programs = game.getRenderStats().programs;
                    if (programs !== state.p0) state.growth.push({ step, programs, recent: game.getPerf().recentCompiles });
                },
            };
            window.__n1v7 = state;
            game.resetPerf();
            game.unlockAllWeapons();
            return { ...report, programs: stats.programs, quality: stats.quality };
        });
        const summary = `${profile}: ${prewarm.programs} programs (${prewarm.quality}), prewarm ${Math.round(prewarm.ms)} ms`;
        test.info().annotations.push({ type: "N1 v7 programs", description: summary });
        console.log(`[N1 v7] ${summary}`);
        expect(prewarm.specimens).toBeGreaterThan(0);
        expect(prewarm.programsAfter).toBeGreaterThanOrEqual(prewarm.programsBefore);
        expect(prewarm.session.failedSpecimens).toEqual([]);
        expect(prewarm.postPasses).toBe(render === "full");
        expect(prewarm.shadows).toBe(render === "full");
        if (render === "full") {
            expect(prewarm.quality).toBe("high");
            expect(prewarm.programs).toBeLessThanOrEqual(RENDER_BUDGET.programs.high);
            // AO switches with uniforms only (adaptive resolution, 01 §4.7).
            await page.evaluate(() => {
                const game = window.__game;
                if (game.setAmbientOcclusion(false) !== false) throw new Error("AO did not switch off");
                game.renderFrames(2);
                if (game.getVisualProfile().aoMode !== "off") throw new Error("aoMode still on");
                if (game.setAmbientOcclusion(true) !== true) throw new Error("AO did not switch on");
                game.renderFrames(2);
                window.__n1v7.check("ao off/on");
            });
        }

        // Every weapon of the v7 viewmodel: switch (0.25 s), 6 shots a cooldown apart, impacts.
        for (const [key, weapon] of [["Digit1", "pulse"], ["Digit2", "shotgun"], ["Digit3", "flamethrower"]]) {
            await page.keyboard.press(key);
            expect(await page.evaluate(() => window.__game.getState().weapon)).toBe(weapon);
            await page.evaluate((name) => {
                const game = window.__game;
                const n1 = window.__n1v7;
                game.tickGame(0.3);
                for (let index = 0; index < 6; index += 1) {
                    n1.clock += 1;
                    game.shoot(n1.clock);
                    game.tickGame(0.05);
                    game.renderFrames(1);
                }
                game.tickGame(0.1);
                game.renderFrames(2);
                n1.check(`weapon ${name}`);
            }, weapon);
        }
        const viewmodel = await page.evaluate(() => window.__game.getVisualStats().viewmodel);
        expect(viewmodel.drawCalls).toBeLessThanOrEqual(4);
        expect(viewmodel.shellsEjected).toBeGreaterThan(0);

        await page.evaluate(() => {
            const game = window.__game;
            const n1 = window.__n1v7;
            const start = game.getPlayerStart();
            // Every enemy type, elite then normal; the kill spawns the death effects.
            for (const type of game.getEnemyTypes()) {
                for (const elite of [true, false]) {
                    const id = game.spawnEnemyForTest(type, start.x + 4, start.z, { elite });
                    if (id === null) throw new Error(`could not spawn ${type}`);
                    game.renderFrames(2);
                    n1.check(`spawn ${type}${elite ? " elite" : ""}`);
                    game.damageEnemyForTest(id, 1e6);
                    game.tickGame(0.1);
                    game.renderFrames(2);
                    n1.check(`kill ${type}${elite ? " elite" : ""}`);
                }
            }
            // V8 (CORR-3): the decompression wind of the airlock (S9 has one) is the shared
            // points material of systems.js with its warm-up specimen: nothing compiles.
            const airlock = game.getFeatures().airlock;
            if (!airlock) throw new Error("S9 has no airlock");
            game.setPlayerPos(airlock.x, airlock.z);
            game.interact();
            game.tickGame(0.1);
            game.renderFrames(2);
            if (!game.getState().airlockUsed) throw new Error("airlock not used");
            n1.check("airlock");
            game.tickGame(0.5);
            game.renderFrames(2);
            n1.check("airlock wind");
            game.setPlayerPos(start.x, start.z);
            // Barrel explosion, turret kit pickup and placement, self-destruct.
            if (!game.shootBarrel(0)) throw new Error("no barrel to explode");
            game.tickGame(0.1);
            game.renderFrames(2);
            n1.check("barrel explosion");
            const kit = game.getPickups().find((pickup) => pickup.kind === "turret");
            if (!kit) throw new Error("S9 has no turret kit");
            game.setPlayerPos(kit.position.x, kit.position.z);
            game.tickGame(0.2);
            game.setPlayerPos(start.x, start.z);
            game.placeTurret();
            if (!game.getState().turretActive) throw new Error("turret not placed");
            game.tickGame(0.5);
            game.renderFrames(2);
            n1.check("turret");
            game.startSelfDestruct();
            game.tickGame(0.5);
            game.renderFrames(3);
            n1.check("self-destruct");
        });

        // Every D9 effect directly (the bus events of R-INT2 / R-C2 do not exist yet), the flashlight.
        const effects = await page.evaluate(() => {
            const game = window.__game;
            const start = game.getPlayerStart();
            const at = { x: start.x, z: start.z - 3 };
            game.fxForTest("impact", { x: at.x, y: 1.2, z: at.z, nx: 0, ny: 0, nz: 1, weapon: "pulse" });
            game.fxForTest("impact", { x: at.x + 0.3, y: 1.2, z: at.z, nx: 0, ny: 0, nz: 1, weapon: "shotgun" });
            for (let index = 0; index < 12; index += 1) game.fxForTest("impact", { x: at.x - 0.3, y: 1, z: at.z, nx: 0, ny: 0, nz: 1, weapon: "flamethrower" });
            game.fxForTest("hit", { x: at.x, y: 1, z: at.z, dirX: 0, dirZ: 1 });
            game.fxForTest("acid", { x: at.x + 1, y: 0.2, z: at.z, size: 0.8 });
            game.fxForTest("death", { x: at.x - 1, z: at.z, boss: true });
            game.fxForTest("explosion", { x: at.x, y: 0.5, z: at.z - 1 });
            game.renderFrames(2);
            game.tickGame(0.5);
            game.renderFrames(2);
            window.__n1v7.check("effects");
            game.setFlashlight(false);
            game.renderFrames(2);
            game.setFlashlight(true);
            game.tickGame(0.3);
            game.renderFrames(2);
            window.__n1v7.check("flashlight");
            return game.getVisualStats().fx;
        });
        expect(effects.decals.multiply).toBeGreaterThan(0);
        expect(effects.decals.lit).toBeGreaterThan(0);
        expect(effects.deaths).toBeGreaterThan(0);

        if (render === "full") {
            // A hit on the player drives the final pass's damage tint (uniforms only).
            const hit = await page.evaluate(() => {
                const game = window.__game;
                game.setGodmode(false);
                const start = game.getPlayerStart();
                game.setPlayerPos(start.x, start.z);
                const hp = game.getHP();
                const id = game.spawnEnemyForTest("crawler", start.x + 1.2, start.z, {});
                for (let index = 0; index < 60 && game.getHP() >= hp; index += 1) {
                    game.tickGame(0.05);
                    game.renderFrames(1);
                }
                const damaged = game.getHP() < hp;
                game.renderFrames(1);
                const post = game.getVisualProfile().post;
                game.setGodmode(true);
                if (id !== null) game.damageEnemyForTest(id, 1e6);
                game.tickGame(0.1);
                game.renderFrames(2);
                window.__n1v7.check("player hit");
                return { damaged, damage: post.damage };
            });
            if (hit.damaged) expect(hit.damage).toBeGreaterThan(0);
        }

        const result = await page.evaluate(() => ({
            growth: window.__n1v7.growth,
            p0: window.__n1v7.p0,
            l0: window.__n1v7.l0,
            programs: window.__game.getRenderStats().programs,
            inScene: window.__game.getLightPool().inScene,
            perf: window.__game.getPerf(),
        }));
        expect(result.growth).toEqual([]);
        expect(result.programs).toBe(result.p0);
        expect(result.perf.compileEvents, JSON.stringify(result.perf.recentCompiles)).toBe(0);
        expect(result.perf.programsBaseline).toBeGreaterThan(0);
        expect(result.inScene).toEqual(result.l0);
        expect(errors).toEqual([]);
    });
}

// REN-2 (hotfix v7.1): the window panes mirrored the pool's point lights and the flashlight as
// burnt highlights with a bloom halo. The glass now limits its reflections with a soft knee in
// its own shader (render/materials-v7.js GLASS_LOOK, applyGlassPatch). The brightness itself is
// measured on a GPU (see the hotfix notes); here: the patched glass is one program of the sector
// prewarm on both profiles, the program budget holds, and looking at the windows with the
// flashlight on and off compiles nothing.
for (const quality of ["high", "low"]) {
    test(`REN-2 window glass keeps one prewarmed program and its capped glint (${quality}) [D]`, async ({ page }) => {
        test.setTimeout(180_000);
        const errors = collectErrors(page);
        await page.setViewportSize({ width: 640, height: 400 });
        await page.addInitScript((value) => localStorage.setItem("orion_quality", value), quality);
        await openTestGame(page, { render: "full" });
        const result = await page.evaluate(async () => {
            const game = window.__game;
            await game.skipToLevel(3);
            game.setGodmode(true);
            await game.prewarm();
            game.renderFrames(2);
            game.resetPerf();
            const before = game.getVisualStats({ programs: true });
            const programs0 = game.getRenderStats().programs;
            const rooms = game.getRooms().filter((room) => room.tags.includes("window"));
            const views = [];
            for (const room of rooms.slice(0, 5)) {
                game.setPlayerPos(room.anchor.x, room.anchor.z);
                game.tickGame(0.6);
                for (const flashlight of [true, false]) {
                    game.setFlashlight(flashlight);
                    for (let dir = 0; dir < 8; dir += 1) {
                        game.setViewForTest((dir / 8) * Math.PI * 2, 0.05);
                        game.renderFrames(1);
                    }
                    views.push({ room: room.id, flashlight, programs: game.getRenderStats().programs });
                }
            }
            const perf = game.getPerf();
            return {
                quality: game.getRenderStats().quality,
                windows: rooms.length,
                programs0,
                glass: before.programList.filter((program) => program.custom === "orion-glass-v1"),
                views,
                compileEvents: perf.compileEvents,
                recentCompiles: perf.recentCompiles,
            };
        });
        expect(result.quality).toBe(quality);
        expect(result.windows, "rooms with windows in sector 3").toBeGreaterThan(0);
        expect(result.glass, "glass programs after the prewarm").toHaveLength(1);
        expect(result.glass[0].usedTimes).toBeGreaterThan(0);
        expect(result.programs0).toBeLessThanOrEqual(RENDER_BUDGET.programs[quality]);
        result.views.forEach((view) => expect(view.programs, `${view.room} flashlight ${view.flashlight}`).toBe(result.programs0));
        expect(result.compileEvents, JSON.stringify(result.recentCompiles)).toBe(0);
        expect(errors).toEqual([]);
    });
}
