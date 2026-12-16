// [C] Hotfix v7.1 regressions of the AI runtime on generated v7 sectors in Node (the same
// EnemyManagerV7 the game runs, stepped at 60 Hz):
//   AI-1  bosses walk on the floor for a whole fight; the only arcs are telegraphed leaps that land
//   AI-2  an enemy behind a shelf notices the player and walks round the shelf to it; nobody is
//         pinned by a prop; sound crosses a room over the props; a door opened by a creature is no news
//   AI-3  a boss that started its fight follows the player out of sight through every corridor it fits
import * as THREE from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SIZE_CLASS } from "../../app/static/js/ai/defaults.js";
import { CALM_SUBSTATES } from "../../app/static/js/ai/behavior-defaults.js";
import { ENEMY_ATTACKS, ENEMY_TYPES, PERCEPTION } from "../../app/static/js/config.js";
import { MOVE_RADIUS_RATIO, STUCK_PROBE_RATIO } from "../../app/static/js/enemies.js";
import { bossGroundY, STALKER_STATES } from "../../app/static/js/stalker-physics.js";
import { createRuntime, installDomStub, removeDomStub } from "./ai-runtime-helpers.js";

beforeAll(() => installDomStub());
afterAll(() => removeDomStub());

const kill = (manager, filter = () => true) => {
    manager.enemies.forEach((enemy) => {
        if (enemy.dead || !filter(enemy)) return;
        enemy.hp = 0;
        enemy.dead = true;
        enemy.silentDeath = true;
    });
};

/** The boss fight of a sector: regulars gone, the boss (or its group) spawned in the arena, no escort. */
async function bossFight(level, seed = undefined) {
    const runtime = await createRuntime(level, seed === undefined ? {} : { seed });
    const { manager, world, player } = runtime;
    runtime.tick(3.3); // spawn grace
    kill(manager);
    manager._spawnBoss();
    kill(manager, (enemy) => !enemy.definition.boss);
    const bosses = manager.enemies.filter((enemy) => !enemy.dead && enemy.definition.boss);
    const arena = world.rooms.find((room) => room.id === world.bossRoomId);
    const free = (x, z, r = 0.6) => world.collision.isWalkable(x, z) && !world.collision.isBlocked(x, z, r);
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
    const place = (point) => {
        player.camera.position.x = point.x;
        player.camera.position.z = point.z;
    };
    /** Walks the fake player towards a point at `speed` m/s for one frame (straight, sliding on the collision). */
    const walk = (point, speed = 7.2) => {
        const position = player.camera.position;
        const dx = point.x - position.x;
        const dz = point.z - position.z;
        const d = Math.hypot(dx, dz);
        if (d < 0.2) return true;
        const step = Math.min(d, speed / 60);
        const out = world.collision.moveCircle(position.x, position.z, (dx / d) * step, (dz / d) * step, 0.45, { x: 0, z: 0 });
        position.x = out.x;
        position.z = out.z;
        return false;
    };
    return { ...runtime, bosses, arena, free, pick, place, walk };
}

describe("AI-1: bosses stay on the floor", () => {
    // sector → boss type(s): alpha, shield bearer, mutant, alpha pack, queen
    it.each([[1, "alpha"], [3, "praetorian"], [4, "mutant"], [6, "alpha"], [9, "queen"]])(
        "S%i %s: the body keeps its ground height through a 60 s fight (chase, attacks, wall, corner)",
        async (level, type) => {
            const fight = await bossFight(level);
            const { manager, world, bosses, arena, pick, place, walk } = fight;
            expect(bosses.length).toBeGreaterThan(0);
            expect(bosses[0].type).toBe(type);
            const b = arena.bounds;
            const floorY = world.floorY ?? 0;
            const stops = [
                pick(arena.center.x + 6, arena.center.z),
                pick(b.minX + 1.2, (b.minZ + b.maxZ) / 2), // by a wall
                pick(b.maxX - 1.2, b.maxZ - 1.2), // in a corner
                pick(b.minX + 1.2, b.minZ + 1.2),
                pick(b.maxX - 1.2, b.minZ + 1.2),
            ];
            place(stops[0]);
            let frame = 0;
            let worst = 0;
            const states = new Set();
            let attacks = 0;
            fight.tick(60, () => {
                frame += 1;
                // 6 s at each stop: 3 s walking there, 3 s standing
                const leg = Math.floor(frame / 360) % stops.length;
                if (frame % 360 < 180) walk(stops[leg], 5);
                bosses.forEach((boss) => {
                    if (boss.dead) return;
                    const lift = boss.group.position.y - bossGroundY(boss.radius, floorY);
                    worst = Math.max(worst, Math.abs(lift));
                    states.add(boss.aiSub);
                    if (boss.attack) attacks += 1;
                    expect(boss.airborne).toBe(false);
                });
            });
            // the fight really happened: the boss chased and attacked
            expect(states.has("chase") || states.has("engage")).toBe(true);
            expect(attacks).toBeGreaterThan(0);
            // not a millimetre off the ground (before the fix: + radius, 1.35–2 m, for up to 2.5 s)
            expect(worst).toBeLessThan(1e-6);
            manager.dispose();
        },
        30_000,
    );

    it("the definitions carry no hop flag any more and bosses have no leap attack", () => {
        Object.entries(ENEMY_TYPES).forEach(([type, definition]) => {
            expect(definition.jumper, type).toBeUndefined();
            if (!definition.boss) return;
            const attacks = definition.v7?.attacks ?? [];
            attacks.forEach((id) => expect(ENEMY_ATTACKS[id]?.kind, `${type} ${id}`).not.toBe("leap"));
        });
    });

    it("the hunter's pounce is a short arc that always lands (≤ active + 0.25 s, back on the ground)", async () => {
        const runtime = await createRuntime(3, { spawn: false });
        const { manager, world, player } = runtime;
        const room = world.rooms.filter((item) => item.id !== world.startRoomId && item.id !== world.bossRoomId && (item.zone ?? item.kind) === "room")
            .sort((p, q) => (q.area ?? 0) - (p.area ?? 0))[0];
        // a clear 5 m lane in the biggest room
        let lane = null;
        for (let x = room.bounds.minX + 2; x <= room.bounds.maxX - 7 && !lane; x += 0.5) {
            for (let z = room.bounds.minZ + 2; z <= room.bounds.maxZ - 2 && !lane; z += 0.5) {
                if (manager.losGrid.thickClear(x, z, x + 5, z, 1) && world.collision.isWalkable(x, z) && world.collision.isWalkable(x + 5, z)) lane = { x, z };
            }
        }
        expect(lane).toBeTruthy();
        const pounce = ENEMY_ATTACKS.pounce;
        const floorY = world.floorY ?? 0;
        // three pounces: at a standing player, at one that walks away, and one cut short by a wall
        const cases = [
            { player: { x: lane.x, z: lane.z }, velocity: 0 },
            { player: { x: lane.x, z: lane.z }, velocity: -3 },
            { player: { x: lane.x + 0.2, z: lane.z }, velocity: 0, wall: true },
        ];
        for (const scenario of cases) {
            player.camera.position.x = scenario.player.x;
            player.camera.position.z = scenario.player.z;
            const hunter = manager.spawn("hunter", new THREE.Vector3(lane.x + 5, 0, lane.z), false, { heading: -Math.PI / 2, calmMode: "idle" });
            const ground = bossGroundY(hunter.radius, floorY);
            runtime.tick(0.05);
            expect(hunter.attackDefs.pounce).toBeTruthy();
            hunter.attack = null;
            manager.combat._begin(hunter, hunter.attackDefs.pounce, player);
            let air = 0;
            let peak = 0;
            let frames = 0;
            let landedAt = null;
            const total = pounce.windup + pounce.active + pounce.recovery + 0.5;
            runtime.tick(total, () => {
                frames += 1;
                if (scenario.velocity) player.camera.position.x += scenario.velocity / 60;
                const lift = hunter.group.position.y - ground;
                if (hunter.airborne) {
                    air += 1;
                    peak = Math.max(peak, lift);
                    // the windup is on the ground: the flight starts with the active phase
                    expect(frames / 60).toBeGreaterThanOrEqual(pounce.windup - 2 / 60);
                } else if (air > 0 && landedAt === null) {
                    landedAt = frames / 60;
                }
                if (landedAt !== null && frames / 60 > landedAt + 1 / 60) expect(Math.abs(lift)).toBeLessThan(1e-6);
                expect(runtime.insideCollider(hunter)).toBe(false);
            });
            expect(air, "it did not leap").toBeGreaterThan(0);
            expect(air / 60).toBeLessThanOrEqual(pounce.active + 0.25 + 1 / 60);
            expect(landedAt).not.toBeNull();
            // a leap of the designed height: body centre from its standing height up by the apex
            const standing = (hunter.rig?.template?.baseHeight ?? hunter.radius) - hunter.radius * 0.72;
            expect(peak).toBeGreaterThan(standing + 0.5 * pounce.apex);
            expect(peak).toBeLessThanOrEqual(standing + pounce.apex + 1e-6);
            expect(hunter.airborne).toBe(false);
            expect(Math.abs(hunter.group.position.y - ground)).toBeLessThan(1e-6);
            hunter.hp = 0;
            hunter.dead = true;
            hunter.silentDeath = true;
            runtime.tick(0.05);
        }
        manager.dispose();
    }, 30_000);

    it("the mother of the stalkers: one drop from the ceiling, then the floor for the rest of the fight", async () => {
        const fight = await bossFight(2);
        const { manager, world, bosses, arena, pick, place } = fight;
        const mother = bosses[0];
        expect(mother.type).toBe("motherStalker");
        place(pick(arena.center.x + 5, arena.center.z));
        const ground = bossGroundY(mother.radius, world.floorY ?? 0);
        let jump = 0;
        let longestJump = 0;
        let landed = false;
        let afterLanding = 0;
        fight.tick(40, () => {
            if (mother.stalkerState === STALKER_STATES.JUMP) {
                jump += 1;
                longestJump = Math.max(longestJump, jump);
            } else {
                jump = 0;
            }
            if (mother.stalkerState === STALKER_STATES.GROUND) {
                landed = true;
                expect(Math.abs(mother.group.position.y - ground)).toBeLessThan(1e-6);
            }
            if (landed) {
                afterLanding += 1;
                // the arena ceiling is too high to crawl on, and she hunts: no way back up
                expect(mother.stalkerState).not.toBe(STALKER_STATES.PATROL);
            }
        });
        expect(landed).toBe(true);
        expect(longestJump / 60).toBeLessThanOrEqual(mother.definition.jumpDuration + 2 / 60);
        expect(afterLanding).toBeGreaterThan(20 * 60);
        expect(mother.relentless).toBe(true);
        manager.dispose();
    }, 30_000);
});

/**
 * Situations "an enemy 3.75 m from the player diagonally across the corner of a sight-blocking
 * prop" (A enemy, B player, one per room): the way round is short and the two meet at 2–3 m.
 */
function cornerSpots(runtime, type, max = 6) {
    const { manager, world } = runtime;
    const collision = world.collision;
    const free = (x, z, r) => collision.isWalkable(x, z) && !collision.isBlocked(x, z, r);
    const body = manager._typeRadius(type);
    const r = body * MOVE_RADIUS_RATIO;
    const offsets = [[-2.25, -3], [2.25, -3], [-2.25, 3], [2.25, 3], [3, 2.25], [3, -2.25], [-3, 2.25], [-3, -2.25]];
    const out = [];
    const rooms = new Set();
    for (const c of collision.colliders) {
        if (out.length >= max) break;
        if (c.type === "wall" || String(c.type).startsWith("door") || !c.blocksSight) continue;
        let found = null;
        for (let i = 0; i < 16 && !found; i += 1) {
            // enemy spots on a ring 1.3 m off the prop's faces
            const angle = (i / 16) * Math.PI * 2;
            const A = {
                x: Math.round((c.cx + Math.cos(angle) * ((c.maxX - c.minX) / 2 + 1.3)) * 4) / 4,
                z: Math.round((c.cz + Math.sin(angle) * ((c.maxZ - c.minZ) / 2 + 1.3)) * 4) / 4,
            };
            const roomId = collision.roomAt(A.x, A.z);
            const room = world.rooms.find((item) => item.id === roomId);
            if (!room || (room.zone ?? room.kind) !== "room" || roomId === world.bossRoomId || roomId === world.startRoomId || rooms.has(roomId)) continue;
            if (!free(A.x, A.z, body)) continue;
            for (const [ox, oz] of offsets) {
                const B = { x: A.x + ox, z: A.z + oz };
                if (collision.roomAt(B.x, B.z) !== roomId || !free(B.x, B.z, 0.6)) continue;
                if (manager._sightClear(A.x, 0.9, A.z, B.x, 1.5, B.z)) continue;
                manager._exactR = r;
                manager._exact.key = Math.round(r * 1000) + (collision.version ?? 0) * 100000;
                if (manager.gridPath.find(A.x, A.z, B.x, B.z, r, manager._exact) === 0) continue;
                found = { A, B, prop: c, room, straight: Math.hypot(ox, oz) };
                break;
            }
        }
        if (!found) continue;
        rooms.add(found.room.id);
        out.push(found);
    }
    return out;
}

/** Like shelfSpot, one situation per room, at most `max` of them. */
function shelfSpots(runtime, max = 4) {
    const out = [];
    const skip = new Set();
    for (let i = 0; i < max; i += 1) {
        const spot = shelfSpot(runtime, 0, skip);
        if (!spot) break;
        skip.add(spot.room.id);
        out.push(spot);
    }
    return out;
}

/** First sight-blocking prop of a room with a free spot on both sides: A (enemy) and B (player), no sight between. */
function shelfSpot(runtime, minPath = 0, skipRooms = null) {
    const { manager, world } = runtime;
    const collision = world.collision;
    const free = (x, z, r) => collision.isWalkable(x, z) && !collision.isBlocked(x, z, r);
    for (const c of collision.colliders) {
        if (c.type === "wall" || String(c.type).startsWith("door") || !c.blocksSight) continue;
        const roomId = collision.roomAt(c.cx, c.cz) ?? collision.roomAt(c.minX - 0.6, c.cz) ?? collision.roomAt(c.cx, c.minZ - 0.6);
        const room = world.rooms.find((item) => item.id === roomId);
        if (!room || (room.zone ?? room.kind) !== "room" || roomId === world.bossRoomId || roomId === world.startRoomId) continue;
        if (skipRooms?.has(roomId)) continue;
        const w = c.maxX - c.minX;
        const d = c.maxZ - c.minZ;
        const axis = w >= d ? { x: 0, z: 1, half: d / 2 } : { x: 1, z: 0, half: w / 2 };
        for (const side of [1, -1]) {
            const A = { x: c.cx + axis.x * side * (axis.half + 1.3), z: c.cz + axis.z * side * (axis.half + 1.3) };
            const B = { x: c.cx - axis.x * side * (axis.half + 1.6), z: c.cz - axis.z * side * (axis.half + 1.6) };
            if (!free(A.x, A.z, 0.9) || !free(B.x, B.z, 0.6)) continue;
            if (collision.roomAt(A.x, A.z) !== roomId || collision.roomAt(B.x, B.z) !== roomId) continue;
            if (manager._sightClear(A.x, 0.9, A.z, B.x, 1.5, B.z)) continue;
            // a crawler must be able to walk round (no sealed pocket), and the way is a real detour
            const planner = manager.gridPath;
            const count = planner.find(A.x, A.z, B.x, B.z, 0.55 * MOVE_RADIUS_RATIO);
            if (count < 2) continue;
            let length = 0;
            let px = A.x;
            let pz = A.z;
            for (let i = 0; i < count; i += 1) {
                length += Math.hypot(planner.xs[i] - px, planner.zs[i] - pz);
                px = planner.xs[i];
                pz = planner.zs[i];
            }
            if (length < minPath) continue;
            return { A, B, prop: c, room, straight: Math.hypot(A.x - B.x, A.z - B.z), detour: length };
        }
    }
    return null;
}

describe("AI-2: enemies and props", () => {
    it("the actor's node is never behind a prop it cannot walk through (walk-grid locator)", async () => {
        const runtime = await createRuntime(3, { spawn: false });
        const { manager, world } = runtime;
        const graph = manager.graph;
        expect(graph.locator).toBe(manager.nav.walkGrid);
        const spot = shelfSpot(runtime);
        expect(spot).toBeTruthy();
        // both sides of the shelf: the node of each spot is joined to it by a way on the grid
        for (const point of [spot.A, spot.B]) {
            const node = graph.nodeAt(point.x, point.z);
            expect(node).toBeGreaterThanOrEqual(0);
            const count = manager.gridPath.find(point.x, point.z, graph.x[node], graph.z[node], 0.55 * MOVE_RADIUS_RATIO, manager._exact, false);
            manager._exactR = 0.55 * MOVE_RADIUS_RATIO;
            expect(count, `no way from (${point.x.toFixed(1)}, ${point.z.toFixed(1)}) to its node`).toBeGreaterThan(0);
        }
        // (nearly) every floor cell has a node of this graph; the rest are sealed corners
        const grid = world.walkGrid;
        let floor = 0;
        let orphans = 0;
        for (let k = 0; k < grid.cells.length; k += 1) {
            if (grid.cells[k] !== 1) continue;
            floor += 1;
            if (grid.navNode[k] < 0) orphans += 1;
            expect(grid.navNode[k]).toBeLessThan(graph.N);
        }
        expect(floor).toBeGreaterThan(1000);
        expect(orphans / floor).toBeLessThan(0.01);
        manager.dispose();
    });

    it("an idle crawler 3.8 m behind a shelf notices the standing player and walks round to it", async () => {
        const runtime = await createRuntime(1, { spawn: false });
        const { manager, player } = runtime;
        const spot = shelfSpot(runtime, 6);
        expect(spot).toBeTruthy();
        expect(spot.straight).toBeLessThan(PERCEPTION.presenceRange);
        player.camera.position.x = spot.B.x;
        player.camera.position.z = spot.B.z;
        const crawler = manager.spawn("crawler", new THREE.Vector3(spot.A.x, 0, spot.A.z), false, {
            calmMode: "idle",
            heading: Math.atan2(spot.A.x - spot.B.x, spot.A.z - spot.B.z), // its back to the shelf
        });
        let noticedAt = null;
        let investigateAt = null;
        let reachedAt = null;
        let frame = 0;
        let standing = 0;
        let longestStand = 0;
        runtime.tick(20, () => {
            frame += 1;
            const t = frame / 60;
            const d = Math.hypot(crawler.group.position.x - spot.B.x, crawler.group.position.z - spot.B.z);
            if (noticedAt === null && crawler.awareness >= PERCEPTION.suspicious) noticedAt = t;
            if (investigateAt === null && (crawler.aiSub === "investigate" || crawler.aiSub === "chase" || crawler.aiSub === "engage")) investigateAt = t;
            if (reachedAt === null && d <= 2.2) reachedAt = t;
            // wants to get somewhere but stands (pinned by the shelf): never for long
            const wants = crawler.intent.move !== "none" && crawler.intent.gait !== "idle" && !crawler.attack && reachedAt === null;
            standing = wants && crawler.speed < 0.15 ? standing + 1 : 0;
            longestStand = Math.max(longestStand, standing);
        });
        // before the fix: awareness 0 for ever (no sight, footsteps too quiet round the shelf)
        expect(noticedAt, "never noticed").not.toBeNull();
        expect(noticedAt).toBeLessThan(6);
        expect(investigateAt, "never investigated").not.toBeNull();
        expect(investigateAt).toBeLessThan(9);
        expect(reachedAt, "never reached the player").not.toBeNull();
        expect(reachedAt).toBeLessThan(16);
        expect(longestStand / 60).toBeLessThan(1.5);
        manager.dispose();
    }, 20_000);

    it("a route to a point behind a shelf goes round it: nobody is pinned on the way (crawler, hunter, spitter)", async () => {
        const runtime = await createRuntime(5, { spawn: false, perception: false });
        const { manager, player, world } = runtime;
        const spot = shelfSpot(runtime, 6);
        expect(spot).toBeTruthy();
        // the player far away: only the walking is tested
        player.camera.position.x = world.playerStart.x;
        player.camera.position.z = world.playerStart.z;
        for (const type of ["crawler", "hunter", "spitter"]) {
            const radius = manager._typeRadius(type) * MOVE_RADIUS_RATIO;
            // only bodies that can get there at all (a gap may be too narrow for the big ones)
            manager._exactR = radius;
            manager._exact.key = Math.round(radius * 1000) + 7;
            if (manager.gridPath.find(spot.A.x, spot.A.z, spot.B.x, spot.B.z, radius, manager._exact) === 0) continue;
            const agent = manager.spawn(type, new THREE.Vector3(spot.A.x, 0, spot.A.z), false, { investigate: { x: spot.B.x, z: spot.B.z } });
            let reached = null;
            let frame = 0;
            let pinned = 0;
            let longest = 0;
            runtime.tick(14, () => {
                frame += 1;
                const d = Math.hypot(agent.group.position.x - spot.B.x, agent.group.position.z - spot.B.z);
                if (reached === null && d <= 1.6) reached = frame / 60;
                pinned = reached === null && agent.aiSub === "investigate" && agent.speed < 0.15 ? pinned + 1 : 0;
                longest = Math.max(longest, pinned);
                expect(runtime.insideCollider(agent)).toBe(false);
            });
            expect(reached, `${type} never got behind the shelf`).not.toBeNull();
            expect(longest / 60, `${type} stood on the way`).toBeLessThan(1);
            agent.hp = 0;
            agent.dead = true;
            agent.silentDeath = true;
            runtime.tick(0.1);
        }
        expect(manager.stats.gridLegs).toBeGreaterThan(0);
        manager.dispose();
    }, 30_000);

    it("sound crosses a room over the props; walls still send it round along the graph", async () => {
        const runtime = await createRuntime(1, { spawn: false });
        const { manager, world } = runtime;
        const spot = shelfSpot(runtime, 6);
        expect(spot).toBeTruthy();
        // a shelf between: the straight distance, not the way round
        expect(manager.soundDistance(spot.B.x, spot.B.z, spot.A.x, spot.A.z)).toBeCloseTo(spot.straight, 3);
        // a wall between two rooms: still far along the graph
        const collision = world.collision;
        let wallPair = null;
        for (const wall of collision.colliders) {
            if (wall.type !== "wall" || wallPair) continue;
            const horizontal = wall.halfW >= wall.halfD;
            const a = horizontal ? { x: wall.cx, z: wall.cz - wall.halfD - 1.5 } : { x: wall.cx - wall.halfW - 1.5, z: wall.cz };
            const b = horizontal ? { x: wall.cx, z: wall.cz + wall.halfD + 1.5 } : { x: wall.cx + wall.halfW + 1.5, z: wall.cz };
            if (!collision.isWalkable(a.x, a.z) || !collision.isWalkable(b.x, b.z)) continue;
            const ra = collision.roomAt(a.x, a.z);
            const rb = collision.roomAt(b.x, b.z);
            if (!ra || !rb || ra === rb) continue;
            wallPair = { a, b };
        }
        expect(wallPair).toBeTruthy();
        const through = manager.soundDistance(wallPair.a.x, wallPair.a.z, wallPair.b.x, wallPair.b.z);
        expect(through).toBeGreaterThan(Math.hypot(wallPair.a.x - wallPair.b.x, wallPair.a.z - wallPair.b.z) + 2);
        expect(manager._sameSpace(wallPair.a.x, wallPair.a.z, wallPair.b.x, wallPair.b.z)).toBe(false);
        manager.dispose();
    });

    it("a door opened far from the player is no news; a door the player stands at is", async () => {
        const runtime = await createRuntime(1, { spawn: false });
        const { manager, world, player } = runtime;
        const door = world.doors.find((item) => {
            if (Math.hypot(item.x - world.playerStart.x, item.z - world.playerStart.z) < 25) return false;
            return [[2, 0], [-2, 0], [0, 2], [0, -2]].some(([dx, dz]) => world.collision.isWalkable(item.x + dx, item.z + dz) && !world.collision.isBlocked(item.x + dx, item.z + dz, 0.6));
        });
        expect(door).toBeTruthy();
        const [dx, dz] = [[2, 0], [-2, 0], [0, 2], [0, -2]].find(([ox, oz]) => world.collision.isWalkable(door.x + ox, door.z + oz) && !world.collision.isBlocked(door.x + ox, door.z + oz, 0.6));
        const crawler = manager.spawn("crawler", new THREE.Vector3(door.x + dx, 0, door.z + dz), false, { calmMode: "idle" });
        runtime.tick(0.2);
        const heardBefore = manager.getAiStats().heard;
        manager.emitNoise({ x: door.x, z: door.z, radius: 8, kind: "door", loudness: 0.3 });
        runtime.tick(0.2);
        expect(crawler.awareness).toBeLessThan(PERCEPTION.suspicious);
        expect(manager.getAiStats().heard).toBe(heardBefore);
        // the player at that door: the same noise is heard
        player.camera.position.x = door.x - dx * 1.2;
        player.camera.position.z = door.z - dz * 1.2;
        runtime.tick(1 / 60); // the manager tracks the player once per update
        manager.emitNoise({ x: door.x, z: door.z, radius: 8, kind: "door", loudness: 0.3 });
        expect(manager.getAiStats().heard).toBeGreaterThan(heardBefore);
        manager.dispose();
    });

    it("an agent spawned overlapping a wall by a little is freed, one that only touches it stays", async () => {
        const runtime = await createRuntime(1, { spawn: false, perception: false });
        const { manager, world } = runtime;
        const collision = world.collision;
        const body = manager._typeRadius("hunter"); // 0.7 (the v7 balance)
        const radius = body * MOVE_RADIUS_RATIO; // 0.525
        // a spot on open floor next to a wall face: between the embedded probe and the move radius
        let pinned = null;
        for (const wall of collision.colliders) {
            if (wall.type !== "wall" || pinned) continue;
            for (const side of [1, -1]) {
                const horizontal = wall.halfW >= wall.halfD;
                const gap = body * (STUCK_PROBE_RATIO + MOVE_RADIUS_RATIO) / 2; // 0.4725
                const x = horizontal ? wall.cx : wall.cx + side * (wall.halfW + gap);
                const z = horizontal ? wall.cz + side * (wall.halfD + gap) : wall.cz;
                if (!collision.isWalkable(x, z)) continue;
                if (collision.isBlocked(x, z, body * STUCK_PROBE_RATIO)) continue; // embedded: the old rescue
                if (!collision.isBlocked(x, z, radius - 0.03)) continue;
                pinned = { x, z };
                break;
            }
        }
        expect(pinned).toBeTruthy();
        const before = manager.stats.unpinned;
        const hunter = manager.spawn("hunter", new THREE.Vector3(pinned.x, 0, pinned.z), false, { calmMode: "idle" });
        expect(manager.stats.unpinned).toBe(before + 1);
        expect(collision.isBlocked(hunter.group.position.x, hunter.group.position.z, radius)).toBe(false);
        expect(Math.hypot(hunter.group.position.x - pinned.x, hunter.group.position.z - pinned.z)).toBeLessThan(2.2);
        // … and it can walk: a step of the collision from the new spot is not refused
        const out = collision.moveCircle(hunter.group.position.x, hunter.group.position.z, 0.05, 0.05, radius, { x: 0, z: 0 });
        expect(Math.hypot(out.x - hunter.group.position.x, out.z - hunter.group.position.z)).toBeGreaterThan(0);
        // an agent that walked to a wall touches it at the move radius: not pinned, not moved
        const x0 = hunter.group.position.x;
        const z0 = hunter.group.position.z;
        expect(manager._unpin(hunter)).toBe(false);
        expect(hunter.group.position.x).toBe(x0);
        expect(hunter.group.position.z).toBe(z0);
        expect(STUCK_PROBE_RATIO).toBeLessThan(MOVE_RADIUS_RATIO);
        manager.dispose();
    });

    it.each([1, 3, 5, 9])("S%i: in 30 s without contact every roaming enemy moves; nobody wants to walk and stands", async (level) => {
        const runtime = await createRuntime(level, { perception: false });
        const { manager } = runtime;
        runtime.tick(3.2);
        const track = new Map();
        runtime.living().forEach((enemy) => track.set(enemy.id, { enemy, x: enemy.group.position.x, z: enemy.group.position.z, moved: 0, stall: 0, longest: 0 }));
        runtime.tick(30, () => {
            track.forEach((record) => {
                const { enemy } = record;
                if (enemy.dead) return;
                record.moved = Math.max(record.moved, Math.hypot(enemy.group.position.x - record.x, enemy.group.position.z - record.z));
                const wants = !enemy.legacyStalker && !enemy.inVent && !enemy.ventLurk && enemy.intent.move !== "none" && enemy.intent.move !== "vent" && enemy.intent.gait !== "idle";
                record.stall = wants && enemy.speed < 0.15 ? record.stall + 1 : 0;
                record.longest = Math.max(record.longest, record.stall);
            });
        });
        const list = [...track.values()];
        // roamers: on the floor, not sessile, not waiting by design (ambush, ducts, feeding types)
        const roamers = list.filter(({ enemy }) => !enemy.static && !enemy.legacyStalker && enemy.brain.calmMode !== "ambush" && enemy.brain.calmMode !== "dormant"
            && !enemy.inVent && !enemy.ventLurk && (enemy.profile.idleWanderChance > 0 || enemy.brain.calmMode !== "idle"));
        expect(roamers.length).toBeGreaterThan(0);
        const still = roamers.filter((record) => record.moved <= 2).map(({ enemy, moved }) => `#${enemy.id} ${enemy.type} ${enemy.brain.calmMode} ${moved.toFixed(1)} m`);
        // before the fix: 9 of 10 (S3) and 22 of 28 (S9); at most one slow starter is allowed
        expect(still.length, still.join(", ")).toBeLessThanOrEqual(level === 9 ? 2 : 0);
        expect(roamers.length - still.length).toBeGreaterThanOrEqual(Math.ceil(0.9 * roamers.length));
        // pinned by a prop = wants to move and stands for 3 s or more (the block detection gives up at 2.5 s)
        const pinned = list.filter((record) => record.longest >= 180).map(({ enemy }) => `#${enemy.id} ${enemy.type}`);
        expect(pinned, pinned.join(", ")).toEqual([]);
        manager.dispose();
    }, 40_000);
});

describe("AI-3: a boss does not give up", () => {
    it("size classes: the alpha, the shield bearer and the mutant are heavy, the queen huge; 3 m corridors carry the heavy ones", async () => {
        const fight = await bossFight(1);
        const { manager, bosses } = fight;
        const alpha = bosses[0];
        expect(alpha.sizeClass).toBe(SIZE_CLASS.HEAVY);
        expect(manager.nav.classReach[SIZE_CLASS.HEAVY]).toBeGreaterThan(manager.nav.classReach[SIZE_CLASS.HUGE] * 1.5);
        expect(alpha.navClass).toBe(SIZE_CLASS.HEAVY);
        manager.dispose();
        const { sizeClassForRadius } = await import("../../app/static/js/ai/defaults.js");
        expect(sizeClassForRadius(ENEMY_TYPES.praetorian.radius)).toBe(SIZE_CLASS.HEAVY);
        expect(sizeClassForRadius(ENEMY_TYPES.mutant.radius)).toBe(SIZE_CLASS.HEAVY);
        expect(sizeClassForRadius(ENEMY_TYPES.queen.radius)).toBe(SIZE_CLASS.HUGE);
    });

    it.each([[1, "alpha"], [3, "praetorian"]])(
        "S%i %s follows the player out of the arena round a corner (≈ 30 m) and never goes calm again",
        async (level) => {
            const fight = await bossFight(level);
            const { manager, world, bosses, arena, pick, place, player } = fight;
            const boss = bosses[0];
            const graph = manager.graph;
            const door = world.doors.find((item) => item.a === arena.id || item.b === arena.id);
            // a corridor node ≈ 30 m by graph from the arena door, out of sight of the door, within the boss's reach
            const state = graph.createSearchState();
            const doorNode = graph.nearestNode(door.x, door.z);
            graph.dijkstraBounded(doorNode, 60, { sizeClass: boss.navClass }, state);
            let target = -1;
            let score = Infinity;
            for (let v = 0; v < graph.N; v += 1) {
                if (!state.reached(v) || graph.kind[v] === 3) continue;
                const x = graph.x[v];
                const z = graph.z[v];
                const roomId = world.collision.roomAt(x, z);
                const room = world.rooms.find((item) => item.id === roomId);
                if (!room || roomId === arena.id || (room.zone ?? room.kind) === "room") continue;
                if (world.collision.hasLineOfSight(x, z, door.x, door.z) || world.collision.isBlocked(x, z, 0.6)) continue;
                const s = Math.abs(state.dist(v) - 30);
                if (s < score) {
                    score = s;
                    target = v;
                }
            }
            expect(target).toBeGreaterThanOrEqual(0);
            const goal = { x: graph.x[target], z: graph.z[target] };
            // the fight starts: the player stands inside the arena in the boss's sight
            const inside = pick(door.x + Math.sign(arena.center.x - door.x) * 3, door.z + Math.sign(arena.center.z - door.z) * 3);
            place(inside);
            let frame = 0;
            fight.tick(8, () => {
                frame += 1;
                // the player fires at the boss (a hit starts the fight for sure)
                if (frame === 30) manager.damageEnemy(boss, 5, "pulse");
            });
            expect(boss.brain.fight).toBe(true);
            expect(["chase", "engage"]).toContain(boss.aiSub);
            // The player is gone round the corner (placed there: the line of sight breaks at once,
            // whatever the corridor looks like); the boss has ≈ 30 m of corridor to run.
            const run = state.dist(target);
            place(goal);
            let reached = null;
            let lostFor = 0;
            const calm = new Set();
            frame = 0;
            fight.tick(45, () => {
                frame += 1;
                lostFor = Math.max(lostFor, manager.clock - boss.perception.lastSeenAt);
                if (CALM_SUBSTATES.includes(boss.aiSub) || boss.aiSub === "search" || boss.aiSub === "investigate") calm.add(boss.aiSub);
                const d = Math.hypot(boss.group.position.x - player.camera.position.x, boss.group.position.z - player.camera.position.z);
                if (reached === null && d <= 5) reached = frame / 60;
            });
            expect(lostFor).toBeGreaterThan(1); // the sight really broke
            // it neither investigated nor went calm (before the fix: chase 3 s → investigate → idle for good)
            expect([...calm]).toEqual([]);
            expect(reached, "the boss never came within 5 m").not.toBeNull();
            // the run at its own speed plus a few seconds for the corners
            expect(reached).toBeLessThan(1.4 * (run / boss.locoProfile.run) + 8);

            // Second leg, far enough to stay out of sight longer than the 3 s after which the old
            // boss gave up: the corridor node 40–70 m from the boss by graph that it cannot see.
            graph.dijkstraBounded(boss.navNode, 80, { sizeClass: boss.navClass }, state);
            let far = -1;
            let farDist = 0;
            for (let v = 0; v < graph.N; v += 1) {
                if (!state.reached(v) || graph.kind[v] === 3) continue;
                const d = state.dist(v);
                if (d < 40 || d > 70 || d < farDist) continue;
                const x = graph.x[v];
                const z = graph.z[v];
                const room = world.rooms.find((item) => item.id === world.collision.roomAt(x, z));
                if (!room || (room.zone ?? room.kind) === "room" || world.collision.isBlocked(x, z, 0.6)) continue;
                if (world.collision.hasLineOfSight(x, z, boss.group.position.x, boss.group.position.z)) continue;
                far = v;
                farDist = d;
            }
            expect(far).toBeGreaterThanOrEqual(0);
            place({ x: graph.x[far], z: graph.z[far] });
            reached = null;
            lostFor = 0;
            frame = 0;
            fight.tick(60, () => {
                frame += 1;
                if (reached === null) lostFor = Math.max(lostFor, manager.clock - boss.perception.lastSeenAt);
                if (CALM_SUBSTATES.includes(boss.aiSub) || boss.aiSub === "search" || boss.aiSub === "investigate") calm.add(boss.aiSub);
                const d = Math.hypot(boss.group.position.x - player.camera.position.x, boss.group.position.z - player.camera.position.z);
                if (reached === null && d <= 5) reached = frame / 60;
            });
            expect(lostFor).toBeGreaterThan(PERCEPTION.loseSightSeconds);
            expect([...calm]).toEqual([]);
            expect(reached, "the boss gave the far corner up").not.toBeNull();
            // the run at its speed (slow in the corners: a heavy body turns at 3 rad/s) with a margin
            expect(reached).toBeLessThan(1.4 * (farDist / boss.locoProfile.run) + 8);
            manager.dispose();
        },
        60_000,
    );

    it("out of reach (a room behind a 2 m door): the boss comes as close as its body gets and waits there", async () => {
        const fight = await bossFight(1);
        const { manager, world, bosses, arena, place, pick } = fight;
        const boss = bosses[0];
        const graph = manager.graph;
        place(pick(arena.center.x + 5, arena.center.z));
        fight.tick(4);
        manager.damageEnemy(boss, 5, "pulse");
        fight.tick(1);
        expect(boss.brain.fight).toBe(true);
        // a room node the heavy class cannot reach
        const state = graph.createSearchState();
        graph.dijkstraBounded(boss.navNode, Infinity, { sizeClass: boss.navClass }, state);
        let hide = null;
        for (let v = 0; v < graph.N && !hide; v += 1) {
            if (state.reached(v) || graph.kind[v] !== 0) continue;
            const x = graph.x[v];
            const z = graph.z[v];
            if (world.collision.isBlocked(x, z, 0.6)) continue;
            const d = Math.hypot(x - boss.group.position.x, z - boss.group.position.z);
            if (d > 25 && d < 60) hide = { x, z };
        }
        expect(hide).toBeTruthy();
        place(hide); // the player slips away (the way there is not what is tested)
        const before = Math.hypot(boss.group.position.x - hide.x, boss.group.position.z - hide.z);
        let moved = 0;
        let last = { x: boss.group.position.x, z: boss.group.position.z };
        fight.tick(40, () => {
            moved += Math.hypot(boss.group.position.x - last.x, boss.group.position.z - last.z);
            last = { x: boss.group.position.x, z: boss.group.position.z };
            expect(CALM_SUBSTATES.includes(boss.aiSub)).toBe(false);
        });
        const after = Math.hypot(boss.group.position.x - hide.x, boss.group.position.z - hide.z);
        // still after the player (how it got closer is the planner's business: along its graph,
        // or over the floor its body really fits on)
        expect(["chase", "engage"]).toContain(boss.aiSub);
        expect(moved).toBeGreaterThan(5);
        expect(after).toBeLessThan(before - 5);
        expect(fight.insideCollider(boss)).toBe(false);
        // where it waits it faces the player (it used to keep the heading it arrived with: a shooter
        // with its side to the player did not see it and never fired)
        if (boss.speed < 0.1 && after > boss.profile.attackRange + 1) {
            const to = Math.atan2(hide.x - boss.group.position.x, hide.z - boss.group.position.z);
            const off = Math.abs(Math.atan2(Math.sin(to - boss.heading), Math.cos(to - boss.heading)));
            expect(off, `heading ${boss.heading.toFixed(2)}, the player at ${to.toFixed(2)}`).toBeLessThan(0.3);
        }
        manager.dispose();
    }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// Second pass (the independent check found these still open after the first fix).

/** Nodes of the sector the boss's class graph does not join to the boss's node (dijkstra from it). */
function offGraph(manager, boss) {
    const graph = manager.graph;
    const state = graph.createSearchState();
    graph.dijkstraBounded(boss.navNode, Infinity, { sizeClass: boss.navClass, canVent: false }, state);
    const main = new Uint8Array(graph.N);
    for (let v = 0; v < graph.N; v += 1) if (state.reached(v)) main[v] = 1;
    return main;
}

/** Puts an agent on a spot as if it had walked there (the way there is not what is tested). */
function teleport(manager, agent, x, z) {
    agent.group.position.x = x;
    agent.group.position.z = z;
    agent.loco.x = x;
    agent.loco.z = z;
    agent.loco.vx = 0;
    agent.loco.vz = 0;
    agent.loco.blocked = 0;
    manager._updateNavNode(agent, true);
}

/** true when the body of `agent` can walk a → b over the floor (the local planner with the real body). */
function bodyWay(manager, agent, ax, az, bx, bz) {
    const r = agent.radius * MOVE_RADIUS_RATIO;
    manager._exactR = r;
    manager._exact.key = Math.round(r * 1000) + (manager.collision.version ?? 0) * 100000;
    return manager.gridPath.find(ax, az, bx, bz, r, manager._exact) > 0;
}

/** Starts the boss fight for sure: the player in sight in the arena and one hit. */
function startFight(fight) {
    const { manager, bosses, arena, pick, place } = fight;
    place(pick(arena.center.x + 4, arena.center.z + 3));
    fight.tick(3);
    bosses.forEach((boss) => manager.damageEnemy(boss, 5, "pulse"));
    fight.tick(1);
    bosses.forEach((boss) => expect(boss.brain.fight).toBe(true));
}

describe("AI-3, second pass: a boss off its graph", () => {
    it("S3 (station 424244): from every strip beside the machine the shield bearer comes back to the player in the open arena", async () => {
        const fight = await bossFight(3);
        const { manager, world, bosses, arena, pick, place, player } = fight;
        expect(world.seed).toBe(424244);
        const boss = bosses[0];
        const graph = manager.graph;
        const r = boss.radius * MOVE_RADIUS_RATIO;
        const b = arena.bounds;
        const main = offGraph(manager, boss);
        const home = { x: boss.group.position.x, z: boss.group.position.z };
        startFight(fight);
        // Floor in the arena the body stands on, whose node has no way out in the heavy graph:
        // per such node the cell of its territory with the most room around.
        const grid = manager.nav.walkGrid;
        const clearance = manager.nav.clearance;
        const byNode = new Map();
        for (let k = 0; k < grid.cells.length; k += 1) {
            const v = grid.navNode[k];
            if (grid.cells[k] !== 1 || v < 0 || main[v] || graph.kind[v] === 3) continue;
            const x = grid.originX + ((k % grid.cols) + 0.5) * grid.cellSize;
            const z = grid.originZ + (Math.floor(k / grid.cols) + 0.5) * grid.cellSize;
            if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ || world.collision.isBlocked(x, z, r)) continue;
            const best = byNode.get(v);
            if (!best || clearance[k] > best.clearance) byNode.set(v, { v, x, z, clearance: clearance[k] });
        }
        const traps = [...byNode.values()].filter((trap) => bodyWay(manager, boss, home.x, home.z, trap.x, trap.z));
        expect(traps.length, "the S3 arena has floor outside the heavy graph").toBeGreaterThanOrEqual(2);
        // open spots in the arena the trap has no straight walk to
        const spots = [pick(arena.center.x, arena.center.z), pick(arena.center.x, b.maxZ - 4), pick(b.minX + 4, arena.center.z), pick(b.maxX - 4, arena.center.z)];
        let tested = 0;
        for (const trap of traps) {
            const spot = spots.find((p) => !manager.losGrid.thickClear(trap.x, trap.z, p.x, p.z, r) && Math.hypot(trap.x - p.x, trap.z - p.z) > 6);
            if (!spot) continue;
            tested += 1;
            teleport(manager, boss, trap.x, trap.z);
            expect(main[boss.navNode], "the boss stands on an off-graph node").toBe(0);
            place(spot);
            let reached = null;
            let attacks = 0;
            let was = false;
            let frame = 0;
            fight.tick(20, () => {
                frame += 1;
                const d = Math.hypot(boss.group.position.x - player.camera.position.x, boss.group.position.z - player.camera.position.z);
                if (reached === null && d <= 3) reached = frame / 60;
                if (boss.attack && !was) attacks += 1;
                was = Boolean(boss.attack);
                expect(CALM_SUBSTATES.includes(boss.aiSub)).toBe(false);
            });
            // before: it "held" 9 m away in plain sight for good (0.56 m moved in 40 s, no attack)
            expect(reached, `from node ${trap.v} (${trap.x.toFixed(1)}, ${trap.z.toFixed(1)}) the boss never came`).not.toBeNull();
            expect(reached).toBeLessThan(12);
            expect(attacks).toBeGreaterThan(0);
            expect(fight.insideCollider(boss)).toBe(false);
        }
        expect(tested).toBeGreaterThanOrEqual(2);
        expect(manager.stats.offGraphPlans).toBeGreaterThan(0);
        manager.dispose();
    }, 60_000);

    it("S3: the player on a strip the graph does not know for the boss: it walks up over the floor and strikes", async () => {
        const fight = await bossFight(3);
        const { manager, world, bosses, arena, pick, place, free, player } = fight;
        const boss = bosses[0];
        const graph = manager.graph;
        const r = boss.radius * MOVE_RADIUS_RATIO;
        const b = arena.bounds;
        const main = offGraph(manager, boss);
        const centre = pick(arena.center.x, arena.center.z);
        startFight(fight);
        // Spots for the player on floor outside the boss's graph (the cells of such nodes), where the
        // body fits and gets to over the floor, and that no node of its graph within 14 m has a
        // straight walk to: the old "wait at the nearest node of the graph" never struck there.
        const grid = manager.nav.walkGrid;
        const byNode = new Map();
        for (let k = 0; k < grid.cells.length; k += 1) {
            const v = grid.navNode[k];
            if (grid.cells[k] !== 1 || v < 0 || main[v] || graph.kind[v] === 3 || byNode.has(v)) continue;
            const x = grid.originX + ((k % grid.cols) + 0.5) * grid.cellSize;
            const z = grid.originZ + (Math.floor(k / grid.cols) + 0.5) * grid.cellSize;
            if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
            if (!free(x, z, 0.6) || world.collision.isBlocked(x, z, r)) continue;
            let straight = false;
            for (let u = 0; u < graph.N && !straight; u += 1) {
                if (!main[u] || Math.hypot(graph.x[u] - x, graph.z[u] - z) > 14) continue;
                straight = manager.losGrid.thickClear(graph.x[u], graph.z[u], x, z, r);
            }
            if (straight || !bodyWay(manager, boss, centre.x, centre.z, x, z)) continue;
            byNode.set(v, { v, x, z });
        }
        const strips = [...byNode.values()];
        expect(strips.length).toBeGreaterThanOrEqual(2);
        for (const strip of strips.slice(0, 4)) {
            teleport(manager, boss, centre.x, centre.z);
            place(strip);
            let minD = Infinity;
            let attacks = 0;
            let was = false;
            fight.tick(20, () => {
                minD = Math.min(minD, Math.hypot(boss.group.position.x - player.camera.position.x, boss.group.position.z - player.camera.position.z));
                if (boss.attack && !was) attacks += 1;
                was = Boolean(boss.attack);
            });
            // before: it waited 5.7–8.5 m away at the nearest node of its graph and never struck
            expect(minD, `player on node ${strip.v}`).toBeLessThan(boss.profile.attackRange + 0.5);
            expect(attacks, `player on node ${strip.v}`).toBeGreaterThan(0);
        }
        manager.dispose();
    }, 60_000);

    it.each([[1, "alpha"], [5, "praetorian"], [7, "praetorian"]])(
        "S%i %s: lured into a side room its graph has no way out of, it still comes out after the player",
        async (level) => {
            const fight = await bossFight(level);
            const { manager, world, bosses, arena, place, player } = fight;
            const boss = bosses[0];
            const graph = manager.graph;
            const r = boss.radius * MOVE_RADIUS_RATIO;
            const main = offGraph(manager, boss);
            startFight(fight);
            // Rooms outside the arena: a node the body stands on, not joined to the boss's graph, with
            // a way over the floor to a node of that graph ≤ 14 m away (so the body could walk in).
            const state = graph.createSearchState();
            const cases = [];
            const seenRooms = new Set();
            for (let v = 0; v < graph.N && cases.length < 3; v += 1) {
                if (main[v] || graph.kind[v] !== 0) continue;
                const x = graph.x[v];
                const z = graph.z[v];
                const roomId = world.collision.roomAt(x, z);
                if (!roomId || roomId === arena.id || seenRooms.has(roomId) || world.collision.isBlocked(x, z, r) || main[graph.nodeAt(x, z)]) continue;
                let exit = -1;
                let exitD = 14;
                for (let u = 0; u < graph.N; u += 1) {
                    if (!main[u] || graph.kind[u] === 3) continue;
                    const d = Math.hypot(graph.x[u] - x, graph.z[u] - z);
                    if (d < exitD && !world.collision.isBlocked(graph.x[u], graph.z[u], r) && bodyWay(manager, boss, x, z, graph.x[u], graph.z[u])) {
                        exit = u;
                        exitD = d;
                    }
                }
                if (exit < 0) continue;
                // the player: a corridor node of the boss's graph 15–30 m from the exit along it, out of sight of the room node
                graph.dijkstraBounded(exit, 40, { sizeClass: boss.navClass, canVent: false }, state);
                let goal = -1;
                let goalD = 0;
                for (let u = 0; u < graph.N; u += 1) {
                    if (!state.reached(u) || graph.kind[u] === 3) continue;
                    const d = state.dist(u);
                    if (d < 15 || d > 30 || d < goalD) continue;
                    const gx = graph.x[u];
                    const gz = graph.z[u];
                    const room = world.rooms.find((item) => item.id === world.collision.roomAt(gx, gz));
                    if (!room || (room.zone ?? room.kind) === "room" || world.collision.isBlocked(gx, gz, 0.6)) continue;
                    if (world.collision.hasLineOfSight(gx, gz, x, z)) continue;
                    goal = u;
                    goalD = d;
                }
                if (goal < 0) continue;
                seenRooms.add(roomId);
                cases.push({ v, x, z, roomId, goal, run: exitD + goalD });
            }
            expect(cases.length, "no side room outside the boss's graph that its body walks into").toBeGreaterThan(0);
            for (const item of cases) {
                teleport(manager, boss, item.x, item.z);
                place({ x: graph.x[item.goal], z: graph.z[item.goal] });
                let reached = null;
                let frame = 0;
                const limit = 1.4 * (item.run / boss.locoProfile.run) + 12;
                fight.tick(limit + 3, () => {
                    frame += 1;
                    const d = Math.hypot(boss.group.position.x - player.camera.position.x, boss.group.position.z - player.camera.position.z);
                    if (reached === null && d <= 5) reached = frame / 60;
                    expect(CALM_SUBSTATES.includes(boss.aiSub)).toBe(false);
                });
                // before: it stayed in the room, "chasing" on the spot (1.4–1.9 m moved in 45 s, 16–20 m away)
                expect(reached, `the boss stayed in ${item.roomId} (node ${item.v})`).not.toBeNull();
                expect(reached).toBeLessThan(limit);
                expect(fight.insideCollider(boss)).toBe(false);
            }
            manager.dispose();
        },
        90_000,
    );

    // (stations where such a room exists: found by the search below; the test-mode stations have none)
    it.each([[7, 1006, "praetorian"]])(
        "S%i (station %i) %s: the player on off-graph floor of a room: the boss comes in by the room's door, it does not wait behind the nearest wall",
        async (level, seed) => {
            const fight = await bossFight(level, seed);
            expect(fight.world.seed).toBe(seed);
            const { manager, world, bosses, arena, place, free, player } = fight;
            const boss = bosses[0];
            const graph = manager.graph;
            const grid = manager.nav.walkGrid;
            const collision = world.collision;
            const r = boss.radius * MOVE_RADIUS_RATIO;
            const main = offGraph(manager, boss);
            startFight(fight);
            const roomOfNode = Array.from({ length: graph.N }, (_, v) => collision.roomAt(graph.x[v], graph.z[v]));
            // A spot for the player on floor outside the boss's graph, in a room that also holds nodes of
            // that graph (so its body gets in), where the node of the graph nearest by the straight line
            // stands in another room, behind a wall.
            let found = null;
            for (let k = 0; k < grid.cells.length && !found; k += 1) {
                const v = grid.navNode[k];
                if (grid.cells[k] !== 1 || v < 0 || main[v] || graph.kind[v] === 3) continue;
                const x = grid.originX + ((k % grid.cols) + 0.5) * grid.cellSize;
                const z = grid.originZ + (Math.floor(k / grid.cols) + 0.5) * grid.cellSize;
                const roomId = collision.roomAt(x, z);
                const room = world.rooms.find((item) => item.id === roomId);
                if (!room || roomId === arena.id || (room.zone ?? room.kind) !== "room") continue;
                if (!free(x, z, 0.6) || collision.isBlocked(x, z, r)) continue;
                let nearest = -1;
                let nearestD = Infinity;
                let inRoom = -1;
                let inRoomD = Infinity;
                for (let u = 0; u < graph.N; u += 1) {
                    if (!main[u] || graph.kind[u] === 3) continue;
                    const d = Math.hypot(graph.x[u] - x, graph.z[u] - z);
                    if (d < nearestD) {
                        nearestD = d;
                        nearest = u;
                    }
                    if (roomOfNode[u] === roomId && d < inRoomD) {
                        inRoomD = d;
                        inRoom = u;
                    }
                }
                if (inRoom < 0 || nearest < 0 || roomOfNode[nearest] === roomId || nearestD > inRoomD - 1.5 || inRoomD > 13) continue;
                if (!bodyWay(manager, boss, graph.x[inRoom], graph.z[inRoom], x, z)) continue;
                if (bodyWay(manager, boss, graph.x[nearest], graph.z[nearest], x, z)) continue;
                found = { x, z, roomId, nearest, inRoom, nearestD, inRoomD };
            }
            expect(found, "no such room").toBeTruthy();
            // the boss starts at the node behind the wall: the old measure held it there
            teleport(manager, boss, graph.x[found.nearest], graph.z[found.nearest]);
            place(found);
            let minD = Infinity;
            let attacks = 0;
            let was = false;
            fight.tick(60, () => {
                minD = Math.min(minD, Math.hypot(boss.group.position.x - player.camera.position.x, boss.group.position.z - player.camera.position.z));
                if (boss.attack && !was) attacks += 1;
                was = Boolean(boss.attack);
                expect(CALM_SUBSTATES.includes(boss.aiSub)).toBe(false);
            });
            // before: it stood at the node "nearest", a wall between it and the player, for good
            expect(minD, `${found.roomId}: the boss stayed ${minD.toFixed(1)} m away (the wall node is ${found.nearestD.toFixed(1)} m, the room's ${found.inRoomD.toFixed(1)} m)`).toBeLessThan(boss.profile.attackRange + 0.5);
            expect(attacks).toBeGreaterThan(0);
            manager.dispose();
        },
        90_000,
    );

    // (station 1007 is where the tour of the second repair found it; the search below needs such an edge)
    it.each([[8, 1007, "mutant"]])(
        "S%i (station %i) %s: a graph edge that is no straight walk for the body (door node → corridor node round the jamb) does not hold the chase",
        async (level, seed) => {
            const fight = await bossFight(level, seed);
            const { manager, world, bosses, place, player } = fight;
            expect(world.seed).toBe(seed);
            const boss = bosses[0];
            const graph = manager.graph;
            const collision = world.collision;
            const r = boss.radius * MOVE_RADIUS_RATIO;
            const opts = { sizeClass: boss.navClass, canVent: false };
            startFight(fight);
            // an edge u → v of the boss's graph out of a door node, both ends fit the body, the straight
            // line between them does not; and a node w 20–40 m on whose path from u starts with that edge
            let found = null;
            const state = graph.createSearchState();
            for (let u = 0; u < graph.N && !found; u += 1) {
                if (graph.kind[u] !== 1 || collision.isBlocked(graph.x[u], graph.z[u], r)) continue;
                for (let k = graph.off[u]; k < graph.off[u + 1] && !found; k += 1) {
                    const v = graph.to[k];
                    if (graph.walkCost(k, boss.navClass, false) === Infinity || graph.kind[v] === 3) continue;
                    if (collision.isBlocked(graph.x[v], graph.z[v], r) || manager.losGrid.thickClear(graph.x[u], graph.z[u], graph.x[v], graph.z[v], r)) continue;
                    if (!bodyWay(manager, boss, graph.x[u], graph.z[u], graph.x[v], graph.z[v])) continue;
                    graph.dijkstraBounded(v, 45, opts, state);
                    for (let w = 0; w < graph.N && !found; w += 1) {
                        if (!state.reached(w) || state.dist(w) < 20 || graph.kind[w] === 3 || collision.isBlocked(graph.x[w], graph.z[w], 0.6)) continue;
                        const length = graph.astar(u, w, opts);
                        if (length < 3 || graph.pathBuf[1] !== v) continue;
                        if (manager.losGrid.thickClear(graph.x[u], graph.z[u], graph.x[w], graph.z[w], r)) continue;
                        found = { u, v, w, run: state.dist(w) };
                    }
                }
            }
            expect(found, "no edge of the boss's graph that is not a straight walk").toBeTruthy();
            teleport(manager, boss, graph.x[found.u], graph.z[found.u]);
            place({ x: graph.x[found.w], z: graph.z[found.w] });
            const start = Math.hypot(boss.group.position.x - player.camera.position.x, boss.group.position.z - player.camera.position.z);
            let past = null; // seconds until it is 5 m beyond the end of that edge, on its way
            let frame = 0;
            fight.tick(15, () => {
                frame += 1;
                const fromEdge = Math.hypot(boss.group.position.x - graph.x[found.u], boss.group.position.z - graph.z[found.u]);
                if (past === null && fromEdge > Math.hypot(graph.x[found.v] - graph.x[found.u], graph.z[found.v] - graph.z[found.u]) + 4) past = frame / 60;
                expect(fight.insideCollider(boss)).toBe(false);
            });
            // before: it pressed into the jamb, every refresh of the flow sent it back to its node, it pressed again:
            // 0.4 m to and fro for good, 29 m from the player
            expect(past, `the boss never got past the edge ${found.u} → ${found.v} (${start.toFixed(0)} m from the player)`).not.toBeNull();
            expect(past).toBeLessThan(8);
            manager.dispose();
        },
        90_000,
    );

    it.each([[1, "alpha"], [3, "praetorian"]])("S%i %s: a barrel in a wide corridor is walked round (the walk grid does not know runtime colliders)", async (level) => {
        const fight = await bossFight(level);
        const { manager, world, bosses, player, place } = fight;
        const boss = bosses[0];
        const collision = world.collision;
        const r = boss.radius * MOVE_RADIUS_RATIO;
        startFight(fight);
        // a straight corridor ≥ 4.5 m wide and ≥ 14 m long with nothing in it
        let lane = null;
        for (const room of world.rooms) {
            if (lane || (room.zone ?? room.kind) === "room" || room.id === world.bossRoomId) continue;
            const b = room.bounds;
            const w = b.maxX - b.minX;
            const d = b.maxZ - b.minZ;
            const alongX = w >= d;
            const length = alongX ? w : d;
            const width = alongX ? d : w;
            if (length < 14 || width < 4.5) continue;
            const mid = alongX ? (b.minZ + b.maxZ) / 2 : (b.minX + b.maxX) / 2;
            const at = (t, off = 0) => (alongX ? { x: b.minX + t, z: mid + off } : { x: mid + off, z: b.minZ + t });
            const A = at(2);
            const B = at(length - 2);
            if (!manager.losGrid.thickClear(A.x, A.z, B.x, B.z, r) || collision.roomAt(A.x, A.z) !== room.id || collision.roomAt(B.x, B.z) !== room.id) continue;
            lane = { room, A, B, barrel: at(length / 2, 0.6), length, width };
        }
        expect(lane, "no wide straight corridor").toBeTruthy();
        // the barrel: a runtime collider like barrels.js adds (1 × 1 m), 0.6 m off the middle of the corridor
        const barrel = { id: "barrel-test", type: "barrel", minX: lane.barrel.x - 0.5, maxX: lane.barrel.x + 0.5, minZ: lane.barrel.z - 0.5, maxZ: lane.barrel.z + 0.5 };
        collision.addDynamic(barrel);
        teleport(manager, boss, lane.A.x, lane.A.z);
        place(lane.B);
        fight.tick(0.1);
        expect(manager._barrierBoxes).toContain(barrel);
        expect(manager.losGrid.thickClear(lane.A.x, lane.A.z, lane.B.x, lane.B.z, r)).toBe(false);
        let reached = null;
        let frame = 0;
        let pressed = 0; // frames pressing against the barrel without getting on
        let longest = 0;
        fight.tick(12, () => {
            frame += 1;
            const d = Math.hypot(boss.group.position.x - player.camera.position.x, boss.group.position.z - player.camera.position.z);
            if (reached === null && d <= 3) reached = frame / 60;
            pressed = reached === null && boss.speed < 0.3 && !boss.attack ? pressed + 1 : 0;
            longest = Math.max(longest, pressed);
            expect(fight.insideCollider(boss)).toBe(false);
        });
        // before: the leg was planned on the walk grid alone, through the barrel; the boss pressed against it
        // (0.02 m/s) and did not get past in 25 s
        expect(reached, `the boss did not get past the barrel in ${lane.room.id}`).not.toBeNull();
        expect(reached).toBeLessThan(1.6 * (lane.length / boss.locoProfile.run) + 4);
        expect(longest / 60).toBeLessThan(1.5);
        // the barrel blows up: it is no barrier any more
        collision.removeDynamic(barrel);
        fight.tick(0.1);
        expect(manager._barrierBoxes).not.toContain(barrel);
        manager.dispose();
    }, 60_000);

    it.each([6, 7])("S%i sealed arena: the player by the locked doors and in the corners is attacked everywhere", async (level) => {
        const fight = await bossFight(level);
        const { manager, world, bosses, arena, pick, place, player } = fight;
        const doors = world.doors.filter((door) => door.a === arena.id || door.b === arena.id);
        startFight(fight);
        doors.forEach((door) => expect(world.worldHooks.doors.setLocked(door.id, true)).toBe(true));
        fight.tick(0.1);
        expect(manager._lockBoxes.length).toBe(doors.length);
        // every runtime collider is a barrier of the local planner: the locked leaves among them
        expect(manager.gridPath.barriers).toBeGreaterThanOrEqual(doors.length);
        expect(manager._barrierBoxes.filter((box) => box.type === "door-locked").length).toBe(doors.length);
        const b = arena.bounds;
        const inArena = (p) => world.collision.roomAt(p.x, p.z) === arena.id;
        const spots = [
            pick(b.maxX - 0.8, b.maxZ - 0.8), pick(b.minX + 0.8, b.maxZ - 0.8), pick(b.maxX - 0.8, b.minZ + 0.8), pick(b.minX + 0.8, b.minZ + 0.8),
            pick(b.minX + 0.8, arena.center.z), pick(b.maxX - 0.8, arena.center.z),
        ];
        doors.forEach((door) => {
            const dx = Math.abs(door.x - arena.center.x) > Math.abs(door.z - arena.center.z) ? Math.sign(door.x - arena.center.x) : 0;
            const dz = dx ? 0 : Math.sign(door.z - arena.center.z);
            spots.push(pick(door.x - dx * 1.4, door.z - dz * 1.4));
            spots.push(pick(door.x - dx * 1.2 + (dx ? 0 : 3), door.z - dz * 1.2 + (dx ? 3 : 0)));
        });
        const failed = [];
        for (const spot of spots.filter(inArena)) {
            place(spot);
            let attacks = 0;
            const was = new Map();
            fight.tick(20, () => {
                bosses.forEach((boss) => {
                    if (boss.attack && !was.get(boss.id)) attacks += 1;
                    was.set(boss.id, Boolean(boss.attack));
                    // nobody walks through a locked leaf
                    expect(world.collision.roomAt(boss.group.position.x, boss.group.position.z) ?? arena.id).toBe(arena.id);
                });
            });
            if (attacks === 0) {
                const d = Math.min(...bosses.map((boss) => Math.hypot(boss.group.position.x - player.camera.position.x, boss.group.position.z - player.camera.position.z)));
                failed.push(`(${spot.x.toFixed(1)}, ${spot.z.toFixed(1)}): nearest boss ${d.toFixed(1)} m`);
            }
        }
        // before: S6 the corner between two locked doors (three alphas 6–7 m away), S7 the west wall
        expect(failed, failed.join("; ")).toEqual([]);
        manager.dispose();
    }, 90_000);
});

describe("AI-2, second pass: shooters at close quarters, locked doors", () => {
    it("a spitter with its back in a corner and the player 2.3 m in front of it spits (it used to wait for a range it could not get)", async () => {
        const runtime = await createRuntime(5, { spawn: false });
        const { manager, world, player } = runtime;
        const collision = world.collision;
        const radius = manager._typeRadius("spitter");
        const r = radius * MOVE_RADIUS_RATIO;
        const spit = ENEMY_ATTACKS.spit;
        // a room corner with both walls at the spitter's back and open floor on the diagonal
        let corner = null;
        for (const room of world.rooms) {
            if (corner || (room.zone ?? room.kind) !== "room" || room.id === world.bossRoomId || room.id === world.startRoomId) continue;
            const b = room.bounds;
            for (const [sx, sz] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
                const cx = sx > 0 ? b.minX : b.maxX;
                const cz = sz > 0 ? b.minZ : b.maxZ;
                const S = { x: cx + sx * (r + 0.08), z: cz + sz * (r + 0.08) };
                const P = { x: S.x + sx * 1.6, z: S.z + sz * 1.6 };
                if (!collision.isWalkable(S.x, S.z) || collision.isBlocked(S.x, S.z, r) || !collision.isWalkable(P.x, P.z) || collision.isBlocked(P.x, P.z, 0.5)) continue;
                // walls right behind it on both axes, nothing else around
                if (!collision.isBlocked(S.x - sx * 0.2, S.z, r) || !collision.isBlocked(S.x, S.z - sz * 0.2, r)) continue;
                if (!manager._sightClear(S.x, 1, S.z, P.x, 1.5, P.z)) continue;
                corner = { S, P };
                break;
            }
        }
        expect(corner).toBeTruthy();
        const { S, P } = corner;
        expect(Math.hypot(S.x - P.x, S.z - P.z)).toBeLessThan(spit.minRange);
        player.camera.position.x = P.x;
        player.camera.position.z = P.z;
        const spitter = manager.spawn("spitter", new THREE.Vector3(S.x, 0, S.z), false, { calmMode: "idle", heading: Math.atan2(P.x - S.x, P.z - S.z) });
        manager.graceRemaining = 0;
        let windupAt = null;
        let frame = 0;
        let acid = 0;
        runtime.tick(6, () => {
            frame += 1;
            if (!spitter.dead) manager.debugProvoke(spitter);
            if (windupAt === null && spitter.attack?.id === "spit") windupAt = frame / 60;
            acid = Math.max(acid, manager.acidProjectiles.length);
        });
        expect(windupAt, "the spitter never attacked").not.toBeNull();
        expect(windupAt).toBeLessThan(3);
        expect(acid).toBeGreaterThan(0);
        manager.dispose();
    });

    it.each([5, 9])("S%i: a spitter that comes round a prop onto the player attacks within seconds, it never stands in ENGAGE", async (level) => {
        const runtime = await createRuntime(level, { spawn: false });
        const { manager, player } = runtime;
        const spots = [...shelfSpots(runtime, 3), ...cornerSpots(runtime, "spitter", 6)];
        expect(spots.length).toBeGreaterThanOrEqual(4);
        const slow = [];
        for (const spot of spots) {
            player.camera.position.x = spot.B.x;
            player.camera.position.z = spot.B.z;
            const spitter = manager.spawn("spitter", new THREE.Vector3(spot.A.x, 0, spot.A.z), false, {
                calmMode: "idle",
                heading: Math.atan2(spot.A.x - spot.B.x, spot.A.z - spot.B.z),
            });
            manager.graceRemaining = 0;
            let attackAt = null;
            let frame = 0;
            let idle = 0; // frames in ENGAGE in a row without moving and without an attack
            let longest = 0;
            runtime.tick(30, () => {
                frame += 1;
                if (attackAt === null && spitter.attack) attackAt = frame / 60;
                const waiting = spitter.aiSub === "engage" && !spitter.attack && spitter.speed < 0.15 && !(spitter.timers.attack > 0);
                idle = waiting ? idle + 1 : 0;
                longest = Math.max(longest, idle);
            });
            // before: 6 of 28 such spitters never attacked in 30 s, 4 stood 11.6–17.2 s in ENGAGE under 2.4 m
            if (attackAt === null || attackAt > 20 || longest / 60 > 4) {
                slow.push(`${spot.room.id} ${spot.prop.type}: attack ${attackAt === null ? "never" : `${attackAt.toFixed(1)} s`}, stood ${(longest / 60).toFixed(1)} s`);
            }
            spitter.hp = 0;
            spitter.dead = true;
            spitter.silentDeath = true;
            runtime.tick(0.2);
            manager.acidProjectiles.length = 0;
        }
        expect(slow, slow.join("; ")).toEqual([]);
        manager.dispose();
    }, 60_000);

    it.each([[3, "hunter"], [5, "crawler"], [9, "hunter"]])("S%i %s: seeing the player over a low prop it walks round and attacks, it does not push into the prop", async (level, type) => {
        const runtime = await createRuntime(level, { spawn: false });
        const { manager, world, player } = runtime;
        const collision = world.collision;
        const body = manager._typeRadius(type);
        const r = body * MOVE_RADIUS_RATIO;
        const free = (x, z, radius) => collision.isWalkable(x, z) && !collision.isBlocked(x, z, radius);
        // low props (beds, tables, crates): A and B across the short side, sight over the prop, no straight walk
        const cases = [];
        const rooms = new Set();
        for (const c of collision.colliders) {
            if (cases.length >= 3) break;
            if (c.type === "wall" || String(c.type).startsWith("door")) continue;
            const w = c.maxX - c.minX;
            const d = c.maxZ - c.minZ;
            if (Math.max(w, d) < 1.6) continue; // something to walk round, not a pole
            const axis = w >= d ? { x: 0, z: 1, half: d / 2 } : { x: 1, z: 0, half: w / 2 };
            for (const side of [1, -1]) {
                const A = { x: c.cx + axis.x * side * (axis.half + body + 0.35), z: c.cz + axis.z * side * (axis.half + body + 0.35) };
                const B = { x: c.cx - axis.x * side * (axis.half + 1.3), z: c.cz - axis.z * side * (axis.half + 1.3) };
                const roomId = collision.roomAt(A.x, A.z);
                if (!roomId || roomId !== collision.roomAt(B.x, B.z) || rooms.has(roomId) || roomId === world.bossRoomId || roomId === world.startRoomId) continue;
                if (!free(A.x, A.z, body) || !free(B.x, B.z, 0.6)) continue;
                if (!manager._sightClear(A.x, body * 0.72 + 0.4, A.z, B.x, 1.5, B.z)) continue; // it must see over
                if (manager.losGrid.thickClear(A.x, A.z, B.x, B.z, r)) continue;
                manager._exactR = r;
                manager._exact.key = Math.round(r * 1000) + (collision.version ?? 0) * 100000;
                if (manager.gridPath.find(A.x, A.z, B.x, B.z, r, manager._exact) === 0) continue;
                rooms.add(roomId);
                cases.push({ A, B, prop: c.type, roomId, straight: Math.hypot(A.x - B.x, A.z - B.z) });
                break;
            }
        }
        expect(cases.length, "no low prop with a free spot on both sides").toBeGreaterThan(0);
        const slow = [];
        for (const item of cases) {
            player.camera.position.x = item.B.x;
            player.camera.position.z = item.B.z;
            const agent = manager.spawn(type, new THREE.Vector3(item.A.x, 0, item.A.z), false, { calmMode: "idle", heading: Math.atan2(item.B.x - item.A.x, item.B.z - item.A.z) });
            manager.graceRemaining = 0;
            let attackAt = null;
            let frame = 0;
            let pressing = 0;
            let longest = 0;
            runtime.tick(15, () => {
                frame += 1;
                if (frame <= 30) manager.debugProvoke(agent); // it has seen the player
                if (attackAt === null && agent.attack) attackAt = frame / 60;
                const wants = attackAt === null && (agent.aiSub === "engage" || agent.aiSub === "chase") && agent.intent.move !== "none";
                pressing = wants && agent.speed < 0.15 ? pressing + 1 : 0;
                longest = Math.max(longest, pressing);
                expect(runtime.insideCollider(agent)).toBe(false);
            });
            // before: 2.7 m from the player it saw, the hunter pushed into the bunk for 20 s (the wall feelers
            // cancelled the push, so the block detection never fired)
            if (attackAt === null || attackAt > 8 || longest / 60 > 1.5) {
                slow.push(`${item.roomId} ${item.prop} (${item.straight.toFixed(1)} m): attack ${attackAt === null ? "never" : `${attackAt.toFixed(1)} s`}, pushed ${(longest / 60).toFixed(1)} s`);
            }
            agent.hp = 0;
            agent.dead = true;
            agent.silentDeath = true;
            runtime.tick(0.2);
        }
        expect(slow, slow.join("; ")).toEqual([]);
        manager.dispose();
    }, 60_000);

    it("a creature standing in the passage of a door that locks steps out of the leaf and is not pinned", async () => {
        const runtime = await createRuntime(1, { spawn: false, perception: false });
        const { manager, world } = runtime;
        const collision = world.collision;
        const arena = world.rooms.find((room) => room.id === world.bossRoomId);
        const door = world.doors.find((item) => (item.a === arena.id || item.b === arena.id) && item.rect);
        expect(door).toBeTruthy();
        const radius = manager._typeRadius("crawler") * MOVE_RADIUS_RATIO;
        // in the passage, off its middle
        const along = door.axis === "x" ? { x: 0.3, z: 0 } : { x: 0, z: 0.3 };
        const spot = { x: door.x + along.x, z: door.z + along.z };
        expect(collision.isBlocked(spot.x, spot.z, radius)).toBe(false);
        const crawler = manager.spawn("crawler", new THREE.Vector3(spot.x, 0, spot.z), false, { calmMode: "idle" });
        runtime.tick(0.2);
        const before = manager.stats.unpinned;
        expect(world.worldHooks.doors.setLocked(door.id, true)).toBe(true);
        expect(collision.isBlocked(crawler.group.position.x, crawler.group.position.z, radius)).toBe(true); // caught in the leaf's box
        runtime.tick(0.1);
        // before: _unpin did not know the leaf (not in the walk grid) and the creature stood there until the door unlocked
        expect(manager.stats.unpinned).toBe(before + 1);
        const p = crawler.group.position;
        expect(collision.isBlocked(p.x, p.z, radius)).toBe(false);
        expect(Math.hypot(p.x - spot.x, p.z - spot.z)).toBeLessThan(2.6);
        const out = collision.moveCircle(p.x, p.z, 0.05, 0.05, radius, { x: 0, z: 0 });
        expect(Math.hypot(out.x - p.x, out.z - p.z)).toBeGreaterThan(0);
        manager.dispose();
    });
});
