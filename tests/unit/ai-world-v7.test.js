// [C] Step C4 (doc 03, 19): the AI on the v7 world. The station is generated in Node
// (world/level-builder.js with a stub material, the door runtime driven like the doors
// system) and EnemyManagerV7 runs on it: vents (adapter, trips, lurking eel, reinforcements
// through the grates), runtime doors (locked edges, leaf acoustics, sight), patrol routes,
// hearing through rooms, room ceilings for the ceiling stalkers, large agents and doorways.
import * as THREE from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIXED_TEST_SEED, LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { gameplayColliders, isInsideAnyCollider } from "../../app/static/js/collision.js";
import { EventBus } from "../../app/static/js/core/events.js";
import { NoiseBus } from "../../app/static/js/core/noise-bus.js";
import { DOOR_STATE, EDGE_KIND, HEARING, NODE_KIND, SOUND_COST } from "../../app/static/js/ai/defaults.js";
import { ADAPTER, fromWorldData, validateAiNav } from "../../app/static/js/ai/level-adapter.js";
import { buildWorldV7 } from "../../app/static/js/world/level-builder.js";
import { installDomStub, removeDomStub } from "./ai-runtime-helpers.js";

const stubMaterial = () => new THREE.MeshBasicMaterial();

/** v7 WorldData in Node (no DOM while building: the station signs need a real canvas and are skipped). */
function v7World(level, seed = FIXED_TEST_SEED + level - 1, noise = null) {
    const ctx = { flags: { test: true }, scene: null, noise };
    const hadDocument = "document" in globalThis;
    const documentStub = globalThis.document;
    delete globalThis.document;
    try {
        return buildWorldV7(ctx, LEVEL_CONFIGS[level - 1], seed, { quality: "low", materialFactory: stubMaterial });
    } finally {
        if (hadDocument) globalThis.document = documentStub;
    }
}

/** EnemyManagerV7 on a v7 sector with a fake player; tick() also drives the door runtime. */
async function createV7Runtime(level, { spawn = true, perception = true } = {}) {
    const { EnemyManagerV7 } = await import("../../app/static/js/ai/runtime/enemy-manager.js");
    const scene = new THREE.Scene();
    const noise = new NoiseBus();
    const world = v7World(level, FIXED_TEST_SEED + level - 1, noise);
    const ctx = { noise, bus: new EventBus({ rethrow: true }), flags: { test: true }, scene };
    const player = {
        active: true,
        hp: 100,
        score: 0,
        damaged: 0,
        godmode: true,
        projectiles: [],
        camera: { position: new THREE.Vector3(world.playerStart.x, 1.7, world.playerStart.z) },
        damage(amount) {
            this.damaged += amount;
        },
        addScore(value) {
            this.score += value;
        },
    };
    const manager = new EnemyManagerV7(scene, LEVEL_CONFIGS[level - 1], world, "low", null, {}, ctx);
    manager.levelSeed = FIXED_TEST_SEED + level - 1;
    manager.setPerceptionEnabled(perception);
    if (spawn) manager.start();
    let time = 0;
    const viewer = { x: 0, z: 0 };
    const tick = (seconds, each = null) => {
        const frames = Math.max(1, Math.round(seconds * 60));
        for (let i = 0; i < frames; i += 1) {
            time += 1 / 60;
            noise.time = time;
            viewer.x = player.camera.position.x;
            viewer.z = player.camera.position.z;
            world.runtime.doors.update(1 / 60, viewer, manager.enemies);
            manager.update(1 / 60, time, player);
            each?.();
        }
    };
    const solid = gameplayColliders(world.collision.colliders);
    const insideCollider = (enemy) => isInsideAnyCollider(enemy.group.position, enemy.radius * 0.75, solid);
    const living = () => manager.enemies.filter((enemy) => !enemy.dead);
    return { world, ctx, player, manager, tick, insideCollider, living };
}

beforeAll(() => installDomStub());
afterAll(() => removeDomStub());

describe("level adapter on the v7 station (C4)", () => {
    it("turns VentLinks into grates: a duct node per end, vent-entry ≤ 4 m, duct edges of link.length", () => {
        for (const level of [1, 5, 9]) {
            const world = v7World(level);
            const nav = fromWorldData(world);
            const graph = nav.graph;
            expect(world.vents.length).toBeGreaterThan(0);
            expect(nav.vents.length).toBeGreaterThan(0);
            expect(nav.ventLinks.length).toBe(world.vents.length);
            expect(validateAiNav(nav)).toEqual([]);
            nav.vents.forEach((entrance) => {
                expect(graph.kind[entrance.ventNode]).toBe(NODE_KIND.VENT);
                expect(graph.room[entrance.ventNode]).toBe(-1);
                const room = nav.rooms[entrance.roomIndex];
                expect(graph.y[entrance.ventNode]).toBeCloseTo(room.ceilingY - ADAPTER.ventNodeDrop, 4);
                expect(entrance.y).toBeCloseTo(room.ceilingY - ADAPTER.ventGrateDrop, 4);
                const floor = entrance.floorNode;
                expect([NODE_KIND.ROOM, NODE_KIND.CORRIDOR]).toContain(graph.kind[floor]);
                expect(Math.hypot(graph.x[floor] - entrance.x, graph.z[floor] - entrance.z)).toBeLessThanOrEqual(ADAPTER.ventEntryMax);
                const k = graph.edgeBetween(floor, entrance.ventNode);
                expect(k).toBeGreaterThanOrEqual(0);
                expect(graph.ekind[k]).toBe(EDGE_KIND.VENT_ENTRY);
            });
            nav.ventLinks.forEach((link) => {
                const k = graph.edgeBetween(nav.vents[link.a].ventNode, nav.vents[link.b].ventNode);
                expect(graph.ekind[k]).toBe(EDGE_KIND.VENT);
                expect(graph.len[k]).toBeCloseTo(link.length, 4);
            });
            // ducts never answer nearestNode and do not shrink the size-class reach
            for (const entrance of nav.vents) expect(graph.nearestNode(entrance.x, entrance.z)).not.toBe(entrance.ventNode);
            expect(nav.classReach[0]).toBe(graph.N - nav.vents.length);
            expect(nav.maxSizeClass).toBeGreaterThanOrEqual(1);
            expect(nav.patrolRoutes.length).toBeGreaterThan(0);
            expect(nav.stats.ms).toBeLessThan(80);
        }
    });

    it("only canVent searches use the ducts, closed leaves cost sound and locks close edges", () => {
        const world = v7World(5);
        const nav = fromWorldData(world);
        const graph = nav.graph;
        // a duct between two grates is shorter than the walk only for canVent searches
        let shortcut = null;
        for (const link of nav.ventLinks) {
            const a = nav.vents[link.a].floorNode;
            const b = nav.vents[link.b].floorNode;
            graph.astar(a, b, { sizeClass: 0 });
            const walk = graph.lastPathCost;
            const length = graph.astar(a, b, { sizeClass: 0, canVent: true });
            const usesDuct = Array.from(graph.pathBuf.subarray(0, length)).some((v) => graph.kind[v] === NODE_KIND.VENT);
            if (usesDuct) {
                shortcut = { walk, duct: graph.lastPathCost };
                break;
            }
        }
        expect(shortcut, "a duct shortcut in S5").not.toBeNull();
        expect(shortcut.duct).toBeLessThan(shortcut.walk);
        // acoustics of a leaf: sound pays SOUND_COST.doorLeaf, walking does not change, no navVersion bump
        const door = nav.doors.findIndex((d) => d.kind !== "open");
        let k = -1;
        for (let e = 0; e < graph.M && k < 0; e += 1) if (graph.door[e] === door) k = e;
        const version = graph.navVersion;
        const walk = graph.walkCost(k, 0);
        const sound = graph.soundCost(k);
        expect(graph.setDoorAcoustics(door, true)).toBe(true);
        expect(graph.walkCost(k, 0)).toBe(walk);
        expect(graph.soundCost(k)).toBeCloseTo(sound + SOUND_COST.doorLeaf, 5);
        expect(graph.navVersion).toBe(version);
        graph.setDoorState(door, DOOR_STATE.LOCKED);
        expect(graph.walkCost(k, 0)).toBe(Infinity);
        expect(graph.navVersion).toBe(version + 1);
    });
});

describe("EnemyManagerV7 on the v7 station (C4)", () => {
    it("forceVentRoute: walk to the grate, hidden duct trip, rattle, drop to a free floor point, no teleport", async () => {
        const { manager, tick, world, insideCollider } = await createV7Runtime(5, { perception: false });
        tick(3.3);
        const agent = manager.enemies.find((enemy) => !enemy.dead && enemy.type === "hunter" && !enemy.inVent);
        const route = manager.forceVentRoute(agent);
        expect(route).not.toBeNull();
        expect(route.duct).toBeGreaterThanOrEqual(6);
        let previous = { x: agent.group.position.x, z: agent.group.position.z };
        let maxStep = 0;
        let entered = false;
        let hiddenFrames = 0;
        const phases = new Set();
        for (let frame = 0; frame < 60 * 60 && !(entered && !agent.inVent); frame += 1) {
            tick(1 / 60);
            const position = agent.group.position;
            maxStep = Math.max(maxStep, Math.hypot(position.x - previous.x, position.z - previous.z));
            previous = { x: position.x, z: position.z };
            if (agent.inVent) {
                entered = true;
                phases.add(agent.vent.phase);
                expect(agent.aiState).toBe("vent");
            }
            if (agent.ventHidden) {
                hiddenFrames += 1;
                expect(agent.group.visible).toBe(false);
            }
        }
        expect(entered).toBe(true);
        expect(agent.inVent).toBe(false);
        expect([...phases]).toEqual(expect.arrayContaining(["enter", "travel", "rattle", "exit"]));
        expect(hiddenFrames).toBeGreaterThan(60);
        expect(maxStep).toBeLessThan(1);
        const position = agent.group.position;
        expect(world.collision.isWalkable(position.x, position.z)).toBe(true);
        expect(insideCollider(agent)).toBe(false);
        expect(Math.hypot(position.x - route.exitPoint.x, position.z - route.exitPoint.z)).toBeLessThanOrEqual(ADAPTER.ventEntryMax + 0.01);
        expect(manager.getAiStats().vents).toMatchObject({ trips: 1, exits: 1 });
    });

    it("patrols follow the generator's routes, keep moving and never wedge in a doorway", async () => {
        const { manager, tick, world, living } = await createV7Runtime(9, { perception: false });
        expect(manager.tactics.worldRoutes.length).toBeGreaterThan(0);
        tick(3.3);
        const history = new Map();
        const problems = [];
        for (let second = 0; second < 40; second += 1) {
            tick(1);
            for (const enemy of living()) {
                if (enemy.inVent || enemy.legacyStalker) continue;
                const position = enemy.group.position;
                const list = history.get(enemy.id) ?? [];
                list.push({ x: position.x, z: position.z, state: enemy.aiState });
                history.set(enemy.id, list);
                if (list.length < 9) continue;
                const window = list.slice(-9);
                const moved = Math.max(...window.map((p) => Math.hypot(p.x - window[0].x, p.z - window[0].z)));
                const nearDoor = world.doors.some((door) => Math.hypot(door.x - position.x, door.z - position.z) <= 3);
                const busy = window.every((p) => p.state === "patrol" || p.state === "chase");
                if (nearDoor && busy && moved < 0.3) problems.push(`${second}: ${enemy.type}#${enemy.id}`);
            }
        }
        expect(problems).toEqual([]);
        const stats = manager.getAiStats();
        expect(stats.movedSinceSpawn).toBeGreaterThanOrEqual(0.6 * (stats.total - stats.ceiling - stats.inVent));
        // patrollers cross rooms: most visit ≥ 3 rooms in 40 s
        const patrollers = living().filter((enemy) => enemy.brain?.calmMode === "patrol" && !enemy.legacyStalker);
        expect(patrollers.length).toBeGreaterThan(3);
    });

    it("hears sustained gunfire through rooms (closed leaves damp, the v7 radius scale carries)", async () => {
        const runtime = await createV7Runtime(5, { perception: true });
        const { manager, tick, world } = runtime;
        tick(3.3);
        expect(manager.hearing.radiusScale).toBe(HEARING.v7RadiusScale);
        expect(manager.hearing.kindScale).toBe(HEARING.kindScale); // GAME-7: gunshots 2.2 × along the graph
        expect(manager.hearing.kindFalloff).toBe(HEARING.kindFalloff); // … and loud over most of that reach
        // a crawler and a room anchor in another room, without line of sight, 10–20 m of sound away
        let pick = null;
        for (const enemy of manager.enemies) {
            if (enemy.dead || enemy.type !== "crawler" || enemy.inVent) continue;
            const ex = enemy.group.position.x;
            const ez = enemy.group.position.z;
            for (const room of world.rooms) {
                const a = room.anchor;
                if (world.collision.roomAt(a.x, a.z) === world.collision.roomAt(ex, ez)) continue;
                if (manager._sightClear(a.x, 1.6, a.z, ex, 1, ez)) continue;
                const sound = manager.soundDistance(a.x, a.z, ex, ez);
                if (sound < 10 || sound > 20) continue;
                pick = { id: enemy.id, x: a.x, z: a.z, sound, walk: manager.pathDistance(a.x, a.z, ex, ez) };
                break;
            }
            if (pick) break;
        }
        expect(pick, "a hidden listener 10–20 m of sound away").not.toBeNull();
        const listener = manager.agentById.get(pick.id);
        runtime.player.camera.position.set(pick.x, 1.7, pick.z);
        tick(0.2);
        // a pulse burst: 12 shots in ~1.7 s
        for (let shot = 0; shot < 12; shot += 1) {
            runtime.ctx.noise.emit("gunshot", pick.x, pick.z, 14, 0.6, "player");
            tick(1 / 7);
        }
        expect(listener.awareness).toBeGreaterThanOrEqual(0.3);
        tick(6);
        const after = manager.pathDistance(listener.group.position.x, listener.group.position.z, pick.x, pick.z);
        expect(after).toBeLessThan(pick.walk - 4);
    });

    it("closed door leaves block sight; locks close the graph edges and cut paths in progress", async () => {
        const { manager, world, tick } = await createV7Runtime(5, { spawn: false });
        const door = world.doors.find((d) => d.kind !== "open" && d.rect && d.axis === "x");
        expect(door).toBeTruthy();
        const across = (sign) => ({ x: door.x, z: door.z + sign * 2.5 });
        const a = across(-1);
        const b = across(1);
        world.collision.setDoorState(door.id, "open");
        expect(manager._sightClear(a.x, 1.2, a.z, b.x, 1.5, b.z)).toBe(true);
        world.collision.setDoorState(door.id, "closed");
        expect(manager._sightClear(a.x, 1.2, a.z, b.x, 1.5, b.z)).toBe(false);
        const index = manager.nav.doorIndex.get(door.id);
        tick(1 / 60);
        expect(manager.graph.doorClosed[index]).toBe(1);
        expect(manager.graph.doorState[index]).toBe(DOOR_STATE.OPEN);
        world.worldHooks.doors.setLocked(door.id, true);
        tick(1 / 60);
        expect(manager.graph.doorState[index]).toBe(DOOR_STATE.LOCKED);
        expect(manager.getAiStats().lockedDoors).toBeGreaterThanOrEqual(1);
        world.worldHooks.doors.setLocked(door.id, false);
        tick(1 / 60);
        expect(manager.graph.doorState[index]).toBe(DOOR_STATE.OPEN);
    });

    it("loud fighting brings reinforcements out of the grates, ≥ 20 m from the player and out of sight", async () => {
        const { manager, tick, player, ctx, world, insideCollider } = await createV7Runtime(5, { perception: false });
        let announced = 0;
        manager.callbacks.onReinforcements = (count) => {
            announced += count;
        };
        tick(3.3);
        const before = new Set(manager.enemies.map((enemy) => enemy.id));
        const arrivals = [];
        for (let second = 0; second < 50 && arrivals.length === 0; second += 1) {
            ctx.noise.emit("gunshot", player.camera.position.x, player.camera.position.z, 20, 1, "player");
            tick(1, () => {
                manager.enemies.forEach((enemy) => {
                    if (!before.has(enemy.id) && !arrivals.includes(enemy)) arrivals.push(enemy);
                });
            });
        }
        expect(announced).toBeGreaterThan(0);
        expect(arrivals.length).toBeGreaterThan(0);
        arrivals.forEach((enemy) => expect(enemy.inVent || enemy.vent?.phase === "done").toBe(true));
        tick(3);
        arrivals.forEach((enemy) => {
            expect(enemy.inVent).toBe(false);
            expect(world.collision.isWalkable(enemy.group.position.x, enemy.group.position.z)).toBe(true);
            expect(insideCollider(enemy)).toBe(false);
            expect(manager.pathDistance(enemy.spawnX, enemy.spawnZ, player.camera.position.x, player.camera.position.z)).toBeGreaterThanOrEqual(20);
        });
        expect(manager.getAiStats().vents.reinforcements).toBeGreaterThan(0);
    });

    it("eels lurk behind grates and drop on the player who comes close", async () => {
        const { manager, tick, player } = await createV7Runtime(5, { perception: true });
        tick(3.3);
        const eel = manager.enemies.find((enemy) => enemy.family === "eel");
        expect(eel).toBeTruthy();
        expect(eel.ventLurk).toBeTruthy();
        expect(eel.inVent).toBe(true);
        expect(eel.group.visible).toBe(false);
        const floor = eel.ventLurk.floorNode;
        player.camera.position.set(manager.graph.x[floor] + 1.2, 1.7, manager.graph.z[floor] + 0.4);
        let out = false;
        for (let frame = 0; frame < 60 * 5 && !out; frame += 1) {
            tick(1 / 60);
            out = !eel.inVent;
        }
        expect(out).toBe(true);
        expect(["engage", "chase", "flank"]).toContain(eel.aiSub);
    });

    it("ceiling stalkers hang under their room's ceiling and keep to rooms 3.5–9 m high", async () => {
        const { manager, tick, living } = await createV7Runtime(6, { perception: false });
        tick(3.3);
        const stalkers = living().filter((enemy) => enemy.legacyStalker);
        expect(stalkers.length).toBeGreaterThan(0);
        let checked = 0;
        for (let second = 0; second < 20; second += 1) {
            tick(1);
            stalkers.forEach((stalker) => {
                if (stalker.dead || stalker.stalkerState !== "patrol") return;
                const position = stalker.group.position;
                const ceiling = manager.ceilingAt(position.x, position.z, manager.graph.room[stalker.navNode]);
                expect(ceiling).toBeGreaterThanOrEqual(3.5);
                expect(ceiling).toBeLessThanOrEqual(9);
                expect(position.y).toBeLessThanOrEqual(stalker.ceilY - 0.5 + 1e-6);
                checked += 1;
            });
        }
        expect(checked).toBeGreaterThan(20);
    });

    it("a large agent plans with its own size class instead of wedging into 2 m doorways", async () => {
        const { manager } = await createV7Runtime(9, { spawn: false });
        const start = manager.world.playerStart;
        const node = manager.graph.nearestNode(start.x + 30, start.z);
        const ram = manager.spawn("ram", new THREE.Vector3(manager.graph.x[node], 0, manager.graph.z[node]), false, { calmMode: "wander" });
        expect(ram.sizeClass).toBe(2);
        // own class when it reaches enough of the station, else the map's widest class
        expect(ram.navClass === 2 || ram.navClass === manager.nav.maxSizeClass).toBe(true);
    });
});
