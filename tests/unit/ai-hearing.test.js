import { describe, expect, it } from "vitest";
import { AgentHash } from "../../app/static/js/ai/agent-hash.js";
import { WEAPONS } from "../../app/static/js/config.js";
import { AI_SIGNALS, DOOR_STATE, HEARING, NOISE, PERCEPTION_DEFAULTS as PERCEPTION, SOUND_COST } from "../../app/static/js/ai/defaults.js";
import { AiSignals, Hearing, hearingIntensity, propagateNoise, soundDistance } from "../../app/static/js/ai/hearing.js";
import { buildNavGraph } from "../../app/static/js/ai/nav-graph.js";
import { createMemory, createPerception, hearEvent } from "../../app/static/js/ai/senses.js";
import { FakeNoiseBus, mulberry32 } from "./ai-helpers.js";

/** Agents standing on nav nodes; returns { agents, hash }. */
function placeAgents(graph, specs) {
    const agents = specs.map((spec, index) => ({
        id: index,
        navNode: spec.node,
        distToNode: spec.distToNode ?? 0,
        dead: false,
        senses: { hearingMult: spec.hearingMult ?? 1 },
        x: spec.x ?? graph.x[spec.node],
        z: spec.z ?? graph.z[spec.node],
    }));
    const hash = new AgentHash();
    hash.begin();
    agents.forEach((agent, index) => hash.insert(index, agent.x, agent.z));
    return { agents, hash };
}

function collect() {
    const heard = [];
    const onHear = (agent, intensity, record) => {
        heard.push({ id: agent.id, intensity, kind: record.kind, isSignal: record.isSignal, hasExact: record.hasExact });
    };
    return { heard, onHear };
}

// Shooter room and a room behind a wall: node 3 is 3 m away through the wall
// but 25 m along the graph (0 → 4 → 1 → 2 → 3); node 4 is 10 m away by graph.
function wallScene() {
    return buildNavGraph({
        nodes: [
            { x: 0, z: 0, room: 0 },
            { x: 0, z: 11, room: 0 },
            { x: 3, z: 11, room: 1 },
            { x: 3, z: 0, room: 1 },
            { x: 0, z: 10, room: 0 },
        ],
        edges: [{ a: 0, b: 4 }, { a: 4, b: 1 }, { a: 1, b: 2 }, { a: 2, b: 3 }],
    });
}

describe("hearing propagates along the graph", () => {
    it("noise does not go through walls: 3 m air / 25 m graph is not heard, 10 m graph is", () => {
        const graph = wallScene();
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 3 }, { node: 4 }]);
        const { heard, onHear } = collect();
        expect(WEAPONS.pulse.soundRadius).toBe(14);
        bus.emit("gunshot", 0, 0, WEAPONS.pulse.soundRadius, NOISE.gunshotLoudness.pulse, "player");
        expect(hearing.update(bus, null, hash, agents, onHear)).toBe(1);
        expect(heard.map((entry) => entry.id)).toEqual([1]);
        expect(heard[0].intensity).toBeCloseTo(1 - 10 / 14, 6);
        const state = graph.createSearchState();
        propagateNoise(graph, 0, 0, 14, state);
        expect(soundDistance(state, 3)).toBe(Infinity); // 25 m > 14 × 1.6 bound
        propagateNoise(graph, 0, 0, 28, state);
        expect(soundDistance(state, 3)).toBeCloseTo(25, 5);
    });

    it("merges rapid fire: 13 shots in 1 s give at most 4 propagations", () => {
        const graph = wallScene();
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 4 }]);
        const { heard, onHear } = collect();
        let shots = 0;
        for (let frame = 0; frame < 60; frame += 1) {
            bus.time = frame / 60;
            while (shots < 13 && shots / 13 <= bus.time + 1e-9) {
                bus.emit("gunshot", 0.1 * shots, 0, 14, 0.6, "player");
                shots += 1;
            }
            hearing.update(bus, null, hash, agents, onHear);
        }
        expect(shots).toBe(13);
        expect(hearing.stats.samples).toBe(13);
        expect(hearing.stats.propagations).toBeLessThanOrEqual(4);
        expect(hearing.stats.propagations).toBeGreaterThanOrEqual(3);
        expect(heard.length).toBe(hearing.stats.propagations);
    });

    it("a louder sound inside the merge interval is not swallowed", () => {
        const graph = wallScene();
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 3 }]);
        const { heard, onHear } = collect();
        bus.emit("gunshot", 0, 0, 14, 0.6, "player");
        hearing.update(bus, null, hash, agents, onHear);
        expect(heard.length).toBe(0);
        bus.time = 0.1;
        bus.emit("gunshot", 0, 0, 28, 1.0, "player"); // shotgun right after
        hearing.update(bus, null, hash, agents, onHear);
        expect(heard.length).toBe(1);
        expect(heard[0].intensity).toBeCloseTo(1 - 25 / 28, 6);
    });

    it("intensity falls with graph distance", () => {
        const graph = buildNavGraph({
            nodes: [0, 2, 6, 10, 13].map((x) => ({ x, z: 0 })),
            edges: [{ a: 0, b: 1 }, { a: 1, b: 2 }, { a: 2, b: 3 }, { a: 3, b: 4 }],
        });
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 1 }, { node: 2 }, { node: 3 }, { node: 4 }]);
        const { heard, onHear } = collect();
        bus.emit("gunshot", 0, 0, 14, 0.6);
        hearing.update(bus, null, hash, agents, onHear);
        const byId = Object.fromEntries(heard.map((entry) => [entry.id, entry.intensity]));
        expect(byId[0]).toBeGreaterThan(byId[1]);
        expect(byId[1]).toBeGreaterThan(byId[2]);
        expect(byId[2]).toBeGreaterThan(byId[3]);
        expect(byId[3]).toBeCloseTo(1 - 13 / 14, 6);
        expect(hearingIntensity(15, 14)).toBe(0);
        expect(hearingIntensity(7, 14, 2)).toBeCloseTo(0.75, 6);
    });

    it("vents carry sound better (× 0.7)", () => {
        const make = (kind) =>
            buildNavGraph({
                nodes: [{ x: 0, z: 0 }, { x: 0, z: 18, kind: kind === "vent" ? "vent" : "room" }],
                edges: [{ a: 0, b: 1, kind }],
            });
        for (const [kind, expected] of [["vent", 1], ["walk", 0]]) {
            const graph = make(kind);
            const bus = new FakeNoiseBus();
            const hearing = new Hearing(graph);
            const { agents, hash } = placeAgents(graph, [{ node: 1 }]);
            const { heard, onHear } = collect();
            bus.emit("gunshot", 0, 0, 14, 0.6);
            hearing.update(bus, null, hash, agents, onHear);
            expect(heard.length).toBe(expected);
            if (expected) expect(heard[0].intensity).toBeCloseTo(1 - (18 * 0.7) / 14, 6);
        }
    });

    it("closed doors damp sound (+8 m), open doors do not", () => {
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 10, z: 0 }],
            edges: [{ a: 0, b: 1, door: 0 }],
        });
        const { agents, hash } = placeAgents(graph, [{ node: 1 }]);
        for (const [state, expected] of [[DOOR_STATE.OPEN, 1], [DOOR_STATE.CLOSED, 0]]) {
            graph.setDoorState(0, state);
            const bus = new FakeNoiseBus();
            const hearing = new Hearing(graph);
            const { heard, onHear } = collect();
            bus.emit("gunshot", 0, 0, 14, 0.6);
            hearing.update(bus, null, hash, agents, onHear);
            expect(heard.length).toBe(expected);
        }
    });

    it("C4: the v7 radius scale carries gunshots, not footsteps; a door leaf damps by SOUND_COST.doorLeaf", () => {
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 18, z: 0 }, { x: 6, z: 0 }],
            edges: [{ a: 0, b: 1, door: 0 }, { a: 0, b: 2 }],
        });
        const { agents, hash } = placeAgents(graph, [{ node: 1 }, { node: 2 }]);
        const run = (scale, kind, radius) => {
            const bus = new FakeNoiseBus();
            const hearing = new Hearing(graph, { radiusScale: scale });
            const { heard, onHear } = collect();
            bus.emit(kind, 0, 0, radius, 0.6);
            hearing.update(bus, null, hash, agents, onHear);
            return heard;
        };
        // 18 m: out of reach of a 14 m shot, inside 14 × 1.6 = 22.4 m
        expect(run(1, "gunshot", 14).some((h) => h.id === 0)).toBe(false);
        expect(run(HEARING.v7RadiusScale, "gunshot", 14).some((h) => h.id === 0)).toBe(true);
        // footsteps keep their 4.5 m (node 2 is 6 m away)
        expect(run(HEARING.v7RadiusScale, "footstep", 4.5).some((h) => h.id === 1)).toBe(false);
        // a closed leaf (acoustics only) adds doorLeaf; a shut door (state CLOSED) adds doorClosed
        graph.setDoorAcoustics(0, true);
        const leaf = run(HEARING.v7RadiusScale, "gunshot", 14).find((h) => h.id === 0);
        expect(leaf.intensity).toBeCloseTo(1 - (18 + SOUND_COST.doorLeaf) / (14 * HEARING.v7RadiusScale), 6);
    });

    it("GAME-7: on v7 a pulse shot carries 2.2 × 14 m along the graph (kindScale), other kinds keep their reach", () => {
        // a corridor of nodes 2 m apart, a closed door leaf at 12 m (sound cost included)
        const nodes = [];
        const edges = [];
        for (let i = 0; i <= 20; i += 1) {
            nodes.push({ x: i * 2, z: 0 });
            if (i > 0) edges.push(i === 6 ? { a: i - 1, b: i, door: 0 } : { a: i - 1, b: i });
        }
        const graph = buildNavGraph({ nodes, edges });
        graph.setDoorAcoustics(0, true);
        const leaf = SOUND_COST.doorLeaf;
        // listeners: 23–28 m of sound (the S1/S5 rooms of the review), 30 m, and beyond 31 m
        const at = (sound) => Math.round((sound - leaf) / 2);
        const specs = [23, 25, 28, 30, 34].map((sound) => ({ node: at(sound) }));
        const { agents, hash } = placeAgents(graph, specs);
        const run = (kind, radius, loudness, options) => {
            const bus = new FakeNoiseBus();
            const hearing = new Hearing(graph, options);
            const { heard, onHear } = collect();
            bus.emit(kind, 0, 0, radius, loudness);
            hearing.update(bus, null, hash, agents, onHear);
            return heard;
        };
        const v7 = { radiusScale: HEARING.v7RadiusScale, kindScale: HEARING.kindScale, kindFalloff: HEARING.kindFalloff };
        expect(HEARING.v7RadiusScale * HEARING.kindScale.gunshot).toBeCloseTo(2.2, 6);
        expect(HEARING.kindFalloff.gunshot).toBeGreaterThan(0);
        expect(HEARING.kindFalloff.gunshot).toBeLessThan(1);
        const pulse = run("gunshot", WEAPONS.pulse.soundRadius, NOISE.gunshotLoudness.pulse, v7);
        const reach = WEAPONS.pulse.soundRadius * 2.2;
        const distances = agents.map((agent) => graph.x[agent.navNode] + leaf);
        expect(pulse.map((h) => h.id)).toEqual(distances.map((d, id) => (d <= reach ? id : -1)).filter((id) => id >= 0));
        expect(pulse.map((h) => h.id)).toEqual(expect.arrayContaining([0, 1, 2]));
        expect(pulse.some((h) => h.id === 4)).toBe(false); // > 31 m behind the leaf: nothing
        // loud over most of the reach: (1 − d / reach)^falloff, the reach itself is the same
        pulse.forEach((h) => expect(h.intensity).toBeCloseTo((1 - distances[h.id] / reach) ** HEARING.kindFalloff.gunshot, 6));
        const linear = run("gunshot", WEAPONS.pulse.soundRadius, NOISE.gunshotLoudness.pulse, { radiusScale: HEARING.v7RadiusScale, kindScale: HEARING.kindScale });
        expect(linear.map((h) => h.id)).toEqual(pulse.map((h) => h.id));
        linear.forEach((h, i) => expect(pulse[i].intensity).toBeGreaterThan(h.intensity));
        // three pulse shots 0.5 s apart: the listeners 23–28 m away go to investigate (awareness ≥
        // alert); with the linear shape they stayed below it (the review's finding)
        const afterBurst = (hits) => hits.map((h) => {
            const perception = createPerception();
            const memory = createMemory();
            const record = { kind: "gunshot", radius: reach, loudness: NOISE.gunshotLoudness.pulse, x: 0, z: 0 };
            for (let shot = 0; shot < 3; shot += 1) hearEvent(perception, memory, h.intensity, record, 10 + shot * 0.5, { rng: mulberry32(7) });
            return perception.awareness;
        });
        const burst = afterBurst(pulse);
        const burstLinear = afterBurst(linear);
        [0, 1, 2].forEach((id) => {
            expect(distances[id]).toBeGreaterThanOrEqual(23);
            expect(distances[id]).toBeLessThanOrEqual(28.5);
            expect(burst[id], `${distances[id]} m`).toBeGreaterThanOrEqual(PERCEPTION.alert + 0.05);
            expect(burstLinear[id], `${distances[id]} m linear`).toBeLessThan(PERCEPTION.alert);
        });
        // hearingIntensity: the shape only bends the curve, 0 beyond the reach either way
        expect(hearingIntensity(31, 14, 2.2, 0.4)).toBe(0);
        expect(hearingIntensity(0, 14, 2.2, 0.4)).toBe(1);
        expect(hearingIntensity(7, 14, 1, 1)).toBe(hearingIntensity(7, 14));
        // without kindScale (the pure module's default) only the world scale applies: 22.4 m
        expect(run("gunshot", WEAPONS.pulse.soundRadius, 0.6, { radiusScale: HEARING.v7RadiusScale })).toEqual([]);
        // footsteps, doors and creature sounds keep their reach (no kind scale)
        expect(HEARING.kindScale.footstep ?? 1).toBe(1);
        expect(HEARING.kindScale.door ?? 1).toBe(1);
        expect(HEARING.kindFalloff.footstep ?? 1).toBe(1);
        expect(HEARING.kindFalloff.door ?? 1).toBe(1);
        expect(run("door", 26, 0.3, v7)).toEqual(run("door", 26, 0.3, { radiusScale: HEARING.v7RadiusScale }));
        expect(run("creature", 23, 0.5, v7)).toEqual(run("creature", 23, 0.5, {}));
        // signals and the global alarm are never scaled
        const alarm = run("alarm", HEARING.globalAlarmRadius, 1, v7);
        expect(alarm).toHaveLength(agents.length);
    });

    it("footsteps (4.5 m) are heard only nearby", () => {
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 4, z: 0 }, { x: 0, z: 6 }],
            edges: [{ a: 0, b: 1 }, { a: 0, b: 2 }],
        });
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 1 }, { node: 2 }]);
        const { heard, onHear } = collect();
        bus.emit("footstep", 0, 0, NOISE.footstepRadius, NOISE.footstepLoudness);
        hearing.update(bus, null, hash, agents, onHear);
        expect(heard.map((entry) => entry.id)).toEqual([0]);
    });

    it("forEachSince does not skip samples between frames", () => {
        const graph = wallScene();
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 4 }]);
        const { onHear } = collect();
        bus.emit("gunshot", 0, 0, 14, 0.6);
        bus.emit("explosion", 30, 30, 32, 1);
        bus.emit("door", -20, 5, 8, 0.3, "world");
        hearing.update(bus, null, hash, agents, onHear);
        expect(hearing.lastSeq).toBe(3);
        bus.emit("impact", 10, -10, 6, 0.25);
        bus.emit("turret", -30, 0, 16, 0.7, "turret");
        hearing.consume(bus, null);
        hearing.consume(bus, null); // nothing new
        expect(hearing.lastSeq).toBe(5);
        expect(hearing.stats.samples).toBe(5);
        expect(hearing.pending).toBe(2); // the first three were propagated by update()
        hearing.process(hash, agents, onHear);
        expect(hearing.stats.propagations).toBe(5);
    });

    it("processes at most 4 propagations per frame, signals first", () => {
        const graph = wallScene();
        const bus = new FakeNoiseBus();
        const signals = new AiSignals();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 4 }, { node: 0 }]);
        const order = [];
        const onHear = (agent, intensity, record) => {
            if (agent.id === 0) order.push(record.kind);
        };
        for (let index = 0; index < 6; index += 1) bus.emit("impact", index * 5, 0, 6, 0.25);
        signals.emit("pack_call", 0, 1, null, 1, { x: 0, z: 0, node: 0 });
        expect(hearing.update(bus, signals, hash, agents, onHear)).toBe(4);
        expect(order[0]).toBe("pack_call");
        expect(hearing.pending).toBe(3);
        expect(hearing.frame.propagations).toBe(4);
    });

    it("an agent does not hear its own signal; exact positions travel with the record", () => {
        const graph = wallScene();
        const signals = new AiSignals();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 4 }, { node: 0 }]);
        const { heard, onHear } = collect();
        signals.emit("pack_call", 0, 10, null, 0, { x: 1, z: 2, node: 0 });
        expect(signals.items[signals.lastSeq % signals.items.length].radius).toBe(AI_SIGNALS.pack_call.radius);
        hearing.update(null, signals, hash, agents, onHear);
        expect(heard.map((entry) => entry.id)).toEqual([1]);
        expect(heard[0].isSignal).toBe(true);
        expect(heard[0].hasExact).toBe(true);
    });

    it("self-destruct alarm (radius 999) reaches everybody without a graph search", () => {
        const graph = wallScene();
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 3 }, { node: 4, x: 900, z: 900 }]);
        agents.push({ id: 2, dead: true, navNode: 0, distToNode: 0 });
        const { heard, onHear } = collect();
        bus.emit("alarm", 0, 0, 999, 1, "world");
        hearing.update(bus, null, hash, agents, onHear);
        expect(heard.map((entry) => entry.id).sort()).toEqual([0, 1]);
        expect(heard.every((entry) => entry.intensity === 1)).toBe(true);
        expect(hearing.stats.dijkstra).toBe(0);
    });
});

describe("hearing reaction", () => {
    it("hearing alone gives at most 0.95 awareness", () => {
        const graph = wallScene();
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 0 }]);
        const perception = createPerception();
        const memory = createMemory(2);
        const rng = mulberry32(3);
        bus.emit("gunshot", 0, 0, 28, 1.0);
        hearing.update(bus, null, hash, agents, (agent, intensity, record) => {
            hearEvent(perception, memory, intensity, record, 1, { rng, graph });
        });
        expect(perception.awareness).toBeCloseTo(HEARING.awarenessCap, 6);
        expect(memory.heard.valid).toBe(true);
        expect(memory.heard.node).toBe(0);
    });

    it("heard position error stays within (1 − I) × 6 m", () => {
        const rng = mulberry32(11);
        let maxError = 0;
        for (let trial = 0; trial < 500; trial += 1) {
            const perception = createPerception();
            const memory = createMemory(0);
            const intensity = rng() * 0.2;
            hearEvent(perception, memory, intensity, { kind: "gunshot", x: 5, z: 5, radius: 14, loudness: 0.6 }, 0, { rng });
            const error = Math.hypot(memory.heard.x - 5, memory.heard.z - 5);
            expect(error).toBeLessThanOrEqual((1 - intensity) * 6 + 1e-9);
            maxError = Math.max(maxError, error);
        }
        expect(maxError).toBeGreaterThan(3);
    });
});

describe("noise table and the real NoiseBus", () => {
    it("ai/defaults NOISE mirrors config/noise.js until F1 merges them", async () => {
        const { NOISE: CONFIG_NOISE } = await import("../../app/static/js/config/noise.js");
        Object.entries(CONFIG_NOISE).forEach(([key, value]) => {
            expect(NOISE[key]).toEqual(value);
        });
    });

    it("works with core/noise-bus.js (doc 05 4.3)", async () => {
        const { NoiseBus } = await import("../../app/static/js/core/noise-bus.js");
        const graph = wallScene();
        const bus = new NoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 3 }, { node: 4 }]);
        const { heard, onHear } = collect();
        bus.emit("gunshot", 0, 0, 14, 0.6, "player");
        hearing.update(bus, null, hash, agents, onHear);
        expect(heard.map((entry) => entry.id)).toEqual([1]);
        bus.clear();
        bus.emit("footstep", 0, 9, 4.5, 0.15, "player");
        hearing.update(bus, null, hash, agents, onHear);
        expect(hearing.lastSeq).toBe(bus.lastSeq);
        expect(heard.length).toBe(2);
    });
});

describe("hotfix v7.1: sound over props, clock restarts (AI-2)", () => {
    it("with open air between them the listener hears the straight distance, not the way round", () => {
        const graph = wallScene(); // node 3 is 3 m from the shot in a straight line, 25 m along the graph
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 3 }]);
        agents[0].pos = { x: agents[0].x, z: agents[0].z };
        const { heard, onHear } = collect();
        // a wall between: nothing (25 m > 14 m)
        bus.time = 1;
        bus.emit("gunshot", 0, 0, 14, 0.6, "player");
        hearing.update(bus, null, hash, agents, onHear);
        expect(heard).toEqual([]);
        // the same scene with a shelf instead of the wall: the runtime says "open air"
        const asked = [];
        hearing.direct = (sx, sz, lx, lz) => {
            asked.push([sx, sz, lx, lz]);
            return true;
        };
        bus.time = 2;
        bus.emit("gunshot", 0, 0, 14, 0.6, "player");
        hearing.update(bus, null, hash, agents, onHear);
        expect(asked).toEqual([[0, 0, 3, 0]]);
        expect(heard.length).toBe(1);
        expect(heard[0].intensity).toBeCloseTo(hearingIntensity(3, 14), 6);
        // the hook is asked only when the straight line is shorter and within the reach
        asked.length = 0;
        hearing.direct = (...args) => {
            asked.push(args);
            return false;
        };
        bus.time = 3;
        bus.emit("footstep", 0, 0, 2, 0.15, "player"); // 3 m away is beyond a 2 m × 1.6 reach? no: 3.2 m, asked and refused
        hearing.update(bus, null, hash, agents, onHear);
        expect(asked.length).toBe(1);
        expect(heard.length).toBe(1);
    });

    it("a sample older than the propagated one (the game clock restarted) is a new sound, not a repeat", () => {
        const graph = wallScene();
        const bus = new FakeNoiseBus();
        const hearing = new Hearing(graph);
        const { agents, hash } = placeAgents(graph, [{ node: 4 }]);
        const { heard, onHear } = collect();
        bus.time = 300;
        bus.emit("gunshot", 0, 0, 14, 0.6, "player");
        hearing.update(bus, null, hash, agents, onHear);
        expect(heard.length).toBe(1);
        // the same shot again within the merge window: one sound
        bus.time = 300.1;
        bus.emit("gunshot", 0, 0, 14, 0.6, "player");
        hearing.update(bus, null, hash, agents, onHear);
        expect(heard.length).toBe(1);
        // the clock starts again (a harness stepping the game with two clocks): heard, not swallowed
        bus.time = 2;
        bus.emit("gunshot", 0, 0, 14, 0.6, "player");
        hearing.update(bus, null, hash, agents, onHear);
        expect(heard.length).toBe(2);
        expect(hearing.stats.merged).toBe(1);
    });
});
