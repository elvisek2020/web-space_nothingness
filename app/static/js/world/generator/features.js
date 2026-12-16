// [B] G12 sector features of the v7 generator (02 §10, §9.2 patrol points).
//
// Two phases:
//   planFixedFeatures  before the interior: player start, objective terminal,
//                      arena, airlock panel and hatch, keep-out areas for props
//   finishFeatures     after the walk grid: room anchors and patrol points,
//                      survivors, escape, oxygen zone, item slots
// Yaw is a multiple of π/2 from a side table (no trigonometry).
// Pure: no three, no DOM.

import { rectToWorld, rectWorldCenter } from "./plan-grid.js";
import { walkCellCenter, walkIndex, walkSpan } from "./walk.js";

export const SIDE_ORDER = Object.freeze(["north", "south", "west", "east"]);
export const SIDE_DIR = Object.freeze({
    north: Object.freeze({ x: 0, z: -1 }),
    south: Object.freeze({ x: 0, z: 1 }),
    west: Object.freeze({ x: -1, z: 0 }),
    east: Object.freeze({ x: 1, z: 0 }),
});
export const OPPOSITE = Object.freeze({ north: "south", south: "north", west: "east", east: "west" });
/** three.js yaw (rotation.y) that looks towards the side: forward = (−sin yaw, −cos yaw). */
export const YAW = Object.freeze({ north: 0, west: Math.PI / 2, south: Math.PI, east: -Math.PI / 2 });

const FEATURE_RULES = Object.freeze({
    startBackOffset: 1.5, // m from the back wall of the lift (02 §10.3)
    startFreeAhead: 4, // m in front of the player kept free (02 G13, V9)
    terminalSize: [1.0, 0.6, 1.2], // w (along the wall), d, h
    terminalReach: 1.2, // interaction point in front of the terminal centre
    panelWallOffset: 0.45, // airlock panel distance from the corridor wall
    panelBeside: 0.6, // panel distance from the door opening edge
    panelReach: 1.0, // V3 target in front of the panel
    panelSideMargin: 0.5, // free corridor along the wall on both sides of the panel's interaction point
    hatchWidth: 2,
    roomCenterFree: 2.4, // 02 G13
    arenaCenterFree: 6, // 02 §5.3
    doorStripDepth: 2, // 02 G13
    doorStripExtra: 1, // opening + 1 m
    anchorClearance: 1.0,
    patrolClearance: 1.0,
    patrolDoorMargin: 1.5,
    patrolDedup: 1.5,
    slotClearance: 1.0,
    slotDoorMargin: 1.5,
    pickupMinStart: 15,
    pickupSpacing: 6,
    ammoSpacing: 6,
    barrelSpacing: 3,
    barrelDoorMargin: 3,
    barrelJunctionMargin: 3,
    barrelWallOffset: 0.75,
    barrelLane: 0.6, // nav edges keep this much free around a barrel collider (player 0.45 + margin)
    oxygenPickupRange: [2, 12],
    oxygenZoneInset: 0.5,
});
export { FEATURE_RULES };

// ------------------------------------------------------------------ helpers

/** Side of zone rect `r` on which door rect `d` lies (null if not adjacent). */
export function doorSide(d, r) {
    const overX = d.x0 < r.x1 && d.x1 > r.x0;
    const overZ = d.z0 < r.z1 && d.z1 > r.z0;
    if (d.z1 === r.z0 && overX) return "north";
    if (d.z0 === r.z1 && overX) return "south";
    if (d.x1 === r.x0 && overZ) return "west";
    if (d.x0 === r.x1 && overZ) return "east";
    return null;
}

export function worldRect(minX, maxX, minZ, maxZ) {
    return { minX, maxX, minZ, maxZ };
}

export function rectAround(x, z, halfW, halfD) {
    return { minX: x - halfW, maxX: x + halfW, minZ: z - halfD, maxZ: z + halfD };
}

export function worldRectsOverlap(a, b, gap = 0) {
    return a.minX < b.maxX + gap && b.minX < a.maxX + gap && a.minZ < b.maxZ + gap && b.minZ < a.maxZ + gap;
}

/** Euclidean distance from a point to a world rect (0 inside). */
export function pointRectDistance(x, z, r) {
    const dx = x < r.minX ? r.minX - x : x > r.maxX ? x - r.maxX : 0;
    const dz = z < r.minZ ? r.minZ - z : z > r.maxZ ? z - r.maxZ : 0;
    return Math.sqrt(dx * dx + dz * dz);
}

const dist2 = (ax, az, bx, bz) => (ax - bx) * (ax - bx) + (az - bz) * (az - bz);

/** World bounds of the door opening, extended to a thin box for zero-depth portals. */
export function doorWorldRect(grid, door) {
    return rectToWorld(grid, door.rect);
}

/** Wall line of a zone side in world space: { fixed, lo, hi } (fixed = x or z of the face). */
export function sideLine(grid, rect, side) {
    const w = rectToWorld(grid, rect);
    if (side === "north") return { fixed: w.minZ, lo: w.minX, hi: w.maxX, axis: "x" };
    if (side === "south") return { fixed: w.maxZ, lo: w.minX, hi: w.maxX, axis: "x" };
    if (side === "west") return { fixed: w.minX, lo: w.minZ, hi: w.maxZ, axis: "z" };
    return { fixed: w.maxX, lo: w.minZ, hi: w.maxZ, axis: "z" };
}

/** Point on a wall face: `along` on the wall axis, `inset` metres into the zone. */
export function wallPoint(line, side, along, inset) {
    const inward = SIDE_DIR[OPPOSITE[side]];
    if (line.axis === "x") return { x: along, z: line.fixed + inward.z * inset };
    return { x: line.fixed + inward.x * inset, z: along };
}

// ------------------------------------------------------- phase 1: fixed

function startFeature(plan) {
    const { grid } = plan;
    const room = plan.rooms[plan.startRoom];
    const door = plan.doors[room.doorIds[0]];
    const side = doorSide(door.rect, room.rect) ?? "south";
    const back = OPPOSITE[side];
    const line = sideLine(grid, room.rect, back);
    const w = rectToWorld(grid, room.rect);
    // Aligned with the door opening (looks straight out of the lift), 1.5 m from the back wall.
    const along = line.axis === "x" ? Math.min(w.maxX - 1, Math.max(w.minX + 1, door.x)) : Math.min(w.maxZ - 1, Math.max(w.minZ + 1, door.z));
    const p = wallPoint(line, back, along, FEATURE_RULES.startBackOffset);
    return { x: p.x, z: p.z, yaw: YAW[side], side };
}

function terminalFeature(plan, layout) {
    const { grid } = plan;
    const room = plan.rooms.find((r) => r.zone === "room" && r.tags.includes("objective"));
    if (!room) return null;
    const doors = room.doorIds.map((i) => plan.doors[i]);
    const [tw, td, th] = FEATURE_RULES.terminalSize;
    let best = null;
    for (const side of SIDE_ORDER) {
        const line = sideLine(grid, room.rect, side);
        const mid = (line.lo + line.hi) / 2;
        // The terminal must not sit in a door opening of this side.
        const blocked = doors.some((d) => {
            if (doorSide(d.rect, room.rect) !== side) return false;
            const dw = doorWorldRect(grid, d);
            const lo = line.axis === "x" ? dw.minX : dw.minZ;
            const hi = line.axis === "x" ? dw.maxX : dw.maxZ;
            return lo < mid + 1.5 && hi > mid - 1.5;
        });
        if (blocked) continue;
        const p = wallPoint(line, side, mid, td / 2);
        let score = Infinity;
        for (const d of doors) score = Math.min(score, dist2(p.x, p.z, d.x, d.z));
        if (!best || score > best.score) best = { side, p, line, mid, score };
    }
    if (!best) return null;
    const facing = OPPOSITE[best.side];
    const dir = SIDE_DIR[facing];
    const reach = FEATURE_RULES.terminalReach;
    const rotated = best.line.axis === "z";
    return {
        room,
        side: best.side,
        terminal: { x: best.p.x, z: best.p.z, yaw: YAW[facing] },
        interact: { x: best.p.x + dir.x * reach, z: best.p.z + dir.z * reach },
        prop: { kind: "terminal", variant: 0, x: best.p.x, z: best.p.z, rot: rotated ? 1 : 0, w: rotated ? td : tw, d: rotated ? tw : td, h: th },
        label: layout.objective?.label ?? room.label,
        action: layout.objective?.action ?? "Aktivuj terminál",
    };
}

function airlockFeature(plan) {
    const { grid } = plan;
    const room = plan.rooms.find((r) => r.zone === "room" && r.tags.includes("airlock"));
    if (!room || room.doorIds.length !== 1) return null;
    const door = plan.doors[room.doorIds[0]];
    const side = doorSide(door.rect, room.rect);
    if (!side) return null;
    const dw = doorWorldRect(grid, door);
    const dir = SIDE_DIR[side];
    const corridorZone = door.a === room.index ? door.b : door.a;
    // Corridor wall face at the far end of the passage.
    const face = side === "north" ? dw.minZ : side === "south" ? dw.maxZ : side === "west" ? dw.minX : dw.maxX;
    const off = FEATURE_RULES.panelWallOffset;
    const beside = FEATURE_RULES.panelBeside;
    const alongLo = side === "north" || side === "south" ? dw.minX : dw.minZ;
    const alongHi = side === "north" || side === "south" ? dw.maxX : dw.maxZ;
    const across = side === "north" || side === "south" ? "x" : "z";
    const make = (along) =>
        across === "x" ? { x: along, z: face + dir.z * off } : { x: face + dir.x * off, z: along };
    const inCorridor = (p) => {
        const cx = Math.floor(p.x - grid.originX);
        const cz = Math.floor(p.z - grid.originZ);
        if (cx < 0 || cz < 0 || cx >= grid.cols || cz >= grid.rows) return false;
        return grid.zone[cz * grid.cols + cx] === corridorZone;
    };
    let panel = null;
    // The panel and its interaction point stay in the corridor with panelSideMargin along the
    // wall on both sides (a panel next to a corridor corner left the point 0.4 m off the side
    // wall, blocked at the player's 0.45 m: B4, WORLD_GEN.version 3).
    const margin = FEATURE_RULES.panelSideMargin;
    const shifted = (p, d) => (across === "x" ? { x: p.x + d, z: p.z } : { x: p.x, z: p.z + d });
    for (const along of [alongHi + beside, alongLo - beside]) {
        const p = make(along);
        const q = { x: p.x + dir.x * FEATURE_RULES.panelReach, z: p.z + dir.z * FEATURE_RULES.panelReach };
        if (inCorridor(p) && inCorridor(q) && inCorridor(shifted(q, margin)) && inCorridor(shifted(q, -margin))) {
            panel = p;
            break;
        }
    }
    if (!panel) panel = make((alongLo + alongHi) / 2);
    const reach = FEATURE_RULES.panelReach;
    // Outer hatch: the hull side opposite to the door if possible.
    const hullSide = room.hullSides.includes(OPPOSITE[side]) ? OPPOSITE[side] : room.hullSides.find((s) => s !== side) ?? room.hullSides[0];
    let hatch = null;
    let ventDirection = { x: dir.x * -1, z: dir.z * -1 };
    if (hullSide) {
        const line = sideLine(grid, room.rect, hullSide);
        const mid = (line.lo + line.hi) / 2;
        const half = FEATURE_RULES.hatchWidth / 2;
        hatch =
            line.axis === "x"
                ? { a: { x: mid - half, z: line.fixed }, b: { x: mid + half, z: line.fixed } }
                : { a: { x: line.fixed, z: mid - half }, b: { x: line.fixed, z: mid + half } };
        ventDirection = { x: SIDE_DIR[hullSide].x, z: SIDE_DIR[hullSide].z };
    }
    return {
        room,
        door,
        side,
        hullSide: hullSide ?? null,
        panel: { x: panel.x, z: panel.z, yaw: YAW[side] },
        interact: { x: panel.x + dir.x * reach, z: panel.z + dir.z * reach },
        hatch,
        ventDirection,
    };
}

function arenaFeature(plan, layout) {
    const room = plan.rooms[plan.bossRoom];
    const c = rectWorldCenter(plan.grid, room.rect);
    const w = room.rect.x1 - room.rect.x0;
    const d = room.rect.z1 - room.rect.z0;
    return {
        roomIndex: room.index,
        center: { x: c.x, z: c.z },
        radius: Math.min(w, d) / 2 - 2,
        doorIds: room.doorIds.slice(),
        label: layout.arena?.label ?? room.label,
        ceilingY: room.ceilingY,
        theme: layout.arena?.theme ?? null,
    };
}

/** Door strips (2 m deep, opening + 1 m wide) inside every room the door opens into. */
function doorStrips(plan) {
    const { grid } = plan;
    const out = [];
    for (const door of plan.doors) {
        for (const zi of [door.a, door.b]) {
            const zone = plan.rooms[zi];
            if (zone.zone !== "room") continue;
            const side = doorSide(door.rect, zone.rect);
            if (!side) continue;
            const dw = doorWorldRect(grid, door);
            const zw = rectToWorld(grid, zone.rect);
            const depth = FEATURE_RULES.doorStripDepth;
            const extra = FEATURE_RULES.doorStripExtra / 2;
            let r;
            if (side === "north") r = worldRect(dw.minX - extra, dw.maxX + extra, zw.minZ, zw.minZ + depth);
            else if (side === "south") r = worldRect(dw.minX - extra, dw.maxX + extra, zw.maxZ - depth, zw.maxZ);
            else if (side === "west") r = worldRect(zw.minX, zw.minX + depth, dw.minZ - extra, dw.maxZ + extra);
            else r = worldRect(zw.maxX - depth, zw.maxX, dw.minZ - extra, dw.maxZ + extra);
            out.push({ zone: zi, rect: r, why: `door-${door.index}` });
        }
    }
    return out;
}

/**
 * Phase 1 (before the interior). Returns { features, keepouts, fixedProps }.
 * keepouts: [{ zone, rect (world), why }] – areas props must not overlap.
 */
export function planFixedFeatures(plan, ctx) {
    const { layout } = ctx;
    const start = startFeature(plan);
    const terminal = terminalFeature(plan, layout);
    const airlock = airlockFeature(plan);
    const arena = arenaFeature(plan, layout);
    const keepouts = [];
    for (const zone of plan.rooms) {
        if (zone.zone !== "room") continue;
        const c = rectWorldCenter(plan.grid, zone.rect);
        const half = (zone.index === plan.bossRoom ? FEATURE_RULES.arenaCenterFree : FEATURE_RULES.roomCenterFree) / 2;
        keepouts.push({ zone: zone.index, rect: rectAround(c.x, c.z, half, half), why: "center" });
    }
    keepouts.push(...doorStrips(plan));
    {
        const dir = SIDE_DIR[start.side];
        const ahead = FEATURE_RULES.startFreeAhead;
        const ex = start.x + dir.x * ahead;
        const ez = start.z + dir.z * ahead;
        keepouts.push({
            zone: plan.startRoom,
            rect: worldRect(Math.min(start.x, ex) - 1, Math.max(start.x, ex) + 1, Math.min(start.z, ez) - 1, Math.max(start.z, ez) + 1),
            why: "start",
        });
    }
    const fixedProps = [];
    if (terminal) {
        const t = terminal.terminal;
        const i = terminal.interact;
        keepouts.push({
            zone: terminal.room.index,
            rect: worldRect(Math.min(t.x, i.x) - 1.2, Math.max(t.x, i.x) + 1.2, Math.min(t.z, i.z) - 1.2, Math.max(t.z, i.z) + 1.2),
            why: "terminal",
        });
        fixedProps.push({ roomIndex: terminal.room.index, collide: true, ...terminal.prop });
    }
    if (airlock) {
        const p = airlock.panel;
        const i = airlock.interact;
        const corridorZone = airlock.door.a === airlock.room.index ? airlock.door.b : airlock.door.a;
        keepouts.push({
            zone: corridorZone,
            rect: worldRect(Math.min(p.x, i.x) - 1, Math.max(p.x, i.x) + 1, Math.min(p.z, i.z) - 1, Math.max(p.z, i.z) + 1),
            why: "airlockPanel",
        });
    }
    const features = {
        playerStart: { x: start.x, z: start.z, yaw: start.yaw },
        objective: terminal
            ? { roomIndex: terminal.room.index, terminal: terminal.terminal, interact: terminal.interact, label: terminal.label, action: terminal.action }
            : null,
        arena,
        airlock: airlock
            ? {
                  roomIndex: airlock.room.index,
                  doorIndex: airlock.door.index,
                  panel: airlock.panel,
                  interact: airlock.interact,
                  hatch: airlock.hatch,
                  ventDirection: airlock.ventDirection,
              }
            : null,
        oxygenZone: null,
        survivors: [],
        escape: null,
        pickupSlots: [],
        ammoSlots: [],
        barrelSlots: [],
        weaponSlot: null,
        turretKitSlot: null,
        oxygenPickupSlot: null,
    };
    return { features, keepouts, fixedProps, startSide: start.side };
}

// ---------------------------------------------------- phase 2: finishing

function zoneDoorRects(plan, zone) {
    return zone.doorIds.map((i) => doorWorldRect(plan.grid, plan.doors[i]));
}

function minDoorDistance(x, z, rects) {
    let min = Infinity;
    for (const r of rects) {
        const d = pointRectDistance(x, z, r);
        if (d < min) min = d;
    }
    return min;
}

/** Walk cells of a zone rect (world rect → cell range), optional lattice step and offset. */
function forZoneCells(walk, plan, zone, step, fn) {
    const w = rectToWorld(plan.grid, zone.rect);
    const [x0, x1] = walkSpan(walk.originX, w.minX, w.maxX, walk.cols);
    const [z0, z1] = walkSpan(walk.originZ, w.minZ, w.maxZ, walk.rows);
    for (let z = z0; z < z1; z++) {
        if (step > 1 && z % step !== 1) continue;
        for (let x = x0; x < x1; x++) {
            if (step > 1 && x % step !== 1) continue;
            fn(z * walk.cols + x);
        }
    }
}

/** Anchor: zone centre if free (clearance ≥ 1.0, reachable), else the nearest such cell centre. */
function findAnchor(walk, reach, plan, zone) {
    const c = rectWorldCenter(plan.grid, zone.rect);
    const min = FEATURE_RULES.anchorClearance - 1e-6;
    const k0 = walkIndex(walk, c.x, c.z);
    if (k0 >= 0 && reach[k0] && walk.clearance[k0] >= min && walk.roomIndex[k0] === zone.index + 1) return { x: c.x, z: c.z, ok: true };
    let best = -1;
    let bestD = Infinity;
    forZoneCells(walk, plan, zone, 1, (k) => {
        if (!reach[k] || walk.clearance[k] < min || walk.roomIndex[k] !== zone.index + 1) return;
        const p = walkCellCenter(walk, k);
        const d = dist2(p.x, p.z, c.x, c.z);
        if (d < bestD) {
            bestD = d;
            best = k;
        }
    });
    if (best < 0) return { x: c.x, z: c.z, ok: false };
    const p = walkCellCenter(walk, best);
    return { x: p.x, z: p.z, ok: true };
}

/** Nearest acceptable cell centre to (x, z) within `radius` m. */
function nearestCell(walk, x, z, radius, accept) {
    const r = Math.ceil(radius / walk.cellSize);
    const k0 = walkIndex(walk, x, z);
    if (k0 < 0) return null;
    const cx = k0 % walk.cols;
    const cz = (k0 - cx) / walk.cols;
    let best = -1;
    let bestD = Infinity;
    for (let dz = -r; dz <= r; dz++) {
        const zz = cz + dz;
        if (zz < 0 || zz >= walk.rows) continue;
        for (let dx = -r; dx <= r; dx++) {
            const xx = cx + dx;
            if (xx < 0 || xx >= walk.cols) continue;
            const k = zz * walk.cols + xx;
            if (!accept(k)) continue;
            const p = walkCellCenter(walk, k);
            const d = dist2(p.x, p.z, x, z);
            if (d <= radius * radius + 1e-9 && d < bestD) {
                bestD = d;
                best = k;
            }
        }
    }
    return best < 0 ? null : walkCellCenter(walk, best);
}

function patrolPointsOf(walk, reach, plan, zone, anchor) {
    const points = [{ x: anchor.x, z: anchor.z }];
    if (zone.zone !== "room") return points;
    const w = rectToWorld(plan.grid, zone.rect);
    const doors = zoneDoorRects(plan, zone);
    const min = FEATURE_RULES.patrolClearance - 1e-6;
    const accept = (k) =>
        reach[k] &&
        walk.clearance[k] >= min &&
        walk.roomIndex[k] === zone.index + 1 &&
        minDoorDistance(walkCellCenter(walk, k).x, walkCellCenter(walk, k).z, doors) >= FEATURE_RULES.patrolDoorMargin;
    const W = w.maxX - w.minX;
    const D = w.maxZ - w.minZ;
    const quads = [
        [0.3, 0.3],
        [0.7, 0.3],
        [0.3, 0.7],
        [0.7, 0.7],
    ];
    if (W * D >= 150) quads.push(W >= D ? [0.5, 0.15] : [0.15, 0.5]);
    for (const [fx, fz] of quads) {
        const p = nearestCell(walk, w.minX + fx * W, w.minZ + fz * D, 1.5, accept);
        if (!p) continue;
        if (points.some((q) => dist2(q.x, q.z, p.x, p.z) < FEATURE_RULES.patrolDedup * FEATURE_RULES.patrolDedup)) continue;
        points.push(p);
    }
    return points.slice(0, 6);
}

function slotCandidates(ctx, zone, filter) {
    const { walk, reach, plan } = ctx;
    const doors = zoneDoorRects(plan, zone);
    const min = FEATURE_RULES.slotClearance - 1e-6;
    const out = [];
    forZoneCells(walk, plan, zone, 3, (k) => {
        if (!reach[k] || walk.clearance[k] < min || walk.roomIndex[k] !== zone.index + 1) return;
        const p = walkCellCenter(walk, k);
        if (minDoorDistance(p.x, p.z, doors) < FEATURE_RULES.slotDoorMargin) return;
        if (filter && !filter(p)) return;
        out.push({ x: p.x, z: p.z, roomIndex: zone.index });
    });
    return out;
}

/** Greedy selection with spacing from prioritised candidate groups (each group shuffled). */
function pickSpaced(groups, spacing, cap, rng) {
    const chosen = [];
    const s2 = spacing * spacing;
    for (const group of groups) {
        const list = rng.shuffle(group.slice());
        for (const p of list) {
            if (chosen.length >= cap) return chosen;
            if (chosen.some((q) => dist2(q.x, q.z, p.x, p.z) < s2)) continue;
            chosen.push(p);
        }
    }
    return chosen;
}

const isRoomZone = (z) => z.zone === "room";

/**
 * Phase 2 (after the walk grid). Writes zone.anchor / zone.patrolPoints and the
 * remaining feature fields (except the weapon slot, which needs the nav graph).
 * Returns { missingAnchors: zoneIndex[] }.
 */
export function finishFeatures(plan, ctx, rng) {
    const { walk, reach, features } = ctx;
    const missingAnchors = [];
    for (const zone of plan.rooms) {
        let anchor;
        if (zone.index === plan.bossRoom) {
            anchor = { x: features.arena.center.x, z: features.arena.center.z, ok: true };
            const k = walkIndex(walk, anchor.x, anchor.z);
            if (k < 0 || !reach[k] || walk.clearance[k] < FEATURE_RULES.anchorClearance - 1e-6) anchor = findAnchor(walk, reach, plan, zone);
        } else {
            anchor = findAnchor(walk, reach, plan, zone);
        }
        if (!anchor.ok) missingAnchors.push(zone.index);
        zone.anchor = { x: anchor.x, z: anchor.z };
        zone.patrolPoints = patrolPointsOf(walk, reach, plan, zone, zone.anchor);
    }

    // Survivors: the patrol point farthest from the doors (hidden in a corner).
    features.survivors = [];
    for (const zone of plan.rooms) {
        if (!isRoomZone(zone) || !zone.tags.includes("survivor")) continue;
        const doors = zoneDoorRects(plan, zone);
        let best = zone.patrolPoints[0];
        let bestD = -1;
        for (const p of zone.patrolPoints) {
            const d = minDoorDistance(p.x, p.z, doors);
            if (d > bestD) {
                bestD = d;
                best = p;
            }
        }
        features.survivors.push({ roomIndex: zone.index, x: best.x, z: best.z });
    }

    const escapeRoom = plan.rooms.find((z) => isRoomZone(z) && z.tags.includes("escape"));
    features.escape = escapeRoom ? { roomIndex: escapeRoom.index, x: escapeRoom.anchor.x, z: escapeRoom.anchor.z } : null;

    const oxygenRoom = plan.rooms.find((z) => isRoomZone(z) && z.tags.includes("noOxygen"));
    if (oxygenRoom) {
        const w = rectToWorld(plan.grid, oxygenRoom.rect);
        const inset = FEATURE_RULES.oxygenZoneInset;
        features.oxygenZone = {
            roomIndex: oxygenRoom.index,
            minX: w.minX + inset,
            maxX: w.maxX - inset,
            minZ: w.minZ + inset,
            maxZ: w.maxZ - inset,
            centerX: oxygenRoom.anchor.x,
            centerZ: oxygenRoom.anchor.z,
        };
    } else {
        features.oxygenZone = null;
    }

    // Item slots.
    const opts = ctx.options ?? {};
    const start = features.playerStart;
    const excluded = new Set([plan.startRoom, plan.bossRoom]);
    const terminalKeep = features.objective
        ? rectAround(features.objective.interact.x, features.objective.interact.z, 1.6, 1.6)
        : null;
    const notTerminal = (p) => !terminalKeep || pointRectDistance(p.x, p.z, terminalKeep) > 0;
    const roomsOfType = (types) => plan.rooms.filter((z) => isRoomZone(z) && !excluded.has(z.index) && types.includes(z.type));
    const otherRooms = (types) => plan.rooms.filter((z) => isRoomZone(z) && !excluded.has(z.index) && !types.includes(z.type));
    const farFromStart = (p) => dist2(p.x, p.z, start.x, start.z) >= FEATURE_RULES.pickupMinStart * FEATURE_RULES.pickupMinStart;
    const cands = (zones, filter) => zones.map((z) => slotCandidates(ctx, z, (p) => notTerminal(p) && (!filter || filter(p))));
    const flat = (groups) => [groups.flat()];

    {
        const pri = ["medbay", "quarters"];
        const cap = Math.max(3 * (opts.pickups ?? 4), 12);
        features.pickupSlots = pickSpaced([...flat(cands(roomsOfType(pri), farFromStart)), ...flat(cands(otherRooms(pri), farFromStart))], FEATURE_RULES.pickupSpacing, cap, rng.fork("pickups"));
    }
    {
        const pri = ["storage", "engineering"];
        const cap = Math.max(3 * (opts.ammoPickups ?? 0), 9);
        features.ammoSlots = pickSpaced([...flat(cands(roomsOfType(pri))), ...flat(cands(otherRooms(pri)))], FEATURE_RULES.ammoSpacing, cap, rng.fork("ammo"));
    }
    // Provisional (V11 count during the prop repair loop); index.js re-picks the slots
    // with the nav graph so no barrel blocks a walking lane (barrelSlotsClearOfNav).
    features.barrelSlots = barrelSlots(plan, ctx, rng.fork("barrels"), barrelSlotCap(opts));
    {
        const pri = ["control", "server", "engineering"];
        const groups = [...flat(cands(roomsOfType(pri))), ...flat(cands(otherRooms(pri)))];
        const r = rng.fork("turret");
        features.turretKitSlot = null;
        for (const g of groups) {
            if (g.length) {
                features.turretKitSlot = r.pick(g);
                break;
            }
        }
    }
    features.oxygenPickupSlot = oxygenRoom ? oxygenPickup(plan, ctx, oxygenRoom) : null;
    return { missingAnchors };
}

/** Number of barrel slots kept (the builder takes the first N). */
export function barrelSlotCap(opts) {
    return Math.max(2 * (opts?.barrels ?? 3), 12);
}

/**
 * Barrel slots that keep every nav edge walkable: the barrel's 1 × 1 m collider grown
 * by `lane` (player or enemy radius + margin) may not touch any edge without ventOnly.
 * Same candidates and rng stream ("barrels") as the provisional pick of finishFeatures.
 * @param {object} nav { nodes, edges } of G15 (edges: { a, b } node indices)
 */
export function barrelSlotsClearOfNav(plan, ctx, rng, cap, nav, lane = FEATURE_RULES.barrelLane) {
    const nodes = nav.nodes;
    const segments = [];
    for (const edge of nav.edges) {
        if (edge.ventOnly) continue;
        const a = nodes[edge.a];
        const b = nodes[edge.b];
        if (!a || !b) continue;
        segments.push({ ax: a.x, az: a.z, bx: b.x, bz: b.z });
    }
    const half = 0.5 + lane;
    const clear = (p) => {
        const minX = p.x - half;
        const maxX = p.x + half;
        const minZ = p.z - half;
        const maxZ = p.z + half;
        for (const s of segments) {
            if (Math.max(s.ax, s.bx) < minX || Math.min(s.ax, s.bx) > maxX) continue;
            if (Math.max(s.az, s.bz) < minZ || Math.min(s.az, s.bz) > maxZ) continue;
            if (segmentHitsBox(s.ax, s.az, s.bx, s.bz, minX, maxX, minZ, maxZ)) return false;
        }
        return true;
    };
    return barrelSlots(plan, ctx, rng, cap, clear);
}

/** Liang–Barsky: does segment a→b touch the box? */
function segmentHitsBox(ax, az, bx, bz, minX, maxX, minZ, maxZ) {
    let t0 = 0;
    let t1 = 1;
    const dx = bx - ax;
    const dz = bz - az;
    const clip = (p, q) => {
        if (p === 0) return q >= 0;
        const r = q / p;
        if (p < 0) {
            if (r > t1) return false;
            if (r > t0) t0 = r;
        } else {
            if (r < t0) return false;
            if (r < t1) t1 = r;
        }
        return true;
    };
    return clip(-dx, ax - minX) && clip(dx, maxX - ax) && clip(-dz, az - minZ) && clip(dz, maxZ - az) && t0 <= t1;
}

function barrelSlots(plan, ctx, rng, cap, clear = null) {
    const { walk, reach, features } = ctx;
    const allDoors = plan.doors.map((d) => doorWorldRect(plan.grid, d));
    const junctionCenters = plan.rooms.filter((z) => z.type === "junction").map((z) => rectWorldCenter(plan.grid, z.rect));
    const min = FEATURE_RULES.slotClearance - 1e-6;
    const off = FEATURE_RULES.barrelWallOffset;
    const ok = (p, zone) => {
        const k = walkIndex(walk, p.x, p.z);
        if (k < 0 || !reach[k] || walk.clearance[k] < min || walk.roomIndex[k] !== zone.index + 1) return false;
        if (minDoorDistance(p.x, p.z, allDoors) < FEATURE_RULES.barrelDoorMargin) return false;
        for (const c of junctionCenters) if (dist2(p.x, p.z, c.x, c.z) < FEATURE_RULES.barrelJunctionMargin ** 2) return false;
        if (dist2(p.x, p.z, features.playerStart.x, features.playerStart.z) < 64) return false;
        return !clear || clear(p);
    };
    const corridor = [];
    for (const zone of plan.rooms) {
        if (zone.type !== "corridor" && zone.type !== "mainCorridor") continue;
        const w = rectToWorld(plan.grid, zone.rect);
        const alongX = w.maxX - w.minX >= w.maxZ - w.minZ;
        const lo = alongX ? w.minX : w.minZ;
        const hi = alongX ? w.maxX : w.maxZ;
        for (let t = lo + 1.25; t <= hi - 1.25 + 1e-9; t += 1.5) {
            const sides = alongX ? [{ x: t, z: w.minZ + off }, { x: t, z: w.maxZ - off }] : [{ x: w.minX + off, z: t }, { x: w.maxX - off, z: t }];
            for (const p of sides) if (ok(p, zone)) corridor.push({ x: p.x, z: p.z, roomIndex: zone.index });
        }
    }
    const rooms = plan.rooms
        .filter((z) => z.zone === "room" && (z.type === "storage" || z.type === "engineering") && z.index !== plan.bossRoom)
        .map((z) => slotCandidates(ctx, z, clear))
        .flat();
    return pickSpaced([corridor, rooms], FEATURE_RULES.barrelSpacing, cap, rng);
}

function oxygenPickup(plan, ctx, room) {
    const { walk, reach } = ctx;
    const [lo, hi] = FEATURE_RULES.oxygenPickupRange;
    let best = null;
    let bestScore = Infinity;
    for (const di of room.doorIds) {
        const door = plan.doors[di];
        const other = plan.rooms[door.a === room.index ? door.b : door.a];
        if (other.tags.includes("noOxygen")) continue;
        const min = FEATURE_RULES.slotClearance - 1e-6;
        forZoneCells(walk, plan, other, 1, (k) => {
            if (!reach[k] || walk.clearance[k] < min || walk.roomIndex[k] !== other.index + 1) return;
            const p = walkCellCenter(walk, k);
            const d = Math.sqrt(dist2(p.x, p.z, door.x, door.z));
            if (d < lo || d > hi) return;
            const score = Math.abs(d - 5);
            if (score < bestScore) {
                bestScore = score;
                best = { x: p.x, z: p.z, roomIndex: other.index };
            }
        });
    }
    return best;
}

/** Weapon slot (needs graph distances): a room 20–60 % along the critical path. */
export function weaponSlot(plan, ctx, distOfPoint, criticalPath, rng) {
    const excluded = new Set([plan.startRoom, plan.bossRoom]);
    const rooms = plan.rooms.filter((z) => z.zone === "room" && !excluded.has(z.index) && !z.tags.includes("airlock"));
    const lo = 0.2 * criticalPath;
    const hi = 0.6 * criticalPath;
    const inBand = [];
    let fallback = null;
    let fallbackScore = Infinity;
    for (const zone of rooms) {
        const d = distOfPoint(zone.anchor.x, zone.anchor.z);
        if (!Number.isFinite(d)) continue;
        if (d >= lo && d <= hi) inBand.push(zone);
        const score = Math.abs(d - 0.4 * criticalPath);
        if (score < fallbackScore) {
            fallbackScore = score;
            fallback = zone;
        }
    }
    const pool = inBand.length ? inBand : fallback ? [fallback] : [];
    for (const zone of rng.shuffle(pool.slice())) {
        const c = slotCandidates(ctx, zone);
        if (c.length) return rng.pick(c);
    }
    return null;
}

