// [B] Openings of the v7 generator (02 §7: G7 doors, G8 repair, G9 distances,
// G11 zones, portals and ceilings). Pure: no three, no DOM.

import {
    CELL,
    GenerationError,
    bfsCells,
    centerCell,
    fillRect,
    getCell,
    isPassable,
    paintRect,
    rectArea,
    rectWorldCenter,
} from "./plan-grid.js";
import { hullSidesOf } from "./rooms.js";
import { ROOM_TYPES, ZONE_TYPES } from "../../config/world.js";

const SIDES = Object.freeze({
    north: { dx: 0, dz: -1, axis: "x" },
    south: { dx: 0, dz: 1, axis: "x" },
    west: { dx: -1, dz: 0, axis: "z" },
    east: { dx: 1, dz: 0, axis: "z" },
});
const SIDE_ORDER = Object.freeze(["north", "south", "west", "east"]);

// ------------------------------------------------------------------ G7 doors

/**
 * Door slots of a room: openings of `width` cells along a side, ≥ cornerMargin
 * from the corners, where every cell has VOID behind it and then the same
 * corridor zone at the same depth (2–3 cells from the room edge).
 */
export function doorSlots(grid, zoneMap, rect, width, margin) {
    const slots = [];
    for (const side of SIDE_ORDER) {
        const { dx, dz } = SIDES[side];
        const horizontal = dz !== 0;
        const a0 = (horizontal ? rect.x0 : rect.z0) + margin;
        const a1 = (horizontal ? rect.x1 : rect.z1) - margin;
        const len = a1 - a0;
        if (len < width) continue;
        const depth = new Int8Array(len);
        const zone = new Int16Array(len);
        const type = new Uint8Array(len);
        for (let k = 0; k < len; k++) {
            const a = a0 + k;
            const ex = horizontal ? a : side === "west" ? rect.x0 : rect.x1 - 1;
            const ez = horizontal ? (side === "north" ? rect.z0 : rect.z1 - 1) : a;
            depth[k] = -1;
            for (let d = 1; d <= 3; d++) {
                const x = ex + dx * d;
                const z = ez + dz * d;
                const t = getCell(grid, x, z);
                if (t === CELL.VOID) continue;
                if (t === CELL.CORRIDOR || t === CELL.SHAFT) {
                    depth[k] = d;
                    zone[k] = zoneMap[z * grid.cols + x];
                    type[k] = t;
                }
                break;
            }
        }
        for (let k = 0; k + width <= len; k++) {
            const d = depth[k];
            if (d < 2) continue;
            let ok = true;
            for (let t = 1; t < width; t++) {
                if (depth[k + t] !== d || zone[k + t] !== zone[k]) {
                    ok = false;
                    break;
                }
            }
            if (!ok) continue;
            slots.push({ side, start: a0 + k, width, depth: d, zone: zone[k], type: type[k] });
        }
    }
    return slots;
}

/**
 * The passage of `slot` keeps solid cells on both of its long sides (VIS-10): a passage
 * that runs along another zone (a wider junction next to a narrow shaft, an earlier
 * passage) would leave that cell edge without a wall, so the neighbour could see and
 * walk past the door into the passage. Only the cells beside the passage are tested:
 * its ends open into the room and the corridor by design.
 */
export function slotSidesClear(grid, rect, slot) {
    const r = slotRect(rect, slot);
    if (slot.side === "north" || slot.side === "south") {
        for (let z = r.z0; z < r.z1; z++) {
            if (isPassable(getCell(grid, r.x0 - 1, z)) || isPassable(getCell(grid, r.x1, z))) return false;
        }
        return true;
    }
    for (let x = r.x0; x < r.x1; x++) {
        if (isPassable(getCell(grid, x, r.z0 - 1)) || isPassable(getCell(grid, x, r.z1))) return false;
    }
    return true;
}

/** Passage cells of a slot (between the room edge and the corridor). */
export function slotRect(rect, slot) {
    const w = slot.width;
    const inner = slot.depth - 1;
    switch (slot.side) {
        case "north":
            return { x0: slot.start, x1: slot.start + w, z0: rect.z0 - inner, z1: rect.z0 };
        case "south":
            return { x0: slot.start, x1: slot.start + w, z0: rect.z1, z1: rect.z1 + inner };
        case "west":
            return { x0: rect.x0 - inner, x1: rect.x0, z0: slot.start, z1: slot.start + w };
        default:
            return { x0: rect.x1, x1: rect.x1 + inner, z0: slot.start, z1: slot.start + w };
    }
}

function slotCenter(slot) {
    return slot.start + slot.width / 2;
}

function slotDistance(a, b, rect) {
    // Manhattan distance between opening centres along the room outline.
    const pa = slotPoint(a, rect);
    const pb = slotPoint(b, rect);
    return Math.abs(pa.x - pb.x) + Math.abs(pa.z - pb.z);
}

function slotPoint(slot, rect) {
    const c = slotCenter(slot);
    if (slot.side === "north") return { x: c, z: rect.z0 };
    if (slot.side === "south") return { x: c, z: rect.z1 };
    if (slot.side === "west") return { x: rect.x0, z: c };
    return { x: rect.x1, z: c };
}

function doorPlanFor(room, params) {
    const d = params.doors;
    if (room.role === "start") return { count: 1, variant: "standard", width: d.standard.width, corridorOnly: true };
    if (room.role === "arena") return { count: 2, variant: "blast", width: d.blast.width, corridorOnly: true, distinctSides: true };
    if (room.role === "major") {
        return { count: room.spec.type === "hangar" ? 3 : 2, variant: "wide", width: d.wide.width, corridorOnly: true, hatchFallback: true };
    }
    const count = rectArea(room.rect) > d.largeRoomArea ? 2 : 1;
    return { count, variant: "standard", width: d.standard.width, corridorOnly: false };
}

function makeDoorRecord(ctx, room, slot, variant) {
    const rect = slotRect(room.rect, slot);
    paintRect(ctx.grid, rect, CELL.DOOR);
    const door = {
        id: ctx.doors.length,
        a: room,
        b: ctx.corr.zones[slot.zone],
        side: slot.side,
        axis: SIDES[slot.side].axis,
        rect,
        width: slot.width,
        variant: slot.type === CELL.SHAFT ? "hatch" : variant,
        dead: false,
    };
    ctx.doors.push(door);
    room.doors.push(door);
    return door;
}

/**
 * Weighted door choice with spacing rules. A random first door can block the
 * second one on a short wall, so multi-door rooms retry a few sequences and
 * keep the first one that places all doors (else the longest).
 */
function chooseSlots(ctx, room, slots, plan, rng) {
    let best = [];
    const tries = plan.count > 1 ? 4 : 1;
    for (let t = 0; t < tries; t++) {
        const chosen = chooseSlotSequence(ctx, room, slots, plan, rng);
        if (chosen.length > best.length) best = chosen;
        if (best.length >= plan.count) break;
    }
    return best;
}

function chooseSlotSequence(ctx, room, slots, plan, rng) {
    const minSpacing = ctx.params.doors.minSpacing;
    const chosen = [];
    while (chosen.length < plan.count) {
        let pool = slots.filter((s) => chosen.every((c) => slotDistance(s, c, room.rect) >= minSpacing));
        if (plan.distinctSides && chosen.length > 0) {
            const other = pool.filter((s) => chosen.every((c) => c.side !== s.side));
            if (other.length) pool = other;
        }
        if (!pool.length) break;
        const pick = rng.weighted(pool, (s) => (s.type === CELL.CORRIDOR ? 3 : 1));
        if (!pick) break;
        slots = slots.filter((s) => s !== pick);
        // Rejection after the pick (not a pre-filter) keeps the RNG stream, and so the
        // station, unchanged for every seed whose picks were already sealed (VIS-10).
        if (!slotSidesClear(ctx.grid, room.rect, pick)) continue;
        chosen.push(pick);
    }
    return chosen;
}

/** G7: doors from rooms to corridors by room size and role, then suites. */
export function placeDoors(ctx, rng) {
    const { grid, params } = ctx;
    const margin = params.doors.cornerMargin;
    ctx.doors = ctx.doors ?? [];
    for (const room of ctx.rooms) {
        if (room.dead) continue;
        const plan = doorPlanFor(room, params);
        let slots = doorSlots(grid, ctx.corr.zoneMap, room.rect, plan.width, margin);
        if (plan.corridorOnly) slots = slots.filter((s) => s.type === CELL.CORRIDOR);
        let chosen = chooseSlots(ctx, room, slots, plan, rng);
        for (const slot of chosen) makeDoorRecord(ctx, room, slot, plan.variant);
        if (!chosen.length && plan.hatchFallback) {
            const hatchSlots = doorSlots(grid, ctx.corr.zoneMap, room.rect, params.doors.hatch.width, margin).filter((s) => s.type === CELL.SHAFT);
            chosen = chooseSlots(ctx, room, hatchSlots, { count: 1 }, rng);
            for (const slot of chosen) makeDoorRecord(ctx, room, slot, "hatch");
        }
    }
    placeSuites(ctx, rng);
}

/**
 * Suite candidate between two rooms separated by exactly one wall cell with a
 * shared wall ≥ 4 cells. Returns the 2-cell opening rect or null.
 */
export function suiteOpening(a, b, grid) {
    const ra = a.rect;
    const rb = b.rect;
    let rect = null;
    if (ra.x1 + 1 === rb.x0 || rb.x1 + 1 === ra.x0) {
        const sep = ra.x1 + 1 === rb.x0 ? ra.x1 : rb.x1;
        const lo = Math.max(ra.z0, rb.z0);
        const hi = Math.min(ra.z1, rb.z1);
        if (hi - lo >= 4) {
            const t = lo + Math.floor((hi - lo - 2) / 2);
            rect = { x0: sep, x1: sep + 1, z0: t, z1: t + 2 };
        }
    } else if (ra.z1 + 1 === rb.z0 || rb.z1 + 1 === ra.z0) {
        const sep = ra.z1 + 1 === rb.z0 ? ra.z1 : rb.z1;
        const lo = Math.max(ra.x0, rb.x0);
        const hi = Math.min(ra.x1, rb.x1);
        if (hi - lo >= 4) {
            const t = lo + Math.floor((hi - lo - 2) / 2);
            rect = { x0: t, x1: t + 2, z0: sep, z1: sep + 1 };
        }
    }
    if (!rect) return null;
    for (let z = rect.z0; z < rect.z1; z++) {
        for (let x = rect.x0; x < rect.x1; x++) if (getCell(grid, x, z) !== CELL.VOID) return null;
    }
    return rect;
}

function makeSuite(ctx, a, b, rect) {
    paintRect(ctx.grid, rect, CELL.DOOR);
    const vertical = rect.x1 - rect.x0 === 1; // wall runs along Z → opening along Z
    const door = {
        id: ctx.doors.length,
        a,
        b,
        side: null,
        axis: vertical ? "z" : "x",
        rect,
        width: ctx.params.doors.suite.width,
        variant: "suite",
        dead: false,
    };
    ctx.doors.push(door);
    a.doors.push(door);
    b.doors.push(door);
    return door;
}

const suiteAllowed = (room) => room.role !== "start" && room.role !== "arena";

function placeSuites(ctx, rng) {
    const rooms = ctx.rooms.filter((r) => !r.dead);
    for (let i = 0; i < rooms.length; i++) {
        for (let j = i + 1; j < rooms.length; j++) {
            const a = rooms[i];
            const b = rooms[j];
            if (!suiteAllowed(a) || !suiteAllowed(b)) continue;
            const rect = suiteOpening(a, b, ctx.grid);
            if (!rect) continue;
            if (rng.chance(ctx.params.suiteChance)) makeSuite(ctx, a, b, rect);
        }
    }
}

// ----------------------------------------------------------------- G8 repair

function voidRoom(ctx, room) {
    paintRect(ctx.grid, room.rect, CELL.VOID);
    for (const door of room.doors) {
        if (door.dead) continue;
        door.dead = true;
        paintRect(ctx.grid, door.rect, CELL.VOID);
        const other = door.a === room ? door.b : door.a;
        if (other && other.doors) other.doors = other.doors.filter((d) => d !== door);
    }
    room.doors = [];
    room.dead = true;
}

/**
 * G8: unreachable rooms get a suite door to a reachable neighbour; rooms that
 * stay cut off become technical space (VOID). Reserved rooms must stay.
 */
export function repairReachability(ctx) {
    const { grid } = ctx;
    const start = centerCell(ctx.startRoom.rect);
    let removed = 0;
    for (let pass = 0; pass < 12; pass++) {
        const dist = bfsCells(grid, start.x, start.z);
        const reached = (room) => {
            const c = centerCell(room.rect);
            return dist[c.z * grid.cols + c.x] >= 0;
        };
        const alive = ctx.rooms.filter((r) => !r.dead);
        const unreached = alive.filter((r) => !reached(r));
        if (!unreached.length) return removed;
        let changed = false;
        for (const room of unreached) {
            let fixed = false;
            if (suiteAllowed(room)) {
                for (const other of alive) {
                    if (other === room || other.dead || !suiteAllowed(other) || !reached(other)) continue;
                    const rect = suiteOpening(room, other, grid);
                    if (!rect) continue;
                    makeSuite(ctx, room, other, rect);
                    fixed = true;
                    break;
                }
            }
            if (fixed) {
                changed = true;
                continue;
            }
            if (pass >= 2) {
                if (room.role) throw new GenerationError(`${room.role} room is unreachable`);
                voidRoom(ctx, room);
                removed++;
                changed = true;
            }
        }
        if (!changed && pass >= 2) break;
    }
    return removed;
}

// -------------------------------------------------------------- G9 distances

/** G9: BFS distances (m) from the start and arena centres to every room and zone centre. */
export function computeDistances(ctx) {
    const { grid } = ctx;
    const s = centerCell(ctx.startRoom.rect);
    const a = centerCell(ctx.arenaRoom.rect);
    const ds = bfsCells(grid, s.x, s.z, isPassable);
    const da = bfsCells(grid, a.x, a.z, isPassable);
    const at = (dist, rect) => {
        const c = centerCell(rect);
        return dist[c.z * grid.cols + c.x];
    };
    for (const room of ctx.rooms) {
        if (room.dead) continue;
        room.distStart = at(ds, room.rect);
        room.distArena = at(da, room.rect);
    }
    for (const zone of ctx.corr.zones) {
        zone.distStart = at(ds, zone.rect);
        zone.distArena = at(da, zone.rect);
    }
}

// ------------------------------------------------- G11 zones, portals, ceilings

const BASE_LIGHT = Object.freeze({ normal: 1.0, flicker: 0.6, emergency: 0.55, dark: 0.2 });

function roomCeiling(room, ctx) {
    const { params, layout } = ctx;
    if (room.role === "arena") return layout.arena.ceilingY;
    const base = ROOM_TYPES[room.type]?.ceilingY ?? params.ceilings.minRoom;
    if (room.role === "major") return Math.max(base, params.ceilings.minMajor);
    return Math.max(base, params.ceilings.minRoom);
}

function lightProfileOf(room) {
    if (room.tags.includes("dark")) return "dark";
    if (room.tags.includes("damaged")) return "flicker";
    if (room.role === "arena") return "emergency";
    const light = ROOM_TYPES[room.type]?.light;
    if (light === "flicker") return "flicker";
    if (light === "emergency") return "emergency";
    return "normal";
}

const compareCenters = (a, b) =>
    a.rect.z0 + a.rect.z1 - (b.rect.z0 + b.rect.z1) || a.rect.x0 + a.rect.x1 - (b.rect.x0 + b.rect.x1);

function doorHeight(variant, ceilA, ceilB, params) {
    const minCeil = Math.min(ceilA, ceilB);
    if (variant === "portal") return minCeil;
    const h = params.doors[variant]?.height ?? params.doors.standard.height;
    return Math.min(h, minCeil - params.doors.lintel);
}

/**
 * G11: final zone list (rooms first, ordered row by row, then corridor zones),
 * corridor portals and hatches, ceilings, labels, codes, door kinds.
 * Fills grid.zone / grid.door. Returns { rooms: RoomPlan[], doors: DoorPlan[] }.
 */
export function finalizeZones(ctx) {
    const { grid, params, lat } = ctx;
    const letter = ctx.deckLetter;
    const roomZones = ctx.rooms.filter((r) => !r.dead).sort((a, b) => compareCenters(a, b) || a.id - b.id);
    const corrZones = ctx.corr.zones.slice().sort((a, b) => compareCenters(a, b) || a.temp - b.temp);
    const zones = [];
    for (const room of roomZones) {
        room.zone = "room";
        zones.push(room);
    }
    for (const zone of corrZones) zones.push(zone);
    zones.forEach((z, index) => {
        z.index = index;
    });

    // Ceilings (junctions take the highest adjoining corridor ceiling below).
    for (const room of roomZones) room.ceilingY = roomCeiling(room, ctx);
    for (const zone of corrZones) {
        if (zone.type === "shaft") zone.ceilingY = params.ceilings.shaft;
        else if (zone.type === "mainCorridor") zone.ceilingY = params.ceilings.mainCorridor;
        else zone.ceilingY = params.ceilings.corridor;
    }

    // Corridor portals (segment ↔ junction): open, or a hatch at shaft ends.
    const portals = [];
    for (const s of lat.segments) {
        if (s.tempZone === undefined || (s.cls !== "corridor" && s.cls !== "shaft")) continue;
        const segZone = ctx.corr.zones[s.tempZone];
        for (const [end, node] of [["a", s.a], ["b", s.b]]) {
            if (node < 0) continue;
            const jz = ctx.corr.zones[ctx.corr.junctionZone[node]];
            if (!jz) continue;
            const r = segZone.rect;
            let rect;
            if (s.orientation === "h") {
                const x = end === "a" ? r.x0 : r.x1;
                rect = { x0: x, x1: x, z0: r.z0, z1: r.z1 };
            } else {
                const z = end === "a" ? r.z0 : r.z1;
                rect = { x0: r.x0, x1: r.x1, z0: z, z1: z };
            }
            portals.push({ segZone, junction: jz, rect, axis: s.orientation === "h" ? "z" : "x", width: s.width });
        }
    }
    for (const zone of corrZones) {
        if (zone.type !== "junction") continue;
        let best = params.ceilings.corridor;
        for (const p of portals) {
            if (p.junction === zone && p.segZone.type !== "shaft") best = Math.max(best, p.segZone.ceilingY);
        }
        zone.ceilingY = best;
    }

    // Door plans: room doors and suites first (creation order), then portals.
    const doorPlans = [];
    const pushDoor = (src) => {
        const index = doorPlans.length;
        const za = src.a;
        const zb = src.b;
        const [first, second] = za.index <= zb.index ? [za, zb] : [zb, za];
        const center = rectWorldCenter(grid, src.rect);
        const plan = {
            index,
            id: `door-${index}`,
            a: first.index,
            b: second.index,
            kind: src.kind,
            variant: src.variant,
            axis: src.axis,
            rect: { x0: src.rect.x0, z0: src.rect.z0, x1: src.rect.x1, z1: src.rect.z1 },
            x: center.x,
            z: center.z,
            width: src.width,
            height: doorHeight(src.variant, za.ceilingY, zb.ceilingY, params),
            lockGroup: src.lockGroup ?? null,
        };
        doorPlans.push(plan);
        for (const z of [za, zb]) (z.doorIds ??= []).push(index);
        fillRect(grid, grid.door, src.rect, index);
        // Passage cells belong to DoorPlan.a (the room for room ↔ corridor doors) for roomAt().
        for (let zz = src.rect.z0; zz < src.rect.z1; zz++) {
            for (let xx = src.rect.x0; xx < src.rect.x1; xx++) grid.zone[zz * grid.cols + xx] = first.index;
        }
        return plan;
    };
    for (const door of ctx.doors) {
        if (door.dead) continue;
        const isAirlock = door.a.tags?.includes("airlock") || door.b.tags?.includes("airlock");
        door.kind = isAirlock && door.variant !== "suite" ? "airlock" : "bulkhead";
        door.lockGroup = door.a.role === "arena" || door.b.role === "arena" ? "arena" : null;
    }
    for (const zone of zones) zone.doorIds = [];
    // Zone cells first so door passages can override with the room side.
    for (const zone of zones) {
        const r = zone.rect;
        for (let z = r.z0; z < r.z1; z++) {
            for (let x = r.x0; x < r.x1; x++) {
                const k = z * grid.cols + x;
                if (isPassable(grid.cell[k])) grid.zone[k] = zone.index;
            }
        }
    }
    for (const door of ctx.doors) if (!door.dead) pushDoor(door);
    for (const p of portals) {
        const segShaft = p.segZone.type === "shaft";
        const junctionShaft = p.junction.type === "shaft";
        const hatch = segShaft !== junctionShaft;
        pushDoor({
            a: p.segZone,
            b: p.junction,
            rect: p.rect,
            axis: p.axis,
            width: hatch ? params.doors.hatch.width : p.width,
            variant: hatch ? "hatch" : "portal",
            kind: hatch ? "bulkhead" : "open",
            lockGroup: null,
        });
    }

    // Room plans.
    let corridorNo = 0;
    let junctionNo = 0;
    let shaftNo = 0;
    const roomPlans = zones.map((z, index) => {
        const isRoom = z.zone === "room";
        let type;
        let label;
        let code;
        let tags;
        let lightProfile;
        if (isRoom) {
            type = z.type;
            label = z.label;
            code = `${letter}-${String(index + 1).padStart(2, "0")}`;
            tags = z.tags.slice();
            lightProfile = lightProfileOf(z);
        } else {
            type = z.type;
            if (type === "junction") {
                junctionNo++;
                label = `${ZONE_TYPES.junction.label} ${letter}-${junctionNo}`;
                code = `${letter}-X${junctionNo}`;
            } else if (type === "shaft") {
                shaftNo++;
                label = ZONE_TYPES.shaft.label;
                code = `${letter}-S${shaftNo}`;
            } else {
                corridorNo++;
                label = `${ZONE_TYPES.corridor.label} ${letter}-${corridorNo}`;
                code = `${letter}-C${corridorNo}`;
            }
            tags = z.main ? ["main"] : [];
            lightProfile = "normal";
        }
        const kind = isRoom ? (z.role === "arena" ? "boss" : ROOM_TYPES[type]?.kind ?? "hall") : ZONE_TYPES[type].kind;
        const center = rectWorldCenter(grid, z.rect);
        return {
            index,
            id: `room-${index}`,
            zone: isRoom ? "room" : z.zone,
            type,
            kind,
            label,
            code,
            rect: { x0: z.rect.x0, z0: z.rect.z0, x1: z.rect.x1, z1: z.rect.z1 },
            area: rectArea(z.rect),
            ceilingY: z.ceilingY,
            hullSides: hullSidesOf(grid, z.rect),
            doorIds: z.doorIds.slice().sort((p, q) => p - q),
            tags,
            lightProfile,
            baseLight: BASE_LIGHT[lightProfile],
            anchor: { x: center.x, z: center.z }, // replaced in G12 (features.js) by a free point
            patrolPoints: [], // G12 (features.js)
            distStart: z.distStart ?? -1,
            distArena: z.distArena ?? -1,
        };
    });

    for (const s of lat.segments) {
        s.zoneIndex = s.tempZone !== undefined && (s.cls === "corridor" || s.cls === "shaft") ? ctx.corr.zones[s.tempZone].index : -1;
    }
    return { rooms: roomPlans, doors: doorPlans };
}
