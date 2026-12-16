// [B] Shared helpers for the v7 world unit tests (not a test file).
import { FEATURES, LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { generateStation } from "../../app/static/js/world/generator/index.js";
import { LEVEL_LAYOUTS } from "../../app/static/js/config/level-layouts.js";

const sumValues = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);

/** Generator options from the sector configuration (what level-builder B3 will pass). */
export function optionsFor(sector) {
    const config = LEVEL_CONFIGS[sector - 1];
    return {
        survivors: FEATURES.survivors.countByLevel[sector - 1],
        airlock: Boolean(config.airlock),
        oxygenZone: Boolean(config.oxygenZone),
        enemies: sumValues(config.enemies) + sumValues(config.elite),
        barrels: FEATURES.barrels.countByLevel[sector - 1],
        pickups: config.pickups,
        ammoPickups: (config.ammoPickups ?? []).length,
    };
}

export const seedFor = (sector, k) => 1000 + k * 7919 + sector * 104729;

/** 9 sectors × `perSector` seeds, generated once per test file. */
export function generateMatrix(perSector, seedOf = seedFor) {
    const out = [];
    for (let sector = 1; sector <= 9; sector++) {
        const layout = LEVEL_LAYOUTS[sector - 1];
        const plans = [];
        for (let k = 0; k < perSector; k++) {
            const seed = seedOf(sector, k);
            plans.push({ seed, plan: generateStation(layout, sector, seed, optionsFor(sector)) });
        }
        out.push({ sector, layout, plans });
    }
    return out;
}

/** Circle × AABB overlap (strict, with a small tolerance). */
export function circleHitsBox(x, z, r, c) {
    const dx = x < c.minX ? c.minX - x : x > c.maxX ? x - c.maxX : 0;
    const dz = z < c.minZ ? c.minZ - z : z > c.maxZ ? z - c.maxZ : 0;
    return dx * dx + dz * dz < r * r - 1e-9;
}

export function pointInBox(x, z, c) {
    return x > c.minX && x < c.maxX && z > c.minZ && z < c.maxZ;
}

/** Walk cell index of a world point (−1 outside). */
export function walkCell(walk, x, z) {
    const wx = Math.floor((x - walk.originX) / walk.cellSize + 1e-6);
    const wz = Math.floor((z - walk.originZ) / walk.cellSize + 1e-6);
    if (wx < 0 || wz < 0 || wx >= walk.cols || wz >= walk.rows) return -1;
    return wz * walk.cols + wx;
}

/** Deterministic LCG in [0, 1) for test inputs. */
export function lcg(seed) {
    let value = seed >>> 0;
    return () => {
        value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
        return value / 4294967296;
    };
}

/** v7 WorldData of a sector (plain { x, y, z } points, no three). */
export async function worldFor(sector, seed) {
    const { planToWorld } = await import("../../app/static/js/world/plan-to-world.js");
    const plan = generateStation(LEVEL_LAYOUTS[sector - 1], sector, seed, optionsFor(sector));
    return { plan, world: planToWorld(plan, LEVEL_CONFIGS[sector - 1]) };
}

/** Axis-aligned collider in the collision.js#createCollider shape (+ top, blocksSight). */
export function box(id, type, minX, maxX, minZ, maxZ, { top = 5, blocksSight = true } = {}) {
    return {
        id,
        type,
        yaw: 0,
        cx: (minX + maxX) / 2,
        cz: (minZ + maxZ) / 2,
        halfW: (maxX - minX) / 2,
        halfD: (maxZ - minZ) / 2,
        minX,
        maxX,
        minZ,
        maxZ,
        top,
        blocksSight,
    };
}

/**
 * Hand-made world parts for createGridCollision: a rectangle of floor
 * [originX, originX + width] × [originZ, originZ + depth], walls (cells whose centre
 * lies inside a wall box are empty), props (every overlapped floor cell → 2) and doors.
 * roomOf(x, z) → room index of a floor cell.
 */
export function syntheticWorld({ originX, originZ, width, depth, walls, props = [], doors = [], roomOf = () => 0, roomCount = 1 }) {
    const cellSize = 0.5;
    const cols = width / cellSize;
    const rows = depth / cellSize;
    const cells = new Uint8Array(cols * rows);
    const roomIndex = new Uint16Array(cols * rows);
    for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
            const x = originX + (col + 0.5) * cellSize;
            const z = originZ + (row + 0.5) * cellSize;
            const wall = walls.some((w) => x > w.minX && x < w.maxX && z > w.minZ && z < w.maxZ);
            cells[row * cols + col] = wall ? 0 : 1;
            roomIndex[row * cols + col] = wall ? 0 : roomOf(x, z) + 1;
        }
    }
    for (const p of props) {
        for (let row = 0; row < rows; row++) {
            for (let col = 0; col < cols; col++) {
                const x0 = originX + col * cellSize;
                const z0 = originZ + row * cellSize;
                const k = row * cols + col;
                if (cells[k] === 1 && p.minX < x0 + cellSize && p.maxX > x0 && p.minZ < z0 + cellSize && p.maxZ > z0) cells[k] = 2;
            }
        }
    }
    const walkGrid = { cellSize, originX, originZ, cols, rows, cells, roomIndex };
    const rooms = Array.from({ length: roomCount }, (_, index) => ({ id: `room-${index}`, index }));
    const bounds = { minX: originX + 0.95, maxX: originX + width - 0.95, minZ: originZ + 0.95, maxZ: originZ + depth - 0.95 };
    return { bounds, colliders: [...walls, ...props], walkGrid, rooms, doors };
}
