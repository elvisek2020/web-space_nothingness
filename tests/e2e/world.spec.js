import { expect, test } from "@playwright/test";
import { openTestGame } from "./helpers.js";

// World (02 §18.2, 05 §2.1, §7.1): the contract of the generated v7 station: smoke and
// wall pass (test 2), real keyboard input (9), world integrity (10, replaces the octagon
// floor/wall/corner audits), the boss arena on foot (14), oxygen zones (28), escape
// crawlers (30), N3 (replaces 12 and 13), N4, N5, N-B1 to N-B3. F2 deleted the octagon
// versions; tests 7, 16 and 17 run in render-perf.spec.js and gameplay.spec.js.

test("smoke and wall-pass audit on all nine levels", async ({ page }) => {
    test.setTimeout(120_000);
    const externalRequests = [];
    page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.hostname !== "127.0.0.1") externalRequests.push(request.url());
    });
    await openTestGame(page);
    const levelCount = await page.evaluate(() => window.__game.getLevelCount());
    expect(levelCount).toBe(9);
    await expect(page.locator("#level-value")).toContainText("/9");
    for (let level = 1; level <= levelCount; level += 1) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const audit = await page.evaluate((number) => {
            const bounds = window.__game.getBounds();
            const colliders = window.__game.getColliders();
            const escape = window.__game.getFeatures().escape;
            window.__game.setPlayerPos(bounds.maxX - 0.46, bounds.minZ + 2);
            window.__game.move("right", 2);
            return {
                generator: window.__game.getState().generator,
                bounds,
                position: window.__game.getPlayerPos(),
                colliders,
                barrelCount: window.__game.getFeatures().barrels.length,
                expectedBarrels: window.__game.getLevelConfig(number).barrels,
                escape,
            };
        }, level);
        expect(audit.generator).toBe("v7");
        expect(audit.position.x).toBeLessThanOrEqual(audit.bounds.maxX - 0.4);
        expect(audit.colliders.length).toBeGreaterThan(8);
        expect(audit.colliders.every((collider) => collider.id && collider.type)).toBe(true);
        expect(audit.expectedBarrels).toBeGreaterThan(0);
        expect(audit.barrelCount).toBe(audit.expectedBarrels);
        if (level === levelCount) {
            expect(audit.escape).toBeTruthy();
        }
    }
    expect(externalRequests).toEqual([]);
});

test("real keyboard input moves the player in the lift and in another room", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page);
    expect(await page.evaluate(() => window.__game.isPlayerStartBlocked())).toBe(false);

    const moveWithKey = async (code) => {
        const before = await page.evaluate(() => window.__game.getPlayerPos());
        await page.keyboard.down(code);
        await page.waitForTimeout(400);
        await page.keyboard.up(code);
        await page.waitForTimeout(50);
        const after = await page.evaluate(() => window.__game.getPlayerPos());
        const distance = Math.hypot(after.x - before.x, after.z - before.z);
        expect(distance, `expected movement for ${code}`).toBeGreaterThan(0.35);
        return after;
    };

    await moveWithKey("KeyW");
    await moveWithKey("KeyS");
    await moveWithKey("KeyA");
    await moveWithKey("KeyD");

    // The anchor of the largest other room (≥ 1 m from every collider).
    const target = await page.evaluate(() => {
        const room = window.__game.getRooms()
            .filter((item) => item.zone === "room" && !item.isStart)
            .sort((a, b) => b.area - a.area)[0];
        window.__game.setPlayerPos(room.anchor.x, room.anchor.z);
        return { id: room.id, inside: window.__game.isInsideRoom(room.id) };
    });
    expect(target.inside).toBe(true);
    await moveWithKey("KeyW");
});

test("world integrity has no holes, leaks or unreachable rooms on all nine levels", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page);
    for (let level = 1; level <= 9; level += 1) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const report = await page.evaluate(() => ({
            integrity: window.__game.checkWorldIntegrity({ step: 1 }),
            startBlocked: window.__game.isPlayerStartBlocked(),
            validation: window.__game.getLayoutValidation(),
            colliderTypes: [...new Set(window.__game.getColliders().map((collider) => collider.type))],
        }));
        const { integrity } = report;
        expect(integrity.floorSamples, `level ${level} samples`).toBeGreaterThan(1000);
        expect(integrity.holes, `level ${level} holes`).toEqual([]);
        expect(integrity.leaks, `level ${level} leaks`).toEqual([]);
        expect(integrity.unreachableRooms, `level ${level} unreachable`).toEqual([]);
        expect(integrity.blockedDoors, `level ${level} blocked doors`).toEqual([]);
        // VIS-10: no slit in the shell (a wall stretch that lets sight or a walker through).
        expect(integrity.shellSamples, `level ${level} shell samples`).toBeGreaterThan(1000);
        expect(integrity.shellLeaks, `level ${level} shell leaks`).toEqual([]);
        expect(integrity.ok).toBe(true);
        expect(report.startBlocked).toBe(false);
        expect(report.validation.ok, `level ${level} layout`).toBe(true);
        expect(report.colliderTypes).not.toContain("ring-trim");
        expect(report.colliderTypes).not.toContain("hull-shell");
    }
});

test("clearing wave spawns the boss in the arena reachable on foot", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(3, { spawnEnemies: true }));
    await page.evaluate(() => window.__game.setGodmode(true));
    const cleared = await page.evaluate(() => window.__game.clearLivingEnemies());
    expect(cleared.bossSpawned).toBe(true);
    await expect(page.locator("#boss-warning")).toBeVisible({ timeout: 5000 });
    // Older path of 02 §10.1: the boss without the terminal unlocks the arena (objectives, next step).
    const objectives = await page.evaluate(() => {
        window.__game.tickGame(0.1);
        return window.__game.getObjectives();
    });
    expect(objectives.current.id).toBe("boss");
    expect(objectives.steps.slice(0, 2).map((step) => step.status)).toEqual(["done", "done"]);
    expect(objectives.terminalActivated).toBe(false);
    const boss = await page.evaluate(() => window.__game.getBossState());
    const summary = await page.evaluate(() => window.__game.getWorldSummary());
    expect(boss.bosses.length).toBeGreaterThan(0);
    expect(boss.bosses.every((item) => !item.insideCollider)).toBe(true);
    expect(boss.arena).toBeTruthy();
    expect(summary.bossRoomId).toBeTruthy();
    expect(boss.arena.roomId).toBe(summary.bossRoomId);
    const walk = await page.evaluate(({ startRoomId, bossRoomId }) => {
        const start = window.__game.getRooms().find((room) => room.id === startRoomId);
        window.__game.setPlayerPos(start.anchor.x, start.anchor.z);
        const path = window.__game.getNavPath(startRoomId, bossRoomId);
        window.__game.walkPath(path, 3);
        const pos = window.__game.getPlayerPos();
        const arena = window.__game.getBossState().arena;
        return {
            hops: path.length,
            inside: window.__game.isInsideRoom(bossRoomId),
            distance: Math.hypot(pos.x - arena.x, pos.z - arena.z),
        };
    }, summary);
    expect(walk.hops).toBeGreaterThan(2);
    expect(walk.inside).toBe(true);
    expect(walk.distance).toBeLessThan(10);
});

test("oxygen zones lie on walkable floor and drain oxygen", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page);
    let zones = 0;
    for (let level = 1; level <= 9; level += 1) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const result = await page.evaluate(() => {
            const zone = window.__game.getFeatures().oxygenZone;
            if (!zone) return null;
            const x = (zone.minX + zone.maxX) / 2;
            const z = (zone.minZ + zone.maxZ) / 2;
            const walkable = window.__game.isWalkable(x, z);
            const before = window.__game.getState().oxygen;
            window.__game.setPlayerPos(x, z);
            window.__game.tickGame(1);
            return { walkable, before, after: window.__game.getState().oxygen };
        });
        if (!result) continue;
        zones += 1;
        expect(result.walkable, `L${level} zone on floor`).toBe(true);
        expect(result.after, `L${level} oxygen drains`).toBeLessThan(result.before);
    }
    expect(zones).toBeGreaterThanOrEqual(4);
});

test("final escape crawlers spawn inside the station", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(9));
    await page.evaluate(() => window.__game.startSelfDestruct());
    const crawlers = await page.evaluate(() => window.__game.getEnemies()
        .filter((enemy) => enemy.type === "crawler")
        .map((enemy) => ({ ...enemy, walkable: window.__game.isWalkable(enemy.position.x, enemy.position.z) })));
    expect(crawlers.length).toBeGreaterThan(0);
    for (const crawler of crawlers) {
        expect(crawler.walkable).toBe(true);
        expect(crawler.insideCollider).toBe(false);
    }
});

test("N3 every room is reachable on foot and back", async ({ page }) => {
    test.setTimeout(240_000);
    await openTestGame(page);
    for (let level = 1; level <= 9; level += 1) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const failures = await page.evaluate((number) => {
            const g = window.__game;
            // The arena is locked until its terminal is activated (02 §10.1).
            if (!g.activateTerminalForTest()) return { count: 0, problems: ["terminal not activated"] };
            const summary = g.getWorldSummary();
            const rooms = g.getRooms();
            const start = rooms.find((room) => room.id === summary.startRoomId);
            const rest = rooms.filter((room) => room.zone === "room" && room.id !== start.id);
            let targets;
            if ([1, 4, 9].includes(number)) {
                targets = rest;
            } else {
                const far = rest
                    .filter((room) => room.id !== summary.bossRoomId)
                    .map((room) => ({ room, hops: g.getNavPath(start.id, room.id).length }))
                    .sort((a, b) => b.hops - a.hops)
                    .slice(0, 3)
                    .map((item) => item.room);
                targets = [rooms.find((room) => room.id === summary.bossRoomId), ...far];
            }
            const problems = [];
            for (const room of targets) {
                g.setPlayerPos(start.anchor.x, start.anchor.z);
                const there = g.getNavPath(start.id, room.id);
                if (there.length === 0) {
                    problems.push(`${room.id}: no path`);
                    continue;
                }
                g.walkPath(there, 3);
                if (!g.isInsideRoom(room.id)) {
                    problems.push(`${room.id} (${room.label}): not entered, at ${JSON.stringify(g.getPlayerPos())} in ${g.getPlayerRoomId()}`);
                    continue;
                }
                g.walkPath(g.getNavPath(room.id, start.id), 3);
                if (g.getPlayerRoomId() !== start.id) {
                    problems.push(`${room.id} (${room.label}): no way back, at ${JSON.stringify(g.getPlayerPos())} in ${g.getPlayerRoomId()}`);
                }
            }
            return { count: targets.length, problems };
        }, level);
        expect(failures.count, `S${level} targets`).toBeGreaterThan(0);
        expect(failures.problems, `S${level}`).toEqual([]);
    }
});

test("N4 sector size and structure budgets", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page);
    const LEGACY_S1_AREA = 1355;
    for (let level = 1; level <= 9; level += 1) {
        const skipMs = await page.evaluate(async (number) => {
            const started = performance.now();
            await window.__game.skipToLevel(number);
            return performance.now() - started;
        }, level);
        const report = await page.evaluate((number) => ({
            summary: window.__game.getWorldSummary(),
            config: window.__game.getLevelConfig(number),
            integrity: window.__game.checkWorldIntegrity(),
        }), level);
        const { summary, config } = report;
        expect(summary.generator).toBe("v7");
        expect(config.targetArea, `S${level} targetArea`).toBeGreaterThan(0);
        expect(Math.abs(summary.size.walkableArea - config.targetArea) / config.targetArea, `S${level} area`)
            .toBeLessThanOrEqual(0.2);
        expect(summary.roomCount, `S${level} rooms`).toBeGreaterThanOrEqual(config.minRooms);
        expect(summary.roomCount, `S${level} rooms`).toBeLessThanOrEqual(config.maxRooms);
        // 2.5 × the legacy S1 area: the sector's target meets it (02 §0: S1 3 400 m² = 2.5×),
        // a single seed may fall short within the generator's V5 tolerance (−15 %).
        expect(config.targetArea, `S${level} target`).toBeGreaterThanOrEqual(2.5 * LEGACY_S1_AREA);
        expect(summary.size.walkableArea, `S${level} area`).toBeGreaterThanOrEqual(0.85 * 2.5 * LEGACY_S1_AREA);
        expect(summary.genMs, `S${level} genMs`).toBeLessThanOrEqual(400);
        expect(skipMs, `S${level} skipToLevel ms`).toBeLessThanOrEqual(4000);
        expect(report.integrity.ok, `S${level} integrity`).toBe(true);
    }
});

test("N-B3 room visibility culls the station", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page, { level: 9 });
    const frames = (count) => page.evaluate(async (n) => {
        for (let index = 0; index < n; index += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
    }, count);
    await frames(3);
    const start = await page.evaluate(() => ({
        stats: window.__game.getVisibilityStats(),
        playerRoomId: window.__game.getPlayerRoomId(),
    }));
    expect(start.stats.enabled).toBe(true);
    expect(start.stats.visibleRooms).toBeLessThanOrEqual(0.4 * start.stats.totalRooms);
    expect(start.stats.currentRoomId).toBe(start.playerRoomId);
    const target = await page.evaluate(() => {
        const g = window.__game;
        const summary = g.getWorldSummary();
        const door = g.getDoors().find((item) => item.a === summary.startRoomId || item.b === summary.startRoomId);
        const next = door.a === summary.startRoomId ? door.b : door.a;
        g.walkPath(g.getNavPath(summary.startRoomId, next), 3);
        return { next, inside: g.isInsideRoom(next) };
    });
    expect(target.inside).toBe(true);
    await frames(3);
    const after = await page.evaluate(() => window.__game.getVisibilityStats());
    expect(after.currentRoomId).toBe(target.next);
    expect(after.visibleRooms).toBeGreaterThanOrEqual(1);
    expect(after.visibleRooms).toBeLessThan(after.totalRooms);

    // B6: the busiest view of the station (every corridor and junction anchor, 4 directions,
    // highest estimate of the visible zone meshes) stays within the draw-call and triangle
    // budgets (02 §3: ≤ 250 calls and ≤ 400 k triangles; 01 §5: main pass ≤ 130 on low,
    // which the lean test render matches: no composer, no shadow pass, no enemies here).
    const peak = await page.evaluate(() => {
        const g = window.__game;
        let best = null;
        for (const room of g.getRooms()) {
            if (room.zone !== "corridor" && room.zone !== "junction") continue;
            g.setPlayerPos(room.anchor.x, room.anchor.z);
            for (let k = 0; k < 4; k += 1) {
                const yaw = (k * Math.PI) / 2;
                g.setViewForTest(yaw, 0);
                const stats = g.getVisibilityStats({ refresh: true });
                if (!best || stats.drawCallsEstimate > best.estimate) {
                    best = { id: room.id, x: room.anchor.x, z: room.anchor.z, yaw, estimate: stats.drawCallsEstimate };
                }
            }
        }
        g.setPlayerPos(best.x, best.z);
        g.setViewForTest(best.yaw, 0);
        g.renderFrames(1);
        const render = g.getRenderStats();
        return { best, calls: render.calls, triangles: render.triangles, visibility: g.getVisibilityStats() };
    });
    expect(peak.visibility.visibleRooms, JSON.stringify(peak)).toBeGreaterThan(3);
    // Render clusters (B6): several visible corridor zones share one group of meshes.
    expect(peak.visibility.visibleGroups, JSON.stringify(peak)).toBeLessThan(peak.visibility.visibleRooms);
    expect(peak.calls, JSON.stringify(peak)).toBeLessThanOrEqual(130);
    expect(peak.triangles, JSON.stringify(peak)).toBeLessThanOrEqual(350_000);
});

test("N-B2 doors open for actors and block sight while closed", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page);
    const result = await page.evaluate(() => {
        const g = window.__game;
        const summary = g.getWorldSummary();
        const start = g.getRooms().find((room) => room.id === summary.startRoomId);
        const door = g.getDoors()
            .filter((item) => item.kind !== "open" && item.variant === "standard")
            .sort((a, b) => Math.hypot(a.x - start.anchor.x, a.z - start.anchor.z)
                - Math.hypot(b.x - start.anchor.x, b.z - start.anchor.z))[0];
        // Points 1.6 m on both sides of the door, along its normal (props keep 2 m off doors).
        const nx = door.axis === "x" ? 0 : 1;
        const nz = door.axis === "x" ? 1 : 0;
        const a = { x: door.x - nx * 1.6, z: door.z - nz * 1.6 };
        const b = { x: door.x + nx * 1.6, z: door.z + nz * 1.6 };
        const far = g.getRooms().find((room) => room.id === summary.bossRoomId).anchor;
        const near = a;
        const state = () => g.getDoors().find((item) => item.id === door.id);
        g.setPlayerPos(far.x, far.z);
        g.tickGame(2);
        const closed = state();
        const losClosed = g.losForTest(a, b);
        g.setPlayerPos(near.x, near.z);
        g.tickGame(0.5);
        const opened = state();
        const losOpen = g.losForTest(a, b);
        g.setPlayerPos(far.x, far.z);
        g.tickGame(3);
        const reclosed = state();
        return { door: door.id, closed, losClosed, opened, losOpen, reclosed };
    });
    expect(result.closed.open, result.door).toBe(false);
    expect(result.losClosed).toBe(false);
    expect(result.opened.open).toBe(true);
    expect(result.losOpen).toBe(true);
    expect(result.reclosed.open).toBe(false);
});

test("N-B1 terminal unlocks the arena and entering it summons the boss", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page, { level: 3, spawnEnemies: true });
    const before = await page.evaluate(() => {
        const g = window.__game;
        g.setGodmode(true);
        const summary = g.getWorldSummary();
        // Locked: the arena cannot be entered on foot before the terminal.
        const start = g.getRooms().find((room) => room.id === summary.startRoomId);
        g.setPlayerPos(start.anchor.x, start.anchor.z);
        g.walkPath(g.getNavPath(summary.startRoomId, summary.bossRoomId), 3);
        return {
            bossRoomId: summary.bossRoomId,
            doors: g.getDoors().filter((door) => door.lockGroup === "arena"),
            objectives: g.getObjectives(),
            score: g.getState().score,
            enteredWhileLocked: g.isInsideRoom(summary.bossRoomId),
        };
    });
    expect(before.doors.length).toBeGreaterThanOrEqual(2);
    expect(before.doors.every((door) => door.locked && door.variant === "blast")).toBe(true);
    expect(before.objectives.current.id).toBe("terminal");
    expect(before.objectives.signBoards).toBeGreaterThan(0);
    expect(before.objectives.signTarget).toBe("terminal");
    expect(before.enteredWhileLocked).toBe(false);

    const activated = await page.evaluate(() => {
        const g = window.__game;
        const ok = g.activateTerminalForTest();
        return {
            ok,
            doors: g.getDoors().filter((door) => door.lockGroup === "arena"),
            objectives: g.getObjectives(),
            score: g.getState().score,
            rooms: g.getRooms(),
            minimap: g.getMinimapState(),
        };
    });
    expect(activated.ok).toBe(true);
    expect(activated.doors.every((door) => !door.locked)).toBe(true);
    expect(activated.objectives.current.id).toBe("arena");
    expect(activated.objectives.planDownloaded).toBe(true);
    expect(activated.objectives.signTarget).toBe("arena");
    expect(activated.score).toBe(before.score + 150);
    const arena = activated.rooms.find((room) => room.id === before.bossRoomId);
    const target = activated.objectives.current.target;
    expect(target.x).toBeGreaterThanOrEqual(arena.bounds.minX);
    expect(target.x).toBeLessThanOrEqual(arena.bounds.maxX);
    expect(target.z).toBeGreaterThanOrEqual(arena.bounds.minZ);
    expect(target.z).toBeLessThanOrEqual(arena.bounds.maxZ);
    // The minimap marks the arena and knows the whole sector plan (knowAll, 02 §10.1).
    expect(activated.minimap.markers.objective).toEqual({ x: target.x, z: target.z });
    expect(activated.minimap.knownAll).toBe(true);
    expect(activated.minimap.knownRooms).toBe(activated.rooms.length);

    const entered = await page.evaluate((bossRoomId) => {
        const g = window.__game;
        const path = g.getNavPath(g.getPlayerRoomId(), bossRoomId);
        g.walkPath(path, 3);
        const inside = g.isInsideRoom(bossRoomId);
        g.tickGame(0.5);
        return {
            hops: path.length,
            inside,
            boss: g.getBossState(),
            doors: g.getDoors().filter((door) => door.lockGroup === "arena"),
            objectives: g.getObjectives(),
        };
    }, before.bossRoomId);
    expect(entered.hops).toBeGreaterThan(1);
    expect(entered.inside).toBe(true);
    expect(entered.boss.bossSpawned).toBe(true);
    expect(entered.boss.bosses.length).toBeGreaterThan(0);
    expect(entered.objectives.bossSummoned).toBe(true);
    expect(entered.objectives.current.id).toBe("boss");
    expect(entered.doors.every((door) => door.locked)).toBe(true);

    const released = await page.evaluate(() => {
        const g = window.__game;
        const enemies = g.getEnemies();
        for (const boss of g.getBossState().bosses) {
            const match = enemies.find((enemy) => enemy.type === boss.type
                && Math.abs(enemy.position.x - boss.position.x) < 1e-6
                && Math.abs(enemy.position.z - boss.position.z) < 1e-6);
            if (match) g.damageEnemyForTest(match.id, 1e6);
        }
        g.tickGame(0.2);
        return {
            bosses: g.getBossState().bosses.length,
            doors: g.getDoors().filter((door) => door.lockGroup === "arena"),
            objectives: g.getObjectives(),
        };
    });
    expect(released.bosses).toBe(0);
    expect(released.objectives.bossDefeated).toBe(true);
    expect(released.doors.every((door) => !door.locked)).toBe(true);
    expect(released.objectives.current.id).toBe("clear");

    // GAME-3: the clear step points at the nearest remaining enemy that counts for the clear;
    // the minimap shows the same target and the VETŘELCI row stands out (UI-1).
    const hunt = await page.evaluate(() => {
        const g = window.__game;
        g.tickGame(0.6);
        return { objectives: g.getObjectives(), minimap: g.getMinimapState(), enemies: g.getEnemies().length };
    });
    expect(hunt.enemies).toBeGreaterThan(0);
    expect(hunt.objectives.current.id).toBe("clear");
    expect(hunt.objectives.current.target).not.toBeNull();
    expect(hunt.objectives.clearRemaining).toBeGreaterThan(0);
    expect(hunt.minimap.markers.objective).toEqual(hunt.objectives.current.target);
    await expect(page.locator("#remaining-row")).toHaveClass(/is-hunt/);
    await expect(page.locator("#remaining-row")).toContainText("VETŘELCI");
});

test("N5 minimap tracks the player, reveals rooms and opens the station map", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page, { level: 1 });
    const frames = (count) => page.evaluate(async (n) => {
        for (let index = 0; index < n; index += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
    }, count);
    await frames(4);
    const start = await page.evaluate(() => ({
        state: window.__game.getMinimapState(),
        summary: window.__game.getWorldSummary(),
    }));
    expect(start.state.enabled && start.state.visible).toBe(true);
    expect(start.state.expanded).toBe(false);
    await expect(page.locator("#minimap")).toBeVisible();
    await expect(page.locator("#map-overlay")).toBeHidden();
    expect(start.state.playerRoomId).toBe(start.summary.startRoomId);
    expect(start.state.visitedRoomIds).toContain(start.summary.startRoomId);
    expect(start.state.drawCount).toBeGreaterThan(0);
    expect(start.state.revealedRatio).toBeGreaterThan(0);
    expect(start.state.markers.objective).not.toBeNull();

    const walked = await page.evaluate(() => {
        const g = window.__game;
        const startRoomId = g.getWorldSummary().startRoomId;
        const door = g.getDoors().find((item) => !item.locked && (item.a === startRoomId || item.b === startRoomId));
        const next = door.a === startRoomId ? door.b : door.a;
        g.walkPath(g.getNavPath(startRoomId, next), 3);
        g.tickGame(0.3);
        return { next, inside: g.isInsideRoom(next), state: g.getMinimapState() };
    });
    expect(walked.inside).toBe(true);
    expect(walked.state.playerRoomId).toBe(walked.next);
    expect(walked.state.visitedRoomIds).toContain(walked.next);
    expect(walked.state.visitedRoomIds).toContain(start.summary.startRoomId);
    expect(walked.state.revealedRatio).toBeGreaterThan(start.state.revealedRatio);
    await expect(page.locator("#minimap")).toHaveAttribute("aria-label", /^Mapa okolí/);

    await page.keyboard.press("KeyN");
    await expect(page.locator("#map-overlay")).toBeVisible();
    await frames(4);
    const opened = await page.evaluate(() => window.__game.getMinimapState());
    expect(opened.expanded).toBe(true);
    expect(opened.visible).toBe(false);
    expect(opened.mapDraws).toBeGreaterThan(0);
    expect(opened.routePoints).toBeGreaterThan(1);
    await expect(page.locator("#map-legend li")).toHaveCount(13);
    await expect(page.locator("#map-legend")).toContainText("Poslední vetřelci");
    // MAP-1: the legend says where the sensor shows enemies.
    await expect(page.locator("#map-legend")).toContainText("Vetřelci v dosahu senzoru (jen prozkoumané prostory)");
    // GAME-6: nothing of the HUD's left column, the centre messages or the sensor lies over the map.
    await expect(page.locator("#hud")).toHaveClass(/map-open/);
    await expect(page.locator(".hud-left-stack")).toBeHidden();
    await expect(page.locator("#radar")).toBeHidden();
    await expect(page.locator("#map-legend .map-legend-objective")).toContainText("CÍL:");
    await expect(page.locator("#map-overlay")).toHaveAttribute("aria-label", /^Mapa stanice, prozkoumáno \d+ %$/);
    // The map does not pause: the game keeps running.
    expect(await page.evaluate(() => window.__game.getState().active)).toBe(true);

    await page.keyboard.press("KeyN");
    await expect(page.locator("#map-overlay")).toBeHidden();
    expect(await page.evaluate(() => window.__game.getMinimapState().expanded)).toBe(false);
    await expect(page.locator("#minimap")).toBeVisible();
    await expect(page.locator(".hud-left-stack")).toBeVisible();
    await frames(3);
    await expect(page.locator("#radar")).toBeVisible();
});

test("GAME-4 / GAME-6 motion sensor lies on the minimap; no HUD overlap in small windows", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page, { level: 2, spawnEnemies: true });
    const frames = (count) => page.evaluate(async (n) => {
        for (let index = 0; index < n; index += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
    }, count);
    const overlap = (a, b) => a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
    for (const [width, height] of [[1280, 800], [1024, 600], [800, 600], [640, 400], [480, 320]]) {
        await page.setViewportSize({ width, height });
        await frames(4);
        const minimap = await page.locator("#minimap").boundingBox();
        const radar = await page.locator("#radar").boundingBox();
        const status = await page.locator(".hud-top-left").boundingBox();
        const objective = await page.locator("#objective-panel").boundingBox();
        const tag = `${width}×${height}`;
        expect(minimap, tag).not.toBeNull();
        // Same box: the sensor shares the minimap's centre and size (north up, same scale).
        expect(radar, tag).toEqual(minimap);
        expect(overlap(minimap, status), `${tag} minimap × status`).toBeFalsy();
        expect(overlap(minimap, objective), `${tag} minimap × objective`).toBeFalsy();
        const scale = await page.evaluate(() => window.__game.getMinimapState().cornerScale);
        // The radar range circle fits the corner at every size.
        expect(34 * scale, tag).toBeLessThanOrEqual(minimap.width / 2);
    }
    await expect(page.locator("#radar")).not.toHaveClass(/radar-standalone/);
});

test("MAP-1 the motion sensor and the station map show enemies only in revealed rooms, also after the terminal's plan", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page, { level: 2 });
    const frames = (count) => page.evaluate(async (n) => {
        for (let index = 0; index < n; index += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
    }, count);
    const dots = () => page.locator("#radar .radar-dot:not([hidden])");
    const markers = () => page.evaluate(() => window.__game.getMinimapState().markers);

    // A sessile enemy (it never moves) in a room the map does not show yet, well inside the
    // sensor's range (34 m).
    const placed = await page.evaluate(() => {
        const game = window.__game;
        game.setGodmode(true);
        game.setPerceptionEnabled(false);
        const start = game.getWorldSummary().startRoomId;
        const state = game.getMinimapState();
        const player = game.getPlayerPos();
        const distance = (room) => Math.hypot(room.anchor.x - player.x, room.anchor.z - player.z);
        // A free spot of the room 3 m from its anchor: the player will stand on the anchor,
        // and his arrow must not cover the enemy's marker on the station map.
        const spotOf = (room) => [[3, 0], [-3, 0], [0, 3], [0, -3]]
            .map(([dx, dz]) => ({ x: room.anchor.x + dx, z: room.anchor.z + dz }))
            .find((spot) => spot.x > room.bounds.minX + 1 && spot.x < room.bounds.maxX - 1
                && spot.z > room.bounds.minZ + 1 && spot.z < room.bounds.maxZ - 1
                && game.isWalkable(spot.x, spot.z) && !game.isInsideAnyCollider({ x: spot.x, y: 0, z: spot.z }));
        const target = game.getRooms()
            .filter((room) => room.id !== start && room.zone === "room" && !state.revealedRoomIds.includes(room.id))
            .filter((room) => distance(room) < 28 && game.getNavPath(start, room.id).length > 0 && spotOf(room))
            .sort((a, b) => distance(a) - distance(b))[0];
        if (!target) return null;
        const spot = spotOf(target);
        const id = game.spawnEnemyForTest("shrieker", spot.x, spot.z);
        game.tickGame(0.2);
        const enemy = game.getEnemies().find((item) => item.id === id);
        return { start, roomId: target.id, distance: distance(target), enemy, revealed: state.revealedRoomIds };
    });
    expect(placed).not.toBeNull();
    expect(placed.enemy.roomId).toBe(placed.roomId);
    expect(placed.enemy.inVent).toBe(false);
    expect(placed.distance).toBeLessThan(34);
    expect(placed.revealed).toContain(placed.start);

    // Unrevealed room: no dot on the corner sensor, no marker on the station map.
    await frames(4);
    await expect(page.locator("#radar")).toBeVisible();
    await expect(dots()).toHaveCount(0);
    expect(await markers()).toMatchObject({ enemies: 0, enemiesHidden: 1 });
    const mapPixels = () => page.evaluate(() => {
        // Pixels of the enemy marker's fill colour (#ff4057) on the station map.
        const canvas = document.getElementById("map-overlay-canvas");
        const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
            if (data[i] === 255 && data[i + 1] === 64 && data[i + 2] === 87 && data[i + 3] === 255) count += 1;
        }
        return count;
    });
    await page.evaluate(() => window.__game.toggleMap(true));
    await frames(4);
    expect(await page.evaluate(() => window.__game.getMinimapState().mapDraws)).toBeGreaterThan(0);
    expect(await mapPixels()).toBe(0);
    expect(await markers()).toMatchObject({ enemies: 0, enemiesHidden: 1 });
    await page.evaluate(() => window.__game.toggleMap(false));

    // The player walks there: the room is revealed and the contact appears on both views.
    const walked = await page.evaluate(({ start, roomId }) => {
        const game = window.__game;
        game.walkPath(game.getNavPath(start, roomId), 3);
        game.tickGame(0.3);
        return { inside: game.isInsideRoom(roomId), state: game.getMinimapState(), enemies: game.getEnemies().length };
    }, placed);
    expect(walked.inside).toBe(true);
    expect(walked.enemies).toBe(1);
    expect(walked.state.revealedRoomIds).toContain(placed.roomId);
    expect(walked.state.markers).toMatchObject({ enemies: 1, enemiesHidden: 0 });
    await frames(4);
    await expect(dots()).toHaveCount(1);
    await expect(dots().first()).toHaveClass(/radar-enemy/);
    await page.evaluate(() => window.__game.toggleMap(true));
    await frames(4);
    const oneMarker = await mapPixels();
    expect(oneMarker).toBeGreaterThan(0);
    await page.evaluate(() => window.__game.toggleMap(false));
    await frames(3);

    // A second enemy in a room that is still black stays hidden next to the shown one …
    const second = await page.evaluate(() => {
        const game = window.__game;
        const state = game.getMinimapState();
        const player = game.getPlayerPos();
        const distance = (room) => Math.hypot(room.anchor.x - player.x, room.anchor.z - player.z);
        // 3 m from the anchor again: the player will stand on the anchor to reveal the room.
        const spotOf = (room) => [[3, 0], [-3, 0], [0, 3], [0, -3]]
            .map(([dx, dz]) => ({ x: room.anchor.x + dx, z: room.anchor.z + dz }))
            .find((spot) => spot.x > room.bounds.minX + 1 && spot.x < room.bounds.maxX - 1
                && spot.z > room.bounds.minZ + 1 && spot.z < room.bounds.maxZ - 1
                && game.isWalkable(spot.x, spot.z) && !game.isInsideAnyCollider({ x: spot.x, y: 0, z: spot.z }));
        const target = game.getRooms()
            .filter((room) => room.zone === "room" && !state.revealedRoomIds.includes(room.id) && distance(room) < 28)
            .filter((room) => game.isWalkable(room.anchor.x, room.anchor.z)
                && !game.isInsideAnyCollider({ x: room.anchor.x, y: 0, z: room.anchor.z }) && spotOf(room))
            .sort((a, b) => distance(a) - distance(b))[0];
        if (!target) return null;
        const spot = spotOf(target);
        const id = game.spawnEnemyForTest("shrieker", spot.x, spot.z);
        game.tickGame(0.1);
        const enemy = game.getEnemies().find((item) => item.id === id);
        return { roomId: target.id, anchor: target.anchor, enemy, markers: game.getMinimapState().markers };
    });
    expect(second).not.toBeNull();
    expect(second.enemy.roomId).toBe(second.roomId);
    expect(second.markers).toMatchObject({ enemies: 1, enemiesHidden: 1 });
    await frames(4);
    await expect(dots()).toHaveCount(1);
    await page.evaluate(() => window.__game.toggleMap(true));
    await frames(4);
    // The station map is static here (nothing moves): exactly the pixels of the one marker.
    expect(await mapPixels()).toBe(oneMarker);
    await page.evaluate(() => window.__game.toggleMap(false));
    await frames(3);

    // … and the terminal's plan changes nothing about that. The plan makes every room known
    // (an outline with "?" on the map), but the room is not revealed: the sensor and the
    // station map still show only the contact of the explored room.
    const plan = await page.evaluate(() => {
        const game = window.__game;
        const back = game.getPlayerPos();
        const before = game.getMinimapState();
        const activated = game.activateTerminalForTest();
        game.setPlayerPos(back.x, back.z);
        game.tickGame(0.1);
        return { activated, before, state: game.getMinimapState() };
    });
    expect(plan.activated).toBe(true);
    expect(plan.before.knownAll).toBe(false);
    expect(plan.state.knownAll).toBe(true);
    expect(plan.state.knownRooms).toBe(plan.state.totalRooms);
    expect(plan.state.revealedRoomIds).toEqual(plan.before.revealedRoomIds);
    expect(plan.state.revealedRoomIds).not.toContain(second.roomId);
    expect(plan.state.revealedRatio).toBe(plan.before.revealedRatio);
    expect(plan.state.markers).toMatchObject({ enemies: 1, enemiesHidden: 1 });
    await frames(4);
    await expect(dots()).toHaveCount(1);
    await page.evaluate(() => window.__game.toggleMap(true));
    await frames(4);
    // Still one enemy marker on the station map. The unlocked arena's ring is drawn in the
    // same red, so the pixel count with the plan is the baseline of the reveal below.
    expect(await markers()).toMatchObject({ enemies: 1, enemiesHidden: 1 });
    const withPlan = await mapPixels();
    expect(withPlan).toBeGreaterThanOrEqual(oneMarker);
    await page.evaluate(() => window.__game.toggleMap(false));
    await frames(3);
    await expect(dots()).toHaveCount(1);

    // One step into that room reveals it (a visit); back in the first room both contacts show.
    const visited = await page.evaluate(({ anchor }) => {
        const game = window.__game;
        const back = game.getPlayerPos();
        game.setPlayerPos(anchor.x, anchor.z);
        game.tickGame(1 / 60);
        game.setPlayerPos(back.x, back.z);
        game.tickGame(1 / 60);
        return { state: game.getMinimapState(), enemies: game.getEnemies().length };
    }, second);
    expect(visited.enemies).toBe(2);
    expect(visited.state.revealedRoomIds).toContain(second.roomId);
    expect(visited.state.markers).toMatchObject({ enemies: 2, enemiesHidden: 0 });
    await frames(4);
    await expect(dots()).toHaveCount(2);
    await page.evaluate(() => window.__game.toggleMap(true));
    await frames(4);
    // The reveal adds one marker (same shape as the first; edge pixels vary with the sub-pixel
    // position): the contact was not on the station map while its room was only known.
    const added = await mapPixels() - withPlan;
    expect(added).toBeGreaterThan(oneMarker * 0.5);
    expect(added).toBeLessThan(oneMarker * 1.5);
    await page.evaluate(() => window.__game.toggleMap(false));
});
