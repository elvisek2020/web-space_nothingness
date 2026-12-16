// [B] Rooms of the v7 generator (02 §7: G6 carving, G10 room types).
// Pure: no three, no DOM.

import {
    CELL,
    GenerationError,
    copyRect,
    getCell,
    isCorridorCell,
    paintRect,
    rectD,
    rectW,
    ringIsClear,
} from "./plan-grid.js";
import { blockIndex, blockRect } from "./lattice.js";
import { ROOM_TYPES } from "../../config/world.js";

// --------------------------------------------------------------- G6 carving

/** A room rect is reachable when a corridor or shaft lies 2–3 cells beyond a side (1–2 wall cells). */
export function touchesCorridor(grid, r) {
    for (let x = r.x0 + 1; x < r.x1 - 1; x++) {
        for (let d = 2; d <= 3; d++) {
            if (isCorridorCell(getCell(grid, x, r.z0 - d)) || isCorridorCell(getCell(grid, x, r.z1 - 1 + d))) return true;
        }
    }
    for (let z = r.z0 + 1; z < r.z1 - 1; z++) {
        for (let d = 2; d <= 3; d++) {
            if (isCorridorCell(getCell(grid, r.x0 - d, z)) || isCorridorCell(getCell(grid, r.x1 - 1 + d, z))) return true;
        }
    }
    return false;
}

function cutRect(r, acrossX, cut) {
    if (acrossX) {
        return [
            { x0: r.x0, x1: r.x0 + cut, z0: r.z0, z1: r.z1 },
            { x0: r.x0 + cut + 1, x1: r.x1, z0: r.z0, z1: r.z1 },
        ];
    }
    return [
        { x0: r.x0, x1: r.x1, z0: r.z0, z1: r.z0 + cut },
        { x0: r.x0, x1: r.x1, z0: r.z0 + cut + 1, z1: r.z1 },
    ];
}

/** Leftover strips of a region around a carved room (1-cell wall kept). */
function leftovers(region, r) {
    return [
        { x0: region.x0, x1: region.x1, z0: region.z0, z1: r.z0 - 1 },
        { x0: region.x0, x1: region.x1, z0: r.z1 + 1, z1: region.z1 },
        { x0: region.x0, x1: r.x0 - 1, z0: r.z0, z1: r.z1 },
        { x0: r.x1 + 1, x1: region.x1, z0: r.z0, z1: r.z1 },
    ];
}

/**
 * G6: reserved rooms (start, arena, majors) plus recursive guillotine split of
 * all remaining regions. Rooms are painted into the grid at the end.
 * Room record: { id, rect, role: "start" | "arena" | "major" | null, spec, doors, tags, dead }
 */
export function carveRooms(ctx, rng) {
    const { grid, lat, params } = ctx;
    const rooms = [];
    const minRoom = params.minRoom;

    const addRoom = (rect, role, spec = null) => {
        const room = { id: rooms.length, rect: copyRect(rect), role, spec, doors: [], tags: [], dead: false };
        rooms.push(room);
        return room;
    };

    const tryAddFree = (r) => {
        if (ringIsClear(grid, r)) {
            addRoom(r, null);
            return;
        }
        // Safety net: shrink one side when a corridor cell touches the ring.
        const shrinks = [
            { ...r, z0: r.z0 + 1 },
            { ...r, z1: r.z1 - 1 },
            { ...r, x0: r.x0 + 1 },
            { ...r, x1: r.x1 - 1 },
        ];
        for (const s of shrinks) {
            if (rectW(s) >= minRoom && rectD(s) >= minRoom && ringIsClear(grid, s) && touchesCorridor(grid, s)) {
                addRoom(s, null);
                return;
            }
        }
    };

    const trimToAspect = (r) => {
        const w = rectW(r);
        const d = rectD(r);
        const short = Math.min(w, d);
        const maxLong = Math.floor(params.hardMaxAspect * short);
        const options =
            w >= d
                ? [
                      { ...r, x1: r.x0 + maxLong },
                      { ...r, x0: r.x1 - maxLong },
                  ]
                : [
                      { ...r, z1: r.z0 + maxLong },
                      { ...r, z0: r.z1 - maxLong },
                  ];
        return options.find((o) => touchesCorridor(grid, o)) || null;
    };

    const split = (r, depth) => {
        const w = rectW(r);
        const d = rectD(r);
        if (w < minRoom || d < minRoom) return;
        if (!touchesCorridor(grid, r)) return; // technical space
        const short = Math.min(w, d);
        const long = Math.max(w, d);
        const aspect = long / short;
        if ((w * d > params.maxRoomArea || aspect > params.maxAspect) && depth < params.maxSplitDepth) {
            const acrossX = w >= d;
            for (let attempt = 0; attempt < 6; attempt++) {
                const cut = Math.round(long * (0.35 + 0.3 * rng.float()));
                const [a, b] = cutRect(r, acrossX, cut);
                if (Math.min(rectW(a), rectD(a), rectW(b), rectD(b)) < minRoom) continue;
                if (!touchesCorridor(grid, a) || !touchesCorridor(grid, b)) continue;
                split(a, depth + 1);
                split(b, depth + 1);
                return;
            }
            if (aspect > params.hardMaxAspect) {
                // Too elongated to keep: allow one half to become technical space.
                for (let attempt = 0; attempt < 6; attempt++) {
                    const cut = Math.round(long * (0.35 + 0.3 * rng.float()));
                    const [a, b] = cutRect(r, acrossX, cut);
                    const okA = rectW(a) >= minRoom && rectD(a) >= minRoom && touchesCorridor(grid, a);
                    const okB = rectW(b) >= minRoom && rectD(b) >= minRoom && touchesCorridor(grid, b);
                    if (!okA && !okB) continue;
                    if (okA) split(a, depth + 1);
                    if (okB) split(b, depth + 1);
                    return;
                }
            }
        }
        if (aspect > params.hardMaxAspect) {
            const trimmed = trimToAspect(r);
            if (trimmed) tryAddFree(trimmed);
            return;
        }
        tryAddFree(r);
    };

    const reserve = (rect, role, spec = null) => {
        if (!ringIsClear(grid, rect)) throw new GenerationError(`${role} room touches a corridor without a door`);
        return addRoom(rect, role, spec);
    };

    ctx.startRoom = reserve(ctx.start.rect, "start");
    leftovers(ctx.start.region, ctx.start.rect).forEach((r) => split(r, 0));
    ctx.arenaRoom = reserve(ctx.arena.rect, "arena");
    leftovers(ctx.arena.region, ctx.arena.rect).forEach((r) => split(r, 0));
    for (const major of ctx.majors) {
        major.room = reserve(major.rect, "major", major.spec);
        leftovers(major.region, major.rect).forEach((r) => split(r, 0));
    }
    const reserved = new Uint8Array((lat.nx + 1) * (lat.nz + 1));
    for (const g of [ctx.start, ctx.arena, ...ctx.majors]) {
        for (const [i, j] of g.blocks) reserved[blockIndex(lat, i, j)] = 1;
    }
    for (let j = 0; j <= lat.nz; j++) {
        for (let i = 0; i <= lat.nx; i++) {
            if (reserved[blockIndex(lat, i, j)]) continue;
            split(blockRect(lat, i, j), 0);
        }
    }
    for (const room of rooms) paintRect(grid, room.rect, CELL.ROOM);
    return rooms;
}

/** Sides of a rect that lie directly against the hull (outermost grid ring). */
export function hullSidesOf(grid, r) {
    const out = [];
    if (r.z0 === 1) out.push("north");
    if (r.z1 === grid.rows - 1) out.push("south");
    if (r.x0 === 1) out.push("west");
    if (r.x1 === grid.cols - 1) out.push("east");
    return out;
}

// ---------------------------------------------------------------- G10 types

/** Types that G10.7 may assign to ordinary rooms. */
export const GENERIC_TYPES = Object.freeze(
    Object.keys(ROOM_TYPES).filter((id) => {
        const p = ROOM_TYPES[id].placement;
        return p === "any" || p === "perimeter";
    }),
);

function roomDims(room) {
    const w = rectW(room.rect);
    const d = rectD(room.rect);
    return { w, d, short: Math.min(w, d), long: Math.max(w, d), area: w * d };
}

export function fitsType(room, typeId, { ignoreMaxArea = false, ignoreArea = false } = {}) {
    const t = ROOM_TYPES[typeId];
    if (!t) return false;
    const { short, long, area } = roomDims(room);
    if (short < t.minSide[0] || long < t.minSide[1]) return false;
    if (!ignoreArea) {
        if (area < t.area[0]) return false;
        if (!ignoreMaxArea && area > t.area[1]) return false;
    }
    if (t.placement === "perimeter" && room.hullSides.length === 0) return false;
    return true;
}

const inRange = (value, [a, b]) => value >= a && value <= b;

function bestBy(list, score) {
    let best = null;
    let bestScore = -Infinity;
    for (const item of list) {
        const s = score(item);
        if (s > bestScore || (s === bestScore && best && item.id < best.id)) {
            best = item;
            bestScore = s;
        }
    }
    return best;
}

function addTag(room, tag) {
    if (!room.tags.includes(tag)) room.tags.push(tag);
}

/**
 * G10: types, labels and states. Needs room.distStart / distArena (G9),
 * room.hullSides and room.doors (G7/G8). Writes room.type, room.label and tags.
 * Returns warnings for features that could not be placed.
 */
export function assignTypes(ctx, rng) {
    const { layout, params, options } = ctx;
    const sel = params.selection;
    const warnings = [];
    const rooms = ctx.rooms.filter((r) => !r.dead);
    const used = Object.create(null);
    const setType = (room, type, label) => {
        room.type = type;
        room.label = label ?? ROOM_TYPES[type].label;
        used[type] = (used[type] ?? 0) + 1;
    };

    // 1. Fixed rooms.
    for (const room of rooms) {
        if (room.role === "start") {
            setType(room, "liftLobby");
            addTag(room, "start");
        } else if (room.role === "arena") {
            setType(room, "arena", layout.arena.label);
            addTag(room, "boss");
        } else if (room.role === "major") {
            setType(room, room.spec.type, room.spec.label ?? null);
            addTag(room, "major");
        }
    }
    const free = () => rooms.filter((r) => !r.type && !r.special);
    const hasSuite = (room) => room.doors.some((d) => d.variant === "suite");

    // 2. Objective room: maximise start → objective → arena.
    {
        const typeId = layout.objective.type;
        const reachable = free().filter((r) => r.distStart >= 0 && r.distArena >= 0);
        let cands = reachable.filter(
            (r) => inRange(roomDims(r).area, sel.objectiveArea) && r.distStart >= sel.objectiveMinDist && fitsType(r, typeId, { ignoreArea: true }),
        );
        if (!cands.length) cands = reachable.filter((r) => fitsType(r, typeId, { ignoreArea: true }));
        if (!cands.length) cands = reachable;
        const obj = bestBy(cands, (r) => r.distStart + r.distArena);
        if (obj) {
            setType(obj, typeId, layout.objective.label);
            addTag(obj, "objective");
            ctx.objectiveRoom = obj;
        } else {
            warnings.push("G10: no objective room");
        }
    }

    // 3. Survivors: distinct rooms far from the start.
    {
        const count = Math.max(0, Math.floor(options.survivors ?? 0));
        if (count > 0) {
            const cands = rng.shuffle(free().filter((r) => r.distStart >= sel.survivorMinDist && fitsType(r, "quarters", { ignoreArea: true })));
            const picked = cands.slice(0, count);
            if (picked.length < count) warnings.push(`G10: only ${picked.length}/${count} survivor rooms`);
            for (const room of picked) {
                const type = ["medbay", "cryo", "quarters"].find((t) => fitsType(room, t)) ?? "quarters";
                setType(room, type);
                addTag(room, "survivor");
            }
        }
    }

    // 4. Airlock: smallest perimeter room with one corridor door.
    if (options.airlock) {
        const base = free().filter(
            (r) => r.hullSides.length > 0 && r.doors.length === 1 && r.doors[0].variant === "standard" && !hasSuite(r),
        );
        // Relaxation chain: 02 G10.4 first, then up to the one-door limit, then any area.
        const oneDoorArea = [sel.airlockArea[0], Math.max(sel.airlockArea[1], params.doors.largeRoomArea)];
        const steps = [
            (r) => inRange(roomDims(r).area, sel.airlockArea) && r.distStart >= sel.airlockMinDist,
            (r) => inRange(roomDims(r).area, sel.airlockArea),
            (r) => inRange(roomDims(r).area, oneDoorArea) && r.distStart >= sel.airlockMinDist,
            (r) => inRange(roomDims(r).area, oneDoorArea),
            () => true,
        ];
        let cands = [];
        for (const step of steps) {
            cands = base.filter(step);
            if (cands.length) break;
        }
        const room = bestBy(cands, (r) => -roomDims(r).area);
        if (room) {
            setType(room, "airlock");
            addTag(room, "airlock");
            ctx.airlockRoom = room;
        } else {
            warnings.push("G10: no airlock room");
        }
    }

    // 5. Escape bay (S9): perimeter room 70–160 m from the arena, closest to the start.
    if (options.escape ?? layout.escape) {
        const base = free().filter((r) => r.hullSides.length > 0 && roomDims(r).area >= sel.escapeMinArea && !hasSuite(r) && r.distArena >= 0);
        let cands = base.filter((r) => inRange(r.distArena, sel.escapeDistArena));
        let room;
        if (cands.length) {
            room = bestBy(cands, (r) => -r.distStart);
        } else {
            const mid = (sel.escapeDistArena[0] + sel.escapeDistArena[1]) / 2;
            room = bestBy(base, (r) => -Math.abs(r.distArena - mid));
            if (room) warnings.push("G10: escape bay outside the 70–160 m band");
        }
        if (room) {
            setType(room, "escapeBay");
            addTag(room, "escape");
            ctx.escapeRoom = room;
        } else {
            warnings.push("G10: no escape bay");
        }
    }

    // 6. No-oxygen room (keeps its generic type, gets tags).
    if (options.oxygenZone) {
        const base = free().filter((r) => !r.tags.includes("noOxygen"));
        let cands = base.filter((r) => inRange(roomDims(r).area, sel.oxygenArea) && r.distStart >= sel.oxygenMinDist);
        if (!cands.length) cands = base.filter((r) => inRange(roomDims(r).area, sel.oxygenArea));
        const twoDoors = cands.filter((r) => r.doors.length >= 2);
        const room = rng.pick(twoDoors.length ? twoDoors : cands);
        if (room) {
            addTag(room, "noOxygen");
            addTag(room, "damaged");
            room.special = true; // excluded from later special picks, typed in step 7
            ctx.oxygenRoom = room;
        } else {
            warnings.push("G10: no oxygen zone room");
        }
    }

    // 7. Ordinary rooms: weighted by theme, halved per repeat.
    const weights = layout.themeWeights ?? {};
    for (const room of rooms) {
        if (room.type) continue;
        const weightOf = (t) => (weights[t] ?? 0) * Math.pow(0.5, used[t] ?? 0);
        let cands = GENERIC_TYPES.filter((t) => fitsType(room, t));
        let pick = rng.weighted(cands, weightOf);
        if (!pick) pick = rng.weighted(cands, (t) => 0.25 * Math.pow(0.5, used[t] ?? 0));
        if (!pick) {
            cands = GENERIC_TYPES.filter((t) => fitsType(room, t, { ignoreMaxArea: true }));
            pick = rng.weighted(cands, (t) => (weights[t] ?? 0.25) * Math.pow(0.5, used[t] ?? 0));
        }
        setType(room, pick ?? "storage");
    }

    // 9. State: damaged / dark, lair tag.
    for (const room of rooms) {
        const damaged = rng.chance(layout.damage ?? 0);
        const dark = rng.chance(layout.darkRooms ?? 0);
        if (damaged) addTag(room, "damaged");
        const darkAllowed = !["start", "arena"].includes(room.role) && !room.tags.includes("objective") && !room.tags.includes("airlock");
        if (dark && darkAllowed) addTag(room, "dark");
        if (ROOM_TYPES[room.type]?.lair) addTag(room, "lair");
        if (hasSuite(room)) addTag(room, "suite");
        delete room.special;
    }
    return warnings;
}
