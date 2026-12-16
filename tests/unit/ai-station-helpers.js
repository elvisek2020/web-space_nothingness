// Station-like nav graphs for the C0b tests (rooms with node grids, door nodes
// and corridors). Not a test file itself.

import { buildNavGraph } from "../../app/static/js/ai/nav-graph.js";

/**
 * Builds a graph from rooms and corridors.
 * rooms: [{ cx, cz, half = 3, spacing = 3, tags?: (localIndex) → tags }]
 * corridors: [{ a, b, points: [[x, z], ...] (door A, …, door B), width = 2.4 }]
 * The first and last point of a corridor are door nodes; they connect to the
 * nearest node of room a / b. Returns { graph, nodes, roomNodes, doorNodes }.
 */
export function buildStation(rooms, corridors, { corridorStep = 4 } = {}) {
    const nodes = [];
    const edges = [];
    const roomNodes = rooms.map(() => []);
    const doorNodes = [];
    rooms.forEach((room, r) => {
        const half = room.half ?? 3;
        const spacing = room.spacing ?? 3;
        const count = Math.round((2 * half) / spacing) + 1;
        const base = nodes.length;
        let local = 0;
        for (let j = 0; j < count; j += 1) {
            for (let i = 0; i < count; i += 1) {
                nodes.push({
                    x: room.cx - half + i * spacing,
                    z: room.cz - half + j * spacing,
                    kind: "room",
                    room: r,
                    tags: room.tags ? room.tags(local) : 0,
                });
                roomNodes[r].push(base + local);
                if (i > 0) edges.push({ a: base + local - 1, b: base + local, width: 4 });
                if (j > 0) edges.push({ a: base + local - count, b: base + local, width: 4 });
                local += 1;
            }
        }
    });
    const nearestInRoom = (r, x, z) => {
        let best = -1;
        let bestD = Infinity;
        roomNodes[r].forEach((index) => {
            const d = Math.hypot(nodes[index].x - x, nodes[index].z - z);
            if (d < bestD) {
                bestD = d;
                best = index;
            }
        });
        return best;
    };
    corridors.forEach((corridor) => {
        const width = corridor.width ?? 2.4;
        const chain = [];
        corridor.points.forEach(([x, z], index) => {
            const isDoor = index === 0 || index === corridor.points.length - 1;
            if (index > 0) {
                // Intermediate corridor nodes every corridorStep metres.
                const [px, pz] = corridor.points[index - 1];
                const length = Math.hypot(x - px, z - pz);
                const steps = Math.max(1, Math.round(length / corridorStep));
                for (let s = 1; s < steps; s += 1) {
                    nodes.push({ x: px + ((x - px) * s) / steps, z: pz + ((z - pz) * s) / steps, kind: "corridor", room: -1 });
                    chain.push(nodes.length - 1);
                }
            }
            nodes.push({ x, z, kind: isDoor ? "door" : "corridor", room: -1 });
            chain.push(nodes.length - 1);
            if (isDoor) doorNodes.push(nodes.length - 1);
        });
        for (let i = 1; i < chain.length; i += 1) edges.push({ a: chain[i - 1], b: chain[i], width });
        const first = corridor.points[0];
        const last = corridor.points[corridor.points.length - 1];
        edges.push({ a: chain[0], b: nearestInRoom(corridor.a, first[0], first[1]), width });
        edges.push({ a: chain[chain.length - 1], b: nearestInRoom(corridor.b, last[0], last[1]), width });
    });
    return { graph: buildNavGraph({ nodes, edges, roomCount: rooms.length }), nodes, roomNodes, doorNodes };
}

/**
 * cols × rows rooms (9 × 9 m, 3 × 3 nodes) on a 21 m pitch, neighbours joined
 * by straight corridors through door nodes. skip(aRoom, bRoom) → true removes a link.
 */
export function roomGrid(cols, rows, { pitch = 21, skip = null, tags = null } = {}) {
    const rooms = [];
    for (let j = 0; j < rows; j += 1) {
        for (let i = 0; i < cols; i += 1) {
            const r = j * cols + i;
            rooms.push({ cx: i * pitch, cz: j * pitch, tags: tags ? (local) => tags(r, local) : null });
        }
    }
    const corridors = [];
    for (let j = 0; j < rows; j += 1) {
        for (let i = 0; i < cols; i += 1) {
            const r = j * cols + i;
            if (i + 1 < cols && !skip?.(r, r + 1)) {
                corridors.push({ a: r, b: r + 1, points: [[i * pitch + 4.5, j * pitch], [(i + 1) * pitch - 4.5, j * pitch]] });
            }
            if (j + 1 < rows && !skip?.(r, r + cols)) {
                corridors.push({ a: r, b: r + cols, points: [[i * pitch, j * pitch + 4.5], [i * pitch, (j + 1) * pitch - 4.5]] });
            }
        }
    }
    return buildStation(rooms, corridors);
}

/**
 * Two rooms joined by a short north corridor and a longer south corridor
 * (room 0 at x = 0, room 1 at x = 40): two doors into each room.
 */
export function ringStation() {
    return buildStation(
        [
            { cx: 0, cz: 0 },
            { cx: 40, cz: 0 },
        ],
        [
            { a: 0, b: 1, points: [[0, 4.5], [0, 14], [40, 14], [40, 4.5]] },
            { a: 0, b: 1, points: [[0, -4.5], [0, -16], [40, -16], [40, -4.5]] },
        ],
    );
}

/** Index of the node nearest to (x, z). */
export function nodeNear(graph, x, z) {
    return graph.nearestNode(x, z);
}
