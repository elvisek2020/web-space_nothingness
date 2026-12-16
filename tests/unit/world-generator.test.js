// [B] v7 station generator (02 §18.1, gates B0 and B1 in 02 §17.2):
// 9 sectors × 30 seeds valid (V1–V16), area within ±7 % on average, p95 ≤ 40 ms,
// fallback blueprint valid for 9 sectors × 50 seeds.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { FIXED_TEST_SEED } from "../../app/static/js/config.js";
import { attemptSeed, generateAttempt, generateFallbackStation, generateStation } from "../../app/static/js/world/generator/index.js";
import { ROOM_TYPES, WORLD_GEN } from "../../app/static/js/config/world.js";
import { LEVEL_LAYOUTS } from "../../app/static/js/config/level-layouts.js";
import { CELL, bfsCells, centerCell, isPassable, mergeRects } from "../../app/static/js/world/generator/plan-grid.js";
import { createRng, hashSeed } from "../../app/static/js/core/rng.js";
import { arenaWallLights } from "../../app/static/js/world/generator/interior.js";
import { doorSide } from "../../app/static/js/world/generator/features.js";
import { optionsFor } from "./world-helpers.js";

const SEEDS_PER_SECTOR = 30;
const GENERATOR_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../app/static/js/world/generator");

const seedFor = (sector, k) => 1000 + k * 7919 + sector * 104729;

// Generate the whole matrix once; individual tests inspect it.
const MATRIX = [];
for (let sector = 1; sector <= 9; sector++) {
    const layout = LEVEL_LAYOUTS[sector - 1];
    const plans = [];
    for (let k = 0; k < SEEDS_PER_SECTOR; k++) {
        const seed = seedFor(sector, k);
        plans.push({ seed, plan: generateStation(layout, sector, seed, optionsFor(sector)) });
    }
    MATRIX.push({ sector, layout, plans });
}

const roomZones = (plan) => plan.rooms.filter((r) => r.zone === "room");

function zoneCycles(plan) {
    const parent = plan.rooms.map((_, i) => i);
    const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
    let components = plan.rooms.length;
    for (const d of plan.doors) {
        const a = find(d.a);
        const b = find(d.b);
        if (a !== b) {
            parent[a] = b;
            components--;
        }
    }
    return { cycles: plan.doors.length - plan.rooms.length + components, components };
}

describe("world generator v7: validity matrix (9 sectors × 30 seeds)", () => {
    it("every plan validates without the fallback", () => {
        const failures = [];
        for (const { sector, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                if (!plan.validation.ok || plan.fallback) failures.push(`S${sector} seed ${seed}: ${plan.validation.errors.join("; ")}`);
            }
        }
        expect(failures).toEqual([]);
    });

    it("at least 95 % of seeds succeed on the first attempt", () => {
        const all = MATRIX.flatMap((m) => m.plans);
        const first = all.filter(({ plan }) => plan.attempt === 0).length;
        expect(first / all.length).toBeGreaterThanOrEqual(0.95);
    });

    it("walkable area is within ±7 % on average and ±15 % per seed of targetArea", () => {
        for (const { sector, layout, plans } of MATRIX) {
            const areas = plans.map(({ plan }) => plan.stats.walkableArea);
            const avg = areas.reduce((a, b) => a + b, 0) / areas.length;
            expect(Math.abs(avg / layout.targetArea - 1), `S${sector} average ${avg}`).toBeLessThanOrEqual(0.07);
            for (const area of areas) {
                expect(Math.abs(area / layout.targetArea - 1), `S${sector} area ${area}`).toBeLessThanOrEqual(0.15);
            }
        }
    });

    it("room count is within [minRooms, maxRooms] and stats agree with the plan", () => {
        for (const { sector, layout, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                const count = roomZones(plan).length;
                expect(plan.stats.roomCount).toBe(count);
                expect(plan.stats.zoneCount).toBe(plan.rooms.length);
                expect(count, `S${sector} seed ${seed}`).toBeGreaterThanOrEqual(layout.minRooms);
                expect(count, `S${sector} seed ${seed}`).toBeLessThanOrEqual(layout.maxRooms);
            }
        }
    });

    it("has ≥ 6 room types, the major rooms of the blueprint and an objective room", () => {
        for (const { sector, layout, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                const rooms = roomZones(plan);
                const types = new Set(rooms.map((r) => r.type));
                expect(types.size, `S${sector} seed ${seed}`).toBeGreaterThanOrEqual(6);
                for (const spec of layout.majors) {
                    const major = rooms.find((r) => r.type === spec.type && r.tags.includes("major"));
                    expect(major, `S${sector} seed ${seed} major ${spec.type}`).toBeTruthy();
                    if (spec.perimeter) expect(major.hullSides.length).toBeGreaterThan(0);
                    if (spec.label) expect(major.label).toBe(spec.label);
                }
                const objective = rooms.filter((r) => r.tags.includes("objective"));
                expect(objective).toHaveLength(1);
                expect(objective[0].type).toBe(layout.objective.type);
                expect(objective[0].label).toBe(layout.objective.label);
                expect(plan.rooms[plan.bossRoom].label).toBe(layout.arena.label);
                for (const r of rooms) expect(ROOM_TYPES[r.type], r.type).toBeTruthy();
            }
        }
    });

    it("the zone graph is connected with cyclomatic number ≥ loops", () => {
        for (const { sector, layout, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                const { cycles, components } = zoneCycles(plan);
                expect(components, `S${sector} seed ${seed}`).toBe(1);
                expect(cycles, `S${sector} seed ${seed}`).toBeGreaterThanOrEqual(layout.loops);
                expect(plan.stats.loops).toBe(cycles);
            }
        }
    });

    it("the arena has exactly two blast doors ≥ 3.6 m into corridors; all doors are ≥ 1.8 m", () => {
        for (const { sector, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                const arena = plan.rooms[plan.bossRoom];
                expect(arena.kind).toBe("boss");
                expect(arena.tags).toContain("boss");
                const doors = arena.doorIds.map((i) => plan.doors[i]);
                expect(doors.length, `S${sector} seed ${seed}`).toBe(2);
                for (const d of doors) {
                    expect(d.variant).toBe("blast");
                    expect(d.width).toBeGreaterThanOrEqual(3.6);
                    expect(d.lockGroup).toBe("arena");
                    const other = plan.rooms[d.a === arena.index ? d.b : d.a];
                    expect(["corridor", "junction"]).toContain(other.zone);
                }
                for (const d of plan.doors) {
                    expect(d.width, `${d.id} ${d.variant}`).toBeGreaterThanOrEqual(1.8);
                    expect(d.a).not.toBe(d.b);
                    expect(d.a).toBeLessThan(d.b);
                    expect(d.height).toBeGreaterThan(2);
                    expect(d.height).toBeLessThanOrEqual(Math.min(plan.rooms[d.a].ceilingY, plan.rooms[d.b].ceilingY));
                }
            }
        }
    });

    it("zones are disjoint rectangles that cover exactly the walkable cells", () => {
        const problems = [];
        for (const { sector, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                const tag = `S${sector} seed ${seed}`;
                const { grid } = plan;
                const owner = new Int32Array(grid.cols * grid.rows).fill(-1);
                for (const zone of plan.rooms) {
                    const r = zone.rect;
                    if (r.x1 <= r.x0 || r.z1 <= r.z0) problems.push(`${tag}: ${zone.id} empty rect`);
                    for (let z = r.z0; z < r.z1; z++) {
                        for (let x = r.x0; x < r.x1; x++) {
                            const k = z * grid.cols + x;
                            if (owner[k] >= 0) problems.push(`${tag}: ${zone.id} overlaps room-${owner[k]}`);
                            owner[k] = zone.index;
                            if (!isPassable(grid.cell[k])) problems.push(`${tag}: ${zone.id} has a solid cell`);
                            if (grid.zone[k] !== zone.index) problems.push(`${tag}: grid.zone mismatch in ${zone.id}`);
                        }
                    }
                }
                for (let k = 0; k < grid.cell.length; k++) {
                    if (!isPassable(grid.cell[k])) {
                        if (grid.zone[k] !== -1) problems.push(`${tag}: zone on a solid cell`);
                        continue;
                    }
                    if (owner[k] >= 0) continue;
                    // Only door passages lie outside zone rects; they belong to DoorPlan.a.
                    const door = plan.doors[grid.door[k]];
                    if (grid.cell[k] !== CELL.DOOR || !door) problems.push(`${tag}: walkable cell ${k} outside zones`);
                    else if (grid.zone[k] !== door.a) problems.push(`${tag}: passage of ${door.id} not owned by door.a`);
                }
            }
        }
        expect(problems.slice(0, 10)).toEqual([]);
    });

    it("every door joins exactly its two zones", () => {
        for (const { sector, plans } of MATRIX) {
            for (const { seed, plan } of plans.slice(0, 10)) {
                const { grid } = plan;
                const zoneAt = (x, z) => (x < 0 || z < 0 || x >= grid.cols || z >= grid.rows ? -1 : grid.zone[z * grid.cols + x]);
                for (const d of plan.doors) {
                    const r = d.rect;
                    const touched = new Set();
                    if (r.x0 === r.x1) {
                        for (let z = r.z0; z < r.z1; z++) {
                            touched.add(zoneAt(r.x0 - 1, z));
                            touched.add(zoneAt(r.x0, z));
                        }
                    } else if (r.z0 === r.z1) {
                        for (let x = r.x0; x < r.x1; x++) {
                            touched.add(zoneAt(x, r.z0 - 1));
                            touched.add(zoneAt(x, r.z0));
                        }
                    } else {
                        for (let z = r.z0; z < r.z1; z++) {
                            for (let x = r.x0; x < r.x1; x++) {
                                expect(grid.door[z * grid.cols + x]).toBe(d.index);
                                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                                    const nx = x + dx;
                                    const nz = z + dz;
                                    if (nx >= r.x0 && nx < r.x1 && nz >= r.z0 && nz < r.z1) continue;
                                    const zi = zoneAt(nx, nz);
                                    if (zi < 0) continue;
                                    if (grid.door[nz * grid.cols + nx] >= 0) continue;
                                    touched.add(zi);
                                }
                            }
                        }
                    }
                    touched.delete(-1);
                    expect([...touched].sort((p, q) => p - q), `S${sector} seed ${seed} ${d.id} ${d.variant}`).toEqual([d.a, d.b]);
                }
            }
        }
    });

    it("keeps the hull ring empty and every walkable cell reachable from the lift", () => {
        const problems = [];
        for (const { sector, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                const { grid } = plan;
                let hull = 0;
                for (let x = 0; x < grid.cols; x++) {
                    if (isPassable(grid.cell[x])) hull++;
                    if (isPassable(grid.cell[(grid.rows - 1) * grid.cols + x])) hull++;
                }
                for (let z = 0; z < grid.rows; z++) {
                    if (isPassable(grid.cell[z * grid.cols])) hull++;
                    if (isPassable(grid.cell[z * grid.cols + grid.cols - 1])) hull++;
                }
                const start = plan.rooms[plan.startRoom];
                const c = centerCell(start.rect);
                const dist = bfsCells(grid, c.x, c.z);
                let unreached = 0;
                for (let k = 0; k < grid.cell.length; k++) if (isPassable(grid.cell[k]) && dist[k] < 0) unreached++;
                if (hull || unreached) problems.push(`S${sector} seed ${seed}: hull ${hull}, unreached ${unreached}`);
            }
        }
        expect(problems).toEqual([]);
    });

    it("rooms respect size rules; the lift lobby is 8 × 8 with one door", () => {
        for (const { sector, plans } of MATRIX) {
            for (const { seed, plan } of plans) {
                const start = plan.rooms[plan.startRoom];
                expect(start.type).toBe("liftLobby");
                expect(start.rect.x1 - start.rect.x0).toBe(8);
                expect(start.rect.z1 - start.rect.z0).toBe(8);
                expect(start.doorIds).toHaveLength(1);
                for (const room of roomZones(plan)) {
                    const w = room.rect.x1 - room.rect.x0;
                    const d = room.rect.z1 - room.rect.z0;
                    expect(Math.min(w, d), `S${sector} seed ${seed} ${room.id}`).toBeGreaterThanOrEqual(6);
                    expect(Math.max(w, d) / Math.min(w, d)).toBeLessThanOrEqual(2.5);
                    expect(room.doorIds.length).toBeGreaterThanOrEqual(1);
                    expect(room.ceilingY).toBeGreaterThanOrEqual(4.8);
                    expect(room.code).toMatch(/^[A-I]-\d{2}$/);
                }
                for (const zone of plan.rooms) {
                    expect(zone.ceilingY).toBeGreaterThanOrEqual(zone.type === "shaft" ? 3.0 : 4.8);
                    expect(zone.baseLight).toBeGreaterThan(0);
                }
            }
        }
    });

    it("places the sector features required by the configuration", () => {
        for (const { sector, layout, plans } of MATRIX) {
            const opts = optionsFor(sector);
            for (const { seed, plan } of plans) {
                const rooms = roomZones(plan);
                const survivors = rooms.filter((r) => r.tags.includes("survivor"));
                expect(survivors.length, `S${sector} seed ${seed}`).toBe(opts.survivors);
                expect(rooms.filter((r) => r.tags.includes("noOxygen")).length).toBe(opts.oxygenZone ? 1 : 0);
                expect(rooms.filter((r) => r.tags.includes("escape")).length).toBe(layout.escape ? 1 : 0);
                const airlocks = rooms.filter((r) => r.tags.includes("airlock"));
                if (!opts.airlock) expect(airlocks).toHaveLength(0);
                for (const a of airlocks) {
                    expect(a.hullSides.length).toBeGreaterThan(0);
                    expect(a.doorIds).toHaveLength(1);
                    expect(plan.doors[a.doorIds[0]].kind).toBe("airlock");
                }
            }
            if (opts.airlock) {
                const withAirlock = plans.filter(({ plan }) => plan.rooms.some((r) => r.tags.includes("airlock"))).length;
                expect(withAirlock / plans.length, `S${sector}`).toBeGreaterThanOrEqual(0.9);
            }
        }
    });
});

describe("world generator v7: performance, determinism and purity", () => {
    it("generates S9 with p95 ≤ 40 ms (20 seeds, best of 3 runs each)", () => {
        // Best of 3 per seed filters out preemption: the suite runs in parallel with other files.
        const layout = LEVEL_LAYOUTS[8];
        const options = optionsFor(9);
        generateStation(layout, 9, 1, options); // warm-up (JIT)
        const times = [];
        for (let k = 0; k < 20; k++) {
            let best = Infinity;
            for (let r = 0; r < 3; r++) {
                const t0 = performance.now();
                generateStation(layout, 9, 50000 + k * 977, options);
                best = Math.min(best, performance.now() - t0);
            }
            times.push(best);
        }
        times.sort((a, b) => a - b);
        const p95 = times[Math.ceil(times.length * 0.95) - 1];
        // The 40 ms budget (doc 02) holds on a developer machine (measured 12 ms). A shared CI
        // runner is 2-3x slower and runs the files in parallel, so CI only guards the order of magnitude.
        expect(p95).toBeLessThanOrEqual(process.env.CI ? 120 : 40);
    }, 30_000);

    it("is deterministic: same seed → identical JSON, other seed → different plan", () => {
        for (const sector of [1, 5, 9]) {
            const layout = LEVEL_LAYOUTS[sector - 1];
            const options = optionsFor(sector);
            const a = JSON.stringify(generateStation(layout, sector, FIXED_TEST_SEED + sector - 1, options));
            const b = JSON.stringify(generateStation(layout, sector, FIXED_TEST_SEED + sector - 1, options));
            const c = JSON.stringify(generateStation(layout, sector, FIXED_TEST_SEED + sector + 100, options));
            expect(a).toBe(b);
            expect(a).not.toBe(c);
        }
    });

    it("accepts every seed source (test, daily, negative, huge, fractional)", () => {
        const seeds = [FIXED_TEST_SEED, FIXED_TEST_SEED + 8, 2147483646, -1739812345, 1734260000123, 12.75, 0];
        for (const seed of seeds) {
            for (const sector of [1, 9]) {
                const plan = generateStation(LEVEL_LAYOUTS[sector - 1], sector, seed, optionsFor(sector));
                expect(plan.validation.ok, `S${sector} seed ${seed}: ${plan.validation.errors}`).toBe(true);
            }
        }
    });

    it("retries with derived seeds and reports a failed plan after maxAttempts", () => {
        const impossible = { ...LEVEL_LAYOUTS[0], targetArea: 20000 };
        const plan = generateStation(impossible, 1, 7, { maxAttempts: 3, fallback: false });
        expect(plan.validation.ok).toBe(false);
        expect(plan.fallback).toBe(false);
        expect(plan.attempt).toBe(2);
        expect(plan.validation.errors.some((e) => e.startsWith("V5"))).toBe(true);
        expect(plan.validation.warnings.filter((w) => w.startsWith("attempt"))).toHaveLength(3);
        const again = generateAttempt(impossible, 1, 7, 2, {});
        expect(again.attemptSeed).toBe(hashSeed(7, 2));
        expect(JSON.stringify(again.rooms)).toBe(JSON.stringify(plan.rooms));
    });

    it("falls back to the blueprint after maxAttempts; a broken blueprint throws only on request", () => {
        const impossible = { ...LEVEL_LAYOUTS[0], targetArea: 20000 };
        const plan = generateStation(impossible, 1, 7, { maxAttempts: 2 });
        expect(plan.fallback).toBe(true);
        expect(plan.validation.ok).toBe(false);
        expect(plan.attempt).toBeGreaterThanOrEqual(2);
        expect(() => generateStation(impossible, 1, 7, { maxAttempts: 1, throwOnFailure: true })).toThrow(/fallback blueprint failed/);
    });

    it("generator sources are pure (no three, DOM, platform randomness, clock or trigonometry)", () => {
        const files = readdirSync(GENERATOR_DIR).filter((f) => f.endsWith(".js"));
        expect(files.length).toBeGreaterThanOrEqual(8);
        for (const file of files) {
            const src = readFileSync(join(GENERATOR_DIR, file), "utf8");
            expect(src, file).not.toMatch(/from\s+["']three/);
            expect(src, file).not.toMatch(/\b(window|document|globalThis)\s*[.[]/);
            expect(src, file).not.toMatch(/\b(self|localStorage|navigator|performance)\s*\./);
            expect(src, file).not.toMatch(/Math\.random|\bDate\b/);
            expect(src, file).not.toMatch(/Math\.(sin|cos|atan2|hypot)\b/);
            const imports = [...src.matchAll(/(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/g)].map((m) => m[1]);
            for (const spec of imports) expect(spec, `${file} imports ${spec}`).toMatch(/^\.\.?\//);
        }
    });
});

describe("world generator v7: helpers", () => {
    it("derives attempt seeds from core/rng.js (attempt 0 = level seed, then hashSeed)", () => {
        const plan = generateStation(LEVEL_LAYOUTS[0], 1, FIXED_TEST_SEED, optionsFor(1));
        expect(plan.attemptSeed).toBe(attemptSeed(FIXED_TEST_SEED, plan.attempt));
        expect(attemptSeed(FIXED_TEST_SEED, 0)).toBe(createRng(FIXED_TEST_SEED).seed);
        expect(attemptSeed(-1739812345, 0)).toBe(createRng(-1739812345).seed);
        expect(attemptSeed(7, 3)).toBe(hashSeed(7, 3));
        expect(attemptSeed(7, 3)).not.toBe(attemptSeed(7, 4));
    });

    it("mergeRects covers a cell mask exactly with disjoint rectangles", () => {
        const cols = 9;
        const rows = 7;
        const mask = (x, z) => (x + 2 * z) % 5 !== 0 && !(x > 3 && z > 3);
        const rects = mergeRects(cols, rows, mask);
        const seen = new Uint8Array(cols * rows);
        for (const r of rects) {
            for (let z = r.z0; z < r.z1; z++) {
                for (let x = r.x0; x < r.x1; x++) {
                    expect(mask(x, z)).toBe(true);
                    expect(seen[z * cols + x]).toBe(0);
                    seen[z * cols + x] = 1;
                }
            }
        }
        for (let z = 0; z < rows; z++) for (let x = 0; x < cols; x++) expect(seen[z * cols + x]).toBe(mask(x, z) ? 1 : 0);
    });

    it("parameters keep the documented invariants", () => {
        expect(WORLD_GEN.maxAttempts).toBe(6);
        expect(LEVEL_LAYOUTS).toHaveLength(9);
        for (const [i, layout] of LEVEL_LAYOUTS.entries()) {
            expect(layout.minRooms).toBeLessThan(layout.maxRooms);
            expect(layout.targetArea).toBe(3400 + 350 * i);
            expect(layout.targetArea).toBeGreaterThanOrEqual(2.5 * 1355);
            for (const spec of layout.majors) expect(ROOM_TYPES[spec.type]).toBeTruthy();
            expect(ROOM_TYPES[layout.objective.type].objectiveOk).toBe(true);
        }
    });
});

// R5 (VIS-6): the arena had 4 ceiling spots only and its emergency profile kept them dark.
describe("world generator v7: arena wall emergency lights (R5, VIS-6)", () => {
    it("every arena has ≥ ⌈perimeter / 8⌉ emergency anchors on its walls, off doors and windows", () => {
        for (const { sector, plans } of MATRIX) {
            for (const { seed, plan } of plans.slice(0, 10)) {
                const arena = plan.rooms[plan.bossRoom];
                const { grid } = plan;
                const minX = grid.originX + arena.rect.x0;
                const maxX = grid.originX + arena.rect.x1;
                const minZ = grid.originZ + arena.rect.z0;
                const maxZ = grid.originZ + arena.rect.z1;
                const perimeter = 2 * (maxX - minX + maxZ - minZ);
                const lights = plan.interior.anchors.filter((a) => a.roomIndex === arena.index && a.kind === "emergency");
                const tag = `S${sector} seed ${seed}`;
                expect(lights.length, tag).toBeGreaterThanOrEqual(Math.ceil(perimeter / 8));
                expect(lights.length, tag).toBeLessThanOrEqual(Math.ceil(perimeter / 6) + 2);
                const doors = arena.doorIds.map((id) => plan.doors[id]);
                const windows = plan.interior.windows.filter((w) => w.roomIndex === arena.index);
                for (const a of lights) {
                    expect(a.color, tag).toBe(0xff5040);
                    expect(a.y, tag).toBeCloseTo(Math.min(3, arena.ceilingY - 0.3), 9);
                    expect(a.intensity).toBe(1.4);
                    expect(a.range).toBe(6);
                    // Inside the room, 0.2 m off one wall.
                    expect(a.x > minX && a.x < maxX && a.z > minZ && a.z < maxZ, tag).toBe(true);
                    const wall = Math.min(a.x - minX, maxX - a.x, a.z - minZ, maxZ - a.z);
                    expect(wall, tag).toBeCloseTo(0.2, 6);
                    // Never in a door opening or on a window (+ 0.8 m).
                    for (const d of doors) {
                        const r = { minX: grid.originX + d.rect.x0, maxX: grid.originX + d.rect.x1, minZ: grid.originZ + d.rect.z0, maxZ: grid.originZ + d.rect.z1 };
                        const side = doorSide(d.rect, arena.rect);
                        const along = side === "north" || side === "south" ? a.x : a.z;
                        const lo = side === "north" || side === "south" ? r.minX : r.minZ;
                        const hi = side === "north" || side === "south" ? r.maxX : r.maxZ;
                        const onSide = side === "north" ? a.z - minZ < 0.5 : side === "south" ? maxZ - a.z < 0.5 : side === "west" ? a.x - minX < 0.5 : maxX - a.x < 0.5;
                        if (onSide) expect(along <= lo - 0.8 + 1e-9 || along >= hi + 0.8 - 1e-9, `${tag} ${d.id}`).toBe(true);
                    }
                    for (const w of windows) {
                        const alongX = w.side === "north" || w.side === "south";
                        const onSide = w.side === "north" ? a.z - minZ < 0.5 : w.side === "south" ? maxZ - a.z < 0.5 : w.side === "west" ? a.x - minX < 0.5 : maxX - a.x < 0.5;
                        if (!onSide) continue;
                        const t = alongX ? a.x : a.z;
                        const lo = Math.min(alongX ? w.a.x : w.a.z, alongX ? w.b.x : w.b.z);
                        const hi = Math.max(alongX ? w.a.x : w.a.z, alongX ? w.b.x : w.b.z);
                        expect(t <= lo - 0.8 + 1e-9 || t >= hi + 0.8 - 1e-9, `${tag} window`).toBe(true);
                    }
                }
                // Deterministic and the light budget (V16) holds.
                expect(arenaWallLights(plan, arena, plan.interior.windows).length).toBe(lights.length);
                expect(plan.interior.anchors.length).toBeLessThanOrEqual(320);
            }
        }
    });
});

describe("world generator v7: sector features (G12) and fallback blueprint (02 §8.3)", () => {
    it("places start, terminal, arena, airlock, oxygen zone, survivors, escape and slots", () => {
        for (const { sector, layout, plans } of MATRIX) {
            const opts = optionsFor(sector);
            for (const { seed, plan } of plans) {
                const tag = `S${sector} seed ${seed}`;
                const f = plan.features;
                expect([0, Math.PI / 2, Math.PI, -Math.PI / 2]).toContain(f.playerStart.yaw);
                expect(plan.walk.roomIndex[Math.floor((f.playerStart.z - plan.walk.originZ) / 0.5) * plan.walk.cols + Math.floor((f.playerStart.x - plan.walk.originX) / 0.5)] - 1).toBe(plan.startRoom);
                expect(f.objective.roomIndex).toBe(plan.rooms.find((r) => r.tags.includes("objective")).index);
                expect(f.objective.label).toBe(layout.objective.label);
                const t = f.objective.terminal;
                expect(Math.hypot(f.objective.interact.x - t.x, f.objective.interact.z - t.z)).toBeCloseTo(1.2, 9);
                expect(plan.interior.props.filter((p) => p.kind === "terminal")).toHaveLength(1);
                expect(f.arena.roomIndex).toBe(plan.bossRoom);
                expect(f.arena.doorIds).toEqual(plan.rooms[plan.bossRoom].doorIds);
                expect(f.arena.radius).toBeGreaterThan(7);
                expect(Boolean(f.airlock)).toBe(opts.airlock);
                if (f.airlock) {
                    const room = plan.rooms[f.airlock.roomIndex];
                    // The outer hatch lies on a hull wall of the airlock room.
                    const h = f.airlock.hatch;
                    const g = plan.grid;
                    const lines = { north: g.originZ + room.rect.z0, south: g.originZ + room.rect.z1, west: g.originX + room.rect.x0, east: g.originX + room.rect.x1 };
                    expect(room.hullSides.some((s) => (s === "north" || s === "south" ? h.a.z === lines[s] && h.b.z === lines[s] : h.a.x === lines[s] && h.b.x === lines[s])), tag).toBe(true);
                    const v = f.airlock.ventDirection;
                    expect(Math.abs(v.x) + Math.abs(v.z)).toBe(1);
                    expect(plan.walk.roomIndex[Math.floor((f.airlock.panel.z - plan.walk.originZ) / 0.5) * plan.walk.cols + Math.floor((f.airlock.panel.x - plan.walk.originX) / 0.5)] - 1).not.toBe(room.index);
                }
                expect(Boolean(f.oxygenZone)).toBe(opts.oxygenZone);
                if (f.oxygenZone) {
                    expect(f.oxygenZone.maxX - f.oxygenZone.minX).toBeGreaterThan(4);
                    expect(f.oxygenPickupSlot).toBeTruthy();
                    expect(f.oxygenPickupSlot.roomIndex).not.toBe(f.oxygenZone.roomIndex);
                }
                expect(f.survivors, tag).toHaveLength(opts.survivors);
                expect(Boolean(f.escape)).toBe(layout.escape);
                expect(f.pickupSlots.length).toBeGreaterThanOrEqual(3 * opts.pickups);
                expect(f.barrelSlots.length).toBeGreaterThanOrEqual(2 * opts.barrels);
                expect(f.ammoSlots.length).toBeGreaterThanOrEqual(3 * opts.ammoPickups);
                expect(f.weaponSlot, tag).toBeTruthy();
                expect(f.turretKitSlot, tag).toBeTruthy();
                for (const s of f.pickupSlots) expect(Math.hypot(s.x - f.playerStart.x, s.z - f.playerStart.z)).toBeGreaterThanOrEqual(15);
                for (const zone of plan.rooms) {
                    expect(zone.patrolPoints.length).toBeGreaterThanOrEqual(1);
                    expect(zone.patrolPoints.length).toBeLessThanOrEqual(6);
                    expect(zone.patrolPoints[0]).toEqual(zone.anchor);
                }
                expect(plan.interior.anchors.length).toBeLessThanOrEqual(320);
                for (const zone of plan.rooms) {
                    expect(plan.interior.anchors.some((a) => a.roomIndex === zone.index) || zone.tags.includes("dark"), `${tag} ${zone.id} has a light`).toBe(true);
                }
                expect(plan.interior.anchors.filter((a) => a.castShadow)).toHaveLength(1);
            }
        }
    });

    it("the fallback blueprint is valid for 9 sectors × 50 seeds and fixed per sector", () => {
        const failures = [];
        for (let sector = 1; sector <= 9; sector++) {
            const layout = LEVEL_LAYOUTS[sector - 1];
            let firstRooms = null;
            for (let k = 0; k < 50; k++) {
                const seed = 7000 + k * 3571 + sector;
                const plan = generateFallbackStation(layout, sector, seed, optionsFor(sector));
                if (!plan.validation.ok || !plan.fallback) failures.push(`S${sector} seed ${seed}: ${plan.validation.errors.slice(0, 3).join("; ")}`);
                expect(plan.layout.loops).toBe(1);
                expect(plan.layout.majors).toEqual([]);
                // Topology does not depend on the level seed; room types and the interior do.
                const rects = JSON.stringify(plan.rooms.map((r) => r.rect));
                if (firstRooms === null) firstRooms = rects;
                else expect(rects).toBe(firstRooms);
                const start = plan.rooms[plan.startRoom];
                expect(start.rect.z0 + start.rect.z1).toBeLessThan(plan.grid.rows); // north half
                const arena = plan.rooms[plan.bossRoom];
                expect(arena.rect.z0 + arena.rect.z1).toBeGreaterThan(plan.grid.rows); // south half
            }
        }
        expect(failures).toEqual([]);
    }, 60_000);
});
