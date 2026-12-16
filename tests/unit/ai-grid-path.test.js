// [C] ai/grid-path.js (hotfix AI-2): local legs around props on the walk grid, the walk-grid
// locator of the NavGraph (nodeAt / floorAt / walkRay) and the corner limit of the follower.
import { describe, expect, it } from "vitest";
import { GRID_PATH, GridPath } from "../../app/static/js/ai/grid-path.js";
import { distanceTransform } from "../../app/static/js/ai/level-adapter.js";
import { buildNavGraph } from "../../app/static/js/ai/nav-graph.js";
import { PathFollower } from "../../app/static/js/ai/path-follow.js";

const CELL = 0.5;

/** Room of w × d metres at the origin; rects [x0, z0, x1, z1, value] in metres paint cells (2 = prop, 0 = wall). */
function room(w, d, rects = []) {
    const cols = Math.round(w / CELL);
    const rows = Math.round(d / CELL);
    const cells = new Uint8Array(cols * rows).fill(1);
    rects.forEach(([x0, z0, x1, z1, value = 2]) => {
        for (let r = Math.floor(z0 / CELL); r < Math.ceil(z1 / CELL); r += 1) {
            for (let c = Math.floor(x0 / CELL); c < Math.ceil(x1 / CELL); c += 1) cells[r * cols + c] = value;
        }
    });
    const grid = { cellSize: CELL, originX: 0, originZ: 0, cols, rows, cells };
    return { grid, clearance: distanceTransform(grid) };
}

function points(planner, count) {
    return Array.from({ length: count }, (_, i) => ({ x: planner.xs[i], z: planner.zs[i] }));
}

/** Every segment of start → points keeps `r` from the props (sampled) and stays on the floor. */
function routeClear(planner, start, list, r) {
    let from = start;
    for (const to of list) {
        const length = Math.hypot(to.x - from.x, to.z - from.z);
        const steps = Math.max(1, Math.ceil(length / 0.1));
        for (let i = 0; i <= steps; i += 1) {
            const x = from.x + ((to.x - from.x) * i) / steps;
            const z = from.z + ((to.z - from.z) * i) / steps;
            const k = planner.cellOf(x, z);
            if (k < 0 || planner.grid.cells[k] !== 1) return false;
            // the ends may sit next to a prop (the body itself stands there); the way between must not
            if (i > 2 && i < steps - 2 && planner.clearance[k] < r - CELL / 2) return false;
        }
        from = to;
    }
    return true;
}

describe("GridPath", () => {
    // a shelf 1 × 6 m across the middle of a 20 × 12 m room
    const shelf = () => room(20, 12, [[9.5, 3, 10.5, 9]]);

    it("walks round a shelf to a goal 3 m away behind it", () => {
        const { grid, clearance } = shelf();
        const planner = new GridPath(grid, clearance);
        const start = { x: 8.6, z: 6.2 };
        const goal = { x: 11.4, z: 6 };
        expect(planner.lineClear(start.x, start.z, goal.x, goal.z, 0)).toBe(false);
        const count = planner.find(start.x, start.z, goal.x, goal.z, 0.41);
        expect(count).toBeGreaterThanOrEqual(2);
        const list = points(planner, count);
        expect(list[count - 1].x).toBeCloseTo(goal.x, 5);
        expect(list[count - 1].z).toBeCloseTo(goal.z, 5);
        expect(routeClear(planner, start, list, 0.41)).toBe(true);
        // round the nearer end of the shelf (z < 3 or z > 9), not through it
        expect(list.some((p) => p.z < 3 || p.z > 9)).toBe(true);
        expect(planner.partial).toBe(false);
        expect(planner.tight).toBe(false);
    });

    it("a body hugging the shelf steps onto a fitting cell first", () => {
        const { grid, clearance } = shelf();
        const planner = new GridPath(grid, clearance);
        const start = { x: 9.35, z: 6 }; // 0.15 m from the shelf face
        const count = planner.find(start.x, start.z, 10.7, 6, 0.41);
        expect(count).toBeGreaterThanOrEqual(3);
        const first = { x: planner.xs[0], z: planner.zs[0] };
        expect(first.x).toBeLessThan(9.35);
        expect(planner.fits(planner.cellOf(first.x, first.z), 0.41)).toBe(true);
        expect(planner.xs[count - 1]).toBeCloseTo(10.7, 5);
    });

    it("a clear line is one waypoint, the goal", () => {
        const { grid, clearance } = shelf();
        const planner = new GridPath(grid, clearance);
        const count = planner.find(3, 3, 6, 4.4, 0.41);
        expect(count).toBe(1);
        expect(planner.xs[0]).toBeCloseTo(6, 5);
        expect(planner.zs[0]).toBeCloseTo(4.4, 5);
    });

    it("snap never picks a cell on the far side of a shelf; openAir sees over props, not walls", () => {
        const { grid, clearance } = room(20, 12, [[9.5, 0, 10.5, 12], [15, 0, 15.5, 12, 0]]);
        const planner = new GridPath(grid, clearance);
        const cell = planner.snap(9.3, 6, 0.6);
        expect(cell).toBeGreaterThanOrEqual(0);
        expect(planner.cellX(cell)).toBeLessThan(9.5);
        expect(planner.openAir(8, 6, 12, 6)).toBe(true); // a shelf between: the sound passes
        expect(planner.openAir(12, 6, 17, 6)).toBe(false); // a wall between
        expect(planner.lineClear(8, 6, 12, 6, 0)).toBe(false);
    });

    it("a sealed pocket: no way; with partial the nearest reachable spot", () => {
        // the shelf closes the room from wall to wall
        const { grid, clearance } = room(20, 12, [[9.5, 0, 10.5, 12]]);
        const planner = new GridPath(grid, clearance);
        expect(planner.find(4, 6, 14, 6, 0.41)).toBe(0);
        expect(planner.stats.failed).toBe(1);
        const count = planner.find(4, 6, 14, 6, 0.41, null, true);
        expect(count).toBeGreaterThanOrEqual(1);
        expect(planner.partial).toBe(true);
        const end = { x: planner.xs[count - 1], z: planner.zs[count - 1] };
        expect(end.x).toBeLessThan(9.5); // still on the agent's side
        expect(Math.hypot(end.x - 14, end.z - 6)).toBeLessThan(Math.hypot(4 - 14, 0) - GRID_PATH.partialGain);
        // a partial result that brings nothing is no result
        expect(planner.find(8.7, 6, 14, 6, 0.41, null, true)).toBe(0);
    });

    it("a 1 m gap has no cell with the full clearance: the exact pass asks the real body", () => {
        // two props leave a gap of 2 cells (1 m) at x 9.5–10.5
        const { grid, clearance } = room(20, 12, [[9.5, 0, 10.5, 5.5], [9.5, 6.5, 10.5, 12]]);
        const planner = new GridPath(grid, clearance);
        expect(planner.find(6, 6, 14, 6, 0.41)).toBe(0);
        let asked = 0;
        const exact = {
            key: 1,
            fit: () => {
                asked += 1;
                return true; // a body of 0.82 m fits a 1 m gap
            },
            clear: (ax, az, bx, bz) => planner.lineClear(ax, az, bx, bz, 0.2),
        };
        const count = planner.find(6, 6, 14, 6, 0.41, exact);
        expect(count).toBeGreaterThanOrEqual(1);
        expect(planner.tight).toBe(true);
        expect(planner.xs[count - 1]).toBeCloseTo(14, 5);
        // the answers are kept while the key is the same: a second search asks about new cells only
        const first = asked;
        planner.find(6, 6, 14, 6, 0.41, exact);
        expect(asked).toBe(first);
        exact.key = 2;
        planner.find(6, 6, 14, 6, 0.41, exact);
        expect(asked).toBeGreaterThan(first);
        // a body that does not fit the gap stays out
        const wide = { key: 3, fit: (k) => clearance[k] >= 0.6, clear: () => false };
        expect(planner.find(6, 6, 14, 6, 0.6, wide)).toBe(0);
    });

    it("stays inside its span and allocates nothing per search", () => {
        const { grid, clearance } = room(60, 60, [[29.5, 0, 30.5, 60]]);
        const planner = new GridPath(grid, clearance);
        expect(planner.find(28, 30, 32, 30, 0.41)).toBe(0);
        // the flood is bounded by the start–goal box grown by the span, not by the 60 × 60 m room
        const span = (4 + 2 * GRID_PATH.span) * (2 * GRID_PATH.span) / (CELL * CELL);
        expect(planner.lastExpanded).toBeLessThan(span);
        const buffers = [planner.xs, planner.zs, planner._queue, planner._parent, planner._stamp];
        for (let i = 0; i < 50; i += 1) planner.find(5 + (i % 7), 20, 25, 40 - (i % 5), 0.41);
        expect([planner.xs, planner.zs, planner._queue, planner._parent, planner._stamp]).toEqual(buffers);
    });
});

describe("GridPath barriers and floods (hotfix AI-3, second pass)", () => {
    // two rooms 10 × 10 m joined by a 3 m door in a 1 m wall at x 10–11 (z 3.5–6.5)
    const twoRooms = () => room(21, 10, [[10, 0, 11, 3.5, 0], [10, 6.5, 11, 10, 0]]);
    const leaf = { minX: 10, maxX: 11, minZ: 3.5, maxZ: 6.5 }; // the locked door: its whole passage

    it("a locked leaf is a barrier: no leg crosses it, a partial leg ends in front of it", () => {
        const { grid, clearance } = twoRooms();
        const planner = new GridPath(grid, clearance);
        const start = { x: 4, z: 5 };
        const goal = { x: 16, z: 5 };
        // open door: straight through the passage
        expect(planner.find(start.x, start.z, goal.x, goal.z, 0.5)).toBeGreaterThan(0);
        expect(planner.partial).toBe(false);
        expect(planner.setBarriers([leaf])).toBeGreaterThan(0);
        expect(planner.lineClear(start.x, start.z, goal.x, goal.z, 0)).toBe(false);
        expect(planner.find(start.x, start.z, goal.x, goal.z, 0.5)).toBe(0);
        const count = planner.find(start.x, start.z, goal.x, goal.z, 0.5, null, true);
        expect(count).toBeGreaterThan(0);
        expect(planner.partial).toBe(true);
        const end = { x: planner.xs[count - 1], z: planner.zs[count - 1] };
        // in front of the leaf on the start's side, the body's radius off its box
        expect(end.x).toBeLessThanOrEqual(leaf.minX - 0.5);
        expect(end.x).toBeGreaterThan(leaf.minX - 1.6);
        for (const p of points(planner, count)) expect(p.x).toBeLessThan(leaf.minX);
        // the goal 0.4 m in front of the leaf (closer than the body's radius): the leg still gets there
        // as close as the body fits (before: the whole leg was thrown away and the boss stood)
        const near = planner.find(start.x, start.z, 9.6, 5, 1.1, null, true);
        expect(near).toBeGreaterThan(0);
        const last = { x: planner.xs[near - 1], z: planner.zs[near - 1] };
        expect(Math.hypot(last.x - 9.6, last.z - 5)).toBeLessThan(1.6);
        // the door unlocks: the way is back
        expect(planner.setBarriers([])).toBe(0);
        expect(planner.find(start.x, start.z, goal.x, goal.z, 0.5)).toBeGreaterThan(0);
        expect(planner.partial).toBe(false);
    });

    it("snap: a body inside the barrier steps out of it only when asked to (unpin)", () => {
        const { grid, clearance } = twoRooms();
        const planner = new GridPath(grid, clearance);
        planner.setBarriers([leaf]);
        // in the passage, 0.3 m inside the leaf's box on the left side
        const inside = { x: 10.3, z: 5 };
        expect(planner.snap(inside.x, inside.z, 0.5)).toBe(-1);
        const cell = planner.snap(inside.x, inside.z, 0.5, true);
        expect(cell).toBeGreaterThanOrEqual(0);
        expect(planner.cellX(cell)).toBeLessThan(leaf.minX - 0.5 + 0.26);
        expect(planner.fits(cell, 0.5)).toBe(true);
        // a goal just behind the leaf never snaps to the near side
        const behind = planner.snap(11.2, 5, 0.5);
        expect(behind).toBeGreaterThanOrEqual(0);
        expect(planner.cellX(behind)).toBeGreaterThan(leaf.maxX);
    });

    it("flood: every cell the body reaches in the range, traced on demand", () => {
        // a strip 2.5 m wide between a machine and a pillar (the S3 arena): open at both ends
        const { grid, clearance } = room(24, 16, [[6, 0, 12, 8], [14.5, 2, 16.5, 8]]);
        const planner = new GridPath(grid, clearance);
        const body = 1.125; // the shield bearer
        const start = { x: 13.25, z: 5 }; // in the strip, 3 m from either end
        const cells = planner.flood(start.x, start.z, body, 16);
        expect(cells).toBeGreaterThan(200);
        expect(planner.reached(planner.cellOf(start.x, start.z))).toBe(true);
        // the open floor below the machine is reached, the machine and the far side of the grid's range are not
        const open = planner.cellOf(8, 12);
        expect(planner.reached(open)).toBe(true);
        expect(planner.reached(planner.cellOf(8, 4))).toBe(false);
        const count = planner.traceTo(open, start.x, start.z, 8, 12);
        expect(count).toBeGreaterThanOrEqual(2);
        const list = points(planner, count);
        expect(list[count - 1].x).toBeCloseTo(8, 5);
        expect(list[count - 1].z).toBeCloseTo(12, 5);
        expect(routeClear(planner, start, list, body)).toBe(true);
        // the nearest reached cell to a point inside the machine lies beside it
        const near = planner.nearestReached(9, 4);
        expect(near).toBeGreaterThanOrEqual(0);
        expect(planner.nearestDist).toBeGreaterThan(body);
        expect(planner.nearestDist).toBeLessThan(5.5);
        expect(planner.traceTo(planner.cellOf(8, 4), start.x, start.z)).toBe(0);
        // a body too wide for the strip reaches nothing from inside it
        expect(planner.flood(start.x, start.z, 1.5, 16)).toBe(0);
        expect(planner.reached(open)).toBe(false);
        // the range bounds the flood
        expect(planner.flood(start.x, start.z, 0.4, 3)).toBeLessThanOrEqual(13 * 13);
        expect(planner.reached(planner.cellOf(22, 14))).toBe(false);
    });
});

describe("NavGraph walk-grid locator", () => {
    // 12 × 8 m room, a shelf at x 5.5–6.5 from the north wall down to z = 6: node 0 west, node 1 east
    function scene() {
        const { grid } = room(12, 8, [[5.5, 0, 6.5, 6]]);
        const graph = buildNavGraph({
            nodes: [{ x: 3, z: 2 }, { x: 7.25, z: 2 }, { x: 6, z: 7.25 }],
            edges: [{ a: 0, b: 2, width: 2 }, { a: 1, b: 2, width: 2 }],
        });
        // geodesic owner of every floor cell: flood from the node cells over free floor
        const navNode = new Int16Array(grid.cols * grid.rows).fill(-1);
        const queue = [];
        for (let v = 0; v < graph.N; v += 1) {
            const k = Math.floor(graph.z[v] / CELL) * grid.cols + Math.floor(graph.x[v] / CELL);
            navNode[k] = v;
            queue.push(k);
        }
        for (let h = 0; h < queue.length; h += 1) {
            const k = queue[h];
            if (grid.cells[k] !== 1) continue;
            const c = k % grid.cols;
            for (const o of [c > 0 ? -1 : 0, c < grid.cols - 1 ? 1 : 0, -grid.cols, grid.cols]) {
                const u = k + o;
                if (o === 0 || u < 0 || u >= navNode.length || navNode[u] >= 0) continue;
                navNode[u] = navNode[k];
                queue.push(u);
            }
        }
        return { graph, walkGrid: { ...grid, navNode } };
    }

    it("nodeAt is the node of the actor's floor cell, not the Euclidean nearest behind a shelf", () => {
        const { graph, walkGrid } = scene();
        // west of the shelf, 0.6 m from its face: node 1 (east) is nearer in a straight line than node 0
        const x = 4.9;
        const z = 2;
        expect(graph.nearestNode(x, z)).toBe(0);
        const close = { x: 5.3, z: 2.2 };
        expect(Math.hypot(close.x - 7.25, close.z - 2)).toBeLessThan(Math.hypot(close.x - 3, close.z - 2));
        expect(graph.nearestNode(close.x, close.z)).toBe(1); // behind the shelf
        expect(graph.nodeAt(close.x, close.z)).toBe(1); // no locator yet: the same
        expect(graph.floorAt(close.x, close.z)).toBe(false);
        expect(graph.setLocator(walkGrid)).toBe(true);
        expect(graph.nodeAt(close.x, close.z)).toBe(0);
        expect(graph.lastNearestDist).toBeCloseTo(Math.hypot(close.x - 3, close.z - 2), 5);
        expect(graph.floorAt(close.x, close.z)).toBe(true);
        expect(graph.floorAt(6, 2)).toBe(false); // on the shelf
        expect(graph.floorAt(-3, 2)).toBe(false); // off the grid
        expect(graph.nodeAt(-3, 2)).toBe(graph.nearestNode(-3, 2)); // falls back off the floor
    });

    it("walkRay stops in front of a prop and runs free over open floor", () => {
        const { graph, walkGrid } = scene();
        const out = { x: 0, z: 0 };
        expect(graph.walkRay(2, 2, 9, 2, out)).toBe(true); // no locator: never cut
        expect(out.x).toBe(9);
        graph.setLocator(walkGrid);
        expect(graph.walkRay(2, 2, 9, 2, out)).toBe(false);
        expect(out.x).toBeLessThan(5.5);
        expect(out.x).toBeGreaterThan(4.5);
        expect(graph.walkRay(2, 7, 9, 7, out)).toBe(true);
        expect(out.x).toBe(9);
    });
});

describe("PathFollower corner limit (routes with walk-grid legs)", () => {
    it("a waypoint at a shelf end is not passed from 1 m aside when maxCorner is small", () => {
        // route: east to the shelf end, then south behind it; the agent comes from the east side
        const xs = [0, 0, 4];
        const zs = [0, -2, -3];
        const out = { x: 0, z: 0, speedScale: 1, done: false, remaining: 0 };
        const loose = new PathFollower().setPoints(xs, zs, 3);
        loose.steer(1.03, -0.07, 5.6, 12, out);
        expect(loose.target).toBeGreaterThan(0); // the speed rule (≈ 2 m) counts the first waypoint as passed
        const tight = new PathFollower().setPoints(xs, zs, 3);
        tight.maxCorner = 0.45;
        tight.steer(1.03, -0.07, 5.6, 12, out);
        expect(tight.target).toBe(0);
        tight.steer(0.2, -0.05, 5.6, 12, out);
        expect(tight.target).toBe(1);
        // a new route starts with the speed rule again
        tight.setPoints(xs, zs, 3);
        expect(tight.maxCorner).toBe(Infinity);
    });
});
