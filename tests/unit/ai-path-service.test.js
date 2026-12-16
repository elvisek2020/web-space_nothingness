import { describe, expect, it } from "vitest";
import { DOOR_STATE } from "../../app/static/js/ai/defaults.js";
import { buildNavGraph } from "../../app/static/js/ai/nav-graph.js";
import { NO_PATH, PathService } from "../../app/static/js/ai/path-service.js";
import { gridGraph, mulberry32, randomGraph } from "./ai-helpers.js";

describe("PathService requests and cache", () => {
    it("serves a repeated query from the cache without another A* expansion", () => {
        const graph = gridGraph(6, 6);
        const service = new PathService(graph);
        expect(service.request({ agentId: 1, start: 0, goal: 35 })).toBe(false);
        expect(service.get(1)).toBeNull();
        expect(service.process(4)).toBe(1);
        const first = service.get(1);
        expect(first[0]).toBe(0);
        expect(first[first.length - 1]).toBe(35);

        const astarBefore = graph.stats.astar;
        const expandedBefore = graph.stats.expanded;
        expect(service.request({ agentId: 2, start: 0, goal: 35 })).toBe(true);
        expect(service.get(2)).toBe(first);
        expect(service.process(4)).toBe(0);
        expect(graph.stats.astar).toBe(astarBefore);
        expect(graph.stats.expanded).toBe(expandedBefore);
        expect(service.stats.cacheHits).toBe(1);
    });

    it("invalidates the cache after navVersion++ (door state change)", () => {
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 5, z: 8 }],
            edges: [{ a: 0, b: 1, door: 0 }, { a: 0, b: 2 }, { a: 2, b: 1 }],
        });
        const service = new PathService(graph);
        service.request({ agentId: 1, start: 0, goal: 1 });
        service.process();
        expect(Array.from(service.get(1))).toEqual([0, 1]);
        graph.setDoorState(0, DOOR_STATE.LOCKED);
        expect(service.request({ agentId: 1, start: 0, goal: 1 })).toBe(false);
        expect(service.process()).toBe(1);
        expect(Array.from(service.get(1))).toEqual([0, 2, 1]);
    });

    it("process(4) runs at most four searches, oldest requests first", () => {
        const graph = gridGraph(8, 8);
        const service = new PathService(graph);
        for (let agent = 0; agent < 10; agent += 1) {
            service.request({ agentId: agent, start: agent, goal: 63 - agent });
        }
        expect(service.process(4)).toBe(4);
        for (let agent = 0; agent < 10; agent += 1) {
            if (agent < 4) expect(service.get(agent)).not.toBeNull();
            else {
                expect(service.get(agent)).toBeNull();
                expect(service.isPending(agent)).toBe(true);
            }
        }
        expect(service.frame.searches).toBe(4);
        expect(service.process(4)).toBe(4);
        expect(service.process(4)).toBe(2);
        expect(service.process(4)).toBe(0);
    });

    it("a second request of the same agent overwrites the pending one", () => {
        const graph = gridGraph(6, 6);
        const service = new PathService(graph);
        service.request({ agentId: 7, start: 0, goal: 5 });
        service.request({ agentId: 8, start: 1, goal: 30 });
        service.request({ agentId: 7, start: 0, goal: 35 });
        expect(service.pending.size).toBe(2);
        expect(service.process(1)).toBe(1);
        // Agent 7 kept its (older) place in the queue but asks for the new goal.
        const path = service.get(7);
        expect(path[path.length - 1]).toBe(35);
        expect(service.get(8)).toBeNull();
    });

    it("LRU evicts the least recently used path", () => {
        const graph = gridGraph(6, 6);
        const service = new PathService(graph, { cacheSize: 3 });
        const ask = (agentId, start, goal) => {
            const hit = service.request({ agentId, start, goal });
            service.process();
            return hit;
        };
        expect(ask(1, 0, 35)).toBe(false); // A
        expect(ask(2, 1, 34)).toBe(false); // B
        expect(ask(3, 2, 33)).toBe(false); // C
        expect(ask(4, 0, 35)).toBe(true); // A is now most recent: order B, C, A
        expect(ask(5, 3, 32)).toBe(false); // D evicts B
        expect(service.cache.size).toBe(3);
        expect(ask(6, 2, 33)).toBe(true); // C still cached
        expect(ask(7, 1, 34)).toBe(false); // B was evicted
    });

    it("does not cache penalised requests and reports unreachable goals", () => {
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 50, z: 50 }],
            edges: [{ a: 0, b: 1 }],
        });
        const service = new PathService(graph);
        service.request({ agentId: 1, start: 0, goal: 1, penaltyKey: 9, penalty: () => 3 });
        service.process();
        expect(service.cache.size).toBe(0);
        expect(service.request({ agentId: 1, start: 0, goal: 1, penaltyKey: 9, penalty: () => 3 })).toBe(false);
        service.request({ agentId: 2, start: 0, goal: 2 });
        service.process();
        expect(service.get(2)).toBe(NO_PATH);
        expect(service.get(2).length).toBe(0);
    });

    it("keeps size classes and vent masks apart in the cache", () => {
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 5, z: 6 }],
            edges: [{ a: 0, b: 1, width: 1 }, { a: 0, b: 2 }, { a: 2, b: 1 }],
        });
        const service = new PathService(graph);
        service.request({ agentId: 1, start: 0, goal: 1, sizeClass: 0 });
        service.request({ agentId: 2, start: 0, goal: 1, sizeClass: 2 });
        service.process();
        expect(Array.from(service.get(1))).toEqual([0, 1]);
        expect(Array.from(service.get(2))).toEqual([0, 2, 1]);
    });

    it("cancel drops pending requests and results", () => {
        const graph = gridGraph(4, 4);
        const service = new PathService(graph);
        service.request({ agentId: 3, start: 0, goal: 15 });
        service.cancel(3);
        expect(service.process()).toBe(0);
        expect(service.get(3)).toBeNull();
    });
});

describe("PathService flow fields", () => {
    it("flowNextHop always leads to the player node", () => {
        const rng = mulberry32(2024);
        const graph = randomGraph(rng, { doors: 0, vents: 0, n: 80 });
        const service = new PathService(graph);
        const player = 17;
        expect(service.updateFlowFields(0.016, player, 0b0001)).toBe(1);
        expect(service.flowSource(0)).toBe(player);
        for (let v = 0; v < graph.N; v += 1) {
            const distance = service.flowDistance(0, v);
            if (!Number.isFinite(distance)) {
                expect(service.flowNextHop(0, v)).toBe(-1);
                continue;
            }
            let node = v;
            let previous = distance;
            let hops = 0;
            while (node !== player) {
                node = service.flowNextHop(0, node);
                expect(node).toBeGreaterThanOrEqual(0);
                const next = service.flowDistance(0, node);
                expect(next).toBeLessThan(previous);
                previous = next;
                hops += 1;
                expect(hops).toBeLessThanOrEqual(graph.N);
            }
        }
        expect(service.flowNextHop(0, player)).toBe(-1);
        expect(service.flowDistance(0, player)).toBe(0);
    });

    it("refreshes every 0.2 s, or after 0.1 s when the player node changes", () => {
        const graph = gridGraph(6, 6);
        const service = new PathService(graph);
        expect(service.updateFlowFields(0.016, 0, 0b0001)).toBe(1);
        expect(service.updateFlowFields(0.05, 0, 0b0001)).toBe(0);
        expect(service.updateFlowFields(0.03, 1, 0b0001)).toBe(0); // moved, but only 0.08 s old
        expect(service.updateFlowFields(0.03, 1, 0b0001)).toBe(1); // 0.11 s and moved
        expect(service.flowSource(0)).toBe(1);
        expect(service.updateFlowFields(0.1, 1, 0b0001)).toBe(0);
        expect(service.updateFlowFields(0.1, 1, 0b0001)).toBe(1); // 0.2 s
    });

    it("only active size classes get a field, per-class width filters apply", () => {
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 10, z: 0 }],
            edges: [{ a: 0, b: 1, width: 1.0 }],
        });
        const service = new PathService(graph);
        expect(service.updateFlowFields(0.016, 0, 0b0101)).toBe(2);
        expect(service.flowDistance(0, 1)).toBeCloseTo(10, 5);
        expect(service.flowDistance(1, 1)).toBe(Infinity); // inactive
        expect(service.flowDistance(2, 1)).toBe(Infinity); // too narrow for large
        expect(service.flowNextHop(2, 1)).toBe(-1);
    });
});
