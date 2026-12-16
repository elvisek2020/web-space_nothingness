// [B] G3 reservations of the v7 generator (02 §7): start block, boss arena and
// major rooms. Reserved rooms get their rect here so G4 can force the corridor
// segments their doors need (deviation: 02 adds them after Kruskal and picks
// the arena corner in G6; see progress/b.md). Pure: no three, no DOM.

import { GenerationError, rectD, rectW } from "./plan-grid.js";
import {
    blockCount,
    blockIndex,
    blockRect,
    hSegIndex,
    isPerimeterBlock,
    nodeId,
    nodeSegments,
    vSegIndex,
} from "./lattice.js";
import { ROOM_TYPES } from "../../config/world.js";

const START_SIDES = Object.freeze(["north", "east", "south", "west"]);
const SIDE_NAMES = Object.freeze(["north", "south", "west", "east"]);

// ------------------------------------------------------------------ start

/**
 * G3.1: perimeter block in the middle of a random side, lobby attached to the corridor side.
 * fixedSide (0 north, 1 east, 2 south, 3 west) is used by the fallback blueprint and skips the draw.
 */
export function chooseStart(lat, params, rng, fixedSide = null) {
    const side = fixedSide ?? rng.int(0, 3);
    const midI = Math.floor((lat.nx + 1) / 2);
    const midJ = Math.floor((lat.nz + 1) / 2);
    let i;
    let j;
    let seg;
    let attach;
    if (side === 0) {
        i = midI;
        j = 0;
        seg = hSegIndex(lat, 0, midI);
        attach = "south";
    } else if (side === 1) {
        i = lat.nx;
        j = midJ;
        seg = vSegIndex(lat, lat.nx - 1, midJ);
        attach = "west";
    } else if (side === 2) {
        i = midI;
        j = lat.nz;
        seg = hSegIndex(lat, lat.nz - 1, midI);
        attach = "north";
    } else {
        i = 0;
        j = midJ;
        seg = vSegIndex(lat, 0, midJ);
        attach = "east";
    }
    const region = blockRect(lat, i, j);
    const size = params.startSize;
    if (rectW(region) < size || rectD(region) < size) throw new GenerationError("start block is too small for the lift lobby");
    return {
        side: START_SIDES[side],
        i,
        j,
        seg,
        attach,
        region,
        rect: attachRect(region, size, size, attach),
        blocks: [[i, j]],
    };
}

function attachRect(region, w, d, attach) {
    let x0;
    let z0;
    if (attach === "north" || attach === "south") {
        x0 = region.x0 + Math.floor((rectW(region) - w) / 2);
        z0 = attach === "north" ? region.z0 : region.z1 - d;
    } else {
        z0 = region.z0 + Math.floor((rectD(region) - d) / 2);
        x0 = attach === "west" ? region.x0 : region.x1 - w;
    }
    return { x0, z0, x1: x0 + w, z1: z0 + d };
}

// ------------------------------------------------------------- block groups

/** Group of sw × sd blocks with its union region, absorbed inner segments and removed node. */
export function makeGroup(lat, i, j, sw, sd) {
    const blocks = [];
    for (let dj = 0; dj < sd; dj++) for (let di = 0; di < sw; di++) blocks.push([i + di, j + dj]);
    const a = blockRect(lat, i, j);
    const b = blockRect(lat, i + sw - 1, j + sd - 1);
    const inner = [];
    for (let dj = 0; dj < sd; dj++) for (let di = 0; di < sw - 1; di++) inner.push(vSegIndex(lat, i + di, j + dj));
    for (let di = 0; di < sw; di++) for (let dj = 0; dj < sd - 1; dj++) inner.push(hSegIndex(lat, j + dj, i + di));
    return {
        i,
        j,
        sw,
        sd,
        blocks,
        region: { x0: a.x0, z0: a.z0, x1: b.x1, z1: b.z1 },
        inner,
        removedNode: sw === 2 && sd === 2 ? nodeId(lat, i, j) : -1,
    };
}

function groupContains(group, i, j) {
    return group.blocks.some(([bi, bj]) => bi === i && bj === j);
}

/** Boundary segments of a group per side with the block extent they face. */
export function groupSides(lat, g) {
    const out = { north: [], south: [], west: [], east: [] };
    const jLast = g.j + g.sd - 1;
    const iLast = g.i + g.sw - 1;
    for (let di = 0; di < g.sw; di++) {
        const bi = g.i + di;
        if (g.j > 0) {
            const br = blockRect(lat, bi, g.j);
            out.north.push({ seg: hSegIndex(lat, g.j - 1, bi), e0: br.x0, e1: br.x1 });
        }
        if (jLast < lat.nz) {
            const br = blockRect(lat, bi, jLast);
            out.south.push({ seg: hSegIndex(lat, jLast, bi), e0: br.x0, e1: br.x1 });
        }
    }
    for (let dj = 0; dj < g.sd; dj++) {
        const bj = g.j + dj;
        if (g.i > 0) {
            const br = blockRect(lat, g.i, bj);
            out.west.push({ seg: vSegIndex(lat, g.i - 1, bj), e0: br.z0, e1: br.z1 });
        }
        if (iLast < lat.nx) {
            const br = blockRect(lat, iLast, bj);
            out.east.push({ seg: vSegIndex(lat, iLast, bj), e0: br.z0, e1: br.z1 });
        }
    }
    return out;
}

function hullTouches(lat, rect) {
    let n = 0;
    if (rect.z0 === 1) n++;
    if (rect.z1 === lat.rows - 1) n++;
    if (rect.x0 === 1) n++;
    if (rect.x1 === lat.cols - 1) n++;
    return n;
}

function touchesSide(rect, region, side) {
    if (side === "north") return rect.z0 === region.z0;
    if (side === "south") return rect.z1 === region.z1;
    if (side === "west") return rect.x0 === region.x0;
    return rect.x1 === region.x1;
}

/**
 * Door capacity of a reserved room rect: which boundary segments it faces
 * along enough length for a door of `width` (plus corner margins).
 */
function evaluateDoorSides(lat, rect, region, sides, width, params, allowStubs) {
    const margin = params.doors.cornerMargin;
    const spacing = params.doors.minSpacing;
    const candidates = [];
    let sidesWithSegs = 0;
    for (const side of SIDE_NAMES) {
        if (!touchesSide(rect, region, side)) continue;
        const along = side === "north" || side === "south" ? [rect.x0 + margin, rect.x1 - margin] : [rect.z0 + margin, rect.z1 - margin];
        let found = false;
        for (const entry of sides[side]) {
            const seg = lat.segments[entry.seg];
            if (seg.stub && !allowStubs) continue;
            const ov = Math.min(along[1], entry.e1) - Math.max(along[0], entry.e0);
            if (ov < width + 2) continue;
            candidates.push({ seg: entry.seg, side, ov, stub: seg.stub, capacity: ov >= width + spacing ? 2 : 1 });
            found = true;
        }
        if (found) sidesWithSegs++;
    }
    let capacity = 0;
    for (const c of candidates) capacity += c.capacity;
    return { candidates, sidesWithSegs, capacity, nonStub: candidates.filter((c) => !c.stub).length };
}

/**
 * Pick forced door segments: one segment per side first (non-stub, longest)
 * until there is one per needed door, then more segments until the total
 * capacity covers the need (two doors may share one long segment).
 */
function chooseDoorSegs(candidates, need) {
    const sorted = candidates
        .slice()
        .sort((a, b) => Number(a.stub) - Number(b.stub) || b.ov - a.ov || a.seg - b.seg);
    const chosen = [];
    const usedSides = new Set();
    let capacity = 0;
    for (const c of sorted) {
        if (chosen.length >= need) break;
        if (usedSides.has(c.side)) continue;
        chosen.push(c.seg);
        usedSides.add(c.side);
        capacity += c.capacity;
    }
    for (const c of sorted) {
        if (capacity >= need) break;
        if (chosen.includes(c.seg)) continue;
        chosen.push(c.seg);
        capacity += c.capacity;
    }
    return chosen;
}

// ------------------------------------------------------------------- arena

/** G3.2: arena candidates sorted by distance from the start block. */
export function arenaCandidates(lat, start, layout, rng) {
    const aw = layout.arena.w;
    const ad = layout.arena.d;
    const out = [];
    const shapes = [[1, 1], [2, 1], [1, 2], [2, 2]];
    for (const [sw, sd] of shapes) {
        for (let j = 0; j + sd - 1 <= lat.nz; j++) {
            for (let i = 0; i + sw - 1 <= lat.nx; i++) {
                const g = makeGroup(lat, i, j, sw, sd);
                if (groupContains(g, start.i, start.j)) continue;
                const rw = rectW(g.region);
                const rd = rectD(g.region);
                if (!((rw >= aw && rd >= ad) || (rw >= ad && rd >= aw))) continue;
                const cx = i + (sw - 1) / 2;
                const cz = j + (sd - 1) / 2;
                g.score = 10 * (Math.abs(cx - start.i) + Math.abs(cz - start.j)) - sw * sd;
                g.tie = rng.float();
                g.order = out.length;
                out.push(g);
            }
        }
    }
    out.sort((a, b) => b.score - a.score || b.tie - a.tie || a.order - b.order);
    return out;
}

/**
 * Arena rect (arena + 4 m, capped by the region) in the corner that offers two
 * blast doors, preferably on two sides; hull contact breaks ties (windows, no
 * dead strip). Returns null when no corner can host two blast doors.
 */
export function placeArena(lat, g, layout, params, rng) {
    const region = g.region;
    const rw = rectW(region);
    const rd = rectD(region);
    let aw = layout.arena.w;
    let ad = layout.arena.d;
    const rotated = !(rw >= aw && rd >= ad);
    if (rotated) [aw, ad] = [ad, aw];
    const w = Math.min(rw, aw + 4);
    const d = Math.min(rd, ad + 4);
    const sides = groupSides(lat, g);
    const blast = params.doors.blast.width;
    let best = null;
    for (const cz of [0, 1]) {
        for (const cx of [0, 1]) {
            const x0 = cx ? region.x1 - w : region.x0;
            const z0 = cz ? region.z1 - d : region.z0;
            const rect = { x0, z0, x1: x0 + w, z1: z0 + d };
            const ev = evaluateDoorSides(lat, rect, region, sides, blast, params, false);
            const capacity = Math.min(2, ev.capacity);
            const score = capacity * 1000 + Math.min(2, ev.sidesWithSegs) * 100 + hullTouches(lat, rect) * 10;
            const tie = rng.float();
            if (!best || score > best.score || (score === best.score && tie > best.tie)) best = { rect, ev, score, tie, capacity };
        }
    }
    if (!best || best.capacity < 2) return null;
    return {
        ...g,
        rotated,
        rect: best.rect,
        doorSegs: chooseDoorSegs(best.ev.candidates, 2),
    };
}

// ------------------------------------------------------------------ majors

function innerKeepsNodes(lat, g, absorbed, removedNode) {
    for (const idx of g.inner) {
        const s = lat.segments[idx];
        for (const n of [s.a, s.b]) {
            if (n < 0 || n === removedNode) continue;
            const ns = nodeSegments(lat, n);
            let free = 0;
            for (const k of [ns.west, ns.east, ns.north, ns.south]) {
                if (absorbed[k] || g.inner.includes(k)) continue;
                const t = lat.segments[k];
                if (removedNode >= 0 && (t.a === removedNode || t.b === removedNode)) continue;
                free++;
            }
            if (free === 0) return false;
        }
    }
    return true;
}

/**
 * Candidate rects of a major room inside its region: the room fills the short
 * dimension of the region and is capped by the type's major area and aspect.
 */
function majorPlacements(lat, g, typeSpec, spec, params) {
    const region = g.region;
    const rw = rectW(region);
    const rd = rectD(region);
    const alongX = rw >= rd;
    const rl = Math.max(rw, rd);
    const rs = Math.min(rw, rd);
    const [a, b] = typeSpec.minSide;
    const maxArea = typeSpec.majorMaxArea ?? typeSpec.area[1];
    let c = rs;
    if (c * b > maxArea) c = Math.max(a, Math.floor(maxArea / b));
    if (c > rs || c < a) return [];
    const len = Math.min(rl, Math.floor(maxArea / c), Math.floor(params.hardMaxAspect * c));
    const short = Math.min(c, len);
    const long = Math.max(c, len);
    if (short < a || long < b || long / short > params.hardMaxAspect) return [];
    const out = [];
    const longPos = len < rl ? [0, 1] : [0];
    const crossPos = c < rs ? [0, 1] : [0];
    for (const lp of longPos) {
        for (const cp of crossPos) {
            let rect;
            if (alongX) {
                const x0 = lp ? region.x1 - len : region.x0;
                const z0 = cp ? region.z1 - c : region.z0;
                rect = { x0, z0, x1: x0 + len, z1: z0 + c };
            } else {
                const x0 = cp ? region.x1 - c : region.x0;
                const z0 = lp ? region.z1 - len : region.z0;
                rect = { x0, z0, x1: x0 + c, z1: z0 + len };
            }
            if (spec.perimeter && hullTouches(lat, rect) === 0) continue;
            out.push(rect);
        }
    }
    return out;
}

function majorDoorNeeds(typeId) {
    return typeId === "hangar" ? { need: 2, desired: 3 } : { need: 1, desired: 2 };
}

function pickMajorPlacement(lat, g, placements, spec, params, rng) {
    const sides = groupSides(lat, g);
    const wide = params.doors.wide.width;
    const { need, desired } = majorDoorNeeds(spec.type);
    let best = null;
    for (const rect of placements) {
        const ev = evaluateDoorSides(lat, rect, g.region, sides, wide, params, true);
        const capacity = Math.min(desired, ev.capacity);
        const score = capacity * 1000 + Math.min(desired, ev.nonStub) * 100 + hullTouches(lat, rect) * 10;
        const tie = rng.float();
        if (!best || score > best.score || (score === best.score && tie > best.tie)) best = { rect, ev, score, tie, capacity };
    }
    if (!best || best.capacity < need) return null;
    return { rect: best.rect, doorSegs: chooseDoorSegs(best.ev.candidates, need) };
}

/** G3.3: major rooms from layout.majors, spread around half the max distance from the start. */
export function reserveMajors(lat, start, arena, layout, params, rng) {
    const used = new Uint8Array(blockCount(lat));
    used[blockIndex(lat, start.i, start.j)] = 1;
    for (const [i, j] of arena.blocks) used[blockIndex(lat, i, j)] = 1;
    const absorbed = new Uint8Array(lat.segments.length);
    for (const idx of arena.inner) absorbed[idx] = 1;
    const result = [];
    for (const spec of layout.majors ?? []) {
        const typeSpec = ROOM_TYPES[spec.type];
        if (!typeSpec) continue;
        const shapes = spec.shape === "2x1" ? [[2, 1], [1, 2]] : [[1, 1]];
        const candidates = [];
        for (const [sw, sd] of shapes) {
            for (let j = 0; j + sd - 1 <= lat.nz; j++) {
                for (let i = 0; i + sw - 1 <= lat.nx; i++) {
                    const g = makeGroup(lat, i, j, sw, sd);
                    if (g.blocks.some(([bi, bj]) => used[blockIndex(lat, bi, bj)])) continue;
                    if (spec.perimeter && !g.blocks.some(([bi, bj]) => isPerimeterBlock(lat, bi, bj))) continue;
                    if (!innerKeepsNodes(lat, g, absorbed, arena.removedNode)) continue;
                    const placements = majorPlacements(lat, g, typeSpec, spec, params);
                    if (!placements.length) continue;
                    const cx = i + (sw - 1) / 2;
                    const cz = j + (sd - 1) / 2;
                    candidates.push({
                        g,
                        placements,
                        dist: Math.abs(cx - start.i) + Math.abs(cz - start.j),
                        tie: rng.float(),
                        order: candidates.length,
                    });
                }
            }
        }
        if (!candidates.length) continue;
        let maxDist = 0;
        for (const c of candidates) maxDist = Math.max(maxDist, c.dist);
        const half = maxDist / 2;
        candidates.sort(
            (p, q) => Math.abs(p.dist - half) - Math.abs(q.dist - half) || q.tie - p.tie || p.order - q.order,
        );
        for (const c of candidates) {
            const placed = pickMajorPlacement(lat, c.g, c.placements, spec, params, rng);
            if (!placed) continue;
            for (const [i, j] of c.g.blocks) used[blockIndex(lat, i, j)] = 1;
            for (const idx of c.g.inner) absorbed[idx] = 1;
            result.push({ ...c.g, spec, rect: placed.rect, doorSegs: placed.doorSegs });
            break;
        }
    }
    return result;
}

/** Reservation consumed by G4 (buildCorridorGraph). */
export function buildReservation(lat, start, arena, majors) {
    const absorbed = new Uint8Array(lat.segments.length);
    const reservedBlocks = new Uint8Array(blockCount(lat));
    reservedBlocks[blockIndex(lat, start.i, start.j)] = 1;
    for (const g of [arena, ...majors]) {
        for (const idx of g.inner) absorbed[idx] = 1;
        for (const [i, j] of g.blocks) reservedBlocks[blockIndex(lat, i, j)] = 1;
    }
    const forced = [start.seg, ...arena.doorSegs];
    for (const m of majors) forced.push(...m.doorSegs);
    return { absorbed, reservedBlocks, removedNode: arena.removedNode, forced };
}
