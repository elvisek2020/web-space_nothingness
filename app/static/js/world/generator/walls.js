// [B] G16 walls and colliders of the v7 generator (02 §7 G16, §4.2).
//
// Wall cells = non-passable PlanGrid cells with a passable 8-neighbour. They
// are merged greedily into maximal rectangles (row runs grown downwards) and
// become AABB colliders (yaw 0) with `top` = highest adjoining ceiling + 0.3
// and blocksSight = true. Colliding props become colliders with top = h.
// Pits are railing props (no OBSTACLE cells in v7, see progress/b.md).
// ColliderPlan: { id, type, minX, maxX, minZ, maxZ, top, blocksSight }.
// Pure: no three, no DOM.

import { isPassable, mergeRects } from "./plan-grid.js";

const WALL_TOP_EXTRA = 0.3;

/** Wall cell mask: solid with a passable cell in the 8-neighbourhood. */
export function wallMask(grid) {
    const { cols, rows, cell } = grid;
    const mask = new Uint8Array(cols * rows);
    for (let z = 0; z < rows; z++) {
        for (let x = 0; x < cols; x++) {
            const k = z * cols + x;
            if (isPassable(cell[k])) continue;
            let wall = false;
            for (let dz = -1; dz <= 1 && !wall; dz++) {
                const zz = z + dz;
                if (zz < 0 || zz >= rows) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    const xx = x + dx;
                    if (xx < 0 || xx >= cols || (dx === 0 && dz === 0)) continue;
                    if (isPassable(cell[zz * cols + xx])) {
                        wall = true;
                        break;
                    }
                }
            }
            if (wall) mask[k] = 1;
        }
    }
    return mask;
}

/** Ceiling of a passable cell: its zone, door passages take the higher side. */
function cellCeiling(plan, k) {
    const { grid } = plan;
    const di = grid.door[k];
    if (di >= 0) {
        const d = plan.doors[di];
        return Math.max(plan.rooms[d.a].ceilingY, plan.rooms[d.b].ceilingY);
    }
    const zi = grid.zone[k];
    return zi >= 0 ? plan.rooms[zi].ceilingY : 0;
}

/** Wall rectangles in cells, merged greedily (deterministic order). */
export function wallRects(grid) {
    const mask = wallMask(grid);
    return mergeRects(grid.cols, grid.rows, (x, z) => mask[z * grid.cols + x] === 1);
}

/**
 * G16: wall colliders (merged rects) followed by prop colliders.
 * Returns { colliders, wallCount, propCount }.
 */
export function buildColliders(plan, props) {
    const { grid } = plan;
    const { cols, rows, cell, originX, originZ } = grid;
    const rects = wallRects(grid);
    const colliders = [];
    rects.forEach((r, n) => {
        let top = 0;
        for (let z = Math.max(0, r.z0 - 1); z <= Math.min(rows - 1, r.z1); z++) {
            for (let x = Math.max(0, r.x0 - 1); x <= Math.min(cols - 1, r.x1); x++) {
                const k = z * cols + x;
                if (isPassable(cell[k])) top = Math.max(top, cellCeiling(plan, k));
            }
        }
        colliders.push({
            id: `wall-${n}`,
            type: "wall",
            minX: originX + r.x0,
            maxX: originX + r.x1,
            minZ: originZ + r.z0,
            maxZ: originZ + r.z1,
            top: top + WALL_TOP_EXTRA,
            blocksSight: true,
        });
    });
    let propCount = 0;
    for (const p of props) {
        if (!p.collide) continue;
        colliders.push({
            id: `prop-${p.index}`,
            type: p.kind,
            minX: p.x - p.w / 2,
            maxX: p.x + p.w / 2,
            minZ: p.z - p.d / 2,
            maxZ: p.z + p.d / 2,
            top: p.h,
            blocksSight: p.blocksSight,
        });
        propCount++;
    }
    return { colliders, wallCount: rects.length, propCount, wallRects: rects };
}
