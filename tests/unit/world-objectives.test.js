// [B] Sector objective flow (02 §10.1, §10.2, §18.1): the ObjectiveTracker state machine
// over a real v7 world (generator + build + door runtime in Node), the worldTracking
// system (room:entered) and the two level-system factories of world/install.js.
import * as THREE from "three";
import { useInteraction } from "../../app/static/js/game/interactions.js";
import { describe, expect, it } from "vitest";
import { LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { EventBus, EVENTS } from "../../app/static/js/core/events.js";
import { MESSAGE_PRIORITY } from "../../app/static/js/hud.js";
import { keyLabel } from "../../app/static/js/settings.js";
import {
    createObjectivesSystemFactory,
    createTrackingSystemFactory,
    WORLD_SYSTEM_ORDER,
} from "../../app/static/js/world/install.js";
import { buildWorldV7 } from "../../app/static/js/world/level-builder.js";
import {
    OBJECTIVE_EVENTS,
    OBJECTIVE_RULES,
    OBJECTIVE_TEXT,
    ObjectiveTracker,
    signTargetOf,
} from "../../app/static/js/world/objectives.js";
import { createDirectionBoards, OBJECTIVE_SIGN_TARGETS } from "../../app/static/js/world/build/signage.js";
import { createWorldTracking } from "../../app/static/js/world/tracking.js";

const SEED = 515151;
const testMaterial = () => new THREE.MeshBasicMaterial();
const worlds = new Map();

/** v7 world of a sector with its door runtime (built once per sector; trackers reset the locks they set). */
function worldOf(sector) {
    if (!worlds.has(sector)) {
        const ctx = { flags: { test: true }, scene: null, noise: null };
        worlds.set(sector, buildWorldV7(ctx, LEVEL_CONFIGS[sector - 1], SEED + sector, { quality: "low", materialFactory: testMaterial }));
    }
    const world = worlds.get(sector);
    // Fresh door state for every test: unlock everything a previous tracker locked.
    world.doors.forEach((door) => world.worldHooks.doors.setLocked(door.id, false));
    return world;
}

function fakeEnemies({ regulars = 3, started = true } = {}) {
    return {
        started,
        bossSpawned: false,
        bossDefeated: false,
        spawnCalls: 0,
        enemies: Array.from({ length: regulars }, (_, index) => ({ id: index + 1, dead: false, definition: { boss: false } })),
        _spawnBoss() {
            this.spawnCalls += 1;
            this.bossSpawned = true;
            this.enemies.push({ id: 99, dead: false, definition: { boss: true } });
        },
        killBoss() {
            this.enemies.forEach((enemy) => {
                if (enemy.definition.boss) enemy.dead = true;
            });
            this.bossDefeated = true;
        },
        killRegulars() {
            this.enemies.forEach((enemy) => {
                if (!enemy.definition.boss) enemy.dead = true;
            });
        },
    };
}

/** Tracker over `world` with spies for score, messages, events and the exploration model. */
function setup(world, { enemies = fakeEnemies(), selfDestruct = { active: false } } = {}) {
    const log = { score: [], messages: [], events: [], knowAll: 0 };
    const env = {
        doors: world.worldHooks.doors,
        enemies: () => enemies,
        selfDestructActive: () => selfDestruct.active,
        summonBoss() {
            if (!enemies.bossSpawned) enemies._spawnBoss();
            return enemies.bossSpawned;
        },
        addScore: (amount) => log.score.push(amount),
        message: (text, priority) => log.messages.push([text, priority]),
        emit: (type, payload) => log.events.push([type, payload]),
        knowAll: () => {
            log.knowAll += 1;
        },
        interactKey: () => "E",
    };
    const tracker = new ObjectiveTracker(world, env);
    return { tracker, enemies, selfDestruct, log };
}

const arenaDoors = (world) => world.features.arena.doorIds.map((id) => world.doors.find((door) => door.id === id));
const locked = (world) => arenaDoors(world).map((door) => world.worldHooks.doors.isLocked(door.id));
const anchorOf = (world, roomId) => world.rooms.find((room) => room.id === roomId).anchor;

/** A point 1 m inside the arena, in front of its first door (closer than lockClearance). */
function insideNearDoor(world) {
    const door = arenaDoors(world)[0];
    const bounds = world.rooms.find((room) => room.id === world.bossRoomId).bounds;
    if (door.axis === "x") {
        const z = Math.abs(door.z - bounds.minZ) < Math.abs(door.z - bounds.maxZ) ? bounds.minZ + 1 : bounds.maxZ - 1;
        return { x: door.x, z };
    }
    const x = Math.abs(door.x - bounds.minX) < Math.abs(door.x - bounds.maxX) ? bounds.minX + 1 : bounds.maxX - 1;
    return { x, z: door.z };
}

/** Points 1.6 m on both sides of a door along its normal. */
function acrossDoor(door) {
    const nx = door.axis === "x" ? 0 : 1;
    const nz = door.axis === "x" ? 1 : 0;
    return [{ x: door.x - nx * 1.6, z: door.z - nz * 1.6 }, { x: door.x + nx * 1.6, z: door.z + nz * 1.6 }];
}

describe("ObjectiveTracker (02 §10.1)", () => {
    it("starts at the terminal with the arena locked (collider, sight and shots blocked)", () => {
        const world = worldOf(3);
        const { tracker, log } = setup(world);
        expect(tracker.steps.map((step) => step.id)).toEqual(["terminal", "arena", "boss", "clear"]);
        expect(tracker.state().steps.map((step) => step.status)).toEqual(["active", "locked", "locked", "locked"]);
        expect(tracker.current.id).toBe("terminal");
        expect(tracker.state().current.label).toBe(`Najdi terminál ${world.features.objective.label}`);
        expect(locked(world).every(Boolean)).toBe(true);
        const door = arenaDoors(world)[0];
        expect(world.collision.isBlocked(door.x, door.z, 0.45)).toBe(true);
        const [a, b] = acrossDoor(door);
        expect(world.collision.hasLineOfSight(a.x, a.z, b.x, b.z)).toBe(false);
        expect(world.collision.isShotBlocked(door.x, door.z, 0.1)).toBe(true);
        expect(log.events).toEqual([[OBJECTIVE_EVENTS.objectiveChanged, {
            id: "terminal",
            label: tracker.steps[0].label,
            target: world.features.objective.interact,
        }]]);
        expect(log.messages[0]).toEqual([OBJECTIVE_TEXT.objective(tracker.steps[0].label), "info"]);
    });

    it("terminal: E within 1.6 m unlocks the arena, downloads the plan and adds +150 once", () => {
        const world = worldOf(3);
        const { tracker, log } = setup(world);
        const { terminal, interact } = world.features.objective;
        expect(Math.hypot(interact.x - terminal.x, interact.z - terminal.z)).toBeLessThanOrEqual(OBJECTIVE_RULES.terminalRadius);
        expect(tracker.tryInteract({ x: terminal.x + 3, z: terminal.z })).toBe(false);
        expect(tracker.tryInteract({ camera: { position: { x: interact.x, z: interact.z } } })).toBe(true);
        expect(locked(world).some(Boolean)).toBe(false);
        const door = arenaDoors(world)[0];
        expect(world.collision.isBlocked(door.x, door.z, 0.45)).toBe(false);
        expect(log.knowAll).toBe(1);
        expect(log.score).toEqual([OBJECTIVE_RULES.terminalBonus]);
        expect(log.messages.map(([text]) => text)).toContain(OBJECTIVE_TEXT.terminal);
        expect(log.events.map(([type]) => type)).toContain(OBJECTIVE_EVENTS.terminalActivated);
        expect(tracker.current.id).toBe("arena");
        expect(tracker.state()).toMatchObject({ terminalActivated: true, planDownloaded: true, arenaUnlocked: true });
        const arenaRoom = world.rooms.find((room) => room.id === world.bossRoomId);
        const target = tracker.state().current.target;
        expect(target.x >= arenaRoom.bounds.minX && target.x <= arenaRoom.bounds.maxX).toBe(true);
        expect(target.z >= arenaRoom.bounds.minZ && target.z <= arenaRoom.bounds.maxZ).toBe(true);
        expect(tracker.tryInteract({ x: interact.x, z: interact.z })).toBe(false);
        expect(log.score).toHaveLength(1);
    });

    it("shows the interaction hint at the terminal, repeated every few seconds", () => {
        const world = worldOf(3);
        const { tracker, log } = setup(world);
        const hint = OBJECTIVE_TEXT.hint("E", world.features.objective.action);
        expect(hint).toBe("[E] AKTIVUJ TERMINÁL");
        const at = world.features.objective.interact;
        tracker.update(1 / 60, at);
        tracker.update(1 / 60, at);
        expect(log.messages.filter(([text]) => text === hint)).toHaveLength(1);
        tracker.update(OBJECTIVE_RULES.hintInterval, at);
        expect(log.messages.filter(([text]) => text === hint)).toHaveLength(2);
        tracker.update(1 / 60, anchorOf(world, world.startRoomId));
        tracker.update(1 / 60, at);
        expect(log.messages.filter(([text]) => text === hint)).toHaveLength(3);
    });

    it("entering the arena summons the boss; the arena seals once the player is 2 m inside", () => {
        const world = worldOf(3);
        const { tracker, enemies, log } = setup(world);
        expect(tracker.onRoomEntered({ roomId: world.bossRoomId })).toBe(false); // locked: nothing happens
        tracker.activateTerminal();
        expect(tracker.onRoomEntered({ roomId: world.startRoomId })).toBe(false);
        expect(tracker.onRoomEntered({ roomId: world.bossRoomId })).toBe(true);
        expect(enemies.spawnCalls).toBe(1);
        expect(log.events.map(([type]) => type)).toContain(OBJECTIVE_EVENTS.arenaEntered);
        expect(tracker.current.id).toBe("boss");
        expect(tracker.state()).toMatchObject({ bossSummoned: true, lockPending: true, arenaSealed: false });
        // Deferred: 1 m inside, in front of a door.
        const near = insideNearDoor(world);
        expect(world.collision.roomAt(near.x, near.z)).toBe(world.bossRoomId);
        tracker.update(1 / 60, near);
        expect(locked(world).some(Boolean)).toBe(false);
        expect(tracker.state().lockPending).toBe(true);
        // Outside the arena the lock waits as well.
        tracker.update(1 / 60, anchorOf(world, world.startRoomId));
        expect(locked(world).some(Boolean)).toBe(false);
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(locked(world).every(Boolean)).toBe(true);
        expect(tracker.state()).toMatchObject({ lockPending: false, arenaSealed: true });
        expect(log.messages.map(([text]) => text)).toContain(OBJECTIVE_TEXT.arenaSealed);
        // Re-entering never summons a second boss.
        expect(tracker.onRoomEntered({ roomId: world.bossRoomId })).toBe(false);
        expect(enemies.spawnCalls).toBe(1);
    });

    it("boss death unseals the arena; clear stays active while regular enemies live", () => {
        const world = worldOf(3);
        const { tracker, enemies, log } = setup(world, { enemies: fakeEnemies({ regulars: 2 }) });
        tracker.activateTerminal();
        tracker.onRoomEntered({ roomId: world.bossRoomId });
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(locked(world).every(Boolean)).toBe(true);
        expect(tracker.state().livingBosses).toBe(1);
        enemies.killBoss();
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(locked(world).some(Boolean)).toBe(false);
        expect(log.messages.map(([text]) => text)).toContain(OBJECTIVE_TEXT.arenaReleased);
        expect(tracker.current.id).toBe("clear");
        expect(tracker.state().livingRegulars).toBe(2);
        enemies.killRegulars();
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(tracker.current).toBeNull();
        expect(tracker.state().steps.every((step) => step.status === "done")).toBe(true);
    });

    it("a pack boss is defeated only when every boss enemy is dead", () => {
        const world = worldOf(3);
        const enemies = fakeEnemies({ regulars: 0 });
        enemies._spawnBoss = function spawnPack() {
            this.spawnCalls += 1;
            this.bossSpawned = true;
            for (let index = 0; index < 3; index += 1) this.enemies.push({ id: 90 + index, dead: false, definition: { boss: true } });
        };
        const { tracker } = setup(world, { enemies });
        tracker.activateTerminal();
        tracker.onRoomEntered({ roomId: world.bossRoomId });
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        enemies.enemies[0].dead = true;
        enemies.bossDefeated = true; // legacy managers set it on the first boss death
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(tracker.current.id).toBe("boss");
        expect(locked(world).every(Boolean)).toBe(true);
        enemies.killBoss();
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(locked(world).some(Boolean)).toBe(false);
        expect(tracker.current).toBeNull();
    });

    it("older path: a boss spawned by clearing the sector unlocks the arena without the bonus", () => {
        const world = worldOf(3);
        const { tracker, enemies, log } = setup(world);
        enemies.killRegulars();
        enemies._spawnBoss();
        tracker.update(1 / 60, anchorOf(world, world.startRoomId));
        expect(locked(world).some(Boolean)).toBe(false);
        expect(log.score).toEqual([]);
        expect(log.knowAll).toBe(0);
        expect(log.messages.map(([text]) => text)).toContain(OBJECTIVE_TEXT.arenaOpened);
        expect(tracker.state().steps.map((step) => step.status)).toEqual(["done", "done", "active", "locked"]);
        // Walking into the arena afterwards neither summons again nor seals it.
        expect(tracker.onRoomEntered({ roomId: world.bossRoomId })).toBe(false);
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(enemies.spawnCalls).toBe(1);
        expect(locked(world).some(Boolean)).toBe(false);
        expect(tracker.activateTerminal()).toBe(false);
    });

    it("without running enemies (test sessions) entering the arena changes nothing", () => {
        const world = worldOf(3);
        const { tracker, enemies } = setup(world, { enemies: fakeEnemies({ started: false }) });
        tracker.activateTerminal();
        expect(tracker.onRoomEntered({ roomId: world.bossRoomId })).toBe(false);
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(enemies.spawnCalls).toBe(0);
        expect(locked(world).some(Boolean)).toBe(false);
        expect(tracker.current.id).toBe("arena");
    });

    it("S9: the self-destruct makes the escape current and unlocks every door", () => {
        const world = worldOf(9);
        const { tracker, selfDestruct, log } = setup(world);
        expect(tracker.steps.map((step) => step.id)).toEqual(["terminal", "arena", "boss", "clear", "escape"]);
        tracker.activateTerminal();
        tracker.onRoomEntered({ roomId: world.bossRoomId });
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(locked(world).every(Boolean)).toBe(true);
        selfDestruct.active = true;
        tracker.update(1 / 60, anchorOf(world, world.bossRoomId));
        expect(locked(world).some(Boolean)).toBe(false);
        expect(world.doors.some((door) => world.worldHooks.doors.isLocked(door.id))).toBe(false);
        expect(tracker.current.id).toBe("escape");
        expect(tracker.state().current.target).toEqual({ x: world.features.escape.x, z: world.features.escape.z });
        expect(log.events.at(-1)).toEqual([OBJECTIVE_EVENTS.objectiveChanged, {
            id: "escape",
            label: "Uteč k únikovým modulům",
            target: { x: world.features.escape.x, z: world.features.escape.z },
        }]);
        expect(tracker.state().steps.find((step) => step.id === "escape").status).toBe("active");
    });

    it("allocates nothing per step once the flow is idle", () => {
        const world = worldOf(3);
        const { tracker, log } = setup(world);
        const at = anchorOf(world, world.startRoomId);
        tracker.update(1 / 60, at);
        const events = log.events.length;
        const messages = log.messages.length;
        for (let index = 0; index < 1000; index += 1) tracker.update(1 / 60, at);
        expect(log.events).toHaveLength(events);
        expect(log.messages).toHaveLength(messages);
        expect(tracker.changes).toBe(1);
    });
});

describe("worldTracking (02 §14.4, order 150)", () => {
    it("emits room:entered once per room change; door passages and the void keep the room", () => {
        const world = worldOf(3);
        const events = [];
        const bus = { emit: (type, payload) => events.push([type, payload]) };
        const tracking = createWorldTracking(world, { bus });
        const start = anchorOf(world, world.startRoomId);
        expect(tracking.update(start.x, start.z)).toBe(true);
        expect(events).toEqual([[EVENTS.roomEntered, {
            roomId: world.startRoomId,
            previousRoomId: null,
            firstVisit: true,
            roomIndex: world.rooms.findIndex((room) => room.id === world.startRoomId),
        }]]);
        expect(tracking.update(start.x + 0.2, start.z)).toBe(false);
        const arena = anchorOf(world, world.bossRoomId);
        tracking.update(arena.x, arena.z);
        expect(events.at(-1)[1]).toMatchObject({ roomId: world.bossRoomId, previousRoomId: world.startRoomId, firstVisit: true });
        // Outside the station: no room, no event.
        expect(tracking.update(world.bounds.minX - 50, world.bounds.minZ - 50)).toBe(false);
        tracking.update(start.x, start.z);
        expect(events.at(-1)[1]).toMatchObject({ roomId: world.startRoomId, firstVisit: false });
        expect(events).toHaveLength(3);
        expect(tracking.visitedIds()).toEqual(
            world.rooms.filter((room) => room.id === world.startRoomId || room.id === world.bossRoomId).map((room) => room.id),
        );
        // Every door passage cell either has no room or belongs to one of the door's rooms.
        for (const door of world.doors) {
            const roomId = world.collision.roomAt(door.x, door.z);
            expect(roomId === null || roomId === door.a || roomId === door.b, door.id).toBe(true);
        }
    });
});

describe("world install: worldTracking and objectives systems", () => {
    function gameCtx(world) {
        const bus = new EventBus({ rethrow: true });
        const messages = [];
        const camera = { position: new THREE.Vector3(world.playerStart.x, 1.7, world.playerStart.z) };
        const player = {
            camera,
            score: 0,
            addScore(amount) {
                this.score += amount;
            },
        };
        const ctx = {
            bus,
            player,
            hud: { showMessage: (...args) => messages.push(args) },
            settings: { bindings: { interact: ["KeyE"] } },
        };
        return { ctx, messages, camera, player };
    }

    it("wire the tracker to the bus, the E interaction and worldHooks; dispose restores everything", () => {
        const world = worldOf(3);
        const { ctx, messages, camera, player } = gameCtx(world);
        const enemies = fakeEnemies();
        class Airlock {
            interact() {
                return false;
            }
        }
        const airlock = new Airlock();
        const level = { world, enemies, airlock, selfDestruct: { active: false }, subscriptions: [] };
        const tracking = createTrackingSystemFactory(createWorldTracking).create(ctx, level);
        const factory = createObjectivesSystemFactory({ ObjectiveTracker, signTargetOf, EVENTS, MESSAGE_PRIORITY, keyLabel });
        const system = factory.create(ctx, level);
        expect([tracking.order, system.order]).toEqual([WORLD_SYSTEM_ORDER.worldTracking, WORLD_SYSTEM_ORDER.objectives]);
        expect(tracking.order).toBe(150);
        expect(world.worldHooks.objectives).toBe(system.tracker);
        expect(world.worldHooks.tracking).toBe(tracking.tracking);
        expect(level.subscriptions).toHaveLength(1);
        expect(messages[0]).toEqual([OBJECTIVE_TEXT.objective(system.tracker.steps[0].label), 2600, MESSAGE_PRIORITY.info]);
        // E at the terminal: game/interactions.js#useInteraction asks the airlock, then the tracker (F2).
        const frame = { player, ctx, level };
        const { interact } = world.features.objective;
        const refused = [];
        const interactionCtx = { level, player, hud: { showMessage: (text) => refused.push(text) } };
        useInteraction(interactionCtx);
        expect(refused).toEqual(["ŽÁDNÁ INTERAKCE V DOSAHU"]);
        camera.position.set(interact.x, 1.7, interact.z);
        system.update(1 / 60, 0, frame);
        expect(messages.at(-1)[0]).toBe("[E] AKTIVUJ TERMINÁL");
        useInteraction(interactionCtx);
        expect(refused).toHaveLength(1);
        expect(player.score).toBe(OBJECTIVE_RULES.terminalBonus);
        expect(locked(world).some(Boolean)).toBe(false);
        // Walking into the arena: tracking (150) emits room:entered → the boss comes, objectives (170) seal it.
        const arena = anchorOf(world, world.bossRoomId);
        camera.position.set(arena.x, 1.7, arena.z);
        tracking.update(1 / 60, 0, frame);
        expect(enemies.spawnCalls).toBe(1);
        system.update(1 / 60, 0, frame);
        expect(locked(world).every(Boolean)).toBe(true);
        // Dispose: bus subscription off (level.subscriptions), the airlock untouched, hooks removed.
        level.subscriptions.splice(0).forEach((off) => off());
        system.dispose();
        tracking.dispose();
        expect(Object.prototype.hasOwnProperty.call(airlock, "interact")).toBe(false);
        expect(world.worldHooks.objectives).toBeUndefined();
        expect(world.worldHooks.tracking).toBeUndefined();
        expect(ctx.bus.listenerCount(EVENTS.roomEntered)).toBe(0);
    });

    it("skip legacy worlds and worlds without rooms", () => {
        const factory = createObjectivesSystemFactory({ ObjectiveTracker, signTargetOf, EVENTS, MESSAGE_PRIORITY, keyLabel });
        expect(factory.create({}, { world: { generator: "legacy-octagon", rooms: [] }, subscriptions: [] })).toBeNull();
        expect(createTrackingSystemFactory(createWorldTracking).create({}, { world: { rooms: [] } })).toBeNull();
    });
});

describe("junction direction boards follow the objective (02 §10.9)", () => {
    /** Minimal canvas for the sign atlas in Node (2D context calls are no-ops). */
    function withCanvas(run) {
        const context = new Proxy({}, {
            get: (target, key) => {
                if (key === "measureText") return (text) => ({ width: String(text).length * 20 });
                if (key === "createLinearGradient" || key === "createRadialGradient") return () => ({ addColorStop() {} });
                return key in target ? target[key] : () => {};
            },
            set: (target, key, value) => {
                target[key] = value;
                return true;
            },
        });
        const had = "document" in globalThis;
        const previous = globalThis.document;
        globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: () => context }) };
        try {
            return run();
        } finally {
            if (had) globalThis.document = previous;
            else delete globalThis.document;
        }
    }

    it("maps the steps to board targets", () => {
        expect(["terminal", "arena", "boss", "clear", "escape", null].map(signTargetOf))
            .toEqual(["terminal", "arena", "arena", "arena", "escape", null]);
        expect(OBJECTIVE_SIGN_TARGETS).toEqual(["terminal", "arena", "escape"]);
    });

    it("show at most [objective, airlock, lift] per junction and switch the objective board by its UVs", () => {
        const world = withCanvas(() => buildWorldV7(
            { flags: { test: true }, scene: null, noise: null },
            LEVEL_CONFIGS[8],
            SEED + 90,
            { quality: "low", materialFactory: testMaterial },
        ));
        const boards = world.runtime.signs;
        const junctions = world.rooms.filter((room) => room.type === "junction"
            && world.signs.some((sign) => sign.roomId === room.id && sign.style === "direction"));
        expect(junctions.length).toBeGreaterThan(0);
        expect(boards.count).toBe(junctions.length);
        expect(boards.target).toBe("terminal");
        // Direction plates written: ≤ 3 per junction (the objective board + airlock + lift).
        const plates = world.runtime.stats.signs;
        const others = world.signs.filter((sign) => sign.style !== "direction").length;
        expect(plates - others).toBeLessThanOrEqual(3 * junctions.length);
        expect(plates - others).toBeGreaterThanOrEqual(junctions.length);
        const signMesh = world.staticMeshes.find((mesh) => mesh.userData.materialKey === "sign"
            && junctions.some((room) => room.id === mesh.userData.roomId));
        const uv = signMesh.geometry.attributes.uv;
        const before = Array.from(uv.array);
        const version = uv.version;
        expect(boards.setTarget("arena")).toBe(junctions.length);
        expect(boards.target).toBe("arena");
        expect(uv.version).toBeGreaterThan(version);
        expect(Array.from(uv.array)).not.toEqual(before);
        expect(boards.setTarget("arena")).toBe(0);
        expect(boards.setTarget("escape")).toBe(junctions.length);
        expect(boards.setTarget("terminal")).toBe(junctions.length);
        expect(Array.from(uv.array)).toEqual(before);
        expect(boards.setTarget(null)).toBe(0);
        world.runtime.dispose();
    });

    it("the objectives system drives the boards (terminal → arena)", () => {
        const world = worldOf(3);
        const calls = [];
        const fakeBoards = { target: "terminal", count: 1, setTarget: (target) => calls.push(target) };
        const original = world.runtime.signs;
        world.runtime.signs = fakeBoards;
        const ctx = {
            bus: new EventBus({ rethrow: true }),
            player: { camera: { position: new THREE.Vector3() }, addScore() {} },
            hud: { showMessage() {} },
            settings: { bindings: { interact: ["KeyE"] } },
        };
        const level = { world, enemies: fakeEnemies(), airlock: null, selfDestruct: null, subscriptions: [] };
        const system = createObjectivesSystemFactory({ ObjectiveTracker, signTargetOf, EVENTS, MESSAGE_PRIORITY, keyLabel }).create(ctx, level);
        expect(calls).toEqual(["terminal"]);
        system.tracker.activateTerminal();
        expect(calls).toEqual(["terminal", "arena"]);
        system.dispose();
        world.runtime.signs = original;
    });

    it("createDirectionBoards ignores boards without a geometry", () => {
        const attribute = { array: new Float32Array(16), needsUpdate: false };
        const uvs = new Map([["terminal", [0, 0, 0.5, 0.1]], ["arena", [0.5, 0.2, 1, 0.3]]]);
        const boards = createDirectionBoards(
            [{ roomIndex: 1, vertex: 4, target: "terminal", uvs }, { roomIndex: 2, vertex: 0, target: "terminal", uvs }],
            (roomIndex) => (roomIndex === 1 ? attribute : null),
        );
        expect(boards.count).toBe(1);
        expect(boards.setTarget("arena")).toBe(1);
        expect(Array.from(attribute.array.slice(8, 16))).toEqual([0.5, 0.2, 1, 0.2, 1, 0.3, 0.5, 0.3].map((v) => Math.fround(v)));
        expect(Array.from(attribute.array.slice(0, 8))).toEqual(new Array(8).fill(0));
        expect(attribute.needsUpdate).toBe(true);
    });
});

// GAME-3 (part B): the clear step points at the nearest remaining enemy that counts for the
// clear, so the corner minimap's edge arrow and distance lead the player to it.
describe("ObjectiveTracker clear step target (GAME-3)", () => {
    /** Enemies with positions and getMinimapContacts in the AI's reuse contract (R2). */
    function contactEnemies(list) {
        const enemies = fakeEnemies({ regulars: 0 });
        list.forEach(([x, z, countsForClear = true], index) => enemies.enemies.push({
            id: index + 1,
            dead: false,
            countsForClear,
            definition: { boss: false },
            group: { position: { x, z } },
        }));
        const out = [];
        enemies.contactCalls = 0;
        enemies.getMinimapContacts = () => {
            enemies.contactCalls += 1;
            out.length = 0;
            for (const enemy of enemies.enemies) {
                if (enemy.dead) continue;
                const entry = { x: enemy.group?.position?.x ?? 0, z: enemy.group?.position?.z ?? 0, kind: enemy.definition.boss ? "boss" : "enemy", moving: false, inVent: false };
                // Older AI builds had no countsForClear: the field is optional (R2).
                if (enemy.countsForClear !== undefined) entry.countsForClear = enemy.countsForClear;
                out.push(entry);
            }
            return out;
        };
        return enemies;
    }

    function toClear(world, enemies) {
        const context = setup(world, { enemies });
        const { tracker } = context;
        tracker.activateTerminal();
        tracker.onRoomEntered({ roomId: world.bossRoomId });
        enemies.killBoss();
        tracker.update(1 / 60, { x: 0, z: 0 });
        return context;
    }

    it("targets the nearest enemy that counts, ignores countsForClear: false, re-targets 2× per second", () => {
        const world = worldOf(3);
        const enemies = contactEnemies([[30, 0], [8, 0], [3, 1, false], [-12, 4]]);
        const { tracker, log } = toClear(world, enemies);
        expect(tracker.current.id).toBe("clear");
        expect(tracker.current.target).toEqual({ x: 8, z: 0 });
        expect(tracker.state().current.target).toEqual({ x: 8, z: 0 });
        expect(tracker.state().clearRemaining).toBe(3);
        const announced = log.events.filter(([type, payload]) => type === OBJECTIVE_EVENTS.objectiveChanged && payload.id === "clear");
        expect(announced).toEqual([[OBJECTIVE_EVENTS.objectiveChanged, { id: "clear", label: "Dočisti sektor", target: { x: 8, z: 0 } }]]);
        expect(tracker.showLastAliens).toBe(true);
        // The player walks west: within half a second nothing changes, then the target follows.
        const calls = enemies.contactCalls;
        tracker.update(0.2, { x: -10, z: 0 });
        expect(enemies.contactCalls).toBe(calls);
        expect(tracker.current.target).toEqual({ x: 8, z: 0 });
        tracker.update(0.35, { x: -10, z: 0 });
        expect(tracker.current.target).toEqual({ x: -12, z: 4 });
        expect(log.events.filter(([type, payload]) => type === OBJECTIVE_EVENTS.objectiveChanged && payload.id === "clear")).toHaveLength(2);
    });

    it("announces a moving target only past 2 m and clears it with the last enemy", () => {
        const world = worldOf(3);
        const enemies = contactEnemies([[10, 0], [40, 0], [50, 0], [60, 0], [70, 0]]);
        const { tracker, log } = toClear(world, enemies);
        const count = () => log.events.filter(([type, payload]) => type === OBJECTIVE_EVENTS.objectiveChanged && payload.id === "clear").length;
        expect(count()).toBe(1);
        expect(tracker.showLastAliens).toBe(false); // 5 left
        const target = tracker.current.target;
        enemies.enemies[0].group.position.x = 11.5; // 1.5 m: target follows, no event
        tracker.update(0.6, { x: 0, z: 0 });
        expect(tracker.current.target).toBe(target); // the same reused object
        expect(tracker.current.target.x).toBe(11.5);
        expect(count()).toBe(1);
        enemies.enemies[0].group.position.x = 13; // 3 m from the announced point
        tracker.update(0.6, { x: 0, z: 0 });
        expect(count()).toBe(2);
        enemies.enemies.slice(0, 2).forEach((enemy) => { enemy.dead = true; });
        tracker.update(0.6, { x: 0, z: 0 });
        expect(tracker.current.target).toEqual({ x: 50, z: 0 });
        expect(tracker.showLastAliens).toBe(true);
        enemies.killRegulars();
        tracker.update(0.6, { x: 0, z: 0 });
        expect(tracker.current).toBe(null);
    });

    it("without getMinimapContacts it reads enemies.enemies; contacts without the field count (R2)", () => {
        const world = worldOf(3);
        const enemies = contactEnemies([[5, 5], [20, 0]]);
        enemies.enemies.forEach((enemy) => { delete enemy.countsForClear; });
        const { tracker } = toClear(world, enemies);
        expect(tracker.current.target).toEqual({ x: 5, z: 5 });
        delete enemies.getMinimapContacts;
        enemies.enemies[0].dead = true;
        tracker.update(0.6, { x: 0, z: 0 });
        expect(tracker.current.target).toEqual({ x: 20, z: 0 });
        expect(tracker.state().clearRemaining).toBe(1);
    });

    it("sessile enemies (countsForClear false) do not hold the clear step", () => {
        const world = worldOf(3);
        const enemies = contactEnemies([[5, 5, false]]);
        const { tracker } = toClear(world, enemies);
        expect(tracker.current).toBe(null);
    });
});
