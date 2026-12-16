// [C] ENGAGE phases of every enemy type (doc 03, 8.6, 10, 12.2; step C3): the v7 runtime
// in Node on a legacy sector, one provoked enemy in front of a fake player. Each type
// telegraphs its attack (windup ≥ 0.25 s except the swarm), damages only in the active
// phase and only within reach and arc, and runs its own behaviour (pounce, ballistic spit
// and puddle, swarm bites, shriek alarm, ram charge and wall stun, eel hit and run, dimmer
// flash, the ceiling stalker's cycle and floor slash, boss strikes and salvos).
import * as THREE from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AI_EVENTS, ENEMY_ATTACKS, ENEMY_TYPES } from "../../app/static/js/config.js";
import { ATTACK_EVENT, attackReadyFor, beginAttack, flashStrength, resolveAttack, stepAttack, strikeConnects } from "../../app/static/js/ai/attacks.js";
import { combatDefinition } from "../../app/static/js/ai/runtime/enemy-agent.js";
import { FAMILY_HANDLERS } from "../../app/static/js/ai/types/index.js";
import { pickBackOff } from "../../app/static/js/ai/types/common.js";
import { BRAIN } from "../../app/static/js/ai/behavior-defaults.js";
import { createRuntime, installDomStub, removeDomStub } from "./ai-runtime-helpers.js";

beforeAll(() => installDomStub());
afterAll(() => removeDomStub());

const DT = 1 / 60;

/** A walkable, collider-free point `distance` m from (x, z) with a clear line of sight. */
function spotAt(runtime, x, z, distance, radius = 0.8, { from = 0 } = {}) {
    const { world, manager } = runtime;
    for (let step = 0; step < 72; step += 1) {
        const angle = from + (step / 72) * Math.PI * 2;
        const px = x + Math.sin(angle) * distance;
        const pz = z + Math.cos(angle) * distance;
        if (!world.collision.isWalkable(px, pz) || world.collision.isBlocked(px, pz, radius)) continue;
        if (!manager.losGrid.thickClear(px, pz, x, z, radius * 0.75)) continue;
        if (manager.losGrid.losSegment2_5D(px, 1.2, pz, x, 1.5, z, 0)) return { x: px, z: pz };
    }
    return null;
}

/** A big open spot: the player position with a clear circle of `clear` m around it. */
function openSpot(runtime, clear = 8) {
    const { world, manager } = runtime;
    const graph = manager.graph;
    let best = null;
    for (let v = 0; v < graph.N; v += 1) {
        const x = graph.x[v];
        const z = graph.z[v];
        if (world.collision.isBlocked(x, z, 1.2)) continue;
        let ok = 0;
        for (let k = 0; k < 12; k += 1) {
            const a = (k / 12) * Math.PI * 2;
            if (manager.losGrid.thickClear(x, z, x + Math.sin(a) * clear, z + Math.cos(a) * clear, 0.9)) ok += 1;
        }
        if (!best || ok > best.ok) best = { x, z, ok };
    }
    return best;
}

function placePlayer(runtime, x, z) {
    runtime.player.camera.position.set(x, 1.7, z);
}

/**
 * Spawns `type` at `spot` facing the player, keeps it provoked and records the attack
 * phases and the damage per frame for `seconds`. options.each(frame, t) runs per frame.
 */
function engage(runtime, type, spot, { seconds = 4, elite = false, each = null, provoke = true } = {}) {
    const { manager, player } = runtime;
    const target = player.camera.position;
    const heading = Math.atan2(target.x - spot.x, target.z - spot.z);
    const agent = manager.spawn(type, new THREE.Vector3(spot.x, 0, spot.z), elite, { heading, calmMode: "idle" });
    expect(agent, `${type} spawned`).toBeTruthy();
    manager.graceRemaining = 0;
    const log = { phases: [], damage: [], agent };
    let lastPhase = "";
    let lastDamage = player.damaged;
    let t = 0;
    for (let frame = 0; frame < Math.round(seconds * 60); frame += 1) {
        if (provoke && !agent.dead) manager.debugProvoke(agent);
        runtime.tick(DT);
        t += DT;
        const phase = agent.attack ? `${agent.attack.id}:${agent.attack.phase}` : "";
        if (phase !== lastPhase) {
            log.phases.push({ phase, t });
            lastPhase = phase;
        }
        if (player.damaged !== lastDamage) {
            log.damage.push({ amount: player.damaged - lastDamage, t, phase: lastPhase });
            lastDamage = player.damaged;
        }
        each?.(frame, t, agent);
        if (agent.dead) break;
    }
    return log;
}

/** Seconds from the windup start of `id` to the next phase change. */
function windupSeconds(log, id) {
    const start = log.phases.findIndex((entry) => entry.phase === `${id}:windup`);
    if (start < 0 || start + 1 >= log.phases.length) return null;
    return log.phases[start + 1].t - log.phases[start].t;
}

async function arena(level = 9, clear = 9) {
    const runtime = await createRuntime(level, { spawn: false });
    const spot = openSpot(runtime, clear);
    placePlayer(runtime, spot.x, spot.z);
    runtime.manager._trackPlayer(runtime.player, 0);
    return runtime;
}

describe("ranged back-off (ai/types/common.js, hotfix AI-2)", () => {
    // the shooter at the origin facing the player 2 m away on +z; angles of the picked spot from "straight back" (−z)
    const make = (id = 0) => ({ id, radius: 0.85, heading: 0, pos: { x: 0, z: 0 }, brain: { backX: 0, backZ: 0, backUntil: -Infinity, backOk: true } });
    const ctxOf = (clear, sees = null) => ({
        now: 10,
        player: { x: 0, z: 2 },
        thickClear: (ax, az, bx, bz) => clear(bx, bz),
        ...(sees ? { sightFrom: (agent, x, z) => sees(x, z) } : {}),
    });
    const offBack = (b) => (Math.atan2(b.backX, -b.backZ) * 180) / Math.PI;

    it("open floor: a step away from the player, a little to the side (the old sidestep)", () => {
        const agent = make();
        expect(pickBackOff(agent, ctxOf(() => true), 2)).toBe(true);
        const b = agent.brain;
        expect(Math.hypot(b.backX, b.backZ)).toBeCloseTo(BRAIN.backOffStep, 5);
        expect(Math.abs(offBack(b))).toBeCloseTo(22, 0);
        // farther from the player than now
        expect(Math.hypot(b.backX, b.backZ - 2)).toBeGreaterThan(2 + 2);
        // the odd agent steps to the other side
        const other = make(1);
        pickBackOff(other, ctxOf(() => true), 2);
        expect(Math.sign(other.brain.backX)).toBe(-Math.sign(b.backX));
    });

    it("a shelf behind it: the first direction it can walk, never into the shelf", () => {
        const agent = make();
        // everything behind z < −0.8 is a shelf: only the sideways steps are free
        expect(pickBackOff(agent, ctxOf((x, z) => z > -0.8), 2)).toBe(true);
        const b = agent.brain;
        expect(b.backZ).toBeGreaterThan(-0.8);
        expect(Math.abs(offBack(b))).toBeGreaterThan(60);
        expect(Math.hypot(b.backX, b.backZ - 2)).toBeGreaterThan(2);
    });

    it("prefers a spot it still sees the player from; without one any walkable spot", () => {
        const agent = make();
        // only the spots on the −x side keep the player in sight
        expect(pickBackOff(agent, ctxOf(() => true, (x) => x < 0), 2)).toBe(true);
        expect(agent.brain.backX).toBeLessThan(0);
        const blind = make();
        expect(pickBackOff(blind, ctxOf(() => true, () => false), 2)).toBe(true);
        expect(Math.abs(offBack(blind.brain))).toBeCloseTo(22, 0);
    });

    it("cornered: no direction is free; the answer is kept for backOffHold s", () => {
        const agent = make();
        let asked = 0;
        const ctx = ctxOf(() => {
            asked += 1;
            return false;
        });
        expect(pickBackOff(agent, ctx, 2)).toBe(false);
        expect(asked).toBe(12); // six directions, two step lengths
        expect(pickBackOff(agent, ctx, 2)).toBe(false);
        expect(asked).toBe(12);
        ctx.now += BRAIN.backOffHold + 0.01;
        expect(pickBackOff(agent, ctx, 2)).toBe(false);
        expect(asked).toBe(24);
    });

    it("the player inside the body: straight back from where it faces", () => {
        const agent = make();
        agent.heading = Math.PI / 2; // facing +x
        const ctx = ctxOf(() => true);
        ctx.player = { x: 0.05, z: 0 };
        expect(pickBackOff(agent, ctx, 0.05)).toBe(true);
        expect(agent.brain.backX).toBeLessThan(-2);
    });
});

describe("attack phases (ai/attacks.js)", () => {
    it("every attack with damage telegraphs ≥ 0.25 s (except the swarm) and every type has its attacks", () => {
        Object.entries(ENEMY_ATTACKS).forEach(([id, def]) => {
            if (def.kind === "swarm") return;
            if (def.damage === null || def.damage > 0) expect(def.windup, id).toBeGreaterThanOrEqual(0.25);
        });
        Object.keys(ENEMY_TYPES).forEach((type) => {
            const definition = combatDefinition(type);
            expect(definition.attacks?.length, type).toBeGreaterThan(0);
            definition.attacks.forEach((id) => expect(ENEMY_ATTACKS[id], `${type}: ${id}`).toBeTruthy());
            expect(FAMILY_HANDLERS[definition.family]?.engage, `${type}: ENGAGE of ${definition.family}`).toBeTruthy();
        });
    });

    it("windup → active (strike moments) → recovery → done; cooldowns from the windup start", () => {
        const def = resolveAttack("double-slash", combatDefinition("hunter"));
        const agent = { pos: { x: 0, z: 0 }, timers: { attack: 0 }, cooldowns: {}, attack: null };
        expect(attackReadyFor(agent, def, 0)).toBe(true);
        beginAttack(agent, def, 0);
        expect(agent.attack.phase).toBe("windup");
        expect(attackReadyFor(agent, def, 0)).toBe(false);
        const events = [];
        for (let t = 0; t < 2 && agent.attack; t += DT) events.push(stepAttack(agent, DT));
        const hits = events.filter((flags) => flags & ATTACK_EVENT.HIT).length;
        expect(hits).toBe(2); // 2 × 8 damage, 0.08 s apart
        expect(events.some((flags) => flags & ATTACK_EVENT.ACTIVE)).toBe(true);
        expect(events.at(-1) & ATTACK_EVENT.DONE).toBeTruthy();
        expect(agent.timers.attack).toBeCloseTo(def.cooldown, 9);
        // own cooldown (pounce): blocks only itself for 6 s
        const pounce = resolveAttack("pounce", combatDefinition("hunter"));
        beginAttack(agent, pounce, 10);
        agent.attack = null;
        expect(agent.cooldowns.pounce).toBeCloseTo(16, 9);
        expect(attackReadyFor(agent, pounce, 15)).toBe(false);
        expect(attackReadyFor(agent, pounce, 16.01)).toBe(true);
    });

    it("strikes connect only within reach and arc; the flash strength follows gaze and distance", () => {
        expect(strikeConnects(0, 0, 0, 0, 1.4, 1.5, 50)).toBe(true);
        expect(strikeConnects(0, 0, 0, 0, 1.6, 1.5, 50)).toBe(false);
        expect(strikeConnects(0, 0, 0, 1.2, 0.3, 1.5, 50)).toBe(false); // beside: a sidestep
        const flash = ENEMY_ATTACKS.flash;
        expect(flashStrength(flash, 3, 1)).toBeCloseTo(0.75, 9);
        expect(flashStrength(flash, 3, 0)).toBeCloseTo(0.3, 9);
        expect(flashStrength(flash, 13, 1)).toBe(0);
    });
});

describe("ENGAGE of every type (runtime, doc 03 10 and 12.2)", () => {
    it("crawler: bite windup 0.25 s, 8 damage in the active phase only; a sidestep beats it", async () => {
        const runtime = await arena();
        const { player } = runtime;
        const target = player.camera.position;
        const spot = spotAt(runtime, target.x, target.z, 3);
        const log = engage(runtime, "crawler", spot, { seconds: 3 });
        expect(windupSeconds(log, "bite")).toBeGreaterThanOrEqual(0.25 - 1e-6);
        expect(log.damage.length).toBeGreaterThan(0);
        log.damage.forEach((hit) => {
            expect(hit.amount).toBe(8);
            expect(hit.phase).toMatch(/^bite:(windup|active)$/); // the frame the windup turned active
        });
        // sidestep: when the windup starts the player steps 2.5 m to the side
        const crawler = log.agent;
        crawler.attack = null;
        crawler.timers.attack = 0;
        crawler.cooldowns = {};
        const before = player.damaged;
        let dodged = false;
        for (let frame = 0; frame < 120; frame += 1) {
            runtime.manager.debugProvoke(crawler);
            runtime.tick(DT);
            if (crawler.attack?.phase === "windup" && !dodged) {
                dodged = true;
                const side = { x: Math.cos(crawler.heading), z: -Math.sin(crawler.heading) };
                placePlayer(runtime, target.x + side.x * 2.5, target.z + side.z * 2.5);
            }
            if (dodged && !crawler.attack) break;
        }
        expect(dodged).toBe(true);
        expect(player.damaged).toBe(before);
        runtime.manager.dispose();
    });

    it("hunter: pounce from 4–6 m (windup 0.45 s, flight, 18 damage) and the double slash (2 × 8)", async () => {
        const runtime = await arena();
        const target = runtime.player.camera.position;
        const spot = spotAt(runtime, target.x, target.z, 5.2);
        const log = engage(runtime, "hunter", spot, { seconds: 5 });
        expect(windupSeconds(log, "pounce")).toBeGreaterThanOrEqual(0.45 - 1e-6);
        const pounceHit = log.damage.find((hit) => hit.amount === 18);
        expect(pounceHit, JSON.stringify(log.damage)).toBeTruthy();
        expect(log.phases.some((entry) => entry.phase === "double-slash:windup")).toBe(true);
        expect(log.damage.filter((hit) => hit.amount === 8).length).toBeGreaterThanOrEqual(2);
        runtime.manager.dispose();
    });

    it("spitter: spit windup 0.6 s, a ballistic glob (12 on a direct hit) and an acid puddle (5/s)", async () => {
        const runtime = await arena(9, 12);
        const target = runtime.player.camera.position;
        const spot = spotAt(runtime, target.x, target.z, 10, 1.0);
        let acidSeen = 0;
        let maxY = 0;
        const log = engage(runtime, "spitter", spot, {
            seconds: 4,
            each: () => {
                runtime.manager.acidProjectiles.forEach((acid) => {
                    acidSeen += 1;
                    maxY = Math.max(maxY, acid.mesh.position.y);
                });
            },
        });
        expect(windupSeconds(log, "spit")).toBeGreaterThanOrEqual(0.6 - 1e-6);
        expect(acidSeen).toBeGreaterThan(0);
        expect(maxY).toBeGreaterThan(1.4); // a lob, not a straight shot
        expect(log.damage.some((hit) => hit.amount === 12)).toBe(true);
        expect(runtime.manager.combat.stats.puddles).toBeGreaterThan(0);
        expect(log.damage.some((hit) => hit.amount > 0 && hit.amount < 12)).toBe(true); // puddle burn
        runtime.manager.dispose();
    });

    it("swarm: members surround the player and bite 2 at a time without a windup (≤ 6 biters)", async () => {
        const runtime = await arena();
        const target = runtime.player.camera.position;
        const spot = spotAt(runtime, target.x, target.z, 3, 0.6);
        let maxBiters = 0;
        const log = engage(runtime, "swarm", spot, { seconds: 4, each: (frame, t, agent) => { maxBiters = Math.max(maxBiters, agent.swarm.biting); } });
        expect(log.phases.filter((entry) => entry.phase)).toEqual([]); // no telegraphed attack
        expect(log.damage.length).toBeGreaterThan(0);
        log.damage.forEach((hit) => expect(hit.amount % 2).toBe(0));
        expect(maxBiters).toBeGreaterThan(0);
        expect(maxBiters).toBeLessThanOrEqual(6);
        // one projectile kills one mite; burning trims the members with the HP
        const agent = log.agent;
        const before = agent.swarm.aliveCount;
        runtime.manager.damageEnemy(agent, 8 * 3, "barrel");
        runtime.tick(DT);
        expect(agent.swarm.aliveCount).toBe(before - 3);
        runtime.manager.dispose();
    });

    it("shrieker: never moves, winds up 1.2 s, then shrieks (signal with the exact position, enemy:alarm)", async () => {
        const runtime = await arena();
        const target = runtime.player.camera.position;
        const alarms = [];
        runtime.ctx.bus.on(AI_EVENTS.alarm, (event) => alarms.push({ ...event }));
        const spot = spotAt(runtime, target.x, target.z, 8, 0.5);
        // a crawler around the corner that cannot see the player hears the alarm
        const listenerSpot = spotAt(runtime, spot.x, spot.z, 6, 0.8, { from: 1 });
        const listener = runtime.manager.spawn("crawler", new THREE.Vector3(listenerSpot.x, 0, listenerSpot.z), false, { calmMode: "idle" });
        runtime.manager.setPerceptionEnabled(true);
        const log = engage(runtime, "shrieker", spot, { seconds: 2.5 });
        const shrieker = log.agent;
        expect(windupSeconds(log, "shriek")).toBeGreaterThanOrEqual(1.2 - 1e-6);
        expect(alarms.length).toBe(1);
        expect(alarms[0].wounded).toBe(false);
        expect(runtime.player.damaged).toBe(0);
        expect(Math.hypot(shrieker.group.position.x - shrieker.spawnX, shrieker.group.position.z - shrieker.spawnZ)).toBeLessThan(1e-6);
        expect(listener.memory.lkp.valid || listener.memory.heard.valid).toBe(true);
        expect(listener.awareness).toBeGreaterThanOrEqual(0.65);
        // a hit that does not kill it: an immediate, half-range shriek
        runtime.tick(3);
        runtime.manager.damageEnemy(shrieker, 5, "pulse");
        expect(alarms.at(-1).wounded).toBe(true);
        runtime.manager.dispose();
    });

    it("ram: stomp up close (windup 0.5 s, 18) and the charge (windup 0.9 s, 30 + impulse)", async () => {
        const runtime = await arena(9, 14);
        const target = runtime.player.camera.position;
        const impulses = [];
        runtime.ctx.bus.on(AI_EVENTS.impulse, (event) => impulses.push({ ...event }));
        const close = spotAt(runtime, target.x, target.z, 1.9, 1.2);
        const stomp = engage(runtime, "ram", close, { seconds: 2.5 });
        expect(windupSeconds(stomp, "stomp")).toBeGreaterThanOrEqual(0.5 - 1e-6);
        expect(stomp.damage[0]?.amount).toBe(18);
        stomp.agent.hp = 0;
        stomp.agent.dead = true;
        runtime.tick(DT);
        const far = spotAt(runtime, target.x, target.z, 9, 1.2);
        let maxSpeed = 0;
        const charge = engage(runtime, "ram", far, { seconds: 4, each: (frame, t, agent) => { if (agent.attack?.id === "charge") maxSpeed = Math.max(maxSpeed, agent.speed); } });
        expect(windupSeconds(charge, "charge")).toBeGreaterThanOrEqual(0.9 - 1e-6);
        expect(charge.damage.find((hit) => hit.amount === 30), JSON.stringify(charge.damage)).toBeTruthy();
        expect(maxSpeed).toBeGreaterThan(8);
        expect(maxSpeed).toBeLessThanOrEqual(11 + 1e-6);
        expect(impulses.length).toBeGreaterThan(0);
        runtime.manager.dispose();
    });

    it("ram: a charge into a wall stuns it for 1.8 s and it takes × 2 damage meanwhile", async () => {
        const runtime = await arena(9, 14);
        const { manager, player } = runtime;
        const target = player.camera.position;
        const far = spotAt(runtime, target.x, target.z, 9, 1.2);
        const agent = manager.spawn("ram", new THREE.Vector3(far.x, 0, far.z), false, { heading: Math.atan2(target.x - far.x, target.z - far.z) });
        manager.graceRemaining = 0;
        // windup done, the player vanishes behind the ram: it charges on into whatever is ahead
        let stunned = false;
        for (let frame = 0; frame < 600 && !stunned; frame += 1) {
            if (!agent.attack) manager.debugProvoke(agent);
            if (agent.attack?.id === "charge" && agent.attack.phase === "active") placePlayer(runtime, far.x, far.z);
            runtime.tick(DT);
            stunned = agent.timers.stun > 0 && agent.vulnerableUntil > manager.clock;
        }
        expect(stunned).toBe(true);
        expect(manager.combat.stats.wallImpacts).toBe(1);
        const hp = agent.hp;
        manager.damageEnemy(agent, 10, "pulse");
        expect(hp - agent.hp).toBeCloseTo(20, 6);
        manager.dispose();
    });

    it("eel: lunge windup 0.35 s, 12 damage; after 2 strikes it retreats (hit and run)", async () => {
        const runtime = await arena();
        const target = runtime.player.camera.position;
        const spot = spotAt(runtime, target.x, target.z, 3.5, 0.5);
        let retreated = false;
        const log = engage(runtime, "eel", spot, {
            seconds: 7,
            each: (frame, t, agent) => {
                if (agent.aiSub === "retreat") retreated = true;
            },
        });
        expect(windupSeconds(log, "lunge")).toBeGreaterThanOrEqual(0.35 - 1e-6);
        expect(log.damage.filter((hit) => hit.amount === 12).length).toBeGreaterThanOrEqual(2);
        expect(retreated).toBe(true);
        runtime.manager.dispose();
    });

    it("dimmer: never hurts; winds up 1.2 s and flashes (enemy:flash) when the player is within 6 m, then flees", async () => {
        // F2: on the generated S9 the most open spot is the sealed arena; S3 has an open hall.
        const runtime = await arena(3, 12);
        const target = runtime.player.camera.position;
        const flashes = [];
        runtime.ctx.bus.on(AI_EVENTS.flash, (event) => flashes.push({ ...event }));
        const spot = spotAt(runtime, target.x, target.z, 4.5, 0.8);
        let startDistance = 0;
        let maxDistance = 0;
        const log = engage(runtime, "dimmer", spot, {
            seconds: 5,
            each: (frame, t, agent) => {
                const d = Math.hypot(agent.group.position.x - target.x, agent.group.position.z - target.z);
                if (frame === 0) startDistance = d;
                maxDistance = Math.max(maxDistance, d);
            },
        });
        expect(windupSeconds(log, "flash")).toBeGreaterThanOrEqual(1.2 - 1e-6);
        expect(flashes.length).toBeGreaterThanOrEqual(1);
        expect(flashes[0].strength).toBeGreaterThan(0.3);
        expect(runtime.player.damaged).toBe(0);
        expect(maxDistance).toBeGreaterThan(startDistance + 2);
        runtime.manager.dispose();
    });

    it("dimmer feeding dims its room (lighting.setRoomPower, else the AI's own light model) and death restores it", async () => {
        const runtime = await arena();
        const { manager } = runtime;
        const calls = [];
        manager.ctx.level = { lighting: { setRoomPower: (roomId, power, seconds) => calls.push({ roomId, power, seconds }), getRoomLight: () => 1 } };
        const graph = manager.graph;
        // the brightest room far from the player
        let room = null;
        manager.nav.rooms.forEach((candidate) => {
            if (candidate.baseLight >= 0.6 && (!room || candidate.area > room.area)) room = candidate;
        });
        expect(room).toBeTruthy();
        const node = room.nodeIds?.[0] ?? graph.nearestNode(room.center.x, room.center.z);
        const agent = manager.spawn("dimmer", new THREE.Vector3(graph.x[node], 0, graph.z[node]), false, { calmMode: "idle" });
        manager.setPerceptionEnabled(false);
        runtime.tick(1);
        expect(agent.aiSub).toBe("idle");
        expect(calls.length).toBe(1);
        expect(calls[0].power).toBeCloseTo(0.15, 9);
        expect(manager.combat.roomPower.get(calls[0].roomId)).toBeCloseTo(0.15, 9);
        manager.damageEnemy(agent, 1e6, "pulse");
        manager._removeDeadEnemies(runtime.player);
        expect(calls.at(-1)).toEqual({ roomId: calls[0].roomId, power: 1, seconds: 1 });
        manager.dispose();
    });

    it.each([
        ["CEILING_STALKER", 2.5, 0.9],
        ["motherStalker", 3, 1.3],
    ])("%s: ceiling warning → jump → impact, then the floor slash with a 0.3 s windup", async (type, distance, radius) => {
        const runtime = await arena();
        const { manager, player } = runtime;
        const target = player.camera.position;
        const spot = spotAt(runtime, target.x, target.z, distance, radius) ?? spotAt(runtime, target.x, target.z, distance - 0.5, radius);
        const agent = manager.spawn(type, new THREE.Vector3(spot.x, 0, spot.z));
        manager.graceRemaining = 0;
        agent.stalkerTimer = 0;
        manager.debugProvoke(agent);
        const states = [];
        const damage = [];
        let last = player.damaged;
        for (let frame = 0; frame < 360; frame += 1) {
            runtime.tick(DT);
            if (states.at(-1)?.state !== agent.stalkerState) states.push({ state: agent.stalkerState, t: frame * DT });
            if (player.damaged !== last) {
                damage.push({ amount: player.damaged - last, state: agent.stalkerState, attack: agent.attack?.phase ?? null });
                last = player.damaged;
            }
        }
        const warning = states.findIndex((entry) => entry.state === "warning");
        expect(warning).toBeGreaterThanOrEqual(0);
        expect(states[warning + 1].state).toBe("jump");
        expect(states[warning + 1].t - states[warning].t).toBeGreaterThanOrEqual(0.15 - 1e-6);
        // impact = the legacy ceiling cycle (20 / 28), floor slash = attack "slash" of 12.2 (14)
        expect(damage.some((hit) => hit.amount === agent.definition.impactDamage)).toBe(true);
        const slash = agent.attackDefs.slash;
        expect(slash.windup).toBeGreaterThanOrEqual(0.3 - 1e-6);
        const slashes = damage.filter((hit) => hit.amount === slash.damage);
        expect(slashes.length).toBeGreaterThan(0);
        // the slash lands in its active phase, never during the windup
        expect(slashes.every((hit) => hit.attack !== "windup")).toBe(true);
        manager.dispose();
    });

    it.each(["alpha", "praetorian", "mutant", "queen"])("%s: boss attacks telegraph (strike 0.4 s / salvo 0.6 s)", async (type) => {
        const runtime = await arena(9, 12);
        const target = runtime.player.camera.position;
        const ranged = combatDefinition(type).brain.attackKind === "ranged";
        const spot = spotAt(runtime, target.x, target.z, ranged ? 8 : 3.2, 1.6) ?? spotAt(runtime, target.x, target.z, ranged ? 7 : 2.8, 1.4);
        const id = ranged ? "boss-spit" : "boss-strike";
        let acid = 0;
        const log = engage(runtime, type, spot, { seconds: 4, each: () => { acid = Math.max(acid, runtime.manager.acidProjectiles.length); } });
        expect(windupSeconds(log, id)).toBeGreaterThanOrEqual(ENEMY_ATTACKS[id].windup - 1e-6);
        if (ranged) expect(acid).toBeGreaterThanOrEqual(3); // salvo of 3
        else expect(log.damage[0]?.amount).toBe(ENEMY_TYPES[type].damage);
        runtime.manager.dispose();
    });

    it("burning panic: 30 % of ignited non-bosses break off the windup and flee 1.5 s, then fight on", async () => {
        const runtime = await arena();
        const { manager } = runtime;
        const target = runtime.player.camera.position;
        const spot = spotAt(runtime, target.x, target.z, 3, 0.8);
        let roll = 0.9;
        manager._random = () => roll;
        let panicked = false;
        let fledAt = -1;
        let backAt = -1;
        let windupBroken = false;
        engage(runtime, "hunter", spot, {
            seconds: 4.5,
            provoke: true,
            each: (frame, t, agent) => {
                if (!panicked && agent.attack?.phase === "windup") {
                    expect(manager.combat.onIgnited(agent)).toBe(false); // roll 0.9 ≥ 0.3: no panic
                    roll = 0.1;
                    panicked = manager.combat.onIgnited(agent);
                    windupBroken = agent.attack === null;
                    expect(manager.combat.onIgnited(agent)).toBe(false); // once per panic
                }
                if (panicked && fledAt < 0 && agent.aiSub === "retreat") fledAt = t;
                if (fledAt >= 0 && backAt < 0 && agent.aiSub !== "retreat") backAt = t;
            },
        });
        expect(panicked).toBe(true);
        expect(windupBroken).toBe(true);
        expect(manager.combat.stats.panics).toBe(1);
        expect(fledAt).toBeGreaterThan(0);
        expect(backAt - fledAt).toBeGreaterThan(0.5);
        expect(backAt - fledAt).toBeLessThanOrEqual(1.5 + 0.3);
        const hunter = manager.agents.find((agent) => agent.type === "hunter");
        expect(hunter.brain.retreatedOnce).toBe(false); // the HP retreat stays available
        // bosses, the sessile shrieker and the swarm never panic
        roll = 0;
        for (const type of ["alpha", "shrieker", "swarm"]) {
            const other = manager.spawn(type, new THREE.Vector3(spot.x, 0, spot.z), false);
            expect(manager.combat.onIgnited(other), type).toBe(false);
        }
        manager.dispose();
    });

    it("a stagger interrupts a windup", async () => {
        const runtime = await arena();
        const target = runtime.player.camera.position;
        const spot = spotAt(runtime, target.x, target.z, 3, 0.8);
        let interrupted = false;
        engage(runtime, "hunter", spot, {
            seconds: 1.5,
            each: (frame, t, agent) => {
                if (!interrupted && agent.attack?.phase === "windup") {
                    agent.frameDamage = agent.maxHp * 0.3;
                    runtime.manager._checkStagger(agent, false);
                    runtime.tick(DT);
                    interrupted = agent.attack === null || agent.attack.phase !== "windup";
                }
            },
        });
        expect(interrupted).toBe(true);
        runtime.manager.dispose();
    });
});
