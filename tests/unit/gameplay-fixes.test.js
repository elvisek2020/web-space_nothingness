import * as THREE from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BarrelManager } from "../../app/static/js/barrels.js";
import { FEATURES, GAME_CONFIG } from "../../app/static/js/config.js";
import { EVENTS, EventBus } from "../../app/static/js/core/events.js";
import {
    AIRLOCK_BOSS_DAMAGE_RATIO,
    EnemyManager,
    headingTowards,
    MAX_BOSS_SUMMONS,
    MOVE_RADIUS_RATIO,
    STUCK_PROBE_RATIO,
} from "../../app/static/js/enemies.js";
import { airlockRoom } from "../../app/static/js/game/level-runtime.js";
import {
    createPickupModel,
    createPickupWarmupSpecimen,
    PICKUP_DIMENSIONS,
    PICKUP_MARK_EMISSION,
    PickupManager,
} from "../../app/static/js/pickups.js";
import { Player } from "../../app/static/js/player.js";
import {
    AirlockSystem,
    airlockWindMaterial,
    createSurvivorModel,
    createSystemWarmupSpecimen,
    SurvivorManager,
    TURRET_BLOCKED_HINT,
    TurretSystem,
    yawFacingMinusZ,
} from "../../app/static/js/systems.js";
import { initializeVisuals } from "../../app/static/js/visual-utils.js";
import { DOOR_STATE } from "../../app/static/js/world/contract.js";
import { createGridCollision } from "../../app/static/js/world/collision-world.js";
import { box, syntheticWorld } from "./world-helpers.js";

const DIRECTIONS_DEG = [0, 45, 90, 135, 180, -135, -90, -45];

describe("enemy facing", () => {
    it.each(DIRECTIONS_DEG)("heading matches lookAt on XZ and keeps the model upright (%i°)", (deg) => {
        const rad = THREE.MathUtils.degToRad(deg);
        const dx = Math.sin(rad);
        const dz = Math.cos(rad);
        const reference = new THREE.Object3D();
        reference.lookAt(dx, 0, dz);
        const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(reference.quaternion);

        const enemy = new THREE.Object3D();
        enemy.rotation.set(0, headingTowards(dx, dz), 0);
        const ours = new THREE.Vector3(0, 0, 1).applyQuaternion(enemy.quaternion);
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(enemy.quaternion);

        expect(ours.x).toBeCloseTo(forward.x, 6);
        expect(ours.z).toBeCloseTo(forward.z, 6);
        expect(up.y).toBeCloseTo(1, 6);
    });
});

describe("enemy rules", () => {
    it("stuck probe is strictly smaller than the movement clearance", () => {
        // Otherwise an enemy touching a wall counts as stuck and teleports.
        expect(STUCK_PROBE_RATIO).toBeLessThan(MOVE_RADIUS_RATIO);
    });

    it("boss summons and airlock damage are bounded", () => {
        expect(MAX_BOSS_SUMMONS).toBeGreaterThan(0);
        expect(MAX_BOSS_SUMMONS).toBeLessThanOrEqual(12);
        expect(AIRLOCK_BOSS_DAMAGE_RATIO).toBeGreaterThan(0);
        expect(AIRLOCK_BOSS_DAMAGE_RATIO).toBeLessThan(1);
    });

    function managerWith(enemies) {
        const manager = Object.create(EnemyManager.prototype);
        manager.enemies = enemies;
        return manager;
    }

    function fakeEnemy(type, hp, boss, x = 0) {
        return {
            type,
            dead: false,
            hp,
            definition: { hp, boss },
            group: { position: new THREE.Vector3(x, 0, 0) },
        };
    }

    it("airlock kills normal enemies but only damages bosses", () => {
        const crawler = fakeEnemy("crawler", 40, false, 1);
        const queen = fakeEnemy("queen", 1000, true, 2);
        const far = fakeEnemy("crawler", 40, false, 50);
        const manager = managerWith([crawler, queen, far]);
        const killed = manager.killInRadius(new THREE.Vector3(), 12, "airlock");
        expect(killed).toBe(1);
        expect(crawler.dead).toBe(true);
        expect(far.dead).toBe(false);
        expect(queen.dead).toBe(false);
        expect(queen.hp).toBeCloseTo(1000 * (1 - AIRLOCK_BOSS_DAMAGE_RATIO));
    });

    it("a weakened boss can still be finished by the airlock", () => {
        const queen = fakeEnemy("queen", 1000, true);
        queen.hp = 200;
        const manager = managerWith([queen]);
        expect(manager.killInRadius(new THREE.Vector3(), 12, "airlock")).toBe(1);
        expect(queen.dead).toBe(true);
    });
});

// ------------------------------------------------------------------------------------------
// v7 review fixes of the core (GAME-1/2, CORR-2/3/6/7, VIS-8, PERF-4)
// ------------------------------------------------------------------------------------------

/**
 * Two rooms split by a partition at x ∈ [−0.5, 0.5] with a bulkhead door (door-0, z ∈ [−1, 1]);
 * room A (x < 0) holds a bench (top 0.8 m, sight-transparent) at x ∈ [−4, −3], z ∈ [2, 4].
 */
function twoRoomWorld() {
    const walls = [
        box("north", "wall", -10, 10, -6, -5),
        box("south", "wall", -10, 10, 5, 6),
        box("west", "wall", -10, -9, -5, 5),
        box("east", "wall", 9, 10, -5, 5),
        box("partition-n", "wall", -0.5, 0.5, -5, -1),
        box("partition-s", "wall", -0.5, 0.5, 1, 5),
    ];
    const props = [box("bench", "bench", -4, -3, 2, 4, { top: 0.8, blocksSight: false })];
    const doors = [{ id: "door-0", index: 0, kind: "bulkhead", axis: "z", x: 0, z: 0, width: 2, rect: { minX: -0.5, maxX: 0.5, minZ: -1, maxZ: 1 } }];
    const source = syntheticWorld({
        originX: -10, originZ: -6, width: 20, depth: 12, walls, props, doors, roomCount: 2,
        roomOf: (x) => (x < 0 ? 0 : 1),
    });
    source.rooms.forEach((room, index) => {
        room.ceilingY = index === 0 ? 3 : 6;
    });
    const collision = createGridCollision(source);
    return { source, collision, world: { collision, rooms: source.rooms, floorY: 0, ceilingY: 6 } };
}

function stubBrowser() {
    const context2d = new Proxy({}, { get: () => () => ({ addColorStop() {} }), set: () => true });
    vi.stubGlobal("document", {
        createElement: () => ({ width: 0, height: 0, getContext: () => context2d }),
        addEventListener() {},
        removeEventListener() {},
        pointerLockElement: null,
    });
    vi.stubGlobal("window", {
        addEventListener() {},
        removeEventListener() {},
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (id) => clearTimeout(id),
    });
    initializeVisuals({ capabilities: { getMaxAnisotropy: () => 1 } }, "low");
}

function makePlayer(world) {
    const player = new Player(new THREE.PerspectiveCamera(), new THREE.Scene(), { addEventListener() {} }, null, {}, {});
    player.reset(new THREE.Vector3(-6, GAME_CONFIG.player.height, 0), world.collision);
    player.setWorldShape(world);
    const impacts = [];
    player.bus = new EventBus({ rethrow: true });
    player.visuals = { fx: {} };
    player.bus.on(EVENTS.projectileImpact, (event) => impacts.push({ ...event }));
    return { player, impacts };
}

/** One pulse projectile from `from` along `direction` (unit) at the weapon's speed. */
function fire(player, from, direction, speed = 42) {
    const projectile = player._acquireProjectile("pulse");
    projectile.mesh.position.set(from.x, from.y, from.z);
    projectile.previousPosition.copy(projectile.mesh.position);
    projectile.velocity.set(direction.x, direction.y, direction.z).normalize().multiplyScalar(speed);
    projectile.life = 2;
    projectile.radius = 0.14;
    projectile.damage = 10;
    projectile.travelled = 0;
    projectile.dead = false;
    projectile.stopped = false;
    player.projectiles.push(projectile);
    return projectile;
}

function flyFrames(player, frames) {
    for (let index = 0; index < frames; index += 1) player._updateProjectiles(1 / 60);
}

describe("projectiles vs doors and low props (GAME-1, GAME-2)", () => {
    beforeEach(stubBrowser);
    afterEach(() => vi.unstubAllGlobals());

    it("a shot at chest height flies over a 0.8 m bench, a low shot (0.4 m) stops at it", () => {
        const { world } = twoRoomWorld();
        const { player, impacts } = makePlayer(world);
        const high = fire(player, { x: -3.5, y: 1.6, z: 7 - 2.5 }, { x: 0, y: 0, z: -1 });
        flyFrames(player, 10);
        // passed over the bench (z 4 → 2) without an impact on it
        expect(high.mesh.position.z).toBeLessThan(1.5);
        expect(impacts.filter((impact) => impact.surface === "metal")).toEqual([]);
        const low = fire(player, { x: -3.5, y: 0.4, z: 4.6 }, { x: 0, y: 0, z: -1 });
        flyFrames(player, 2);
        expect(player.projectiles.includes(low)).toBe(false);
        const benchHit = impacts.find((impact) => impact.surface === "metal");
        expect(benchHit).toBeTruthy();
        expect(benchHit.z).toBeCloseTo(4, 1);
        expect(benchHit.nz).toBe(1);
    });

    it("_blockingCollider ignores a collider below the shot (top + radius) and keeps the old answer without y", () => {
        const { world } = twoRoomWorld();
        const { player } = makePlayer(world);
        expect(player._blockingCollider(-3.5, 3, 0.14, 1.6)).toBeUndefined();
        expect(player._blockingCollider(-3.5, 3, 0.14, 0.4)?.id).toBe("bench");
        expect(player._blockingCollider(-3.5, 3, 0.14, 0.8 + 0.13)?.id).toBe("bench");
        expect(player._blockingCollider(-3.5, 3, 0.14)?.id).toBe("bench");
        expect(player._blockingCollider(0, 3, 0.14, 4)?.type).toBe("wall"); // walls reach above the ceiling
    });

    it("a closed door stops the shot with a door impact; an open door lets it through", () => {
        const { world, collision } = twoRoomWorld();
        const { player, impacts } = makePlayer(world);
        collision.setDoorState("door-0", DOOR_STATE.CLOSED);
        const blocked = fire(player, { x: -4, y: 1.5, z: 0 }, { x: 1, y: 0, z: 0 });
        flyFrames(player, 8);
        expect(player.projectiles.includes(blocked)).toBe(false);
        const door = impacts.find((impact) => impact.surface === "door");
        expect(door).toBeTruthy();
        expect(door.x).toBeLessThanOrEqual(-0.5 + 0.2);
        expect(door.nx).toBeCloseTo(-1, 5);
        expect(door.ny).toBe(0);
        collision.setDoorState("door-0", DOOR_STATE.OPEN);
        impacts.length = 0;
        const open = fire(player, { x: -4, y: 1.5, z: 0 }, { x: 1, y: 0, z: 0 });
        flyFrames(player, 8);
        expect(open.mesh.position.x).toBeGreaterThan(1);
        expect(impacts).toEqual([]);
    });

    it("without isDoorShotBlocked the fallback isShotBlocked && !isBlocked stops the shot too (C1)", () => {
        const { world, collision } = twoRoomWorld();
        collision.setDoorState("door-0", DOOR_STATE.CLOSED);
        const legacy = { ...collision, isDoorShotBlocked: undefined };
        const { player, impacts } = makePlayer({ ...world, collision: legacy });
        const projectile = fire(player, { x: -4, y: 1.5, z: 0 }, { x: 1, y: 0, z: 0 });
        flyFrames(player, 8);
        expect(player.projectiles.includes(projectile)).toBe(false);
        expect(impacts.some((impact) => impact.surface === "door")).toBe(true);
        expect(projectile.mesh.position.x).toBeLessThan(0.6);
    });

    it("stops at the floor and at the room's ceiling with the right normals", () => {
        const { world } = twoRoomWorld();
        const { player, impacts } = makePlayer(world);
        fire(player, { x: -6, y: 1.5, z: -2 }, { x: 0.3, y: -1, z: 0 });
        flyFrames(player, 6);
        const floor = impacts.find((impact) => impact.surface === "floor");
        expect(floor).toMatchObject({ ny: 1, nx: 0, nz: 0 });
        expect(floor.y).toBe(0);
        fire(player, { x: -6, y: 1.5, z: -2 }, { x: 0.2, y: 1, z: 0 });
        flyFrames(player, 6);
        const ceiling = impacts.find((impact) => impact.surface === "ceiling");
        expect(ceiling).toMatchObject({ ny: -1 });
        expect(ceiling.y).toBeGreaterThan(3);
        expect(ceiling.y).toBeLessThan(3.8);
        expect(player.projectiles).toHaveLength(0);
    });

    it("keeps a stopped projectile one frame, so an enemy in front of the surface still takes it", () => {
        const { world, collision } = twoRoomWorld();
        const { player, impacts } = makePlayer(world);
        collision.setDoorState("door-0", DOOR_STATE.CLOSED);
        const projectile = fire(player, { x: -1.1, y: 1.5, z: 0 }, { x: 1, y: 0, z: 0 });
        player._updateProjectiles(1 / 60);
        expect(projectile.stopped).toBe(true);
        expect(player.projectiles).toContain(projectile);
        expect(projectile.previousPosition.x).toBeCloseTo(-1.1, 5);
        // an enemy (order 300) takes it on the clipped last segment
        projectile.dead = true;
        player._updateProjectiles(1 / 60);
        expect(player.projectiles).toHaveLength(0);
        expect(impacts).toEqual([]);
        // without an enemy the impact comes one frame later
        const second = fire(player, { x: -1.1, y: 1.5, z: 0 }, { x: 1, y: 0, z: 0 });
        player._updateProjectiles(1 / 60);
        expect(impacts).toEqual([]);
        player._updateProjectiles(1 / 60);
        expect(impacts.map((impact) => impact.surface)).toEqual(["door"]);
        expect(player.projectiles.includes(second)).toBe(false);
    });
});

function cameraAt(x, z, yaw) {
    const camera = new THREE.PerspectiveCamera();
    camera.rotation.order = "YXZ";
    camera.position.set(x, GAME_CONFIG.player.height, z);
    camera.rotation.set(0, yaw, 0);
    camera.updateMatrixWorld();
    return camera;
}

/** World direction of a model's local −Z after its yaw. */
function frontOf(group) {
    return new THREE.Vector3(0, 0, -1).applyAxisAngle(new THREE.Vector3(0, 1, 0), group.rotation.y);
}

describe("turret placement, targets and facing (CORR-2, CORR-7)", () => {
    beforeEach(stubBrowser);
    afterEach(() => vi.unstubAllGlobals());

    function turretFor(world, hint = vi.fn()) {
        const turret = new TurretSystem(new THREE.Scene(), world, null, { onHint: hint, onLifetime() {} }, {});
        turret.kits = 1;
        return turret;
    }

    it("facing a wall at arm's length it refuses with a hint instead of building behind the wall", () => {
        const { world } = twoRoomWorld();
        const hint = vi.fn();
        const turret = turretFor(world, hint);
        // x = −1.3 looking +X at partition-s (z = 3): every candidate is in or behind the wall.
        expect(turret.place({ camera: cameraAt(-1.3, 3, -Math.PI / 2) })).toBe(false);
        expect(hint).toHaveBeenCalledWith(TURRET_BLOCKED_HINT);
        expect(TURRET_BLOCKED_HINT).toBe("Věžičku sem nelze postavit.");
        expect(turret.active).toBeNull();
        expect(turret.kits).toBe(1);
    });

    it("near a wall it builds on the near side: walkable, same room, visible, not overlapping the player", () => {
        const { world, collision } = twoRoomWorld();
        const turret = turretFor(world);
        const camera = cameraAt(-3, 0.2, -Math.PI / 2); // 2.5 m from the closed partition line
        collision.setDoorState("door-0", DOOR_STATE.CLOSED);
        expect(turret.place({ camera })).toBe(true);
        const { x, z } = turret.active.group.position;
        expect(collision.isWalkable(x, z)).toBe(true);
        expect(collision.roomAt(x, z)).toBe("room-0");
        expect(collision.hasLineOfSight(camera.position.x, camera.position.z, x, z)).toBe(true);
        // not in the passage of the closed door (its leaf would cut through the turret)
        expect(x).toBeLessThan(-0.5 - 0.55);
        expect(Math.hypot(x - camera.position.x, z - camera.position.z)).toBeGreaterThan(GAME_CONFIG.player.radius + 0.55);
        // facing the player's view (barrels −Z towards +X)
        expect(frontOf(turret.active.group).x).toBeCloseTo(1, 5);
    });

    it("ignores an enemy behind a wall (getNearestVisible, and LOS before every shot) and shoots a visible one", () => {
        const { world } = twoRoomWorld();
        const turret = turretFor(world);
        turret.place({ camera: cameraAt(-6, -3, -Math.PI / 2) });
        const hidden = { dead: false, group: { position: new THREE.Vector3(3, 0, -3) } };
        const visible = { dead: false, group: { position: new THREE.Vector3(-6, 0, 3) } };
        const manager = {
            getNearestVisible: vi.fn(() => null),
            getNearest: vi.fn(() => hidden),
            damageEnemy: vi.fn(),
        };
        turret.update(1 / 60, manager);
        expect(manager.getNearestVisible).toHaveBeenCalledTimes(1);
        expect(manager.getNearest).not.toHaveBeenCalled();
        expect(manager.damageEnemy).not.toHaveBeenCalled();
        // an older enemy manager without getNearestVisible: the line of sight check still holds fire
        const legacy = { getNearest: vi.fn(() => hidden), damageEnemy: vi.fn() };
        turret.active.retarget = 0;
        turret.update(1 / 60, legacy);
        expect(legacy.damageEnemy).not.toHaveBeenCalled();
        manager.getNearestVisible.mockImplementation(() => visible);
        turret.active.retarget = 0;
        turret.active.cooldown = 0;
        turret.update(1 / 60, manager);
        expect(manager.damageEnemy).toHaveBeenCalledWith(visible, FEATURES.turret.damage, "turret");
        const toTarget = new THREE.Vector3().subVectors(visible.group.position, turret.active.group.position).setY(0).normalize();
        expect(frontOf(turret.active.group).dot(toTarget)).toBeCloseTo(1, 5);
        // the target is kept between lookups (≈ 4 lookups per second)
        const lookups = manager.getNearestVisible.mock.calls.length;
        turret.update(0.05, manager);
        expect(manager.getNearestVisible.mock.calls.length).toBe(lookups);
    });

    it("yawFacingMinusZ turns a −Z front towards the target in every direction", () => {
        for (let deg = -180; deg < 180; deg += 30) {
            const dx = Math.sin(THREE.MathUtils.degToRad(deg));
            const dz = Math.cos(THREE.MathUtils.degToRad(deg));
            const group = new THREE.Object3D();
            group.rotation.y = yawFacingMinusZ(dx, dz);
            const front = frontOf(group);
            expect(front.x).toBeCloseTo(dx, 6);
            expect(front.z).toBeCloseTo(dz, 6);
        }
    });

    it("survivors face the player with the visor (−Z), the backpack stays behind", () => {
        const survivors = new SurvivorManager(new THREE.Scene(), [new THREE.Vector3(2, 0.9, 2)], null, {}, {});
        const player = { camera: { position: new THREE.Vector3(6, 1.7, -1) }, addScore: vi.fn() };
        survivors.update(player);
        const { group } = survivors.survivors[0];
        expect(group.position.y).toBe(0); // feet on the floor
        const toPlayer = new THREE.Vector3(4, 0, -3).normalize();
        expect(frontOf(group).dot(toPlayer)).toBeCloseTo(1, 5);
        const visor = group.getObjectByName("survivor-visor").geometry;
        visor.computeBoundingBox();
        expect(visor.boundingBox.max.z).toBeLessThan(0);
        const suit = group.getObjectByName("survivor-suit").geometry;
        suit.computeBoundingBox();
        expect(suit.boundingBox.max.z).toBeGreaterThan(0.3); // backpack and its cylinder on +Z
        expect(player.addScore).not.toHaveBeenCalled();
    });

    it("rescues by horizontal distance (the survivor stands on the floor, the camera is at eye height)", () => {
        const onRescued = vi.fn();
        const survivors = new SurvivorManager(new THREE.Scene(), [new THREE.Vector3(0, 0.9, 0)], { survivorTeleport() {} }, { onRescued }, {});
        const player = { camera: { position: new THREE.Vector3(FEATURES.survivors.rescueRadius - 0.05, 1.7, 0) }, addScore: vi.fn() };
        survivors.update(player);
        expect(onRescued).toHaveBeenCalledWith(1, 1);
        expect(player.addScore).toHaveBeenCalledWith(FEATURES.survivors.score);
    });
});

describe("airlock wind shares one material and its warmup specimen (CORR-3)", () => {
    beforeEach(stubBrowser);
    afterEach(() => vi.unstubAllGlobals());

    it("the specimen draws Points with the same material instance as _createWind", () => {
        const specimen = createSystemWarmupSpecimen();
        const points = specimen.getObjectByName("airlock-wind-specimen");
        expect(points?.isPoints).toBe(true);
        expect(points.material).toBe(airlockWindMaterial());
        expect(points.material.userData.sharedVisual).toBe(true);
        const scene = new THREE.Scene();
        const airlock = new AirlockSystem(scene, new THREE.Vector3(0, 0, 0), null, {}, {});
        airlock._createWind();
        expect(airlock.particles.material).toBe(points.material);
        const dispose = vi.spyOn(points.material, "dispose");
        const geometry = vi.spyOn(airlock.particles.geometry, "dispose");
        airlock.activeRemaining = 0.01;
        airlock.update(0.02);
        expect(airlock.particles).toBeNull();
        expect(geometry).toHaveBeenCalled();
        airlock._createWind();
        airlock.dispose();
        expect(dispose).not.toHaveBeenCalled();
        expect(scene.children).toHaveLength(0);
    });

    it("the system specimen also holds a survivor and no lights", () => {
        const specimen = createSystemWarmupSpecimen();
        expect(specimen.getObjectByName("survivor-specimen")).toBeTruthy();
        let lights = 0;
        specimen.traverse((object) => {
            if (object.isLight) lights += 1;
        });
        expect(lights).toBe(0);
    });
});

describe("airlock and barrels only reach what the blast can see (CORR-6)", () => {
    beforeEach(stubBrowser);
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("the airlock passes a room filter (C2): same room yes, other room no, a door passage only with sight", () => {
        const { world, collision, source } = twoRoomWorld();
        const airlock = new AirlockSystem(new THREE.Scene(), new THREE.Vector3(-8.9, 0, 0), { decompression() {} }, {}, {});
        // The panel is in the corridor; the chamber (room-0 here) decompresses, seen from its centre.
        const rooms = source.rooms.map((room, index) => ({ ...room, center: { x: index === 0 ? -5 : 5, z: 0 } }));
        const setup = airlockRoom({ ...world, features: { airlock: { roomId: "room-0", interact: { x: 0.8, z: 0 } } }, rooms });
        expect(setup.sightOrigin).toEqual({ x: -5, z: 0 });
        expect(airlockRoom({ ...world, features: { airlock: { roomId: "room-0", interact: { x: 0.8, z: 0 } } }, rooms: source.rooms }).sightOrigin)
            .toEqual({ x: 0.8, z: 0 });
        airlock.setRoom(setup);
        expect(airlock.roomId).toBe("room-0");
        const manager = { killInRadius: vi.fn(() => 0) };
        const player = { camera: { position: new THREE.Vector3(-8, 1.7, 0) }, addScore: vi.fn() };
        expect(airlock.interact(player, manager)).toBe(true);
        const [position, radius, cause, options] = manager.killInRadius.mock.calls[0];
        expect(position).toBe(airlock.position);
        expect(radius).toBe(FEATURES.airlock.suctionRadius);
        expect(cause).toBe("airlock");
        expect(options.skipVent).toBe(true);
        const enemyAt = (x, z) => ({ group: { position: new THREE.Vector3(x, 0, z) } });
        expect(options.filter(enemyAt(-5, 3))).toBe(true);
        expect(options.filter(enemyAt(3, 0))).toBe(false);
        expect(collision.roomAt(3, 0)).toBe("room-1");
    });

    it("without room data the airlock asks for sight from the interaction point", () => {
        const airlock = new AirlockSystem(new THREE.Scene(), new THREE.Vector3(0, 0, 0), null, {}, {});
        airlock.setRoom({ sightOrigin: { x: 1, z: 2 } });
        expect(airlock._suctionOptions()).toEqual({ requireSight: true, sightFrom: { x: 1, z: 2 } });
    });

    it("a barrel blast spares the player and a barrel behind a wall and asks the AI for sight", () => {
        vi.useFakeTimers();
        const { world } = twoRoomWorld();
        const barrels = new BarrelManager(new THREE.Scene(), [new THREE.Vector3(-1.5, 0.7, 3), new THREE.Vector3(1.5, 0.7, 3)], world, null, {});
        const manager = { damageInRadius: vi.fn(() => 0) };
        const behindWall = { camera: { position: new THREE.Vector3(2.5, 1.7, 3) }, damage: vi.fn(), addScore: vi.fn() };
        barrels._explode(barrels.barrels[0], behindWall, manager);
        expect(behindWall.damage).not.toHaveBeenCalled();
        const options = manager.damageInRadius.mock.calls[0][4];
        expect(options).toEqual({ requireSight: true, sightFrom: { x: -1.5, z: 3 } });
        vi.advanceTimersByTime(500);
        expect(barrels.barrels[1].exploded).toBe(false); // 3 m away but behind the partition
        barrels.dispose();
    });

    it("a chain reaction still spreads to a barrel in sight", () => {
        vi.useFakeTimers();
        const { world } = twoRoomWorld();
        const barrels = new BarrelManager(new THREE.Scene(), [new THREE.Vector3(-3, 0.7, -3), new THREE.Vector3(-6, 0.7, -3)], world, null, {});
        const player = { camera: { position: new THREE.Vector3(5, 1.7, 0) }, damage: vi.fn(), addScore: vi.fn() };
        barrels._explode(barrels.barrels[0], player, { damageInRadius: () => 0 });
        vi.advanceTimersByTime(200);
        expect(barrels.barrels[1].exploded).toBe(true);
        expect(player.damage).not.toHaveBeenCalled();
        barrels.dispose();
    });

    it("the player in the blast room takes damage with the falloff", () => {
        const { world } = twoRoomWorld();
        const barrels = new BarrelManager(new THREE.Scene(), [new THREE.Vector3(-3, 0.7, -3)], world, null, {});
        const player = { camera: { position: new THREE.Vector3(-3, 1.7, -1) }, damage: vi.fn(), addScore: vi.fn() };
        barrels._explode(barrels.barrels[0], player, { damageInRadius: () => 0 });
        expect(player.damage).toHaveBeenCalledTimes(1);
        const distance = Math.hypot(1, 2);
        expect(player.damage.mock.calls[0][0]).toBeCloseTo(FEATURES.barrels.playerDamage * (1 - distance / FEATURES.barrels.explosionRadius), 5);
        barrels.dispose();
    });
});

describe("pickups and survivors look like real objects (VIS-8)", () => {
    beforeEach(stubBrowser);
    afterEach(() => vi.unstubAllGlobals());

    const sizeOf = (object) => new THREE.Box3().setFromObject(object).getSize(new THREE.Vector3());
    /** Effective emission: a black emissive colour glows at no intensity. */
    const glowOf = (material) => (material.emissive && material.emissive.getHex() !== 0 ? material.emissiveIntensity : 0);

    it.each(["health", "ammo", "oxygen", "turret"])("%s has its real size", (kind) => {
        const size = sizeOf(createPickupModel(kind, kind === "ammo" ? "shotgun" : null));
        const expected = PICKUP_DIMENSIONS[kind];
        expect(size.x).toBeCloseTo(expected.x, 1);
        expect(size.y).toBeCloseTo(expected.y, 1);
        expect(size.z).toBeCloseTo(expected.z, 1);
        expect(Math.max(size.x, size.y, size.z)).toBeLessThan(0.7);
    });

    it("weapons lie on the floor at their real length (≈ 1 m, not 1.75 m)", () => {
        for (const subtype of ["shotgun", "flamethrower"]) {
            const size = sizeOf(createPickupModel("weapon", subtype));
            expect(size.x).toBeGreaterThan(0.85);
            expect(size.x).toBeLessThan(1.15);
            expect(size.y).toBeLessThan(0.2);
        }
    });

    it("no glow sprite, no light binding, at most a faint printed mark, lying still on the floor", () => {
        const lights = { attachTransient: vi.fn(), detach: vi.fn() };
        const world = {
            pickupPoints: [new THREE.Vector3(1, 0.65, 1)],
            weaponPoint: new THREE.Vector3(3, 0.7, 1),
            ammoPoints: [{ position: new THREE.Vector3(5, 0.65, 1), type: "shotgun" }],
            oxygenPickupPoint: new THREE.Vector3(7, 0.65, 1),
            turretKitPoint: new THREE.Vector3(9, 0.65, 1),
        };
        const manager = new PickupManager(new THREE.Scene(), world, { weaponPickup: "shotgun" }, "high", {}, () => 0.25, { lights });
        expect(manager.pickups).toHaveLength(5);
        expect(lights.attachTransient).not.toHaveBeenCalled();
        manager.pickups.forEach(({ group }) => {
            expect(group.position.y).toBe(0);
            group.traverse((object) => {
                expect(object.isSprite).not.toBe(true);
                expect(object.isLight).not.toBe(true);
                if (object.isMesh) expect(glowOf(object.material)).toBeLessThanOrEqual(0.4);
            });
        });
        expect(PICKUP_MARK_EMISSION).toBeLessThanOrEqual(0.4);
        const before = manager.pickups[0].group.matrix.clone();
        manager.update(0.5, 10, { camera: { position: new THREE.Vector3(50, 1.7, 50) } });
        expect(manager.pickups[0].group.matrix.equals(before)).toBe(true); // no bobbing or spinning
        manager.dispose();
        expect(lights.detach).not.toHaveBeenCalled();
    });

    it("the pickup specimen has every kind with the production materials and no lights or sprites", () => {
        const specimen = createPickupWarmupSpecimen();
        expect(specimen.children).toHaveLength(7);
        const keys = new Set();
        specimen.traverse((object) => {
            expect(object.isLight || object.isSprite).toBeFalsy();
            if (object.isMesh) keys.add(object.material.type);
        });
        expect(keys.size).toBeGreaterThan(0);
    });

    it("the survivor is a humanoid of three merged meshes (suit, visor, stripe) without emission on the suit", () => {
        const survivor = createSurvivorModel();
        expect(survivor.children.map((child) => child.name)).toEqual(["survivor-suit", "survivor-visor", "survivor-stripe"]);
        const size = sizeOf(survivor);
        expect(size.y).toBeGreaterThan(1.7);
        expect(size.y).toBeLessThan(1.95);
        const suit = survivor.getObjectByName("survivor-suit").material;
        const stripe = survivor.getObjectByName("survivor-stripe").material;
        const visor = survivor.getObjectByName("survivor-visor").material;
        expect(glowOf(suit)).toBe(0);
        expect(glowOf(stripe)).toBe(0);
        expect(stripe.color.getHex()).toBe(0xb9bec2);
        expect(glowOf(visor)).toBeLessThanOrEqual(0.25);
        // shared geometry: a second survivor uploads nothing new
        expect(createSurvivorModel().children[0].geometry).toBe(survivor.children[0].geometry);
    });
});

describe("radar entities are reused (PERF-4, C8)", () => {
    beforeEach(stubBrowser);
    afterEach(() => vi.unstubAllGlobals());

    it("pickups: one array and stable entries, valid until the next call", () => {
        const world = {
            pickupPoints: [new THREE.Vector3(1, 0, 1), new THREE.Vector3(2, 0, 2)],
            ammoPoints: [],
        };
        const manager = new PickupManager(new THREE.Scene(), world, {}, "low", {}, () => 0, {});
        const first = manager.getRadarEntities();
        const entry = first[0];
        expect(first).toHaveLength(2);
        expect(entry.position).toBe(manager.pickups[0].group.position);
        manager.pickups[0].collected = true;
        const second = manager.getRadarEntities();
        expect(second).toBe(first);
        expect(second).toHaveLength(1);
        expect(second[0]).toBe(entry);
        expect(second[0].position).toBe(manager.pickups[1].group.position);
    });

    it("survivors: one array and stable entries", () => {
        const survivors = new SurvivorManager(new THREE.Scene(), [new THREE.Vector3(1, 0, 1), new THREE.Vector3(4, 0, 4)], null, {}, {});
        const first = survivors.getRadarEntities();
        expect(first).toHaveLength(2);
        survivors.survivors[0].rescued = true;
        expect(survivors.getRadarEntities()).toBe(first);
        expect(first).toHaveLength(1);
        expect(first[0].position).toBe(survivors.survivors[1].group.position);
    });
});

describe("one shared noise buffer per audio context (PERF-4)", () => {
    it("_noise and the voice layers reuse one AudioBuffer and only make new source nodes", async () => {
        const { GameAudio } = await import("../../app/static/js/audio.js");
        const node = () => ({ connect: vi.fn(function connect(target) { return target ?? this; }), frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} } });
        const makeContext = () => ({
            sampleRate: 1000,
            currentTime: 2,
            createBuffer: vi.fn((channels, frames) => ({ frames, getChannelData: () => new Float32Array(frames) })),
            createBufferSource: vi.fn(() => ({ ...node(), start: vi.fn() })),
            createBiquadFilter: vi.fn(node),
            createGain: vi.fn(node),
        });
        const context = makeContext();
        const audio = new GameAudio();
        audio.context = context;
        audio.master = node();
        audio.maxVoices = 100;
        audio._noise(0.07);
        audio._noise(0.07);
        audio._noise(0.18);
        audio._noise(3); // longer than the buffer: looped
        const voice = audio._noiseSource();
        expect(context.createBuffer).toHaveBeenCalledTimes(1);
        expect(context.createBuffer.mock.results[0].value.frames).toBe(1000 * GameAudio.NOISE_SECONDS);
        expect(context.createBufferSource).toHaveBeenCalledTimes(5);
        const sources = context.createBufferSource.mock.results.map((result) => result.value);
        sources.forEach((source) => expect(source.buffer).toBe(sources[0].buffer));
        expect(voice.buffer).toBe(sources[0].buffer);
        // Each one-shot plays exactly its duration from the start of the shared buffer.
        expect(sources[0].start).toHaveBeenCalledWith(2, 0, 0.07);
        expect(sources[2].start).toHaveBeenCalledWith(2, 0, 0.18);
        expect(sources[0].loop).toBe(false);
        expect(sources[3].loop).toBe(true);
        expect(sources[3].start).toHaveBeenCalledWith(2, 0, 3);
        // a new AudioContext gets its own buffer
        audio.context = makeContext();
        audio._noise(0.07);
        expect(audio.context.createBuffer).toHaveBeenCalledTimes(1);
    });

    it("unlock() fills the buffer when the context is created, not at the first shot", async () => {
        const { GameAudio } = await import("../../app/static/js/audio.js");
        const param = () => ({ value: 0, setValueAtTime() {}, setTargetAtTime() {}, exponentialRampToValueAtTime() {}, linearRampToValueAtTime() {} });
        const node = () => ({ connect: vi.fn(function connect(target) { return target ?? this; }), start() {}, stop() {}, frequency: param(), Q: param(), gain: param(), detune: param() });
        const createBuffer = vi.fn((channels, frames) => ({ getChannelData: () => new Float32Array(frames) }));
        class FakeContext {
            constructor() {
                this.sampleRate = 800;
                this.currentTime = 0;
                this.state = "running";
                this.destination = node();
                this.createBuffer = createBuffer;
            }
            createGain() { return node(); }
            createOscillator() { return node(); }
            createBiquadFilter() { return node(); }
            createBufferSource() { return node(); }
        }
        vi.stubGlobal("window", { AudioContext: FakeContext, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} });
        try {
            const audio = new GameAudio();
            audio._startAmbient = () => {};
            await audio.unlock();
            expect(createBuffer).toHaveBeenCalledTimes(1);
            audio.maxVoices = 100;
            audio._noise(0.2);
            expect(createBuffer).toHaveBeenCalledTimes(1);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe("audio listener writes only changes (PERF-4)", () => {
    it("standing still schedules no AudioParam events; a move or a turn writes just that part, at most 30× per second", async () => {
        const { GameAudio } = await import("../../app/static/js/audio.js");
        const param = () => ({ setValueAtTime: vi.fn() });
        const listener = {
            positionX: param(), positionY: param(), positionZ: param(),
            forwardX: param(), forwardY: param(), forwardZ: param(),
            upX: param(), upY: param(), upZ: param(),
        };
        const audio = new GameAudio();
        const context = { listener, currentTime: 1 };
        audio.context = context;
        const calls = () => Object.values(listener).reduce((sum, item) => sum + item.setValueAtTime.mock.calls.length, 0);
        audio.setListener({ x: 1, y: 1.7, z: 2 }, { x: 0, y: 0, z: -1 });
        expect(calls()).toBe(9); // first call: position, forward and the up vector
        context.currentTime = 1.1;
        audio.setListener({ x: 1, y: 1.7, z: 2 }, { x: 0, y: 0, z: -1 });
        audio.setListener({ x: 1.005, y: 1.7, z: 2 }, { x: 0.0005, y: 0, z: -1 }); // camera shake: below the threshold
        expect(calls()).toBe(9);
        audio.setListener({ x: 1.5, y: 1.7, z: 2 }, { x: 0, y: 0, z: -1 });
        expect(calls()).toBe(12);
        expect(listener.positionX.setValueAtTime).toHaveBeenLastCalledWith(1.5, 1.1);
        // Within 1/30 s of the last write nothing is scheduled, the next frame catches up.
        context.currentTime = 1.11;
        audio.setListener({ x: 2.5, y: 1.7, z: 2 }, { x: 1, y: 0, z: 0 });
        expect(calls()).toBe(12);
        expect(audio.listener).toEqual({ x: 2.5, y: 1.7, z: 2 }); // voice priorities stay exact
        context.currentTime = 1.15;
        audio.setListener({ x: 2.5, y: 1.7, z: 2 }, { x: 1, y: 0, z: 0 });
        expect(calls()).toBe(18);
        expect(listener.upY.setValueAtTime).toHaveBeenCalledTimes(1);
        // a new context is written in full again
        audio.context = { listener, currentTime: 0 };
        audio.setListener({ x: 2.5, y: 1.7, z: 2 }, { x: 1, y: 0, z: 0 });
        expect(calls()).toBe(27);
    });

    it("falls back to setPosition/setOrientation where the listener has no AudioParams", async () => {
        const { GameAudio } = await import("../../app/static/js/audio.js");
        const listener = { setPosition: vi.fn(), setOrientation: vi.fn() };
        const audio = new GameAudio();
        audio.context = { listener, currentTime: 0 };
        audio.setListener({ x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: -1 });
        expect(listener.setPosition).toHaveBeenCalledWith(1, 2, 3);
        expect(listener.setOrientation).toHaveBeenCalledWith(0, 0, -1, 0, 1, 0);
    });
});
