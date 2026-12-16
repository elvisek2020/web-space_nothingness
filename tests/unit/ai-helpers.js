// Shared helpers for the ai-*.test.js unit tests (not a test file itself).

import { buildNavGraph } from "../../app/static/js/ai/nav-graph.js";

/** Deterministic mulberry32 in [0, 1). */
export function mulberry32(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** w × h grid graph with `spacing` metres, 4-neighbourhood, rooms = one per row. */
export function gridGraph(w, h, spacing = 4, edgeWidth = 4) {
    const nodes = [];
    const edges = [];
    for (let j = 0; j < h; j += 1) {
        for (let i = 0; i < w; i += 1) {
            nodes.push({ x: i * spacing, z: j * spacing, room: j });
            const id = j * w + i;
            if (i > 0) edges.push({ a: id - 1, b: id, width: edgeWidth });
            if (j > 0) edges.push({ a: id - w, b: id, width: edgeWidth });
        }
    }
    return buildNavGraph({ nodes, edges });
}

/**
 * Random connected graph: random positions in size × size, random spanning tree
 * plus extra edges. Lengths ≥ euclid, random widths, some door and vent edges.
 */
export function randomGraph(rng, { n = 60, extra = 80, size = 100, doors = 6, vents = 4 } = {}) {
    const nodes = [];
    for (let index = 0; index < n; index += 1) {
        nodes.push({ x: rng() * size, z: rng() * size, room: Math.floor(rng() * 8) });
    }
    const edges = [];
    const seen = new Set();
    const addEdge = (a, b, fields = {}) => {
        if (a === b) return;
        const key = a < b ? `${a}-${b}` : `${b}-${a}`;
        if (seen.has(key)) return;
        seen.add(key);
        const euclid = Math.hypot(nodes[a].x - nodes[b].x, nodes[a].z - nodes[b].z);
        edges.push({ a, b, len: euclid * (1 + rng() * 0.5), width: 0.6 + rng() * 3.4, ...fields });
    };
    for (let index = 1; index < n; index += 1) addEdge(index, Math.floor(rng() * index));
    for (let index = 0; index < extra; index += 1) addEdge(Math.floor(rng() * n), Math.floor(rng() * n));
    for (let index = 0; index < doors && index < edges.length; index += 1) {
        edges[Math.floor(rng() * edges.length)].door = index;
    }
    for (let index = 0; index < vents && index < edges.length; index += 1) {
        const edge = edges[Math.floor(rng() * edges.length)];
        if (edge.door === undefined) edge.kind = rng() < 0.5 ? "vent" : "vent-entry";
    }
    return buildNavGraph({ nodes, edges, doorCount: doors });
}

/** Reference O(N²) Dijkstra over an arbitrary directed edge cost function. */
export function referenceDijkstra(graph, sources, costOf) {
    const dist = new Float64Array(graph.N).fill(Infinity);
    const done = new Uint8Array(graph.N);
    sources.forEach(([node, d]) => {
        dist[node] = Math.min(dist[node], d);
    });
    for (;;) {
        let u = -1;
        for (let v = 0; v < graph.N; v += 1) {
            if (!done[v] && dist[v] < Infinity && (u < 0 || dist[v] < dist[u])) u = v;
        }
        if (u < 0) break;
        done[u] = 1;
        for (let k = graph.off[u]; k < graph.off[u + 1]; k += 1) {
            const cost = costOf(k);
            if (cost === Infinity) continue;
            const v = graph.to[k];
            if (dist[u] + cost < dist[v]) dist[v] = dist[u] + cost;
        }
    }
    return dist;
}

/**
 * Test double of NoiseBus from doc 05 (4.3): ring buffer, reused sample objects,
 * emit() → seq, forEachSince(seq, fn) → last seq, time set by the loop.
 */
export class FakeNoiseBus {
    constructor(capacity = 64) {
        this.samples = Array.from({ length: capacity }, () => ({
            seq: 0, kind: "gunshot", x: 0, z: 0, radius: 0, loudness: 0, source: "player", time: 0,
        }));
        this.time = 0;
        this._seq = 0;
    }

    get lastSeq() {
        return this._seq;
    }

    emit(kind, x, z, radius, loudness = 1, source = "player") {
        this._seq += 1;
        const sample = this.samples[this._seq % this.samples.length];
        sample.seq = this._seq;
        sample.kind = kind;
        sample.x = x;
        sample.z = z;
        sample.radius = radius;
        sample.loudness = loudness;
        sample.source = source;
        sample.time = this.time;
        return this._seq;
    }

    forEachSince(seq, fn) {
        const first = Math.max(seq + 1, this._seq - this.samples.length + 1);
        for (let s = first; s <= this._seq; s += 1) fn(this.samples[s % this.samples.length]);
        return this._seq;
    }

    clear() {
        this._seq = 0;
    }
}

/** Distance from point (px, pz) to segment a–b. */
export function pointSegmentDistance(px, pz, ax, az, bx, bz) {
    const dx = bx - ax;
    const dz = bz - az;
    const len2 = dx * dx + dz * dz;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2)) : 0;
    return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}
