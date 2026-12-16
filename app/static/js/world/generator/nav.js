// [B] G15 navigation of the v7 generator (02 §9.1–9.3, §9.6).
//
// Walkable nav graph (room grid nodes, corridor waypoints, door nodes, start,
// boss), shortest paths (Dijkstra on a CSR graph), patrol routes, spawn points
// and ceiling anchors for ceiling stalkers. Vents are separate (interior.js).
// Pure: no three, no DOM. Edge cost = Euclidean length via Math.sqrt.

import { ROOM_TYPES, ZONE_TYPES } from "../../config/world.js";
import { rectToWorld, rectWorldCenter } from "./plan-grid.js";
import { OPPOSITE, SIDE_DIR, doorSide, pointRectDistance } from "./features.js";
import { assignNavNodes, segmentClearance, walkCellCenter, walkIndex } from "./walk.js";

const EPS = 1e-6;
const MIN_CEILING_ANCHOR_Y = 2.4;

export const NAV_RULES = Object.freeze({
    roomInset: 1.2,
    spacing: 6,
    areaPerNodeLarge: 60,
    largeRoomArea: 150,
    nodeClearance: 0.68,
    doorNodeClearance: 0.45,
    shiftRadius: 1.5,
    dedup: 1.5,
    edgeMax: 9,
    edgeStep: 0.25,
    maxWidth: 8,
    doorLinks: 2,
});

// ------------------------------------------------------------ graph search

/** CSR adjacency of an undirected edge list. */
export function createGraph(nodeCount, edges) {
    const deg = new Int32Array(nodeCount + 1);
    for (const e of edges) {
        deg[e.a]++;
        deg[e.b]++;
    }
    const off = new Int32Array(nodeCount + 1);
    for (let i = 0; i < nodeCount; i++) off[i + 1] = off[i] + deg[i];
    const fill = off.slice(0, nodeCount);
    const to = new Int32Array(off[nodeCount]);
    const cost = new Float64Array(off[nodeCount]);
    const edge = new Int32Array(off[nodeCount]);
    edges.forEach((e, i) => {
        to[fill[e.a]] = e.b;
        cost[fill[e.a]] = e.cost;
        edge[fill[e.a]++] = i;
        to[fill[e.b]] = e.a;
        cost[fill[e.b]] = e.cost;
        edge[fill[e.b]++] = i;
    });
    return { n: nodeCount, off, to, cost, edge };
}

/**
 * Dijkstra from one or more sources. Options: target (early exit), blocked(v).
 * Returns { dist: Float64Array (Infinity = unreachable), prev: Int32Array }.
 */
export function dijkstra(graph, sources, { target = -1, blocked = null } = {}) {
    const { n, off, to, cost } = graph;
    const dist = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const done = new Uint8Array(n);
    // Binary heap of (dist, node) with lazy deletion; ties broken by node index.
    let hd = new Float64Array(64);
    let hn = new Int32Array(64);
    let size = 0;
    const less = (i, j) => hd[i] < hd[j] || (hd[i] === hd[j] && hn[i] < hn[j]);
    const swap = (i, j) => {
        const d = hd[i];
        hd[i] = hd[j];
        hd[j] = d;
        const v = hn[i];
        hn[i] = hn[j];
        hn[j] = v;
    };
    const push = (d, v) => {
        if (size === hd.length) {
            const nd = new Float64Array(size * 2);
            nd.set(hd);
            hd = nd;
            const nn = new Int32Array(size * 2);
            nn.set(hn);
            hn = nn;
        }
        hd[size] = d;
        hn[size] = v;
        let i = size++;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (!less(i, p)) break;
            swap(i, p);
            i = p;
        }
    };
    const pop = () => {
        const v = hn[0];
        size--;
        if (size > 0) {
            hd[0] = hd[size];
            hn[0] = hn[size];
            let i = 0;
            for (;;) {
                const l = 2 * i + 1;
                const r = l + 1;
                let m = i;
                if (l < size && less(l, m)) m = l;
                if (r < size && less(r, m)) m = r;
                if (m === i) break;
                swap(i, m);
                i = m;
            }
        }
        return v;
    };
    for (const s of Array.isArray(sources) ? sources : [sources]) {
        if (s < 0 || s >= n || (blocked && blocked(s))) continue;
        dist[s] = 0;
        push(0, s);
    }
    while (size > 0) {
        const v = pop();
        if (done[v]) continue;
        done[v] = 1;
        if (v === target) break;
        const dv = dist[v];
        for (let k = off[v]; k < off[v + 1]; k++) {
            const u = to[k];
            if (done[u] || (blocked && blocked(u))) continue;
            const nd = dv + cost[k];
            if (nd < dist[u] - 1e-12 || (Math.abs(nd - dist[u]) <= 1e-12 && v < prev[u])) {
                dist[u] = nd;
                prev[u] = v;
                push(nd, u);
            }
        }
    }
    return { dist, prev };
}

/** Node path source → target from a Dijkstra result (empty when unreachable). */
export function pathTo(result, target) {
    if (target < 0 || !Number.isFinite(result.dist[target])) return [];
    const out = [];
    for (let v = target; v >= 0; v = result.prev[v]) out.push(v);
    return out.reverse();
}

export function shortestPath(graph, a, b) {
    if (a === b) return [a];
    return pathTo(dijkstra(graph, a, { target: b }), b);
}

/** Nearest nav node of a world point (walk.navNode) and the walking estimate to it. */
export function nodeOfPoint(walk, nodes, x, z) {
    const k = walkIndex(walk, x, z);
    if (k < 0) return { node: -1, extra: Infinity };
    const v = walk.navNode[k];
    if (v < 0) return { node: -1, extra: Infinity };
    const n = nodes[v];
    return { node: v, extra: Math.sqrt((n.x - x) ** 2 + (n.z - z) ** 2) };
}

/** Graph distance from a Dijkstra result to a world point (node + straight remainder). */
export function distToPoint(result, walk, nodes, x, z) {
    const { node, extra } = nodeOfPoint(walk, nodes, x, z);
    if (node < 0) return Infinity;
    return result.dist[node] + extra;
}

// ------------------------------------------------------------- nav graph

function zoneWorld(plan, zone) {
    return rectToWorld(plan.grid, zone.rect);
}

/**
 * G15 nav graph. Needs zone anchors (features.js) and the walk grid.
 * Returns { nodes, edges } with dense indexes; writes walk.navNode.
 */
export function buildNav(plan, ctx) {
    const { walk, reach, features } = ctx;
    const R = NAV_RULES;
    const raw = [];
    const add = (kind, x, z, roomIndex, doorIndex, essential) => {
        raw.push({ kind, x, z, roomIndex, doorIndex, essential });
        return raw.length - 1;
    };
    const okCell = (k, zoneIndex, min) => k >= 0 && reach[k] && walk.clearance[k] >= min - EPS && walk.roomIndex[k] === zoneIndex + 1;
    const nearOk = (x, z, zoneIndex) => {
        const k = walkIndex(walk, x, z);
        if (okCell(k, zoneIndex, R.nodeClearance)) return { x, z };
        const r = Math.ceil(R.shiftRadius / walk.cellSize);
        if (k < 0) return null;
        const cx = k % walk.cols;
        const cz = (k - cx) / walk.cols;
        let best = null;
        let bestD = Infinity;
        for (let dz = -r; dz <= r; dz++) {
            for (let dx = -r; dx <= r; dx++) {
                const xx = cx + dx;
                const zz = cz + dz;
                if (xx < 0 || zz < 0 || xx >= walk.cols || zz >= walk.rows) continue;
                const kk = zz * walk.cols + xx;
                if (!okCell(kk, zoneIndex, R.nodeClearance)) continue;
                const c = walkCellCenter(walk, kk);
                const d = (c.x - x) ** 2 + (c.z - z) ** 2;
                if (d <= R.shiftRadius * R.shiftRadius + EPS && d < bestD) {
                    bestD = d;
                    best = c;
                }
            }
        }
        return best;
    };
    const tooClose = (x, z, zoneIndex) => raw.some((n) => n.roomIndex === zoneIndex && n.kind !== "door" && (n.x - x) ** 2 + (n.z - z) ** 2 < R.dedup * R.dedup);

    for (const zone of plan.rooms) {
        const w = zoneWorld(plan, zone);
        if (zone.zone === "room") {
            if (zone.index === plan.startRoom) add("start", features.playerStart.x, features.playerStart.z, zone.index, -1, true);
            add(zone.index === plan.bossRoom ? "boss" : "room", zone.anchor.x, zone.anchor.z, zone.index, -1, true);
            const inW = w.maxX - w.minX - 2 * R.roomInset;
            const inD = w.maxZ - w.minZ - 2 * R.roomInset;
            if (inW <= 0 || inD <= 0) continue;
            let nx = Math.max(1, Math.ceil(inW / R.spacing));
            let nz = Math.max(1, Math.ceil(inD / R.spacing));
            if (zone.area > R.largeRoomArea) {
                const need = Math.ceil(zone.area / R.areaPerNodeLarge) + 1;
                while (nx * nz < need) {
                    if (inW / nx >= inD / nz) nx++;
                    else nz++;
                }
            }
            for (let j = 0; j < nz; j++) {
                for (let i = 0; i < nx; i++) {
                    const px = w.minX + R.roomInset + (inW * (i + 0.5)) / nx;
                    const pz = w.minZ + R.roomInset + (inD * (j + 0.5)) / nz;
                    const p = nearOk(px, pz, zone.index);
                    if (!p || tooClose(p.x, p.z, zone.index)) continue;
                    add("room", p.x, p.z, zone.index, -1, false);
                }
            }
        } else if (zone.type === "junction") {
            const c = rectWorldCenter(plan.grid, zone.rect);
            add("waypoint", c.x, c.z, zone.index, -1, true);
        } else {
            const alongX = w.maxX - w.minX >= w.maxZ - w.minZ;
            const len = alongX ? w.maxX - w.minX : w.maxZ - w.minZ;
            const count = Math.max(1, Math.ceil(len / R.spacing));
            for (let i = 0; i < count; i++) {
                const t = (len * (i + 0.5)) / count;
                const x = alongX ? w.minX + t : (w.minX + w.maxX) / 2;
                const z = alongX ? (w.minZ + w.maxZ) / 2 : w.minZ + t;
                add("waypoint", x, z, zone.index, -1, true);
            }
        }
    }
    for (const door of plan.doors) add("door", door.x, door.z, door.a, door.index, true);

    // Approach nodes straight in front of every door on both sides (a diagonal
    // segment to a 2 m opening clips the jamb cells, clearance 0.667 < 0.68).
    for (const door of plan.doors) {
        if (door.variant === "portal") continue;
        const za = plan.rooms[door.a];
        const side = doorSide(door.rect, za.rect);
        if (!side) continue;
        const r = door.rect;
        const half = side === "north" || side === "south" ? (r.z1 - r.z0) / 2 : (r.x1 - r.x0) / 2;
        for (const [zi, dir] of [[door.a, SIDE_DIR[OPPOSITE[side]]], [door.b, SIDE_DIR[side]]]) {
            for (const off of [1.0, 1.5, 2.0]) {
                const x = door.x + dir.x * (half + off);
                const z = door.z + dir.z * (half + off);
                const k = walkIndex(walk, x, z);
                if (!okCell(k, zi, R.nodeClearance)) continue;
                if (raw.some((n) => n.roomIndex === zi && n.kind !== "door" && (n.x - x) ** 2 + (n.z - z) ** 2 < 1.0)) break;
                add(plan.rooms[zi].zone === "room" ? "room" : "waypoint", x, z, zi, -1, false);
                break;
            }
        }
    }

    // Edges inside zones (≤ 9 m, free segment).
    const edges = [];
    const edgeSet = new Set();
    const addEdge = (a, b, width, doorIndex) => {
        const [p, q] = a < b ? [a, b] : [b, a];
        const key = p * 65536 + q;
        if (edgeSet.has(key)) return false;
        edgeSet.add(key);
        const dx = raw[p].x - raw[q].x;
        const dz = raw[p].z - raw[q].z;
        edges.push({ a: p, b: q, cost: Math.sqrt(dx * dx + dz * dz), width, doorIndex });
        return true;
    };
    const free = (a, b, min) => {
        const c = segmentClearance(walk, raw[a].x, raw[a].z, raw[b].x, raw[b].z, R.edgeStep);
        return c >= min - EPS ? c : -1;
    };
    const byZone = new Map();
    raw.forEach((n, i) => {
        if (n.kind === "door") return;
        if (!byZone.has(n.roomIndex)) byZone.set(n.roomIndex, []);
        byZone.get(n.roomIndex).push(i);
    });
    for (const list of byZone.values()) {
        for (let i = 0; i < list.length; i++) {
            for (let j = i + 1; j < list.length; j++) {
                const a = list[i];
                const b = list[j];
                const d2 = (raw[a].x - raw[b].x) ** 2 + (raw[a].z - raw[b].z) ** 2;
                if (d2 > R.edgeMax * R.edgeMax) continue;
                const c = free(a, b, R.nodeClearance);
                if (c < 0) continue;
                addEdge(a, b, Math.min(R.maxWidth, 2 * c), -1);
            }
        }
    }
    // Door nodes ↔ nearest 1–2 nodes on both sides.
    raw.forEach((n, i) => {
        if (n.kind !== "door") return;
        const door = plan.doors[n.doorIndex];
        const min = Math.min(R.nodeClearance, door.width / 2);
        for (const zi of [door.a, door.b]) {
            const list = (byZone.get(zi) ?? []).slice().sort((p, q) => {
                const dp = (raw[p].x - n.x) ** 2 + (raw[p].z - n.z) ** 2;
                const dq = (raw[q].x - n.x) ** 2 + (raw[q].z - n.z) ** 2;
                return dp - dq || p - q;
            });
            let linked = 0;
            for (const m of list) {
                if (linked >= R.doorLinks) break;
                if (free(i, m, min) < 0) continue;
                addEdge(i, m, door.width, door.index);
                linked++;
            }
        }
    });

    // Connectivity repair: join stray nodes to the start component inside their
    // zone (straight segment, else a walk-grid path simplified into waypoints).
    const startRaw = raw.findIndex((n) => n.kind === "start");
    const reached = [];
    const adj = [];
    for (let i = 0; i < raw.length; i++) {
        reached.push(0);
        adj.push([]);
    }
    const link = (a, b, width, doorIndex) => {
        if (addEdge(a, b, width, doorIndex)) {
            adj[a].push(b);
            adj[b].push(a);
        }
    };
    for (const e of edges) {
        adj[e.a].push(e.b);
        adj[e.b].push(e.a);
    }
    const flood = (s0) => {
        const stack = [s0];
        reached[s0] = 1;
        while (stack.length) {
            const v = stack.pop();
            for (const u of adj[v]) {
                if (!reached[u]) {
                    reached[u] = 1;
                    stack.push(u);
                }
            }
        }
    };
    const segFree = (ax, az, bx, bz, min) => segmentClearance(walk, ax, az, bx, bz, R.edgeStep) >= min - EPS;
    const newNode = (x, z, zi) => {
        raw.push({ kind: plan.rooms[zi].zone === "room" ? "room" : "waypoint", x, z, roomIndex: zi, doorIndex: -1, essential: false });
        reached.push(0);
        adj.push([]);
        return raw.length - 1;
    };
    const bridge = (i, zones, min) => {
        const n = raw[i];
        const zoneSet = new Set(zones.map((z) => z + 1));
        const startK = walkIndex(walk, n.x, n.z);
        if (startK < 0) return false;
        const targetAt = new Map();
        for (const zi of zones) {
            for (const m of byZone.get(zi) ?? []) {
                if (!reached[m]) continue;
                const k = walkIndex(walk, raw[m].x, raw[m].z);
                if (k >= 0 && !targetAt.has(k)) targetAt.set(k, m);
            }
        }
        if (!targetAt.size) return false;
        const size = walk.cols * walk.rows;
        const prev = new Int32Array(size).fill(-2);
        const queue = [startK];
        prev[startK] = -1;
        let hitK = -1;
        let hitNode = -1;
        const ok = (k) => walk.cells[k] === 1 && walk.clearance[k] >= R.nodeClearance - EPS && zoneSet.has(walk.roomIndex[k]);
        for (let h = 0; h < queue.length && hitK < 0; h++) {
            const k = queue[h];
            const m = targetAt.get(k);
            if (m !== undefined) {
                const c = walkCellCenter(walk, k);
                if (k === startK || segFree(c.x, c.z, raw[m].x, raw[m].z, min)) {
                    hitK = k;
                    hitNode = m;
                    break;
                }
            }
            const x = k % walk.cols;
            const nb = [x > 0 ? k - 1 : -1, x < walk.cols - 1 ? k + 1 : -1, k - walk.cols, k + walk.cols];
            for (const u of nb) {
                if (u < 0 || u >= size || prev[u] !== -2 || !ok(u)) continue;
                prev[u] = k;
                queue.push(u);
            }
        }
        if (hitK < 0) return false;
        const cells = [];
        for (let k = hitK; k >= 0; k = prev[k]) cells.push(k);
        cells.reverse();
        // Points: the stray node, centres of the path cells after the first, the target node.
        const pts = [{ x: n.x, z: n.z, k: startK }];
        for (let t = 1; t < cells.length; t++) {
            const c = walkCellCenter(walk, cells[t]);
            pts.push({ x: c.x, z: c.z, k: cells[t] });
        }
        pts.push({ x: raw[hitNode].x, z: raw[hitNode].z, k: -1 });
        let cur = i;
        let j = 0;
        while (j < pts.length - 1) {
            let best = j + 1;
            for (let t = pts.length - 1; t > j + 1; t--) {
                if (segFree(pts[j].x, pts[j].z, pts[t].x, pts[t].z, min)) {
                    best = t;
                    break;
                }
            }
            if (best === pts.length - 1) {
                const c = segmentClearance(walk, raw[cur].x, raw[cur].z, raw[hitNode].x, raw[hitNode].z, R.edgeStep);
                link(cur, hitNode, Math.min(R.maxWidth, 2 * c), -1);
                break;
            }
            const q = pts[best];
            const v = newNode(q.x, q.z, walk.roomIndex[q.k] - 1);
            const c = segmentClearance(walk, raw[cur].x, raw[cur].z, q.x, q.z, R.edgeStep);
            link(cur, v, Math.min(R.maxWidth, 2 * c), -1);
            cur = v;
            j = best;
        }
        return true;
    };
    if (startRaw >= 0) flood(startRaw);
    for (let pass = 0; pass < 3; pass++) {
        let changed = false;
        const count = raw.length;
        for (let i = 0; i < count; i++) {
            if (reached[i]) continue;
            const n = raw[i];
            const door = n.kind === "door" ? plan.doors[n.doorIndex] : null;
            const zones = door ? [door.a, door.b] : [n.roomIndex];
            const min = door ? Math.min(R.nodeClearance, door.width / 2) : R.nodeClearance;
            const cand = [];
            for (const zi of zones) for (const m of byZone.get(zi) ?? []) if (reached[m]) cand.push(m);
            cand.sort((p, q) => (raw[p].x - n.x) ** 2 + (raw[p].z - n.z) ** 2 - ((raw[q].x - n.x) ** 2 + (raw[q].z - n.z) ** 2) || p - q);
            let joined = false;
            for (const m of cand.slice(0, 6)) {
                const c = free(i, m, min);
                if (c < 0) continue;
                link(i, m, door ? door.width : Math.min(R.maxWidth, 2 * c), door ? door.index : -1);
                joined = true;
                break;
            }
            if (!joined && (n.essential || n.kind === "room")) joined = bridge(i, zones, min);
            if (joined) {
                flood(i);
                changed = true;
            }
        }
        if (!changed) break;
    }
    const keep = raw.map((n, i) => reached[i] === 1 || n.essential);
    const remap = new Int32Array(raw.length).fill(-1);
    const nodes = [];
    raw.forEach((n, i) => {
        if (!keep[i]) return;
        remap[i] = nodes.length;
        const k = walkIndex(walk, n.x, n.z);
        nodes.push({
            index: nodes.length,
            id: `nav-${nodes.length}`,
            kind: n.kind,
            x: n.x,
            z: n.z,
            roomIndex: n.roomIndex,
            doorIndex: n.doorIndex,
            clearance: k >= 0 ? walk.clearance[k] : 0,
        });
    });
    const outEdges = edges
        .filter((e) => keep[e.a] && keep[e.b])
        .map((e) => ({ a: remap[e.a], b: remap[e.b], cost: e.cost, width: e.width, doorIndex: e.doorIndex }))
        .sort((p, q) => p.a - q.a || p.b - q.b);
    assignNavNodes(walk, nodes);
    return { nodes, edges: outEdges };
}

// ------------------------------------------------------------ patrol routes

const ZONE_WEIGHT = Object.freeze({ room: 2, corridor: 1, junction: 1, shaft: 0.5 });

function zoneAdjacency(plan) {
    const adj = plan.rooms.map(() => new Set());
    for (const d of plan.doors) {
        adj[d.a].add(d.b);
        adj[d.b].add(d.a);
    }
    return adj.map((s) => [...s].sort((a, b) => a - b));
}

function zonePath(adj, from, to, avoid) {
    if (from === to) return [from];
    const prev = new Int32Array(adj.length).fill(-2);
    prev[from] = -1;
    const queue = [from];
    for (let h = 0; h < queue.length; h++) {
        const v = queue[h];
        for (const u of adj[v]) {
            if (prev[u] !== -2 || (avoid.has(u) && u !== to)) continue;
            prev[u] = v;
            if (u === to) {
                const out = [];
                for (let x = to; x >= 0; x = prev[x]) out.push(x);
                return out.reverse();
            }
            queue.push(u);
        }
    }
    return null;
}

/**
 * Patrol routes (02 §9.2): ≥ ceil(rooms / 2) loops through zones; node lists are
 * closed loops on the nav graph (consecutive nodes share an edge, last → first too).
 */
export function planPatrolRoutes(plan, nav, graph, rng) {
    const adj = zoneAdjacency(plan);
    const rooms = plan.rooms.filter((z) => z.zone === "room");
    const excluded = new Set([plan.startRoom, plan.bossRoom]);
    for (const z of rooms) if (z.tags.includes("airlock")) excluded.add(z.index);
    const target = Math.ceil(rooms.length / 2);
    const cover = new Int32Array(plan.rooms.length);
    const nodesByZone = plan.rooms.map(() => []);
    for (const n of nav.nodes) if (n.kind !== "door") nodesByZone[n.roomIndex].push(n.index);
    const nearestNode = (zoneIndex, x, z) => {
        let best = -1;
        let bestD = Infinity;
        for (const v of nodesByZone[zoneIndex]) {
            const n = nav.nodes[v];
            const d = (n.x - x) ** 2 + (n.z - z) ** 2;
            if (d < bestD) {
                bestD = d;
                best = v;
            }
        }
        return best;
    };
    const routes = [];
    for (let pass = 0; pass < 2 && routes.length < target; pass++) {
        for (const start of rooms) {
            if (routes.length >= target) break;
            if (excluded.has(start.index)) continue;
            if (cover[start.index] >= (pass === 0 ? 2 : 3)) continue;
            const r = rng.fork(`patrol-${pass}-${start.index}`);
            const walkZones = [start.index];
            const inWalk = new Set(walkZones);
            const len = r.int(4, 8);
            let cur = start.index;
            while (walkZones.length < len) {
                const cands = adj[cur].filter((u) => !inWalk.has(u) && !excluded.has(u));
                const pick = r.weighted(cands, (u) => ZONE_WEIGHT[plan.rooms[u].zone] ?? 1);
                if (pick === undefined) break;
                walkZones.push(pick);
                inWalk.add(pick);
                cur = pick;
            }
            if (walkZones.length < 2) continue;
            const interior = new Set(walkZones.slice(1));
            for (const e of excluded) interior.add(e);
            let back = zonePath(adj, cur, start.index, interior);
            if (!back) back = zonePath(adj, cur, start.index, excluded) ?? [cur, start.index];
            const zones = walkZones.concat(back.slice(1, -1));
            // Key nodes per zone.
            const keys = [];
            for (const zi of zones) {
                const zone = plan.rooms[zi];
                if (zone.zone === "room") {
                    const pts = zone.patrolPoints.length ? zone.patrolPoints : [zone.anchor];
                    const a = nearestNode(zi, pts[0].x, pts[0].z);
                    if (a >= 0) keys.push(a);
                    if (pts.length > 1) {
                        let far = pts[1];
                        let farD = -1;
                        for (const p of pts.slice(1)) {
                            const d = (p.x - pts[0].x) ** 2 + (p.z - pts[0].z) ** 2;
                            if (d > farD) {
                                farD = d;
                                far = p;
                            }
                        }
                        const b = nearestNode(zi, far.x, far.z);
                        if (b >= 0 && b !== a) keys.push(b);
                    }
                } else {
                    const c = rectWorldCenter(plan.grid, zone.rect);
                    const a = nearestNode(zi, c.x, c.z);
                    if (a >= 0) keys.push(a);
                }
            }
            if (keys.length < 2) continue;
            const nodeIndexes = [];
            let ok = true;
            for (let i = 0; i < keys.length; i++) {
                const a = keys[i];
                const b = keys[(i + 1) % keys.length];
                const path = shortestPath(graph, a, b);
                if (!path.length) {
                    ok = false;
                    break;
                }
                for (let k = 0; k < path.length - 1; k++) {
                    if (nodeIndexes[nodeIndexes.length - 1] !== path[k]) nodeIndexes.push(path[k]);
                }
            }
            if (!ok || nodeIndexes.length < 2) continue;
            while (nodeIndexes.length > 1 && nodeIndexes[nodeIndexes.length - 1] === nodeIndexes[0]) nodeIndexes.pop();
            const nodeZones = new Set(nodeIndexes.map((v) => nav.nodes[v].roomIndex));
            for (const zi of zones) nodeZones.add(zi);
            let ceilingOk = true;
            for (const zi of nodeZones) {
                const zone = plan.rooms[zi];
                if (zone.zone === "shaft" || zone.ceilingY < 4.8 - EPS) ceilingOk = false;
            }
            for (const zi of new Set(zones)) cover[zi]++;
            routes.push({ id: `patrol-${routes.length}`, roomIndexes: zones, nodeIndexes, loop: true, ceilingOk });
        }
    }
    return routes;
}

// ------------------------------------------------------------------- spawn

/**
 * Spawn points (02 §9.3): 2.5 m lattice cells with clearance ≥ 1.0, ≥ 1.5 m
 * from doors, outside start / arena / airlock, ≥ 25 m from the start along the
 * graph and ≥ SPAWN_SAFE_RADIUS (15 m) in a straight line. Sorted by weight
 * (desc) then cell index, at most WORLD_GEN.spawn.maxPoints.
 */
export function planSpawn(plan, ctx, startResult, nodes) {
    const { walk, reach, params, features } = ctx;
    const S = params.spawn;
    const safe = ctx.options?.spawnSafeRadius ?? 15;
    const step = Math.round(S.lattice / walk.cellSize);
    const off = Math.floor(step / 2);
    const doorRects = plan.doors.map((d) => rectToWorld(plan.grid, d.rect));
    const excluded = new Set([plan.startRoom, plan.bossRoom]);
    for (const z of plan.rooms) if (z.tags.includes("airlock")) excluded.add(z.index);
    const start = features.playerStart;
    const pts = [];
    for (let wz = off; wz < walk.rows; wz += step) {
        for (let wx = off; wx < walk.cols; wx += step) {
            const k = wz * walk.cols + wx;
            if (!reach[k] || walk.clearance[k] < S.minClearance - EPS) continue;
            const zi = walk.roomIndex[k] - 1;
            if (zi < 0 || excluded.has(zi)) continue;
            const zone = plan.rooms[zi];
            const base = zone.zone === "room" ? ROOM_TYPES[zone.type]?.spawnWeight ?? 0 : ZONE_TYPES[zone.type]?.spawnWeight ?? 0;
            if (base <= 0) continue;
            const c = walkCellCenter(walk, k);
            let doorDist = Infinity;
            for (const r of doorRects) doorDist = Math.min(doorDist, pointRectDistance(c.x, c.z, r));
            if (doorDist < S.doorMargin) continue;
            if ((c.x - start.x) ** 2 + (c.z - start.z) ** 2 < safe * safe) continue;
            const d = distToPoint(startResult, walk, nodes, c.x, c.z);
            if (!(d >= S.minPathFromStart)) continue;
            const lair = zone.tags.includes("lair");
            pts.push({
                x: c.x,
                z: c.z,
                roomIndex: zi,
                weight: Math.round(base * (lair ? 1.5 : 1) * 1000) / 1000,
                stalkerOk: zone.ceilingY >= 5.0 - EPS && zone.zone !== "shaft" && doorDist >= 2,
                lair,
                k,
            });
        }
    }
    pts.sort((a, b) => b.weight - a.weight || a.k - b.k);
    return { points: pts.slice(0, S.maxPoints).map(({ k, ...p }) => p) };
}

// ---------------------------------------------------------- ceiling anchors

/**
 * Ceiling anchors (02 §9.6, §4.4): zones with ceilingY ≥ 4.8 (no shafts),
 * points every ≤ 4 m, ≥ 1.2 m from walls (clearance), y = ceilingY − 1.55,
 * capped at door.height − 0.6 within 1.5 m of a door; anchors that the cap
 * would push below 2.4 m (shaft hatches) are skipped.
 */
export function planCeilingAnchors(plan, ctx) {
    const { walk, reach, params } = ctx;
    const spacing = params.stalkerAnchorSpacing;
    const drop = params.stalkerAnchorDrop;
    const out = [];
    for (const zone of plan.rooms) {
        if (zone.zone === "shaft" || zone.ceilingY < params.stalkerMinCeiling - EPS) continue;
        const w = rectToWorld(plan.grid, zone.rect);
        const W = w.maxX - w.minX - 2.4;
        const D = w.maxZ - w.minZ - 2.4;
        if (W < 0 || D < 0) continue;
        const nx = Math.max(1, Math.ceil(W / spacing));
        const nz = Math.max(1, Math.ceil(D / spacing));
        const doors = zone.doorIds.map((i) => plan.doors[i]);
        for (let j = 0; j < nz; j++) {
            for (let i = 0; i < nx; i++) {
                const x = w.minX + 1.2 + (W * (i + 0.5)) / nx;
                const z = w.minZ + 1.2 + (D * (j + 0.5)) / nz;
                const k = walkIndex(walk, x, z);
                if (k < 0 || !reach[k] || walk.clearance[k] < 1.2 - EPS) continue;
                let y = zone.ceilingY - drop;
                for (const d of doors) {
                    if (pointRectDistance(x, z, rectToWorld(plan.grid, d.rect)) <= 1.5) y = Math.min(y, d.height - 0.6);
                }
                // Next to a shaft hatch (2.4 m) the cap would put a "ceiling" stalker at head height: skip.
                if (y < MIN_CEILING_ANCHOR_Y - EPS) continue;
                out.push({ x, y, z });
            }
        }
    }
    return out;
}

