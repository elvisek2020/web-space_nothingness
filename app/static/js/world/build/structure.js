// [B] Room structure of the v7 station (02 §12.3, 04 §7.5 R-B1): floors, ceilings,
// walls split into the bands 0–1.1 / 1.1–2.6 / 2.6+ m, lintels over door passages,
// ceiling steps between zones, deep door passages and hull windows.
//
// Only faces visible from inside a zone are generated (wall boxes have no back
// faces). Every face lies in a plane of the 1 m PlanGrid; UVs are in metres and
// no quad is larger than `meshCell` (bake resolution of stream D).
//
// Output keys (material keys, see world/level-builder.js#MATERIAL_SPECS):
//   zone:  "floor" | "grate" | "ceiling" | "wall|lower" | "wall|mid" | "wall|upper"   (structure, ≤ 6 meshes)
//          "trim" | "glass"                                                          (window frames and panes)
//   door:  "trim" (passage floor, jambs, soffit, frames) | "hazard" (blast door frames)
//
// B6 (draw calls): the passage of an animated door is split at the leaf plane and each
// half goes into the zone on its side (frame on that face, floor, jambs and soffit up
// to the leaf). The half beyond the leaf is only seen through the open door, i.e. when
// the portal shows the zone behind it, so door passages need no meshes of their own.
import { CELL, isPassable } from "../generator/plan-grid.js";
import { WriterSet } from "./geometry-writer.js";

export const WALL_BANDS = Object.freeze([
    { key: "wall|lower", y0: 0, y1: 1.1 },
    { key: "wall|mid", y0: 1.1, y1: 2.6 },
    { key: "wall|upper", y0: 2.6, y1: Infinity },
]);
export const STRUCTURE_KEYS = Object.freeze(["floor", "grate", "ceiling", "wall|lower", "wall|mid", "wall|upper"]);

const EPS = 1e-6;
const WINDOW_REVEAL = 0.6; // depth of the window reveal into the hull wall (m)
const WINDOW_GLASS = 0.35; // glass plane behind the wall face (m)
const FRAME_POST = 0.18; // door frame post width (m)
const FRAME_DEPTH = 0.1; // frame protrusion into the zone (m)
const FRAME_LINTEL = 0.24; // frame bar above the opening (m)

const SIDES = Object.freeze({
    north: { axis: "z", dir: 1 },
    south: { axis: "z", dir: -1 },
    west: { axis: "x", dir: 1 },
    east: { axis: "x", dir: -1 },
});

/** Splits [y0, y1] at the band cuts and into rows ≤ cell; calls fn(key, ya, yb). */
export function forEachWallRow(y0, y1, cell, fn) {
    for (const band of WALL_BANDS) {
        const a = Math.max(y0, band.y0);
        const b = Math.min(y1, band.y1);
        if (b - a < EPS) continue;
        const rows = Math.max(1, Math.ceil((b - a) / cell - EPS));
        const h = (b - a) / rows;
        for (let r = 0; r < rows; r += 1) fn(band.key, a + r * h, r === rows - 1 ? b : a + (r + 1) * h);
    }
}

/** Splits [a, b] into pieces ≤ cell; calls fn(pa, pb). */
function forEachPiece(a, b, cell, fn) {
    const n = Math.max(1, Math.ceil((b - a) / cell - EPS));
    const step = (b - a) / n;
    for (let i = 0; i < n; i += 1) fn(a + i * step, i === n - 1 ? b : a + (i + 1) * step);
}

function wallSpan(set, axis, fixed, a, b, y0, y1, dir, cell) {
    if (b - a < EPS || y1 - y0 < EPS) return;
    forEachPiece(a, b, cell, (pa, pb) => {
        forEachWallRow(y0, y1, cell, (key, ya, yb) => set.get(key).wall(axis, fixed, pa, pb, ya, yb, dir));
    });
}

function flatGrid(writer, minX, maxX, minZ, maxZ, y, dir, cell) {
    forEachPiece(minX, maxX, cell, (x0, x1) => {
        forEachPiece(minZ, maxZ, cell, (z0, z1) => writer.flat(x0, x1, z0, z1, y, dir));
    });
}

function isZeroDepth(rect) {
    return rect.x0 === rect.x1 || rect.z0 === rect.z1;
}

/** Zero-depth doors (portals, hatches) by zone pair "a|b" with a < b. */
function zeroDepthDoors(plan) {
    const map = new Map();
    for (const door of plan.doors) {
        if (!isZeroDepth(door.rect)) continue;
        const key = door.a < door.b ? `${door.a}|${door.b}` : `${door.b}|${door.a}`;
        map.set(key, door);
    }
    return map;
}

/**
 * Wall top of one cell edge of zone `zone`, looking at the neighbour cell (nx, nz):
 * 0 = full wall, h = face from h up to the ceiling (lintel or ceiling step),
 * ≥ ceiling = no face.
 */
function edgeTop(plan, zone, nx, nz, zeroDoors) {
    const { grid } = plan;
    if (nx < 0 || nz < 0 || nx >= grid.cols || nz >= grid.rows) return 0;
    const k = nz * grid.cols + nx;
    const type = grid.cell[k];
    if (!isPassable(type)) return 0;
    if (type === CELL.DOOR && grid.door[k] >= 0) return plan.doors[grid.door[k]].height;
    const other = grid.zone[k];
    if (other === zone.index || other < 0) return zone.ceilingY;
    const key = other < zone.index ? `${other}|${zone.index}` : `${zone.index}|${other}`;
    const door = zeroDoors.get(key);
    const otherCeiling = plan.rooms[other].ceilingY;
    return door ? door.height : Math.min(zone.ceilingY, otherCeiling);
}

/** Windows of a zone side as [lo, hi] intervals along the wall with sill/top. */
function sideWindows(windows, zoneIndex, side) {
    return windows
        .filter((w) => w.roomIndex === zoneIndex && w.side === side)
        .map((w) => {
            const along = SIDES[side].axis === "z" ? "x" : "z";
            const lo = Math.min(w.a[along], w.b[along]);
            const hi = Math.max(w.a[along], w.b[along]);
            return { lo, hi, sill: w.sill, top: w.top, view: w.view };
        });
}

/**
 * Builds the structure of one zone into `set`.
 * @returns {{ windows: number, runs: Array<{ side: string, axis: string, fixed: number, a: number, b: number, top: number, dir: number }> }}
 */
function buildZone(plan, zone, set, options, zeroDoors) {
    const { grid } = plan;
    const cell = options.meshCell;
    const r = zone.rect;
    const minX = grid.originX + r.x0;
    const maxX = grid.originX + r.x1;
    const minZ = grid.originZ + r.z0;
    const maxZ = grid.originZ + r.z1;
    const ceiling = zone.ceilingY;
    const floorKey = zone.zone === "corridor" || zone.zone === "shaft" ? "grate" : "floor";
    flatGrid(set.get(floorKey), minX, maxX, minZ, maxZ, 0, 1, cell);
    if (floorKey === "grate") {
        // Dark sub-floor under the see-through grating (alphaTest in the v7 look).
        flatGrid(set.get("wall|lower"), minX, maxX, minZ, maxZ, -0.35, 1, Math.max(cell, 2));
    }
    flatGrid(set.get("ceiling"), minX, maxX, minZ, maxZ, ceiling, -1, cell);

    let windowCount = 0;
    const runs = [];
    for (const side of Object.keys(SIDES)) {
        const { axis, dir } = SIDES[side];
        // Cells along the side and the neighbour offset.
        const alongX = axis === "z";
        const fixed = side === "north" ? minZ : side === "south" ? maxZ : side === "west" ? minX : maxX;
        const start = alongX ? r.x0 : r.z0;
        const end = alongX ? r.x1 : r.z1;
        const origin = alongX ? grid.originX : grid.originZ;
        const windows = sideWindows(options.windows, zone.index, side);
        windowCount += windows.length;
        // Runs of equal edge tops.
        let runStart = start;
        let runTop = null;
        const flush = (to) => {
            if (runTop === null) return;
            const a = origin + runStart;
            const b = origin + to;
            runs.push({ side, axis, fixed, a, b, top: runTop, dir });
            emitEdgeRun(set, axis, fixed, a, b, runTop, ceiling, dir, cell, windows, runTop === 0);
        };
        for (let c = start; c < end; c += 1) {
            const nx = alongX ? c : side === "west" ? r.x0 - 1 : r.x1;
            const nz = alongX ? (side === "north" ? r.z0 - 1 : r.z1) : c;
            const top = edgeTop(plan, zone, nx, nz, zeroDoors);
            if (runTop === null) {
                runTop = top;
                runStart = c;
            } else if (Math.abs(top - runTop) > EPS) {
                flush(c);
                runTop = top;
                runStart = c;
            }
        }
        flush(end);
        for (const w of windows) emitWindow(set, axis, fixed, dir, w);
    }
    return { windows: windowCount, runs };
}

function emitEdgeRun(set, axis, fixed, a, b, top, ceiling, dir, cell, windows, fullWall) {
    if (ceiling - top < EPS) return;
    if (!fullWall || windows.length === 0) {
        wallSpan(set, axis, fixed, a, b, top, ceiling, dir, cell);
        return;
    }
    // Full wall with windows: cut [sill, top] over each window interval.
    const cuts = windows
        .filter((w) => w.hi > a + EPS && w.lo < b - EPS)
        .sort((p, q) => p.lo - q.lo);
    let cursor = a;
    for (const w of cuts) {
        const lo = Math.max(a, w.lo);
        const hi = Math.min(b, w.hi);
        if (lo > cursor + EPS) wallSpan(set, axis, fixed, cursor, lo, 0, ceiling, dir, cell);
        wallSpan(set, axis, fixed, lo, hi, 0, w.sill, dir, cell);
        wallSpan(set, axis, fixed, lo, hi, w.top, ceiling, dir, cell);
        cursor = Math.max(cursor, hi);
    }
    if (b > cursor + EPS) wallSpan(set, axis, fixed, cursor, b, 0, ceiling, dir, cell);
}

/** Window reveal (trim), mullions and the glass pane behind the wall plane. */
function emitWindow(set, axis, fixed, dir, w) {
    const trim = set.get("trim");
    const out = -dir; // outward (away from the zone)
    const p0 = fixed;
    const p1 = fixed + out * WINDOW_REVEAL;
    const lo = Math.min(p0, p1);
    const hi = Math.max(p0, p1);
    if (axis === "z") {
        // Sill (faces up), head (faces down), jambs (face along x into the opening).
        trim.flat(w.lo, w.hi, lo, hi, w.sill, 1);
        trim.flat(w.lo, w.hi, lo, hi, w.top, -1);
        trim.wall("x", w.lo, lo, hi, w.sill, w.top, 1);
        trim.wall("x", w.hi, lo, hi, w.sill, w.top, -1);
        const g = fixed + out * WINDOW_GLASS;
        set.get("glass").wall("z", g, w.lo, w.hi, w.sill, w.top, dir);
        // Mullions every ≤ 1.6 m and a sill ledge.
        const n = Math.max(1, Math.round((w.hi - w.lo) / 1.6));
        for (let i = 1; i < n; i += 1) {
            const x = w.lo + ((w.hi - w.lo) * i) / n;
            trim.box(x - 0.05, x + 0.05, w.sill, w.top, Math.min(g, g + dir * 0.08), Math.max(g, g + dir * 0.08));
        }
        trim.box(w.lo - 0.1, w.hi + 0.1, w.sill - 0.06, w.sill, Math.min(fixed, fixed + dir * 0.18), Math.max(fixed, fixed + dir * 0.18));
    } else {
        trim.flat(lo, hi, w.lo, w.hi, w.sill, 1);
        trim.flat(lo, hi, w.lo, w.hi, w.top, -1);
        trim.wall("z", w.lo, lo, hi, w.sill, w.top, 1);
        trim.wall("z", w.hi, lo, hi, w.sill, w.top, -1);
        const g = fixed + out * WINDOW_GLASS;
        set.get("glass").wall("x", g, w.lo, w.hi, w.sill, w.top, dir);
        const n = Math.max(1, Math.round((w.hi - w.lo) / 1.6));
        for (let i = 1; i < n; i += 1) {
            const z = w.lo + ((w.hi - w.lo) * i) / n;
            trim.box(Math.min(g, g + dir * 0.08), Math.max(g, g + dir * 0.08), w.sill, w.top, z - 0.05, z + 0.05);
        }
        trim.box(Math.min(fixed, fixed + dir * 0.18), Math.max(fixed, fixed + dir * 0.18), w.sill - 0.06, w.sill, w.lo - 0.1, w.hi + 0.1);
    }
}

/** World rect of a plan rect. */
export function worldRectOf(grid, r) {
    return { minX: grid.originX + r.x0, maxX: grid.originX + r.x1, minZ: grid.originZ + r.z0, maxZ: grid.originZ + r.z1 };
}

/**
 * Door frame posts and lintel bar on a face plane (normal coordinate `face`,
 * protruding by FRAME_DEPTH along `dir`).
 */
function emitFrame(writer, door, face, dir, height) {
    const half = door.width / 2;
    const d0 = Math.min(face, face + dir * FRAME_DEPTH);
    const d1 = Math.max(face, face + dir * FRAME_DEPTH);
    const top = height + FRAME_LINTEL;
    if (door.axis === "x") {
        writer.box(door.x - half - FRAME_POST, door.x - half, 0, top, d0, d1);
        writer.box(door.x + half, door.x + half + FRAME_POST, 0, top, d0, d1);
        writer.box(door.x - half, door.x + half, height, top, d0, d1);
    } else {
        writer.box(d0, d1, 0, top, door.z - half - FRAME_POST, door.z - half);
        writer.box(d0, d1, 0, top, door.z + half, door.z + half + FRAME_POST);
        writer.box(d0, d1, height, top, door.z - half, door.z + half);
    }
}

/**
 * Passage geometry of one animated door between the normal coordinates [from, to]
 * (the whole passage or one half of it): floor, jambs and soffit of a deep passage.
 */
function buildPassage(trim, door, rect, from, to, cell) {
    const h = door.height;
    if (to - from < EPS) return;
    if (door.axis === "x") {
        flatGrid(trim, rect.minX, rect.maxX, from, to, 0, 1, cell);
        flatGrid(trim, rect.minX, rect.maxX, from, to, h, -1, cell);
        wallSpanSingle(trim, "x", rect.minX, from, to, 0, h, 1, cell);
        wallSpanSingle(trim, "x", rect.maxX, from, to, 0, h, -1, cell);
    } else {
        flatGrid(trim, from, to, rect.minZ, rect.maxZ, 0, 1, cell);
        flatGrid(trim, from, to, rect.minZ, rect.maxZ, h, -1, cell);
        wallSpanSingle(trim, "z", rect.minZ, from, to, 0, h, 1, cell);
        wallSpanSingle(trim, "z", rect.maxZ, from, to, 0, h, -1, cell);
    }
}

/**
 * Zone index on the low side (smaller normal coordinate) of a door and on the high side.
 * @returns {[number, number]}
 */
export function doorSides(plan, door) {
    const ra = plan.rooms[door.a]?.rect;
    if (!ra) return [door.a, door.b];
    const normalZ = door.axis === "x";
    const zoneCentre = normalZ ? (ra.z0 + ra.z1) / 2 : (ra.x0 + ra.x1) / 2;
    const doorCentre = normalZ ? (door.rect.z0 + door.rect.z1) / 2 : (door.rect.x0 + door.rect.x1) / 2;
    return zoneCentre <= doorCentre ? [door.a, door.b] : [door.b, door.a];
}

/**
 * Passage geometry of one animated door: floor, jambs and soffit of a deep passage
 * and frames on both faces (zero-depth hatches: frames on the boundary).
 * @param {import("./geometry-writer.js").WriterSet} loSet set of the low side (frame at the low face, passage up to the leaf)
 * @param {import("./geometry-writer.js").WriterSet} [hiSet] set of the high side (default: loSet, the whole door)
 */
function buildDoor(plan, door, loSet, cell, hiSet = loSet) {
    const rect = worldRectOf(plan.grid, door.rect);
    const frameKey = door.variant === "blast" ? "hazard" : "trim";
    const h = door.height;
    const lo = door.axis === "x" ? rect.minZ : rect.minX;
    const hi = door.axis === "x" ? rect.maxZ : rect.maxX;
    if (!isZeroDepth(door.rect)) {
        // The leaves close at the door centre (world/doors.js): split there.
        const centre = door.axis === "x" ? door.z : door.x;
        const mid = Math.min(hi, Math.max(lo, Number.isFinite(centre) ? centre : (lo + hi) / 2));
        if (hiSet === loSet) buildPassage(loSet.get("trim"), door, rect, lo, hi, cell);
        else {
            buildPassage(loSet.get("trim"), door, rect, lo, mid, cell);
            buildPassage(hiSet.get("trim"), door, rect, mid, hi, cell);
        }
    }
    emitFrame(loSet.get(frameKey), door, lo, -1, h);
    emitFrame(hiSet.get(frameKey), door, hi, 1, h);
}

function triangleTotal(set) {
    let total = 0;
    for (const writer of set.writers.values()) total += writer.triangleCount;
    return total;
}

function wallSpanSingle(writer, axis, fixed, a, b, y0, y1, dir, cell) {
    forEachPiece(a, b, cell, (pa, pb) => {
        forEachPiece(y0, y1, cell, (ya, yb) => writer.wall(axis, fixed, pa, pb, ya, yb, dir));
    });
}

/** Marks the walk cells (0.5 m) of a plan rect as covered by floor geometry. */
function coverRect(coverage, walk, grid, r) {
    const scale = Math.round(1 / walk.cellSize);
    const offX = Math.round((grid.originX - walk.originX) / walk.cellSize);
    const offZ = Math.round((grid.originZ - walk.originZ) / walk.cellSize);
    for (let z = r.z0 * scale; z < r.z1 * scale; z += 1) {
        const row = z + offZ;
        if (row < 0 || row >= walk.rows) continue;
        for (let x = r.x0 * scale; x < r.x1 * scale; x += 1) {
            const col = x + offX;
            if (col < 0 || col >= walk.cols) continue;
            coverage[row * walk.cols + col] = 1;
        }
    }
}

/**
 * Structure of the whole station.
 * @param {object} plan StationPlan (grid, rooms, doors, walk, interior.windows)
 * @param {{ meshCell?: number, sets?: WriterSet[] }} [options]
 *   sets: writer set per zone (render clusters share one set, B6), default one new set per zone.
 *   The halves of every animated door go into the zones on their sides (B6).
 * @returns {{ zones: WriterSet[], runs: object[][], floorCoverage: Uint8Array, windows: number, doorTriangles: number }}
 *   runs[zone] = wall runs of the zone (side, axis, fixed, a, b, top: 0 full wall | lintel/step height, dir)
 */
export function buildStructure(plan, options = {}) {
    const meshCell = Math.max(0.5, options.meshCell ?? 1);
    const windows = plan.interior?.windows ?? [];
    const zeroDoors = zeroDepthDoors(plan);
    const zones = [];
    const runs = [];
    let windowCount = 0;
    const walk = plan.walk;
    const floorCoverage = new Uint8Array(walk ? walk.cols * walk.rows : 0);
    for (const zone of plan.rooms) {
        const set = options.sets?.[zone.index] ?? new WriterSet();
        const built = buildZone(plan, zone, set, { meshCell, windows }, zeroDoors);
        windowCount += built.windows;
        runs.push(built.runs);
        if (walk) coverRect(floorCoverage, walk, plan.grid, zone.rect);
        zones.push(set);
    }
    let doorTriangles = 0;
    for (const door of plan.doors) {
        if (door.kind === "open") continue;
        const [loZone, hiZone] = doorSides(plan, door);
        const loSet = zones[loZone] ?? zones[door.a];
        const hiSet = zones[hiZone] ?? loSet;
        const before = triangleTotal(loSet) + (hiSet === loSet ? 0 : triangleTotal(hiSet));
        buildDoor(plan, door, loSet, meshCell, hiSet);
        doorTriangles += triangleTotal(loSet) + (hiSet === loSet ? 0 : triangleTotal(hiSet)) - before;
        if (walk && !isZeroDepth(door.rect)) coverRect(floorCoverage, walk, plan.grid, door.rect);
    }
    // Open doors with depth (none in v7 today) still need a floor.
    for (const door of plan.doors) {
        if (door.kind !== "open" || isZeroDepth(door.rect)) continue;
        const set = zones[door.a];
        const rect = worldRectOf(plan.grid, door.rect);
        flatGrid(set.get("floor"), rect.minX, rect.maxX, rect.minZ, rect.maxZ, 0, 1, meshCell);
        flatGrid(set.get("ceiling"), rect.minX, rect.maxX, rect.minZ, rect.maxZ, door.height, -1, meshCell);
        if (walk) coverRect(floorCoverage, walk, plan.grid, door.rect);
    }
    return { zones, runs, floorCoverage, windows: windowCount, doorTriangles };
}
