// [C] AI v7 runtime (ai/runtime/enemy-manager.js) on generated v7 sectors in Node:
// EnemyManagerLike surface, calm roaming, hearing over the NoiseBus, head-first
// models, determinism, the spawn cap and the C1 fixes (tokens, ambush spots).
import * as THREE from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AI_STATE_VALUES, ENEMY_TYPES, MAX_ENEMIES_PER_SECTOR, NOISE, WEAPONS } from "../../app/static/js/config.js";
import { MOVE_RADIUS_RATIO, STUCK_PROBE_RATIO } from "../../app/static/js/enemies.js";
import { createRuntime, installDomStub, removeDomStub } from "./ai-runtime-helpers.js";

beforeAll(() => installDomStub());
afterAll(() => removeDomStub());

const MANAGER_LIKE = [
    "start", "update", "damageEnemy", "damageInRadius", "killInRadius", "getNearest",
    "getRadarEntities", "spawn", "rescueStuckEnemies", "dispose", "_spawnBoss", "_notifyCount",
    // doc 03 §3.1 extensions
    "getNearestVisible", "getMinimapContacts", "getAiStats", "setPerceptionEnabled", "debugProvoke",
];

/** A walkable, collider-free point `distance` m from (x, z) with or without line of sight. */
function spotNear(runtime, x, z, distance, { visible = true } = {}) {
    const { world, manager } = runtime;
    for (let step = 0; step < 72; step += 1) {
        const angle = (step / 72) * Math.PI * 2;
        const px = x + Math.sin(angle) * distance;
        const pz = z + Math.cos(angle) * distance;
        if (!world.collision.isWalkable(px, pz) || world.collision.isBlocked(px, pz, 0.8)) continue;
        if (manager.losGrid.losSegment2_5D(px, 1.2, pz, x, 1.5, z, 0) === visible) return { x: px, z: pz };
    }
    return null;
}

describe("EnemyManagerV7", () => {
    it("implements EnemyManagerLike", async () => {
        const runtime = await createRuntime(1, { spawn: false });
        MANAGER_LIKE.forEach((method) => expect(typeof runtime.manager[method], method).toBe("function"));
        expect(runtime.manager.version).toBe("v7");
        expect(STUCK_PROBE_RATIO).toBeLessThan(MOVE_RADIUS_RATIO);
        runtime.manager.dispose();
    });

    it("calm enemies patrol and wander without the player (S3, perception off)", async () => {
        const runtime = await createRuntime(3, { perception: false });
        runtime.tick(3.2);
        const problems = [];
        for (let step = 0; step < 12; step += 1) {
            runtime.tick(1);
            runtime.living().forEach((enemy) => {
                if (runtime.insideCollider(enemy)) problems.push(`#${enemy.id} inside`);
                if (!runtime.world.collision.isWalkable(enemy.group.position.x, enemy.group.position.z)) problems.push(`#${enemy.id} off floor`);
                if (!AI_STATE_VALUES.includes(enemy.aiState)) problems.push(`#${enemy.id} state ${enemy.aiState}`);
            });
        }
        const stats = runtime.manager.getAiStats();
        expect(problems).toEqual([]);
        expect(stats.total).toBeGreaterThan(0);
        // Hotfix v7.1 (AI-2): the strict threshold of doc 05 is back (0.6 of everything but the
        // ceiling stalkers; the floor islands of world generator v5 had it relaxed to "0.6 of
        // the ground roamers and 0.5 of all"). 16 enemies on the S3 test station: 2 sessile
        // shriekers, 2 hunters in ambush and 2 eels in the ducts never move by design, so all
        // 10 roamers have to (idle creatures shuffle more often, nobody is pinned by a prop).
        expect(stats.movedSinceSpawn).toBeGreaterThanOrEqual(0.6 * (stats.total - stats.ceiling));
        const roamers = runtime.living().filter((enemy) => !enemy.static && !enemy.legacyStalker && !enemy.inVent && !enemy.ventLurk && enemy.brain.calmMode !== "ambush");
        expect(roamers.length).toBeGreaterThanOrEqual(8);
        const still = roamers.filter((enemy) => enemy.maxDisplacement <= 2).map((enemy) => `#${enemy.id} ${enemy.type} ${enemy.brain.calmMode}`);
        expect(still).toEqual([]);
        expect(stats.byState.chase).toBe(0);
        expect(stats.byState.attack).toBe(0);
        expect(runtime.player.damaged).toBe(0);
        runtime.manager.dispose();
    });

    it("rig models face +Z: they walk head first along their heading (no π flip)", async () => {
        const runtime = await createRuntime(1, { perception: false });
        runtime.tick(6);
        const walker = runtime.living().find((enemy) => enemy.speed > 0.5) ?? runtime.living()[0];
        const model = walker.group.userData.model;
        expect(walker.rig).toBeTruthy();
        expect(model).toBe(walker.rig.surfaceRoot);
        expect(model.rotation.y).toBe(0);
        expect(walker.group.rotation.y).toBeCloseTo(walker.heading, 9);
        // The head bone (model +Z) is in front of the body in the world.
        const head = walker.rig.headWorld(new THREE.Vector3());
        const forward = { x: Math.sin(walker.heading), z: Math.cos(walker.heading) };
        const dx = head.x - walker.group.position.x;
        const dz = head.z - walker.group.position.z;
        expect(dx * forward.x + dz * forward.z).toBeGreaterThan(walker.radius * 0.3);
        if (walker.speed > 0.5) {
            // Moving forward, not backwards or sideways.
            expect((walker.vx * forward.x + walker.vz * forward.z) / walker.speed).toBeGreaterThan(0.5);
        }
        runtime.manager.dispose();
    });

    it("a pulse shot reaches a nearby enemy along the graph, not a far one", async () => {
        const runtime = await createRuntime(1, { spawn: false });
        const { manager, ctx, player, world } = runtime;
        const px = player.camera.position.x;
        const pz = player.camera.position.z;
        const near = spotNear(runtime, px, pz, 4, { visible: true });
        // the nav node farthest from the start (beyond any pulse radius × the v7 scale)
        const far = world.nav.nodes.reduce((best, node) => (
            Math.hypot(node.x - px, node.z - pz) > Math.hypot(best.x - px, best.z - pz) ? node : best
        ));
        expect(near).toBeTruthy();
        const a = manager.spawn("crawler", new THREE.Vector3(near.x, 0, near.z), false, { calmMode: "idle", heading: Math.atan2(near.x - px, near.z - pz) });
        const b = manager.spawn("crawler", new THREE.Vector3(far.x, 0, far.z), false, { calmMode: "idle" });
        runtime.tick(0.2);
        const before = { a: a.awareness, b: b.awareness };
        ctx.noise.emit("gunshot", px, pz, WEAPONS.pulse.soundRadius, NOISE.gunshotLoudness.pulse, "player");
        runtime.tick(0.3);
        expect(a.awareness).toBeGreaterThan(Math.max(0.3, before.a));
        // 4 m from the muzzle: it turns to the shot at once and may already see the shooter
        // (GAME-7: a gunshot is located more precisely over most of its reach)
        expect(["investigate", "chase"]).toContain(a.aiState);
        expect(b.awareness).toBeLessThan(0.3);
        expect(["idle", "patrol"]).toContain(b.aiState);
        // the test API path (hearNow) hears along the graph too
        expect(manager.hearNow({ kind: "gunshot", x: px, z: pz, radius: 14, loudness: 0.6, source: "player" })).toBeGreaterThanOrEqual(1);
        manager.setPerceptionEnabled(false);
        const quiet = manager.spawn("crawler", new THREE.Vector3(near.x, 0, near.z + 0.5), false, { calmMode: "idle" });
        manager.emitNoise({ x: px, z: pz, radius: 28, kind: "gunshot", loudness: 1 });
        expect(quiet.awareness).toBe(0);
        manager.dispose();
    });

    it("sees the player in front, closes in with an attack token and bites", async () => {
        const runtime = await createRuntime(1, { spawn: false });
        const { manager, player } = runtime;
        const px = player.camera.position.x;
        const pz = player.camera.position.z;
        const spot = spotNear(runtime, px, pz, 7, { visible: true });
        const enemy = manager.spawn("crawler", new THREE.Vector3(spot.x, 0, spot.z), false, {
            calmMode: "idle",
            heading: Math.atan2(px - spot.x, pz - spot.z),
        });
        runtime.tick(4);
        expect(["chase", "attack"]).toContain(enemy.aiState);
        expect(player.damaged).toBeGreaterThan(0);
        manager.dispose();
    });

    it("spawns the same population for the same seed (deterministic directors)", async () => {
        const one = await createRuntime(2);
        const two = await createRuntime(2);
        const positions = (runtime) => runtime.living().map((enemy) => [enemy.type, enemy.group.position.x.toFixed(4), enemy.group.position.z.toFixed(4), enemy.brain.calmMode]);
        expect(positions(one)).toEqual(positions(two));
        one.tick(5);
        two.tick(5);
        expect(positions(one)).toEqual(positions(two));
        one.manager.dispose();
        two.manager.dispose();
    });

    it("caps the sector population at MAX_ENEMIES_PER_SECTOR (bosses excepted)", async () => {
        const runtime = await createRuntime(1, { spawn: false });
        const { manager, world } = runtime;
        const point = new THREE.Vector3(world.spawnPoints[0].x, 0, world.spawnPoints[0].z);
        let spawned = 0;
        for (let i = 0; i < MAX_ENEMIES_PER_SECTOR + 5; i += 1) if (manager.spawn("crawler", point)) spawned += 1;
        expect(spawned).toBe(MAX_ENEMIES_PER_SECTOR);
        expect(manager.spawn("alpha", point)).toBeTruthy();
        manager.dispose();
        expect(manager.enemies).toEqual([]);
    });

    it("reports radar and minimap contacts and AiStats in the documented shape", async () => {
        const runtime = await createRuntime(2);
        runtime.tick(1);
        const radar = runtime.manager.getRadarEntities();
        expect(radar.length).toBe(runtime.living().length);
        expect(radar.some((entity) => entity.ceiling)).toBe(true);
        radar.forEach((entity) => expect(entity).toMatchObject({ inVent: false }));
        const contacts = runtime.manager.getMinimapContacts();
        expect(contacts[0]).toHaveProperty("moving");
        const stats = runtime.manager.getAiStats();
        ["total", "byState", "byTier", "movedSinceSpawn", "losRays", "astar", "dijkstra", "aiMsAvg", "aiMsMax", "inVent", "perceptionMsAvg", "pathRequestsPerSecond"].forEach((key) => {
            expect(stats, key).toHaveProperty(key);
        });
        expect(stats.byTier.reduce((a, b) => a + b, 0)).toBe(stats.total);
        runtime.manager.dispose();
    });

    // PERF-4: a property written to an agent for the first time after its creation gives it a
    // new hidden class. With more than four of them the per-frame AI code turns megamorphic and
    // every read of a number field allocates (the review measured megabytes per second). Every
    // agent, of every type, keeps the key list it was created with: through the first plan of
    // the scheduler, attacks, hits, burning, vent trips, the stalker cycle, hunt mode and death.
    it("PERF-4: every agent keeps one shape (key list) for its whole life", async () => {
        const shapes = new Map();
        const parts = { agent: (a) => a, brain: (a) => a.brain, loco: (a) => a.loco, intent: (a) => a.intent, timers: (a) => a.timers, attackSlot: (a) => a.attackSlot, perception: (a) => a.perception, memory: (a) => a.memory };
        const note = (manager, when) => {
            for (const agent of manager.enemies) {
                for (const [part, get] of Object.entries(parts)) {
                    const object = get(agent);
                    if (!object) continue;
                    const key = `${part}|${Object.keys(object).join(",")}`;
                    if (!shapes.has(key)) shapes.set(key, { part, when, type: agent.type, keys: Object.keys(object) });
                }
            }
        };
        for (const level of [2, 3, 6]) {
            const runtime = await createRuntime(level);
            const { manager, player, ctx } = runtime;
            // one of every type on top of the sector's population, elites and bosses included
            const spot = spotNear(runtime, player.camera.position.x, player.camera.position.z, 9) ?? { x: player.camera.position.x + 6, z: player.camera.position.z };
            Object.keys(ENEMY_TYPES).forEach((type, index) => manager.spawn(type, new THREE.Vector3(spot.x, 0, spot.z), index % 3 === 0));
            note(manager, `S${level} spawn`);
            let frame = 0;
            const drive = () => {
                frame += 1;
                if (frame === 240) manager.enemies.forEach((enemy) => manager.debugProvoke(enemy));
                if (frame % 60 === 0) ctx.noise.emit("gunshot", player.camera.position.x, player.camera.position.z, 14, 0.6, "player");
                if (frame % 150 === 0) {
                    const hurt = manager.enemies.find((enemy) => !enemy.dead);
                    if (hurt) {
                        manager.damageEnemy(hurt, hurt.hp * 0.3, "pulse");
                        hurt.burnRemaining = 1;
                        hurt.burnDamage = 0.01;
                    }
                }
                if (frame % 400 === 0) {
                    const victim = manager.enemies.find((enemy) => !enemy.dead && !enemy.definition.boss);
                    if (victim) manager.damageEnemy(victim, 1e6, "shotgun");
                }
                if (frame % 500 === 0) {
                    // hunt mode for everybody (the brain's ping and the stalkers' route)
                    manager.enemies.forEach((enemy) => {
                        if (enemy.dead || enemy.definition.boss) return;
                        if (enemy.legacyStalker) manager._huntStalker(enemy);
                        else manager.brain.huntPing(enemy, manager.brainCtx);
                    });
                }
                note(manager, `S${level} frame ${frame}`);
            };
            runtime.tick(20, drive);
            manager.dispose();
        }
        const byPart = {};
        shapes.forEach((shape) => (byPart[shape.part] ??= []).push(shape));
        for (const [part, list] of Object.entries(byPart)) {
            const first = list[0];
            const differences = list.slice(1).map((shape) => {
                const added = shape.keys.filter((key) => !first.keys.includes(key));
                const missing = first.keys.filter((key) => !shape.keys.includes(key));
                return `${shape.type} at ${shape.when}: +[${added.join(" ")}] −[${missing.join(" ")}]${added.length + missing.length ? "" : " (order)"}`;
            });
            expect(differences, `${part}: declare these fields where the object is created (ai/runtime/enemy-agent.js)`).toEqual([]);
        }
        expect(Object.keys(byPart).sort()).toEqual(Object.keys(parts).sort());

        // … and no code of the AI writes an agent property the agent was not created with (the
        // simulation above cannot reach every branch: voices, enrage, silent deaths …)
        const { readdirSync, readFileSync, statSync } = await import("node:fs");
        const root = new URL("../../app/static/js/", import.meta.url);
        const files = [new URL("enemies.js", root), new URL("stalker-physics.js", root)];
        (function walk(dir) {
            for (const name of readdirSync(dir)) {
                const url = new URL(name, dir);
                if (statSync(url).isDirectory()) walk(new URL(`${name}/`, dir));
                else if (name.endsWith(".js")) files.push(url);
            }
        })(new URL("ai/", root));
        const declared = new Set(byPart.agent[0].keys);
        const write = /\b(?:agent|enemy)\.([A-Za-z_]\w*)\s*(?:=(?!=)|\+=|-=|\*=|\/=|\?\?=|\|\|=)/g;
        const late = [];
        for (const url of files) {
            const source = readFileSync(url, "utf8");
            for (const match of source.matchAll(write)) {
                if (!declared.has(match[1])) late.push(`${url.pathname.split("/static/js/")[1]}: ${match[0].trim()}`);
            }
        }
        expect(late, "declare the field in createEnemyAgent (ai/runtime/enemy-agent.js)").toEqual([]);
    }, 30_000);

    it("ambushers get an ambush node by a door; dead enemies leave squads and paths", async () => {
        const runtime = await createRuntime(6, { perception: false });
        const ambushers = runtime.living().filter((enemy) => !enemy.legacyStalker && enemy.brain.calmMode === "ambush");
        ambushers.forEach((enemy) => expect(enemy.brain.ambushNode).toBeGreaterThanOrEqual(-1));
        const victim = runtime.living().find((enemy) => !enemy.legacyStalker);
        runtime.manager.damageEnemy(victim, 1e6, "test");
        runtime.tick(0.1);
        expect(runtime.manager.squads.squadOf(victim.id)).toBe(-1);
        expect(runtime.manager.agentById.has(victim.id)).toBe(false);
        expect(runtime.player.score).toBeGreaterThan(0);
        runtime.manager.dispose();
    });

    it("GAME-3: in hunt mode the last ceiling stalker gets a route and comes to the player", async () => {
        const runtime = await createRuntime(2, { spawn: false });
        const { manager, player, world } = runtime;
        const px = player.camera.position.x;
        const pz = player.camera.position.z;
        // a free node 35–60 m from the start along the graph, under a ceiling the stalker can crawl on
        const node = world.nav.nodes
            .map((item) => ({ ...item, walk: manager.pathDistance(item.x, item.z, px, pz) }))
            .filter((item) => item.walk >= 35 && item.walk <= 60 && manager._stalkerCeilingOk(item.x, item.z) && manager._isFreeSpot(item.x, item.z, 0.9))
            .sort((a, b) => b.walk - a.walk)[0];
        expect(node).toBeTruthy();
        const stalker = manager.spawn("CEILING_STALKER", new THREE.Vector3(node.x, 0, node.z), false, {});
        expect(stalker.legacyStalker).toBe(true);
        expect(stalker.stalkerState).toBe("patrol");
        // the sector has started, one enemy is left and nobody saw the player for a long time
        manager.started = true;
        manager.pacing.setInitialPopulation(1, -100);
        runtime.tick(0.5);
        expect(manager.getAiStats().hunt).toBe(true);
        expect(stalker.huntUntil).toBeGreaterThan(manager.clock);
        expect(stalker.alertTimer).toBeGreaterThan(0);
        let closest = node.walk;
        for (let second = 0; second < 60 && closest > 15; second += 1) {
            runtime.tick(1);
            if (stalker.dead) break;
            closest = Math.min(closest, manager.pathDistance(stalker.group.position.x, stalker.group.position.z, px, pz));
        }
        expect(closest).toBeLessThanOrEqual(15);
        manager.dispose();
    });

    it("GAME-3: outside hunt mode a ceiling stalker keeps its ceiling patrol (no route)", async () => {
        const runtime = await createRuntime(2, { spawn: false });
        const { manager, world } = runtime;
        const node = world.nav.nodes.find((item) => manager._stalkerCeilingOk(item.x, item.z) && manager._isFreeSpot(item.x, item.z, 0.9)
            && Math.hypot(item.x - world.playerStart.x, item.z - world.playerStart.z) > 30);
        const stalker = manager.spawn("CEILING_STALKER", new THREE.Vector3(node.x, 0, node.z), false, {});
        runtime.tick(2);
        expect(manager._stalkerRoute(stalker, 1 / 60)).toBe(false);
        expect(stalker.huntUntil ?? 0).toBeLessThanOrEqual(manager.clock);
        expect(manager._stalkerMayReturn(stalker)).toBe(true);
        manager.dispose();
    });
});
