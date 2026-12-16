import { expect, test } from "@playwright/test";
import { openTestGame } from "./helpers.js";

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
    // The objective flow switches to the escape step and opens every door (02 §10.1 step 6).
    const objectives = await page.evaluate(() => {
        window.__game.tickGame(0.1);
        return {
            objectives: window.__game.getObjectives(),
            locked: window.__game.getDoors().filter((door) => door.locked).length,
        };
    });
    expect(objectives.objectives.current.id).toBe("escape");
    expect(objectives.objectives.signTarget).toBe("escape");
    expect(objectives.locked).toBe(0);
    const escape = await page.evaluate(() => window.__game.getFeatures().escape);
    await page.evaluate(({ x, z }) => window.__game.setPlayerPos(x, z), escape);
    await expect(page.locator("#victory-screen")).toBeVisible();
    await expect(page.locator("#victory-time-bonus")).not.toHaveText("0");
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

test("\"Hrát znovu\" during a slow score save keeps every run's score (CORR-1)", async ({ page }) => {
    test.setTimeout(90_000);
    const SAVING = "Odesílám záznam do terminálu…";
    const posts = [];
    const statuses = [];
    // The first two POST /api/scores wait until the test releases them (a slow connection).
    const gates = [0, 1].map(() => {
        let release;
        const promise = new Promise((resolve) => {
            release = resolve;
        });
        return { promise, release };
    });
    await page.route(/\/api\/scores$/, async (route) => {
        if (route.request().method() !== "POST") {
            await route.continue();
            return;
        }
        const index = posts.length;
        posts.push(JSON.parse(route.request().postData() || "{}").score);
        await gates[index]?.promise;
        const response = await route.fetch();
        statuses.push(response.status());
        // On a very slow machine the page may have given up on a held request (15 s timeout).
        await route.fulfill({ response }).catch(() => {});
    });
    const endRun = async (score) => {
        // Not awaited in the page: finishRun resolves only after the (held) save.
        await page.evaluate((value) => {
            window.__game.forceGameOver(value);
        }, score);
        await expect(page.locator("#gameover-screen")).toBeVisible();
        await expect(page.locator("#gameover-score")).toHaveText(String(score));
    };
    const playAgain = async () => {
        await page.locator("#retry-btn").click();
        await expect.poll(() => page.evaluate(() => window.__game.getPhase()), { timeout: 20_000 }).toBe("playing");
    };
    try {
        await openTestGame(page);
        // Run 1 ends; "Hrát znovu" while its save is in flight; the answer arrives during run 2.
        await endRun(512);
        await expect(page.locator("#gameover-save-status")).toHaveText(SAVING);
        await playAgain();
        expect(statuses).toHaveLength(0);
        gates[0].release();
        await expect.poll(() => statuses.length).toBe(1);
        // Run 2 must still be posted (the late answer of run 1 used to mark it as saved).
        await endRun(733);
        await expect.poll(() => posts.length).toBe(2);
        await expect(page.locator("#gameover-save-status")).toHaveText(SAVING);
        // Run 3 ends while run 2 is still being saved: it is posted too and shows its own result.
        await playAgain();
        await endRun(801);
        await expect(page.locator("#gameover-save-status")).toContainText("Záznam byl bezpečně uložen", { timeout: 15_000 });
        expect(posts).toEqual([512, 733, 801]);
        // The late answer of run 2 leaves the end screen of run 3 alone.
        gates[1].release();
        await expect.poll(() => statuses.length).toBe(3);
        await expect(page.locator("#gameover-save-status")).toContainText("Záznam byl bezpečně uložen");
        await expect(page.locator("#gameover-save-retry")).toBeHidden();
        await expect(page.locator("#gameover-score")).toHaveText("801");
        expect(statuses).toEqual([201, 201, 201]);
    } finally {
        gates.forEach((gate) => gate.release());
    }
});

test("closed doors stop real shots and a shot over a low bench still hits (GAME-1, GAME-2)", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page);
    const result = await page.evaluate(async () => {
        const game = window.__game;
        const { GAME_CONFIG } = await import("/static/js/config.js");
        const eye = GAME_CONFIG.player.height;
        game.setGodmode(true);
        game.setPerceptionEnabled(false);
        const clear = (point) => game.isWalkable(point.x, point.z) && !game.isInsideAnyCollider({ ...point, y: 0 });
        let clock = 5000;
        /** Real shots (game.shoot, projectiles through the game loop) from `from` at enemy `id`. */
        const fire = (from, id, aimHeight) => {
            let shots = 0;
            for (let frame = 0; frame < 60; frame += 1) {
                clock += 1 / 60;
                game.setPlayerPos(from.x, from.z);
                const rig = game.getEnemyRigs().find((item) => item.id === id);
                if (!rig) break;
                const top = rig.hitSpheres.reduce((best, sphere) => (sphere.y > best.y ? sphere : best));
                const dx = top.x - from.x;
                const dz = top.z - from.z;
                game.setViewForTest(Math.atan2(-dx, -dz), Math.atan2((aimHeight ?? top.y) - eye, Math.hypot(dx, dz)));
                if (frame % 12 === 0 && game.shoot(clock)) shots += 1;
                game.tickGame(1 / 60);
            }
            return shots;
        };
        const hpOf = (id) => game.getEnemies().find((enemy) => enemy.id === id)?.hp ?? 0;

        // --- GAME-1: a crawler 4 m behind a closed, unlocked door -------------------------
        let door = null;
        for (const candidate of game.getDoors().filter((item) => item.kind !== "open" && !item.locked)) {
            for (const [nx, nz] of [[1, 0], [0, 1]]) {
                const near = { x: candidate.x + nx * 4, z: candidate.z + nz * 4 };
                const far = { x: candidate.x - nx * 4, z: candidate.z - nz * 4 };
                if (clear(near) && clear(far)) {
                    door = { id: candidate.id, near, far, mid: { x: candidate.x + nx * 1.5, z: candidate.z + nz * 1.5 } };
                    break;
                }
            }
            if (door) break;
        }
        if (!door) return { error: "no closed door with free floor on both sides in sector 1" };
        game.clearLivingEnemies();
        game.setPlayerPos(door.near.x, door.near.z);
        game.tickGame(2); // the door closes again behind the test teleport
        const behind = game.spawnEnemyForTest("crawler", door.far.x, door.far.z, { calmMode: "idle" });
        game.tickGame(0.5);
        const doorBefore = game.getDoors().find((item) => item.id === door.id);
        const behindBefore = hpOf(behind);
        const behindShots = fire(door.near, behind, 0.45);
        const behindAfter = hpOf(behind);
        const doorAfter = game.getDoors().find((item) => item.id === door.id);
        // Control: the same shots at a crawler on the player's side of the door do hit.
        game.clearLivingEnemies();
        const front = clear(door.mid) ? game.spawnEnemyForTest("crawler", door.mid.x, door.mid.z, { calmMode: "idle" }) : null;
        game.tickGame(0.5);
        const frontBefore = front === null ? null : hpOf(front);
        if (front !== null) fire(door.near, front, 0.45);
        const frontAfter = front === null ? null : hpOf(front);

        // --- GAME-2: a hunter behind a low prop (bench, console, bed: top <= 1.1 m) -------
        const colliders = game.getColliders();
        const crossed = (a, b, box, margin) => {
            // Segment a -> b against the box grown by `margin` (slab test in XZ).
            let enter = 0;
            let exit = 1;
            const origin = [a.x, a.z];
            const delta = [b.x - a.x, b.z - a.z];
            const low = [box.minX - margin, box.minZ - margin];
            const high = [box.maxX + margin, box.maxZ + margin];
            for (let axis = 0; axis < 2; axis += 1) {
                if (Math.abs(delta[axis]) < 1e-9) {
                    if (origin[axis] < low[axis] || origin[axis] > high[axis]) return false;
                    continue;
                }
                let t0 = (low[axis] - origin[axis]) / delta[axis];
                let t1 = (high[axis] - origin[axis]) / delta[axis];
                if (t0 > t1) [t0, t1] = [t1, t0];
                enter = Math.max(enter, t0);
                exit = Math.min(exit, t1);
                if (enter > exit) return false;
            }
            return true;
        };
        const lowProps = colliders.filter((box) => Number.isFinite(box.top) && box.top <= 1.1
            && box.blocksSight !== true && box.type !== "hull-shell" && box.type !== "barrel");
        let prop = null;
        for (const box of lowProps) {
            const cx = (box.minX + box.maxX) / 2;
            const cz = (box.minZ + box.maxZ) / 2;
            const hx = (box.maxX - box.minX) / 2;
            const hz = (box.maxZ - box.minZ) / 2;
            for (const [nx, nz, half] of [[1, 0, hx], [-1, 0, hx], [0, 1, hz], [0, -1, hz]]) {
                const enemy = { x: cx + nx * (half + 0.9), z: cz + nz * (half + 0.9) };
                const player = { x: cx - nx * (half + 4.5), z: cz - nz * (half + 4.5) };
                if (!clear(enemy) || !clear(player) || !game.losForTest(player, enemy)) continue;
                // Only this prop lies under the line of fire.
                if (colliders.some((other) => other.id !== box.id && other.type !== "hull-shell"
                    && crossed(player, enemy, other, 0.3))) continue;
                prop = { type: box.type, top: box.top, enemy, player };
                break;
            }
            if (prop) break;
        }
        if (!prop) return { error: "no low prop with a free line of fire in sector 1" };
        game.clearLivingEnemies();
        game.setPlayerPos(prop.player.x, prop.player.z);
        const hunter = game.spawnEnemyForTest("hunter", prop.enemy.x, prop.enemy.z, { calmMode: "idle" });
        game.tickGame(0.5);
        const hunterBefore = hpOf(hunter);
        const hunterShots = fire(prop.player, hunter);
        const hunterAfter = hpOf(hunter);
        return {
            door: {
                id: door.id,
                opennessBefore: doorBefore.openness,
                opennessAfter: doorAfter.openness,
                shots: behindShots,
                behindBefore,
                behindAfter,
                frontBefore,
                frontAfter,
            },
            prop: { type: prop.type, top: prop.top, shots: hunterShots, hunterBefore, hunterAfter },
        };
    });
    expect(result.error).toBeUndefined();
    // GAME-1: the door stayed closed and the crawler behind it lost no HP; the control did.
    expect(result.door.opennessBefore).toBe(0);
    expect(result.door.opennessAfter).toBe(0);
    expect(result.door.shots).toBeGreaterThanOrEqual(3);
    expect(result.door.behindBefore).toBeGreaterThan(0);
    expect(result.door.behindAfter).toBe(result.door.behindBefore);
    expect(result.door.frontBefore).not.toBeNull();
    expect(result.door.frontAfter).toBeLessThan(result.door.frontBefore);
    // GAME-2: shots at the hunter's head fly over the low prop and hurt it.
    expect(result.prop.top).toBeLessThanOrEqual(1.1);
    expect(result.prop.shots).toBeGreaterThanOrEqual(3);
    expect(result.prop.hunterAfter).toBeLessThan(result.prop.hunterBefore);
});
