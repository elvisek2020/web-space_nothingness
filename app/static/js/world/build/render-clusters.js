// [B] Render clusters of the v7 station (B6, 01 §5 draw-call budget): neighbouring
// corridor and junction zones joined by open passages share one set of meshes (one
// mesh per material for the whole cluster). The cluster is drawn when any of its
// zones is visible (world/visibility.js), so culling stays conservative; rooms are
// always clusters of their own. Pure: no three.js, no DOM.
//
// Why: a junction sees 12–16 corridor zones down the corridors, each with ~9 meshes
// (floor or grate, ceiling, three wall bands, trim, light strip, pipes, signs). Zone
// by zone that is 140–165 draw calls in S9 (01 §5: main pass ≤ 160 high, ≤ 130 low).
// Triangles are cheap there (≤ 20 k visible), so bigger corridor meshes trade a few
// thousand extra triangles for a third of the draw calls.

/**
 * Cluster rules: zone kinds that may join, the longest side of the cluster's bounding
 * box (m) and the member limit. maxExtent 26 lets a junction take its 22 m arms
 * without chaining two junctions (overdraw behind walls stays bounded).
 */
export const RENDER_CLUSTER = Object.freeze({
    zones: Object.freeze(["corridor", "junction"]),
    maxExtent: 26,
    maxMembers: 6,
});

function rectOf(room) {
    if (room.rect) return { x0: room.rect.x0, x1: room.rect.x1, z0: room.rect.z0, z1: room.rect.z1 };
    const b = room.bounds;
    return { x0: b.minX, x1: b.maxX, z0: b.minZ, z1: b.maxZ };
}

/**
 * Deterministic greedy clustering. Junctions seed first (they are the hubs), then
 * corridors; a seed takes unassigned eligible neighbours over open passages
 * (breadth first, lowest index first) while the union box stays within maxExtent.
 * @param {Array<{ zone: string, rect?: object, bounds?: object }>} rooms plan.rooms or world.rooms (index order)
 * @param {Array<{ a: number|string, b: number|string, kind: string }>} doors plan.doors (a/b = zone index)
 *   or world.doors (a/b = room id, mapped through `indexOf`)
 * @param {{ zones?: string[], maxExtent?: number, maxMembers?: number, indexOf?: (id: any) => number }} [rules]
 * @returns {{ clusterOf: Int32Array, clusters: number[][] }} clusters[k] = zone indices (ascending)
 */
export function renderClusters(rooms, doors, rules = {}) {
    const zones = rules.zones ?? RENDER_CLUSTER.zones;
    const maxExtent = rules.maxExtent ?? RENDER_CLUSTER.maxExtent;
    const maxMembers = rules.maxMembers ?? RENDER_CLUSTER.maxMembers;
    const indexOf = rules.indexOf ?? ((value) => value);
    const count = rooms.length;
    const eligible = new Uint8Array(count);
    rooms.forEach((room, index) => {
        if (zones.includes(room.zone)) eligible[index] = 1;
    });
    const neighbours = Array.from({ length: count }, () => []);
    for (const door of doors ?? []) {
        if (door.kind !== "open") continue;
        const a = indexOf(door.a);
        const b = indexOf(door.b);
        if (!(a >= 0 && b >= 0 && a < count && b < count) || a === b) continue;
        if (!eligible[a] || !eligible[b]) continue;
        neighbours[a].push(b);
        neighbours[b].push(a);
    }
    neighbours.forEach((list) => list.sort((p, q) => p - q));
    const clusterOf = new Int32Array(count).fill(-1);
    const clusters = [];
    const order = [];
    for (let index = 0; index < count; index += 1) if (eligible[index] && rooms[index].zone === "junction") order.push(index);
    for (let index = 0; index < count; index += 1) if (eligible[index] && rooms[index].zone !== "junction") order.push(index);
    for (const seed of order) {
        if (clusterOf[seed] >= 0) continue;
        const id = clusters.length;
        const members = [seed];
        clusterOf[seed] = id;
        const box = rectOf(rooms[seed]);
        const queue = [seed];
        for (let head = 0; head < queue.length && members.length < maxMembers; head += 1) {
            for (const next of neighbours[queue[head]]) {
                if (clusterOf[next] >= 0 || members.length >= maxMembers) continue;
                const r = rectOf(rooms[next]);
                const x0 = Math.min(box.x0, r.x0);
                const x1 = Math.max(box.x1, r.x1);
                const z0 = Math.min(box.z0, r.z0);
                const z1 = Math.max(box.z1, r.z1);
                if (Math.max(x1 - x0, z1 - z0) > maxExtent + 1e-9) continue;
                box.x0 = x0;
                box.x1 = x1;
                box.z0 = z0;
                box.z1 = z1;
                clusterOf[next] = id;
                members.push(next);
                queue.push(next);
            }
        }
        members.sort((p, q) => p - q);
        clusters.push(members);
    }
    for (let index = 0; index < count; index += 1) {
        if (clusterOf[index] < 0) clusters.push([index]);
    }
    // Stable order by the lowest member (scene order follows the zones).
    clusters.sort((p, q) => p[0] - q[0]);
    clusters.forEach((members, id) => {
        for (const index of members) clusterOf[index] = id;
    });
    return { clusterOf, clusters };
}
