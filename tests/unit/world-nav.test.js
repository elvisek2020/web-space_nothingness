// [B] v7 navigation (02 §9, §18.1): nodes on free floor, connectivity, free
// edges, node density, patrol loops, ceilingOk, spawn distances, vents,
// ceiling anchors and the critical path (V8). 9 sectors × 5 seeds.
import { describe, expect, it } from "vitest";

import { createGraph, dijkstra, distToPoint } from "../../app/static/js/world/generator/nav.js";
import { segmentClearance } from "../../app/static/js/world/generator/walk.js";
import { generateMatrix, optionsFor, walkCell } from "./world-helpers.js";

const MATRIX = generateMatrix(5);
const ALL = MATRIX.flatMap((m) => m.plans.map((p) => ({ sector: m.sector, layout: m.layout, ...p })));
const KINDS = new Set(["room", "door", "waypoint", "start", "boss"]);
const EPS = 1e-6;

const graphOf = (plan) => createGraph(plan.nav.nodes.length, plan.nav.edges);
const startNode = (plan) => plan.nav.nodes.findIndex((n) => n.kind === "start");
const tagOf = (sector, seed) => `S${sector} seed ${seed}`;

describe("world nav v7: nodes and edges", () => {
    it("puts every node on free floor (clearance ≥ 0.68, doors ≥ 0.45) with dense indexes", () => {
        for (const { sector, seed, plan } of ALL) {
            const { nodes } = plan.nav;
            expect(nodes.length, tagOf(sector, seed)).toBeLessThanOrEqual(900);
            expect(nodes.filter((n) => n.kind === "start")).toHaveLength(1);
            expect(nodes.filter((n) => n.kind === "boss")).toHaveLength(1);
            const ids = new Set();
            nodes.forEach((n, i) => {
                expect(n.index).toBe(i);
                expect(n.id).toBe(`nav-${i}`);
                ids.add(n.id);
                expect(KINDS.has(n.kind), n.kind).toBe(true);
                expect(plan.rooms[n.roomIndex], `${n.id} roomIndex`).toBeTruthy();
                const k = walkCell(plan.walk, n.x, n.z);
                expect(k).toBeGreaterThanOrEqual(0);
                expect(plan.walk.cells[k], `${tagOf(sector, seed)} ${n.id}`).toBeGreaterThanOrEqual(1);
                expect(plan.walk.clearance[k]).toBeGreaterThanOrEqual((n.kind === "door" ? 0.45 : 0.68) - EPS);
                expect(n.clearance).toBe(plan.walk.clearance[k]);
                if (n.kind === "door") {
                    const d = plan.doors[n.doorIndex];
                    expect(n.x).toBe(d.x);
                    expect(n.z).toBe(d.z);
                    expect(n.roomIndex).toBe(d.a);
                } else {
                    expect(n.doorIndex).toBe(-1);
                    expect(plan.walk.roomIndex[k] - 1, `${n.id} lies in its zone`).toBe(n.roomIndex);
                }
            });
            expect(ids.size).toBe(nodes.length);
            const boss = nodes.find((n) => n.kind === "boss");
            expect(boss.roomIndex).toBe(plan.bossRoom);
            expect(boss.x).toBe(plan.features.arena.center.x);
            expect(boss.z).toBe(plan.features.arena.center.z);
            const start = nodes.find((n) => n.kind === "start");
            expect(start.x).toBe(plan.features.playerStart.x);
            expect(start.roomIndex).toBe(plan.startRoom);
            // Every door has exactly one node, every zone at least one non-door node.
            for (const d of plan.doors) expect(nodes.filter((n) => n.kind === "door" && n.doorIndex === d.index)).toHaveLength(1);
            for (const z of plan.rooms) expect(nodes.some((n) => n.kind !== "door" && n.roomIndex === z.index), `${tagOf(sector, seed)} ${z.id}`).toBe(true);
        }
    });

    it("is connected: every node, room and the arena are reachable from the start", () => {
        for (const { sector, seed, plan } of ALL) {
            const r = dijkstra(graphOf(plan), startNode(plan));
            const lost = plan.nav.nodes.filter((n) => !Number.isFinite(r.dist[n.index]));
            expect(lost.map((n) => n.id), tagOf(sector, seed)).toEqual([]);
        }
    });

    it("has free edges (0.25 m samples, clearance ≥ min(0.68, width/2)) with Euclidean costs", () => {
        for (const { sector, seed, plan } of ALL) {
            const { nodes, edges } = plan.nav;
            const keys = new Set();
            for (const e of edges) {
                const a = nodes[e.a];
                const b = nodes[e.b];
                expect(e.a).toBeLessThan(e.b);
                const key = `${e.a}-${e.b}`;
                expect(keys.has(key)).toBe(false);
                keys.add(key);
                expect(e.cost).toBeCloseTo(Math.sqrt((a.x - b.x) ** 2 + (a.z - b.z) ** 2), 9);
                expect(e.width).toBeGreaterThan(0);
                expect(e.width).toBeLessThanOrEqual(8);
                const c = segmentClearance(plan.walk, a.x, a.z, b.x, b.z, 0.25);
                expect(c, `${tagOf(sector, seed)} ${a.id}–${b.id}`).toBeGreaterThanOrEqual(Math.min(0.68, e.width / 2) - EPS);
                if (e.doorIndex >= 0) {
                    const d = plan.doors[e.doorIndex];
                    expect(e.width).toBe(d.width);
                    expect(a.doorIndex === d.index || b.doorIndex === d.index).toBe(true);
                } else {
                    expect(a.roomIndex === b.roomIndex || a.kind === "door" || b.kind === "door", `${a.id}–${b.id}`).toBe(true);
                }
            }
        }
    });

    it("keeps waypoints ≤ 6 m apart in corridors and ≥ 1 node per 60 m² in rooms above 150 m²", () => {
        for (const { sector, seed, plan } of ALL) {
            const { grid } = plan;
            for (const zone of plan.rooms) {
                const own = plan.nav.nodes.filter((n) => n.kind !== "door" && n.roomIndex === zone.index);
                if (zone.zone === "corridor" || zone.zone === "shaft") {
                    const w = zone.rect.x1 - zone.rect.x0;
                    const d = zone.rect.z1 - zone.rect.z0;
                    const alongX = w >= d;
                    const lo = (alongX ? zone.rect.x0 : zone.rect.z0) + (alongX ? grid.originX : grid.originZ);
                    const hi = lo + Math.max(w, d);
                    const ts = own.map((n) => (alongX ? n.x : n.z)).sort((p, q) => p - q);
                    expect(ts.length, `${tagOf(sector, seed)} ${zone.id}`).toBeGreaterThanOrEqual(1);
                    expect(ts[0] - lo).toBeLessThanOrEqual(3 + EPS);
                    expect(hi - ts[ts.length - 1]).toBeLessThanOrEqual(3 + EPS);
                    for (let i = 1; i < ts.length; i++) expect(ts[i] - ts[i - 1], `${tagOf(sector, seed)} ${zone.id}`).toBeLessThanOrEqual(6 + EPS);
                } else if (zone.zone === "room" && zone.area > 150) {
                    expect(own.length, `${tagOf(sector, seed)} ${zone.id} ${zone.area} m²`).toBeGreaterThanOrEqual(zone.area / 60);
                }
            }
        }
    });
});

describe("world nav v7: patrol routes", () => {
    it("has ≥ rooms / 2 closed loops on the nav graph outside start, arena and airlock", () => {
        for (const { sector, seed, plan } of ALL) {
            const rooms = plan.rooms.filter((z) => z.zone === "room");
            expect(plan.patrolRoutes.length, tagOf(sector, seed)).toBeGreaterThanOrEqual(rooms.length / 2);
            const edgeSet = new Set(plan.nav.edges.map((e) => `${e.a}-${e.b}`));
            const linked = (a, b) => edgeSet.has(a < b ? `${a}-${b}` : `${b}-${a}`);
            const ids = new Set();
            for (const route of plan.patrolRoutes) {
                ids.add(route.id);
                expect(route.loop).toBe(true);
                expect(route.nodeIndexes.length).toBeGreaterThanOrEqual(2);
                expect(route.roomIndexes.length).toBeGreaterThanOrEqual(2);
                for (const zi of route.roomIndexes) {
                    const zone = plan.rooms[zi];
                    expect(zone).toBeTruthy();
                    expect(zi).not.toBe(plan.startRoom);
                    expect(zi).not.toBe(plan.bossRoom);
                    expect(zone.tags.includes("airlock")).toBe(false);
                }
                const n = route.nodeIndexes;
                for (let i = 0; i < n.length; i++) {
                    const a = n[i];
                    const b = n[(i + 1) % n.length];
                    expect(linked(a, b), `${tagOf(sector, seed)} ${route.id} ${a}→${b}`).toBe(true);
                }
                const firstRoom = plan.rooms[route.roomIndexes[0]];
                expect(firstRoom.zone).toBe("room");
            }
            expect(ids.size).toBe(plan.patrolRoutes.length);
        }
    });

    it("sets ceilingOk only for routes without shafts and with ceilings ≥ 4.8 m", () => {
        let okRoutes = 0;
        for (const { plan } of ALL) {
            for (const route of plan.patrolRoutes) {
                const zones = new Set([...route.roomIndexes, ...route.nodeIndexes.map((v) => plan.nav.nodes[v].roomIndex)]);
                const clean = [...zones].every((zi) => plan.rooms[zi].zone !== "shaft" && plan.rooms[zi].ceilingY >= 4.8);
                expect(route.ceilingOk).toBe(clean);
                if (route.ceilingOk) okRoutes++;
            }
        }
        expect(okRoutes).toBeGreaterThan(0);
    });
});

describe("world nav v7: spawn, vents, ceiling anchors, paths", () => {
    it("spawns ≥ 15 m from the start in a straight line and ≥ 25 m along the graph", () => {
        for (const { sector, seed, plan } of ALL) {
            const opts = optionsFor(sector);
            const pts = plan.spawn.points;
            expect(pts.length, tagOf(sector, seed)).toBeGreaterThanOrEqual(3 * opts.enemies + 10);
            expect(pts.length).toBeLessThanOrEqual(400);
            const fromStart = dijkstra(graphOf(plan), startNode(plan));
            const s = plan.features.playerStart;
            for (let i = 0; i < pts.length; i++) {
                const p = pts[i];
                expect(Math.sqrt((p.x - s.x) ** 2 + (p.z - s.z) ** 2)).toBeGreaterThanOrEqual(15);
                expect(distToPoint(fromStart, plan.walk, plan.nav.nodes, p.x, p.z)).toBeGreaterThanOrEqual(25);
                const k = walkCell(plan.walk, p.x, p.z);
                expect(plan.walk.clearance[k]).toBeGreaterThanOrEqual(1 - EPS);
                expect(plan.walk.roomIndex[k] - 1).toBe(p.roomIndex);
                expect([plan.startRoom, plan.bossRoom]).not.toContain(p.roomIndex);
                expect(plan.rooms[p.roomIndex].tags.includes("airlock")).toBe(false);
                expect(p.weight).toBeGreaterThan(0);
                if (i > 0) expect(pts[i - 1].weight).toBeGreaterThanOrEqual(p.weight);
                if (p.stalkerOk) expect(plan.rooms[p.roomIndex].ceilingY).toBeGreaterThanOrEqual(5);
            }
        }
    });

    it("links vent grates in rooms; arena grates join the network", () => {
        for (const { sector, seed, layout, plan } of ALL) {
            const { grates, ventLinks } = plan.interior;
            const arena = grates.filter((g) => g.arena);
            const normal = grates.filter((g) => !g.arena);
            expect(arena.length, tagOf(sector, seed)).toBe(layout.escape ? 3 : 2);
            expect(normal.length).toBeLessThanOrEqual(layout.vents);
            expect(normal.length).toBeGreaterThanOrEqual(Math.min(layout.vents, 3));
            grates.forEach((g, i) => {
                expect(g.id).toBe(i);
                const zone = plan.rooms[g.roomIndex];
                expect(zone).toBeTruthy();
                expect(g.mount).toBe("ceiling");
                expect(g.y).toBeCloseTo(zone.ceilingY - 0.05, 9);
                expect(zone.tags).toContain("vent");
                expect(walkCell(plan.walk, g.x, g.z)).toBeGreaterThanOrEqual(0);
                if (g.arena) expect(g.roomIndex).toBe(plan.bossRoom);
            });
            const adj = grates.map(() => []);
            for (const l of ventLinks) {
                const a = grates[l.a];
                const b = grates[l.b];
                expect(a && b, l.id).toBeTruthy();
                expect(l.a).toBeLessThan(l.b);
                expect(l.length).toBeCloseTo(Math.abs(a.x - b.x) + Math.abs(a.z - b.z) + 0.6, 9);
                adj[l.a].push(l.b);
                adj[l.b].push(l.a);
            }
            for (const g of arena) expect(adj[g.id].some((o) => !grates[o].arena), `${tagOf(sector, seed)} arena grate ${g.id}`).toBe(true);
            // The non-arena grates form one network (minimum spanning tree + shortcuts).
            if (normal.length) {
                const seen = new Set([normal[0].id]);
                const stack = [normal[0].id];
                while (stack.length) for (const o of adj[stack.pop()]) if (!seen.has(o) && !grates[o].arena) seen.add(o) && stack.push(o);
                expect(seen.size).toBe(normal.length);
            }
        }
    });

    it("places ceiling anchors in zones ≥ 4.8 m (no shafts), 1.55 m below the ceiling", () => {
        for (const { sector, seed, plan } of ALL) {
            expect(plan.ceilingAnchors.length, tagOf(sector, seed)).toBeGreaterThan(50);
            for (const a of plan.ceilingAnchors) {
                const k = walkCell(plan.walk, a.x, a.z);
                const zone = plan.rooms[plan.walk.roomIndex[k] - 1];
                expect(zone.zone).not.toBe("shaft");
                expect(zone.ceilingY).toBeGreaterThanOrEqual(4.8);
                expect(a.y).toBeLessThanOrEqual(zone.ceilingY - 1.55 + EPS);
                expect(a.y).toBeGreaterThanOrEqual(2.4 - EPS);
                expect(plan.walk.clearance[k]).toBeGreaterThanOrEqual(1.2 - EPS);
            }
        }
    });

    it("meets the V8 path lengths (start → arena, critical path, S9 escape)", () => {
        for (const { sector, seed, layout, plan } of ALL) {
            const fromStart = dijkstra(graphOf(plan), startNode(plan));
            const boss = plan.nav.nodes.findIndex((n) => n.kind === "boss");
            expect(fromStart.dist[boss], tagOf(sector, seed)).toBeGreaterThanOrEqual(45 + 5 * (sector - 1));
            expect(plan.stats.criticalPath).toBeGreaterThanOrEqual(95 + 7 * (sector - 1));
            expect(plan.stats.maxPath).toBeGreaterThanOrEqual(fromStart.dist[boss] - EPS);
            if (layout.escape) {
                const fromBoss = dijkstra(graphOf(plan), boss);
                const d = distToPoint(fromBoss, plan.walk, plan.nav.nodes, plan.features.escape.x, plan.features.escape.z);
                expect(d).toBeGreaterThanOrEqual(70);
                expect(d).toBeLessThanOrEqual(160);
            }
        }
    });
});
