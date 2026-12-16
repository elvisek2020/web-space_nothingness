// [B] G13 interior of the v7 generator (02 §7 G13, §9.4–9.5, §10.8–10.9, §12.4–12.5, §12.8).
//
// Props (axis-aligned recipes per room type), light anchors, windows, signs,
// landmarks, cover points, vent grates and vent links. Props respect the keep-out
// areas from features.js (room centre, door strips, start, terminal, panel).
// Prop rot: quarter turns, rot k faces [north, west, south, east][k]
// (yaw = k·π/2 in three.js); w/d are the AABB extents after rotation.
// Pure: no three, no DOM, no trigonometry.

import { ARENA_THEMES, ROOM_TYPES } from "../../config/world.js";
import { rectToWorld, rectWorldCenter } from "./plan-grid.js";
import {
    OPPOSITE,
    SIDE_DIR,
    SIDE_ORDER,
    doorSide,
    doorWorldRect,
    pointRectDistance,
    rectAround,
    sideLine,
    wallPoint,
    worldRectsOverlap,
} from "./features.js";
import { walkCellCenter, walkIndex, walkSpan } from "./walk.js";

const EPS = 1e-6;
const FACING_ROT = Object.freeze({ north: 0, west: 1, south: 2, east: 3 });
const TALL = 1.6; // h ≥ 1.6 blocks sight (02 §6)

/** Prop sizes [w along the wall / run, d depth, h]. h < 0 → room ceiling − |h|. */
export const PROP_SPECS = Object.freeze({
    rack: { kind: "rack", variant: 0, w: 2.4, d: 0.9, h: 3.2 },
    rackTower: { kind: "rack", variant: 1, w: 2.4, d: 0.9, h: 9.0 },
    crateStack: { kind: "crateStack", variant: 0, w: 1.2, d: 1.2, h: 2.4 },
    crate: { kind: "crate", variant: 0, w: 1.2, d: 1.2, h: 1.2 },
    loader: { kind: "loader", variant: 0, w: 1.6, d: 2.4, h: 2.2 },
    machine: { kind: "machine", variant: 0, w: 2.4, d: 2.0, h: 2.4 },
    pipeCluster: { kind: "pipeCluster", variant: 0, w: 0.8, d: 0.8, h: -0.05 },
    console: { kind: "console", variant: 0, w: 1.6, d: 0.8, h: 1.1 },
    labTable: { kind: "table", variant: 0, w: 2.0, d: 0.9, h: 0.95 },
    sampleTank: { kind: "machine", variant: 1, w: 1.0, d: 1.0, h: 2.2 },
    fumeHood: { kind: "cabinet", variant: 1, w: 1.6, d: 0.8, h: 2.4 },
    bed: { kind: "bed", variant: 0, w: 1.0, d: 2.1, h: 0.75 },
    cabinet: { kind: "cabinet", variant: 0, w: 1.2, d: 0.5, h: 2.0 },
    cryoPod: { kind: "cryoPod", variant: 0, w: 2.2, d: 1.0, h: 1.1 },
    controlColumn: { kind: "machine", variant: 2, w: 0.8, d: 0.8, h: 2.2 },
    bunk: { kind: "bunk", variant: 0, w: 2.0, d: 0.9, h: 1.9 },
    locker: { kind: "locker", variant: 0, w: 0.6, d: 0.5, h: 2.0 },
    smallTable: { kind: "table", variant: 1, w: 1.2, d: 0.8, h: 0.75 },
    messTable: { kind: "table", variant: 2, w: 2.6, d: 1.0, h: 0.75 },
    seatBench: { kind: "seatBench", variant: 0, w: 2.6, d: 0.35, h: 0.45 },
    counter: { kind: "bench", variant: 1, w: 4.0, d: 0.9, h: 1.0 },
    vending: { kind: "vendingMachine", variant: 0, w: 1.0, d: 0.8, h: 1.9 },
    serverRack: { kind: "serverRack", variant: 0, w: 0.8, d: 1.2, h: 2.2 },
    wallScreen: { kind: "wallScreen", variant: 0, w: 4.0, d: 0.2, h: 2.0, collide: false },
    bigScreen: { kind: "wallScreen", variant: 1, w: 8.0, d: 0.2, h: 3.0, collide: false },
    planter: { kind: "planter", variant: 0, w: 3.0, d: 1.2, h: 0.8 },
    growTower: { kind: "growTower", variant: 0, w: 1.0, d: 1.0, h: 3.0 },
    telescope: { kind: "machine", variant: 3, w: 1.0, d: 1.0, h: 1.8 },
    suitRack: { kind: "suitRack", variant: 0, w: 1.2, d: 0.6, h: 2.0 },
    container: { kind: "container", variant: 0, w: 6.0, d: 2.4, h: 2.6 },
    hangingContainer: { kind: "container", variant: 1, w: 6.0, d: 2.4, h: 2.6, collide: false },
    conveyor: { kind: "bench", variant: 2, w: 6.0, d: 1.0, h: 0.8 },
    toolRack: { kind: "toolRack", variant: 0, w: 1.2, d: 0.5, h: 2.0 },
    escapePod: { kind: "escapePod", variant: 0, w: 2.2, d: 2.2, h: 2.6 },
    pillar: { kind: "pillar", variant: 0, w: 2.0, d: 2.0, h: -0.05 },
    catwalk: { kind: "catwalk", variant: 0, w: 8.0, d: 1.5, h: 6.5, collide: false },
    shuttleBody: { kind: "shuttle", variant: 0, w: 3.2, d: 14.0, h: 4.5 },
    shuttleWings: { kind: "shuttle", variant: 1, w: 8.0, d: 4.0, h: 2.2 },
    repairShuttle: { kind: "shuttle", variant: 2, w: 8.0, d: 6.0, h: 3.5 },
    brokenTank: { kind: "machine", variant: 4, w: 6.0, d: 6.0, h: 5.0, blocksSight: false },
    reactorColumn: { kind: "reactorColumn", variant: 0, w: 6.0, d: 3.0, h: -0.05 },
    pitRailing: { kind: "railing", variant: 0, w: 9.0, d: 4.5, h: 1.1, blocksSight: false },
});

const LIGHT_COLORS = Object.freeze({
    warm: 0xffd2a0,
    screens: 0x9fc4ff,
    coldBlue: 0xa8c8ff,
    white: 0xf4f8ff,
    cyan: 0x9ff0ff,
    warmDim: 0xffc890,
    greenWhite: 0xe0ffe8,
    yellow: 0xffe6a0,
    orange: 0xffb070,
    flicker: 0xfff0d0,
    grow: 0xffa0e0,
    dimPlanet: 0xb0c0ff,
    warningGreen: 0x80ff90,
    floods: 0xf0f4ff,
    normal: 0xf0f0ff,
    emergency: 0xff5040,
    coldFloods: 0xd8e8ff,
    greenFlicker: 0xa0ffa0,
    blue: 0x80a0ff,
    redPulse: 0xff4030,
    corridor: 0xe8f0ff,
    shaft: 0xffa040,
    console: 0x60c0ff,
});

const LIGHT_RULES = Object.freeze({
    roomAreaPerPanel: 22,
    roomMaxPanels: 12,
    roomIntensity: 2.2,
    roomRange: 9,
    corridorSpacing: 8,
    corridorIntensity: 1.8,
    corridorRange: 7,
    shaftSpacing: 6,
    shaftIntensity: 1.2,
    shaftRange: 6,
    emergencyIntensity: 1.4,
    emergencyRange: 6,
    spotIntensity: 6,
    spotRange: 24,
    consoleIntensity: 0.8,
    consoleRange: 4,
    /** Arena perimeter (R5, VIS-6): wall-mounted emergency lights every ~6.5 m, 0.2 m off the wall. */
    arenaWallSpacing: 6.5,
    arenaWallInset: 0.2,
    arenaWallMaxY: 3.0,
    /** Clear margin (m) beside a door opening or a window an arena wall light keeps. */
    arenaWallMargin: 0.8,
});

/**
 * Wall-mounted emergency anchors along the arena outline (R5, VIS-6): about every
 * `arenaWallSpacing` m on each side, `arenaWallInset` m inside the wall face, at
 * min(arenaWallMaxY, ceilingY − 0.3). A light that would sit in a door opening or on a
 * window slides past its edge (+ margin), or is dropped when the wall has no room left.
 * Pure and deterministic (no rng).
 * @returns {{ x: number, z: number, y: number, side: string }[]}
 */
export function arenaWallLights(plan, zone, windows = []) {
    const { grid } = plan;
    const L = LIGHT_RULES;
    const w = rectToWorld(grid, zone.rect);
    const y = Math.min(L.arenaWallMaxY, zone.ceilingY - 0.3);
    const out = [];
    for (const side of ["north", "east", "south", "west"]) {
        const alongX = side === "north" || side === "south";
        const lo = alongX ? w.minX : w.minZ;
        const hi = alongX ? w.maxX : w.maxZ;
        const line = side === "north" ? w.minZ : side === "south" ? w.maxZ : side === "west" ? w.minX : w.maxX;
        // Blocked ranges along this wall: the zone's door openings and its windows.
        const blocked = [];
        for (const id of zone.doorIds ?? []) {
            const d = plan.doors[id];
            if (!d || doorSide(d.rect, zone.rect) !== side) continue;
            const dw = doorWorldRect(grid, d);
            blocked.push(alongX ? [dw.minX, dw.maxX] : [dw.minZ, dw.maxZ]);
        }
        for (const win of windows) {
            if (win.roomIndex !== zone.index || win.side !== side) continue;
            const a = alongX ? win.a.x : win.a.z;
            const b = alongX ? win.b.x : win.b.z;
            blocked.push([Math.min(a, b), Math.max(a, b)]);
        }
        const margin = L.arenaWallMargin;
        const len = hi - lo;
        const n = Math.max(1, Math.round(len / L.arenaWallSpacing));
        let last = -Infinity;
        for (let i = 0; i < n; i += 1) {
            let t = lo + (len * (i + 0.5)) / n;
            for (let pass = 0; pass < 3; pass += 1) {
                const hit = blocked.find(([a, b]) => t > a - margin && t < b + margin);
                if (!hit) break;
                // Slide to the nearer free edge of the blocked range.
                t = t - (hit[0] - margin) < hit[1] + margin - t ? hit[0] - margin : hit[1] + margin;
            }
            if (t < lo + 1 || t > hi - 1 || blocked.some(([a, b]) => t > a - margin && t < b + margin)) continue;
            if (t - last < 2) continue;
            last = t;
            const inward = side === "north" || side === "west" ? L.arenaWallInset : -L.arenaWallInset;
            out.push(alongX ? { x: t, z: line + inward, y, side } : { x: line + inward, z: t, y, side });
        }
    }
    return out;
}

export const LANDMARKS = Object.freeze({
    hangar: "shuttle",
    docking: "dockingRing",
    greenhouse: "growTowers",
    observation: "panorama",
    engineering: "machineHall",
    storage: "rackTowers",
    lab: "containmentLab",
    mess: "galley",
    cryo: "cryoBank",
    control: "commandDesks",
});

const VENT_TYPES = Object.freeze(["maintenance", "storage", "engineering", "server", "medbay", "cryo", "quarters", "lab", "mess", "greenhouse"]);
const WINDOW_TYPES = Object.freeze(["quarters", "mess", "medbay", "lab", "control", "cryo", "greenhouse", "engineering", "storage"]);
const PLANET_SIDE = Object.freeze(["east", "south", "west", "north"]);

// ------------------------------------------------------------------ props

/** Prop placement within one zone (all checks in world space). */
class Placer {
    constructor(ctx, zone, keepouts, rng) {
        this.ctx = ctx;
        this.zone = zone;
        this.rect = rectToWorld(ctx.plan.grid, zone.rect);
        this.keepouts = keepouts;
        this.rng = rng;
        this.placed = [];
    }

    height(spec) {
        return spec.h < 0 ? this.zone.ceilingY + spec.h : spec.h;
    }

    /** Spec rotated to face `facing`: w is along X for north/south facings. */
    make(spec, x, z, facing) {
        const rot = FACING_ROT[facing];
        const alongX = facing === "north" || facing === "south";
        const h = this.height(spec);
        const collide = spec.collide !== false;
        return {
            roomIndex: this.zone.index,
            kind: spec.kind,
            variant: spec.variant,
            x,
            z,
            rot,
            w: alongX ? spec.w : spec.d,
            d: alongX ? spec.d : spec.w,
            h,
            collide,
            blocksSight: collide && spec.blocksSight !== false && h >= TALL,
        };
    }

    fits(p) {
        const a = rectAround(p.x, p.z, p.w / 2, p.d / 2);
        const r = this.rect;
        if (a.minX < r.minX - EPS || a.maxX > r.maxX + EPS || a.minZ < r.minZ - EPS || a.maxZ > r.maxZ + EPS) return false;
        if (!p.collide) return true;
        for (const k of this.keepouts) if (worldRectsOverlap(a, k.rect, -EPS)) return false;
        for (const q of this.placed) {
            if (!q.collide) continue;
            if (worldRectsOverlap(a, rectAround(q.x, q.z, q.w / 2, q.d / 2), -EPS)) return false;
        }
        return true;
    }

    tryAdd(spec, x, z, facing) {
        const p = this.make(spec, x, z, facing);
        if (!this.fits(p)) return null;
        this.placed.push(p);
        return p;
    }

    /** All or nothing. items: [{ spec, x, z, facing }] */
    tryAddGroup(items) {
        const props = items.map((i) => this.make(i.spec, i.x, i.z, i.facing));
        const before = this.placed.length;
        for (const p of props) {
            if (!this.fits(p)) {
                this.placed.length = before;
                return false;
            }
            this.placed.push(p);
        }
        return true;
    }

    sideLength(side) {
        const r = this.rect;
        return side === "north" || side === "south" ? r.maxX - r.minX : r.maxZ - r.minZ;
    }

    longSides() {
        const r = this.rect;
        return r.maxX - r.minX >= r.maxZ - r.minZ ? ["north", "south"] : ["west", "east"];
    }

    shortSides() {
        const r = this.rect;
        return r.maxX - r.minX >= r.maxZ - r.minZ ? ["west", "east"] : ["north", "south"];
    }

    /** Sides ordered by distance from the zone doors (farthest first). */
    sidesByDoorDistance() {
        const { plan } = this.ctx;
        const doors = this.zone.doorIds.map((i) => plan.doors[i]);
        const c = rectWorldCenter(plan.grid, this.zone.rect);
        const score = (side) => {
            const line = sideLine(plan.grid, this.zone.rect, side);
            const p = wallPoint(line, side, line.axis === "x" ? c.x : c.z, 0);
            let min = Infinity;
            for (const d of doors) min = Math.min(min, (p.x - d.x) ** 2 + (p.z - d.z) ** 2);
            return min;
        };
        return SIDE_ORDER.map((s) => ({ s, v: score(s) }))
            .sort((a, b) => b.v - a.v || SIDE_ORDER.indexOf(a.s) - SIDE_ORDER.indexOf(b.s))
            .map((e) => e.s);
    }

    /** Items against a wall, facing into the room. */
    wallRun(side, spec, { gap = 0, inset = 0.6, count = Infinity, offset = 0 } = {}) {
        const { plan } = this.ctx;
        const line = sideLine(plan.grid, this.zone.rect, side);
        const facing = OPPOSITE[side];
        let placed = 0;
        for (let t = line.lo + inset + spec.w / 2; t + spec.w / 2 <= line.hi - inset + EPS && placed < count; t += spec.w + gap) {
            const p = wallPoint(line, side, t, spec.d / 2 + offset);
            if (this.tryAdd(spec, p.x, p.z, facing)) placed++;
        }
        return placed;
    }

    /** Rows of contiguous runs parallel to the long axis with aisles between them. */
    rows(spec, { aisle = 2.0, endGap = 2.0, runMax = 3, maxRows = Infinity, againstWalls = false } = {}) {
        const r = this.rect;
        const alongX = r.maxX - r.minX >= r.maxZ - r.minZ;
        const lo = alongX ? r.minX : r.minZ;
        const hi = alongX ? r.maxX : r.maxZ;
        const acrossLo = alongX ? r.minZ : r.minX;
        const acrossHi = alongX ? r.maxZ : r.maxX;
        const facing = alongX ? "north" : "west";
        const runLen = spec.w * runMax;
        const first = acrossLo + (againstWalls ? 0 : aisle) + spec.d / 2;
        let rowsPlaced = 0;
        for (let c = first; c + spec.d / 2 <= acrossHi - (againstWalls ? 0 : aisle) + EPS && rowsPlaced < maxRows; c += spec.d + aisle) {
            let any = false;
            for (let t = lo + endGap; t + spec.w <= hi - endGap + EPS; ) {
                const bays = Math.max(1, Math.min(runMax, Math.floor((hi - endGap - t + EPS) / spec.w)));
                const len = bays * spec.w;
                const run = { ...spec, w: len, variant: spec.variant };
                const x = alongX ? t + len / 2 : c;
                const z = alongX ? c : t + len / 2;
                if (this.tryAdd(run, x, z, facing)) any = true;
                t += len > runLen ? runLen : len;
            }
            if (any) rowsPlaced++;
        }
        return rowsPlaced;
    }

    corners(spec) {
        const r = this.rect;
        let n = 0;
        for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
            const x = sx < 0 ? r.minX + spec.w / 2 : r.maxX - spec.w / 2;
            const z = sz < 0 ? r.minZ + spec.d / 2 : r.maxZ - spec.d / 2;
            if (this.tryAdd(spec, x, z, sz < 0 ? "south" : "north")) n++;
        }
        return n;
    }
}

const SPEC = PROP_SPECS;

function recipeStorage(p) {
    p.rows(SPEC.rack, { aisle: 2.2, endGap: 2.0, runMax: 3 });
    p.corners(SPEC.crateStack);
    if (p.zone.area > 150) for (const s of p.shortSides()) if (p.wallRun(s, SPEC.loader, { count: 1, inset: 2.5 })) break;
}

function recipeEngineering(p) {
    for (const s of p.longSides()) p.wallRun(s, SPEC.machine, { gap: 2.4, inset: 1.0 });
    for (const s of p.longSides()) p.wallRun(s, SPEC.pipeCluster, { gap: 2.2, inset: 0.4 });
    for (const s of p.shortSides()) if (p.wallRun(s, SPEC.console, { count: 1, inset: 1.2 })) break;
}

function recipeLab(p) {
    p.rows(SPEC.labTable, { aisle: 2.0, endGap: 2.0, runMax: 2, maxRows: 2 });
    const sides = p.sidesByDoorDistance();
    p.wallRun(sides[0], SPEC.sampleTank, { gap: 0.8, count: 3, inset: 1.0 });
    p.wallRun(sides[1], SPEC.fumeHood, { count: 1, inset: 1.0 });
}

function recipeMedbay(p) {
    for (const s of p.longSides()) p.wallRun(s, SPEC.bed, { gap: 1.4, inset: 0.8 });
    for (const s of p.shortSides()) if (p.wallRun(s, SPEC.cabinet, { count: 1, inset: 0.8 })) break;
}

function recipeCryo(p) {
    p.rows(SPEC.cryoPod, { aisle: 1.8, endGap: 2.0, runMax: 1, maxRows: 2 });
    for (const s of p.shortSides()) if (p.wallRun(s, SPEC.controlColumn, { count: 1, inset: 1.5 })) break;
}

function recipeQuarters(p) {
    for (const s of p.longSides()) p.wallRun(s, SPEC.bunk, { gap: 1.0, inset: 0.6 });
    const sides = p.sidesByDoorDistance();
    p.wallRun(sides[sides.length - 1], SPEC.locker, { count: 4, inset: 0.6 });
    p.wallRun(sides[0], SPEC.smallTable, { count: 1, inset: 1.5 });
}

function recipeMess(p) {
    const r = p.rect;
    const alongX = r.maxX - r.minX >= r.maxZ - r.minZ;
    const groupDepth = SPEC.messTable.d + 2 * SPEC.seatBench.d + 0.2;
    const lo = alongX ? r.minX : r.minZ;
    const hi = alongX ? r.maxX : r.maxZ;
    const aLo = alongX ? r.minZ : r.minX;
    const aHi = alongX ? r.maxZ : r.maxX;
    for (let c = aLo + 1.8 + groupDepth / 2; c + groupDepth / 2 <= aHi - 1.8 + EPS; c += groupDepth + 1.8) {
        for (let t = lo + 1.8 + SPEC.messTable.w / 2; t + SPEC.messTable.w / 2 <= hi - 1.8 + EPS; t += SPEC.messTable.w + 1.8) {
            const off = SPEC.messTable.d / 2 + 0.1 + SPEC.seatBench.d / 2;
            const at = (o) => (alongX ? { x: t, z: c + o } : { x: c + o, z: t });
            const f = alongX ? "north" : "west";
            const b = alongX ? "south" : "east";
            const t0 = at(0);
            const t1 = at(-off);
            const t2 = at(off);
            p.tryAddGroup([
                { spec: SPEC.messTable, ...t0, facing: f },
                { spec: SPEC.seatBench, ...t1, facing: b },
                { spec: SPEC.seatBench, ...t2, facing: f },
            ]);
        }
    }
    const sides = p.sidesByDoorDistance();
    p.wallRun(sides[0], SPEC.counter, { count: 1, inset: 1.0 });
    p.wallRun(sides[1], SPEC.vending, { count: 2, gap: 0.2, inset: 0.8 });
}

function recipeServer(p) {
    if (p.rows(SPEC.serverRack, { aisle: 1.8, endGap: 1.8, runMax: 4 }) > 0) return;
    // Small server rooms: racks against the long walls instead of free-standing rows.
    const rack = { ...SPEC.serverRack, w: SPEC.serverRack.w * 3 };
    for (const s of p.longSides()) p.wallRun(s, rack, { gap: 0, inset: 1.0 });
}

function recipeControl(p) {
    const sides = p.sidesByDoorDistance();
    p.wallRun(sides[0], SPEC.wallScreen, { count: 1, inset: 1.0 });
    const { plan } = p.ctx;
    const line = sideLine(plan.grid, p.zone.rect, sides[0]);
    const mid = (line.lo + line.hi) / 2;
    const facing = sides[0];
    for (const off of [-1.8, 0, 1.8]) {
        const q = wallPoint(line, sides[0], mid + off, 2.6);
        p.tryAdd(SPEC.console, q.x, q.z, facing);
    }
    for (const s of p.shortSides()) p.wallRun(s, SPEC.console, { count: 1, inset: 1.5 });
}

function recipeGreenhouse(p) {
    p.rows(SPEC.planter, { aisle: 2.0, endGap: 2.0, runMax: 2 });
    p.corners(SPEC.growTower);
}

function recipeObservation(p) {
    p.rows(SPEC.seatBench, { aisle: 2.4, endGap: 2.5, runMax: 1, maxRows: 2 });
    const hull = p.zone.hullSides[0];
    if (hull) p.wallRun(hull, SPEC.telescope, { count: 1, inset: 2.0, offset: 1.0 });
}

function recipeAirlock(p) {
    const { plan } = p.ctx;
    const doorSides = p.zone.doorIds.map((i) => doorSide(plan.doors[i].rect, p.zone.rect));
    const free = SIDE_ORDER.filter((s) => !doorSides.includes(s) && !p.zone.hullSides.includes(s));
    for (const s of free) p.wallRun(s, SPEC.suitRack, { count: 2, gap: 0.3, inset: 0.6 });
    for (const s of free) p.wallRun(s, SPEC.locker, { count: 2, inset: 0.6 });
}

function shuttleGroup(p, side, depthOffset) {
    // Fuselage 14 × 3.2 along the wall with a wing block on each side: 3 AABB colliders (02 §12.4).
    const { plan } = p.ctx;
    const line = sideLine(plan.grid, p.zone.rect, side);
    const mid = (line.lo + line.hi) / 2;
    const facing = OPPOSITE[side];
    const body = { ...SPEC.shuttleBody, w: SPEC.shuttleBody.d, d: SPEC.shuttleBody.w };
    const wingDepth = (SPEC.shuttleWings.w - SPEC.shuttleBody.w) / 2;
    const wing = { ...SPEC.shuttleWings, w: SPEC.shuttleWings.d, d: wingDepth };
    const at = (depth) => wallPoint(line, side, mid, depthOffset + depth);
    const w0 = at(wingDepth / 2);
    const b0 = at(wingDepth + body.d / 2);
    const w1 = at(wingDepth + body.d + wingDepth / 2);
    return p.tryAddGroup([
        { spec: wing, x: w0.x, z: w0.z, facing },
        { spec: body, x: b0.x, z: b0.z, facing },
        { spec: wing, x: w1.x, z: w1.z, facing },
    ]);
}

function recipeHangar(p) {
    const ends = p.shortSides();
    for (const s of ends) if (shuttleGroup(p, s, 1.8)) break;
    for (const s of p.longSides()) p.wallRun(s, SPEC.container, { gap: 2.0, count: 2, inset: 2.0 });
    for (const s of p.longSides()) if (p.wallRun(s, SPEC.loader, { count: 1, inset: 3.0 })) break;
}

function recipeDocking(p) {
    for (const s of p.longSides()) p.wallRun(s, SPEC.container, { gap: 2.0, count: 2, inset: 2.0 });
    for (const s of p.shortSides()) if (p.wallRun(s, SPEC.conveyor, { count: 1, inset: 1.5 })) break;
}

function recipeMaintenance(p) {
    const sides = p.sidesByDoorDistance();
    p.wallRun(sides[0], SPEC.toolRack, { count: 2, gap: 0.4, inset: 0.6 });
    p.wallRun(sides[1], SPEC.pipeCluster, { count: 2, gap: 1.2, inset: 0.6 });
}

function recipeEscape(p) {
    const hull = p.zone.hullSides[0] ?? p.sidesByDoorDistance()[0];
    p.wallRun(hull, SPEC.escapePod, { count: 4, gap: 0.8, inset: 0.8 });
}

const RECIPES = Object.freeze({
    storage: recipeStorage,
    engineering: recipeEngineering,
    lab: recipeLab,
    medbay: recipeMedbay,
    cryo: recipeCryo,
    quarters: recipeQuarters,
    mess: recipeMess,
    server: recipeServer,
    control: recipeControl,
    greenhouse: recipeGreenhouse,
    observation: recipeObservation,
    airlock: recipeAirlock,
    hangar: recipeHangar,
    docking: recipeDocking,
    maintenance: recipeMaintenance,
    escapeBay: recipeEscape,
});

/**
 * Floor islands (round 2 of the realism review: rooms of 100–540 m² had a few props along
 * the walls and an empty floor). Free-standing low props by room type, placed on a coarse
 * grid over the open floor with a walkable aisle around each of them.
 */
const FLOOR_ISLANDS = Object.freeze({
    storage: ["crateStack", "crate", "crate"],
    docking: ["crateStack", "crate"],
    hangar: ["crateStack", "crate", "crate"],
    engineering: ["crate", "console"],
    maintenance: ["crate", "crateStack"],
    lab: ["smallTable", "crate"],
    medbay: ["smallTable"],
    control: ["console"],
    quarters: ["smallTable"],
    observation: ["smallTable"],
    escapeBay: ["crate"],
});
const ISLAND_RULES = Object.freeze({ minArea: 80, areaPerIsland: 42, max: 8, wallGap: 2.8, aisle: 1.6, step: 4.5, chance: 0.75 });

function fillFloor(p) {
    const kinds = FLOOR_ISLANDS[p.zone.type];
    if (!kinds || !(p.zone.area >= ISLAND_RULES.minArea)) return 0;
    const r = p.rect;
    const rules = ISLAND_RULES;
    const max = Math.min(rules.max, Math.floor(p.zone.area / rules.areaPerIsland));
    const snap = (v) => Math.round(v * 4) / 4;
    const clear = (spec, x, z) => {
        const a = rectAround(x, z, Math.max(spec.w, spec.d) / 2 + rules.aisle, Math.max(spec.w, spec.d) / 2 + rules.aisle);
        for (const q of p.placed) {
            if (q.collide && worldRectsOverlap(a, rectAround(q.x, q.z, q.w / 2, q.d / 2), -EPS)) return false;
        }
        for (const k of p.keepouts) if (worldRectsOverlap(a, k.rect, -EPS)) return false;
        return true;
    };
    let placed = 0;
    for (let z = r.minZ + rules.wallGap; z <= r.maxZ - rules.wallGap + EPS && placed < max; z += rules.step) {
        for (let x = r.minX + rules.wallGap; x <= r.maxX - rules.wallGap + EPS && placed < max; x += rules.step) {
            if (!p.rng.chance(rules.chance)) continue;
            const spec = SPEC[p.rng.pick(kinds)];
            const px = snap(x + p.rng.range(-0.8, 0.8));
            const pz = snap(z + p.rng.range(-0.8, 0.8));
            const facing = p.rng.pick(SIDE_ORDER);
            if (!clear(spec, px, pz)) continue;
            if (!p.tryAdd(spec, px, pz, facing)) continue;
            placed += 1;
            // A second case right beside a single crate (a small pile instead of a lone cube).
            if (spec === SPEC.crate && p.rng.chance(0.6)) {
                const side = p.rng.chance(0.5) ? 1 : -1;
                const along = p.rng.chance(0.5);
                p.tryAdd(SPEC.crate, px + (along ? side * SPEC.crate.w : 0), pz + (along ? 0 : side * SPEC.crate.d), facing);
            }
        }
    }
    return placed;
}

/** Far wall of the arena (largest distance to both doors). */
function arenaFarSide(p) {
    return p.sidesByDoorDistance()[0];
}

function recipeArena(p, theme, landmarks) {
    const { plan } = p.ctx;
    const side = arenaFarSide(p);
    const line = sideLine(plan.grid, p.zone.rect, side);
    const mid = (line.lo + line.hi) / 2;
    const facing = OPPOSITE[side];
    const label = p.zone.label;
    const landmark = ARENA_THEMES[theme]?.landmark ?? "none";
    let lx = null;
    const at = (depth) => wallPoint(line, side, mid, depth);
    const add = (spec, depth, off = 0) => {
        const q = wallPoint(line, side, mid + off, depth);
        return p.tryAdd(spec, q.x, q.z, facing);
    };
    switch (theme) {
        case "cargo": {
            add(SPEC.hangingContainer, SPEC.hangingContainer.d / 2 + 1.0);
            add(SPEC.catwalk, SPEC.catwalk.d / 2);
            lx = at(2.2);
            break;
        }
        case "storage": {
            p.wallRun(side, SPEC.rackTower, { inset: 2.0, gap: 0 });
            lx = at(0.45);
            break;
        }
        case "containment": {
            add(SPEC.brokenTank, SPEC.brokenTank.d / 2);
            lx = at(SPEC.brokenTank.d / 2);
            break;
        }
        case "greenhouse": {
            p.wallRun(side, SPEC.growTower, { inset: 2.0, gap: 1.2, count: 6 });
            lx = at(0.5);
            break;
        }
        case "service": {
            add(SPEC.repairShuttle, SPEC.repairShuttle.d / 2);
            lx = at(SPEC.repairShuttle.d / 2);
            break;
        }
        case "dome": {
            lx = at(4);
            break;
        }
        case "hangar": {
            shuttleGroup(p, side, 0);
            lx = at(SPEC.shuttleWings.w / 2);
            break;
        }
        case "bridge": {
            add(SPEC.bigScreen, SPEC.bigScreen.d / 2);
            for (const off of [-3.6, -1.8, 0, 1.8, 3.6]) add(SPEC.console, 3.2, off);
            lx = at(0.1);
            break;
        }
        case "reactor": {
            // Column sunk into the wall inside a railed pit (one group, may overlap internally).
            const col = at(SPEC.reactorColumn.d / 2);
            const pit = at(SPEC.pitRailing.d / 2);
            const colProp = p.make(SPEC.reactorColumn, col.x, col.z, facing);
            const pitProp = p.make(SPEC.pitRailing, pit.x, pit.z, facing);
            if (p.fits(pitProp)) {
                p.placed.push(pitProp, colProp);
            }
            lx = col;
            break;
        }
        default:
            lx = at(2);
    }
    if (lx) landmarks.push({ roomIndex: p.zone.index, kind: landmark, x: lx.x, z: lx.z, label });
    // Four pillars at (±w/4, ±d/4) unless the landmark is in the way.
    const c = rectWorldCenter(plan.grid, p.zone.rect);
    const w = p.rect.maxX - p.rect.minX;
    const d = p.rect.maxZ - p.rect.minZ;
    for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        const x = c.x + (sx * w) / 4;
        const z = c.z + (sz * d) / 4;
        const pillar = p.make(SPEC.pillar, x, z, "north");
        const box = rectAround(x, z, 1 + 1.8, 1 + 1.8);
        const clash = p.placed.some((q) => q.collide && worldRectsOverlap(box, rectAround(q.x, q.z, q.w / 2, q.d / 2), -EPS));
        if (!clash && p.fits(pillar)) p.placed.push(pillar);
    }
}

function majorLandmark(p, landmarks) {
    const kind = LANDMARKS[p.zone.type];
    if (!kind) return;
    let at = p.zone.anchor ?? rectWorldCenter(p.ctx.plan.grid, p.zone.rect);
    if (p.zone.type === "hangar") {
        const s = p.placed.find((q) => q.kind === "shuttle" && q.variant === 0);
        if (s) at = { x: s.x, z: s.z };
    }
    landmarks.push({ roomIndex: p.zone.index, kind, x: at.x, z: at.z, label: p.zone.label });
}

/** Main corridor: crates against the wall, at most one per 12 m (02 G13). */
function corridorCrates(p, ctx) {
    const { plan } = ctx;
    const r = p.rect;
    const alongX = r.maxX - r.minX >= r.maxZ - r.minZ;
    const lo = alongX ? r.minX : r.minZ;
    const hi = alongX ? r.maxX : r.maxZ;
    const doors = plan.doors.map((d) => doorWorldRect(plan.grid, d));
    const sides = alongX ? ["north", "south"] : ["west", "east"];
    let k = 0;
    for (let t = lo + 6; t <= hi - 6 + EPS; t += 12) {
        if (!p.rng.chance(0.5)) continue;
        const side = sides[k++ % 2];
        const line = sideLine(plan.grid, p.zone.rect, side);
        const q = wallPoint(line, side, t, SPEC.crate.d / 2);
        if (doors.some((d) => pointRectDistance(q.x, q.z, d) < 3)) continue;
        p.tryAdd(SPEC.crate, q.x, q.z, OPPOSITE[side]);
    }
}

/**
 * G13 props. fixedProps (terminal) are placed first. Returns { props, landmarks }.
 * props get index after the deterministic zone order.
 */
export function planProps(plan, ctx, keepouts, fixedProps, rng, removed = null) {
    const props = [];
    const landmarks = [];
    const byZone = new Map();
    for (const k of keepouts) {
        if (!byZone.has(k.zone)) byZone.set(k.zone, []);
        byZone.get(k.zone).push(k);
    }
    for (const zone of plan.rooms) {
        const p = new Placer(ctx, zone, byZone.get(zone.index) ?? [], rng.fork(`zone-${zone.index}`));
        for (const f of fixedProps) if (f.roomIndex === zone.index) p.placed.push({ ...f, blocksSight: f.collide && f.h >= TALL });
        if (zone.zone === "room") {
            if (zone.index === plan.bossRoom) recipeArena(p, ctx.layout.arena?.theme ?? null, landmarks);
            else {
                const recipe = RECIPES[zone.type];
                if (recipe) recipe(p);
                if (zone.tags.includes("major")) majorLandmark(p, landmarks);
                fillFloor(p);
            }
        } else if (zone.type === "mainCorridor") {
            corridorCrates(p, ctx);
        }
        for (const q of p.placed) props.push(q);
    }
    const kept = removed ? props.filter((q, i) => !removed.has(propKey(q, i))) : props;
    kept.forEach((q, i) => {
        q.index = i;
    });
    return { props: kept.map(orderPropKeys), landmarks };
}

/** Stable identity of a prop across G14 repair passes. */
export function propKey(p) {
    return `${p.roomIndex}:${p.kind}:${p.variant}:${p.x}:${p.z}`;
}

function orderPropKeys(p) {
    return {
        index: p.index,
        roomIndex: p.roomIndex,
        kind: p.kind,
        variant: p.variant,
        x: p.x,
        z: p.z,
        rot: p.rot,
        w: p.w,
        d: p.d,
        h: p.h,
        collide: p.collide,
        blocksSight: p.blocksSight,
    };
}

// ----------------------------------------------------------- light anchors

function roomLightColor(zone, layout) {
    if (zone.type === "arena") {
        const theme = ARENA_THEMES[layout.arena?.theme];
        return LIGHT_COLORS[theme?.light] ?? LIGHT_COLORS.emergency;
    }
    const hint = ROOM_TYPES[zone.type]?.light;
    return LIGHT_COLORS[hint] ?? LIGHT_COLORS.normal;
}

/**
 * Light anchors (02 §12.8, 05 §4.4): ceiling grid in rooms, corridor panels
 * every 8 m, shaft cage lamps every 6 m, emergency lights at locked doors and
 * in damaged zones, arena spots (one shadow caster), terminal console glow.
 */
export function planLightAnchors(plan, ctx, rng) {
    const { grid } = plan;
    const { layout, features } = ctx;
    const anchors = [];
    const add = (zone, x, y, z, kind, color, intensity, range, flicker, castShadow = false, fixture = true) => {
        const id = `light-${anchors.length}`;
        anchors.push({
            id,
            roomIndex: zone.index,
            x,
            y,
            z,
            kind,
            color,
            intensity,
            range,
            flicker,
            castShadow,
            fixtureId: fixture ? `fixture-${anchors.length}` : null,
        });
    };
    const L = LIGHT_RULES;
    for (const zone of plan.rooms) {
        const w = rectToWorld(grid, zone.rect);
        const W = w.maxX - w.minX;
        const D = w.maxZ - w.minZ;
        const y = zone.ceilingY - 0.1;
        const damaged = zone.tags.includes("damaged");
        const dark = zone.tags.includes("dark");
        const r = rng.fork(`light-${zone.index}`);
        if (zone.zone === "room") {
            if (zone.index === plan.bossRoom) {
                const color = roomLightColor(zone, layout);
                const theme = layout.arena?.theme;
                const flicker = theme === "reactor" ? "pulse" : theme === "containment" ? "faulty" : "none";
                const inset = 2;
                [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([sx, sz], i) => {
                    const x = sx < 0 ? w.minX + inset : w.maxX - inset;
                    const z = sz < 0 ? w.minZ + inset : w.maxZ - inset;
                    add(zone, x, zone.ceilingY - 0.5, z, "spot", color, L.spotIntensity, L.spotRange, flicker, i === 0);
                });
                // R5: the emergency profile of the arena keeps these lit (stream D, VIS-6).
                for (const p of arenaWallLights(plan, zone, ctx.windows ?? [])) {
                    add(zone, p.x, p.y, p.z, "emergency", LIGHT_COLORS.emergency, L.emergencyIntensity, L.emergencyRange, "none");
                }
                continue;
            }
            if (!dark) {
                const count = Math.min(L.roomMaxPanels, Math.max(1, Math.round(zone.area / L.roomAreaPerPanel)));
                let nx = Math.max(1, Math.round(Math.sqrt((count * W) / D)));
                let nz = Math.max(1, Math.round(count / nx));
                while (nx * nz > L.roomMaxPanels) {
                    if (nx >= nz) nx--;
                    else nz--;
                }
                const color = roomLightColor(zone, layout);
                const faulty = ROOM_TYPES[zone.type]?.light === "flicker";
                for (let j = 0; j < nz; j++) {
                    for (let i = 0; i < nx; i++) {
                        const x = w.minX + (W * (i + 0.5)) / nx;
                        const z = w.minZ + (D * (j + 0.5)) / nz;
                        const flicker = faulty || (damaged && r.chance(0.5)) ? "faulty" : "none";
                        add(zone, x, y, z, "ceiling", color, L.roomIntensity, L.roomRange, flicker);
                    }
                }
            }
            if (dark || damaged || zone.tags.includes("noOxygen")) {
                const c = zone.anchor ?? rectWorldCenter(grid, zone.rect);
                add(zone, c.x, Math.min(3.0, zone.ceilingY - 0.3), c.z, "emergency", LIGHT_COLORS.emergency, L.emergencyIntensity, L.emergencyRange, "alarm", false, false);
            }
            continue;
        }
        if (zone.type === "junction") {
            const c = rectWorldCenter(grid, zone.rect);
            add(zone, c.x, y, c.z, "ceiling", LIGHT_COLORS.corridor, L.corridorIntensity, L.corridorRange, "none");
            continue;
        }
        const alongX = W >= D;
        const len = alongX ? W : D;
        const shaft = zone.type === "shaft";
        const spacing = shaft ? L.shaftSpacing : L.corridorSpacing;
        const n = Math.max(1, Math.round(len / spacing));
        for (let i = 0; i < n; i++) {
            const t = (len * (i + 0.5)) / n;
            const x = alongX ? w.minX + t : (w.minX + w.maxX) / 2;
            const z = alongX ? (w.minZ + w.maxZ) / 2 : w.minZ + t;
            if (shaft) add(zone, x, zone.ceilingY - 0.4, z, "wall", LIGHT_COLORS.shaft, L.shaftIntensity, L.shaftRange, "none");
            else add(zone, x, y, z, "ceiling", LIGHT_COLORS.corridor, L.corridorIntensity, L.corridorRange, "none");
        }
    }
    // Emergency lights on the corridor side of locked (arena) doors.
    for (const door of plan.doors) {
        if (door.lockGroup !== "arena") continue;
        const arena = plan.rooms[plan.bossRoom];
        const corridor = plan.rooms[door.a === arena.index ? door.b : door.a];
        const side = doorSide(door.rect, arena.rect);
        if (!side) continue;
        const dw = doorWorldRect(grid, door);
        const dir = SIDE_DIR[side];
        const face = side === "north" ? dw.minZ : side === "south" ? dw.maxZ : side === "west" ? dw.minX : dw.maxX;
        const x = dir.x !== 0 ? face + dir.x * 0.3 : door.x;
        const z = dir.z !== 0 ? face + dir.z * 0.3 : door.z;
        add(corridor, x, Math.min(door.height + 0.4, corridor.ceilingY - 0.2), z, "emergency", LIGHT_COLORS.emergency, L.emergencyIntensity, L.emergencyRange, "alarm", false, false);
    }
    if (features.objective) {
        const t = features.objective.terminal;
        add(plan.rooms[features.objective.roomIndex], t.x, 1.4, t.z, "console", LIGHT_COLORS.console, L.consoleIntensity, L.consoleRange, "none", false, false);
    }
    return anchors;
}

// ------------------------------------------------------------------ windows

/** Windows only in hull walls (02 §12.5, V15). Adds the "window" tag. */
export function planWindows(plan, ctx, rng) {
    const { grid } = plan;
    const planet = PLANET_SIDE[(ctx.sector - 1) % 4];
    const windows = [];
    for (const zone of plan.rooms) {
        if (!zone.hullSides.length) continue;
        const r = rng.fork(`window-${zone.index}`);
        const view = (side) => (side === planet ? "planet" : "space");
        const push = (side, len, sill, top, v) => {
            const line = sideLine(grid, zone.rect, side);
            const wallLen = line.hi - line.lo;
            const L = Math.min(len, wallLen - 2);
            if (L < 1.5) return;
            const mid = (line.lo + line.hi) / 2;
            const a = line.axis === "x" ? { x: mid - L / 2, z: line.fixed } : { x: line.fixed, z: mid - L / 2 };
            const b = line.axis === "x" ? { x: mid + L / 2, z: line.fixed } : { x: line.fixed, z: mid + L / 2 };
            windows.push({ roomIndex: zone.index, side, a, b, sill, top: Math.min(top, zone.ceilingY - 0.4), view: v });
            if (!zone.tags.includes("window")) zone.tags.push("window");
        };
        if (zone.zone !== "room") {
            // Dead-end stubs end in a panoramic window (02 §10.9)
            if (zone.type === "corridor" || zone.type === "mainCorridor") {
                for (const side of zone.hullSides) push(side, Math.min(zone.rect.x1 - zone.rect.x0, zone.rect.z1 - zone.rect.z0) + 1, 0.6, zone.ceilingY - 0.6, view(side));
            }
            continue;
        }
        if (zone.index === plan.startRoom || zone.tags.includes("airlock")) continue;
        for (const side of zone.hullSides) {
            const line = sideLine(grid, zone.rect, side);
            const wallLen = line.hi - line.lo;
            if (zone.type === "observation") push(side, 0.8 * wallLen, 0.6, zone.ceilingY - 0.6, view(side));
            else if (zone.type === "hangar" || zone.type === "docking") push(side, Math.min(12, 0.6 * wallLen), 1.0, 3.0, "bay");
            else if (zone.index === plan.bossRoom) push(side, Math.min(8, 0.5 * wallLen), 1.0, 4.0, view(side));
            else if (WINDOW_TYPES.includes(zone.type) && r.chance(0.6)) push(side, 3, 1.0, 3.0, view(side));
        }
    }
    return windows;
}

// --------------------------------------------------------------- vent grates

/**
 * Vent grates (02 §9.4): layout.vents grates in eligible rooms and junctions
 * (maintenance first), plus 2 (S9: 3) in the arena outside the budget.
 */
export function planGrates(plan, ctx, rng) {
    const { grid } = plan;
    const { walk, reach, layout } = ctx;
    const eligible = (z) => {
        if (z.index === plan.startRoom || z.index === plan.bossRoom) return false;
        if (z.tags.includes("airlock") || z.tags.includes("escape")) return false;
        return (z.zone === "room" && VENT_TYPES.includes(z.type)) || z.type === "junction";
    };
    const candidates = plan.rooms.filter(eligible);
    const maint = candidates.filter((z) => z.type === "maintenance");
    const others = rng.shuffle(candidates.filter((z) => z.type !== "maintenance"));
    const budget = layout.vents ?? 0;
    const chosen = [...maint, ...others].slice(0, budget);
    const grates = [];
    const place = (zone, avoid = []) => {
        const w = rectToWorld(grid, zone.rect);
        const doors = zone.doorIds.map((i) => doorWorldRect(grid, plan.doors[i]));
        const [x0, x1] = walkSpan(walk.originX, w.minX + 1.5, w.maxX - 1.5, walk.cols);
        const [z0, z1] = walkSpan(walk.originZ, w.minZ + 1.5, w.maxZ - 1.5, walk.rows);
        let best = null;
        let bestScore = -1;
        for (let z = z0; z < z1; z++) {
            for (let x = x0; x < x1; x++) {
                const k = z * walk.cols + x;
                if (!reach[k] || walk.clearance[k] < 1.0 - EPS || walk.roomIndex[k] !== zone.index + 1) continue;
                const c = walkCellCenter(walk, k);
                let score = Infinity;
                for (const d of doors) score = Math.min(score, pointRectDistance(c.x, c.z, d));
                for (const a of avoid) score = Math.min(score, Math.sqrt((c.x - a.x) ** 2 + (c.z - a.z) ** 2));
                if (score < 1.5) continue;
                if (score > bestScore + EPS) {
                    bestScore = score;
                    best = c;
                }
            }
        }
        if (!best) {
            const c = zone.anchor;
            const k = walkIndex(walk, c.x, c.z);
            if (k < 0 || !reach[k]) return null;
            best = c;
        }
        const g = { id: grates.length, roomIndex: zone.index, x: best.x, y: zone.ceilingY - 0.05, z: best.z, mount: "ceiling" };
        grates.push(g);
        if (!zone.tags.includes("vent")) zone.tags.push("vent");
        return g;
    };
    for (const zone of chosen.sort((a, b) => a.index - b.index)) place(zone);
    const arena = plan.rooms[plan.bossRoom];
    const extra = layout.escape ? 3 : 2;
    const placed = [];
    for (let i = 0; i < extra; i++) {
        const g = place(arena, placed);
        if (g) {
            g.arena = true;
            placed.push(g);
        }
    }
    return grates;
}

/**
 * Vent links (02 §9.4): minimum spanning tree over the non-arena grates by duct
 * length |dx| + |dz|, shortcuts with path/duct ≥ 1.6 (≤ 40 m, ≤ vents/2), and
 * every arena grate joined to its 1–2 nearest non-arena grates.
 * pathDist(a, b) = walking distance between grates (nav graph).
 */
export function planVentLinks(grates, layout, pathDist) {
    const links = [];
    const duct = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);
    const normal = grates.filter((g) => !g.arena);
    const arena = grates.filter((g) => g.arena);
    const add = (a, b) => {
        const [p, q] = a.id < b.id ? [a, b] : [b, a];
        if (links.some((l) => l.a === p.id && l.b === q.id)) return false;
        links.push({ id: `vent-${links.length}`, a: p.id, b: q.id, length: duct(p, q) + 0.6 });
        return true;
    };
    // Prim (deterministic: ties by id).
    if (normal.length) {
        const inTree = new Set([normal[0].id]);
        while (inTree.size < normal.length) {
            let best = null;
            for (const a of normal) {
                if (!inTree.has(a.id)) continue;
                for (const b of normal) {
                    if (inTree.has(b.id)) continue;
                    const d = duct(a, b);
                    if (!best || d < best.d - EPS || (Math.abs(d - best.d) <= EPS && (a.id < best.a.id || (a.id === best.a.id && b.id < best.b.id)))) {
                        best = { a, b, d };
                    }
                }
            }
            add(best.a, best.b);
            inTree.add(best.b.id);
        }
    }
    const shortcuts = [];
    for (let i = 0; i < normal.length; i++) {
        for (let j = i + 1; j < normal.length; j++) {
            const a = normal[i];
            const b = normal[j];
            const d = duct(a, b);
            if (d > 40 || d <= 0) continue;
            const path = pathDist(a, b);
            if (!Number.isFinite(path)) continue;
            const ratio = path / d;
            if (ratio >= 1.6) shortcuts.push({ a, b, ratio });
        }
    }
    shortcuts.sort((p, q) => q.ratio - p.ratio || p.a.id - q.a.id || p.b.id - q.b.id);
    let extra = Math.floor((layout.vents ?? 0) / 2);
    for (const s of shortcuts) {
        if (extra <= 0) break;
        if (add(s.a, s.b)) extra--;
    }
    for (const g of arena) {
        const near = normal
            .map((n) => ({ n, d: duct(g, n) }))
            .sort((p, q) => p.d - q.d || p.n.id - q.n.id)
            .slice(0, normal.length > 1 ? 2 : 1);
        for (const { n } of near) add(g, n);
    }
    return links;
}

// -------------------------------------------------------------------- cover

/**
 * Cover points (02 §9.5): 0.8 m off the long sides of tall props, 1 m beside
 * door openings inside rooms, all four sides of arena pillars. Normal points
 * towards the cover. Only points with clearance ≥ 0.7.
 */
export function planCover(plan, ctx, props) {
    const { grid } = plan;
    const { walk, reach } = ctx;
    const out = [];
    const accept = (x, z, nx, nz, roomIndex) => {
        for (const off of [0, 0.25, 0.5]) {
            const px = x - nx * off;
            const pz = z - nz * off;
            const k = walkIndex(walk, px, pz);
            if (k < 0 || !reach[k] || walk.clearance[k] < 0.7 - EPS || walk.roomIndex[k] !== roomIndex + 1) continue;
            out.push({ x: px, z: pz, nx, nz, roomIndex });
            return;
        }
    };
    for (const p of props) {
        if (!p.collide || !p.blocksSight) continue;
        const pillar = p.kind === "pillar";
        const sides = [];
        if (pillar || p.w >= p.d) sides.push([0, -1], [0, 1]);
        if (pillar || p.d > p.w) sides.push([-1, 0], [1, 0]);
        for (const [sx, sz] of sides) {
            const x = p.x + sx * (p.w / 2 + 0.8);
            const z = p.z + sz * (p.d / 2 + 0.8);
            accept(x, z, -sx, -sz, p.roomIndex);
        }
    }
    for (const door of plan.doors) {
        if (door.variant === "portal") continue;
        for (const zi of [door.a, door.b]) {
            const zone = plan.rooms[zi];
            if (zone.zone !== "room") continue;
            const side = doorSide(door.rect, zone.rect);
            if (!side) continue;
            const dw = doorWorldRect(grid, door);
            const line = sideLine(grid, zone.rect, side);
            const lo = line.axis === "x" ? dw.minX : dw.minZ;
            const hi = line.axis === "x" ? dw.maxX : dw.maxZ;
            const wall = SIDE_DIR[side];
            for (const along of [lo - 1, hi + 1]) {
                const q = wallPoint(line, side, along, 0.75);
                accept(q.x, q.z, wall.x, wall.z, zi);
            }
        }
    }
    return out;
}

// -------------------------------------------------------------------- signs

/**
 * Signs (02 §10.9): zone sign above every room door on the corridor side,
 * hazard signs (arena, no oxygen), deck codes and direction signs at
 * junctions (terminal, arena, escape, airlock, lift; arrows from the first
 * step of the shortest path). `firstStep(fromNode, target)` → next node or −1.
 */
export function planSigns(plan, ctx, nav, firstStep, targets) {
    const { grid } = plan;
    const letter = ctx.deckLetter;
    const signs = [];
    for (const door of plan.doors) {
        if (door.variant === "portal" || door.variant === "suite") continue;
        const room = plan.rooms[door.a];
        const other = plan.rooms[door.b];
        if (room.zone !== "room" || other.zone === "room") continue;
        const side = doorSide(door.rect, room.rect);
        if (!side) continue;
        const dw = doorWorldRect(grid, door);
        const dir = SIDE_DIR[side];
        const face = side === "north" ? dw.minZ : side === "south" ? dw.maxZ : side === "west" ? dw.minX : dw.maxX;
        const x = dir.x !== 0 ? face + dir.x * 0.05 : door.x;
        const z = dir.z !== 0 ? face + dir.z * 0.05 : door.z;
        const y = Math.min(door.height + 0.35, Math.min(room.ceilingY, other.ceilingY) - 0.15);
        signs.push({ roomIndex: other.index, x, y, z, facing: side, text: `${room.code} ${room.label}`, arrow: null, style: "zone", doorIndex: door.index });
        if (door.lockGroup === "arena") {
            signs.push({ roomIndex: other.index, x, y: Math.max(1.6, y - 0.6), z, facing: side, text: `PŘÍSTUP OMEZEN · ${room.label}`, arrow: null, style: "hazard", doorIndex: door.index });
        } else if (room.tags.includes("noOxygen")) {
            signs.push({ roomIndex: other.index, x, y: Math.max(1.6, y - 0.6), z, facing: side, text: "POZOR · ÚNIK ATMOSFÉRY", arrow: null, style: "hazard", doorIndex: door.index });
        }
    }
    let junctionNo = 0;
    for (const zone of plan.rooms) {
        if (zone.type !== "junction") continue;
        junctionNo++;
        const node = nav.nodes.find((n) => n.roomIndex === zone.index && n.kind === "waypoint");
        if (!node) continue;
        // Face the approach from the neighbour closest to the start.
        let facing = "south";
        let bestDist = Infinity;
        for (const di of zone.doorIds) {
            const d = plan.doors[di];
            const other = plan.rooms[d.a === zone.index ? d.b : d.a];
            if (other.distStart >= 0 && other.distStart < bestDist) {
                bestDist = other.distStart;
                const dx = d.x - node.x;
                const dz = d.z - node.z;
                facing = Math.abs(dx) >= Math.abs(dz) ? (dx < 0 ? "west" : "east") : dz < 0 ? "north" : "south";
            }
        }
        const y = zone.ceilingY - 0.8;
        signs.push({ roomIndex: zone.index, x: node.x, y: 2.6, z: node.z, facing, text: `${letter}${junctionNo}`, arrow: null, style: "deck" });
        const f = SIDE_DIR[facing];
        const fwd = { x: -f.x, z: -f.z };
        const right = { x: -fwd.z, z: fwd.x };
        for (const t of targets) {
            if (t.node < 0) continue;
            const next = firstStep(node.index, t.node);
            let arrow = null;
            if (next >= 0) {
                const n = nav.nodes[next];
                const vx = n.x - node.x;
                const vz = n.z - node.z;
                const a = vx * fwd.x + vz * fwd.z;
                const b = vx * right.x + vz * right.z;
                if (Math.abs(a) >= Math.abs(b)) arrow = a > 0 ? "ahead" : null;
                else arrow = b > 0 ? "right" : "left";
            }
            signs.push({ roomIndex: zone.index, x: node.x, y, z: node.z, facing, text: t.text, arrow, style: "direction", target: t.id });
        }
    }
    return signs;
}

