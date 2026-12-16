// [B] v7 walk grid (02 §4.1, G14, §18.1): 1 m → 0.5 m conversion, prop
// rasterisation (value 2), chamfer clearance against brute force, nodeAtCell.
import { describe, expect, it } from "vitest";

import { createRng } from "../../app/static/js/core/rng.js";
import { CELL, createPlanGrid, isPassable, paintRect } from "../../app/static/js/world/generator/plan-grid.js";
import {
    WALK,
    assignNavNodes,
    buildWalkGrid,
    chamferUnits,
    computeClearance,
    createWalkGrid,
    rasterizePlan,
    rasterizeProps,
    reachMask,
    segmentClearance,
    walkCellCenter,
    walkIndex,
} from "../../app/static/js/world/generator/walk.js";
import { generateMatrix } from "./world-helpers.js";

const MATRIX = generateMatrix(2);
const PLANS = MATRIX.flatMap((m) => m.plans.map((p) => ({ sector: m.sector, ...p })));

/** Small synthetic plan: a 6 × 4 room, a 2 m wide corridor, everything else void. */
function tinyPlan() {
    const grid = createPlanGrid(12, 10);
    paintRect(grid, { x0: 1, z0: 1, x1: 7, z1: 5 }, CELL.ROOM);
    paintRect(grid, { x0: 3, z0: 5, x1: 5, z1: 9 }, CELL.CORRIDOR);
    for (let z = 1; z < 5; z++) for (let x = 1; x < 7; x++) grid.zone[z * grid.cols + x] = 0;
    for (let z = 5; z < 9; z++) for (let x = 3; x < 5; x++) grid.zone[z * grid.cols + x] = 1;
    return grid;
}

function bruteChamfer(cols, rows, cells, k) {
    const x = k % cols;
    const z = (k - x) / cols;
    let best = Infinity;
    // Sources: blocked cells and a virtual ring outside the grid.
    for (let zz = -1; zz <= rows; zz++) {
        for (let xx = -1; xx <= cols; xx++) {
            const outside = xx < 0 || zz < 0 || xx >= cols || zz >= rows;
            if (!outside && cells[zz * cols + xx] === WALK.FLOOR) continue;
            const dx = Math.abs(xx - x);
            const dz = Math.abs(zz - z);
            const d = 4 * Math.min(dx, dz) + 3 * (Math.max(dx, dz) - Math.min(dx, dz));
            if (d < best) best = d;
        }
    }
    return best;
}

function bruteEuclid(cols, rows, cells, k) {
    const x = k % cols;
    const z = (k - x) / cols;
    let best = Infinity;
    for (let zz = -1; zz <= rows; zz++) {
        for (let xx = -1; xx <= cols; xx++) {
            const outside = xx < 0 || zz < 0 || xx >= cols || zz >= rows;
            if (!outside && cells[zz * cols + xx] === WALK.FLOOR) continue;
            best = Math.min(best, Math.sqrt((xx - x) ** 2 + (zz - z) ** 2));
        }
    }
    return best;
}

describe("walk grid v7: conversion and rasterisation", () => {
    it("turns every 1 m plan cell into 2 × 2 walk cells with roomIndex = zone + 1", () => {
        const grid = tinyPlan();
        const walk = createWalkGrid(grid);
        rasterizePlan(walk, grid);
        expect(walk.cellSize).toBe(0.5);
        expect(walk.cols).toBe(24);
        expect(walk.rows).toBe(20);
        expect(walk.originX).toBe(grid.originX);
        for (let wz = 0; wz < walk.rows; wz++) {
            for (let wx = 0; wx < walk.cols; wx++) {
                const k = wz * walk.cols + wx;
                const pk = (wz >> 1) * grid.cols + (wx >> 1);
                expect(walk.cells[k]).toBe(isPassable(grid.cell[pk]) ? WALK.FLOOR : WALK.EMPTY);
                expect(walk.roomIndex[k]).toBe(isPassable(grid.cell[pk]) ? grid.zone[pk] + 1 : 0);
            }
        }
        // Real plans: same rule, and the floor area matches the walkable area exactly.
        for (const { sector, plan } of PLANS) {
            const { walk: w, grid: g } = plan;
            let floor = 0;
            let bad = 0;
            for (let k = 0; k < w.cells.length; k++) {
                const wx = k % w.cols;
                const wz = (k - wx) / w.cols;
                const pk = (wz >> 1) * g.cols + (wx >> 1);
                const isFloor = w.cells[k] >= 1;
                if (isFloor) floor++;
                if (isFloor !== isPassable(g.cell[pk])) bad++;
                else if (isFloor && w.roomIndex[k] !== g.zone[pk] + 1) bad++;
                else if (!isFloor && w.roomIndex[k] !== 0) bad++;
            }
            expect(bad, `S${sector}`).toBe(0);
            expect(floor / 4).toBe(plan.stats.walkableArea);
        }
    });

    it("rasterises colliding props conservatively as value 2 and never outside the floor", () => {
        const grid = tinyPlan();
        const props = [
            { collide: true, x: grid.originX + 3.1, z: grid.originZ + 2.3, w: 0.9, d: 1.2 }, // unaligned
            { collide: false, x: grid.originX + 5.5, z: grid.originZ + 3.5, w: 1, d: 1 },
            { collide: true, x: grid.originX + 6.9, z: grid.originZ + 1.5, w: 1.0, d: 0.5 }, // reaches into the wall
        ];
        const walk = buildWalkGrid(grid, props);
        const overlaps = (k, p) => {
            const c = walkCellCenter(walk, k);
            return Math.abs(c.x - p.x) < p.w / 2 + 0.25 - 1e-9 && Math.abs(c.z - p.z) < p.d / 2 + 0.25 - 1e-9;
        };
        for (let k = 0; k < walk.cells.length; k++) {
            const pk = ((k / walk.cols) >> 1) * grid.cols + ((k % walk.cols) >> 1);
            const floor = isPassable(grid.cell[pk]);
            const hit = props.some((p) => p.collide && overlaps(k, p));
            expect(walk.cells[k]).toBe(!floor ? WALK.EMPTY : hit ? WALK.BLOCKED : WALK.FLOOR);
        }
        // Real plans: plan.walk is exactly buildWalkGrid(grid, props).
        for (const { plan } of PLANS.slice(0, 6)) {
            const again = buildWalkGrid(plan.grid, plan.interior.props);
            expect(Buffer.from(again.cells.buffer).equals(Buffer.from(plan.walk.cells.buffer))).toBe(true);
            expect(Buffer.from(again.clearance.buffer).equals(Buffer.from(plan.walk.clearance.buffer))).toBe(true);
            let blocked = 0;
            for (let k = 0; k < plan.walk.cells.length; k++) if (plan.walk.cells[k] === WALK.BLOCKED) blocked++;
            expect(blocked).toBeGreaterThan(0);
        }
    });

    it("maps world points to cells and back (boundaries go to the higher cell)", () => {
        const walk = createWalkGrid(tinyPlan());
        expect(walkIndex(walk, walk.originX, walk.originZ)).toBe(0);
        expect(walkIndex(walk, walk.originX + 0.5, walk.originZ)).toBe(1);
        expect(walkIndex(walk, walk.originX + 0.49, walk.originZ + 0.5)).toBe(walk.cols);
        expect(walkIndex(walk, walk.originX - 0.01, walk.originZ)).toBe(-1);
        expect(walkIndex(walk, walk.originX + walk.cols * 0.5, walk.originZ)).toBe(-1);
        for (const k of [0, 7, 55, walk.cols * walk.rows - 1]) {
            const c = walkCellCenter(walk, k);
            expect(walkIndex(walk, c.x, c.z)).toBe(k);
        }
    });
});

describe("walk grid v7: clearance", () => {
    it("equals the brute-force chamfer 3-4 distance and stays within [0.9428, 1.0541] × Euclid", () => {
        const rng = createRng(20261215);
        for (let trial = 0; trial < 6; trial++) {
            const cols = 14 + trial * 3;
            const rows = 10 + trial * 2;
            const cells = new Uint8Array(cols * rows);
            for (let k = 0; k < cells.length; k++) {
                const r = rng.float();
                cells[k] = r < 0.12 ? WALK.EMPTY : r < 0.18 ? WALK.BLOCKED : WALK.FLOOR;
            }
            const units = chamferUnits(cols, rows, cells);
            for (let k = 0; k < cells.length; k++) {
                expect(units[k], `trial ${trial} cell ${k}`).toBe(bruteChamfer(cols, rows, cells, k));
                if (cells[k] !== WALK.FLOOR) {
                    expect(units[k]).toBe(0);
                    continue;
                }
                const e = bruteEuclid(cols, rows, cells, k);
                expect(units[k] / 3).toBeGreaterThanOrEqual(0.9428 * e - 1e-6);
                expect(units[k] / 3).toBeLessThanOrEqual(1.0541 * e + 1e-6);
            }
        }
    });

    it("stores clearance in metres (units × 0.5 / 3) with the documented thresholds", () => {
        const walk = buildWalkGrid(tinyPlan(), []);
        // 2 m corridor = 4 walk cells: 0.5, 1.0, 1.0, 0.5 across.
        const z = walk.originZ + 7.25;
        const across = [3.25, 3.75, 4.25, 4.75].map((x) => walk.clearance[walkIndex(walk, walk.originX + x, z)]);
        expect(across.map((c) => Math.round(c * 1000) / 1000)).toEqual([0.5, 1, 1, 0.5]);
        const inside = walkIndex(walk, walk.originX + 4, walk.originZ + 3);
        // 0.68 needs two free cells to the nearest blocked one, 1.5 three.
        expect(reachMask(walk, inside, 0.68)[walkIndex(walk, walk.originX + 4, walk.originZ + 7.5)]).toBe(1);
        expect(reachMask(walk, inside, 0.68)[walkIndex(walk, walk.originX + 4, walk.originZ + 8.75)]).toBe(0); // dead end row
        expect(reachMask(walk, inside, 1.5)[walkIndex(walk, walk.originX + 4, walk.originZ + 7.5)]).toBe(0);
        expect(reachMask(walk, inside, 0.45)[walkIndex(walk, walk.originX + 3.25, walk.originZ + 8.75)]).toBe(1);
        expect(segmentClearance(walk, walk.originX + 4, walk.originZ + 5.5, walk.originX + 4, walk.originZ + 8.25)).toBeCloseTo(1, 6);
        expect(segmentClearance(walk, walk.originX + 2, walk.originZ + 3, walk.originX + 9, walk.originZ + 3)).toBe(0);
        // Recomputing is idempotent.
        const before = walk.clearance.slice();
        computeClearance(walk);
        expect(walk.clearance).toEqual(before);
    });
});

describe("walk grid v7: nodeAtCell (walk.navNode)", () => {
    it("assigns every reachable floor cell a node reachable through floor cells", () => {
        for (const { sector, seed, plan } of PLANS) {
            const { walk, nav } = plan;
            const { cols, cells, navNode } = walk;
            const size = cells.length;
            // Connected components of floor cells (value 1), 4-neighbourhood.
            const comp = new Int32Array(size).fill(-1);
            let label = 0;
            const stack = [];
            for (let s = 0; s < size; s++) {
                if (cells[s] !== WALK.FLOOR || comp[s] >= 0) continue;
                comp[s] = label;
                stack.push(s);
                while (stack.length) {
                    const k = stack.pop();
                    const x = k % cols;
                    for (const n of [x > 0 ? k - 1 : -1, x < cols - 1 ? k + 1 : -1, k - cols, k + cols]) {
                        if (n < 0 || n >= size || comp[n] >= 0 || cells[n] !== WALK.FLOOR) continue;
                        comp[n] = label;
                        stack.push(n);
                    }
                }
                label++;
            }
            const start = plan.features.playerStart;
            const reach = reachMask(walk, walkIndex(walk, start.x, start.z), 0.45);
            const nodeComp = nav.nodes.map((n) => comp[walkIndex(walk, n.x, n.z)]);
            let checked = 0;
            const bad = [];
            for (let k = 0; k < size; k++) {
                if (cells[k] !== WALK.FLOOR) continue;
                const v = navNode[k];
                if (reach[k] && v < 0) bad.push(`cell ${k} without node`);
                if (v < 0) continue;
                if (nodeComp[v] !== comp[k]) bad.push(`cell ${k} → ${nav.nodes[v].id} in another component`);
                checked++;
            }
            expect(bad.slice(0, 5), `S${sector} seed ${seed}`).toEqual([]);
            expect(checked).toBeGreaterThan(1000);
        }
    });

    it("prefers the geodesically nearest node (multi-source BFS)", () => {
        const grid = tinyPlan();
        const walk = buildWalkGrid(grid, []);
        const nodes = [
            { index: 0, x: grid.originX + 2, z: grid.originZ + 2 },
            { index: 1, x: grid.originX + 4, z: grid.originZ + 8.5 },
        ];
        assignNavNodes(walk, nodes);
        expect(walk.navNode[walkIndex(walk, grid.originX + 6.5, grid.originZ + 1.5)]).toBe(0);
        expect(walk.navNode[walkIndex(walk, grid.originX + 3.25, grid.originZ + 7)]).toBe(1);
        expect(walk.navNode[walkIndex(walk, grid.originX + 9, grid.originZ + 2)]).toBe(-1); // void
    });
});
