// [B] Validation of a v7 StationPlan (02 §8.1): V1–V17 plus structural checks
// (Z: zone consistency, VM: major rooms). B0_CHECKS are the topology checks that
// need only rooms, doors and the PlanGrid; ALL_CHECKS adds the B1 checks that
// need features, interior, walk grid, nav graph and colliders.
// Pure: no three, no DOM.

import { bfsCells, centerCell, isPassable, rectD, rectsOverlap, rectToWorld, rectW } from "./plan-grid.js";
import { reachMask, segmentClearance, walkIndex } from "./walk.js";
import { createGraph, dijkstra, distToPoint, nodeOfPoint, pathTo } from "./nav.js";

/** V1: the outermost ring of the PlanGrid is never passable. */
export function checkHullRing(plan) {
    const { grid } = plan;
    const { cols, rows, cell } = grid;
    let bad = 0;
    for (let x = 0; x < cols; x++) {
        if (isPassable(cell[x])) bad++;
        if (isPassable(cell[(rows - 1) * cols + x])) bad++;
    }
    for (let z = 1; z < rows - 1; z++) {
        if (isPassable(cell[z * cols])) bad++;
        if (isPassable(cell[z * cols + cols - 1])) bad++;
    }
    return bad ? [`V1: ${bad} passable cells on the hull ring`] : [];
}

/** V2: every passable cell is reachable from the start room centre (locked doors count as passable). */
export function checkReachability(plan) {
    const { grid } = plan;
    const start = plan.rooms[plan.startRoom];
    if (!start) return ["V2: missing start room"];
    const c = centerCell(start.rect);
    const dist = bfsCells(grid, c.x, c.z, isPassable);
    let unreached = 0;
    for (let k = 0; k < grid.cell.length; k++) if (isPassable(grid.cell[k]) && dist[k] < 0) unreached++;
    return unreached ? [`V2: ${unreached} unreachable walkable cells`] : [];
}

/** V5: walkable area within ±tolerance of layout.targetArea. */
export function checkArea(plan, layout, params) {
    const area = plan.stats.walkableArea;
    const tol = params.validation.areaTolerance;
    const lo = (1 - tol) * layout.targetArea;
    const hi = (1 + tol) * layout.targetArea;
    if (area < lo || area > hi) return [`V5: walkable area ${area} m² outside [${Math.round(lo)}, ${Math.round(hi)}]`];
    return [];
}

/** Zone graph (zones = nodes, doors and portals = edges): cyclomatic number E − V + C. */
export function zoneGraphCycles(plan) {
    const n = plan.rooms.length;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (x) => {
        let r = x;
        while (parent[r] !== r) {
            parent[r] = parent[parent[r]];
            r = parent[r];
        }
        return r;
    };
    let components = n;
    for (const d of plan.doors) {
        const ra = find(d.a);
        const rb = find(d.b);
        if (ra !== rb) {
            parent[ra] = rb;
            components--;
        }
    }
    return { cycles: plan.doors.length - n + components, components };
}

/** V6: cyclomatic number of the zone graph ≥ layout.loops (and the graph is connected). */
export function checkLoops(plan, layout) {
    const { cycles, components } = zoneGraphCycles(plan);
    const errors = [];
    if (components !== 1) errors.push(`V6: zone graph has ${components} components`);
    if (cycles < layout.loops) errors.push(`V6: ${cycles} independent loops < ${layout.loops}`);
    return errors;
}

function doorSideRange(door, rect) {
    const d = door.rect;
    if (d.z1 === rect.z0 || d.z0 === rect.z1) return { lo: d.x0, hi: d.x1, min: rect.x0, max: rect.x1, ok: d.x0 >= rect.x0 && d.x1 <= rect.x1 };
    if (d.x1 === rect.x0 || d.x0 === rect.x1) return { lo: d.z0, hi: d.z1, min: rect.z0, max: rect.z1, ok: d.z0 >= rect.z0 && d.z1 <= rect.z1 };
    return null;
}

/** V7: doors per room, arena blast doors, widths and corner margins. */
export function checkDoors(plan, params) {
    const errors = [];
    const v = params.validation;
    const margin = params.doors.cornerMargin;
    for (const room of plan.rooms) {
        if (room.zone === "room" && room.doorIds.length === 0) errors.push(`V7: ${room.id} (${room.type}) has no door`);
    }
    const boss = plan.rooms[plan.bossRoom];
    if (!boss) {
        errors.push("V7: missing arena");
    } else {
        const doors = boss.doorIds.map((i) => plan.doors[i]);
        const blast = doors.filter((d) => d.variant === "blast");
        if (doors.length !== 2 || blast.length !== 2) {
            errors.push(`V7: arena has ${doors.length} doors (${blast.length} blast), expected exactly 2 blast doors`);
        }
        for (const d of blast) {
            const other = plan.rooms[d.a === boss.index ? d.b : d.a];
            if (!other || (other.zone !== "corridor" && other.zone !== "junction")) errors.push(`V7: arena ${d.id} does not open into a corridor`);
            if (d.width < v.minArenaDoorWidth) errors.push(`V7: arena ${d.id} is ${d.width} m wide`);
        }
    }
    for (const d of plan.doors) {
        if (d.width < v.minDoorWidth) errors.push(`V7: ${d.id} is only ${d.width} m wide`);
        if (d.variant === "portal" || (d.variant === "hatch" && plan.rooms[d.a].zone !== "room")) continue;
        for (const zi of [d.a, d.b]) {
            const zone = plan.rooms[zi];
            if (zone.zone !== "room") continue;
            const range = doorSideRange(d, zone.rect);
            if (!range || !range.ok) {
                errors.push(`V7: ${d.id} is not on the wall of ${zone.id}`);
                continue;
            }
            if (range.lo < range.min + margin || range.hi > range.max - margin) {
                errors.push(`V7: ${d.id} is closer than ${margin} m to a corner of ${zone.id}`);
            }
        }
    }
    return errors;
}

/** V13: room shape (min side ≥ 6 m, lift lobby 8 m; aspect ≤ 2.5). */
export function checkRoomShapes(plan, params) {
    const errors = [];
    for (const room of plan.rooms) {
        if (room.zone !== "room") continue;
        const w = rectW(room.rect);
        const d = rectD(room.rect);
        const short = Math.min(w, d);
        const long = Math.max(w, d);
        const minSide = room.index === plan.startRoom ? params.startSize : params.minRoom;
        if (short < minSide) errors.push(`V13: ${room.id} (${room.type}) is only ${short} m wide`);
        if (long / short > params.hardMaxAspect) errors.push(`V13: ${room.id} (${room.type}) aspect ${(long / short).toFixed(2)}`);
    }
    return errors;
}

/** Z: zones are disjoint rectangles and cover exactly the passable cells. */
export function checkZones(plan) {
    const errors = [];
    const { grid, rooms } = plan;
    for (let i = 0; i < rooms.length; i++) {
        const a = rooms[i].rect;
        if (rectW(a) <= 0 || rectD(a) <= 0) errors.push(`Z: ${rooms[i].id} has an empty rect`);
        for (let j = i + 1; j < rooms.length; j++) {
            if (rectsOverlap(a, rooms[j].rect)) errors.push(`Z: ${rooms[i].id} overlaps ${rooms[j].id}`);
        }
    }
    let unmapped = 0;
    for (let k = 0; k < grid.cell.length; k++) if (isPassable(grid.cell[k]) && grid.zone[k] < 0) unmapped++;
    if (unmapped) errors.push(`Z: ${unmapped} walkable cells without a zone`);
    for (const room of rooms) {
        const r = room.rect;
        let holes = 0;
        for (let z = r.z0; z < r.z1; z++) {
            for (let x = r.x0; x < r.x1; x++) if (!isPassable(grid.cell[z * grid.cols + x])) holes++;
        }
        if (holes) errors.push(`Z: ${room.id} has ${holes} non-walkable cells`);
    }
    return errors;
}

/** VM: every major room of the blueprint exists. */
export function checkMajors(plan, layout) {
    const errors = [];
    for (const spec of layout.majors ?? []) {
        const found = plan.rooms.some((r) => r.zone === "room" && r.type === spec.type && r.tags.includes("major"));
        if (!found) errors.push(`VM: missing major room ${spec.type}`);
    }
    return errors;
}

// ------------------------------------------------------------- B1 checks

const EPS = 1e-6;

function v3Targets(plan) {
    const f = plan.features;
    const out = [];
    for (const d of plan.doors) out.push({ what: d.id, x: d.x, z: d.z });
    for (const z of plan.rooms) {
        out.push({ what: `${z.id} anchor`, x: z.anchor.x, z: z.anchor.z });
        z.patrolPoints.forEach((p, i) => out.push({ what: `${z.id} patrol ${i}`, x: p.x, z: p.z }));
    }
    if (f.objective) out.push({ what: "terminal", x: f.objective.interact.x, z: f.objective.interact.z });
    if (f.arena) out.push({ what: "arena centre", x: f.arena.center.x, z: f.arena.center.z });
    if (f.airlock) out.push({ what: "airlock panel", x: f.airlock.interact.x, z: f.airlock.interact.z });
    f.survivors.forEach((s, i) => out.push({ what: `survivor ${i}`, x: s.x, z: s.z }));
    if (f.escape) out.push({ what: "escape", x: f.escape.x, z: f.escape.z });
    for (const key of ["pickupSlots", "ammoSlots", "barrelSlots"]) f[key].forEach((s, i) => out.push({ what: `${key} ${i}`, x: s.x, z: s.z }));
    for (const key of ["weaponSlot", "turretKitSlot", "oxygenPickupSlot"]) if (f[key]) out.push({ what: key, x: f[key].x, z: f[key].z });
    return out;
}

function startCell(plan) {
    const s = plan.features.playerStart;
    return walkIndex(plan.walk, s.x, s.z);
}

/** V3: clearance ≥ 0.45 continuously from the start to every check point. */
export function checkReachV3(plan) {
    const walk = plan.walk;
    const reach = reachMask(walk, startCell(plan), 0.45);
    const errors = [];
    for (const t of v3Targets(plan)) {
        const k = walkIndex(walk, t.x, t.z);
        if (k < 0 || !reach[k]) errors.push(`V3: ${t.what} not reachable with clearance 0.45`);
    }
    return errors.slice(0, 20);
}

/** V4: clearance ≥ 0.68 for spawns and patrol points; arena doors → centre with ≥ 1.5. */
export function checkReachV4(plan) {
    const walk = plan.walk;
    const reach = reachMask(walk, startCell(plan), 0.68);
    const errors = [];
    const test = (what, x, z) => {
        const k = walkIndex(walk, x, z);
        if (k < 0 || !reach[k]) errors.push(`V4: ${what} not reachable with clearance 0.68`);
    };
    plan.spawn.points.forEach((p, i) => test(`spawn ${i}`, p.x, p.z));
    for (const z of plan.rooms) z.patrolPoints.forEach((p, i) => test(`${z.id} patrol ${i}`, p.x, p.z));
    const arena = plan.rooms[plan.bossRoom];
    const center = plan.features.arena.center;
    const ck = walkIndex(walk, center.x, center.z);
    const inArena = (k) => {
        const zi = walk.roomIndex[k] - 1;
        return zi === arena.index;
    };
    for (const di of arena.doorIds) {
        const d = plan.doors[di];
        const mask = reachMask(walk, walkIndex(walk, d.x, d.z), 1.5, inArena);
        if (ck < 0 || !mask[ck]) errors.push(`V4: arena ${d.id} → centre not passable with clearance 1.5`);
    }
    return errors.slice(0, 20);
}

/** V8: path lengths on the nav graph (critical path, arena, escape). */
export function checkPathsV8(plan, layout) {
    const errors = [];
    const { nodes, edges } = plan.nav;
    const graph = createGraph(nodes.length, edges);
    const n = plan.sector;
    const start = nodes.findIndex((v) => v.kind === "start");
    const boss = nodes.findIndex((v) => v.kind === "boss");
    if (start < 0 || boss < 0) return ["V8: missing start or boss node"];
    const fromStart = dijkstra(graph, start);
    const toArena = fromStart.dist[boss];
    const minArena = 45 + 5 * (n - 1);
    if (!(toArena >= minArena)) errors.push(`V8: path start → arena ${toArena.toFixed(1)} m < ${minArena}`);
    const f = plan.features;
    if (!f.objective) return [...errors, "V8: missing objective terminal"];
    const t = f.objective.interact;
    const toTerminal = distToPoint(fromStart, plan.walk, nodes, t.x, t.z);
    const tn = nodeOfPoint(plan.walk, nodes, t.x, t.z);
    const fromTerminal = dijkstra(graph, tn.node);
    let toDoor = Infinity;
    for (const v of nodes) {
        if (v.kind !== "door" || plan.doors[v.doorIndex].lockGroup !== "arena") continue;
        toDoor = Math.min(toDoor, fromTerminal.dist[v.index] + tn.extra);
    }
    const critical = toTerminal + toDoor;
    const minCritical = 95 + 7 * (n - 1);
    if (!(critical >= minCritical)) errors.push(`V8: critical path ${critical.toFixed(1)} m < ${minCritical}`);
    const path = pathTo(fromStart, tn.node);
    if (path.some((v) => nodes[v].roomIndex === plan.bossRoom)) errors.push("V8: shortest path start → terminal crosses the arena");
    if (layout.escape) {
        if (!f.escape) errors.push("V8: missing escape bay");
        else {
            const fromBoss = dijkstra(graph, boss);
            const d = distToPoint(fromBoss, plan.walk, nodes, f.escape.x, f.escape.z);
            if (!(d >= 70 && d <= 160)) errors.push(`V8: path arena → escape ${d.toFixed(1)} m outside [70, 160]`);
        }
    }
    return errors;
}

function circleHitsBox(x, z, r, c) {
    const dx = x < c.minX ? c.minX - x : x > c.maxX ? x - c.maxX : 0;
    const dz = z < c.minZ ? c.minZ - z : z > c.maxZ ? z - c.maxZ : 0;
    return dx * dx + dz * dz < r * r - EPS;
}

/** V9: start room has one door; playerStart free with radius 0.55; 4 m ahead free. */
export function checkStartV9(plan) {
    const errors = [];
    const room = plan.rooms[plan.startRoom];
    if (room.doorIds.length !== 1) errors.push(`V9: lift lobby has ${room.doorIds.length} doors`);
    const s = plan.features.playerStart;
    for (const c of plan.colliders) {
        if (circleHitsBox(s.x, s.z, 0.55, c)) {
            errors.push(`V9: player start inside ${c.id}`);
            break;
        }
    }
    // yaw is a multiple of π/2: forward = (−sin, −cos) from a table.
    const q = Math.round(s.yaw / (Math.PI / 2));
    const fwd = [{ x: 0, z: -1 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 1, z: 0 }][((q % 4) + 4) % 4];
    for (let t = 0.25; t <= 4 + EPS; t += 0.25) {
        const x = s.x + fwd.x * t;
        const z = s.z + fwd.z * t;
        const hit = plan.colliders.find((c) => circleHitsBox(x, z, 0.55, c));
        if (hit) {
            errors.push(`V9: ${hit.id} within 4 m in front of the player start`);
            break;
        }
    }
    return errors;
}

/** V10: nav nodes on free floor, connected graph, free edges. */
export function checkNavV10(plan) {
    const errors = [];
    const { nodes, edges } = plan.nav;
    const walk = plan.walk;
    for (const v of nodes) {
        const k = walkIndex(walk, v.x, v.z);
        const min = v.kind === "door" ? 0.45 : 0.68;
        if (k < 0 || walk.cells[k] < 1 || walk.clearance[k] < min - EPS) errors.push(`V10: ${v.id} (${v.kind}) on blocked floor`);
    }
    const graph = createGraph(nodes.length, edges);
    const start = nodes.findIndex((v) => v.kind === "start");
    const r = dijkstra(graph, start);
    const lost = nodes.filter((v) => !Number.isFinite(r.dist[v.index])).length;
    if (lost) errors.push(`V10: ${lost} nav nodes unreachable from the start`);
    for (const e of edges) {
        const a = nodes[e.a];
        const b = nodes[e.b];
        const c = segmentClearance(walk, a.x, a.z, b.x, b.z, 0.25);
        if (c < Math.min(0.68, e.width / 2) - EPS) errors.push(`V10: edge ${a.id}–${b.id} blocked (${c.toFixed(2)})`);
    }
    return errors.slice(0, 20);
}

/** V11: sector features against the configuration. */
export function checkFeaturesV11(plan, layout, params, options = {}) {
    const errors = [];
    const f = plan.features;
    const rooms = plan.rooms.filter((r) => r.zone === "room");
    const survivors = options.survivors ?? 0;
    if (f.survivors.length !== survivors) errors.push(`V11: ${f.survivors.length}/${survivors} survivors`);
    const survivorRooms = new Set(f.survivors.map((s) => s.roomIndex));
    if (survivorRooms.size !== f.survivors.length) errors.push("V11: two survivors share a room");
    for (const s of f.survivors) {
        const room = plan.rooms[s.roomIndex];
        if (!(room.distStart >= params.selection.survivorMinDist)) errors.push(`V11: survivor in ${room.id} only ${room.distStart} m from the start`);
        if (room.tags.includes("noOxygen") || room.index === plan.bossRoom) errors.push(`V11: survivor in ${room.id} (${room.tags.join(",")})`);
    }
    const oxygen = rooms.filter((r) => r.tags.includes("noOxygen"));
    if (options.oxygenZone && (!f.oxygenZone || oxygen.length !== 1)) errors.push("V11: missing oxygen zone");
    for (const room of oxygen) {
        const bad = ["start", "boss", "objective", "survivor", "airlock", "escape"].filter((t) => room.tags.includes(t));
        if (bad.length) errors.push(`V11: oxygen zone ${room.id} is also ${bad.join(", ")}`);
    }
    const airlocks = rooms.filter((r) => r.tags.includes("airlock"));
    if (options.airlock && (airlocks.length !== 1 || !f.airlock)) errors.push("V11: missing airlock");
    for (const room of airlocks) {
        if (!room.hullSides.length) errors.push(`V11: airlock ${room.id} is not on the hull`);
        if (!(room.distStart >= params.selection.airlockMinDist)) errors.push(`V11: airlock ${room.id} only ${room.distStart} m from the start`);
    }
    const enemies = options.enemies ?? 0;
    const needSpawns = 3 * enemies + 10;
    if (plan.spawn.points.length < needSpawns) errors.push(`V11: ${plan.spawn.points.length} spawn points < ${needSpawns}`);
    const needBarrels = 2 * (options.barrels ?? 0);
    if (f.barrelSlots.length < needBarrels) errors.push(`V11: ${f.barrelSlots.length} barrel slots < ${needBarrels}`);
    const needPickups = 3 * (options.pickups ?? 0);
    if (f.pickupSlots.length < needPickups) errors.push(`V11: ${f.pickupSlots.length} pickup slots < ${needPickups}`);
    const needAmmo = 3 * (options.ammoPickups ?? 0);
    if (f.ammoSlots.length < needAmmo) errors.push(`V11: ${f.ammoSlots.length} ammo slots < ${needAmmo}`);
    if (options.oxygenZone && !f.oxygenPickupSlot) errors.push("V11: missing oxygen pickup slot");
    if ((options.escape ?? layout.escape) && !f.escape) errors.push("V11: missing escape bay");
    return errors;
}

/** V12: ceilings of passable cells (≥ 3.0, outside shafts ≥ 4.8). */
export function checkCeilingsV12(plan, params) {
    const errors = [];
    for (const z of plan.rooms) {
        const min = z.zone === "shaft" ? params.ceilings.shaft : params.ceilings.corridor;
        if (!(z.ceilingY >= min - EPS)) errors.push(`V12: ${z.id} ceiling ${z.ceilingY} < ${min}`);
    }
    return errors;
}

/** V14: wall colliders never cover a passable cell; props never reach into doors. */
export function checkCollidersV14(plan) {
    const errors = [];
    const { grid } = plan;
    for (const c of plan.colliders) {
        if (c.type !== "wall") continue;
        const x0 = Math.round(c.minX - grid.originX);
        const x1 = Math.round(c.maxX - grid.originX);
        const z0 = Math.round(c.minZ - grid.originZ);
        const z1 = Math.round(c.maxZ - grid.originZ);
        let bad = 0;
        for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) if (isPassable(grid.cell[z * grid.cols + x])) bad++;
        if (bad) errors.push(`V14: ${c.id} covers ${bad} passable cells`);
    }
    const doorRects = plan.doors.map((d) => rectToWorld(grid, d.rect));
    for (const p of plan.interior.props) {
        if (!p.collide) continue;
        const box = { minX: p.x - p.w / 2, maxX: p.x + p.w / 2, minZ: p.z - p.d / 2, maxZ: p.z + p.d / 2 };
        doorRects.forEach((r, i) => {
            if (box.minX < r.maxX - EPS && r.minX < box.maxX - EPS && box.minZ < r.maxZ - EPS && r.minZ < box.maxZ - EPS) errors.push(`V14: prop-${p.index} (${p.kind}) reaches into door-${i}`);
        });
    }
    return errors.slice(0, 20);
}

/** V15: windows only on hull sides, on the wall line of their zone. */
export function checkWindowsV15(plan) {
    const errors = [];
    for (const w of plan.interior.windows) {
        const zone = plan.rooms[w.roomIndex];
        if (!zone.hullSides.includes(w.side)) errors.push(`V15: window of ${zone.id} on ${w.side} (hull: ${zone.hullSides.join(",") || "none"})`);
    }
    return errors;
}

/**
 * Open cell edges that no door covers (VIS-10): two 4-adjacent passable cells may touch only
 * inside one zone, inside one door passage, at a passage end towards one of its two zones
 * (along the passage, never beside it) or on the line of a zero-depth door (corridor portal,
 * shaft hatch) between their zones. Anything else is a gap in the shell: no wall cell, so no
 * wall mesh and no collider, and the neighbour bypasses the door.
 * @returns {{ x: number, z: number, vertical: boolean, a: number, b: number, door: number }[]}
 *   cell (x, z) and its west (vertical = false) or north (vertical = true) neighbour, world metres
 */
export function findOpenBoundaries(plan) {
    const { grid, doors, rooms } = plan;
    const { cols, rows, cell, zone, door } = grid;
    const out = [];
    const lineDoorCovers = (za, zb, x, z, vertical) => {
        for (const id of rooms[za]?.doorIds ?? []) {
            const d = doors[id];
            if (!((d.a === za && d.b === zb) || (d.a === zb && d.b === za))) continue;
            const r = d.rect;
            if (vertical ? r.z0 === r.z1 && r.z0 === z && x >= r.x0 && x < r.x1 : r.x0 === r.x1 && r.x0 === x && z >= r.z0 && z < r.z1) return true;
        }
        return false;
    };
    for (let z = 1; z < rows; z++) {
        for (let x = 1; x < cols; x++) {
            const k = z * cols + x;
            if (!isPassable(cell[k])) continue;
            for (let n = 0; n < 2; n++) {
                const vertical = n === 1;
                const nk = vertical ? k - cols : k - 1;
                if (!isPassable(cell[nk])) continue;
                const dk = door[k];
                const dn = door[nk];
                let ok;
                if (dk >= 0 && dn >= 0) ok = dk === dn;
                else if (dk >= 0 || dn >= 0) {
                    const d = doors[dk >= 0 ? dk : dn];
                    const other = dk >= 0 ? zone[nk] : zone[k];
                    const along = d.axis === "x" ? vertical : !vertical;
                    ok = along && (other === d.a || other === d.b);
                } else {
                    ok = zone[k] === zone[nk] || lineDoorCovers(zone[k], zone[nk], x, z, vertical);
                }
                if (!ok) {
                    out.push({ x: x + grid.originX, z: z + grid.originZ, vertical, a: zone[k], b: zone[nk], door: dk >= 0 ? dk : dn });
                }
            }
        }
    }
    return out;
}

/** V17: the shell is sealed: every open cell edge lies inside a zone or a door (findOpenBoundaries). */
export function checkSealedV17(plan) {
    const open = findOpenBoundaries(plan);
    return open.slice(0, 5).map((e) => `V17: open edge ${e.vertical ? "north" : "west"} of (${e.x}, ${e.z}) between room-${e.a} and room-${e.b}${e.door >= 0 ? ` beside door-${e.door}` : ""}`);
}

export const BUDGETS = Object.freeze({ walls: 260, propColliders: 500, navNodes: 900, lightAnchors: 320 });

/** V16: budgets (walls, prop colliders, nav nodes, light anchors). */
export function checkBudgetsV16(plan) {
    const errors = [];
    const walls = plan.colliders.filter((c) => c.type === "wall").length;
    const props = plan.colliders.length - walls;
    if (walls > BUDGETS.walls) errors.push(`V16: ${walls} wall boxes > ${BUDGETS.walls}`);
    if (props > BUDGETS.propColliders) errors.push(`V16: ${props} prop colliders > ${BUDGETS.propColliders}`);
    if (plan.nav.nodes.length > BUDGETS.navNodes) errors.push(`V16: ${plan.nav.nodes.length} nav nodes > ${BUDGETS.navNodes}`);
    if (plan.interior.anchors.length > BUDGETS.lightAnchors) errors.push(`V16: ${plan.interior.anchors.length} light anchors > ${BUDGETS.lightAnchors}`);
    return errors;
}

export const B0_CHECKS = Object.freeze(["Z", "V1", "V2", "V5", "V6", "V7", "V13", "V17", "VM"]);
export const ALL_CHECKS = Object.freeze([...B0_CHECKS, "V3", "V4", "V8", "V9", "V10", "V11", "V12", "V14", "V15", "V16"]);

/**
 * Runs the checks and returns { ok, errors, warnings }.
 * @param {object} plan StationPlan (B0 checks: rooms, doors, grid, stats; B1 checks: complete plan)
 * @param {{ layout: object, params: object, options?: object, checks?: string[] }} ctx
 */
export function validatePlan(plan, { layout, params, options = {}, checks = ALL_CHECKS }) {
    const run = {
        Z: () => checkZones(plan),
        V1: () => checkHullRing(plan),
        V2: () => checkReachability(plan),
        V3: () => checkReachV3(plan),
        V4: () => checkReachV4(plan),
        V5: () => checkArea(plan, layout, params),
        V6: () => checkLoops(plan, layout),
        V7: () => checkDoors(plan, params),
        V8: () => checkPathsV8(plan, layout),
        V9: () => checkStartV9(plan),
        V10: () => checkNavV10(plan),
        V11: () => checkFeaturesV11(plan, layout, params, options),
        V12: () => checkCeilingsV12(plan, params),
        V13: () => checkRoomShapes(plan, params),
        V14: () => checkCollidersV14(plan),
        V15: () => checkWindowsV15(plan),
        V16: () => checkBudgetsV16(plan),
        V17: () => checkSealedV17(plan),
        VM: () => checkMajors(plan, layout),
    };
    const errors = [];
    for (const id of checks) {
        const fn = run[id];
        if (fn) errors.push(...fn());
    }
    return { ok: errors.length === 0, errors, warnings: [] };
}
