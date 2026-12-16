import { describe, expect, it } from "vitest";
import {
    DOOR_STATE,
    NAV_COST,
    SIZE_CLASS,
    SIZE_CLASS_WIDTH,
    SOUND_COST,
} from "../../app/static/js/ai/defaults.js";
import { MinHeap, SEARCH_MODE, SOUND_SEARCH, buildNavGraph } from "../../app/static/js/ai/nav-graph.js";
import { gridGraph, mulberry32, randomGraph, referenceDijkstra } from "./ai-helpers.js";

describe("MinHeap", () => {
    it("pops keys in ascending order and grows when full", () => {
        const rng = mulberry32(7);
        const heap = new MinHeap(4);
        const keys = [];
        for (let index = 0; index < 200; index += 1) {
            const key = rng() * 100;
            keys.push(key);
            heap.push(index, key);
        }
        expect(heap.capacity).toBeGreaterThanOrEqual(200);
        const popped = [];
        while (heap.size > 0) {
            const item = heap.pop();
            expect(keys[item]).toBe(heap.lastKey);
            popped.push(heap.lastKey);
        }
        expect(popped).toEqual([...keys].sort((a, b) => a - b));
        expect(heap.pop()).toBe(-1);
    });
});

describe("NavGraph A*", () => {
    it("matches a reference Dijkstra on random graphs (50 seeds)", () => {
        for (let seed = 1; seed <= 50; seed += 1) {
            const rng = mulberry32(seed * 7919);
            const graph = randomGraph(rng);
            for (let door = 0; door < graph.doorCount; door += 1) {
                graph.setDoorState(door, Math.floor(rng() * 3));
            }
            for (let query = 0; query < 8; query += 1) {
                const start = Math.floor(rng() * graph.N);
                const goal = Math.floor(rng() * graph.N);
                const opts = { sizeClass: Math.floor(rng() * SIZE_CLASS_WIDTH.length), canVent: rng() < 0.5 };
                const reference = referenceDijkstra(graph, [[start, 0]], (k) =>
                    graph.walkCost(k, opts.sizeClass, opts.canVent, null),
                );
                const length = graph.astar(start, goal, opts);
                if (reference[goal] === Infinity) {
                    expect(length).toBe(0);
                    continue;
                }
                expect(length).toBeGreaterThan(0);
                expect(graph.lastPathCost).toBeCloseTo(reference[goal], 4);
                // The returned path is a valid chain whose edge costs sum to the cost.
                expect(graph.pathBuf[0]).toBe(start);
                expect(graph.pathBuf[length - 1]).toBe(goal);
                let sum = 0;
                for (let index = 1; index < length; index += 1) {
                    const k = graph.edgeBetween(graph.pathBuf[index - 1], graph.pathBuf[index]);
                    expect(k).toBeGreaterThanOrEqual(0);
                    sum += graph.walkCost(k, opts.sizeClass, opts.canVent, null);
                }
                expect(sum).toBeCloseTo(graph.lastPathCost, 4);
            }
        }
    });

    it("start === goal gives a one-node path", () => {
        const graph = gridGraph(3, 3);
        expect(Array.from(graph.findPath(4, 4))).toEqual([4]);
        expect(graph.lastPathCost).toBe(0);
    });

    it("width filter drops a narrow edge for large agents", () => {
        // 0 —(narrow, 1.6 m)— 2 directly, or 0 — 1 — 2 around (wide).
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 5, z: 5 }, { x: 10, z: 0 }],
            edges: [
                { a: 0, b: 2, width: 1.6 },
                { a: 0, b: 1, width: 4 },
                { a: 1, b: 2, width: 4 },
            ],
        });
        expect(SIZE_CLASS_WIDTH).toEqual([0.8, 1.55, 2.15, 2.6, 3.2]);
        expect(Array.from(graph.findPath(0, 2, { sizeClass: SIZE_CLASS.MEDIUM }))).toEqual([0, 2]);
        expect(Array.from(graph.findPath(0, 2, { sizeClass: SIZE_CLASS.LARGE }))).toEqual([0, 1, 2]);
        const tooNarrow = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 10, z: 0 }],
            edges: [{ a: 0, b: 1, width: 2 }],
        });
        expect(tooNarrow.findPath(0, 1, { sizeClass: SIZE_CLASS.HUGE })).toBeNull();
        // hotfix AI-3: a 3 m corridor carries the heavy bosses (2.6 m), not the queen (3.2 m)
        const sideCorridor = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 10, z: 0 }],
            edges: [{ a: 0, b: 1, width: 3 }],
        });
        expect(Array.from(sideCorridor.findPath(0, 1, { sizeClass: SIZE_CLASS.HEAVY }))).toEqual([0, 1]);
        expect(sideCorridor.findPath(0, 1, { sizeClass: SIZE_CLASS.HUGE })).toBeNull();
    });

    it("uses vent edges only with ventMask (canVent)", () => {
        // Floor route 0-1-2-3 is long, vent shortcut 0 →(entry) 4 →(vent) 5 →(entry) 3.
        const graph = buildNavGraph({
            nodes: [
                { x: 0, z: 0 },
                { x: 0, z: 30 },
                { x: 20, z: 30 },
                { x: 20, z: 0 },
                { x: 0, z: 0.5, kind: "vent" },
                { x: 20, z: 0.5, kind: "vent" },
            ],
            edges: [
                { a: 0, b: 1 },
                { a: 1, b: 2 },
                { a: 2, b: 3 },
                { a: 0, b: 4, kind: "vent-entry", width: 0.9 },
                { a: 4, b: 5, kind: "vent", width: 0.9 },
                { a: 5, b: 3, kind: "vent-entry", width: 0.9 },
            ],
        });
        expect(Array.from(graph.findPath(0, 3))).toEqual([0, 1, 2, 3]);
        expect(Array.from(graph.findPath(0, 3, { canVent: true }))).toEqual([0, 4, 5, 3]);
        expect(graph.lastPathCost).toBeCloseTo(0.5 + 20 + 0.5 + 2 * NAV_COST.ventEntry, 4);
        // Vents are too narrow for medium agents even with canVent.
        expect(Array.from(graph.findPath(0, 3, { canVent: true, sizeClass: SIZE_CLASS.MEDIUM }))).toEqual([0, 1, 2, 3]);
    });

    it("door states change walking cost and bump navVersion", () => {
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 10, z: 0 }],
            edges: [{ a: 0, b: 1, door: 0 }],
        });
        expect(graph.findPath(0, 1)).not.toBeNull();
        expect(graph.lastPathCost).toBeCloseTo(10, 5);
        const version = graph.navVersion;
        expect(graph.setDoorState(0, DOOR_STATE.CLOSED)).toBe(true);
        expect(graph.navVersion).toBe(version + 1);
        graph.findPath(0, 1);
        expect(graph.lastPathCost).toBeCloseTo(10 + NAV_COST.doorClosed, 5);
        expect(graph.setDoorState(0, DOOR_STATE.CLOSED)).toBe(false);
        expect(graph.navVersion).toBe(version + 1);
        graph.setDoorState(0, DOOR_STATE.LOCKED);
        expect(graph.findPath(0, 1)).toBeNull();
    });
});

describe("NavGraph dijkstraBounded", () => {
    it("respects maxDist exactly (reference comparison)", () => {
        for (let seed = 1; seed <= 20; seed += 1) {
            const rng = mulberry32(seed * 104729);
            const graph = randomGraph(rng, { doors: 0, vents: 0 });
            const source = Math.floor(rng() * graph.N);
            const maxDist = 20 + rng() * 60;
            const reference = referenceDijkstra(graph, [[source, 1.5]], (k) => graph.walkCost(k, 0, false, null));
            const state = graph.createSearchState();
            graph.dijkstraBounded([source, 1.5], maxDist, undefined, state);
            for (let v = 0; v < graph.N; v += 1) {
                if (reference[v] <= maxDist) {
                    expect(state.dist(v)).toBeCloseTo(reference[v], 4);
                } else {
                    expect(state.reached(v)).toBe(false);
                    expect(state.dist(v)).toBe(Infinity);
                }
            }
        }
    });

    it("penalises closed doors for walking and for sound, locked doors block walking", () => {
        const graph = buildNavGraph({
            nodes: [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 20, z: 0 }],
            edges: [{ a: 0, b: 1 }, { a: 1, b: 2, door: 0 }],
        });
        const state = graph.createSearchState();
        graph.setDoorState(0, DOOR_STATE.CLOSED);
        graph.dijkstraBounded(0, Infinity, undefined, state);
        expect(state.dist(2)).toBeCloseTo(20 + NAV_COST.doorClosed, 5);
        graph.dijkstraBounded(0, Infinity, SOUND_SEARCH, state);
        expect(state.dist(2)).toBeCloseTo(20 + SOUND_COST.doorClosed, 5);
        // With the door penalty the far node drops out of a 25 m sound bubble.
        graph.dijkstraBounded(0, 25, SOUND_SEARCH, state);
        expect(state.reached(2)).toBe(false);

        graph.setDoorState(0, DOOR_STATE.LOCKED);
        graph.dijkstraBounded(0, Infinity, undefined, state);
        expect(state.reached(2)).toBe(false);
        graph.dijkstraBounded(0, Infinity, { mode: SEARCH_MODE.SOUND }, state);
        expect(state.dist(2)).toBeCloseTo(20 + SOUND_COST.doorLocked, 5);
    });

    it("prev chain (flow next hop) always leads to the source", () => {
        for (let seed = 1; seed <= 10; seed += 1) {
            const rng = mulberry32(seed * 31337);
            const graph = randomGraph(rng, { doors: 0, vents: 0 });
            const source = Math.floor(rng() * graph.N);
            const state = graph.createSearchState();
            graph.dijkstraBounded(source, Infinity, { sizeClass: 0 }, state);
            for (let v = 0; v < graph.N; v += 1) {
                if (!state.reached(v)) continue;
                let node = v;
                let cost = 0;
                let hops = 0;
                while (node !== source) {
                    const next = state.prevOf(node);
                    expect(next).toBeGreaterThanOrEqual(0);
                    cost += graph.walkCost(graph.edgeBetween(next, node), 0, false, null);
                    node = next;
                    hops += 1;
                    expect(hops).toBeLessThanOrEqual(graph.N);
                }
                expect(cost).toBeCloseTo(state.dist(v), 4);
                expect(state.prevOf(source)).toBe(-1);
            }
        }
    });

    it("search states are independent (generation counters)", () => {
        const graph = gridGraph(5, 5);
        const a = graph.createSearchState();
        const b = graph.createSearchState();
        graph.dijkstraBounded(0, Infinity, undefined, a);
        graph.dijkstraBounded(24, 6, undefined, b);
        expect(a.dist(24)).toBeCloseTo(32, 5);
        expect(b.reached(0)).toBe(false);
        graph.astar(0, 24); // default state does not touch a or b
        expect(a.dist(24)).toBeCloseTo(32, 5);
    });
});

describe("NavGraph roomHops", () => {
    it("is symmetric, counts hops through doorway nodes and saturates at 255", () => {
        // Rooms 0..8 in a chain; each pair joined through a doorway node without a room.
        const nodes = [];
        const edges = [];
        for (let room = 0; room < 9; room += 1) nodes.push({ x: room * 10, z: 0, room });
        for (let room = 0; room < 8; room += 1) {
            nodes.push({ x: room * 10 + 5, z: 0, room: -1, kind: "door" });
            const door = nodes.length - 1;
            edges.push({ a: room, b: door }, { a: door, b: room + 1 });
        }
        const graph = buildNavGraph({ nodes, edges });
        expect(graph.roomCount).toBe(9);
        for (let a = 0; a < 9; a += 1) {
            for (let b = 0; b < 9; b += 1) {
                expect(graph.hops(a, b)).toBe(graph.hops(b, a));
                const expected = Math.abs(a - b) <= 6 ? Math.abs(a - b) : 255;
                expect(graph.hops(a, b)).toBe(expected);
            }
        }
    });

    it("ignores vents for sight hops and honours explicit room links", () => {
        const graph = buildNavGraph({
            nodes: [
                { x: 0, z: 0, room: 0 },
                { x: 40, z: 0, room: 1 },
                { x: 0, z: 1, kind: "vent" },
                { x: 40, z: 1, kind: "vent" },
            ],
            edges: [
                { a: 0, b: 2, kind: "vent-entry" },
                { a: 2, b: 3, kind: "vent" },
                { a: 3, b: 1, kind: "vent-entry" },
            ],
        });
        expect(graph.hops(0, 1)).toBe(255);
        const linked = buildNavGraph({
            nodes: [{ x: 0, z: 0, room: 0 }, { x: 40, z: 0, room: 1 }],
            edges: [],
            roomLinks: [[0, 1]],
        });
        expect(linked.hops(0, 1)).toBe(1);
        expect(linked.hops(1, 0)).toBe(1);
    });

    it("random graphs give symmetric hop tables", () => {
        const graph = randomGraph(mulberry32(99));
        for (let a = 0; a < graph.roomCount; a += 1) {
            for (let b = 0; b < graph.roomCount; b += 1) expect(graph.hops(a, b)).toBe(graph.hops(b, a));
        }
    });
});

describe("NavGraph nearestNode", () => {
    function bruteNearest(graph, x, z, filter = null, maxDist = Infinity) {
        let best = -1;
        let bestD2 = Infinity;
        for (let v = 0; v < graph.N; v += 1) {
            if (filter && !filter(v)) continue;
            const d2 = (graph.x[v] - x) ** 2 + (graph.z[v] - z) ** 2;
            if (d2 < bestD2 || (d2 === bestD2 && v < best)) {
                best = v;
                bestD2 = d2;
            }
        }
        return bestD2 <= maxDist * maxDist ? best : -1;
    }

    it("equals brute force (inside, outside the bounds, with a filter and a radius)", () => {
        for (let seed = 1; seed <= 10; seed += 1) {
            const rng = mulberry32(seed * 271);
            const graph = randomGraph(rng, { n: 120 });
            const evenOnly = (v) => v % 2 === 0;
            for (let query = 0; query < 200; query += 1) {
                const x = -30 + rng() * 160;
                const z = -30 + rng() * 160;
                expect(graph.nearestNode(x, z)).toBe(bruteNearest(graph, x, z));
                expect(graph.nearestNode(x, z, evenOnly)).toBe(bruteNearest(graph, x, z, evenOnly));
                expect(graph.nearestNode(x, z, null, 6)).toBe(bruteNearest(graph, x, z, null, 6));
            }
        }
    });

    it("reports the distance to the chosen node", () => {
        const graph = gridGraph(4, 4, 4);
        expect(graph.nearestNode(4.5, 4.2)).toBe(5);
        expect(graph.lastNearestDist).toBeCloseTo(Math.hypot(0.5, 0.2), 5);
        expect(graph.nearestNode(500, 500, null, 10)).toBe(-1);
        expect(graph.lastNearestDist).toBe(Infinity);
    });
});

describe("NavGraph performance sanity", () => {
    it("A* on a 24×24 grid stays far below a millisecond on average", () => {
        const graph = gridGraph(24, 24, 4);
        const rng = mulberry32(5);
        const started = performance.now();
        for (let index = 0; index < 1000; index += 1) {
            graph.astar(Math.floor(rng() * graph.N), Math.floor(rng() * graph.N));
        }
        const average = (performance.now() - started) / 1000;
        expect(average).toBeLessThan(1);
    });
});

describe("NavGraph nearestNode far from the graph", () => {
    it("stays exact and cheap for queries kilometres away", () => {
        const graph = gridGraph(10, 10, 4);
        const started = performance.now();
        for (let index = 0; index < 1000; index += 1) {
            expect(graph.nearestNode(5000 + index, -3000)).toBe(9);
        }
        expect(performance.now() - started).toBeLessThan(500);
        expect(graph.nearestNode(-1e5, 1e5)).toBe(90);
        expect(graph.nearestNode(-1e5, 1e5, null, 50)).toBe(-1);
        const empty = buildNavGraph({ nodes: [], edges: [] });
        expect(empty.nearestNode(1e6, 1e6)).toBe(-1);
    });
});
