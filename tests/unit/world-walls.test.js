// [B] v7 walls (02 §4.2, G16, §13; replaces station-segment.test.js after F2):
// greedy wall rectangles cover exactly the wall cells, and moveCircle never
// passes a straight wall, a corner or a door jamb, but passes door openings.
import { beforeAll, describe, expect, it } from "vitest";

import { GAME_CONFIG } from "../../app/static/js/config.js";
import { isPassable } from "../../app/static/js/world/generator/plan-grid.js";
import { wallMask, wallRects } from "../../app/static/js/world/generator/walls.js";
import { createGridCollision } from "../../app/static/js/world/collision-world.js";
import { box, generateMatrix, lcg, syntheticWorld, worldFor } from "./world-helpers.js";

const R = GAME_CONFIG.player.radius;
const MATRIX = generateMatrix(2, (sector, k) => 4242 + 97 * k + sector * 13);

/**
 * Room 16 × 12 m with a partition at x ∈ [−0.5, 0.5] holding a 2 m opening (z ∈ [−3, −1])
 * and a 4 m opening (z ∈ [1, 5]); two pillars in the east part touch only at (5, −3.5).
 */
function partitionWorld() {
    const walls = [
        box("north", "wall", -8, 8, -6, -5),
        box("south", "wall", -8, 8, 5, 6),
        box("west", "wall", -8, -7, -5, 5),
        box("east", "wall", 7, 8, -5, 5),
        box("p1", "wall", -0.5, 0.5, -5, -3),
        box("p2", "wall", -0.5, 0.5, -1, 1),
        box("pillar-a", "wall", 4, 5, -4.5, -3.5),
        box("pillar-b", "wall", 5, 6, -3.5, -2.5),
    ];
    const source = syntheticWorld({ originX: -8, originZ: -6, width: 16, depth: 12, walls, roomOf: (x) => (x < 0 ? 0 : 1), roomCount: 2 });
    return createGridCollision(source);
}

describe("wall rectangles (G16)", () => {
    it("greedy merging covers exactly the wall cells with disjoint rectangles", () => {
        for (const { sector, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                const { grid } = plan;
                const mask = wallMask(grid);
                const seen = new Uint8Array(grid.cols * grid.rows);
                const bad = [];
                for (const r of wallRects(grid)) {
                    for (let z = r.z0; z < r.z1; z++) {
                        for (let x = r.x0; x < r.x1; x++) {
                            const k = z * grid.cols + x;
                            if (mask[k] !== 1) bad.push(`not a wall cell (${x}, ${z})`);
                            if (seen[k]) bad.push(`overlap (${x}, ${z})`);
                            seen[k] = 1;
                        }
                    }
                }
                for (let k = 0; k < mask.length; k++) if (mask[k] !== seen[k]) bad.push(`uncovered ${k}`);
                expect(bad.slice(0, 5), `S${sector} seed ${seed}`).toEqual([]);
            }
        }
    });

    it("every wall cell is solid and borders a walkable cell; walkable cells are never inside a wall", () => {
        for (const { sector, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                const { grid } = plan;
                const mask = wallMask(grid);
                const bad = [];
                for (let z = 0; z < grid.rows; z++) {
                    for (let x = 0; x < grid.cols; x++) {
                        const k = z * grid.cols + x;
                        if (isPassable(grid.cell[k]) && mask[k]) bad.push(`floor wall (${x}, ${z})`);
                        if (!mask[k]) continue;
                        let touches = false;
                        for (let dz = -1; dz <= 1; dz++) {
                            for (let dx = -1; dx <= 1; dx++) {
                                const xx = x + dx;
                                const zz = z + dz;
                                if (xx >= 0 && zz >= 0 && xx < grid.cols && zz < grid.rows && isPassable(grid.cell[zz * grid.cols + xx])) touches = true;
                            }
                        }
                        if (!touches) bad.push(`isolated (${x}, ${z})`);
                    }
                }
                expect(bad.slice(0, 5), `S${sector} seed ${seed}`).toEqual([]);
                // The hull ring is always empty or wall, never floor.
                for (let x = 0; x < grid.cols; x++) {
                    expect(isPassable(grid.cell[x])).toBe(false);
                    expect(isPassable(grid.cell[(grid.rows - 1) * grid.cols + x])).toBe(false);
                }
                const walls = plan.colliders.filter((c) => c.type === "wall");
                expect(walls).toHaveLength(plan.stats.wallBoxes);
                for (const c of walls) {
                    expect(c.blocksSight).toBe(true);
                    expect(c.top).toBeGreaterThanOrEqual(3.0 + 0.3 - 1e-9);
                }
            }
        }
    });
});

describe("moveCircle against walls (hand-made partition)", () => {
    const collision = partitionWorld();
    const out = { x: 0, z: 0 };

    it("does not pass a straight wall, even with big steps or at a grazing angle", () => {
        for (const [dx, dz] of [[6, 0], [30, 0], [6, 0.4], [6, -0.4], [1.5, 0], [3, 0.05]]) {
            collision.moveCircle(-3, 0, dx, dz, R, out);
            expect(out.x, `${dx}, ${dz}`).toBeLessThanOrEqual(-0.5 - R + 1e-9);
        }
        collision.moveCircle(3, 0, -6, 0, R, out);
        expect(out.x).toBeGreaterThanOrEqual(0.5 + R - 1e-9);
        collision.moveCircle(-3, -4, 0, -5, R, out);
        expect(out.z).toBeGreaterThanOrEqual(-5 + R - 1e-9);
        collision.moveCircle(-3, -4, 0.3, -40, R, out);
        expect(out.z).toBeGreaterThanOrEqual(-5 + R - 1e-9);
    });

    it("does not pass a corner (inner room corner or two boxes touching at a corner)", () => {
        collision.moveCircle(-5, -3, -4, -4, R, out);
        expect(out.x).toBeGreaterThanOrEqual(-7 + R - 1e-9);
        expect(out.z).toBeGreaterThanOrEqual(-5 + R - 1e-9);
        collision.moveCircle(4.2, -2.7, 1.6, -1.6, R, out);
        expect(out.x > 5 && out.z < -3.5, `${out.x}, ${out.z}`).toBe(false);
        collision.moveCircle(5.8, -4.3, -1.6, 1.6, R, out);
        expect(out.x < 5 && out.z > -3.5, `${out.x}, ${out.z}`).toBe(false);
        collision.moveCircle(4.2, -2.7, 0.9, -0.9, R, out); // a short step does not squeeze in either
        expect(out.x > 5 && out.z < -3.5).toBe(false);
    });

    it("does not pass a door jamb next to an opening", () => {
        // The circle stops at the jamb corner: centre distance to the corner = r.
        for (const [z, corner] of [[1.4, 1], [-2.6, -3], [-1.4, -1]]) {
            collision.moveCircle(-3, z, 6, 0, R, out);
            const stop = -0.5 - Math.sqrt(R * R - (z - corner) ** 2);
            expect(out.x, `z ${z}`).toBeLessThanOrEqual(stop + 1e-9);
            expect(out.x, `z ${z}`).toBeGreaterThan(stop - GAME_CONFIG.world.collisionSubstep);
        }
    });

    it("passes a 2 m opening with r 0.45 and a 4 m opening with r 1.5, but not a 2 m opening with r 1.15", () => {
        collision.moveCircle(-3, -2, 6, 0, R, out);
        expect(out.x).toBeCloseTo(3, 9);
        collision.moveCircle(-4, 3, 8, 0, 1.5, out);
        expect(out.x).toBeCloseTo(4, 9);
        collision.moveCircle(-3, -2, 6, 0, 1.15, out); // boss size: stuck between both jamb corners
        expect(out.x).toBeLessThanOrEqual(-0.5 - Math.sqrt(1.15 * 1.15 - 1) + 1e-9);
    });
});

describe("moveCircle against walls (v7 worlds)", () => {
    const worlds = [];
    beforeAll(async () => {
        for (const [sector, seed] of [[1, 3], [5, 8], [9, 21]]) worlds.push({ sector, ...(await worldFor(sector, seed)) });
    });

    it("walks through every door and portal (r 0.45, blast doors r 1.5) and back", () => {
        for (const { sector, world } of worlds) {
            let passed = 0;
            for (const door of world.doors) {
                const r = door.variant === "blast" ? 1.5 : R;
                const n = door.axis === "x" ? { x: 0, z: 1 } : { x: 1, z: 0 };
                const depth = door.axis === "x" ? door.rect.maxZ - door.rect.minZ : door.rect.maxX - door.rect.minX;
                const reach = depth / 2 + 0.5;
                const a = { x: door.x - n.x * reach, z: door.z - n.z * reach };
                const b = { x: door.x + n.x * reach, z: door.z + n.z * reach };
                const there = world.collision.moveCircle(a.x, a.z, b.x - a.x, b.z - a.z, r, { x: 0, z: 0 });
                expect(Math.hypot(there.x - b.x, there.z - b.z), `S${sector} ${door.id} ${door.variant}`).toBeLessThan(1e-6);
                const back = world.collision.moveCircle(b.x, b.z, a.x - b.x, a.z - b.z, r, { x: 0, z: 0 });
                expect(Math.hypot(back.x - a.x, back.z - a.z), `S${sector} ${door.id} back`).toBeLessThan(1e-6);
                passed++;
            }
            expect(passed).toBe(world.doors.length);
        }
    });

    it("never tunnels: random big steps always end on the floor and outside every collider", () => {
        for (const { sector, world } of worlds) {
            const random = lcg(sector * 101);
            const { collision, walkGrid } = world;
            const out = { x: 0, z: 0 };
            let p = { x: world.playerStart.x, z: world.playerStart.z };
            for (let step = 0; step < 4000; step++) {
                const r = step % 5 === 0 ? 1.15 : R;
                if (collision.isBlocked(p.x, p.z, r)) {
                    const s = world.spawnPoints[step % world.spawnPoints.length];
                    p = { x: s.x, z: s.z };
                    continue;
                }
                collision.moveCircle(p.x, p.z, (random() - 0.5) * 5, (random() - 0.5) * 5, r, out);
                const k = Math.floor((out.z - walkGrid.originZ) / 0.5) * walkGrid.cols + Math.floor((out.x - walkGrid.originX) / 0.5);
                expect(walkGrid.cells[k], `S${sector} step ${step}`).not.toBe(0);
                expect(collision.isBlocked(out.x, out.z, r - 1e-6), `S${sector} step ${step}`).toBe(false);
                p = { x: out.x, z: out.z };
            }
        }
    });
});
