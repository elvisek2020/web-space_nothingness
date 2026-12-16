// [B] v7 world integrity (02 §18.1, replaces floor-walk.test.js for v7):
// no holes (every point on the floor), no leaks (0.3 m outside the floor is a
// collider or out of bounds), doors passable with r = 0.45, contract points
// free, walls exactly cover the wall cells. 9 sectors × 5 seeds.
import { describe, expect, it } from "vitest";

import { isPassable } from "../../app/static/js/world/generator/plan-grid.js";
import { wallMask } from "../../app/static/js/world/generator/walls.js";
import { reachMask } from "../../app/static/js/world/generator/walk.js";
import { doorSide } from "../../app/static/js/world/generator/features.js";
import { findOpenBoundaries } from "../../app/static/js/world/generator/validate.js";
import { slotSidesClear } from "../../app/static/js/world/generator/openings.js";
import { CELL, createPlanGrid, paintRect } from "../../app/static/js/world/generator/plan-grid.js";
import { checkShellSealed } from "../../app/static/js/world/integrity.js";
import { FIXED_TEST_SEED } from "../../app/static/js/config/core.js";
import { GAME_CONFIG } from "../../app/static/js/config.js";
import { circleHitsBox, generateMatrix, pointInBox, walkCell, worldFor } from "./world-helpers.js";

const MATRIX = generateMatrix(5);
const ALL = MATRIX.flatMap((m) => m.plans.map((p) => ({ sector: m.sector, ...p })));
const tagOf = (sector, seed) => `S${sector} seed ${seed}`;

function planCellOf(grid, x, z) {
    const cx = Math.floor(x - grid.originX);
    const cz = Math.floor(z - grid.originZ);
    if (cx < 0 || cz < 0 || cx >= grid.cols || cz >= grid.rows) return -1;
    return cz * grid.cols + cx;
}

/** Every point the game uses for placement (contract 05 §4.1 rule 4 + B1 extras). */
function placementPoints(plan) {
    const f = plan.features;
    const out = [{ what: "playerStart", ...f.playerStart, r: 0.55 }];
    for (const z of plan.rooms) {
        out.push({ what: `${z.id} anchor`, ...z.anchor, r: 0.45 });
        z.patrolPoints.forEach((p, i) => out.push({ what: `${z.id} patrol ${i}`, ...p, r: 0.45 }));
    }
    plan.spawn.points.forEach((p, i) => out.push({ what: `spawn ${i}`, ...p, r: 0.45 }));
    for (const key of ["pickupSlots", "ammoSlots", "barrelSlots"]) f[key].forEach((p, i) => out.push({ what: `${key} ${i}`, ...p, r: 0.45 }));
    for (const key of ["weaponSlot", "turretKitSlot", "oxygenPickupSlot", "escape"]) if (f[key]) out.push({ what: key, ...f[key], r: 0.45 });
    f.survivors.forEach((p, i) => out.push({ what: `survivor ${i}`, ...p, r: 0.45 }));
    out.push({ what: "arena centre", ...f.arena.center, r: 0.45 });
    if (f.oxygenZone) out.push({ what: "oxygen centre", x: f.oxygenZone.centerX, z: f.oxygenZone.centerZ, r: 0.45 });
    return out;
}

describe("world integrity v7: holes and leaks", () => {
    it("has no holes: nodes, anchors, slots, spawns, interaction points and ceiling anchors are on the floor", () => {
        for (const { sector, seed, plan } of ALL) {
            const f = plan.features;
            const pts = [
                ...placementPoints(plan),
                ...plan.nav.nodes.map((n) => ({ what: n.id, x: n.x, z: n.z })),
                ...plan.ceilingAnchors.map((a, i) => ({ what: `ceiling anchor ${i}`, x: a.x, z: a.z })),
                ...plan.interior.cover.map((c, i) => ({ what: `cover ${i}`, x: c.x, z: c.z })),
                ...plan.interior.grates.map((g) => ({ what: `grate ${g.id}`, x: g.x, z: g.z })),
            ];
            if (f.objective) pts.push({ what: "terminal reach", ...f.objective.interact });
            if (f.airlock) pts.push({ what: "airlock reach", ...f.airlock.interact }, { what: "airlock panel", ...f.airlock.panel });
            const holes = [];
            for (const p of pts) {
                const k = walkCell(plan.walk, p.x, p.z);
                const pk = planCellOf(plan.grid, p.x, p.z);
                if (k < 0 || plan.walk.cells[k] < 1 || pk < 0 || !isPassable(plan.grid.cell[pk])) holes.push(p.what);
            }
            expect(holes, tagOf(sector, seed)).toEqual([]);
        }
    });

    it("has no leaks: every point 0.3 m outside the floor is inside a wall collider or out of bounds", () => {
        for (const { sector, seed, plan } of ALL) {
            const { walk, grid } = plan;
            const walls = plan.colliders.filter((c) => c.type === "wall");
            const minX = grid.originX + 1;
            const maxX = grid.originX + grid.cols - 1;
            const minZ = grid.originZ + 1;
            const maxZ = grid.originZ + grid.rows - 1;
            const leaks = [];
            for (let k = 0; k < walk.cells.length; k++) {
                if (walk.cells[k] < 1) continue;
                const wx = k % walk.cols;
                const wz = (k - wx) / walk.cols;
                const cx = walk.originX + (wx + 0.5) * 0.5;
                const cz = walk.originZ + (wz + 0.5) * 0.5;
                const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
                for (const [dx, dz] of dirs) {
                    const nx = wx + dx;
                    const nz = wz + dz;
                    const outside = nx < 0 || nz < 0 || nx >= walk.cols || nz >= walk.rows;
                    if (!outside && walk.cells[nz * walk.cols + nx] >= 1) continue;
                    const px = cx + dx * (0.25 + 0.3);
                    const pz = cz + dz * (0.25 + 0.3);
                    const out = px < minX || px > maxX || pz < minZ || pz > maxZ;
                    if (out) continue;
                    if (!walls.some((c) => pointInBox(px, pz, c))) leaks.push(`${px},${pz}`);
                }
            }
            expect(leaks.slice(0, 5), tagOf(sector, seed)).toEqual([]);
        }
    });

    it("merged wall boxes cover exactly the wall cells and never a passable cell", () => {
        for (const { sector, seed, plan } of ALL) {
            const { grid } = plan;
            const mask = wallMask(grid);
            const cover = new Uint8Array(grid.cols * grid.rows);
            const walls = plan.colliders.filter((c) => c.type === "wall");
            expect(walls.length).toBe(plan.stats.wallBoxes);
            expect(walls.length).toBeLessThanOrEqual(260);
            for (const c of walls) {
                expect(c.blocksSight).toBe(true);
                expect(c.top).toBeGreaterThanOrEqual(3.3);
                for (let z = Math.round(c.minZ - grid.originZ); z < Math.round(c.maxZ - grid.originZ); z++) {
                    for (let x = Math.round(c.minX - grid.originX); x < Math.round(c.maxX - grid.originX); x++) {
                        const k = z * grid.cols + x;
                        expect(cover[k], `${tagOf(sector, seed)} ${c.id} overlaps`).toBe(0);
                        cover[k] = 1;
                        expect(isPassable(grid.cell[k])).toBe(false);
                    }
                }
            }
            let diff = 0;
            for (let k = 0; k < mask.length; k++) if (mask[k] !== cover[k]) diff++;
            expect(diff, tagOf(sector, seed)).toBe(0);
        }
    });
});

describe("world integrity v7: passability", () => {
    it("every door is passable with radius 0.45 straight through the opening", () => {
        for (const { sector, seed, plan } of ALL) {
            const blocked = [];
            for (const d of plan.doors) {
                const za = plan.rooms[d.a];
                const side = doorSide(d.rect, za.rect);
                expect(side, `${tagOf(sector, seed)} ${d.id}`).toBeTruthy();
                const nx = side === "east" ? 1 : side === "west" ? -1 : 0;
                const nz = side === "south" ? 1 : side === "north" ? -1 : 0;
                const depth = nx !== 0 ? d.rect.x1 - d.rect.x0 : d.rect.z1 - d.rect.z0;
                const reach = depth / 2 + 1;
                for (let t = -reach; t <= reach + 1e-9; t += 0.1) {
                    const x = d.x + nx * t;
                    const z = d.z + nz * t;
                    const hit = plan.colliders.find((c) => circleHitsBox(x, z, 0.45, c));
                    if (hit) {
                        blocked.push(`${d.id} (${d.variant}) at ${t.toFixed(1)} by ${hit.id}`);
                        break;
                    }
                }
            }
            expect(blocked, tagOf(sector, seed)).toEqual([]);
        }
    });

    it("contract points are free with radius 0.45 (player start 0.55) and reachable from the start", () => {
        for (const { sector, seed, plan } of ALL) {
            const s = plan.features.playerStart;
            const reach = reachMask(plan.walk, walkCell(plan.walk, s.x, s.z), 0.45);
            const bad = [];
            for (const p of placementPoints(plan)) {
                const hit = plan.colliders.find((c) => circleHitsBox(p.x, p.z, p.r, c));
                if (hit) bad.push(`${p.what} in ${hit.id}`);
                if (!reach[walkCell(plan.walk, p.x, p.z)]) bad.push(`${p.what} unreachable`);
            }
            expect(bad.slice(0, 8), tagOf(sector, seed)).toEqual([]);
        }
    });

    it("props stay inside their zone, out of door openings and out of the free room centre", () => {
        for (const { sector, seed, plan } of ALL) {
            const { grid } = plan;
            const bad = [];
            const doorBoxes = plan.doors.map((d) => ({
                minX: grid.originX + d.rect.x0,
                maxX: grid.originX + d.rect.x1,
                minZ: grid.originZ + d.rect.z0,
                maxZ: grid.originZ + d.rect.z1,
                id: d.id,
            }));
            const overlap = (a, b) => a.minX < b.maxX - 1e-9 && b.minX < a.maxX - 1e-9 && a.minZ < b.maxZ - 1e-9 && b.minZ < a.maxZ - 1e-9;
            let colliding = 0;
            for (const p of plan.interior.props) {
                const box = { minX: p.x - p.w / 2, maxX: p.x + p.w / 2, minZ: p.z - p.d / 2, maxZ: p.z + p.d / 2 };
                const z = plan.rooms[p.roomIndex];
                const zone = { minX: grid.originX + z.rect.x0, maxX: grid.originX + z.rect.x1, minZ: grid.originZ + z.rect.z0, maxZ: grid.originZ + z.rect.z1 };
                if (box.minX < zone.minX - 1e-9 || box.maxX > zone.maxX + 1e-9 || box.minZ < zone.minZ - 1e-9 || box.maxZ > zone.maxZ + 1e-9) bad.push(`prop-${p.index} outside ${z.id}`);
                if (!p.collide) continue;
                colliding++;
                // Tall props block sight (h ≥ 1.6), except see-through ones (broken glass tank).
                if (p.h < 1.6) expect(p.blocksSight).toBe(false);
                else if (!p.blocksSight) expect(p.kind === "machine" && p.variant === 4).toBe(true);
                for (const d of doorBoxes) if (overlap(box, d)) bad.push(`prop-${p.index} in ${d.id}`);
                if (z.zone === "room") {
                    const half = (p.roomIndex === plan.bossRoom ? 6 : 2.4) / 2;
                    const c = { x: grid.originX + (z.rect.x0 + z.rect.x1) / 2, z: grid.originZ + (z.rect.z0 + z.rect.z1) / 2 };
                    if (overlap(box, { minX: c.x - half, maxX: c.x + half, minZ: c.z - half, maxZ: c.z + half })) bad.push(`prop-${p.index} (${p.kind}) in the centre of ${z.id}`);
                } else if (z.type === "corridor") {
                    bad.push(`prop-${p.index} collides in side corridor ${z.id}`);
                }
            }
            expect(colliding).toBe(plan.stats.propColliders);
            expect(colliding).toBeLessThanOrEqual(500);
            expect(bad.slice(0, 8), tagOf(sector, seed)).toEqual([]);
        }
    });

    it("keeps 4 m in front of the player start free and windows on hull walls only", () => {
        for (const { sector, seed, plan } of ALL) {
            const s = plan.features.playerStart;
            const fwd = { x: -Math.round(Math.sin(s.yaw)), z: -Math.round(Math.cos(s.yaw)) };
            for (let t = 0; t <= 4; t += 0.25) {
                const hit = plan.colliders.find((c) => circleHitsBox(s.x + fwd.x * t, s.z + fwd.z * t, 0.55, c));
                expect(hit?.id ?? null, `${tagOf(sector, seed)} at ${t} m`).toBe(null);
            }
            for (const w of plan.interior.windows) {
                const zone = plan.rooms[w.roomIndex];
                expect(zone.hullSides).toContain(w.side);
                expect(zone.tags).toContain("window");
                expect(w.top).toBeGreaterThan(w.sill);
            }
        }
    });
});

// VIS-10: S6 (test seed) had a junction three cells deep next to a two-cell shaft; the deep
// passage of door-5 ran along the junction's extra row, so the cell edge at x = 16,
// z 26–27 had no wall cell, no mesh and no collider (stars through the gap, walk past
// the closed hatch door-59). The generator now rejects such door slots (openings.js
// slotSidesClear) and V17 / checkShellSealed catch any open edge.
describe("world integrity v7: sealed shell (VIS-10)", () => {
    const testSeed = (sector) => FIXED_TEST_SEED + sector - 1;

    it("slotSidesClear rejects a passage that runs along another zone", () => {
        const grid = createPlanGrid(16, 14);
        const room = { x0: 4, z0: 8, x1: 12, z1: 12 };
        paintRect(grid, room, CELL.ROOM);
        paintRect(grid, { x0: 2, z0: 3, x1: 14, z1: 5 }, CELL.SHAFT); // corridor 2 cells above the passage
        const slot = { side: "north", start: 7, width: 2, depth: 4, zone: 0, type: CELL.SHAFT };
        expect(slotSidesClear(grid, room, slot)).toBe(true);
        paintRect(grid, { x0: 2, z0: 5, x1: 7, z1: 6 }, CELL.CORRIDOR); // a wider junction row beside the passage
        expect(slotSidesClear(grid, room, slot)).toBe(false);
        expect(slotSidesClear(grid, room, { ...slot, start: 9 })).toBe(true);
    });

    it("findOpenBoundaries reports an edge between a passage and a foreign zone, not the passage ends", () => {
        const grid = createPlanGrid(12, 10);
        const rooms = [
            { index: 0, rect: { x0: 2, z0: 6, x1: 10, z1: 9 }, doorIds: [0] },
            { index: 1, rect: { x0: 2, z0: 1, x1: 10, z1: 3 }, doorIds: [0] },
            { index: 2, rect: { x0: 1, z0: 3, x1: 4, z1: 5 }, doorIds: [] },
        ];
        const fill = (zoneIndex, type) => {
            const r = rooms[zoneIndex].rect;
            paintRect(grid, r, type);
            for (let z = r.z0; z < r.z1; z++) for (let x = r.x0; x < r.x1; x++) grid.zone[z * grid.cols + x] = zoneIndex;
        };
        fill(0, CELL.ROOM);
        fill(1, CELL.CORRIDOR);
        const door = { index: 0, a: 0, b: 1, axis: "x", rect: { x0: 5, z0: 3, x1: 7, z1: 6 } };
        paintRect(grid, door.rect, CELL.DOOR);
        for (let z = 3; z < 6; z++) for (let x = 5; x < 7; x++) {
            grid.door[z * grid.cols + x] = 0;
            grid.zone[z * grid.cols + x] = 0;
        }
        const plan = { grid, rooms, doors: [door] };
        expect(findOpenBoundaries(plan)).toEqual([]);
        // A foreign zone right beside the passage (x = 4 next to x = 5): open edge.
        rooms[2].rect = { x0: 2, z0: 4, x1: 5, z1: 5 };
        fill(2, CELL.CORRIDOR);
        const open = findOpenBoundaries(plan);
        expect(open).toHaveLength(1);
        expect(open[0]).toMatchObject({ x: 5 + grid.originX, z: 4 + grid.originZ, vertical: false, door: 0 });
    });

    it("generator plans have no open cell edge (V17) for 9 sectors × 5 seeds and the test seeds", async () => {
        const { generateStation } = await import("../../app/static/js/world/generator/index.js");
        const { LEVEL_LAYOUTS } = await import("../../app/static/js/config/level-layouts.js");
        const { optionsFor } = await import("./world-helpers.js");
        for (const { sector, seed, plan } of ALL) expect(findOpenBoundaries(plan), tagOf(sector, seed)).toEqual([]);
        for (let sector = 1; sector <= 9; sector++) {
            const plan = generateStation(LEVEL_LAYOUTS[sector - 1], sector, testSeed(sector), optionsFor(sector));
            expect(plan.validation.ok, tagOf(sector, testSeed(sector))).toBe(true);
            expect(findOpenBoundaries(plan), tagOf(sector, testSeed(sector))).toEqual([]);
        }
    });

    it("every zone outline outside its own doors blocks sight and movement (9 sectors × test seed + 5 seeds)", async () => {
        for (let sector = 1; sector <= 9; sector++) {
            const seeds = [testSeed(sector), ...MATRIX[sector - 1].plans.map((p) => p.seed)];
            for (const seed of seeds) {
                const { world } = await worldFor(sector, seed);
                const report = checkShellSealed(world);
                expect(report.samples, tagOf(sector, seed)).toBeGreaterThan(1000);
                expect(report.leaks.slice(0, 5), tagOf(sector, seed)).toEqual([]);
            }
        }
    });

    it("S6 test seed: no sight or walk past the hatch of KŘIŽOVATKA F-11 (regression)", async () => {
        const { world } = await worldFor(6, testSeed(6));
        const c = world.collision;
        expect(world.rooms[60].label).toMatch(/KŘIŽOVATKA/);
        expect(c.roomAt(14.0, 26.3)).toBe("room-60");
        for (const z of [26.2, 26.6]) expect(c.hasLineOfSight(14.5, z, 17, z, 0.05), `z ${z}`).toBe(false);
        const out = { x: 0, z: 0 };
        for (const z of [26.3, 26.5]) {
            let x = 14.8;
            let zz = z;
            for (let step = 0; step < 60; step++) {
                c.moveCircle(x, zz, 0.05, 0, GAME_CONFIG.player.radius, out);
                x = out.x;
                zz = out.z;
            }
            expect(x, `z ${z}`).toBeLessThan(16);
            expect(c.roomAt(x, zz)).toBe("room-60");
        }
    });
});
