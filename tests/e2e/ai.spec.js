import { expect, test } from "@playwright/test";
import { openTestGame } from "./helpers.js";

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
    // MAP-1 (hotfix v7.1): the sensor shows a contact only in a revealed room. One step
    // in the stalker's room reveals it (a visit); the player is back at the start afterwards.
    await page.evaluate((roomId) => {
        const game = window.__game;
        const back = game.getPlayerPos();
        const room = game.getRooms().find((item) => item.id === roomId);
        game.setPlayerPos(room.anchor.x, room.anchor.z);
        game.tickGame(1 / 60);
        game.setPlayerPos(back.x, back.z);
    }, initial.stalker.roomId);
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

test("enemies touching walls are not teleported", async ({ page }) => {
    test.setTimeout(60_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(4, { spawnEnemies: true }));
    const moved = await page.evaluate(() => {
        window.__game.setGodmode(true);
        window.__game.tickGame(3.2); // spawn grace
        const before = window.__game.getEnemies();
        let maxJump = 0;
        for (let frame = 0; frame < 240; frame += 1) {
            // Pair by id (deaths and spawns reorder the list); agents in a vent travel along it.
            const prev = new Map(window.__game.getEnemies().map((enemy) => [enemy.id, { ...enemy.position }]));
            window.__game.tickGame(1 / 60);
            window.__game.getEnemies().forEach((enemy) => {
                const last = prev.get(enemy.id);
                if (!last || enemy.aiState === "vent") return;
                maxJump = Math.max(maxJump, Math.hypot(enemy.position.x - last.x, enemy.position.z - last.z));
            });
        }
        return { count: before.length, maxJump };
    });
    expect(moved.count).toBeGreaterThan(0);
    // Fastest ground enemy: hunter sprint ≈ 5.5 m/s → < 0.2 m per frame; a teleport is metres.
    expect(moved.maxJump).toBeLessThan(1);
});

// ---------------------------------------------------------------- AI v7 (doc 05 §7.1 N6–N7, doc 03 §18.2 AI1, AI4)

test("N6 enemies roam before they detect the player", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(3, { spawnEnemies: true }));
    const result = await page.evaluate(() => {
        const game = window.__game;
        game.setGodmode(true);
        game.setPerceptionEnabled(false);
        game.tickGame(3.2);
        const problems = [];
        const stall = new Map();
        const stalled = new Set();
        for (let step = 0; step < 12 * 4; step += 1) {
            game.tickGame(0.25);
            game.getEnemies().forEach((enemy) => {
                if (enemy.insideCollider) problems.push(`${step}: #${enemy.id} inside a collider`);
                if (!enemy.inVent && !game.isWalkable(enemy.position.x, enemy.position.z)) {
                    problems.push(`${step}: #${enemy.id} off the floor`);
                }
                // walking states with no speed: pinned by a prop or a door frame
                const walking = (enemy.aiSub === "patrol" || enemy.aiSub === "wander") && !enemy.inVent && !enemy.vent;
                const count = walking && enemy.speed < 0.15 ? (stall.get(enemy.id) ?? 0) + 1 : 0;
                stall.set(enemy.id, count);
                if (count >= 20) stalled.add(`#${enemy.id} ${enemy.type}`); // 5 s (patrol stops last 1–4 s)
            });
        }
        // roamers: on the floor, not sessile, not in the ducts, not waiting in ambush
        const still = game.getEnemies()
            .filter((enemy) => !enemy.static && !enemy.state && !enemy.inVent && !enemy.vent && enemy.aiSub !== "ambush" && enemy.maxDisplacement <= 2)
            .map((enemy) => `#${enemy.id} ${enemy.type} ${enemy.aiSub} ${enemy.maxDisplacement} m`);
        return { problems, still, stalled: [...stalled], stats: game.getAiStats(), hp: game.getHP() };
    });
    expect(result.stats.version).toBe("v7");
    expect(result.problems).toEqual([]);
    // Hotfix v7.1 (AI-2): the strict threshold of doc 05 is back: 0.6 of everything except the
    // ceiling stalkers. (The floor islands of world generator v5 had it relaxed to "0.6 of the
    // ground roamers and 0.5 of all".) On the S3 test station 2 sessile shriekers, 2 hunters
    // in ambush and 2 eels in the ducts wait by design, so every roamer has to move.
    expect(result.stats.total - result.stats.ceiling).toBeGreaterThan(0);
    expect(result.stats.movedSinceSpawn).toBeGreaterThanOrEqual(0.6 * (result.stats.total - result.stats.ceiling));
    expect(result.still, "roamers that did not move 2 m").toEqual([]);
    expect(result.stalled, "wants to walk and stands for 3 s").toEqual([]);
    expect(result.stats.byState.chase).toBe(0);
    expect(result.stats.byState.attack).toBe(0);
});

test("N7 gunshot noise draws enemies, footsteps only nearby", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(1));
    // Hearing runs along the navigation graph, so the test looks for a spot behind a wall
    // (no line of sight) 6–12 m from a room anchor whose sound distance is short enough for a
    // pulse shot (14 m × the v7 radius scale, loudness 0.6; ≤ 8.5 m keeps a wide margin), and a
    // far spot (≥ 25 m of sound). Players stand on room anchors (F2: the v7 station, getRooms).
    const spots = await page.evaluate(() => {
        const game = window.__game;
        const bounds = game.getBounds();
        const walkable = [];
        for (let x = Math.ceil(bounds.minX); x <= bounds.maxX; x += 1) {
            for (let z = Math.ceil(bounds.minZ); z <= bounds.maxZ; z += 1) {
                if (game.isWalkable(x, z) && !game.isInsideAnyCollider({ x, y: 0, z, radius: 0.9 })) walkable.push({ x, z });
            }
        }
        const anchors = game.getRooms()
            .filter((room) => room.zone === "room" && !room.isBoss)
            .map((room) => room.anchor)
            .filter((anchor) => !game.isInsideAnyCollider({ ...anchor, y: 0, radius: 0.9 }));
        let best = null;
        for (const player of anchors) {
            for (const listener of walkable) {
                const euclid = Math.hypot(listener.x - player.x, listener.z - player.z);
                if (euclid < 6 || euclid > 12) continue;
                const probe = game.probeHearing(player, listener);
                if (probe.lineOfSight || probe.soundDistance > 8.5) continue;
                if (!best || probe.soundDistance < best.probe.soundDistance) best = { player, listener, probe };
            }
            if (best) break;
        }
        if (!best) return null;
        let far = null;
        for (const p of walkable) {
            if (Math.hypot(p.x - best.player.x, p.z - best.player.z) < 25) continue;
            const probe = game.probeHearing(best.player, p);
            if (probe.soundDistance >= 25 && !probe.lineOfSight) {
                far = { p, probe };
                break;
            }
        }
        return { ...best, far: far?.p ?? null, farProbe: far?.probe ?? null };
    });
    expect(spots, "a hidden spot within pulse hearing range").toBeTruthy();
    expect(spots.far, "a spot out of hearing range").toBeTruthy();
    expect(spots.probe.lineOfSight).toBe(false);
    expect(spots.probe.euclid).toBeGreaterThanOrEqual(6);

    const states = await page.evaluate(({ player, listener, far }) => {
        const game = window.__game;
        game.setGodmode(true);
        game.setPerceptionEnabled(true);
        game.setPlayerPos(player.x, player.z);
        const a = game.spawnEnemyForTest("crawler", listener.x, listener.z, { calmMode: "idle" });
        const b = game.spawnEnemyForTest("crawler", far.x, far.z, { calmMode: "idle" });
        const stateOf = (id) => game.getEnemies().find((enemy) => enemy.id === id)?.aiState ?? null;
        // Footsteps (player.js emits them every 1.8 m): too quiet for either enemy.
        game.move("forward", 0.25);
        game.move("back", 0.25);
        game.setPlayerPos(player.x, player.z);
        game.tickGame(0.5);
        const afterSteps = { a: stateOf(a), b: stateOf(b) };
        game.shoot();
        game.tickGame(0.5);
        return { ids: { a, b }, afterSteps, afterShot: { a: stateOf(a), b: stateOf(b) }, stats: game.getAiStats() };
    }, spots);
    expect(states.ids.a).not.toBeNull();
    expect(states.ids.b).not.toBeNull();
    expect(states.afterSteps.a).not.toBe("investigate");
    expect(states.afterSteps.b).not.toBe("investigate");
    expect(["investigate", "search"]).toContain(states.afterShot.a);
    expect(["patrol", "idle"]).toContain(states.afterShot.b);
});

test("AI1 AI stays within per-frame budgets", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(9, { spawnEnemies: true }));
    const result = await page.evaluate(() => {
        const game = window.__game;
        game.setGodmode(true);
        game.getAiStats({ reset: true });
        let maxRays = 0;
        let maxAstar = 0;
        for (let frame = 0; frame < 300; frame += 1) {
            game.tickGame(1 / 60);
            const stats = game.getAiStats();
            maxRays = Math.max(maxRays, stats.losRays);
            maxAstar = Math.max(maxAstar, stats.astar);
        }
        return { maxRays, maxAstar, stats: game.getAiStats() };
    });
    expect(result.stats.version).toBe("v7");
    expect(result.stats.total).toBeGreaterThan(0);
    expect(result.stats.losBudget).toBe(16); // test mode renders "low"
    expect(result.maxRays).toBeLessThanOrEqual(16);
    expect(result.stats.maxLosRays).toBeLessThanOrEqual(16);
    expect(result.maxAstar).toBeLessThanOrEqual(4);
    expect(result.stats.aiMsAvg).toBeLessThan(6);
});

// N8 (doc 05 §7.1, doc 03 §18.2, step C3): every type of getEnemyTypes() (14 with ai:v7)
// spawns 6 m from the start, acts (moves; the sessile shrieker shrieks instead), stays out of
// colliders and dies to damageEnemyForTest with the score of its definition × the combo.
test("N8 every enemy type spawns, moves and can be killed", async ({ page }) => {
    test.setTimeout(180_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(9));
    const result = await page.evaluate(() => {
        const game = window.__game;
        game.setGodmode(true);
        const start = game.getPlayerStart();
        const types = game.getEnemyTypes();
        // A big room of the v7 station (the start lift and its doors are too tight for the
        // largest bodies; the arena stays locked until the terminal): the player stands at its
        // anchor, the enemy 4–8 m away in sight with 2 m of free floor around it.
        const rooms = (game.getRooms?.() ?? [])
            .filter((room) => !room.isStart && !room.isBoss && room.kind !== "corridor" && room.kind !== "junction")
            .sort((a, b) => (b.area ?? 0) - (a.area ?? 0));
        const origin = rooms[0]?.anchor ?? start;
        // isWalkable checks the floor only; props and walls are kept 2 m away explicitly.
        const solid = game.getColliders().filter((collider) => collider.type !== "hull-shell");
        const roomy = (x, z) => {
            for (let a = 0; a < 8; a += 1) {
                const angle = (a / 8) * Math.PI * 2;
                if (!game.isWalkable(x + Math.sin(angle) * 2, z + Math.cos(angle) * 2)) return false;
            }
            return solid.every((c) => Math.max(c.minX - x, 0, x - c.maxX) ** 2 + Math.max(c.minZ - z, 0, z - c.maxZ) ** 2 >= 4);
        };
        const spot = () => {
            for (const distance of [6, 5, 7, 4, 8]) {
                for (let k = 0; k < 32; k += 1) {
                    const angle = (k / 32) * Math.PI * 2;
                    const x = origin.x + Math.sin(angle) * distance;
                    const z = origin.z + Math.cos(angle) * distance;
                    if (!game.isWalkable(x, z) || !roomy(x, z)) continue;
                    if (game.probeHearing({ x: origin.x, z: origin.z }, { x, z })?.lineOfSight) return { x, z };
                }
            }
            return { x: origin.x, z: origin.z - 6 };
        };
        const rows = [];
        for (const type of types) {
            game.setPlayerPos(origin.x, origin.z);
            const at = spot();
            const id = game.spawnEnemyForTest(type, at.x, at.z);
            const row = { type, id, spawned: id !== null };
            if (id === null) {
                rows.push(row);
                continue;
            }
            const first = game.getEnemies().find((enemy) => enemy.id === id);
            row.definition = game.getEnemyDefinition(type);
            let attacked = false;
            let inside = first.insideCollider;
            for (let step = 0; step < 30; step += 1) {
                game.debugProvoke(id);
                game.tickGame(0.1);
                const enemy = game.getEnemies().find((item) => item.id === id);
                if (!enemy) break;
                if (enemy.attack || enemy.aiState === "attack") attacked = true;
                if (enemy.insideCollider) inside = true;
                row.moved = Math.max(row.moved ?? 0, enemy.maxDisplacement,
                    Math.hypot(enemy.position.x - first.position.x, enemy.position.z - first.position.z));
            }
            row.attacked = attacked;
            row.insideCollider = inside;
            const before = game.getState();
            const kill = game.damageEnemyForTest(id, 1e6);
            const after = game.getState();
            row.killed = kill.killed;
            row.scoreDelta = after.score - before.score;
            row.combo = game.getRunInfo().combo;
            row.alive = game.getEnemies().some((enemy) => enemy.id === id);
            rows.push(row);
        }
        return { types, rows, stats: game.getAiStats() };
    });
    expect(result.stats.version).toBe("v7");
    expect(result.types).toHaveLength(14);
    for (const row of result.rows) {
        expect(row.spawned, `${row.type} spawned`).toBe(true);
        expect(row.insideCollider, `${row.type} inside a collider`).toBe(false);
        if (row.definition.static) expect(row.attacked, `${row.type} shrieked`).toBe(true);
        else expect(row.moved >= 0.3 || row.attacked, `${row.type} moved ${row.moved} / attacked ${row.attacked}`).toBe(true);
        expect(row.killed, `${row.type} killed`).toBe(true);
        expect(row.alive, `${row.type} removed`).toBe(false);
        // combo rule of progression.js (COMBO: +0.1 per kill, at most × 2)
        const multiplier = row.combo <= 1 ? 1 : Math.min(2, 1 + (row.combo - 1) * 0.1);
        expect(row.scoreDelta, `${row.type} score`).toBe(Math.round(row.definition.score * multiplier));
    }
});

// AI5 (step C3): with ai:v7 every sector spawns the population of doc 03 §12.3
// (LEVEL_THREATS_V7; without vents the eels come as hunters).
test("AI5 the v7 population follows the sector threat table", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page);
    const sectors = await page.evaluate(async () => {
        const game = window.__game;
        const out = [];
        for (let level = 1; level <= game.getLevelCount(); level += 1) {
            await game.skipToLevel(level, { spawnEnemies: true });
            const threats = game.getLevelThreats(level);
            const counts = {};
            game.getEnemies().forEach((enemy) => {
                counts[enemy.type] = (counts[enemy.type] ?? 0) + 1;
            });
            out.push({ level, threats, counts, safe: game.getSpawnRules().safeRadius, enemies: game.getEnemies() });
        }
        return out;
    });
    for (const sector of sectors) {
        const expected = {};
        for (const [type, count] of Object.entries({ ...sector.threats.enemies })) expected[type] = (expected[type] ?? 0) + count;
        for (const [type, count] of Object.entries({ ...sector.threats.elite })) expected[type] = (expected[type] ?? 0) + count;
        expect(sector.counts, `S${sector.level}`).toEqual(expected);
        sector.enemies.forEach((enemy) => {
            expect(enemy.distanceFromStart, `S${sector.level} ${enemy.type} safe radius`).toBeGreaterThanOrEqual(sector.safe);
            expect(enemy.insideCollider, `S${sector.level} ${enemy.type} inside`).toBe(false);
        });
    }
    expect(sectors[0].counts.shrieker).toBe(1);
    expect(sectors[3].counts.swarm).toBe(2);
    expect(sectors[3].counts.dimmer).toBe(1);
    expect(sectors[8].counts.ram).toBe(3);
});

// AI4 (C1, C4): hunt mode over the v7 graph.
test("AI4 hunt mode brings the last enemies to the player", async ({ page }) => {
    test.setTimeout(90_000);
    await openTestGame(page);
    await page.evaluate(() => window.__game.skipToLevel(5, { spawnEnemies: true }));
    const result = await page.evaluate(() => {
        const game = window.__game;
        game.setGodmode(true);
        game.clearLivingEnemies({ keep: 2 });
        game.tickGame(0.1); // removes the dead
        const graphDistance = (id) => {
            const enemy = game.getEnemies().find((item) => item.id === id);
            return enemy ? game.probeHearing(enemy.position, game.getPlayerPos()).pathDistance : null;
        };
        const survivors = game.getEnemies().map((enemy) => ({ id: enemy.id, before: graphDistance(enemy.id) }));
        game.tickGame(40);
        const after = survivors.map((item) => ({ ...item, after: graphDistance(item.id) }));
        return { after, stats: game.getAiStats() };
    });
    expect(result.after).toHaveLength(2);
    for (const item of result.after) {
        expect(item.after, `#${item.id} closer by graph`).toBeLessThan(item.before);
    }
});

// GAME-3 (v7 review): hunt mode reaches the enemies it used to skip, so a sector cannot hang
// on them. The last enemy waiting in ambush (S4) keeps its spot until hunt mode starts, then
// gives it up and comes to the idle player; the last ceiling stalker (S9) crawls to the
// player along the graph (or drops and walks). Both within 90 s of game time.
test("AI4b hunt mode fetches the last ambusher and the last ceiling stalker", async ({ page }) => {
    test.setTimeout(240_000);
    await openTestGame(page);
    const run = (options) => page.evaluate(async ({ level, ambush }) => {
        const game = window.__game;
        await game.skipToLevel(level, { spawnEnemies: true });
        game.setGodmode(true);
        const start = game.getPlayerStart();
        game.setPlayerPos(start.x, start.z);
        const pathTo = (position) => game.probeHearing(position, start).pathDistance;
        let id = null;
        if (ambush) {
            // the farthest free nav node 45–70 m from the player along the graph
            let best = null;
            for (const node of game.getNavNodes()) {
                if (!game.isWalkable(node.x, node.z) || game.isInsideAnyCollider({ x: node.x, y: 0, z: node.z })) continue;
                const distance = pathTo({ x: node.x, z: node.z });
                if (distance >= 45 && distance <= 70 && (!best || distance > best.distance)) best = { x: node.x, z: node.z, distance };
            }
            if (!best) return { error: "no node 45–70 m away" };
            id = game.spawnEnemyForTest(ambush, best.x, best.z, { calmMode: "ambush" });
        } else {
            const stalkers = game.getEnemies().filter((enemy) => enemy.type === "CEILING_STALKER")
                .sort((a, b) => b.distanceFromStart - a.distanceFromStart);
            if (!stalkers.length) return { error: "no ceiling stalker" };
            id = stalkers[0].id;
        }
        // the sessile shriekers do not count for the clear; everything else dies
        for (const enemy of game.getEnemies()) {
            if (enemy.id !== id && enemy.type !== "shrieker") game.damageEnemyForTest(enemy.id, 1e6);
        }
        game.tickGame(0.5);
        const find = () => game.getEnemies().find((enemy) => enemy.id === id);
        const first = find();
        const out = {
            sub0: first?.aiSub ?? null,
            path0: first ? pathTo(first.position) : null,
            huntAt: null,
            pathAtHunt: null,
            subBeforeHunt: null,
            reachedAt: null,
            minPath: Infinity,
            boss: false,
        };
        for (let second = 1; second <= 130 && out.reachedAt === null; second += 1) {
            game.setPlayerPos(start.x, start.z);
            const before = find();
            if (out.huntAt === null && before) {
                out.subBeforeHunt = before.aiSub;
                out.pathAtHunt = pathTo(before.position);
            }
            game.tickGame(1);
            const enemy = find();
            if (!enemy) break;
            if (out.huntAt === null && game.getAiStats().hunt) out.huntAt = second;
            const path = pathTo(enemy.position);
            if (path < out.minPath) out.minPath = path;
            if (path <= 15) out.reachedAt = second;
        }
        out.boss = game.getBossState().bossSpawned;
        return out;
    }, options);

    const ambusher = await run({ level: 4, ambush: "hunter" });
    expect(ambusher.error).toBeUndefined();
    expect(ambusher.sub0).toBe("ambush");
    expect(ambusher.path0).toBeGreaterThanOrEqual(40);
    // before hunt mode the ambusher behaves as ever: it waits at its spot
    expect(ambusher.huntAt, "hunt mode started").not.toBeNull();
    expect(ambusher.huntAt).toBeGreaterThanOrEqual(20);
    expect(ambusher.subBeforeHunt).toBe("ambush");
    expect(ambusher.pathAtHunt).toBeGreaterThan(ambusher.path0 - 12);
    expect(ambusher.reachedAt, `ambusher within 15 m (closest ${ambusher.minPath} m)`).not.toBeNull();
    expect(ambusher.reachedAt - ambusher.huntAt).toBeLessThanOrEqual(90);
    expect(ambusher.boss).toBe(false);

    const stalker = await run({ level: 9, ambush: null });
    expect(stalker.error).toBeUndefined();
    expect(stalker.path0).toBeGreaterThan(30);
    expect(stalker.huntAt, "hunt mode started").not.toBeNull();
    expect(stalker.reachedAt, `ceiling stalker within 15 m (closest ${stalker.minPath} m)`).not.toBeNull();
    expect(stalker.reachedAt - stalker.huntAt).toBeLessThanOrEqual(90);
});

// ---------------------------------------------------------------- AI on the v7 station (doc 03 §19 step C4)

// AI3 (doc 03, 18.2): forceVentRoute sends an agent through a duct; ticked frame by frame the
// trip is continuous (< 1 m per frame) and ends walkable outside the colliders.
test("AI3 vent travel is continuous and exits inside the station", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page, { level: 5 });
    const result = await page.evaluate(() => {
        const game = window.__game;
        game.setGodmode(true);
        game.setPerceptionEnabled(false);
        const start = game.getPlayerStart();
        const spot = game.getRooms()
            .map((room) => room.anchor)
            .filter((p) => Math.hypot(p.x - start.x, p.z - start.z) >= 18 && game.isWalkable(p.x, p.z))
            .sort((a, b) => Math.hypot(a.x - start.x, a.z - start.z) - Math.hypot(b.x - start.x, b.z - start.z))[0];
        const id = game.spawnEnemyForTest("hunter", spot.x, spot.z, { calmMode: "idle" });
        game.tickGame(3.2); // spawn grace
        const route = game.forceVentRoute(id);
        if (!route) return { route: null };
        const find = () => game.getEnemies().find((enemy) => enemy.id === id);
        let previous = find().position;
        let maxStep = 0;
        let entered = false;
        let hidden = 0;
        const phases = [];
        for (let frame = 0; frame < 60 * 70; frame += 1) {
            game.tickGame(1 / 60);
            const enemy = find();
            if (!enemy) return { route, error: "the agent vanished" };
            maxStep = Math.max(maxStep, Math.hypot(enemy.position.x - previous.x, enemy.position.z - previous.z));
            previous = enemy.position;
            if (enemy.inVent) {
                entered = true;
                if (enemy.vent && !phases.includes(enemy.vent)) phases.push(enemy.vent);
                if (enemy.vent === "travel") hidden += 1;
            } else if (entered) {
                return {
                    route,
                    entered,
                    exited: true,
                    maxStep,
                    phases,
                    hidden,
                    walkable: game.isWalkable(enemy.position.x, enemy.position.z),
                    insideCollider: enemy.insideCollider,
                    toExit: Math.hypot(enemy.position.x - route.exitPoint.x, enemy.position.z - route.exitPoint.z),
                    stats: game.getAiStats().vents,
                };
            }
        }
        return { route, entered, exited: false, maxStep, phases };
    });
    expect(result.route, "a vent route in S5").toBeTruthy();
    expect(result.error).toBeUndefined();
    expect(result.entered).toBe(true);
    expect(result.exited).toBe(true);
    expect(result.phases).toEqual(expect.arrayContaining(["enter", "travel", "rattle", "exit"]));
    expect(result.hidden).toBeGreaterThan(30);
    expect(result.maxStep).toBeLessThan(1);
    expect(result.walkable).toBe(true);
    expect(result.insideCollider).toBe(false);
    expect(result.toExit).toBeLessThanOrEqual(4.01);
    expect(result.stats.exits).toBeGreaterThanOrEqual(1);
});

// AI6 (C4): on the v7 station the population patrols from room to room without wedging in
// doorways (none stays within 0.3 m for 8 s next to a door while patrolling or chasing),
// and a pulse burst is heard through closed bulkheads (and ducts) by a crawler in another room.
test("AI6 on the v7 station enemies patrol through doors and hear gunfire across rooms", async ({ page }) => {
    test.setTimeout(150_000);
    await openTestGame(page, { level: 9, spawnEnemies: true });
    const roam = await page.evaluate(() => {
        const game = window.__game;
        game.setGodmode(true);
        game.setPerceptionEnabled(false);
        game.tickGame(3.2);
        const doors = game.getDoors();
        const history = new Map();
        const problems = [];
        const rooms = new Map();
        for (let second = 0; second < 30; second += 1) {
            game.tickGame(1);
            game.getEnemies().forEach((enemy) => {
                if (enemy.inVent || enemy.family === "stalker") return;
                const { x, z } = enemy.position;
                if (enemy.insideCollider) problems.push(`${second}: #${enemy.id} inside a collider`);
                if (!game.isWalkable(x, z)) problems.push(`${second}: #${enemy.id} off the floor`);
                const list = history.get(enemy.id) ?? [];
                list.push({ x, z, state: enemy.aiState });
                history.set(enemy.id, list);
                if (enemy.roomId) {
                    const seen = rooms.get(enemy.id) ?? new Set();
                    seen.add(enemy.roomId);
                    rooms.set(enemy.id, seen);
                }
                if (list.length < 9) return;
                const window = list.slice(-9);
                const moved = Math.max(...window.map((p) => Math.hypot(p.x - window[0].x, p.z - window[0].z)));
                const nearDoor = doors.some((door) => Math.hypot(door.x - x, door.z - z) <= 3);
                const busy = window.every((p) => p.state === "patrol" || p.state === "chase");
                if (nearDoor && busy && moved < 0.3) problems.push(`${second}: #${enemy.id} ${enemy.type} wedged at a door`);
            });
        }
        const visited = [...rooms.values()].map((set) => set.size);
        return { problems, stats: game.getAiStats(), multiRoom: visited.filter((n) => n >= 3).length };
    });
    expect(roam.stats.version).toBe("v7");
    expect(roam.problems).toEqual([]);
    const ground = roam.stats.total - roam.stats.ceiling - roam.stats.inVent;
    expect(ground).toBeGreaterThan(10);
    expect(roam.stats.movedSinceSpawn).toBeGreaterThanOrEqual(0.6 * ground);
    expect(roam.multiRoom, "agents that crossed ≥ 3 rooms").toBeGreaterThanOrEqual(5);
    expect(roam.stats.vents.entrances).toBeGreaterThan(0);

    // Hearing through rooms: on the same station without its population (bulkheads closed), two
    // rooms without line of sight 10–18 m of sound apart (leaves included), beyond the single-shot
    // alert reach; a pulse burst draws a crawler from one to the other.
    const heard = await page.evaluate(async () => {
        const game = window.__game;
        await game.skipToLevel(9); // one listener only
        game.setGodmode(true);
        game.setPerceptionEnabled(true);
        game.tickGame(0.5); // the door runtime closes the bulkheads
        const rooms = game.getRooms().filter((room) => room.kind !== "corridor" && !room.isBoss);
        let spots = null;
        for (const a of rooms) {
            for (const b of rooms) {
                if (spots || a.id === b.id) continue;
                const probe = game.probeHearing(a.anchor, b.anchor);
                if (probe.lineOfSight || probe.euclid < 6 || probe.pathDistance > 30) continue;
                if (probe.soundDistance < 10 || probe.soundDistance > 18) continue;
                spots = { player: a.anchor, listener: b.anchor, probe };
            }
        }
        if (!spots) return { spots: null };
        const { player, listener } = spots;
        game.setPlayerPos(player.x, player.z);
        const id = game.spawnEnemyForTest("crawler", listener.x, listener.z, { calmMode: "idle" });
        game.tickGame(3.2); // spawn grace
        const find = () => game.getEnemies().find((enemy) => enemy.id === id);
        const before = game.probeHearing(find().position, player).pathDistance;
        let awareness = 0;
        // A pulse burst (14 m, loudness 0.6), one propagation per shot: tickGame does not advance
        // the NoiseBus clock between calls, so real shots would merge into one sample here.
        for (let shot = 0; shot < 12; shot += 1) {
            game.emitNoise({ x: player.x, z: player.z, radius: 14, kind: "gunshot", loudness: 0.6 });
            game.tickGame(0.15);
            awareness = Math.max(awareness, find()?.awareness ?? 0);
        }
        game.tickGame(6);
        const enemy = find();
        return { spots, id, before, after: game.probeHearing(enemy.position, player).pathDistance, awareness, state: enemy.aiState };
    });
    expect(heard.spots, "two rooms 10–18 m of sound apart").toBeTruthy();
    expect(heard.id).not.toBeNull();
    expect(heard.awareness).toBeGreaterThanOrEqual(0.3);
    expect(heard.after, "the crawler came towards the shooting").toBeLessThan(heard.before - 4);
});

// GAME-7 (v7 review): the pulse rifle is heard across rooms. An idle crawler 23–28 m of sound
// from the player (no line of sight) reacts to a short burst of three pulse shots and goes to
// investigate; one beyond the rifle's reach (30.8 m along the graph) hears nothing. S1 and S5.
test("AI6b a pulse burst is heard 23–28 m along the graph, not beyond the rifle's reach", async ({ page }) => {
    test.setTimeout(150_000);
    await openTestGame(page);
    for (const level of [1, 5]) {
        const result = await page.evaluate(async (number) => {
            const game = window.__game;
            await game.skipToLevel(number); // no population: one listener at a time
            game.setGodmode(true);
            game.setPerceptionEnabled(true);
            const start = game.getPlayerStart();
            game.setPlayerPos(start.x, start.z);
            game.tickGame(0.5); // the door runtime closes the bulkheads
            const spots = { near: [], far: [] };
            for (const node of game.getNavNodes()) {
                if (!game.isWalkable(node.x, node.z) || game.isInsideAnyCollider({ x: node.x, y: 0, z: node.z })) continue;
                const probe = game.probeHearing(start, { x: node.x, z: node.z });
                if (probe.lineOfSight) continue;
                const spot = { x: node.x, z: node.z, sound: probe.soundDistance };
                const list = probe.soundDistance >= 23 && probe.soundDistance <= 28 ? spots.near
                    : probe.soundDistance >= 31.5 && probe.soundDistance <= 40 ? spots.far : null;
                if (list && list.length < 6 && !list.some((other) => Math.hypot(other.x - spot.x, other.z - spot.z) < 4)) list.push(spot);
            }
            const listen = (spot) => {
                game.clearLivingEnemies();
                game.tickGame(0.1);
                game.setPlayerPos(start.x, start.z);
                const id = game.spawnEnemyForTest("crawler", spot.x, spot.z, { calmMode: "idle" });
                const find = () => game.getEnemies().find((enemy) => enemy.id === id);
                game.tickGame(3.4); // spawn grace
                const calm = find();
                if (!calm || (calm.awareness ?? 0) > 0.05) return null; // it noticed the player some other way
                let awareness = 0;
                const subs = new Set();
                const note = () => {
                    const enemy = find();
                    if (!enemy) return;
                    awareness = Math.max(awareness, enemy.awareness ?? 0);
                    subs.add(enemy.aiSub);
                };
                // three pulse shots 0.5 s apart (radius 14 m, loudness 0.6), one propagation each
                for (let shot = 0; shot < 3; shot += 1) {
                    game.emitNoise({ x: start.x, z: start.z, radius: 14, kind: "gunshot", loudness: 0.6 });
                    for (let step = 0; step < 5; step += 1) {
                        game.setPlayerPos(start.x, start.z);
                        game.tickGame(0.1);
                        note();
                    }
                }
                for (let step = 0; step < 20; step += 1) {
                    game.setPlayerPos(start.x, start.z);
                    game.tickGame(0.1);
                    note();
                }
                return { sound: spot.sound, awareness, subs: [...subs] };
            };
            const near = spots.near.map(listen).filter(Boolean);
            const far = spots.far.map(listen).filter(Boolean);
            return { near, far, candidates: { near: spots.near.length, far: spots.far.length } };
        }, level);
        const label = `S${level}: ${JSON.stringify(result)}`;
        expect(result.near.length, label).toBeGreaterThan(0);
        for (const listener of result.near) {
            expect(listener.awareness, label).toBeGreaterThanOrEqual(0.65);
            expect(listener.subs.some((sub) => ["investigate", "chase", "engage"].includes(sub)), label).toBe(true);
        }
        expect(result.far.length, label).toBeGreaterThan(0);
        for (const listener of result.far) expect(listener.awareness, label).toBeLessThan(0.05);
    }
});

// AI2 (doc 03, 18.2): after the session prewarm no shader program compiles during the
// first combat of the v7 enemies: a spit (debugProvoke on a spitter), a hit (shared `hit`
// material), burning (`burnt`), the first kill (corpse, death burst, dissolve material)
// and the boss spawn. Complements N1 (05), which measures the first shot. The sector
// starts without enemies, so nothing but the specimens can have compiled the skinned
// creature programs (stream D's shared v7 creature materials in both profiles since F2).
for (const [profile, render] of [
    ["lean test profile", undefined],
    ["full render profile", "full"],
]) {
    test(`AI2 no shader compile during first combat (${profile})`, async ({ page }) => {
        test.setTimeout(180_000);
        // Light, program and allocation counts do not depend on the resolution; a small viewport
        // keeps SwiftShader fast (F2-4, suite time budget of 05 §7.4).
        await page.setViewportSize({ width: 640, height: 400 });
        await openTestGame(page, { render });
        const result = await page.evaluate(async () => {
            const game = window.__game;
            game.setGodmode(true);
            // No enemy in the scene before the prewarm: every creature program must come
            // from the specimens (S4: spitters, the mutant boss).
            await game.skipToLevel(4);
            const report = await game.prewarm();
            game.renderFrames(3);
            game.resetPerf();
            const p0 = game.getRenderStats().programs;
            const growth = [];
            const steps = [];
            const check = (step) => {
                game.renderFrames(2);
                const programs = game.getRenderStats().programs;
                steps.push(step);
                if (programs !== p0) growth.push({ step, programs, recent: game.getPerf().recentCompiles });
            };
            const start = game.getPlayerStart();
            const spawnInSight = (type, distance) => {
                for (let k = 0; k < 16; k += 1) {
                    const angle = (k / 16) * Math.PI * 2;
                    const x = start.x + Math.sin(angle) * distance;
                    const z = start.z + Math.cos(angle) * distance;
                    const probe = game.probeHearing({ x: start.x, z: start.z }, { x, z });
                    if (!probe?.lineOfSight) continue;
                    const id = game.spawnEnemyForTest(type, x, z, { calmMode: "idle" });
                    if (id !== null) return id;
                }
                return game.spawnEnemyForTest(type, start.x, start.z - distance);
            };

            // 1. first spit of a provoked spitter
            const spitter = spawnInSight("spitter", 9);
            let spat = false;
            for (let frame = 0; frame < 240 && !spat; frame += 1) {
                game.debugProvoke(spitter);
                game.tickGame(1 / 30);
                spat = game.getAiStats().acid > 0;
            }
            check("spit");
            // 2. hit flash, 3. burning, 4. first kill (corpse), 5. boss spawn
            const crawler = spawnInSight("crawler", 6);
            game.tickGame(1 / 30);
            check("spawn");
            game.damageEnemyForTest(crawler, 1);
            game.tickGame(1 / 60);
            const hitMaterial = game.getEnemyRigs().find((rig) => rig.id === crawler)?.material;
            check("hit");
            game.damageEnemyForTest(crawler, 1, { burn: 2 });
            game.tickGame(0.1);
            const burnMaterial = game.getEnemyRigs().find((rig) => rig.id === crawler)?.material;
            check("burn");
            game.damageEnemyForTest(crawler, 1e6);
            game.tickGame(0.4);
            check("kill");
            const corpses = game.getCorpses().count;
            game.clearLivingEnemies();
            game.tickGame(0.5);
            check("boss");
            return {
                report,
                spat,
                hitMaterial,
                burnMaterial,
                corpses,
                boss: game.getBossState(),
                growth,
                steps,
                p0,
                programs: game.getRenderStats().programs,
                perf: game.getPerf(),
            };
        });
        expect(result.report.specimens).toBeGreaterThan(0);
        expect(result.report.session.failedSpecimens).toEqual([]);
        expect(result.spat).toBe(true);
        expect(result.hitMaterial).toBe("hit");
        expect(result.burnMaterial).toBe("burnt");
        expect(result.corpses).toBeGreaterThanOrEqual(1);
        expect(result.boss.bossSpawned).toBe(true);
        expect(result.growth).toEqual([]);
        expect(result.programs).toBe(result.p0);
        expect(result.perf.compileEvents, JSON.stringify(result.perf.recentCompiles)).toBe(0);
    });
}

// ---------------------------------------------------------------- hotfix v7.1 (AI-1, AI-2, AI-3)

// AI-1: an engaged boss used to hang one body radius above the floor (1.35–2 m, the player's
// head height) for up to 2.5 s at a time: the legacy "jumper" hop clamped to floor + radius.
test("AI7 bosses stay on the floor through the whole fight", async ({ page }) => {
    test.setTimeout(180_000);
    await openTestGame(page);
    for (const level of [1, 3, 4, 9]) {
        await page.evaluate((number) => window.__game.skipToLevel(number, { spawnEnemies: true }), level);
        const result = await page.evaluate(() => {
            const game = window.__game;
            game.setGodmode(true);
            game.tickGame(3.5);
            game.clearLivingEnemies();
            game.tickGame(0.05);
            const arena = game.getRooms().find((room) => room.isBoss);
            const free = (x, z) => game.isWalkable(x, z) && !game.isInsideAnyCollider({ x, y: 0, z });
            const pick = (x, z) => {
                for (let r = 0; r <= 6; r += 0.5) {
                    for (let a = 0; a < 8; a += 1) {
                        const px = x + Math.cos((a * Math.PI) / 4) * r;
                        const pz = z + Math.sin((a * Math.PI) / 4) * r;
                        if (free(px, pz)) return { x: px, z: pz };
                    }
                }
                return { x, z };
            };
            const b = arena.bounds;
            const stops = [pick(arena.center.x + 6, arena.center.z), pick(b.minX + 1.5, (b.minZ + b.maxZ) / 2), pick(b.maxX - 1.5, b.maxZ - 1.5), pick(b.minX + 1.5, b.minZ + 1.5)];
            const bossIds = new Set(game.getEnemies().filter((enemy) => game.getBossState().bosses.some((boss) => boss.type === enemy.type)).map((enemy) => enemy.id));
            const ground = new Map();
            let worst = 0;
            let frames = 0;
            let attacking = 0;
            const states = new Set();
            const types = new Set();
            for (let second = 0; second < 30; second += 1) {
                const stop = stops[Math.floor(second / 5) % stops.length];
                game.setPlayerPos(stop.x, stop.z);
                for (let frame = 0; frame < 20; frame += 1) {
                    game.tickGame(1 / 20);
                    game.getEnemies().forEach((enemy) => {
                        if (!bossIds.has(enemy.id) || enemy.state) return; // enemy.state: the ceiling stalker cycle
                        // the first sample (before any attack, in the calm state) is the ground height
                        if (!ground.has(enemy.id)) ground.set(enemy.id, enemy.position.y);
                        worst = Math.max(worst, Math.abs(enemy.position.y - ground.get(enemy.id)));
                        frames += 1;
                        states.add(enemy.aiSub);
                        types.add(enemy.type);
                        if (enemy.attack) attacking += 1;
                    });
                }
            }
            const definition = [...types].map((type) => game.getEnemyDefinition(type));
            return { worst, frames, attacking, states: [...states], types: [...types], radius: definition.map((item) => item.radius), ground: [...ground.values()] };
        });
        expect(result.types.length, `S${level}`).toBeGreaterThan(0);
        expect(result.frames, `S${level}`).toBeGreaterThan(500);
        expect(result.states.some((state) => state === "chase" || state === "engage"), `S${level} ${result.states}`).toBe(true);
        expect(result.attacking, `S${level}`).toBeGreaterThan(0);
        // the ground height is 0.72 × radius above the floor and the body never leaves it
        result.ground.forEach((y, index) => expect(y, `S${level}`).toBeCloseTo(0.72 * result.radius[Math.min(index, result.radius.length - 1)], 2));
        expect(result.worst, `S${level}: lifted by ${result.worst} m`).toBeLessThan(0.001);
    }
});

// AI-2: an idle enemy a few metres behind a shelf never noticed the player standing there, and
// one that did was sent to the graph node behind the shelf and stood pinned against it.
test("AI8 an enemy behind a shelf notices the player and walks round to it", async ({ page }) => {
    test.setTimeout(120_000);
    await openTestGame(page);
    for (const level of [1, 5]) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const result = await page.evaluate(() => {
            const game = window.__game;
            game.setGodmode(true);
            const rooms = new Map(game.getRooms().map((room) => [room.id, room]));
            const colliders = game.getColliders();
            const solid = colliders.filter((collider) => collider.type !== "hull-shell");
            // free for a body of radius r: on the floor and r away from every collider
            const free = (x, z, r) => game.isWalkable(x, z)
                && solid.every((c) => Math.max(c.minX - x, 0, x - c.maxX) ** 2 + Math.max(c.minZ - z, 0, z - c.maxZ) ** 2 >= r * r);
            const roomOf = (x, z) => [...rooms.values()].find((room) => room.zone === "room" && x > room.bounds.minX && x < room.bounds.maxX && z > room.bounds.minZ && z < room.bounds.maxZ) ?? null;
            let spot = null;
            for (const c of colliders) {
                if (spot || c.type === "wall" || String(c.type).startsWith("door") || !c.blocksSight) continue;
                const room = roomOf(c.cx, c.cz);
                if (!room || room.isBoss || room.isStart) continue;
                const w = c.maxX - c.minX;
                const d = c.maxZ - c.minZ;
                const axis = w >= d ? { x: 0, z: 1, half: d / 2 } : { x: 1, z: 0, half: w / 2 };
                for (const side of [1, -1]) {
                    const A = { x: c.cx + axis.x * side * (axis.half + 1.3), z: c.cz + axis.z * side * (axis.half + 1.3) };
                    const B = { x: c.cx - axis.x * side * (axis.half + 1.6), z: c.cz - axis.z * side * (axis.half + 1.6) };
                    if (!free(A.x, A.z, 0.9) || !free(B.x, B.z, 0.6)) continue;
                    if (roomOf(A.x, A.z) !== room || roomOf(B.x, B.z) !== room) continue;
                    const probe = game.probeHearing(B, A);
                    if (probe.lineOfSight) continue;
                    // a real detour on foot, yet the same space: the hearing takes the straight line (hotfix AI-2)
                    if (!(probe.pathDistance >= 6 && probe.pathDistance <= 20)) continue;
                    spot = { A, B, prop: c.type, straight: probe.euclid, sound: probe.soundDistance, walk: probe.pathDistance };
                    break;
                }
            }
            if (!spot) return null;
            game.setPlayerPos(spot.B.x, spot.B.z);
            // its back to the shelf, idle
            const id = game.spawnEnemyForTest("crawler", spot.A.x, spot.A.z, { calmMode: "idle", heading: Math.atan2(spot.A.x - spot.B.x, spot.A.z - spot.B.z) });
            const read = () => game.getEnemies().find((enemy) => enemy.id === id);
            let noticed = null;
            let investigating = null;
            let reached = null;
            let stand = 0;
            let longestStand = 0;
            for (let frame = 1; frame <= 20 * 20 && reached === null; frame += 1) {
                game.tickGame(1 / 20);
                const enemy = read();
                const t = frame / 20;
                const distance = Math.hypot(enemy.position.x - spot.B.x, enemy.position.z - spot.B.z);
                if (noticed === null && enemy.awareness >= 0.3) noticed = t;
                if (investigating === null && ["investigate", "chase", "engage"].includes(enemy.aiSub)) investigating = t;
                if (distance <= 2.2) reached = t;
                const seeking = enemy.aiSub === "investigate" || enemy.aiSub === "chase";
                stand = seeking && enemy.speed < 0.15 && !enemy.attack ? stand + 1 : 0;
                longestStand = Math.max(longestStand, stand);
                if (enemy.insideCollider) return { spot, error: `inside a collider at ${t}` };
            }
            const enemy = read();
            return { spot, noticed, investigating, reached, longestStand: longestStand / 20, final: { aiSub: enemy.aiSub, awareness: enemy.awareness } };
        });
        expect(result, `S${level}: a shelf with a free spot on both sides`).toBeTruthy();
        expect(result.error ?? null, `S${level}`).toBeNull();
        expect(result.spot.straight).toBeLessThan(5); // within the proximity range
        expect(result.spot.sound, `S${level}: sound over the shelf`).toBeCloseTo(result.spot.straight, 1);
        expect(result.noticed, `S${level}: never noticed (${JSON.stringify(result.final)})`).not.toBeNull();
        expect(result.noticed).toBeLessThan(6);
        expect(result.investigating, `S${level}: never investigated`).not.toBeNull();
        expect(result.investigating).toBeLessThan(9);
        expect(result.reached, `S${level}: never reached the player (${JSON.stringify(result.final)})`).not.toBeNull();
        expect(result.reached).toBeLessThan(18);
        expect(result.longestStand, `S${level}: stood while seeking`).toBeLessThan(1.5);
    }
});

// AI-3: a boss that lost sight of the player chased the last known position for 3 s, looked at
// it and went idle for good; side corridors (3 m) were closed to every boss body.
test("AI9 a boss follows the player out of sight and never goes calm", async ({ page }) => {
    test.setTimeout(180_000);
    await openTestGame(page);
    for (const level of [1, 3]) {
        await page.evaluate((number) => window.__game.skipToLevel(number, { spawnEnemies: true }), level);
        const result = await page.evaluate(() => {
            const game = window.__game;
            game.setGodmode(true);
            game.tickGame(3.5);
            game.clearLivingEnemies();
            game.tickGame(0.05);
            // the escort is not what is tested
            game.getEnemies().forEach((enemy) => {
                if (!game.getBossState().bosses.some((boss) => boss.type === enemy.type)) game.damageEnemyForTest(enemy.id, 1e6);
            });
            const arena = game.getRooms().find((room) => room.isBoss);
            const rooms = game.getRooms();
            const boss = () => game.getEnemies().find((enemy) => game.getBossState().bosses.some((item) => item.type === enemy.type));
            const id = boss().id;
            const free = (x, z) => game.isWalkable(x, z) && !game.isInsideAnyCollider({ x, y: 0, z });
            // the fight starts inside the arena: the player in sight, a hit for sure
            let inside = null;
            for (let r = 5; r <= 9 && !inside; r += 1) {
                for (let a = 0; a < 12 && !inside; a += 1) {
                    const x = arena.center.x + Math.cos((a * Math.PI) / 6) * r;
                    const z = arena.center.z + Math.sin((a * Math.PI) / 6) * r;
                    if (free(x, z) && game.losForTest({ x, z }, arena.center)) inside = { x, z };
                }
            }
            game.setPlayerPos(inside.x, inside.z);
            game.tickGame(1);
            game.damageEnemyForTest(id, 5);
            game.tickGame(2);
            const started = boss().aiSub;
            // a corridor spot 25–45 m on foot from the boss that it cannot see
            let goal = null;
            let best = Infinity;
            for (const room of rooms) {
                if (room.zone === "room" || room.isBoss) continue;
                const point = room.anchor;
                if (!free(point.x, point.z)) continue;
                const here = boss().position;
                const probe = game.probeHearing({ x: here.x, z: here.z }, point);
                if (probe.lineOfSight || !(probe.pathDistance >= 25 && probe.pathDistance <= 45)) continue;
                const score = Math.abs(probe.pathDistance - 32);
                if (score < best) {
                    best = score;
                    goal = { x: point.x, z: point.z, walk: probe.pathDistance, room: room.id };
                }
            }
            if (!goal) return { error: "no corridor spot 25–45 m away" };
            game.setPlayerPos(goal.x, goal.z);
            let reached = null;
            const calm = new Set();
            let moved = 0;
            let last = { ...boss().position };
            for (let frame = 1; frame <= 20 * 60 && reached === null; frame += 1) {
                game.tickGame(1 / 20);
                const enemy = boss();
                if (["idle", "patrol", "wander", "dormant", "ambush", "search", "investigate", "suspicious"].includes(enemy.aiSub)) calm.add(enemy.aiSub);
                moved += Math.hypot(enemy.position.x - last.x, enemy.position.z - last.z);
                last = { ...enemy.position };
                if (Math.hypot(enemy.position.x - goal.x, enemy.position.z - goal.z) <= 5) reached = frame / 20;
                if (enemy.insideCollider) return { error: `boss inside a collider at ${frame / 20}` };
            }
            return { type: boss().type, started, goal, reached, calm: [...calm], moved, final: boss().aiSub };
        });
        expect(result.error ?? null, `S${level}`).toBeNull();
        expect(["chase", "engage"], `S${level}`).toContain(result.started);
        expect(result.calm, `S${level}: the boss gave up (${result.final})`).toEqual([]);
        expect(result.reached, `S${level}: ${result.type} never came within 5 m (walked ${result.moved} m, ${result.final})`).not.toBeNull();
        // ≈ 30 m at 4.4–5.6 m/s with corners: well under half a minute
        expect(result.reached).toBeLessThan(25);
    }
});

// AI-3, second pass: a direct chase led the boss onto floor outside the graph of its body (a
// strip between the machine and a pillar of the S3 arena), and the player could stand on such
// floor too. There the boss "held" at its own node for good, 6–9 m from a player in plain sight.
test("AI10 a boss in its fight strikes the player at every spot of the arena", async ({ page }) => {
    test.setTimeout(240_000);
    await openTestGame(page);
    for (const [level, sealed] of [[3, false], [3, true], [6, true]]) {
        await page.evaluate((number) => window.__game.skipToLevel(number, { spawnEnemies: true }), level);
        const result = await page.evaluate((seal) => {
            const game = window.__game;
            game.setGodmode(true);
            game.tickGame(3.5);
            const arena = game.getRooms().find((room) => room.isBoss);
            const b = arena.bounds;
            const colliders = game.getColliders();
            const solid = colliders.filter((collider) => collider.type !== "hull-shell");
            const free = (x, z, r = 0.5) => game.isWalkable(x, z)
                && solid.every((c) => Math.max(c.minX - x, 0, x - c.maxX) ** 2 + Math.max(c.minZ - z, 0, z - c.maxZ) ** 2 >= r * r);
            const inArena = (x, z) => x > b.minX && x < b.maxX && z > b.minZ && z < b.maxZ;
            const pick = (x, z) => {
                for (let r = 0; r <= 2.5; r += 0.25) {
                    for (let a = 0; a < 16; a += 1) {
                        const px = x + Math.cos((a * Math.PI) / 8) * r;
                        const pz = z + Math.sin((a * Math.PI) / 8) * r;
                        if (inArena(px, pz) && free(px, pz)) return { x: px, z: pz };
                    }
                }
                return null;
            };
            const centre = pick(arena.center.x, arena.center.z + 4);
            if (seal) {
                // the designed way in: terminal, then the arena locks behind the player
                if (!game.activateTerminalForTest()) return { error: "terminal not activated" };
                game.tickGame(0.2);
                game.setPlayerPos(centre.x, centre.z);
                game.tickGame(2);
                if (!game.getObjectives()?.arenaSealed) return { error: "arena not sealed" };
            } else {
                // the sector cleared first: the boss comes into an open arena
                game.clearLivingEnemies();
                game.tickGame(0.05);
                game.setPlayerPos(centre.x, centre.z);
            }
            const isBoss = (enemy) => game.getBossState().bosses.some((boss) => boss.type === enemy.type);
            const bosses = () => game.getEnemies().filter((enemy) => isBoss(enemy) && !enemy.state);
            // the escort is not what is tested
            game.getEnemies().forEach((enemy) => {
                if (!isBoss(enemy)) game.damageEnemyForTest(enemy.id, 1e6);
            });
            for (let frame = 0; frame < 15 * 20 && !bosses().some((enemy) => enemy.attack); frame += 1) {
                if (frame === 20) bosses().forEach((enemy) => game.damageEnemyForTest(enemy.id, 5));
                game.tickGame(1 / 20);
            }
            if (!bosses().length) return { error: "no walking boss" };
            // spots: beside every prop of the arena (the strips), the corners, the wall middles, by the doors
            const spots = [];
            const add = (name, x, z) => {
                const p = pick(x, z);
                if (p && !spots.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < 1.5)) spots.push({ name, ...p });
            };
            colliders.forEach((c) => {
                if (c.type === "wall" || String(c.type).startsWith("door") || c.type === "hull-shell" || !inArena(c.cx, c.cz)) return;
                add(`${c.type} W`, c.minX - 0.8, c.cz);
                add(`${c.type} E`, c.maxX + 0.8, c.cz);
                add(`${c.type} N`, c.cx, c.minZ - 0.8);
                add(`${c.type} S`, c.cx, c.maxZ + 0.8);
            });
            add("corner NW", b.minX + 0.8, b.minZ + 0.8);
            add("corner NE", b.maxX - 0.8, b.minZ + 0.8);
            add("corner SE", b.maxX - 0.8, b.maxZ - 0.8);
            add("corner SW", b.minX + 0.8, b.maxZ - 0.8);
            add("wall W", b.minX + 0.8, arena.center.z);
            add("wall E", b.maxX - 0.8, arena.center.z);
            game.getDoors().filter((door) => door.a === arena.id || door.b === arena.id).forEach((door) => {
                const dx = Math.abs(door.x - arena.center.x) > Math.abs(door.z - arena.center.z) ? Math.sign(door.x - arena.center.x) : 0;
                const dz = dx ? 0 : Math.sign(door.z - arena.center.z);
                add(`${door.id} inside`, door.x - dx * 1.4, door.z - dz * 1.4);
                add(`${door.id} side`, door.x - dx * 1.2 + (dx ? 0 : 3), door.z - dz * 1.2 + (dx ? 3 : 0));
            });
            const quiet = [];
            let outside = 0;
            let embedded = 0;
            for (const spot of spots.slice(0, 16)) {
                game.setPlayerPos(spot.x, spot.z);
                let attacks = 0;
                let nearest = Infinity;
                const was = new Map();
                for (let frame = 0; frame < 15 * 20; frame += 1) {
                    game.tickGame(1 / 20);
                    bosses().forEach((enemy) => {
                        if (enemy.attack && !was.get(enemy.id)) attacks += 1;
                        was.set(enemy.id, Boolean(enemy.attack));
                        nearest = Math.min(nearest, Math.hypot(enemy.position.x - spot.x, enemy.position.z - spot.z));
                        if (seal && enemy.roomId && enemy.roomId !== arena.id) outside += 1;
                        if (enemy.insideCollider) embedded += 1;
                    });
                }
                if (attacks === 0) quiet.push(`${spot.name} (${spot.x.toFixed(1)}, ${spot.z.toFixed(1)}): nearest ${nearest.toFixed(1)} m`);
            }
            return { type: bosses()[0].type, spots: spots.length, quiet, outside, embedded };
        }, sealed);
        const label = `S${level}${sealed ? " sealed" : ""}`;
        expect(result.error ?? null, label).toBeNull();
        expect(result.spots, label).toBeGreaterThanOrEqual(8);
        // before: S3 open: the strips by the machine; S3 sealed: 10 of 11 spots; S6 sealed: the corner between two locked doors
        expect(result.quiet, `${label} ${result.type}: no attack in 15 s at ${result.quiet.join("; ")}`).toEqual([]);
        expect(result.outside, `${label}: a boss left the sealed arena`).toBe(0);
        expect(result.embedded, `${label}: a boss inside a collider`).toBe(0);
    }
});

// AI-2, second pass: a spitter that walked round a prop met the player under its minimum range
// (3 m), could not step back (a shelf behind it) and stood in ENGAGE without attacking for good.
test("AI11 a spitter that meets the player at close quarters attacks", async ({ page }) => {
    test.setTimeout(180_000);
    await openTestGame(page);
    for (const level of [5, 9]) {
        await page.evaluate((number) => window.__game.skipToLevel(number), level);
        const result = await page.evaluate(() => {
            const game = window.__game;
            game.setGodmode(true);
            const rooms = game.getRooms();
            const colliders = game.getColliders();
            const solid = colliders.filter((collider) => collider.type !== "hull-shell");
            const free = (x, z, r) => game.isWalkable(x, z)
                && solid.every((c) => Math.max(c.minX - x, 0, x - c.maxX) ** 2 + Math.max(c.minZ - z, 0, z - c.maxZ) ** 2 >= r * r);
            const roomOf = (x, z) => rooms.find((room) => room.zone === "room" && x > room.bounds.minX && x < room.bounds.maxX && z > room.bounds.minZ && z < room.bounds.maxZ) ?? null;
            // The spitter's body (radius 0.64 m in motion) can walk a → b inside the room: breadth-first
            // over a 0.5 m lattice. (A pocket behind a gap of 1.0–1.3 m is the player's hiding place:
            // the spitter goes as close as it gets and searches around, which is not what is tested.)
            const bodyWay = (room, a, b) => {
                const cell = 0.5;
                const cols = Math.ceil((room.bounds.maxX - room.bounds.minX) / cell);
                const rows = Math.ceil((room.bounds.maxZ - room.bounds.minZ) / cell);
                const at = (x, z) => Math.floor((z - room.bounds.minZ) / cell) * cols + Math.floor((x - room.bounds.minX) / cell);
                const seen = new Uint8Array(cols * rows);
                const goal = at(b.x, b.z);
                const queue = [at(a.x, a.z)];
                seen[queue[0]] = 1;
                for (let head = 0; head < queue.length; head += 1) {
                    const k = queue[head];
                    if (k === goal) return true;
                    const c = k % cols;
                    const r = (k - c) / cols;
                    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                        const cc = c + dc;
                        const rr = r + dr;
                        if (cc < 0 || rr < 0 || cc >= cols || rr >= rows || seen[rr * cols + cc]) continue;
                        seen[rr * cols + cc] = 1;
                        const x = room.bounds.minX + (cc + 0.5) * cell;
                        const z = room.bounds.minZ + (rr + 0.5) * cell;
                        if (rr * cols + cc === goal || free(x, z, 0.7)) queue.push(rr * cols + cc);
                    }
                }
                return false;
            };
            // the enemy 3.75 m from the player diagonally across the corner of a sight-blocking prop, one per room
            const offsets = [[-2.25, -3], [2.25, -3], [-2.25, 3], [2.25, 3], [3, 2.25], [3, -2.25], [-3, 2.25], [-3, -2.25]];
            const cases = [];
            const used = new Set();
            for (const c of colliders) {
                if (cases.length >= 5) break;
                if (c.type === "wall" || String(c.type).startsWith("door") || !c.blocksSight) continue;
                let found = null;
                for (let i = 0; i < 16 && !found; i += 1) {
                    const angle = (i / 16) * Math.PI * 2;
                    const A = {
                        x: Math.round((c.cx + Math.cos(angle) * ((c.maxX - c.minX) / 2 + 1.3)) * 4) / 4,
                        z: Math.round((c.cz + Math.sin(angle) * ((c.maxZ - c.minZ) / 2 + 1.3)) * 4) / 4,
                    };
                    const room = roomOf(A.x, A.z);
                    if (!room || room.isBoss || room.isStart || used.has(room.id) || !free(A.x, A.z, 0.9)) continue;
                    for (const [ox, oz] of offsets) {
                        const B = { x: A.x + ox, z: A.z + oz };
                        if (roomOf(B.x, B.z) !== room || !free(B.x, B.z, 0.6)) continue;
                        const probe = game.probeHearing(B, A);
                        if (probe.lineOfSight || !(probe.pathDistance <= 14) || !bodyWay(room, A, B)) continue;
                        found = { A, B, room: room.id, prop: c.type, walk: probe.pathDistance };
                        break;
                    }
                }
                if (!found) continue;
                used.add(found.room);
                cases.push(found);
            }
            const slow = [];
            for (const item of cases) {
                game.setPlayerPos(item.B.x, item.B.z);
                const id = game.spawnEnemyForTest("spitter", item.A.x, item.A.z, { calmMode: "idle", heading: Math.atan2(item.A.x - item.B.x, item.A.z - item.B.z) });
                const read = () => game.getEnemies().find((enemy) => enemy.id === id);
                let attackAt = null;
                let engaged = 0; // seconds in ENGAGE in a row without an attack and without moving
                let longest = 0;
                let nearest = Infinity;
                for (let frame = 1; frame <= 30 * 20; frame += 1) {
                    game.tickGame(1 / 20);
                    const enemy = read();
                    if (!enemy) break;
                    if (attackAt === null && enemy.attack) attackAt = frame / 20;
                    nearest = Math.min(nearest, Math.hypot(enemy.position.x - item.B.x, enemy.position.z - item.B.z));
                    engaged = enemy.aiSub === "engage" && !enemy.attack && enemy.speed < 0.15 ? engaged + 1 / 20 : 0;
                    longest = Math.max(longest, engaged);
                }
                if (attackAt === null || attackAt > 20 || longest > 6) {
                    slow.push(`${item.room} ${item.prop}: attack ${attackAt === null ? "never" : `${attackAt} s`}, stood ${longest.toFixed(1)} s in ENGAGE, nearest ${nearest.toFixed(1)} m`);
                }
                game.damageEnemyForTest(id, 1e6);
                game.tickGame(3.5); // the acid is gone before the next case
            }
            return { cases: cases.length, slow };
        });
        expect(result.cases, `S${level}`).toBeGreaterThanOrEqual(3);
        // before: 6 of 28 such spitters never attacked in 30 s (4 stood 11.6–17.2 s under 2.4 m from the player)
        expect(result.slow, `S${level}: ${result.slow.join("; ")}`).toEqual([]);
    }
});
