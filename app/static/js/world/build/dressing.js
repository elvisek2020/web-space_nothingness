// [B] Structural dressing of the v7 station (02 §12.3 "Detaily", §12.8): corridor
// frames (ribs and ceiling beams), cable trays and pipes, kick plates, light strips,
// fixture housings at the light anchors, ceiling trusses of the halls, vent grates
// and the decorative lift door of the start room.
//
// Everything is static, without collision, and written into the zone's WriterSet
// (material keys "trim", "pipe", "hazard", "grate", "door", "fixture:<rgb hex>").
// Emissive lenses at the anchors are drawn here only for the legacy look; with
// the v7 look stream D draws them (visuals/fixture-lenses.js, 04 §5.5).

const EPS = 1e-6;
const DOOR_FRAME_LINTEL = 0.24; // keep in sync with structure.js FRAME_LINTEL
const RIB_SPACING = 4;
const RIB_WIDTH = 0.26;
const RIB_DEPTH = 0.14;
const KICK_HEIGHT = 0.14;
const STRIP_Y0 = 0.17;
const STRIP_Y1 = 0.21;

export const LIGHT_STRIP_COLOR = 0xe8f0ff;
export const EMERGENCY_COLOR = 0xff5040;

/** "fixture:<hex>" material key of an emissive colour. */
export function fixtureKey(color) {
    return `fixture:${(color >>> 0).toString(16).padStart(6, "0")}`;
}

/** Wall run covers `pos` (along the wall) with a full wall (no door below). */
function fullWallAt(runs, side, pos) {
    for (const run of runs) {
        if (run.side !== side || run.top !== 0) continue;
        if (pos > run.a + EPS && pos < run.b - EPS) return true;
    }
    return false;
}

/** Box that hugs a wall run: depth from the wall plane into the zone, [y0, y1], along [a, b]. */
function wallBox(writer, run, a, b, y0, y1, offset, depth) {
    const p0 = run.fixed + run.dir * offset;
    const p1 = run.fixed + run.dir * (offset + depth);
    const lo = Math.min(p0, p1);
    const hi = Math.max(p0, p1);
    if (run.axis === "z") writer.box(a, b, y0, y1, lo, hi);
    else writer.box(lo, hi, y0, y1, a, b);
}

/** Horizontal pipe along a wall run at height y, `offset` m from the wall. */
function wallPipe(writer, run, a, b, y, offset, radius) {
    const c = run.fixed + run.dir * offset;
    writer.pipe(run.axis === "z" ? "x" : "z", a, b, c, y, radius, 6);
}

/** Runs whose opening (door lintel + frame) stays below y − clearance. */
function runsBelow(runs, y, clearance) {
    return runs.filter((run) => run.top === 0 || run.top + DOOR_FRAME_LINTEL + clearance < y);
}

function zoneRect(plan, zone) {
    const { grid } = plan;
    const r = zone.rect;
    return {
        minX: grid.originX + r.x0,
        maxX: grid.originX + r.x1,
        minZ: grid.originZ + r.z0,
        maxZ: grid.originZ + r.z1,
    };
}

/** Kick plates (all zones) and, in corridors, an accent light strip above them. */
function dressWalls(set, zone, runs, accent) {
    const trim = set.get("trim");
    const strip = zone.zone === "corridor" || zone.zone === "junction" ? set.get(fixtureKey(accent)) : null;
    for (const run of runs) {
        if (run.top !== 0) continue;
        wallBox(trim, run, run.a, run.b, 0, KICK_HEIGHT, 0, 0.035);
        if (strip) wallBox(strip, run, run.a, run.b, STRIP_Y0, STRIP_Y1, 0, 0.02);
    }
}

/** Ribs and ceiling beams every 4 m across a corridor, trays and pipes along it. */
function dressCorridor(set, plan, zone, runs, options) {
    const w = zoneRect(plan, zone);
    const W = w.maxX - w.minX;
    const D = w.maxZ - w.minZ;
    const alongX = W >= D;
    const len = alongX ? W : D;
    const ceiling = zone.ceilingY;
    const trim = set.get("trim");
    const sideA = alongX ? "north" : "west";
    const sideB = alongX ? "south" : "east";
    const count = Math.max(1, Math.floor(len / RIB_SPACING));
    const start = (len - (count - 1) * RIB_SPACING) / 2;
    const lens = options.legacyLenses ? set.get(fixtureKey(LIGHT_STRIP_COLOR)) : null;
    for (let i = 0; i < count; i += 1) {
        const t = (alongX ? w.minX : w.minZ) + start + i * RIB_SPACING;
        const a = t - RIB_WIDTH / 2;
        const b = t + RIB_WIDTH / 2;
        // Ceiling beam wall to wall.
        if (alongX) trim.box(a, b, ceiling - 0.32, ceiling, w.minZ, w.maxZ);
        else trim.box(w.minX, w.maxX, ceiling - 0.32, ceiling, a, b);
        // Ribs down the walls where the wall is solid.
        for (const side of [sideA, sideB]) {
            if (!fullWallAt(runs, side, t - RIB_WIDTH) || !fullWallAt(runs, side, t + RIB_WIDTH)) continue;
            const run = runs.find((r) => r.side === side && r.top === 0 && t > r.a && t < r.b);
            if (run) wallBox(trim, run, a, b, 0, ceiling - 0.32, 0, RIB_DEPTH);
        }
        // Side corridors: a light panel between the beams (legacy look only).
        if (lens && zone.type !== "mainCorridor" && i < count - 1) {
            const m = t + RIB_SPACING / 2;
            if (alongX) lens.box(m - 0.6, m + 0.6, ceiling - 0.06, ceiling - 0.02, (w.minZ + w.maxZ) / 2 - 0.2, (w.minZ + w.maxZ) / 2 + 0.2);
            else lens.box((w.minX + w.maxX) / 2 - 0.2, (w.minX + w.maxX) / 2 + 0.2, ceiling - 0.06, ceiling - 0.02, m - 0.6, m + 0.6);
        }
    }
    // Main corridor: continuous light strip along the ceiling (emissive, both looks).
    if (zone.type === "mainCorridor") {
        const strip = set.get(fixtureKey(LIGHT_STRIP_COLOR));
        const c = alongX ? (w.minZ + w.maxZ) / 2 : (w.minX + w.maxX) / 2;
        if (alongX) strip.box(w.minX + 0.3, w.maxX - 0.3, ceiling - 0.4, ceiling - 0.34, c - 0.16, c + 0.16);
        else strip.box(c - 0.16, c + 0.16, ceiling - 0.4, ceiling - 0.34, w.minZ + 0.3, w.maxZ - 0.3);
    }
    // Cable tray on side A, two pipes on side B (above the door frames).
    const trayY = ceiling - 0.8;
    for (const run of runsBelow(runs, trayY, 0.15)) {
        if (run.side === sideA) {
            wallBox(trim, run, run.a, run.b, trayY - 0.05, trayY, 0.06, 0.42);
            wallBox(trim, run, run.a, run.b, trayY, trayY + 0.12, 0.44, 0.03);
        }
    }
    const pipe = set.get("pipe");
    for (const run of runsBelow(runs, ceiling - 0.95, 0.12)) {
        if (run.side !== sideB) continue;
        wallPipe(pipe, run, run.a, run.b, ceiling - 0.62, 0.32, 0.1);
        wallPipe(pipe, run, run.a, run.b, ceiling - 0.88, 0.22, 0.065);
    }
}

/** Shafts: dense pipes on both walls, a low cable run. */
function dressShaft(set, plan, zone, runs) {
    const pipe = set.get("pipe");
    const ceiling = zone.ceilingY;
    for (const run of runsBelow(runs, ceiling - 0.4, 0.05)) {
        wallPipe(pipe, run, run.a, run.b, ceiling - 0.35, 0.16, 0.08);
    }
    for (const run of runs) {
        if (run.top !== 0) continue;
        wallPipe(pipe, run, run.a, run.b, 1.6, 0.12, 0.05);
    }
}

/** Ceiling trusses across tall halls (ceiling ≥ 6.5 m). */
function dressHall(set, plan, zone) {
    const w = zoneRect(plan, zone);
    const W = w.maxX - w.minX;
    const D = w.maxZ - w.minZ;
    const acrossX = W <= D; // beams span the short side
    const len = acrossX ? D : W;
    const ceiling = zone.ceilingY;
    const trim = set.get("trim");
    const count = Math.max(1, Math.floor(len / 4));
    const start = (len - (count - 1) * 4) / 2;
    for (let i = 0; i < count; i += 1) {
        const t = (acrossX ? w.minZ : w.minX) + start + i * 4;
        if (acrossX) {
            trim.box(w.minX, w.maxX, ceiling - 0.55, ceiling - 0.45, t - 0.18, t + 0.18);
            trim.box(w.minX, w.maxX, ceiling - 0.1, ceiling, t - 0.12, t + 0.12);
        } else {
            trim.box(t - 0.18, t + 0.18, ceiling - 0.55, ceiling - 0.45, w.minZ, w.maxZ);
            trim.box(t - 0.12, t + 0.12, ceiling - 0.1, ceiling, w.minZ, w.maxZ);
        }
    }
}

/** Machine rooms: two pipes along every solid wall above the doors. */
function dressPipes(set, zone, runs, y) {
    const pipe = set.get("pipe");
    for (const run of runsBelow(runs, y - 0.2, 0.1)) {
        wallPipe(pipe, run, run.a + 0.2, run.b - 0.2, y, 0.3, 0.12);
        wallPipe(pipe, run, run.a + 0.2, run.b - 0.2, y - 0.4, 0.22, 0.07);
    }
}

/** Hazard floor band 1 m from the walls (hangar, docking, escape bay, arena). */
function dressFloorBand(set, plan, zone) {
    const w = zoneRect(plan, zone);
    const hazard = set.get("hazard");
    const y = 0.006;
    const i0 = 1.0;
    const i1 = 1.3;
    if (w.maxX - w.minX < 2 * i1 + 1 || w.maxZ - w.minZ < 2 * i1 + 1) return;
    hazard.flat(w.minX + i0, w.maxX - i0, w.minZ + i0, w.minZ + i1, y, 1);
    hazard.flat(w.minX + i0, w.maxX - i0, w.maxZ - i1, w.maxZ - i0, y, 1);
    hazard.flat(w.minX + i0, w.minX + i1, w.minZ + i1, w.maxZ - i1, y, 1);
    hazard.flat(w.maxX - i1, w.maxX - i0, w.minZ + i1, w.maxZ - i1, y, 1);
}

/** Fixture housings at the light anchors (+ emissive lenses for the legacy look). */
function dressAnchors(sets, plan, options) {
    const { grid } = plan;
    for (const anchor of plan.interior?.anchors ?? []) {
        const zone = plan.rooms[anchor.roomIndex];
        const set = sets[anchor.roomIndex];
        if (!zone || !set) continue;
        const trim = set.get("trim");
        const ceiling = zone.ceilingY;
        const lens = options.legacyLenses ? set.get(fixtureKey(anchor.kind === "emergency" ? EMERGENCY_COLOR : anchor.color)) : null;
        const r = zone.rect;
        const W = r.x1 - r.x0;
        const D = r.z1 - r.z0;
        const alongX = W >= D;
        if (anchor.kind === "ceiling") {
            const hx = alongX ? 0.8 : 0.22;
            const hz = alongX ? 0.22 : 0.8;
            trim.box(anchor.x - hx, anchor.x + hx, ceiling - 0.09, ceiling, anchor.z - hz, anchor.z + hz);
            if (lens) lens.box(anchor.x - hx + 0.08, anchor.x + hx - 0.08, ceiling - 0.12, ceiling - 0.09, anchor.z - hz + 0.06, anchor.z + hz - 0.06);
        } else if (anchor.kind === "spot") {
            trim.prism(anchor.x, anchor.z, 0.42, anchor.y - 0.1, ceiling, 10, false);
            trim.box(anchor.x - 0.06, anchor.x + 0.06, anchor.y + 0.2, ceiling, anchor.z - 0.06, anchor.z + 0.06);
            if (lens) lens.box(anchor.x - 0.3, anchor.x + 0.3, anchor.y - 0.14, anchor.y - 0.1, anchor.z - 0.3, anchor.z + 0.3);
        } else if (anchor.kind === "wall") {
            // Shaft cage lamp hanging from the ceiling.
            trim.box(anchor.x - 0.18, anchor.x + 0.18, anchor.y - 0.12, anchor.y + 0.12, anchor.z - 0.18, anchor.z + 0.18, 63);
            trim.box(anchor.x - 0.03, anchor.x + 0.03, anchor.y + 0.12, ceiling, anchor.z - 0.03, anchor.z + 0.03);
            if (lens) lens.box(anchor.x - 0.12, anchor.x + 0.12, anchor.y - 0.15, anchor.y - 0.12, anchor.z - 0.12, anchor.z + 0.12);
        } else if (anchor.kind === "emergency") {
            trim.box(anchor.x - 0.14, anchor.x + 0.14, anchor.y - 0.05, anchor.y + 0.08, anchor.z - 0.14, anchor.z + 0.14, 63);
            if (lens) lens.box(anchor.x - 0.09, anchor.x + 0.09, anchor.y - 0.12, anchor.y - 0.05, anchor.z - 0.09, anchor.z + 0.09);
        }
        // console anchors: the terminal prop carries its own screen.
        void grid;
    }
}

/** Ceiling vent grates (02 §9.4): frame + grating facing down. */
function dressGrates(sets, plan) {
    for (const g of plan.interior?.grates ?? []) {
        const zone = plan.rooms[g.roomIndex];
        const set = sets[g.roomIndex];
        if (!zone || !set) continue;
        const y = zone.ceilingY;
        const trim = set.get("trim");
        trim.box(g.x - 0.6, g.x + 0.6, y - 0.07, y, g.z - 0.6, g.z - 0.48);
        trim.box(g.x - 0.6, g.x + 0.6, y - 0.07, y, g.z + 0.48, g.z + 0.6);
        trim.box(g.x - 0.6, g.x - 0.48, y - 0.07, y, g.z - 0.48, g.z + 0.48);
        trim.box(g.x + 0.48, g.x + 0.6, y - 0.07, y, g.z - 0.48, g.z + 0.48);
        set.get("grate").flat(g.x - 0.48, g.x + 0.48, g.z - 0.48, g.z + 0.48, y - 0.04, -1);
    }
}

/** Decorative lift door on the back wall of the start room (02 §10.3). */
function dressLift(sets, plan) {
    const start = plan.features?.playerStart;
    const zone = plan.rooms[plan.startRoom];
    const set = sets[plan.startRoom];
    if (!start || !zone || !set) return;
    const w = zoneRect(plan, zone);
    // Forward of the start yaw (three.js camera): (−sin yaw, −cos yaw); the back wall is behind.
    const fx = -Math.round(Math.sin(start.yaw));
    const fz = -Math.round(Math.cos(start.yaw));
    const door = set.get("door");
    const trim = set.get("hazard");
    const half = 1.4;
    const h = 3.0;
    if (fz !== 0) {
        const wallZ = fz < 0 ? w.maxZ : w.minZ; // behind the player
        const into = fz < 0 ? -1 : 1;
        const z0 = Math.min(wallZ, wallZ + into * 0.06);
        const z1 = Math.max(wallZ, wallZ + into * 0.06);
        door.box(start.x - half, start.x - 0.02, 0, h, z0, z1);
        door.box(start.x + 0.02, start.x + half, 0, h, z0, z1);
        const f0 = Math.min(wallZ, wallZ + into * 0.14);
        const f1 = Math.max(wallZ, wallZ + into * 0.14);
        trim.box(start.x - half - 0.25, start.x - half, 0, h + 0.25, f0, f1);
        trim.box(start.x + half, start.x + half + 0.25, 0, h + 0.25, f0, f1);
        trim.box(start.x - half, start.x + half, h, h + 0.25, f0, f1);
    } else {
        const wallX = fx < 0 ? w.maxX : w.minX;
        const into = fx < 0 ? -1 : 1;
        const x0 = Math.min(wallX, wallX + into * 0.06);
        const x1 = Math.max(wallX, wallX + into * 0.06);
        door.box(x0, x1, 0, h, start.z - half, start.z - 0.02);
        door.box(x0, x1, 0, h, start.z + 0.02, start.z + half);
        const f0 = Math.min(wallX, wallX + into * 0.14);
        const f1 = Math.max(wallX, wallX + into * 0.14);
        trim.box(f0, f1, 0, h + 0.25, start.z - half - 0.25, start.z - half);
        trim.box(f0, f1, 0, h + 0.25, start.z + half, start.z + half + 0.25);
        trim.box(f0, f1, h, h + 0.25, start.z - half, start.z + half);
    }
}

const PIPE_ROOMS = new Set(["engineering", "maintenance"]);
const BAND_ROOMS = new Set(["hangar", "docking", "escapeBay", "arena"]);

/**
 * Adds the dressing of every zone into its WriterSet.
 * @param {object} plan StationPlan
 * @param {Array<import("./geometry-writer.js").WriterSet>} sets one per zone (structure output)
 * @param {object[][]} runs wall runs per zone (structure output)
 * @param {{ accent?: number, legacyLenses?: boolean }} [options]
 */
export function buildDressing(plan, sets, runs, options = {}) {
    const accent = options.accent ?? 0x39ffc8;
    plan.rooms.forEach((zone, index) => {
        const set = sets[index];
        const zoneRuns = runs[index] ?? [];
        dressWalls(set, zone, zoneRuns, accent);
        if (zone.zone === "corridor") dressCorridor(set, plan, zone, zoneRuns, options);
        else if (zone.zone === "shaft") dressShaft(set, plan, zone, zoneRuns);
        else if (zone.zone === "room") {
            if (zone.ceilingY >= 6.5) dressHall(set, plan, zone);
            if (PIPE_ROOMS.has(zone.type)) dressPipes(set, zone, zoneRuns, Math.min(zone.ceilingY - 0.6, 4.2));
            if (BAND_ROOMS.has(zone.type)) dressFloorBand(set, plan, zone);
        }
    });
    dressAnchors(sets, plan, options);
    dressGrates(sets, plan);
    dressLift(sets, plan);
}
