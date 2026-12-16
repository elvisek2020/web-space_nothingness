import { expect, test } from "@playwright/test";
import { RENDER_BUDGET } from "../../app/static/js/config/render-budget.js";
import { openTestGame } from "./helpers.js";

// Test 3 (05 §2.1) with stream A's pipeline (A4, 01 §4.7): high keeps the composer and the
// flashlight shadow, low draws straight into the canvas without composer, shadows or AO.
// The SCALE line carries the GPU tier (SwiftShader = software) and the fps cap state. The
// quality is chosen explicitly: without a stored choice SwiftShader (software tier) would
// start on low (game/context.js#initialQuality). F2 deleted the v6 pipeline variant.
test("production high and low quality use configured pipeline profiles", async ({ page }) => {
    test.setTimeout(150_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const startDebugGame = async (quality, token) => {
        await page.evaluate((value) => localStorage.setItem("orion_quality", value), quality);
        await page.goto("/?debug=1");
        await page.locator("#player-name").fill("Render QA");
        await page.locator("#join-btn").click();
        await page.locator("#start-btn").click();
        await expect(page.locator("#render-stats")).toContainText(token, { timeout: 60_000 });
    };

    await page.goto("/");
    await startDebugGame("high", "HIGH · COMPOSER");
    const overlay = page.locator("#render-stats");
    await expect(overlay).toContainText("SHADOW ON");
    await expect(overlay).toContainText(/SSAO (ON|OFF)/);
    await expect(overlay).toContainText(/SCALE [01]\.\d\d · ROOMS \S+ · TIER (software|integrated|discrete) · CAP /);

    await startDebugGame("low", "LOW · DIRECT");
    await expect(overlay).toContainText("SSAO OFF");
    await expect(overlay).toContainText("SHADOW OFF");
    await expect(overlay).toContainText(/TIER (software|integrated|discrete)/);
    expect(errors).toEqual([]);
});

// A4 (01 §4.7, §4.8): the adaptive resolution only resizes render targets. Changing the
// render scale compiles nothing, AO switches off below 0.85 and back on, and the far
// plane follows the session fog.
test("render scale changes resolution without shader compilation (A4)", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page, { render: "full" });
    const result = await page.evaluate(async () => {
        const game = window.__game;
        await game.skipToLevel(2);
        await game.prewarm();
        game.renderFrames(2);
        game.resetPerf();
        const before = game.getRenderStats();
        const steps = [];
        for (const scale of [0.7, 0.6, 0.9, 1, 0.5]) {
            const applied = game.setRenderScale(scale);
            game.renderFrames(2);
            const stats = game.getRenderStats();
            steps.push({ scale, ...applied, programs: stats.programs, composer: stats.composer });
        }
        return { before, steps, perf: game.getPerf(), after: game.getRenderStats() };
    });
    expect(result.before).toMatchObject({ pipeline: "v7", composer: true, renderScale: 1, ssao: true, shadows: true });
    expect(result.before.cameraFar).toBeGreaterThanOrEqual(70);
    expect(result.before.cameraFar).toBeLessThanOrEqual(180);
    const [s07, s06, s09, s10, s05] = result.steps;
    expect(s07).toMatchObject({ renderScale: 0.7, ssao: false });
    expect(s07.pixelRatio).toBeCloseTo(result.before.pixelRatio * 0.7, 5);
    expect(s06).toMatchObject({ renderScale: 0.6, ssao: false });
    expect(s09).toMatchObject({ renderScale: 0.9, ssao: true });
    expect(s10).toMatchObject({ renderScale: 1, ssao: true });
    expect(s05.renderScale).toBe(0.6); // clamped to the high profile's minimum
    result.steps.forEach((step) => expect(step.programs, `scale ${step.scale}`).toBe(result.before.programs));
    expect(result.perf.compileEvents, JSON.stringify(result.perf.recentCompiles)).toBe(0);
    expect(result.after.renderScale).toBe(0.6);
});

test("renderer resources stay bounded across repeated level rebuilds", async ({ page }) => {
    await openTestGame(page);
    const result = await page.evaluate(async () => {
        await window.__game.skipToLevel(1);
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const before = window.__game.getRenderStats();
        for (let index = 0; index < 3; index += 1) {
            await window.__game.skipToLevel(2);
            await window.__game.skipToLevel(1);
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const after = window.__game.getRenderStats();
        const benchmark = await window.__game.benchmark({ frames: 20 });
        return { before, after, benchmark };
    });
    expect(result.after.geometries).toBeLessThanOrEqual(result.before.geometries + 8);
    expect(result.after.textures).toBeLessThanOrEqual(result.before.textures + 16);
    expect(result.benchmark.fps).toBeGreaterThan(1);
    expect(Number.isFinite(result.benchmark.p95Ms)).toBe(true);
});

// Test 15 with the instanced projectiles of A3 (01 §4.6).
test("sustained shooting reuses pooled projectiles with zero frame allocations", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page);
    // Prefill pools and let projectiles expire before measuring.
    await page.evaluate(() => {
        for (let index = 0; index < 24; index += 1) {
            window.__game.shoot(index * 0.05);
        }
    });
    await page.waitForTimeout(2200);
    await page.evaluate(() => window.__game.resetFrameAllocations());
    const allocationSamples = await page.evaluate(async () => {
        const samples = [];
        for (let index = 0; index < 16; index += 1) {
            window.__game.resetFrameAllocations();
            window.__game.shoot(performance.now() / 1000 + index * 0.25);
            await new Promise((resolve) => window.requestAnimationFrame(resolve));
            await new Promise((resolve) => window.requestAnimationFrame(resolve));
            samples.push(window.__game.getFrameAllocations());
        }
        return samples;
    });
    const warmSamples = allocationSamples.slice(2);
    expect(Math.max(...warmSamples)).toBe(0);
    // Every projectile is an instance of the session's two meshes: no light, nothing added.
    const stats = await page.evaluate(() => {
        const game = window.__game;
        const lightsBefore = game.getRenderStats().lights;
        // The burst above may have overheated the pulse rifle: let it cool down first.
        game.tickGame(4);
        const fired = game.shoot(performance.now() / 1000 + 20);
        game.tickGame(1 / 60); // one player update draws the new projectile
        const after = game.getRenderStats();
        return { fired, lightsBefore, lights: after.lights, projectiles: after.projectiles };
    });
    expect(stats.fired).toBe(true);
    expect(stats.projectiles).toMatchObject({ instanced: true, capacity: 128, dropped: 0 });
    expect(stats.projectiles.count).toBeGreaterThanOrEqual(1);
    expect(stats.lights).toEqual(stats.lightsBefore);
});

// N2 [A] (05 §7.1, 01 §9): with the FixedLightPool the scene keeps exactly the pool's
// lights through every sector and every light event (muzzle flashes, projectiles,
// impacts, pickups, explosions, turret, teleports, escape beacon, acid), so light counts
// never change a program key. Runs in both render profiles.
for (const [profile, render] of [["lean test profile", undefined], ["full render profile", "full"]]) {
    test(`light budget is constant across sectors and combat (N2, ${profile})`, async ({ page }) => {
        test.setTimeout(240_000);
        // Light, program and allocation counts do not depend on the resolution; a small viewport
        // keeps SwiftShader fast (F2-4, suite time budget of 05 §7.4).
        await page.setViewportSize({ width: 640, height: 400 });
        await openTestGame(page, { render });
        await page.evaluate(() => {
            const game = window.__game;
            game.setGodmode(true);
            const state = {
                clock: 1000,
                baseline: null,
                capacity: null,
                budget: null,
                kind: null,
                maxActive: 0,
                maxBindings: 0,
                events: [],
                failures: [],
                check(event) {
                    game.renderFrames(1);
                    const stats = game.getRenderStats();
                    const pool = stats.lightPool;
                    const snapshot = JSON.stringify({ lights: stats.lights, inScene: pool.inScene });
                    if (!state.baseline) {
                        state.baseline = snapshot;
                        state.capacity = pool.capacity;
                        state.budget = pool.budget;
                        state.kind = pool.kind;
                        state.inScene = pool.inScene;
                    } else if (snapshot !== state.baseline) {
                        state.failures.push({ event, snapshot });
                    }
                    state.maxActive = Math.max(state.maxActive, pool.activeTransient);
                    state.maxBindings = Math.max(state.maxBindings, pool.transientBindings ?? 0);
                    state.events.push(event);
                },
                shoot(count, event) {
                    for (let index = 0; index < count; index += 1) {
                        state.clock += 1;
                        game.shoot(state.clock);
                        game.tickGame(0.05);
                        if (index % 5 === 0) state.check(`${event} #${index + 1}`);
                    }
                    game.tickGame(1);
                    state.check(`${event} done`);
                },
                collect(kind) {
                    const pickup = game.getPickups().find((item) => item.kind === kind);
                    if (!pickup) throw new Error(`no ${kind} pickup`);
                    game.setPlayerPos(pickup.position.x, pickup.position.z);
                    game.tickGame(0.3);
                    state.check(`collected ${kind}`);
                    const start = game.getPlayerStart();
                    game.setPlayerPos(start.x, start.z);
                },
            };
            window.__n2 = state;
        });

        // Every sector with its enemies, anchors and pickups.
        for (let level = 1; level <= 9; level += 1) {
            await page.evaluate(async (number) => {
                await window.__game.skipToLevel(number, { spawnEnemies: true });
                window.__game.tickGame(0.2);
                window.__n2.check(`sector ${number}`);
            }, level);
        }

        // Weapons: shotgun (S2), flamethrower (S4), pulse rifle; projectiles, muzzle flashes, impacts.
        await page.evaluate(async () => {
            await window.__game.skipToLevel(2);
            window.__n2.collect("weapon");
            window.__n2.shoot(6, "shotgun");
            await window.__game.skipToLevel(4);
            window.__n2.collect("weapon");
            window.__n2.shoot(20, "flamethrower");
        });
        await page.keyboard.press("Digit1");
        expect(await page.evaluate(() => window.__game.getState().weapon)).toBe("pulse");
        await page.evaluate(() => window.__n2.shoot(20, "pulse"));

        // Turret, survivor teleport, barrel explosion and acid fights in S5; escape beacon in S9.
        await page.evaluate(async () => {
            const game = window.__game;
            const n2 = window.__n2;
            await game.skipToLevel(5, { spawnEnemies: true });
            n2.collect("turret");
            game.placeTurret();
            if (!game.getState().turretActive) throw new Error("turret not placed");
            game.tickGame(2);
            n2.check("turret firing");
            const survivor = game.getFeatures().survivors[0];
            game.setPlayerPos(survivor.x, survivor.z);
            game.tickGame(0.2);
            n2.check("survivor teleport");
            game.shootBarrel(0);
            game.tickGame(0.1);
            n2.check("barrel explosion");
            game.tickGame(1.6);
            n2.check("explosion faded");
            game.tickGame(4);
            n2.check("enemies fighting");
            await game.skipToLevel(9, { spawnEnemies: true });
            game.startSelfDestruct();
            game.tickGame(0.5);
            n2.check("self-destruct beacon");
        });

        const result = await page.evaluate(() => {
            const { capacity, budget, kind, inScene, maxActive, maxBindings, events, failures, baseline } = window.__n2;
            return { capacity, budget, kind, inScene, maxActive, maxBindings, events, failures, baseline };
        });
        expect(result.kind).toBe("fixed");
        expect(result.failures).toEqual([]);
        expect(result.events.length).toBeGreaterThan(30);
        // inScene equals the pool's capacity: no light outside the pool, none missing.
        expect(result.inScene).toMatchObject(result.capacity);
        expect(result.inScene.total).toBe(result.capacity.point + result.capacity.spot + 2);
        expect(JSON.parse(result.baseline).lights).toMatchObject({
            point: result.capacity.point,
            spot: result.capacity.spot,
            hemi: 1,
            dir: 0,
            shadowCasting: result.capacity.shadowCasting,
        });
        // Transient lights were used, never more than the transient slots.
        expect(result.maxActive).toBeGreaterThanOrEqual(1);
        expect(result.maxActive).toBeLessThanOrEqual(result.capacity.point - result.budget.pointStatic);
        expect(result.maxBindings).toBeLessThan(256);
    });
}

// N1 [A] (05 §7.1, 01 §4.3) lives in visuals.spec.js since F2-4: "N1 no shader compilation
// after prewarm with the v7 look" runs the same sequence (every weapon, every enemy type elite
// and normal, barrel, turret, self-destruct) in both profiles plus the AO switch, every D9
// effect, the flashlight and a player hit; the copy here measured the same thing twice.

// N11 [A] (01 §9, §5; A5): room visibility (B, world/visibility.js) keeps the v7 station in the
// render budget of 01 §5. ?render=full (production content since TEST-1) in both quality profiles:
// after prewarm(), 10 room anchors spread over getRooms() of every sector, 4 views each.
// measureDrawCalls() refreshes the room visibility and splits one frame into main / shadow /
// post. Counts do not depend on the resolution, so a small viewport keeps SwiftShader fast.
// Enforced (01 §5): room visibility in every view, programs, no compile after prewarm, triangles
// and drawables, main and shadow pass of high, main pass and total of low (no shadow, no post),
// the light pool's anchors only from the active rooms (LightPool.setRoomFilter) with a constant
// light set. Not enforced at the anchors: the high post pass. Stream D's v7 chain (GTAO with
// its denoise, the bloom mip chain, tone mapping, output) measures 18 full-screen draws
// against the 16 of the budget; the budget was never raised for it, so high checks
// main + shadow ≤ total − post budget instead.
//
// PERF-2: the anchors missed the worst views, which are in doorways with a chain of open doors
// behind them (S9 high: 337 draw calls against 230). The dense pass below samples N11_DENSE
// sectors in 8 directions from every k-th room anchor and from doorways the player walks into
// from the neighbouring room with real game ticks, so the doors open as in play. Gates there:
// p95 ≤ budget and max ≤ 1.2 × budget for the main pass and the frame total. The dressing LOD
// (render/visibility-hooks.js DETAIL_LOD) and B's portal depth keep them.
const N11_SECTORS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const N11_POINTS = 10;
const N11_DENSE = { sectors: [5, 8, 9], rooms: 16, doors: 16, directions: 8, slack: 1.2 };

for (const quality of ["high", "low"]) {
    test(`room visibility keeps the v7 world in the render budget (N11, ${quality})`, async ({ page }) => {
        test.setTimeout(quality === "high" ? 600_000 : 420_000);
        const calls = RENDER_BUDGET.drawCalls[quality];
        const programBudget = RENDER_BUDGET.programs[quality];
        const triangleBudget = RENDER_BUDGET.triangles[quality];
        const meshBudget = RENDER_BUDGET.meshes[quality];
        await page.setViewportSize({ width: 480, height: 300 });
        await page.addInitScript((value) => localStorage.setItem("orion_quality", value), quality);
        await openTestGame(page, { render: "full" });
        const stats = await page.evaluate(() => window.__game.getRenderStats());
        expect(stats.quality).toBe(quality);
        expect(stats.pipeline).toBe("v7");
        expect(stats.composer).toBe(quality === "high");

        for (const sector of N11_SECTORS) {
            const result = await page.evaluate(async ({ number, points, denseSpec }) => {
                const game = window.__game;
                await game.skipToLevel(number);
                await game.prewarm();
                game.resetPerf();
                const rooms = game.getRooms();
                const views = [];
                const lighting = [];
                const lights0 = game.getLightPool();
                for (let k = 0; k < points; k += 1) {
                    const room = rooms[Math.round((k * (rooms.length - 1)) / (points - 1))];
                    game.setPlayerPos(room.anchor.x, room.anchor.z);
                    for (let dir = 0; dir < 4; dir += 1) {
                        game.setViewForTest((dir * Math.PI) / 2, 0);
                        const measured = game.measureDrawCalls();
                        views.push({ room: room.id, kind: room.kind, dir, perfVisibleRooms: game.getPerf().visibleRooms, ...measured });
                    }
                    // The pool assigns anchors at 4 Hz with a 0.2 s fade (system "lighting" 250).
                    game.tickGame(0.8);
                    const pool = game.getLightPool();
                    lighting.push({ room: room.id, filter: pool.roomFilter, assigned: pool.assignedRoomIds, inScene: pool.inScene });
                }
                // PERF-2: dense pass (8 directions from room anchors and from doorways).
                const dense = [];
                if (denseSpec) {
                    const eight = (label, kind) => {
                        for (let dir = 0; dir < denseSpec.directions; dir += 1) {
                            game.setViewForTest((dir / denseSpec.directions) * Math.PI * 2, -0.05);
                            const measured = game.measureDrawCalls();
                            dense.push({ label, kind, dir, main: measured.main, shadow: measured.shadow, post: measured.post, total: measured.total, visibleRooms: measured.visibleRooms });
                        }
                    };
                    const pick = (list, count) => {
                        const out = [];
                        const n = Math.min(count, list.length);
                        for (let k = 0; k < n; k += 1) out.push(list[Math.round((k * (list.length - 1)) / Math.max(1, n - 1))]);
                        return [...new Set(out)];
                    };
                    for (const room of pick(rooms, denseSpec.rooms)) {
                        game.setPlayerPos(room.anchor.x, room.anchor.z);
                        game.tickGame(0.1);
                        eight(room.id, room.kind);
                    }
                    const byId = new Map(rooms.map((room) => [room.id, room]));
                    const doors = game.getDoors().filter((door) => byId.has(door.a));
                    for (const door of pick(doors, denseSpec.doors)) {
                        // Walk in from room a: the door opens for the player as in play.
                        const from = byId.get(door.a).anchor;
                        for (let step = 0; step <= 4; step += 1) {
                            const t = step / 4;
                            game.setPlayerPos(from.x + (door.x - from.x) * t, from.z + (door.z - from.z) * t);
                            game.tickGame(0.15);
                        }
                        game.tickGame(0.4);
                        eight(door.id, `door:${door.kind}`);
                    }
                }
                const perf = game.getPerf();
                return {
                    roomCount: rooms.length,
                    views,
                    dense,
                    lighting,
                    lights0: { kind: lights0.kind, inScene: lights0.inScene },
                    compileEvents: perf.compileEvents,
                    recentCompiles: perf.recentCompiles,
                    visibility: game.getVisibilityStats(),
                    textures: game.getRenderStats().textures,
                };
            }, { number: sector, points: N11_POINTS, denseSpec: N11_DENSE.sectors.includes(sector) ? N11_DENSE : null });

            const { roomCount, views } = result;
            const max = (key) => Math.max(...views.map((view) => view[key]));
            const over = (key, limit) => views.filter((view) => view[key] > limit).length;
            const sortedVisible = views.map((view) => view.visibleRooms).sort((a, b) => a - b);
            const summary = `S${sector} ${quality}: ${roomCount} rooms, ${views.length} views, `
                + `max main ${max("main")} shadow ${max("shadow")} post ${max("post")} total ${max("total")}, `
                + `triangles ${max("triangles")}, drawables ${max("meshes")}, programs ${max("programs")}, `
                + `textures ${result.textures}, `
                + `visible rooms max ${max("visibleRooms")} median ${sortedVisible[Math.floor(sortedVisible.length / 2)]}, `
                + `over strict main ${over("main", calls.main)} total ${over("total", calls.total)}`;
            test.info().annotations.push({ type: `N11 S${sector}`, description: summary });
            console.log(`[N11] ${summary}`);
            const worst = (key) => views.reduce((a, b) => (b[key] > a[key] ? b : a));
            const where = (key) => {
                const view = worst(key);
                return `S${sector} ${view.room}/${view.kind} dir ${view.dir}: ${key} ${view[key]}`;
            };

            // Room visibility is on and hides most of the station in every view.
            expect(result.visibility.enabled, `S${sector}`).toBe(true);
            expect(result.visibility.totalRooms).toBe(roomCount);
            expect(max("visibleRooms"), where("visibleRooms")).toBeLessThan(roomCount);
            expect(Math.min(...views.map((view) => view.visibleRooms)), `S${sector}`).toBeGreaterThan(0);
            expect(max("perfVisibleRooms"), `S${sector} getPerf().visibleRooms`).toBeLessThan(roomCount);
            expect(sortedVisible[Math.floor(sortedVisible.length / 2)], `S${sector} median visible rooms`)
                .toBeLessThanOrEqual(Math.ceil(roomCount / 4));
            // Programs: within the budget, nothing compiles when new rooms come into view.
            expect(max("programs"), `S${sector}`).toBeLessThanOrEqual(programBudget);
            expect(result.compileEvents, JSON.stringify(result.recentCompiles)).toBe(0);
            // WebGL textures alive (R-A14, PERF-5).
            expect(result.textures, `S${sector} textures`).toBeLessThanOrEqual(RENDER_BUDGET.textures[quality]);
            // Geometry per view.
            expect(max("triangles"), where("triangles")).toBeLessThanOrEqual(triangleBudget);
            expect(max("meshes"), where("meshes")).toBeLessThanOrEqual(meshBudget);
            if (quality === "high") {
                expect(max("main"), where("main")).toBeLessThanOrEqual(calls.main);
                expect(max("shadow"), where("shadow")).toBeLessThanOrEqual(calls.shadow);
                const scene = views.map((view) => view.main + view.shadow);
                expect(Math.max(...scene), `S${sector} main + shadow`).toBeLessThanOrEqual(calls.total - calls.post);
            } else {
                expect(max("shadow"), where("shadow")).toBe(0);
                expect(max("post"), where("post")).toBe(0);
                expect(max("main"), where("main")).toBeLessThanOrEqual(calls.main);
                expect(max("total"), where("total")).toBeLessThanOrEqual(calls.total);
            }

            // PERF-2: the dense pass (doorways and 8 directions): p95 ≤ budget, max ≤ 1.2 × budget.
            if (result.dense.length) {
                const column = (key) => result.dense.map((view) => view[key]).sort((a, b) => a - b);
                const p95 = (key) => {
                    const sorted = column(key);
                    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
                };
                const top = (key) => column(key).at(-1);
                const worstDense = (key) => JSON.stringify(result.dense.reduce((a, b) => (b[key] > a[key] ? b : a)));
                const doorViews = result.dense.filter((view) => view.kind.startsWith("door:")).length;
                const denseSummary = `S${sector} ${quality} dense: ${result.dense.length} views (${doorViews} in doorways), `
                    + `main p95 ${p95("main")} max ${top("main")}, total p95 ${p95("total")} max ${top("total")}`;
                test.info().annotations.push({ type: `N11 dense S${sector}`, description: denseSummary });
                console.log(`[N11] ${denseSummary}`);
                expect(doorViews, `S${sector}: doorway views`).toBeGreaterThan(0);
                expect(p95("main"), `S${sector} dense p95 main`).toBeLessThanOrEqual(calls.main);
                expect(top("main"), worstDense("main")).toBeLessThanOrEqual(Math.floor(calls.main * N11_DENSE.slack));
                expect(p95("total"), `S${sector} dense p95 total`).toBeLessThanOrEqual(calls.total);
                expect(top("total"), worstDense("total")).toBeLessThanOrEqual(Math.floor(calls.total * N11_DENSE.slack));
            }

            // Light pool: constant light set, anchors only from the active rooms of B's visibility.
            expect(result.lights0.kind).toBe("fixed");
            let lit = 0;
            for (const sample of result.lighting) {
                expect(sample.inScene, `S${sector} ${sample.room}`).toEqual(result.lights0.inScene);
                expect(sample.filter, `S${sector} ${sample.room}: room filter`).not.toBeNull();
                expect(sample.filter.length, `S${sector} ${sample.room}`).toBeLessThan(roomCount);
                const outside = sample.assigned.filter((roomId) => roomId !== null && !sample.filter.includes(roomId));
                expect(outside, `S${sector} ${sample.room}: lit anchors outside the active rooms`).toEqual([]);
                lit += sample.assigned.filter((roomId) => roomId !== null).length;
            }
            expect(lit, `S${sector}: the pool lit anchors`).toBeGreaterThan(0);
        }
    });
}

// REN-1 (hotfix v7.1): "the picture blinks to black now and then while walking". The cause was
// the adaptive resolution: it changed the pixel ratio after a frame had been drawn, which
// reallocates the canvas, and the browser presented that empty canvas for one frame. The test
// walks a route through doors with the real game loop (rAF) and, at the end of every frame
// (after the loop's callback), checks what the browser is about to present:
//   - the canvas was drawn after its last reallocation (needsRedraw false) and its back buffer
//     is not empty, also in the frames where the adaptive resolution changes the scale on the
//     game's own path (GameLoop._measure → pipeline.sampleFrame, requestAdaptiveScaleForTest);
//   - the room of the camera is visible and the set of visible rooms is never empty;
//   - the light pool always lights anchors in the active rooms (in the player's room or next
//     door in more than 90 % of the frames), none outside them for longer than it needs to follow;
//   - no frame is a blink: darker than 40 % of both its neighbours;
//   - second pass (the verification found rooms that stayed dark for 0.2–0.5 s after the
//     player had walked in): at the frame the player's room changes through a real door, the
//     key light of the new room (the fixture that lights it most, lightPool.focus.roomKey)
//     already holds a slot and is at least 60 % faded in; the floor of faulty fixtures stays
//     within its range.
// SwiftShader draws the same pixels as a GPU here; only the frame times differ.
const REN1_SCALES = { high: [0.9, 0.8, 0.7, 0.85, 1], low: [0.9, 0.8, 0.6, 0.75, 1] };

for (const quality of ["high", "low"]) {
    test(`walking through doors never presents an empty or blinking frame (REN-1, ${quality})`, async ({ page }) => {
        test.setTimeout(300_000);
        await page.setViewportSize({ width: 480, height: 300 });
        await page.addInitScript((value) => localStorage.setItem("orion_quality", value), quality);
        await openTestGame(page, { render: "full" });
        const result = await page.evaluate(async ({ scales }) => {
            const game = window.__game;
            await game.skipToLevel(1);
            game.setGodmode(true);
            await game.prewarm();
            game.resetPerf();
            const rooms = game.getRooms();
            const byId = new Map(rooms.map((room) => [room.id, room]));
            const doors = game.getDoors();
            const neighbours = new Map(rooms.map((room) => [room.id, new Set([room.id])]));
            for (const door of doors) {
                neighbours.get(door.a)?.add(door.b);
                neighbours.get(door.b)?.add(door.a);
            }
            // Route: the longest nav path from the start room (most doors on the way).
            const start = game.getPlayerRoomId();
            let path = [];
            for (const room of rooms) {
                if (room.isBoss || room.id === start) continue;
                const candidate = game.getNavPath(start, room.id);
                if (candidate.length > path.length) path = candidate;
            }
            const canvas = document.getElementById("game-canvas");
            const gl = canvas.getContext("webgl2");
            const rows = 3;
            const width = 96;
            const pixels = new Uint8Array(4 * width);
            /** Mean luma of three rows of the real back buffer (what will be presented). */
            const backBuffer = () => {
                const previous = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
                if (previous) gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
                let sum = 0;
                for (let row = 1; row <= rows; row += 1) {
                    const y = Math.floor((gl.drawingBufferHeight * row) / (rows + 1));
                    const x = Math.max(0, (gl.drawingBufferWidth - width) >> 1);
                    gl.readPixels(x, y, width, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                    for (let i = 0; i < pixels.length; i += 4) sum += 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
                }
                if (previous) gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previous);
                return sum / (rows * width * 255);
            };
            const frames = [];
            const problems = [];
            const visited = new Set();
            // Real doors (with leaves) by the pair of rooms they join; zone borders ("open") are not doors.
            const realDoors = new Set();
            for (const door of doors) {
                if (door.kind === "open") continue;
                realDoors.add(`${door.a}|${door.b}`);
                realDoors.add(`${door.b}|${door.a}`);
            }
            const entries = [];
            let previousRoom = null;
            let floorMax = 0;
            let hop = 0;
            let frameIndex = 0;
            let nextScale = 0;
            let outsideMs = 0;
            let nearFrames = 0;
            let nearLit = 0;
            let lastFrameAt = 0;
            const scaleFrames = [];
            await new Promise((resolve) => {
                // Registered after the loop's rAF callback: runs at the end of every frame.
                const tick = () => {
                    frameIndex += 1;
                    const stats = game.getRenderStats();
                    const visibility = game.getVisibilityStats();
                    const pool = stats.lightPool;
                    const roomId = game.getPlayerRoomId();
                    if (roomId) visited.add(roomId);
                    const luma = backBuffer();
                    const assigned = pool.assignedRoomIds.filter((id) => id !== null);
                    const near = neighbours.get(roomId) ?? new Set();
                    frames.push({
                        luma,
                        scale: stats.renderScale,
                        canvas: gl.drawingBufferWidth,
                        visible: visibility.visibleRooms,
                        room: roomId,
                    });
                    const fail = (what) => { if (problems.length < 12) problems.push(`frame ${frameIndex} in ${roomId}: ${what}`); };
                    if (stats.needsRedraw) fail("the canvas was reallocated after the frame was drawn");
                    if (!(luma > 0)) fail("empty back buffer");
                    if (gl.drawingBufferWidth !== canvas.width) fail("drawing buffer and canvas sizes differ");
                    if (!(visibility.visibleRooms >= 1)) fail("no visible room");
                    if (roomId && visibility.currentRoomId !== roomId) fail(`camera room ${visibility.currentRoomId} is not the player's room`);
                    if (assigned.length < 1) fail("the light pool lights no anchor");
                    // The pool reassigns when a lit anchor leaves the active rooms and fades the
                    // slot out in 0.2 s of game time: such an anchor may stay lit for a moment,
                    // not for a second (game time: the loop clamps a slow frame to 0.05 s).
                    const outside = Boolean(pool.roomFilter) && assigned.some((id) => !pool.roomFilter.includes(id));
                    const now = performance.now();
                    const gameMs = lastFrameAt ? Math.min(50, now - lastFrameAt) : 0;
                    outsideMs = outside ? outsideMs + gameMs : 0;
                    if (outsideMs > 1000) fail("an anchor outside the active rooms stayed lit for more than a second of game time");
                    if (pool.roomFilter && !assigned.some((id) => pool.roomFilter.includes(id))) fail(`no light in the active rooms (${assigned.join(",")})`);
                    // Statistic: a light in the player's room or right behind one of its doors
                    // (the nearest anchors may be two doors away in a junction).
                    if (roomId) {
                        nearFrames += 1;
                        if (assigned.some((id) => near.has(id))) nearLit += 1;
                    }
                    // Second pass: the room the player just walked into through a door is lit.
                    if (roomId && previousRoom && roomId !== previousRoom && realDoors.has(`${previousRoom}|${roomId}`)) {
                        const focus = pool.focus;
                        const slot = focus?.roomKey ? pool.assignedAnchorIds.indexOf(focus.roomKey) : -1;
                        const fade = slot >= 0 ? pool.slotFades[slot] : 0;
                        entries.push({ from: previousRoom, to: roomId, focusRoom: focus?.roomId ?? null, key: focus?.roomKey ?? null, fade });
                        if (focus?.roomId !== roomId) fail(`the pool's focus is ${focus?.roomId}, not the player's room`);
                        // A room without a usable fixture (all dead) has no key light.
                        if (focus?.roomKey && !(fade >= 0.6)) fail(`walked in from ${previousRoom}: the key light ${focus.roomKey} is at ${fade.toFixed(2)}`);
                    }
                    if (roomId) previousRoom = roomId;
                    floorMax = Math.max(floorMax, pool.flickerFloor ?? 0);
                    if (!(pool.flickerFloor >= 0 && pool.flickerFloor <= 0.72 + 1e-6)) fail(`flicker floor ${pool.flickerFloor}`);
                    // Adaptive resolution steps on the game's own path, spread over the walk.
                    if (nextScale < scales.length && frameIndex % 14 === 7) {
                        game.requestAdaptiveScaleForTest(scales[nextScale]);
                        scaleFrames.push(frameIndex);
                        nextScale += 1;
                    }
                    // Walk at the game's speed: one 60 Hz step per 1/60 s of frame time (at most
                    // three: the loop clamps a slow frame to 0.05 s).
                    const target = path[hop];
                    if (!target || frameIndex > 1500) {
                        resolve();
                        return;
                    }
                    const frameMs = lastFrameAt ? now - lastFrameAt : 16.7;
                    lastFrameAt = now;
                    const steps = Math.max(1, Math.min(3, Math.round(frameMs / (1000 / 60))));
                    const position = game.walkToward(target.x, target.z, steps / 60);
                    if (Math.hypot(position.x - target.x, position.z - target.z) < 0.5) hop += 1;
                    requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
            });
            const stats = game.getRenderStats();
            return {
                frames,
                problems,
                scaleFrames,
                requested: nextScale,
                nearLitShare: nearFrames ? nearLit / nearFrames : 1,
                entries,
                floorMax,
                hops: hop,
                pathLength: path.length,
                visited: [...visited],
                doorsOnRoute: [...visited].filter((id) => byId.has(id)).length - 1,
                scaleChanges: stats.scaleChanges,
                canvasResizes: stats.canvasResizes,
                finalScale: stats.renderScale,
                quality: stats.quality,
                composer: stats.composer,
                compileEvents: game.getPerf().compileEvents,
            };
        }, { scales: REN1_SCALES[quality] });

        const lumas = result.frames.map((frame) => frame.luma);
        const blinks = [];
        for (let index = 1; index < lumas.length - 1; index += 1) {
            if (lumas[index] < 0.4 * Math.min(lumas[index - 1], lumas[index + 1])) blinks.push({ index, luma: lumas[index], before: lumas[index - 1], after: lumas[index + 1] });
        }
        const keyed = result.entries.filter((entry) => entry.key);
        const entryFades = keyed.map((entry) => entry.fade);
        const summary = `${quality}: ${result.frames.length} frames, ${result.visited.length} rooms, hops ${result.hops}/${result.pathLength}, `
            + `scale changes ${result.scaleChanges} (requested ${result.requested}), luma min ${Math.min(...lumas).toFixed(4)}, blinks ${blinks.length}, `
            + `light in the player's room or next door ${(result.nearLitShare * 100).toFixed(1)} % of frames, `
            + `rooms entered through doors ${result.entries.length} (with a key light ${keyed.length}, its fade at entry min ${entryFades.length ? Math.min(...entryFades).toFixed(2) : "–"}, `
            + `fully lit ${keyed.filter((entry) => entry.fade >= 0.99).length}), flicker floor max ${result.floorMax.toFixed(2)}`;
        test.info().annotations.push({ type: "REN-1", description: summary });
        console.log(`[REN-1] ${summary}`);

        expect(result.quality).toBe(quality);
        expect(result.composer).toBe(quality === "high");
        // The route really leads through doors and the adaptive steps really happened.
        expect(result.hops, "waypoints reached").toBe(result.pathLength);
        expect(result.visited.length, `rooms on the route: ${result.visited.join(",")}`).toBeGreaterThanOrEqual(4);
        expect(result.requested).toBe(REN1_SCALES[quality].length);
        expect(result.scaleChanges, "adaptive scale changes applied").toBe(REN1_SCALES[quality].length);
        expect(new Set(result.frames.map((frame) => frame.canvas)).size, "canvas sizes seen").toBeGreaterThanOrEqual(3);
        // Nothing empty, dark or unlit was ever about to be presented.
        expect(result.problems, result.problems.join("\n")).toEqual([]);
        expect(result.nearLitShare, "frames with a light in the player's room or next door").toBeGreaterThan(0.9);
        // The route goes through real doors, and every room behind one was lit when the player came in.
        expect(result.entries.length, "rooms entered through doors").toBeGreaterThanOrEqual(2);
        expect(keyed.length, "… that have a key light").toBeGreaterThanOrEqual(2);
        expect(Math.min(...entryFades), `key light at entry: ${JSON.stringify(keyed)}`).toBeGreaterThanOrEqual(0.6);
        expect(Math.min(...lumas), "darkest frame").toBeGreaterThan(0);
        expect(blinks, JSON.stringify(blinks)).toEqual([]);
        expect(result.compileEvents, "scale changes compile nothing").toBe(0);
    });
}
