import { expect, test } from "@playwright/test";

const BARREL_COUNTS = [3, 3, 4, 4, 4, 5, 5, 5, 6];

async function openTestGame(page) {
    await page.addInitScript(() => sessionStorage.setItem("player_name", "E2E Posádka"));
    await page.goto("/?test=1");
    await page.evaluate(() => window.__game.waitReady());
    await expect(page.locator("#game-canvas")).toBeVisible();
}

test("production page does not expose test API", async ({ page }) => {
    await page.goto("/");
    expect(await page.evaluate(() => "__game" in window)).toBe(false);
    await page.evaluate(() => {
        const brightness = document.getElementById("brightness-slider");
        brightness.value = "135";
        brightness.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("quality-toggle").click();
    });
    await page.reload();
    expect(await page.locator("#brightness-slider").inputValue()).toBe("135");
    await expect(page.locator("#quality-toggle")).toHaveText("NÍZKÁ");
});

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
    const testRenderer = await page.evaluate(() => window.__game.getRenderStats());
    expect(testRenderer.composer).toBe(false);
    expect(testRenderer.ssao).toBe(false);
    for (let level = 1; level <= levelCount; level += 1) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const audit = await page.evaluate(() => {
            const bounds = window.__game.getBounds();
            const colliders = window.__game.getColliders();
            const escape = window.__game.getFeatures().escape;
            window.__game.setPlayerPos(bounds.maxX - 0.46, bounds.minZ + 2);
            window.__game.move("right", 2);
            return {
                bounds,
                position: window.__game.getPlayerPos(),
                colliders,
                barrelCount: window.__game.getFeatures().barrels.length,
                escape,
            };
        });
        expect(audit.position.x).toBeLessThanOrEqual(audit.bounds.maxX - 0.4);
        expect(audit.colliders.length).toBeGreaterThan(8);
        expect(audit.colliders.every((collider) => collider.id && collider.type)).toBe(true);
        expect(audit.barrelCount).toBe(BARREL_COUNTS[level - 1]);
        if (level === levelCount) {
            expect(audit.escape).toBeTruthy();
        }
    }
    expect(externalRequests).toEqual([]);
});

test("production high and low quality use configured composer profiles", async ({ page }) => {
    test.setTimeout(90_000);
    const startDebugGame = async () => {
        await page.goto("/?debug=1");
        await page.locator("#player-name").fill("Render QA");
        await page.locator("#join-btn").click();
        await page.locator("#start-btn").click();
        await expect(page.locator("#render-stats")).toContainText("COMPOSER", { timeout: 25_000 });
    };

    await startDebugGame();
    await expect(page.locator("#render-stats")).toContainText("SSAO ON");
    await expect(page.locator("#render-stats")).toContainText("SHADOW ON");

    await page.evaluate(() => localStorage.setItem("orion_quality", "low"));
    await startDebugGame();
    await expect(page.locator("#render-stats")).toContainText("SSAO OFF");
    await expect(page.locator("#render-stats")).toContainText("SHADOW OFF");
});

test("all levels enforce spawn safe radius and grace period", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page);
    const levelCount = await page.evaluate(() => window.__game.getLevelCount());
    for (let level = 1; level <= levelCount; level += 1) {
        await page.evaluate(
            (number) => window.__game.skipToLevel(number, { spawnEnemies: true }),
            level,
        );
        const initial = await page.evaluate(() => ({
            hp: window.__game.getHP(),
            rules: window.__game.getSpawnRules(),
            enemies: window.__game.getEnemies(),
        }));
        expect(initial.enemies.length).toBeGreaterThan(0);
        expect(initial.enemies.every(
            (enemy) => enemy.distanceFromStart >= initial.rules.safeRadius,
        )).toBe(true);
        expect(initial.enemies.every((enemy) => !enemy.insideCollider)).toBe(true);
        await page.waitForTimeout((initial.rules.graceSeconds - 0.2) * 1000);
        expect(await page.evaluate(() => window.__game.getHP())).toBe(initial.hp);
    }
});

test("deterministic spawn seed in test mode", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(2, { spawnEnemies: true }));
    const first = await page.evaluate(() => ({
        seed: window.__game.getSpawnSeed(),
        positions: window.__game.getSpawnPositions(),
    }));
    await page.evaluate(() => window.__game.skipToLevel(2, { spawnEnemies: true }));
    const second = await page.evaluate(() => ({
        seed: window.__game.getSpawnSeed(),
        positions: window.__game.getSpawnPositions(),
    }));
    expect(first.seed).toBe(second.seed);
    expect(first.positions).toEqual(second.positions);
});

test("ceiling stalker warns, jumps to floor and respects colliders", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(2, { spawnEnemies: true }));
    const initial = await page.evaluate(() => {
        const stalker = window.__game.getEnemies()
            .find((enemy) => enemy.type === "CEILING_STALKER");
        return { stalker, rules: window.__game.getSpawnRules() };
    });
    expect(initial.stalker).toBeTruthy();
    expect(initial.stalker.state).toBe("patrol");
    expect(initial.stalker.position.y).toBeGreaterThan(3);
    expect(initial.stalker.insideCollider).toBe(false);
    await expect(page.locator(".radar-ceiling").first()).toBeVisible();

    const cycle = await page.evaluate(() => {
        window.__game.setGodmode(true);
        window.__game.tickGame(3.2); // clear spawn grace
        window.__game.provokeCeilingStalker();
        window.__game.tickGame(2.5); // warning → jump → ground
        const ground = window.__game.getEnemies().find((enemy) => (
            enemy.type === "CEILING_STALKER" && enemy.state === "ground"
        ));
        const minY = Math.min(
            ...window.__game.getEnemies()
                .filter((enemy) => enemy.type === "CEILING_STALKER")
                .map((enemy) => enemy.position.y),
        );
        return { minY, ground };
    });
    expect(cycle.minY).toBeGreaterThan(0);
    expect(cycle.ground).toBeTruthy();
    expect(cycle.ground.position.y).toBeLessThan(1.2);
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

test("weapon pickups, ammo and explosive barrels", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(2));
    const weapon = await page.evaluate(() => window.__game.getPickups()
        .find((pickup) => pickup.kind === "weapon"));
    expect(weapon.subtype).toBe("shotgun");
    await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), weapon.position);
    await expect.poll(() => page.evaluate(() => window.__game.getState().weapon)).toBe("shotgun");

    const exploded = await page.evaluate(() => window.__game.shootBarrel(0));
    expect(exploded).toBe(true);
    await expect.poll(() => page.evaluate(
        () => window.__game.getFeatures().barrels[0].exploded,
    )).toBe(true);
});

test("real keyboard input moves player in ring and module", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page);
    const startBlocked = await page.evaluate(() => window.__game.isPlayerStartBlocked());
    expect(startBlocked).toBe(false);

    const moveWithKey = async (code) => {
        const before = await page.evaluate(() => window.__game.getPlayerPos());
        await page.keyboard.down(code);
        await page.waitForTimeout(220);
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

    const modulePos = await page.evaluate(() => {
        const start = window.__game.getPlayerStart();
        const angle = Math.atan2(start.x, start.z) + Math.PI;
        const r = 20 + 7 + 6;
        return { x: Math.sin(angle) * r, z: Math.cos(angle) * r };
    });
    await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), modulePos);
    await moveWithKey("KeyW");
});

test("floor integrity has no holes on all nine levels", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page);
    const levelCount = await page.evaluate(() => window.__game.getLevelCount());
    for (let level = 1; level <= levelCount; level += 1) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const result = await page.evaluate(() => window.__game.checkFloorIntegrity({
            step: 1.1,
            margin: 0.35,
        }));
        expect(result.samples, `level ${level} samples`).toBeGreaterThan(60);
        expect(result.holes, `level ${level} holes`).toEqual([]);
        expect(await page.evaluate(() => window.__game.isPlayerStartBlocked())).toBe(false);
        const walls = await page.evaluate(() => window.__game.checkWallIntegrity({ step: 1.6 }));
        expect(walls.breaches, `level ${level} wall breaches`).toEqual([]);
        const corners = await page.evaluate(() => window.__game.checkCornerIntegrity({ density: 9 }));
        expect(corners.breaches, `level ${level} corner breaches`).toEqual([]);
        const validation = await page.evaluate(() => window.__game.getLayoutValidation());
        expect(validation.ok, `level ${level} layout`).toBe(true);
        expect(await page.evaluate(() => (
            window.__game.getColliders().some((collider) => collider.type === "ring-trim")
        ))).toBe(false);
        expect(await page.evaluate(() => (
            window.__game.getColliders().some((collider) => collider.type === "hull-shell")
        ))).toBe(true);
    }
});

test("enemies never remain stuck inside colliders across seeds", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page);
    const levelCount = await page.evaluate(() => window.__game.getLevelCount());
    for (let level = 1; level <= levelCount; level += 1) {
        for (let wave = 0; wave < 3; wave += 1) {
            await page.evaluate(
                (number) => window.__game.skipToLevel(number, { spawnEnemies: true }),
                level,
            );
            await page.evaluate(() => window.__game.rescueStuckEnemies());
            const enemies = await page.evaluate(() => window.__game.getEnemies());
            expect(enemies.every((enemy) => !enemy.insideCollider), `L${level} wave ${wave}`).toBe(true);
        }
    }
});

test("player can walk from ring into every module and back", async ({ page }) => {
    test.setTimeout(180_000);
    await openTestGame(page);
    const levelCount = await page.evaluate(() => window.__game.getLevelCount());
    for (let level = 1; level <= levelCount; level += 1) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const modules = await page.evaluate(() => window.__game.getModules());
        for (const mod of modules) {
            const path = await page.evaluate((moduleId) => {
                const nodes = window.__game.getNavNodes();
                const portal = nodes.find((node) => node.kind === "portal" && node.moduleId === moduleId);
                const tunnel = nodes.find((node) => node.kind === "tunnel" && node.id.includes(moduleId.replace("module", "tunnel")));
                const ringNear = nodes
                    .filter((node) => node.kind === "ring")
                    .sort((a, b) => {
                        const da = Math.hypot(a.x - portal.x, a.z - portal.z);
                        const db = Math.hypot(b.x - portal.x, b.z - portal.z);
                        return da - db;
                    })[0];
                const moduleNode = nodes.find((node) => node.kind === "module" && node.moduleId === moduleId);
                return { ringNear, tunnel, portal, moduleNode };
            }, mod.id);
            expect(path.portal, `portal ${mod.id}`).toBeTruthy();
            expect(path.ringNear, `ring near ${mod.id}`).toBeTruthy();

            await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), path.ringNear);
            if (path.tunnel) {
                await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.tunnel);
            }
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.portal);
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 5), path.moduleNode || mod.center);
            const inside = await page.evaluate((id) => window.__game.isInsideModule(id), mod.id);
            expect(inside, `entered ${mod.id} on level ${level}`).toBe(true);

            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.portal);
            if (path.tunnel) {
                await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.tunnel);
            }
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.ringNear);
            const backOnRing = await page.evaluate(() => {
                const pos = window.__game.getPlayerPos();
                const r = Math.hypot(pos.x, pos.z);
                return r > 15 && r < 25;
            });
            expect(backOnRing, `returned from ${mod.id}`).toBe(true);
        }
    }
});

test("player can walk ring ↔ central hub through both radial tunnels", async ({ page }) => {
    test.setTimeout(180_000);
    await openTestGame(page);
    const levelCount = await page.evaluate(() => window.__game.getLevelCount());
    for (let level = 1; level <= levelCount; level += 1) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const hub = await page.evaluate(() => window.__game.getHub());
        expect(hub, `hub L${level}`).toBeTruthy();
        expect(hub.tunnelIds.length).toBeGreaterThanOrEqual(2);

        for (const tunnelId of hub.tunnelIds) {
            const path = await page.evaluate((id) => {
                const nodes = window.__game.getNavNodes();
                const portal = nodes.find((node) => node.id === `nav-${id}-portal`);
                const mid = nodes.find((node) => node.id === `nav-${id}-mid`);
                const hubPortal = nodes.find((node) => node.id === `nav-${id}-hub-portal`);
                const hubNode = nodes.find((node) => node.id === "nav-hub");
                const ringNear = nodes
                    .filter((node) => node.kind === "ring")
                    .sort((a, b) => Math.hypot(a.x - portal.x, a.z - portal.z) - Math.hypot(b.x - portal.x, b.z - portal.z))[0];
                return { ringNear, portal, mid, hubPortal, hubNode };
            }, tunnelId);

            await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), path.ringNear);
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.portal);
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.mid);
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.hubPortal);
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 5), path.hubNode);
            const inside = await page.evaluate(() => window.__game.isInsideModule("hub-core"));
            expect(inside, `entered hub via ${tunnelId} on L${level}`).toBe(true);

            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.hubPortal);
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.mid);
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.portal);
            await page.evaluate(({ x, z }) => window.__game.walkToward(x, z, 4), path.ringNear);
            const backOnRing = await page.evaluate(() => {
                const pos = window.__game.getPlayerPos();
                const r = Math.hypot(pos.x, pos.z);
                return r > 15 && r < 25;
            });
            expect(backOnRing, `returned from hub via ${tunnelId}`).toBe(true);
        }
    }
});

test("clearing wave spawns reachable boss with HUD warning", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page);
    // Level 3 has bossArena + praetorian
    await page.evaluate(() => window.__game.skipToLevel(3, { spawnEnemies: true }));
    await page.evaluate(() => window.__game.setGodmode(true));
    const cleared = await page.evaluate(() => window.__game.clearLivingEnemies());
    expect(cleared.bossSpawned).toBe(true);
    await expect(page.locator("#boss-warning")).toBeVisible({ timeout: 5000 });
    const boss = await page.evaluate(() => window.__game.getBossState());
    expect(boss.bosses.length).toBeGreaterThan(0);
    expect(boss.bosses.every((item) => !item.insideCollider)).toBe(true);
    expect(boss.arena).toBeTruthy();
    expect(boss.arena.moduleId).toBe("hub-core");
    expect(Math.hypot(boss.arena.x, boss.arena.z)).toBeLessThan(3);
    await page.evaluate(({ x, z }) => {
        const nodes = window.__game.getNavNodes();
        const portal = nodes.find((node) => node.kind === "portal" && node.moduleId === "hub-core");
        const tunnel = nodes.find((node) => node.kind === "hub-tunnel");
        const hubPortal = nodes.find((node) => node.kind === "hub-portal");
        const ringNear = nodes
            .filter((node) => node.kind === "ring")
            .sort((a, b) => Math.hypot(a.x - portal.x, a.z - portal.z) - Math.hypot(b.x - portal.x, b.z - portal.z))[0];
        window.__game.setPlayerPos(ringNear.x, ringNear.z);
        if (portal) window.__game.walkToward(portal.x, portal.z, 4);
        if (tunnel) window.__game.walkToward(tunnel.x, tunnel.z, 4);
        if (hubPortal) window.__game.walkToward(hubPortal.x, hubPortal.z, 4);
        window.__game.walkToward(x, z, 5);
    }, {
        x: boss.arena.x,
        z: boss.arena.z,
    });
    const nearBoss = await page.evaluate(() => {
        const pos = window.__game.getPlayerPos();
        const arena = window.__game.getBossState().arena;
        return Math.hypot(pos.x - arena.x, pos.z - arena.z) < 10;
    });
    expect(nearBoss).toBe(true);
});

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
});

test("airlock, oxygen, turret and survivors", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(3));
    const features3 = await page.evaluate(() => window.__game.getFeatures());
    await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), features3.airlock);
    await page.evaluate(() => window.__game.interact());
    expect(await page.evaluate(() => window.__game.getState().airlockUsed)).toBe(true);

    await page.evaluate(() => window.__game.skipToLevel(5));
    const features = await page.evaluate(() => window.__game.getFeatures());
    const oxygenBefore = await page.evaluate(() => window.__game.getState().oxygen);
    const zoneCenter = {
        x: (features.oxygenZone.minX + features.oxygenZone.maxX) / 2,
        z: (features.oxygenZone.minZ + features.oxygenZone.maxZ) / 2,
    };
    await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), zoneCenter);
    await page.waitForTimeout(1100);
    expect(await page.evaluate(() => window.__game.getState().oxygen)).toBeLessThan(oxygenBefore);

    const turretPickup = await page.evaluate(() => window.__game.getPickups()
        .find((pickup) => pickup.kind === "turret"));
    await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), turretPickup.position);
    await expect.poll(() => page.evaluate(() => window.__game.getState().turretKits)).toBe(1);
    await page.evaluate(() => {
        const start = window.__game.getPlayerStart();
        window.__game.setPlayerPos(start.x, start.z);
    });
    await page.evaluate(() => window.__game.placeTurret());
    expect(await page.evaluate(() => window.__game.getState().turretActive)).toBe(true);

    const survivor = (await page.evaluate(() => window.__game.getFeatures().survivors))[0];
    await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), survivor);
    await expect.poll(() => page.evaluate(
        () => window.__game.getState().rescuedSurvivors,
    )).toBeGreaterThan(0);
});

test("self-destruction escape awards victory bonus", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(9));
    await page.evaluate(() => window.__game.startSelfDestruct());
    expect(await page.evaluate(() => window.__game.getState().selfDestruct)).toBe(true);
    const escape = await page.evaluate(() => window.__game.getFeatures().escape);
    await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), escape);
    await expect(page.locator("#victory-screen")).toBeVisible();
    await expect(page.locator("#victory-time-bonus")).not.toHaveText("0");
});

test("forceGameOver stores score in isolated leaderboard", async ({ page, request }) => {
    await openTestGame(page);
    await page.evaluate(() => window.__game.forceGameOver(150));
    await expect(page.locator("#gameover-screen")).toBeVisible();
    const response = await request.get("/partials/leaderboard");
    expect(response.ok()).toBe(true);
    expect(await response.text()).toContain("E2E Posádka");
});

test("security headers and CSP allow the full game without violations", async ({ page }) => {
    test.setTimeout(90_000);
    const violations = [];
    const consoleErrors = [];
    await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
            window.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
        });
    });
    page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));

    const response = await page.goto("/?debug=1");
    const headers = response.headers();
    expect(headers["content-security-policy"]).toContain("script-src 'self' 'nonce-");
    expect(headers["content-security-policy"]).not.toContain("unsafe-inline");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["x-content-type-options"]).toBe("nosniff");

    // HTMX leaderboard swap must work under CSP.
    await page.locator("#player-name").fill("CSP QA");
    await page.locator("#join-btn").click();
    await expect(page.locator("#menu-screen [data-leaderboard]")).not.toContainText("Načítám", { timeout: 10_000 });

    // Full renderer (composer, SSAO, addons via importmap) must load under CSP.
    await page.locator("#start-btn").click();
    await expect(page.locator("#render-stats")).toContainText("COMPOSER", { timeout: 25_000 });

    // Score submission (fetch to same origin) must pass connect-src.
    const saved = await page.evaluate(async () => {
        const run = await fetch("/api/runs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode: "classic" }),
        }).then((response) => response.json());
        const result = await fetch("/api/scores", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "CSP QA", score: 1, level: 1, token: run.token }),
        });
        return result.status;
    });
    expect(saved).toBe(201);

    violations.push(...(await page.evaluate(() => window.__cspViolations)));
    expect(violations).toEqual([]);
    expect(consoleErrors.filter((text) => /Content Security Policy|Refused to/i.test(text))).toEqual([]);
});

test("game page cannot be framed by another origin", async ({ page }) => {
    const response = await page.goto("/");
    const csp = response.headers()["content-security-policy"];
    expect(csp).toContain("frame-ancestors 'none'");
    const health = await page.request.get("/health");
    expect(health.ok()).toBe(true);
    expect((await health.json()).status).toBe("ok");
    const docs = await page.request.get("/api/docs");
    expect(docs.status()).toBe(404);
});

test("game-over and victory leaderboard panels refresh after saving", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => sessionStorage.setItem("player_name", "Panel QA"));
    await page.evaluate(() => window.__game.forceGameOver(240));
    await expect(page.locator("#gameover-screen")).toBeVisible();
    // Regression: htmx queued all refreshes on <body> and dropped the middle panel.
    for (const id of ["#menu-screen", "#gameover-screen", "#victory-screen"]) {
        await expect(page.locator(`${id} [data-leaderboard]`)).toContainText("Panel QA");
    }
});

test("leaderboard shows an error instead of loading forever", async ({ page }) => {
    await page.route("**/partials/leaderboard**", (route) => route.fulfill({ status: 500, body: "boom" }));
    await page.goto("/");
    await expect(page.locator("#menu-screen [data-leaderboard]")).toContainText("nepodařilo načíst");
});

test("menu fits low laptop screens without clipping under the title", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/");
    await page.locator("#player-name").fill("Layout QA");
    await page.locator("#join-btn").click();
    const box = await page.evaluate(() => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        return { header: rect(".app-header").bottom, card: rect("#menu-screen .game-card").top, start: rect("#start-btn").bottom };
    });
    expect(box.card).toBeGreaterThanOrEqual(box.header);
    expect(box.start).toBeLessThanOrEqual(720);
});

test("empty run is not written to the leaderboard", async ({ page, request }) => {
    await openTestGame(page);
    await page.evaluate(() => sessionStorage.setItem("player_name", "Nula QA"));
    await page.evaluate(() => window.__game.forceGameOver(0));
    await expect(page.locator("#gameover-save-status")).toContainText("neukládá");
    expect(await (await request.get("/partials/leaderboard")).text()).not.toContain("Nula QA");
});

test("failed score save offers retry with a Czech message", async ({ page }) => {
    await openTestGame(page);
    let attempts = 0;
    await page.route("**/api/scores", (route) => {
        attempts += 1;
        if (attempts === 1) return route.abort("failed");
        return route.continue();
    });
    await page.evaluate(() => sessionStorage.setItem("player_name", "Retry QA"));
    await page.evaluate(() => window.__game.forceGameOver(90));
    await expect(page.locator("#gameover-save-status")).toContainText("Spojení s terminálem selhalo");
    await expect(page.locator("#gameover-save-retry")).toBeVisible();
    await page.locator("#gameover-save-retry").click();
    await expect(page.locator("#gameover-save-status")).toContainText("bezpečně uložen");
    await expect(page.locator("#gameover-save-retry")).toBeHidden();
    await expect(page.locator("#gameover-screen [data-leaderboard]")).toContainText("Retry QA");
});

test("login rejects invisible characters before the run starts", async ({ page }) => {
    await page.goto("/");
    await page.locator("#player-name").fill("Rip\u200bley");
    await page.locator("#join-btn").click();
    await expect(page.locator("#login-error")).toContainText("nepovolené");
    await expect(page.locator("#menu-screen")).toBeHidden();
});

test("pause and end screens focus their primary action", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => window.__game.forceGameOver(10));
    await expect(page.locator("#retry-btn")).toBeFocused();
});

test("oxygen zones lie on walkable floor and drain oxygen on every level", async ({ page }) => {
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

test("pickups are collected by horizontal distance, not eye height", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(5));
    const outcome = await page.evaluate(() => {
        const pickup = window.__game.getPickups().find((item) => item.kind === "turret");
        if (!pickup) return null;
        const before = window.__game.getPickups().length;
        // 0.9 m away horizontally: inside the 1.15 m radius, but >1.15 m in 3D from eye height.
        window.__game.setPlayerPos(pickup.position.x + 0.9, pickup.position.z);
        window.__game.tickGame(0.2);
        return { before, after: window.__game.getPickups().length };
    });
    expect(outcome).not.toBeNull();
    expect(outcome.after).toBe(outcome.before - 1);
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

test("enemies touching walls are not teleported", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(4, { spawnEnemies: true }));
    const moved = await page.evaluate(() => {
        window.__game.setGodmode(true);
        window.__game.tickGame(3.2); // spawn grace
        const before = window.__game.getEnemies().map((enemy) => ({ ...enemy.position }));
        let maxJump = 0;
        for (let frame = 0; frame < 240; frame += 1) {
            const prev = window.__game.getEnemies().map((enemy) => ({ ...enemy.position }));
            window.__game.tickGame(1 / 60);
            window.__game.getEnemies().forEach((enemy, index) => {
                if (!prev[index]) return;
                maxJump = Math.max(maxJump, Math.hypot(enemy.position.x - prev[index].x, enemy.position.z - prev[index].z));
            });
        }
        return { count: before.length, maxJump };
    });
    expect(moved.count).toBeGreaterThan(0);
    // Fastest enemy ≈ 4.4 m/s ×1.9 jump boost → < 0.2 m per frame; a teleport is metres.
    expect(moved.maxJump).toBeLessThan(1);
});

test("settings: key rebinding, look options and persistence", async ({ page }) => {
    await page.goto("/");
    await page.locator("#player-name").fill("Settings QA");
    await page.locator("#join-btn").click();
    await page.locator("#settings-btn").click();
    await expect(page.locator("#settings-screen")).toBeVisible();
    await page.locator('[data-action="interact"]').click();
    await page.keyboard.press("KeyG");
    await expect(page.locator('[data-action="interact"]')).toContainText("G");
    await page.locator("#fov-slider").fill("90");
    await page.locator("#invert-y").check();
    await page.locator("#settings-back-btn").click();
    await expect(page.locator("#menu-screen")).toBeVisible();
    await expect(page.locator('[data-binding="interact"]')).toHaveText("G");

    await page.reload();
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("orion_settings")));
    expect(stored.bindings.interact[0]).toBe("KeyG");
    expect(stored.fov).toBe(90);
    expect(stored.invertY).toBe(true);
    await expect(page.locator('[data-binding="interact"]')).toHaveText("G");
});

test("sector complete shows stats, bonus and applies the chosen upgrade", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => {
        window.__game.tickGame(1);
        window.__game.registerKillForTest(10);
        window.__game.forceLevelComplete();
    });
    await expect(page.locator("#level-complete-screen")).toBeVisible();
    await expect(page.locator("#level-stats")).toContainText("Zabití");
    await expect(page.locator("#level-bonus")).toContainText("+250");
    await page.locator('[data-upgrade="armor"]').click();
    await expect(page.locator('[data-upgrade="armor"]')).toHaveAttribute("aria-checked", "true");
    const info = await page.evaluate(async () => {
        await window.__game.nextLevel();
        return window.__game.getRunInfo();
    });
    expect(info.maxHp).toBe(120);
    expect(info.loadout.upgrades).toEqual(["armor"]);
    await expect(page.locator("#health-value")).toHaveText("120/120");
});

test("turret upgrade carries kits and lifetime into the next sector", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => window.__game.forceLevelComplete());
    await page.locator('[data-upgrade="turret"]').click();
    const info = await page.evaluate(async () => {
        await window.__game.nextLevel();
        return window.__game.getRunInfo();
    });
    expect(info.turretKits).toBe(1);
    expect(info.turretLifetimeBonus).toBe(10);
});

test("combo multiplies score and shows on the HUD", async ({ page }) => {
    await openTestGame(page);
    const result = await page.evaluate(() => {
        window.__game.registerKillForTest(10);
        window.__game.registerKillForTest(10);
        return window.__game.registerKillForTest(10);
    });
    expect(result.score).toBe(10 + 11 + 12);
    expect(result.combo).toBe(3);
    await expect(page.locator("#combo-panel")).toBeVisible();
    await expect(page.locator("#combo-value")).toContainText("×1,2");
});

test("pulse rifle overheats under sustained fire and cools down", async ({ page }) => {
    await openTestGame(page);
    const heat = await page.evaluate(() => {
        const start = performance.now() / 1000;
        for (let index = 0; index < 20; index += 1) window.__game.shoot(start + index * 0.15);
        return window.__game.getRunInfo();
    });
    expect(heat.overheated).toBe(true);
    await expect(page.locator("#heat-track")).toHaveClass(/overheated/);
    await page.evaluate(() => window.__game.tickGame(3));
    const cooled = await page.evaluate(() => window.__game.getRunInfo());
    expect(cooled.overheated).toBe(false);
    expect(cooled.heat).toBeLessThan(0.35);
});

test("weapon strip shows unlocked weapons with ammo", async ({ page }) => {
    await openTestGame(page);
    await expect(page.locator('.weapon-slot[data-weapon="shotgun"]')).toHaveClass(/locked/);
    await page.evaluate(() => window.__game.skipToLevel(2));
    const weapon = await page.evaluate(() => window.__game.getPickups().find((pickup) => pickup.kind === "weapon"));
    await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), weapon.position);
    await expect.poll(() => page.evaluate(() => window.__game.getState().weapon)).toBe("shotgun");
    await expect(page.locator('.weapon-slot[data-weapon="shotgun"]')).not.toHaveClass(/locked/);
    await expect(page.locator('.weapon-slot[data-weapon="shotgun"]')).toHaveClass(/active/);
});

test("saved score is highlighted with its rank", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => sessionStorage.setItem("player_name", "Rank QA"));
    await page.evaluate(() => window.__game.forceGameOver(321));
    await expect(page.locator("#gameover-save-status")).toContainText("místo v žebříčku");
    await expect(page.locator("#gameover-screen tr.is-highlight")).toContainText("Rank QA");
    await expect(page.locator("#gameover-stats")).toContainText("Dosažený sektor");
});

test("daily mission registers a daily run and shows the daily briefing", async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto("/");
    await page.locator("#player-name").fill("Daily QA");
    await page.locator("#join-btn").click();
    const runRequest = page.waitForRequest((request) => request.url().endsWith("/api/runs"));
    await page.locator("#daily-btn").click();
    const body = JSON.parse((await runRequest).postData());
    expect(body.mode).toBe("daily");
    await expect(page.locator("#briefing-kicker")).toContainText("DENNÍ MISE");
    await expect(page.locator("#briefing-list")).toContainText("Boss:");
});

test("leaderboard tabs switch between overall and daily boards", async ({ page }) => {
    await page.goto("/");
    await page.locator("#player-name").fill("Tabs QA");
    await page.locator("#join-btn").click();
    const dailyLoad = page.waitForResponse((response) => response.url().includes("mode=daily"));
    await page.locator('[data-board-mode="daily"]').click();
    await dailyLoad;
    await expect(page.locator('[data-board-mode="daily"]')).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#menu-screen [data-leaderboard]")).toContainText("Denní mise");
});

test("unknown page shows a Czech error page", async ({ page }) => {
    const response = await page.goto("/neexistujici-sektor");
    expect(response.status()).toBe(404);
    await expect(page.locator("body")).toContainText("Tahle část stanice neexistuje");
    await expect(page.locator("a[href='/']")).toBeVisible();
});
