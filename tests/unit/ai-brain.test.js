import { describe, expect, it } from "vitest";
import {
    AI_STATE_VALUES,
    AI_SUBSTATES as S,
    AI_SUBSTATE_VALUES,
    BRAIN,
    GAIT,
    MOVE,
    ROLE,
    VENT,
} from "../../app/static/js/ai/behavior-defaults.js";
import {
    Brain,
    VENT_PHASE,
    beginVentTravel,
    createBrainAgent,
    createBrainProfile,
    createVentTravel,
    hearingScale,
    pickCalmMode,
    publicState,
    rerouteVentTravel,
    seesPlayer,
    selectTransition,
    sightScale,
    stepVentTravel,
} from "../../app/static/js/ai/brain.js";
import { AgentHash } from "../../app/static/js/ai/agent-hash.js";
import { AiSignals, Hearing } from "../../app/static/js/ai/hearing.js";
import { headingTowards } from "../../app/static/js/ai/math.js";
import { PathService } from "../../app/static/js/ai/path-service.js";
import { HEAR_RESULT, applyVision, createSenses, createSightQuery, evaluateSight } from "../../app/static/js/ai/senses.js";
import { SquadBoard, PLAYER_TARGET, TOKEN_KIND } from "../../app/static/js/ai/squad.js";
import { Tactics } from "../../app/static/js/ai/tactics.js";
import { createRng } from "../../app/static/js/core/rng.js";
import { ringStation, roomGrid } from "./ai-station-helpers.js";

// ------------------------------------------------------------------ test world

const GAIT_SPEED = { idle: 0, walk: 1.4, run: 5, sprint: 7.6, strafe: 2, charge: 11 };

function createWorld({ station = roomGrid(3, 3), seed = 1 } = {}) {
    const graph = station.graph;
    const paths = new PathService(graph);
    const tactics = new Tactics(graph, paths);
    const squads = new SquadBoard();
    const signals = new AiSignals();
    const brain = new Brain();
    const transitions = [];
    const alerted = [];
    const player = { x: 0, y: 1.6, z: 0, vx: 0, vz: 0, node: -1, room: -1 };
    const world = {
        station,
        graph,
        paths,
        tactics,
        squads,
        signals,
        brain,
        agents: [],
        transitions,
        alerted,
        seed,
        player,
        ctx: {
            now: 0,
            graph,
            paths,
            tactics,
            squads,
            signals,
            player,
            grace: false,
            perceptionEnabled: true,
            nodeOfAgent: (id) => world.agents[id]?.navNode ?? -1,
            hooks: {
                onStateChange: (agent, from, to) => transitions.push(`${agent.id}:${to}`),
                onAlerted: (agent, cause) => alerted.push(`${agent.id}:${cause}`),
            },
        },
    };
    return world;
}

function setPlayer(world, x, z, vx = 0, vz = 0) {
    const p = world.player;
    p.x = x;
    p.z = z;
    p.vx = vx;
    p.vz = vz;
    p.node = world.graph.nearestNode(x, z);
    p.room = world.graph.room[p.node];
    world.signals.time = world.ctx.now;
}

function spawn(world, { x, z, heading = 0, family = "crawler", hp, calmMode = "idle", squadId, senses, profile, init = true } = {}) {
    const id = world.agents.length;
    const agent = createBrainAgent({
        id,
        x,
        z,
        heading,
        hp: hp ?? 100,
        maxHp: 100,
        family,
        profile: profile ?? createBrainProfile(family),
        senses: senses ?? createSenses({ visionRange: 18, fovDeg: 120, sightGain: 1.6 }),
        rng: createRng(world.seed ^ 0xa11ce).fork(`agent-${id}`),
        roomCount: world.graph.roomCount,
        navNode: world.graph.nearestNode(x, z),
        squadId: squadId ?? -1,
    });
    world.agents.push(agent);
    if (init) world.brain.init(agent, world.ctx, { calmMode });
    return agent;
}

/** Vision with a granted ray: open station, line of sight decided by `los`. */
function look(world, agent, dt, los = true) {
    if (!agent._sight) agent._sight = createSightQuery(agent.senses);
    const q = agent._sight;
    q.ax = agent.pos.x;
    q.az = agent.pos.z;
    q.heading = agent.heading;
    q.headYaw = 0;
    q.px = world.player.x;
    q.pz = world.player.z;
    q.playerSpeed = Math.hypot(world.player.vx, world.player.vz);
    q.roomLight = 1;
    const worth = evaluateSight(q, 0);
    applyVision(agent.perception, q, worth && los, dt, world.ctx.now, { enabled: true, grace: world.ctx.grace });
}

/** Confirmed contact right now (as if a granted ray just saw the player at awareness 1). */
function forceSight(world, agent) {
    const p = agent.perception;
    p.awareness = 1;
    p.losClear = true;
    p.lastVisibility = 0.5;
    p.lastVisionAt = world.ctx.now;
    p.lastSeenAt = world.ctx.now;
    p.lastStimulusAt = world.ctx.now;
}

function moveAgent(world, agent, dt) {
    const intent = agent.intent;
    if (intent.move !== MOVE.NONE && intent.move !== MOVE.VENT && intent.goal.valid) {
        const dx = intent.goal.x - agent.pos.x;
        const dz = intent.goal.z - agent.pos.z;
        const d = Math.hypot(dx, dz);
        const step = Math.min(d, GAIT_SPEED[intent.gait] * intent.speedScale * dt);
        if (d > 1e-6) {
            agent.pos.x += (dx / d) * step;
            agent.pos.z += (dz / d) * step;
            agent.heading = headingTowards(dx, dz);
        }
    }
    if (intent.faceMode === "look" && intent.look.valid) {
        agent.heading = headingTowards(intent.look.x - agent.pos.x, intent.look.z - agent.pos.z);
    }
    agent.navNode = world.graph.nearestNode(agent.pos.x, agent.pos.z);
}

function step(world, dt = 0.05, { vision = true, los = () => true, move = true } = {}) {
    world.ctx.now += dt;
    world.signals.time = world.ctx.now;
    world.paths.beginFrame();
    world.paths.updateFlowFields(dt, world.player.node);
    world.agents.forEach((agent) => {
        if (agent.dead) return;
        if (vision) look(world, agent, dt, los(agent));
        world.brain.tick(agent, world.ctx, dt);
        if (move) moveAgent(world, agent, dt);
    });
    world.paths.process(4);
}

function runUntil(world, predicate, seconds, options) {
    const end = world.ctx.now + seconds;
    while (world.ctx.now < end) {
        step(world, 0.05, options);
        if (predicate()) return true;
    }
    return false;
}

function gunshot(x, z, radius = 14, loudness = 0.6) {
    return { kind: "gunshot", x, z, radius, loudness, isSignal: false, hasExact: false, sourceId: -1, exactX: 0, exactZ: 0, exactNode: -1 };
}

// ------------------------------------------------------------------ transition table, one case per row

describe("transition table (doc 03, 8.3)", () => {
    it("row 1: hp ≤ 0 → dying (public state stays the last one)", () => {
        const world = createWorld();
        setPlayer(world, 0, 0);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "patrol" });
        expect(agent.aiState).toBe("patrol");
        agent.hp = 0;
        step(world);
        expect(agent.aiSub).toBe(S.DYING);
        expect(agent.aiState).toBe("patrol");
        step(world);
        expect(agent.aiSub).toBe(S.DYING);
    });

    it("row 2: stun → stagger keeps the previous public state, then back", () => {
        const world = createWorld();
        setPlayer(world, 21, 30);
        const agent = spawn(world, { x: 21, z: 21 });
        forceSight(world, agent);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.CHASE);
        agent.timers.stun = 0.4;
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.STAGGER);
        expect(agent.aiState).toBe("chase");
        agent.timers.stun = 0;
        forceSight(world, agent);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.CHASE);
    });

    it("row 3: in a vent → vent", () => {
        const world = createWorld();
        setPlayer(world, 0, 0);
        const agent = spawn(world, { x: 21, z: 21 });
        agent.inVent = true;
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.VENT);
        expect(agent.aiState).toBe("vent");
        expect(agent.intent.move).toBe(MOVE.VENT);
    });

    it("row 4: below retreatHpRatio with a retreat target → retreat (only once)", () => {
        const world = createWorld();
        setPlayer(world, 0, 0);
        const agent = spawn(world, { x: 21, z: 0, family: "hunter", hp: 25 });
        forceSight(world, agent);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.RETREAT);
        expect(agent.aiState).toBe("flee");
        expect(agent.brain.retreatedOnce).toBe(true);
        expect(agent.intent.route).not.toBe(null);
        expect(agent.intent.gait).toBe(GAIT.RUN);
    });

    it("row 5: sees + awareness 1 → engage in range with a token", () => {
        const world = createWorld();
        setPlayer(world, 21, 22);
        const agent = spawn(world, { x: 21, z: 21, heading: 0 });
        step(world); // point-blank reveal (≤ 3.5 m in view)
        expect(seesPlayer(agent, world.ctx.now)).toBe(true);
        expect(agent.aiSub).toBe(S.ENGAGE);
        expect(agent.aiState).toBe("attack");
        expect(world.squads.holdsToken(PLAYER_TARGET, agent.id)).toBe(true);
        expect(world.alerted).toContain("0:sight");
    });

    it("row 5: sees + flanker role + a flank route → flank", () => {
        const world = createWorld({ station: ringStation() });
        setPlayer(world, 40, 0);
        const agent = spawn(world, { x: 0, z: 0, family: "hunter" });
        agent.role = ROLE.FLANKER;
        forceSight(world, agent);
        step(world, 0.05, { vision: false, move: false });
        expect(agent.aiSub).toBe(S.FLANK);
        expect(agent.aiState).toBe("chase");
        expect(agent.intent.route).not.toBe(null);
        expect(agent.intent.routeLen).toBeGreaterThan(2);
        const route = Array.from(agent.intent.route.slice(0, agent.intent.routeLen));
        expect(route.some((node) => world.graph.z[node] < -10)).toBe(true); // south corridor
    });

    it("a flanker keeps its route out of sight while the squad still sees the player", () => {
        const world = createWorld({ station: ringStation() });
        setPlayer(world, 40, 0);
        const squad = world.squads.create([0, 1]);
        const flanker = spawn(world, { x: 0, z: 0, family: "hunter", squadId: squad });
        const presser = spawn(world, { x: 30, z: 0, family: "crawler", squadId: squad });
        flanker.role = ROLE.FLANKER;
        forceSight(world, flanker);
        forceSight(world, presser);
        step(world, 0.05, { vision: false, move: false });
        expect(flanker.aiSub).toBe(S.FLANK);
        // The flanker is blind for 8 s (> loseSightSeconds) while the presser keeps the player in view.
        let flankSeconds = 0;
        for (let i = 0; i < 160; i += 1) {
            forceSight(world, presser);
            step(world, 0.05, { los: (agent) => agent === presser });
            expect([S.FLANK, S.CHASE]).toContain(flanker.aiSub);
            if (flanker.aiSub === S.FLANK) flankSeconds += 0.05;
        }
        expect(flankSeconds).toBeGreaterThan(3.5);
        expect(world.squads.target(squad).t).toBeCloseTo(world.ctx.now, 9);
        // Once nobody sees the player, the hunt goes cold: chase → investigate (→ search).
        world.transitions.length = 0;
        expect(runUntil(world, () => world.transitions.includes(`${flanker.id}:investigate`), 6, { los: () => false })).toBe(true);
        expect(world.transitions).not.toContain(`${flanker.id}:suspicious`);
    });

    it("row 5: sees + out of range → chase on the flow field", () => {
        const world = createWorld();
        setPlayer(world, 21, 31);
        const agent = spawn(world, { x: 21, z: 21, heading: 0 });
        expect(runUntil(world, () => agent.aiSub === S.CHASE, 4, { move: false })).toBe(true);
        expect(agent.intent.move).toBe(MOVE.FLOW);
        expect(agent.intent.gait).toBe(GAIT.RUN);
    });

    it("row 6: lost sight < 3 s → chase towards lkp + lkpVel × 1.5 s on the graph", () => {
        const world = createWorld();
        setPlayer(world, 21, 30, 4, 0);
        const agent = spawn(world, { x: 21, z: 21, heading: 0 });
        forceSight(world, agent);
        step(world, 0.05, { vision: false, move: false });
        expect(agent.aiSub).toBe(S.CHASE);
        const lkp = { x: agent.memory.lkp.x, z: agent.memory.lkp.z };
        step(world, 0.05, { los: () => false, move: false });
        expect(agent.aiSub).toBe(S.CHASE);
        expect(agent.intent.move).toBe(MOVE.PATH);
        const predicted = world.graph.nearestNode(lkp.x + 4 * 1.5, lkp.z);
        expect(agent.intent.goalNode).toBe(predicted);
        expect(agent.intent.goal.x).toBe(world.graph.x[predicted]);
    });

    it("row 7: awareness ≥ 0.65 with a heard point → investigate, arrival → search", () => {
        const world = createWorld();
        setPlayer(world, 63, 63);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "idle" });
        world.brain.onHeard(agent, 0.8, gunshot(21, 30), world.ctx);
        expect(agent.perception.awareness).toBeGreaterThanOrEqual(0.65);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.INVESTIGATE);
        expect(agent.aiState).toBe("investigate");
        expect(agent.intent.gait).toBe(GAIT.RUN); // awareness ≥ 0.8
        expect(world.alerted).toContain("0:noise");
        expect(runUntil(world, () => agent.aiSub === S.SEARCH, 15, { vision: false })).toBe(true);
        expect(agent.aiState).toBe("search");
    });

    it("row 8: awareness ≥ 0.30 → suspicious; back to calm only below 0.22 and after 2.5 s", () => {
        const world = createWorld();
        setPlayer(world, 63, 63);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "idle" });
        world.brain.onHeard(agent, 0.5, gunshot(25, 21, 4.5, 0.15), world.ctx);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.SUSPICIOUS);
        expect(agent.aiState).toBe("investigate");
        expect(agent.intent.faceMode).toBe("look");
        expect(agent.intent.look.x).toBeCloseTo(agent.memory.heard.x, 9);
        agent.perception.awareness = 0.1;
        runUntil(world, () => false, 2.0, { vision: false });
        expect(agent.aiSub).toBe(S.SUSPICIOUS); // < 2.5 s in the state
        runUntil(world, () => agent.aiSub !== S.SUSPICIOUS, 1.0, { vision: false });
        expect(agent.aiSub).toBe(S.IDLE);
        // Above 0.22 it stays suspicious even after 2.5 s.
        world.brain.onHeard(agent, 0.5, gunshot(25, 21, 4.5, 0.15), world.ctx);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.SUSPICIOUS);
        runUntil(world, () => false, 3, { vision: false });
        agent.perception.awareness = Math.max(agent.perception.awareness, 0.25);
        agent.perception.lastStimulusAt = world.ctx.now;
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.SUSPICIOUS);
    });

    it("row 9: calm → the profile's calm behaviour", () => {
        const world = createWorld();
        setPlayer(world, 63, 63);
        expect(spawn(world, { x: 21, z: 21, calmMode: "patrol" }).aiSub).toBe(S.PATROL);
        expect(spawn(world, { x: 21, z: 21, calmMode: "wander" }).aiSub).toBe(S.WANDER);
        expect(spawn(world, { x: 21, z: 21, calmMode: "dormant" }).aiSub).toBe(S.DORMANT);
        expect(spawn(world, { x: 21, z: 21, calmMode: "ambush" }).aiSub).toBe(S.AMBUSH);
        expect(spawn(world, { x: 21, z: 21, calmMode: "idle" }).aiSub).toBe(S.IDLE);
        const agent = world.agents[0];
        agent.aiSub = S.CHASE; // e.g. after a chase that went cold without a stimulus
        agent.memory.lkp.valid = false;
        expect(selectTransition(agent, world.ctx)).toBe(S.PATROL);
    });
});

// ------------------------------------------------------------------ sequences

describe("behaviour sequences", () => {
    it("calm → suspicious → investigate → search → patrol (faster patrol, awareness floor 0.15)", () => {
        const world = createWorld();
        setPlayer(world, 63, 63);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "patrol" });
        const seen = [agent.aiSub];
        const record = () => {
            if (seen[seen.length - 1] !== agent.aiSub) seen.push(agent.aiSub);
        };
        step(world, 0.05, { vision: false });
        world.brain.onHeard(agent, 0.5, gunshot(28, 21, 4.5, 0.15), world.ctx);
        step(world, 0.05, { vision: false });
        record();
        runUntil(world, () => false, 1, { vision: false });
        world.brain.onHeard(agent, 0.8, gunshot(28, 25), world.ctx);
        runUntil(world, () => (record(), agent.aiSub === S.PATROL && seen.length > 3), 40, { vision: false });
        expect(seen).toEqual([S.PATROL, S.SUSPICIOUS, S.INVESTIGATE, S.SEARCH, S.PATROL]);
        expect(agent.perception.awareness).toBeCloseTo(0.15, 2);
        step(world, 0.05, { vision: false });
        if (agent.intent.move === MOVE.PATH) expect(agent.intent.speedScale).toBeCloseTo(BRAIN.alertPatrolScale, 9);
        expect(agent.brain.alertPatrolUntil).toBeGreaterThan(world.ctx.now + 25);
    });

    it("sees → chase → loses → investigate at LKP + prediction → search", () => {
        const world = createWorld();
        setPlayer(world, 21, 31, 4, 0);
        const agent = spawn(world, { x: 21, z: 21, heading: 0 });
        expect(runUntil(world, () => agent.aiSub === S.CHASE, 4, { move: false })).toBe(true);
        const lkp = { x: agent.memory.lkp.x, z: agent.memory.lkp.z };
        // Player vanishes behind a wall.
        expect(runUntil(world, () => agent.aiSub !== S.CHASE, 3.5, { los: () => false, move: false })).toBe(true);
        expect(agent.aiSub).toBe(S.INVESTIGATE);
        expect(world.ctx.now - agent.perception.lastSeenAt).toBeGreaterThan(3 - 1e-6);
        const expected = world.graph.nearestNode(lkp.x + 4 * 1.5, lkp.z);
        expect(agent.brain.inv.node).toBe(expected);
        expect(runUntil(world, () => agent.aiSub === S.SEARCH, 15, { los: () => false })).toBe(true);
    });

    it("retreat → recover (regeneration) → ambush on a cover spot", () => {
        const world = createWorld();
        setPlayer(world, 0, 0);
        const agent = spawn(world, { x: 21, z: 0, family: "hunter", hp: 25 });
        forceSight(world, agent);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.RETREAT);
        const target = agent.brain.retreatNode;
        // Teleport-free: walk the route.
        expect(runUntil(world, () => agent.aiSub === S.RECOVER, 30, { vision: false })).toBe(true);
        expect(Math.hypot(agent.pos.x - world.graph.x[target], agent.pos.z - world.graph.z[target])).toBeLessThanOrEqual(1.5);
        const hp0 = agent.hp;
        runUntil(world, () => false, 2, { vision: false });
        expect(agent.hp).toBeCloseTo(hp0 + 4 * 2, 0);
        expect(runUntil(world, () => agent.aiSub === S.AMBUSH, 15, { vision: false })).toBe(true);
        expect(agent.hp).toBeLessThanOrEqual(0.6 * agent.maxHp + 1e-9);
        // Never retreats twice.
        agent.hp = 10;
        forceSight(world, agent);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).not.toBe(S.RETREAT);
    });

    it("cornered → berserk: no retreat, faster, shorter cooldowns, straight into the fight", () => {
        const world = createWorld({ station: roomGrid(2, 1) });
        const { doorNodes, roomNodes } = world.station;
        setPlayer(world, world.graph.x[doorNodes[1]], world.graph.z[doorNodes[1]]);
        const back = roomNodes[1][5];
        const agent = spawn(world, { x: world.graph.x[back], z: world.graph.z[back], family: "hunter", hp: 20 });
        forceSight(world, agent);
        step(world, 0.05, { vision: false, move: false });
        expect(agent.brain.berserk).toBe(true);
        expect(agent.brain.retreatedOnce).toBe(true);
        expect(agent.brain.cooldownScale).toBe(BRAIN.berserkCooldown);
        expect([S.ENGAGE, S.CHASE]).toContain(agent.aiSub);
        if (agent.intent.move !== MOVE.NONE) expect(agent.intent.speedScale).toBeCloseTo(BRAIN.berserkSpeed, 9);
        agent.hp = 5;
        forceSight(world, agent);
        step(world, 0.05, { vision: false, move: false });
        expect(agent.aiSub).not.toBe(S.RETREAT);
    });

    it("without an attack token the agent circles in a slot and feints", () => {
        const world = createWorld();
        setPlayer(world, 21, 22);
        world.squads.requestToken(PLAYER_TARGET, 100, TOKEN_KIND.MELEE, 0);
        world.squads.requestToken(PLAYER_TARGET, 101, TOKEN_KIND.MELEE, 0);
        const agent = spawn(world, { x: 21, z: 21, heading: 0 });
        let feints = 0;
        for (let i = 0; i < 80; i += 1) {
            world.squads.requestToken(PLAYER_TARGET, 100, TOKEN_KIND.MELEE, world.ctx.now);
            world.squads.requestToken(PLAYER_TARGET, 101, TOKEN_KIND.MELEE, world.ctx.now);
            step(world, 0.05, { move: false });
            if (agent.intent.feint) feints += 1;
            expect(agent.aiSub).toBe(S.CHASE);
            expect(agent.intent.move).toBe(MOVE.SLOT);
            expect(agent.intent.gait).toBe(GAIT.STRAFE);
        }
        expect(feints).toBeGreaterThanOrEqual(1);
        // A token frees up → engage.
        world.squads.remove(100);
        step(world, 0.05, { move: false });
        expect(agent.aiSub).toBe(S.ENGAGE);
    });

    it("a stagger interrupts the wind-up and returns the token", () => {
        const world = createWorld();
        setPlayer(world, 21, 22);
        const agent = spawn(world, { x: 21, z: 21, heading: 0 });
        step(world, 0.05, { move: false });
        expect(agent.aiSub).toBe(S.ENGAGE);
        expect(agent.intent.attack).toBe("bite");
        agent.attack = { id: "bite", phase: "windup", t: 0.1 };
        step(world, 0.05, { move: false });
        expect(agent.aiSub).toBe(S.ENGAGE); // attack in progress is sticky
        agent.timers.stun = 0.4;
        step(world, 0.05, { move: false });
        expect(agent.aiSub).toBe(S.STAGGER);
        expect(agent.attack).toBe(null);
        expect(world.squads.holdsToken(PLAYER_TARGET, agent.id)).toBe(false);
    });
});

// ------------------------------------------------------------------ senses ↔ brain

describe("awareness, grace, dormancy, alarms", () => {
    it("grace period: awareness capped at 0.29, no detection, no attacks, calm behaviour runs", () => {
        const world = createWorld();
        world.ctx.grace = true;
        setPlayer(world, 21, 22);
        const agent = spawn(world, { x: 21, z: 21, heading: 0, calmMode: "wander" });
        for (let i = 0; i < 40; i += 1) {
            step(world, 0.05, { move: false });
            expect(agent.perception.awareness).toBeLessThanOrEqual(0.29 + 1e-9);
            expect(agent.intent.attack).toBe(null);
            expect([S.WANDER, S.IDLE]).toContain(agent.aiSub);
        }
        world.ctx.grace = false;
        step(world, 0.05, { move: false });
        expect(agent.aiSub).toBe(S.ENGAGE);
    });

    it("dormant: dulled senses, 0.8 s wake-up, then suspicious; never curls up again", () => {
        const world = createWorld();
        setPlayer(world, 63, 63);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "dormant" });
        expect(sightScale(agent)).toBe(0.5);
        expect(hearingScale(agent)).toBe(0.6);
        expect(agent.intent.posture).toBe("normal");
        step(world, 0.05, { vision: false });
        expect(agent.intent.posture).toBe("coiled");
        world.brain.onHeard(agent, 0.5, gunshot(25, 21, 4.5, 0.15), world.ctx);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.DORMANT);
        expect(agent.intent.waking).toBe(true);
        expect(sightScale(agent)).toBe(1);
        runUntil(world, () => agent.aiSub !== S.DORMANT, 1.2, { vision: false });
        expect(agent.aiSub).toBe(S.SUSPICIOUS);
        expect(world.ctx.now).toBeGreaterThan(0.8);
        agent.perception.awareness = 0;
        runUntil(world, () => agent.aiSub !== S.SUSPICIOUS, 5, { vision: false });
        expect(agent.aiSub).toBe(S.WANDER);
    });

    it("contact → pack call: squad mates get the exact position, strangers only a cry", () => {
        const world = createWorld();
        setPlayer(world, 30, 21);
        const squad = world.squads.create([0, 1]);
        const caller = spawn(world, { x: 21, z: 21, squadId: squad });
        const mate = spawn(world, { x: 21, z: 25, squadId: squad, calmMode: "idle" });
        const stranger = spawn(world, { x: 24, z: 21, calmMode: "idle" });
        forceSight(world, caller);
        world.ctx.now += 0.05;
        world.brain.tick(caller, world.ctx, 0.05);
        expect(world.signals.lastSeq).toBe(1);
        expect(world.squads.target(squad)).toMatchObject({ valid: true, x: 30, z: 21 });
        // Real hearing pipeline: signal → graph propagation → onHeard.
        const hearing = new Hearing(world.graph, { hearingMultOf: (agent) => agent.senses.hearingMult });
        const hash = new AgentHash();
        hash.begin();
        world.agents.forEach((agent, index) => {
            agent.distToNode = Math.hypot(agent.pos.x - world.graph.x[agent.navNode], agent.pos.z - world.graph.z[agent.navNode]);
            hash.insert(index, agent.pos.x, agent.pos.z);
        });
        const heard = [];
        hearing.update(null, world.signals, hash, world.agents, (agent, intensity, record) => {
            heard.push(agent.id);
            world.brain.onHeard(agent, intensity, record, world.ctx);
        });
        expect(heard).toContain(mate.id);
        expect(heard).toContain(stranger.id);
        expect(heard).not.toContain(caller.id);
        expect(mate.memory.lkp.valid).toBe(true);
        expect(mate.memory.lkp.x).toBe(30);
        expect(mate.memory.lkp.z).toBe(21);
        expect(mate.perception.awareness).toBeGreaterThanOrEqual(0.95);
        expect(stranger.memory.lkp.valid).toBe(false);
        expect(stranger.memory.heard.valid).toBe(true);
        expect(stranger.memory.heard.kind).toBe("pack_call");
        expect(stranger.perception.awareness).toBeLessThanOrEqual(0.95);
        // Hearing alone never gives combat.
        world.ctx.now += 0.05;
        world.brain.tick(mate, world.ctx, 0.05);
        expect(mate.aiSub).toBe(S.INVESTIGATE);
    });

    it("a flanker stays silent (no pack call)", () => {
        const world = createWorld();
        setPlayer(world, 30, 21);
        const agent = spawn(world, { x: 21, z: 21 });
        agent.role = ROLE.FLANKER;
        forceSight(world, agent);
        step(world, 0.05, { vision: false, move: false });
        expect(world.signals.lastSeq).toBe(0);
    });

    it("global alarm and hunt pings send the agent running to investigate", () => {
        const world = createWorld();
        setPlayer(world, 42, 42);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "patrol" });
        const alarm = { kind: "alarm", x: 0, z: 0, radius: 999, loudness: 1, isSignal: false, hasExact: false, sourceId: -1 };
        expect(world.brain.onHeard(agent, 1, alarm, world.ctx)).toBe(HEAR_RESULT.GLOBAL_ALARM);
        expect(agent.brain.hunt).toBe(true);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.INVESTIGATE);
        expect(agent.intent.gait).toBe(GAIT.RUN);

        const other = spawn(world, { x: 0, z: 42, calmMode: "idle" });
        world.brain.huntPing(other, world.ctx);
        expect(Math.hypot(other.memory.heard.x - 42, other.memory.heard.z - 42)).toBeLessThanOrEqual(BRAIN.huntError + 3);
        step(world, 0.05, { vision: false });
        expect(other.aiSub).toBe(S.INVESTIGATE);
        expect(other.intent.gait).toBe(GAIT.RUN);
    });

    it("GAME-3: an ambusher stays in ambush on a stimulus, but a hunt ping sends it to investigate for good", () => {
        const world = createWorld();
        setPlayer(world, 63, 63);
        const agent = spawn(world, { x: 21, z: 21, family: "hunter", calmMode: "ambush" });
        expect(agent.aiSub).toBe(S.AMBUSH);
        agent.brain.ambushNode = agent.navNode;
        // outside hunt mode a heard shot does not pull it out of the ambush (unchanged)
        world.brain.onHeard(agent, 0.9, gunshot(42, 21), world.ctx);
        expect(agent.perception.awareness).toBeGreaterThan(0.65);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.AMBUSH);
        expect(selectTransition(agent, world.ctx)).toBeNull();
        expect(agent.brain.calmMode).toBe("ambush");
        // hunt mode: the ping leaves the ambush, the spot and the ambush calm mode are dropped
        world.brain.huntPing(agent, world.ctx);
        expect(selectTransition(agent, world.ctx)).toBe(S.INVESTIGATE);
        step(world, 0.05, { vision: false });
        expect(agent.aiSub).toBe(S.INVESTIGATE);
        expect(agent.intent.gait).toBe(GAIT.RUN);
        expect(agent.brain.ambushNode).toBe(-1);
        expect(agent.brain.calmMode).toBe("wander");
        // it walks off towards the player instead of returning to a hiding spot
        const before = Math.hypot(agent.pos.x - 63, agent.pos.z - 63);
        runUntil(world, () => false, 8, { vision: false });
        expect(agent.aiSub).not.toBe(S.AMBUSH);
        expect(Math.hypot(agent.pos.x - 63, agent.pos.z - 63)).toBeLessThan(before - 10);
    });

    it("GAME-3: hunt mode does not move sessile agents and the spawn grace still holds", () => {
        const world = createWorld();
        setPlayer(world, 63, 63);
        const polyp = spawn(world, { x: 21, z: 21, family: "shrieker", calmMode: "ambush" });
        polyp.static = true;
        world.brain.huntPing(polyp, world.ctx);
        expect(selectTransition(polyp, world.ctx)).not.toBe(S.INVESTIGATE);
        const ambusher = spawn(world, { x: 21, z: 42, family: "crawler", calmMode: "ambush" });
        world.brain.huntPing(ambusher, world.ctx);
        world.ctx.grace = true;
        expect(selectTransition(ambusher, world.ctx)).toBeNull();
        world.ctx.grace = false;
        expect(selectTransition(ambusher, world.ctx)).toBe(S.INVESTIGATE);
    });

    it("squad mates split the search points (no double search)", () => {
        const world = createWorld();
        setPlayer(world, 63, 63);
        const squad = world.squads.create([0, 1]);
        const a = spawn(world, { x: 21, z: 20, squadId: squad });
        const b = spawn(world, { x: 21, z: 22, squadId: squad });
        [a, b].forEach((agent) => {
            agent.memory.heard.valid = true;
            agent.memory.heard.x = 21;
            agent.memory.heard.z = 21;
            agent.memory.heard.kind = "gunshot";
            agent.memory.heard.t = 0;
            agent.memory.heard.node = world.graph.nearestNode(21, 21);
            agent.perception.awareness = 0.9;
            agent.perception.lastStimulusAt = 0;
        });
        runUntil(world, () => a.aiSub === S.SEARCH && b.aiSub === S.SEARCH, 5, { vision: false });
        const pa = Array.from(a.brain.searchPts.slice(0, a.brain.searchCount));
        const pb = Array.from(b.brain.searchPts.slice(0, b.brain.searchCount));
        expect(pa.length + pb.length).toBeGreaterThan(0);
        pa.forEach((node) => expect(pb).not.toContain(node));
    });
});

// ------------------------------------------------------------------ calm behaviours

describe("calm behaviours (doc 03, 8.4)", () => {
    it("patrol visits several rooms with head-scanning stops", () => {
        const world = createWorld();
        setPlayer(world, 200, 200);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "patrol" });
        expect(agent.brain.routeLen).toBeGreaterThanOrEqual(3);
        const rooms = new Set();
        let stops = 0;
        for (let i = 0; i < 2400; i += 1) {
            step(world, 0.05, { vision: false });
            rooms.add(world.graph.room[agent.navNode]);
            if (agent.intent.move === MOVE.NONE && agent.intent.scan > 0) stops += 1;
        }
        expect(agent.aiSub).toBe(S.PATROL);
        expect(rooms.size).toBeGreaterThanOrEqual(3);
        expect(stops).toBeGreaterThan(10);
    });

    it("a patrol whose every stop is out of reach rests until the graph changes (hotfix AI-2: a sealed arena door)", () => {
        const world = createWorld();
        setPlayer(world, 200, 200);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "patrol" });
        const b = agent.brain;
        expect(b.routeLen).toBeGreaterThanOrEqual(3);
        for (let i = 0; i < 40; i += 1) step(world, 0.05, { vision: false, move: false });
        expect(agent.intent.move).toBe(MOVE.PATH);
        // a door locks: no stop of the route can be reached any more
        const realGet = world.paths.get;
        world.paths.get = () => [];
        let walking = 0;
        let frames = 0;
        let cutAt = null;
        for (let i = 0; i < 600; i += 1) {
            step(world, 0.05, { vision: false, move: false });
            if (cutAt === null && b.patrolCutVersion >= 0) cutAt = i * 0.05;
            if (cutAt !== null) {
                frames += 1;
                if (agent.intent.move !== MOVE.NONE) walking += 1;
            }
        }
        // one round of the route (0.5 s a leg), then no more "walking on the spot" (before: for ever)
        expect(cutAt).not.toBeNull();
        // (at most two rounds: 0.5 s a leg and one stop of 1–4 s at the node it stands on)
        expect(cutAt).toBeLessThan(2 * b.routeLen * 0.6 + 5);
        expect(frames).toBeGreaterThan(300);
        expect(walking).toBe(0);
        expect([S.IDLE, S.PATROL]).toContain(agent.aiSub);
        expect(b.patrolFailed).toBe(false);
        // the door unlocks (the graph's version moves): the patrol goes on
        world.paths.get = realGet;
        world.graph.bumpVersion();
        expect(runUntil(world, () => agent.aiSub === S.PATROL && agent.intent.move === MOVE.PATH, 12, { vision: false })).toBe(true);
        expect(b.patrolCutVersion).toBe(-1);
    });

    it("wander ↔ idle near home, idle animations trigger every 3–7 s", () => {
        const world = createWorld();
        setPlayer(world, 200, 200);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "wander" });
        const states = new Set();
        let maxHomeDistance = 0;
        let seq = 0;
        for (let i = 0; i < 1200; i += 1) {
            step(world, 0.05, { vision: false });
            states.add(agent.aiSub);
            seq = Math.max(seq, agent.intent.idleAnimSeq);
            maxHomeDistance = Math.max(maxHomeDistance, Math.hypot(agent.pos.x - 21, agent.pos.z - 21));
        }
        expect(states).toEqual(new Set([S.WANDER, S.IDLE]));
        expect(maxHomeDistance).toBeLessThanOrEqual(BRAIN.wanderRadius + 1);
        expect(seq).toBeGreaterThanOrEqual(1);
        const feeding = spawn(world, { x: 0, z: 0, calmMode: "idle", profile: createBrainProfile("swarm") });
        for (let i = 0; i < 300; i += 1) step(world, 0.05, { vision: false });
        expect(feeding.aiSub).toBe(S.IDLE);
        expect(feeding.intent.idleAnimSeq).toBeGreaterThanOrEqual(2);
    });

    it("calm mode idle shuffles around home now and then (feeding families stay put)", () => {
        const world = createWorld();
        setPlayer(world, 200, 200);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "idle" });
        const states = new Set();
        let maxHomeDistance = 0;
        for (let i = 0; i < 1600; i += 1) {
            step(world, 0.05, { vision: false });
            states.add(agent.aiSub);
            maxHomeDistance = Math.max(maxHomeDistance, Math.hypot(agent.pos.x - 21, agent.pos.z - 21));
        }
        expect(states.has(S.WANDER)).toBe(true);
        expect(states.has(S.IDLE)).toBe(true);
        expect(agent.brain.calmMode).toBe("idle");
        expect(maxHomeDistance).toBeLessThanOrEqual(createBrainProfile("crawler").idleWanderRadius + 1.5);
        expect(createBrainProfile("swarm").idleWanderChance).toBe(0);
        expect(createBrainProfile("dimmer").idleWanderChance).toBe(0);
    });

    it("calm mode follows the profile weights", () => {
        const counts = { patrol: 0, wander: 0, idle: 0, dormant: 0, ambush: 0 };
        const rng = createRng(77);
        for (let i = 0; i < 4000; i += 1) counts[pickCalmMode(createBrainProfile("crawler").calm, rng)] += 1;
        expect(counts.patrol / 4000).toBeCloseTo(0.35, 1);
        expect(counts.wander / 4000).toBeCloseTo(0.25, 1);
        expect(counts.ambush).toBe(0);
        expect(pickCalmMode(createBrainProfile("shrieker").calm, rng)).toBe("ambush");
        expect(pickCalmMode({}, rng)).toBe("idle");
    });
});

// ------------------------------------------------------------------ public state, determinism

describe("hotfix v7.1: a boss does not give up, a searcher does not stand (AI-2, AI-3)", () => {
    const bossProfile = () => createBrainProfile("boss", { attackRange: 1.8, engageRange: [0, 2.6] });

    it("a boss that saw the player keeps chasing it out of sight, tracking the real position (FLOW)", () => {
        const world = createWorld();
        setPlayer(world, 0, 0);
        const boss = spawn(world, { x: 21, z: 0, heading: -Math.PI / 2, family: "boss", profile: bossProfile() });
        expect(boss.aiSub).toBe(S.IDLE);
        expect(boss.brain.fight).toBe(false);
        forceSight(world, boss);
        step(world, 0.05, { vision: false, move: false });
        expect(boss.brain.fight).toBe(true);
        expect(boss.aiSub).toBe(S.CHASE);
        // the player disappears to the far corner of the station: no sight for 60 s
        setPlayer(world, 42, 42);
        const seen = new Set();
        for (let i = 0; i < 60 * 20; i += 1) {
            step(world, 0.05, { vision: true, los: () => false, move: false });
            seen.add(boss.aiSub);
        }
        // before the fix: chase (3 s) → investigate → search → idle for good
        expect([...seen]).toEqual([S.CHASE]);
        expect(boss.intent.move).toBe(MOVE.FLOW);
        expect(boss.intent.gait).toBe(GAIT.RUN);
        expect(boss.intent.goal.x).toBe(42);
        expect(boss.intent.goal.z).toBe(42);
        expect(boss.intent.goalNode).toBe(world.player.node);
        expect(boss.awareness).toBeGreaterThanOrEqual(0.95);
        // the player moves on: the goal follows it, not the last known position
        setPlayer(world, 0, 42);
        step(world, 0.05, { vision: true, los: () => false, move: false });
        expect(boss.intent.goal.x).toBe(0);
        expect(boss.intent.goal.z).toBe(42);
    });

    it("a hit starts the fight; a boss that only heard a shot may still go calm; regular enemies are unchanged", () => {
        const world = createWorld();
        setPlayer(world, 0, 0);
        const boss = spawn(world, { x: 42, z: 42, family: "boss", profile: bossProfile() });
        world.brain.onHeard(boss, 0.9, gunshot(21, 21, 28, 1), world.ctx);
        step(world, 0.05, { vision: false, move: false });
        expect(boss.brain.fight).toBe(false);
        expect(boss.aiSub).toBe(S.INVESTIGATE);
        world.brain.onDamaged(boss, 0, 0, world.ctx);
        expect(boss.brain.fight).toBe(true);
        step(world, 0.05, { vision: false, move: false });
        expect(boss.aiSub).toBe(S.CHASE);
        expect(boss.intent.move).toBe(MOVE.FLOW);
        // the spawn grace does not start a fight
        const graceWorld = createWorld();
        setPlayer(graceWorld, 0, 0);
        graceWorld.ctx.grace = true;
        const calm = spawn(graceWorld, { x: 21, z: 0, family: "boss", profile: bossProfile() });
        graceWorld.brain.onDamaged(calm, 0, 0, graceWorld.ctx);
        step(graceWorld, 0.05, { vision: false, move: false });
        expect(calm.brain.fight).toBe(false);
        // a crawler still loses the player: chase the last known position, then investigate and search
        const crawlerWorld = createWorld();
        setPlayer(crawlerWorld, 0, 0);
        const crawler = spawn(crawlerWorld, { x: 21, z: 0, heading: -Math.PI / 2 });
        forceSight(crawlerWorld, crawler);
        step(crawlerWorld, 0.05, { vision: false, move: false });
        expect(crawler.aiSub).toBe(S.CHASE);
        setPlayer(crawlerWorld, 42, 42);
        const later = new Set();
        for (let i = 0; i < 20 * 20; i += 1) {
            step(crawlerWorld, 0.05, { vision: true, los: () => false });
            later.add(crawler.aiSub);
        }
        expect(crawler.brain.fight).toBe(false);
        expect(later.has(S.SEARCH)).toBe(true);
        expect(crawler.intent.move === MOVE.FLOW && crawler.aiSub === S.CHASE).toBe(false);
    });

    it("the proximity sense turns an idle enemy to investigate the player's very position", () => {
        const world = createWorld();
        setPlayer(world, 21, 24);
        const agent = spawn(world, { x: 21, z: 21, heading: Math.PI }); // its back to the player, 3 m away
        agent.presence = 1 - 3 / 5; // the runtime's input: 3 m of the 5 m range
        let noticed = null;
        let investigating = null;
        for (let i = 0; i < 20 * 10 && investigating === null; i += 1) {
            step(world, 0.05, { vision: false, move: false });
            if (noticed === null && agent.awareness >= 0.3) noticed = world.ctx.now;
            if (agent.aiSub === S.INVESTIGATE) investigating = world.ctx.now;
        }
        expect(noticed).toBeLessThan(2);
        expect(investigating).toBeLessThan(4);
        expect(agent.memory.heard.kind).toBe("presence");
        expect(agent.brain.inv.x).toBe(21);
        expect(agent.brain.inv.z).toBe(24);
        // without the input nothing happens
        const quiet = spawn(world, { x: 21, z: 27, heading: 0 });
        for (let i = 0; i < 20 * 6; i += 1) world.brain.tick(quiet, world.ctx, 0.05);
        expect(quiet.awareness).toBe(0);
    });

    it("an investigator that cannot get closer gives the spot up, searches on the move and comes back later", () => {
        const world = createWorld();
        setPlayer(world, 0, 0);
        const agent = spawn(world, { x: 21, z: 21 });
        // a sound 6 m away that the agent cannot walk to (the test never moves it)
        world.brain.onHeard(agent, 0.95, gunshot(21, 27, 28, 1), world.ctx);
        step(world, 0.05, { vision: false, move: false });
        expect(agent.aiSub).toBe(S.INVESTIGATE);
        const gaveUp = runUntil(world, () => agent.aiSub === S.SEARCH, BRAIN.investigateStallSeconds + 1, { vision: false, move: false });
        expect(gaveUp).toBe(true);
        expect(agent.brain.deadUntil).toBeGreaterThan(world.ctx.now);
        // the same noise again from the same spot does not pull it back at once …
        world.brain.onHeard(agent, 0.95, gunshot(21, 27, 28, 1), world.ctx);
        step(world, 0.05, { vision: false, move: false });
        expect(agent.aiSub).toBe(S.SEARCH);
        // … a noise elsewhere does …
        world.brain.onHeard(agent, 0.95, gunshot(0, 21, 28, 1), world.ctx);
        step(world, 0.05, { vision: false, move: false });
        expect(agent.aiSub).toBe(S.INVESTIGATE);
        // … and while it walks (it makes headway) it is never given up
        const walker = spawn(world, { x: 42, z: 0 });
        world.brain.onHeard(walker, 0.95, gunshot(0, 42, 28, 1), world.ctx);
        step(world, 0.05, { vision: false });
        expect(walker.aiSub).toBe(S.INVESTIGATE);
        for (let i = 0; i < 20 * 6; i += 1) {
            step(world, 0.05, { vision: false });
            if (walker.aiSub !== S.INVESTIGATE) break;
        }
        expect(walker.brain.deadUntil).toBe(-Infinity);
    });

    it("with no search point left the searcher strolls to a node nearby instead of turning on the spot", () => {
        const world = createWorld();
        setPlayer(world, 0, 0);
        const agent = spawn(world, { x: 21, z: 21 });
        world.brain.onHeard(agent, 0.95, gunshot(21, 21, 28, 1), world.ctx);
        step(world, 0.05, { vision: false });
        runUntil(world, () => agent.aiSub === S.SEARCH, 3, { vision: false });
        expect(agent.aiSub).toBe(S.SEARCH);
        // the squad mates took every point
        agent.brain.searchCount = 0;
        agent.brain.searchIndex = 0;
        agent.brain.searchPending = false;
        agent.brain.searchLooking = true;
        agent.brain.searchLookT = BRAIN.searchLookSeconds;
        step(world, 0.05, { vision: false, move: false });
        expect(agent.aiSub).toBe(S.SEARCH);
        expect(agent.brain.searchCount).toBe(1);
        step(world, 0.05, { vision: false, move: false }); // the next tick walks
        expect(agent.intent.move).toBe(MOVE.PATH);
        expect(agent.intent.goalNode).toBe(agent.brain.searchPts[0]);
        expect(agent.intent.goalNode).not.toBe(agent.navNode);
    });

    it("tactics plan with the runtime's nav class, not the body's own class", () => {
        const world = createWorld();
        setPlayer(world, 0, 0);
        const agent = spawn(world, { x: 21, z: 21, calmMode: "wander" });
        const seenClasses = [];
        const original = world.tactics.wanderTarget.bind(world.tactics);
        world.tactics.wanderTarget = (home, rng, opts) => {
            seenClasses.push(opts.sizeClass);
            return original(home, rng, opts);
        };
        agent.sizeClass = 3;
        agent.navClass = 1; // a big body on a station of narrow doors plans one class down
        agent.brain.wanderNode = -2;
        step(world, 0.05, { vision: false, move: false });
        expect(seenClasses.length).toBeGreaterThan(0);
        expect(seenClasses.every((value) => value === 1)).toBe(true);
    });
});

describe("public state and determinism", () => {
    it("publicState() returns only AI_STATES values", () => {
        AI_SUBSTATE_VALUES.forEach((sub) => {
            AI_STATE_VALUES.forEach((previous) => expect(AI_STATE_VALUES).toContain(publicState(sub, previous)));
            expect(AI_STATE_VALUES).toContain(publicState(sub, "bogus"));
        });
        expect(publicState(S.STAGGER, "chase")).toBe("chase");
        expect(publicState(S.DYING, "attack")).toBe("attack");
        expect(publicState(S.FLANK)).toBe("chase");
        expect(publicState(S.RECOVER)).toBe("flee");
        expect(publicState(S.DORMANT)).toBe("idle");
    });

    function scenario(seed) {
        const world = createWorld({ seed });
        setPlayer(world, 0, 0);
        const rng = createRng(seed).fork("spawns");
        const squad = world.squads.create([]);
        for (let i = 0; i < 5; i += 1) {
            const room = rng.int(1, 8);
            const x = (room % 3) * 21 + rng.range(-2, 2);
            const z = Math.floor(room / 3) * 21 + rng.range(-2, 2);
            world.squads.join(squad, i);
            spawn(world, { x, z, heading: rng.range(-3, 3), calmMode: pickCalmMode(createBrainProfile("crawler").calm, rng), squadId: squad });
        }
        // The player walks a loop through the station and fires every 5 s.
        const waypoints = [
            [0, 0],
            [42, 0],
            [42, 42],
            [0, 42],
        ];
        let target = 1;
        for (let frame = 0; frame < 1200; frame += 1) {
            const [tx, tz] = waypoints[target];
            const dx = tx - world.player.x;
            const dz = tz - world.player.z;
            const d = Math.hypot(dx, dz);
            if (d < 0.5) target = (target + 1) % waypoints.length;
            const speed = 3;
            setPlayer(world, world.player.x + (dx / (d || 1)) * speed * 0.05, world.player.z + (dz / (d || 1)) * speed * 0.05, (dx / (d || 1)) * speed, (dz / (d || 1)) * speed);
            if (frame % 100 === 50) {
                world.agents.forEach((agent) => {
                    const dist = Math.hypot(agent.pos.x - world.player.x, agent.pos.z - world.player.z);
                    if (dist < 14 * 1.6) world.brain.onHeard(agent, 1 - dist / (14 * 1.6), gunshot(world.player.x, world.player.z), world.ctx);
                });
            }
            step(world, 0.05, { los: (agent) => world.graph.room[agent.navNode] === world.player.room });
        }
        return world.transitions.join(",");
    }

    it("same seed → the same state sequence; another seed → a different one", () => {
        const a = scenario(4242);
        const b = scenario(4242);
        expect(a.split(",").length).toBeGreaterThan(10);
        expect(b).toBe(a);
        expect(scenario(99)).not.toBe(a);
    });
});

// ------------------------------------------------------------------ vent travel

describe("vent travel (doc 03, 8.8)", () => {
    function ventGraph() {
        return roomGrid(3, 1).graph;
    }

    it("enter → continuous travel → rattle → exit, never more than speed × dt per step", () => {
        const graph = ventGraph();
        const nodes = graph.findPath(graph.nearestNode(0, 0), graph.nearestNode(42, 0));
        const travel = createVentTravel(4);
        beginVentTravel(travel, graph, nodes, nodes.length, 1, 2);
        const events = [];
        let lastX = travel.x;
        let lastZ = travel.z;
        let maxStep = 0;
        let time = 0;
        while (travel.active && time < 30) {
            stepVentTravel(travel, graph, 1 / 60, 6, false);
            time += 1 / 60;
            if (travel.event) events.push([travel.event, Math.round(time * 100) / 100]);
            maxStep = Math.max(maxStep, Math.hypot(travel.x - lastX, travel.z - lastZ));
            lastX = travel.x;
            lastZ = travel.z;
        }
        expect(events.map(([event]) => event)).toEqual(["entered", "rattle", "exiting", "done"]);
        expect(events[0][1]).toBeCloseTo(VENT.enterSeconds, 1);
        expect(maxStep).toBeLessThanOrEqual(6 / 60 + 1e-9);
        expect(travel.x).toBeCloseTo(42, 6);
        const travelTime = travel.total / 6;
        expect(events[3][1]).toBeCloseTo(VENT.enterSeconds + travelTime + VENT.rattleSeconds + VENT.exitSeconds, 1);
    });

    it("waits while the exit is watched, asks for another exit after 4 s", () => {
        const graph = ventGraph();
        const nodes = graph.findPath(graph.nearestNode(0, 0), graph.nearestNode(21, 0));
        const travel = createVentTravel();
        beginVentTravel(travel, graph, nodes, nodes.length);
        let reroute = -1;
        for (let frame = 0; frame < 60 * 20 && reroute < 0; frame += 1) {
            stepVentTravel(travel, graph, 1 / 60, 4, true);
            if (travel.event === "reroute") reroute = frame / 60;
        }
        expect(travel.phase).toBe(VENT_PHASE.WAIT);
        expect(reroute).toBeGreaterThan(VENT.enterSeconds + travel.total / 4 + VENT.maxWaitSeconds - 0.1);
        const x = travel.x;
        const next = graph.findPath(graph.nearestNode(21, 0), graph.nearestNode(42, 0));
        rerouteVentTravel(travel, graph, next, next.length, 3);
        expect(travel.phase).toBe(VENT_PHASE.TRAVEL);
        expect(travel.x).toBe(x);
        stepVentTravel(travel, graph, 1 / 60, 4, false);
        expect(Math.abs(travel.x - x)).toBeLessThanOrEqual(4 / 60 + 1e-9);
        // The exit stops being watched → rattle and leave.
        let phases = new Set();
        for (let frame = 0; frame < 60 * 20 && travel.active; frame += 1) {
            stepVentTravel(travel, graph, 1 / 60, 4, false);
            phases.add(travel.phase);
        }
        expect(phases.has(VENT_PHASE.RATTLE)).toBe(true);
        expect(travel.phase).toBe(VENT_PHASE.DONE);
    });
});
