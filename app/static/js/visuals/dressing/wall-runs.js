// [D] Wall runs of the v7 station (04 §8.1): the inner wall faces of every room
// with their door openings, for the dressing placer. Pure: no three, no DOM.
//
// A run is one side of one room rectangle, sampled on the 0.5 m walk grid one
// half cell outside the wall plane:
//   no floor (cells 0) or outside the grid   → solid wall
//   floor of another room or a door passage  → opening (top = door height, else
//                                              the lower of the two ceilings)
//   floor of another rectangle of the room   → interior edge (splits the run)
// Side names follow stream B (world/build/structure.js): north = minZ, south =
// maxZ, west = minX, east = maxX; `normal` points into the room.

const EPS = 1e-6;
const EXTERIOR_PROBE = 2.5;
const EXTERIOR_SHARE = 0.75;

export const SIDES = Object.freeze({
    north: Object.freeze({ axis: "x", normal: 1 }),
    south: Object.freeze({ axis: "x", normal: -1 }),
    west: Object.freeze({ axis: "z", normal: 1 }),
    east: Object.freeze({ axis: "z", normal: -1 }),
});

/**
 * @typedef {object} WallOpening
 * @property {number} a
 * @property {number} b
 * @property {number} top        height of the opening (lintel underside)
 * @property {string|null} doorId
 * @property {string|null} kind  Door.kind ("open" | "bulkhead" | "airlock") or null for a ceiling step
 */

/**
 * @typedef {object} WallRun
 * @property {number} index
 * @property {string} roomId
 * @property {number} roomIndex
 * @property {"north"|"south"|"west"|"east"} side
 * @property {"x"|"z"} axis         axis the wall runs along
 * @property {number} a
 * @property {number} b
 * @property {number} plane         coordinate of the inner wall face on the other axis
 * @property {1|-1} normal          direction into the room along the other axis
 * @property {number} floorY
 * @property {number} ceilingY
 * @property {WallOpening[]} openings
 * @property {boolean} exterior     no floor 2.5 m behind the wall (hull)
 * @property {boolean} hull         Room.hullSides includes the side (v7 rooms)
 */

function cellIndex(grid, x, z) {
    const col = Math.floor((x - grid.originX) / grid.cellSize + EPS);
    const row = Math.floor((z - grid.originZ) / grid.cellSize + EPS);
    if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return -1;
    return row * grid.cols + col;
}

function insideRect(rect, x, z) {
    return x > rect.minX + EPS && x < rect.maxX - EPS && z > rect.minZ + EPS && z < rect.maxZ - EPS;
}

/** World point of a run coordinate: `along` on the run axis, `depth` into the room. */
export function runPoint(run, along, depth = 0) {
    const across = run.plane + run.normal * depth;
    return run.axis === "x" ? { x: along, z: across } : { x: across, z: along };
}

/** Door whose passage touches the wall plane of `run` and overlaps [a, b] along it. */
function doorAt(doors, axis, plane, a, b) {
    for (const door of doors) {
        const rect = door.rect;
        if (!rect) continue;
        if (axis === "x") {
            if (door.axis !== "x") continue;
            if (plane < rect.minZ - EPS || plane > rect.maxZ + EPS) continue;
            if (rect.maxX <= a + EPS || rect.minX >= b - EPS) continue;
        } else {
            if (door.axis !== "z") continue;
            if (plane < rect.minX - EPS || plane > rect.maxX + EPS) continue;
            if (rect.maxZ <= a + EPS || rect.minZ >= b - EPS) continue;
        }
        return door;
    }
    return null;
}

/**
 * Wall runs of every room.
 * @param {object[]} rooms   WorldData rooms (rects, index, floorY, ceilingY, hullSides?)
 * @param {object[]} doors   WorldData doors (rect, axis, height, kind)
 * @param {object} walkGrid  WorldData walkGrid (cellSize, origin, cols, rows, cells, roomIndex)
 * @returns {WallRun[]}
 */
export function computeWallRuns(rooms, doors, walkGrid) {
    const runs = [];
    if (!walkGrid?.cells || !Array.isArray(rooms)) return runs;
    const step = walkGrid.cellSize;
    const roomByCode = new Map(rooms.map((room) => [room.index + 1, room]));
    for (const room of rooms) {
        const code = room.index + 1;
        const rects = room.rects?.length ? room.rects : [room.bounds];
        const ceilingY = room.ceilingY;
        const floorY = room.floorY ?? 0;
        for (const rect of rects) {
            for (const side of Object.keys(SIDES)) {
                const { axis, normal } = SIDES[side];
                const plane = side === "north" ? rect.minZ : side === "south" ? rect.maxZ : side === "west" ? rect.minX : rect.maxX;
                const lo = axis === "x" ? rect.minX : rect.minZ;
                const hi = axis === "x" ? rect.maxX : rect.maxZ;
                const outside = plane - normal * step * 0.5;
                // Classify every half-metre cell along the side.
                const samples = [];
                for (let s = lo; s < hi - EPS; s += step) {
                    const t = Math.min(hi, s + step);
                    const mid = (s + t) / 2;
                    const x = axis === "x" ? mid : outside;
                    const z = axis === "x" ? outside : mid;
                    const k = cellIndex(walkGrid, x, z);
                    let kind = "solid";
                    let other = null;
                    if (k >= 0 && walkGrid.cells[k] !== 0) {
                        const owner = walkGrid.roomIndex?.[k] ?? 0;
                        if (owner === code && rects.some((r) => r !== rect && insideRect(r, x, z))) kind = "interior";
                        else {
                            kind = "opening";
                            other = owner && owner !== code ? roomByCode.get(owner) ?? null : null;
                        }
                    }
                    samples.push({ a: s, b: t, kind, other });
                }
                // Group into runs (interior edges split them) with merged openings.
                let current = null;
                const flush = () => {
                    if (current && current.b - current.a > EPS) runs.push(current);
                    current = null;
                };
                for (const sample of samples) {
                    if (sample.kind === "interior") {
                        flush();
                        continue;
                    }
                    if (!current) {
                        current = {
                            index: 0,
                            roomId: room.id,
                            roomIndex: room.index,
                            side,
                            axis,
                            a: sample.a,
                            b: sample.b,
                            plane,
                            normal,
                            floorY,
                            ceilingY,
                            openings: [],
                            exterior: false,
                            hull: Array.isArray(room.hullSides) && room.hullSides.includes(side),
                        };
                    }
                    current.b = sample.b;
                    if (sample.kind === "opening") {
                        const last = current.openings[current.openings.length - 1];
                        if (last && Math.abs(last.b - sample.a) < EPS && last._other === sample.other) last.b = sample.b;
                        else current.openings.push({ a: sample.a, b: sample.b, top: 0, doorId: null, kind: null, _other: sample.other });
                    }
                }
                flush();
            }
        }
    }
    // Opening tops, exterior flags, final indices.
    runs.forEach((run, index) => {
        run.index = index;
        for (const opening of run.openings) {
            const door = doorAt(doors ?? [], run.axis, run.plane, opening.a, opening.b);
            if (door) {
                opening.top = Math.min(run.ceilingY, door.height ?? run.ceilingY);
                opening.doorId = door.id;
                opening.kind = door.kind ?? null;
            } else {
                const otherCeiling = opening._other?.ceilingY ?? run.ceilingY;
                opening.top = Math.min(run.ceilingY, otherCeiling);
            }
            delete opening._other;
        }
        let empty = 0;
        let total = 0;
        const behind = run.plane - run.normal * EXTERIOR_PROBE;
        for (let s = run.a + step / 2; s < run.b; s += step) {
            const x = run.axis === "x" ? s : behind;
            const z = run.axis === "x" ? behind : s;
            const k = cellIndex(walkGrid, x, z);
            total += 1;
            if (k < 0 || walkGrid.cells[k] === 0) empty += 1;
        }
        run.exterior = total > 0 && empty / total >= EXTERIOR_SHARE;
    });
    return runs;
}

/**
 * Solid stretches of a run: [a, b] minus the openings grown by `margin`.
 * @param {WallRun} run
 * @param {number} [margin]
 * @returns {Array<[number, number]>}
 */
export function solidSpans(run, margin = 0) {
    const spans = [];
    let cursor = run.a;
    const openings = run.openings.slice().sort((p, q) => p.a - q.a);
    for (const opening of openings) {
        const lo = opening.a - margin;
        if (lo > cursor + EPS) spans.push([cursor, lo]);
        cursor = Math.max(cursor, opening.b + margin);
    }
    if (run.b > cursor + EPS) spans.push([cursor, run.b]);
    return spans;
}
