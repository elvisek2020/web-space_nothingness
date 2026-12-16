// [B] Corridor lattice of the v7 station (02 §7: G1 lines, G2 segment graph,
// G4 corridor graph, G5 painting). Pure: no three, no DOM.

import { CELL, GenerationError, fillRect, paintRect } from "./plan-grid.js";

/** Lower / upper half of a band of width w centred on a line: [c − lo, c + hi). */
export const lo = (w) => Math.floor(w / 2);
export const hi = (w) => w - lo(w);

// ---------------------------------------------------------------- G1 lines

function placeLines(length, count, perimeter, jitter, rng) {
    const step = (length - 2 * perimeter) / (count - 1);
    const out = [];
    for (let i = 0; i < count; i++) {
        const base = Math.round(perimeter + i * step);
        // Outermost lines only move inwards, so perimeter blocks stay deep enough
        // for the 8 × 8 lift lobby (deviation from 02 G1, see progress/b.md).
        let offset;
        if (i === 0) offset = rng.int(0, jitter);
        else if (i === count - 1) offset = -rng.int(0, jitter);
        else offset = rng.int(-jitter, jitter);
        out.push(base + offset);
    }
    return out;
}

/**
 * G1 + G2: corridor lines and the segment graph.
 * Nodes are line intersections nid(i, j) = j·nx + i; −1 = hull.
 */
export function createLattice(layout, params, rng) {
    const cols = layout.width;
    const rows = layout.depth;
    const perimeter = layout.perimeter ?? params.perimeter;
    const span = layout.span ?? params.span;
    const nx = Math.max(2, Math.round((cols - 2 * perimeter) / span) + 1);
    const nz = Math.max(2, Math.round((rows - 2 * perimeter) / span) + 1);
    const xs = placeLines(cols, nx, perimeter, params.lineJitter, rng);
    const zs = placeLines(rows, nz, perimeter, params.lineJitter, rng);
    const lat = {
        cols,
        rows,
        nx,
        nz,
        xs,
        zs,
        xb: [0, ...xs, cols],
        zb: [0, ...zs, rows],
        mainV: Math.floor(nx / 2),
        mainH: Math.floor(nz / 2),
        mainWidth: params.mainWidth,
        secondaryWidth: params.secondaryWidth,
        segments: [],
        hOffset: 0,
        vOffset: nz * (nx + 1),
        removedNode: -1,
        junctions: [],
    };
    // Horizontal lines j, spans i = 0..nx (span 0 and nx are stubs to the hull).
    for (let j = 0; j < nz; j++) {
        for (let i = 0; i <= nx; i++) {
            lat.segments.push(makeSegment(lat, "h", j, i, i === 0 ? -1 : nodeId(lat, i - 1, j), i === nx ? -1 : nodeId(lat, i, j)));
        }
    }
    // Vertical lines i, spans j = 0..nz.
    for (let i = 0; i < nx; i++) {
        for (let j = 0; j <= nz; j++) {
            lat.segments.push(makeSegment(lat, "v", i, j, j === 0 ? -1 : nodeId(lat, i, j - 1), j === nz ? -1 : nodeId(lat, i, j)));
        }
    }
    return lat;
}

function makeSegment(lat, orientation, line, span, a, b) {
    const main = orientation === "h" ? line === lat.mainH : line === lat.mainV;
    const lineWidth = main ? lat.mainWidth : lat.secondaryWidth;
    return {
        index: lat.segments.length,
        orientation,
        line,
        span,
        a,
        b,
        stub: a < 0 || b < 0,
        main,
        lineWidth,
        cls: "none",
        width: lineWidth,
        zoneIndex: -1,
    };
}

export function nodeId(lat, i, j) {
    return j * lat.nx + i;
}

export function hSegIndex(lat, line, span) {
    return lat.hOffset + line * (lat.nx + 1) + span;
}

export function vSegIndex(lat, line, span) {
    return lat.vOffset + line * (lat.nz + 1) + span;
}

export function lineWidth(lat, orientation, line) {
    const main = orientation === "h" ? line === lat.mainH : line === lat.mainV;
    return main ? lat.mainWidth : lat.secondaryWidth;
}

export function blockIndex(lat, i, j) {
    return j * (lat.nx + 1) + i;
}

export function blockCount(lat) {
    return (lat.nx + 1) * (lat.nz + 1);
}

export function isPerimeterBlock(lat, i, j) {
    return i === 0 || j === 0 || i === lat.nx || j === lat.nz;
}

/** Block (i, j), i ∈ 0..nx, j ∈ 0..nz: space between line bands minus a 1-cell wall. */
export function blockRect(lat, i, j) {
    return {
        x0: i === 0 ? 1 : lat.xs[i - 1] + hi(lineWidth(lat, "v", i - 1)) + 1,
        x1: i === lat.nx ? lat.cols - 1 : lat.xs[i] - lo(lineWidth(lat, "v", i)) - 1,
        z0: j === 0 ? 1 : lat.zs[j - 1] + hi(lineWidth(lat, "h", j - 1)) + 1,
        z1: j === lat.nz ? lat.rows - 1 : lat.zs[j] - lo(lineWidth(lat, "h", j)) - 1,
    };
}

/** Segment index on each side of a block, −1 = hull. */
export function blockSides(lat, i, j) {
    return {
        west: i > 0 ? vSegIndex(lat, i - 1, j) : -1,
        east: i < lat.nx ? vSegIndex(lat, i, j) : -1,
        north: j > 0 ? hSegIndex(lat, j - 1, i) : -1,
        south: j < lat.nz ? hSegIndex(lat, j, i) : -1,
    };
}

/** Segments adjoining node (i, j): west/east on the horizontal line, north/south on the vertical one. */
export function nodeSegments(lat, n) {
    const i = n % lat.nx;
    const j = Math.floor(n / lat.nx);
    return {
        west: hSegIndex(lat, j, i),
        east: hSegIndex(lat, j, i + 1),
        north: vSegIndex(lat, i, j),
        south: vSegIndex(lat, i, j + 1),
    };
}

export function isOpenSegment(seg) {
    return seg.cls === "corridor" || seg.cls === "shaft";
}

// ---------------------------------------------------------- G4 corridor graph

/**
 * Builds the corridor graph for one reservation (start, arena, majors).
 * res: { absorbed: Uint8Array(segments), removedNode, forced: number[], reservedBlocks: Uint8Array(blocks) }
 * Returns false when the lattice cannot be connected (try the next arena candidate).
 */
export function buildCorridorGraph(lat, res, layout, params, rng) {
    const segs = lat.segments;
    const excluded = res.removedNode;
    for (const s of segs) {
        s.cls = res.absorbed[s.index] ? "absorbed" : "none";
        s.width = s.lineWidth;
        s.zoneIndex = -1;
    }
    const nodeCount = lat.nx * lat.nz;
    const parent = new Int32Array(nodeCount);
    for (let n = 0; n < nodeCount; n++) parent[n] = n;
    const find = (x) => {
        let r = x;
        while (parent[r] !== r) {
            parent[r] = parent[parent[r]];
            r = parent[r];
        }
        return r;
    };
    const touchesExcluded = (s) => excluded >= 0 && (s.a === excluded || s.b === excluded);
    const usable = (s) => s.cls !== "absorbed" && !touchesExcluded(s);
    const accept = (s, cls) => {
        s.cls = cls;
        s.width = cls === "shaft" ? params.shaftWidth : s.lineWidth;
        if (!s.stub) {
            const ra = find(s.a);
            const rb = find(s.b);
            if (ra !== rb) parent[ra] = rb;
        }
    };

    // 1 + 3: forced segments (start corridor, arena and major doors).
    for (const idx of res.forced) {
        const s = segs[idx];
        if (s && s.cls === "none" && usable(s)) accept(s, "corridor");
    }

    // 2: Kruskal, main lines first (each group shuffled).
    const interior = segs.filter((s) => !s.stub && s.cls === "none" && usable(s));
    const mains = rng.shuffle(interior.filter((s) => s.main));
    const others = rng.shuffle(interior.filter((s) => !s.main));
    for (const s of mains.concat(others)) {
        if (s.cls === "none" && find(s.a) !== find(s.b)) accept(s, "corridor");
    }
    let root = -1;
    for (let n = 0; n < nodeCount; n++) {
        if (n === excluded) continue;
        const r = find(n);
        if (root < 0) root = r;
        else if (r !== root) return false;
    }

    // 4: loops, longest cycles first.
    const vertexCount = nodeCount - (excluded >= 0 ? 1 : 0);
    let cycles = segs.filter((s) => !s.stub && isOpenSegment(s)).length - vertexCount + 1;
    if (cycles < layout.loops) {
        const adjacency = buildAdjacency(lat);
        const candidates = segs
            .filter((s) => !s.stub && s.cls === "none" && usable(s))
            .map((s) => ({ s, g: hopDistance(adjacency, s.a, s.b, nodeCount) + rng.float() }));
        candidates.sort((p, q) => q.g - p.g || p.s.index - q.s.index);
        for (const { s } of candidates) {
            if (cycles >= layout.loops) break;
            accept(s, rng.chance(params.shaftShare) ? "shaft" : "corridor");
            cycles++;
        }
    }

    // 5: every free block touches an accepted segment.
    for (let j = 0; j <= lat.nz; j++) {
        for (let i = 0; i <= lat.nx; i++) {
            if (res.reservedBlocks[blockIndex(lat, i, j)]) continue;
            const sides = blockSides(lat, i, j);
            const list = [sides.west, sides.east, sides.north, sides.south].filter((idx) => idx >= 0 && usable(segs[idx]));
            if (list.some((idx) => isOpenSegment(segs[idx]))) continue;
            let pick = -1;
            for (const idx of list) {
                const s = segs[idx];
                if (s.stub) continue;
                if (pick < 0 || s.lineWidth > segs[pick].lineWidth) pick = idx;
            }
            if (pick < 0) pick = list.length ? list[0] : -1;
            if (pick < 0) return false;
            accept(segs[pick], "corridor");
        }
    }

    // 6: dead-end stubs towards the hull.
    for (const s of segs) {
        if (s.stub && s.cls === "none" && usable(s) && rng.chance(params.stubChance)) accept(s, "corridor");
    }
    lat.removedNode = excluded;
    return true;
}

function buildAdjacency(lat) {
    const adjacency = [];
    for (let n = 0; n < lat.nx * lat.nz; n++) adjacency.push([]);
    for (const s of lat.segments) {
        if (s.stub || !isOpenSegment(s)) continue;
        adjacency[s.a].push(s.b);
        adjacency[s.b].push(s.a);
    }
    return adjacency;
}

function hopDistance(adjacency, from, to, nodeCount) {
    if (from === to) return 0;
    const dist = new Int32Array(nodeCount).fill(-1);
    const queue = [from];
    dist[from] = 0;
    for (let head = 0; head < queue.length; head++) {
        const c = queue[head];
        for (const n of adjacency[c]) {
            if (dist[n] >= 0) continue;
            dist[n] = dist[c] + 1;
            if (n === to) return dist[n];
            queue.push(n);
        }
    }
    return nodeCount; // disconnected: treat as a very long cycle
}
// ------------------------------------------------------------- G5 painting

/**
 * Junction rect of node n: intersection of the two line bands, sized by the
 * accepted segments and capped by the band widths, so it never pokes into a
 * block (deviation from the "square" in 02 G5, see progress/b.md).
 */
function junctionRect(lat, n) {
    const i = n % lat.nx;
    const j = Math.floor(n / lat.nx);
    const ns = nodeSegments(lat, n);
    const segs = lat.segments;
    let hW = 0;
    let vW = 0;
    let open = 0;
    let shafts = 0;
    for (const idx of [ns.west, ns.east]) {
        const s = segs[idx];
        if (!isOpenSegment(s)) continue;
        hW = Math.max(hW, s.width);
        open++;
        if (s.cls === "shaft") shafts++;
    }
    for (const idx of [ns.north, ns.south]) {
        const s = segs[idx];
        if (!isOpenSegment(s)) continue;
        vW = Math.max(vW, s.width);
        open++;
        if (s.cls === "shaft") shafts++;
    }
    if (open === 0) return null;
    const xExt = vW > 0 ? vW : Math.min(hW, lineWidth(lat, "v", i));
    const zExt = hW > 0 ? hW : Math.min(vW, lineWidth(lat, "h", j));
    const x0 = lat.xs[i] - lo(xExt);
    const z0 = lat.zs[j] - lo(zExt);
    return { rect: { x0, z0, x1: x0 + xExt, z1: z0 + zExt }, shaftOnly: shafts === open };
}

/**
 * Paints accepted segments and junctions into the PlanGrid and returns the
 * corridor zones (02 §4.5): one zone per segment run, one per junction.
 * zoneMap: Int16Array cell → index into zones (−1 elsewhere).
 */
export function paintCorridors(grid, lat) {
    const zones = [];
    const zoneMap = new Int16Array(grid.cols * grid.rows).fill(-1);
    const nodeCount = lat.nx * lat.nz;
    const junctionZone = new Int32Array(nodeCount).fill(-1);
    const junctionRects = new Array(nodeCount).fill(null);
    for (let n = 0; n < nodeCount; n++) {
        if (n === lat.removedNode) continue;
        const jr = junctionRect(lat, n);
        if (jr) junctionRects[n] = jr;
    }
    for (const s of lat.segments) {
        if (!isOpenSegment(s)) continue;
        const w = s.width;
        let rect;
        if (s.orientation === "h") {
            const c = lat.zs[s.line];
            const x0 = s.a < 0 ? 1 : junctionRects[s.a].rect.x1;
            const x1 = s.b < 0 ? grid.cols - 1 : junctionRects[s.b].rect.x0;
            rect = { x0, x1, z0: c - lo(w), z1: c - lo(w) + w };
        } else {
            const c = lat.xs[s.line];
            const z0 = s.a < 0 ? 1 : junctionRects[s.a].rect.z1;
            const z1 = s.b < 0 ? grid.rows - 1 : junctionRects[s.b].rect.z0;
            rect = { z0, z1, x0: c - lo(w), x1: c - lo(w) + w };
        }
        if (rect.x1 <= rect.x0 || rect.z1 <= rect.z0) {
            throw new GenerationError(`segment ${s.index} has an empty corridor zone`);
        }
        const shaft = s.cls === "shaft";
        const zone = {
            temp: zones.length,
            zone: shaft ? "shaft" : "corridor",
            type: shaft ? "shaft" : s.main ? "mainCorridor" : "corridor",
            rect,
            segIndex: s.index,
            nodeIndex: -1,
            main: s.main && !shaft,
        };
        zones.push(zone);
        s.tempZone = zone.temp;
        paintRect(grid, rect, shaft ? CELL.SHAFT : CELL.CORRIDOR);
        fillRect(grid, zoneMap, rect, zone.temp);
    }
    for (let n = 0; n < nodeCount; n++) {
        const jr = junctionRects[n];
        if (!jr) continue;
        const zone = {
            temp: zones.length,
            zone: jr.shaftOnly ? "shaft" : "junction",
            type: jr.shaftOnly ? "shaft" : "junction",
            rect: jr.rect,
            segIndex: -1,
            nodeIndex: n,
            main: false,
        };
        zones.push(zone);
        junctionZone[n] = zone.temp;
        paintRect(grid, jr.rect, jr.shaftOnly ? CELL.SHAFT : CELL.CORRIDOR);
        fillRect(grid, zoneMap, jr.rect, zone.temp);
    }
    lat.junctions = junctionRects.map((jr, n) => (jr ? { node: n, rect: jr.rect, zone: junctionZone[n] } : null));
    return { zones, zoneMap, junctionZone };
}
