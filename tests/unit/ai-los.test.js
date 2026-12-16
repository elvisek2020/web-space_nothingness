import { describe, expect, it } from "vitest";
import { createCollider, isInsideAnyCollider, localToWorld } from "../../app/static/js/collision.js";
import { CollisionGrid, eyeHeight } from "../../app/static/js/ai/los.js";
import { mulberry32 } from "./ai-helpers.js";

// Independent reference: world-space corners of the (grown) OBB via collision.js
// localToWorld, segment–edge intersections and endpoint containment.
function corners(box, grow = 0) {
    const transform = { x: box.cx, z: box.cz, yaw: box.yaw ?? 0 };
    const hw = box.halfW + grow;
    const hd = box.halfD + grow;
    return [
        localToWorld(-hw, -hd, transform),
        localToWorld(hw, -hd, transform),
        localToWorld(hw, hd, transform),
        localToWorld(-hw, hd, transform),
    ];
}

function cross(ax, az, bx, bz) {
    return ax * bz - az * bx;
}

function segmentsIntersect(p1, p2, q1, q2) {
    const d1 = cross(q2.x - q1.x, q2.z - q1.z, p1.x - q1.x, p1.z - q1.z);
    const d2 = cross(q2.x - q1.x, q2.z - q1.z, p2.x - q1.x, p2.z - q1.z);
    const d3 = cross(p2.x - p1.x, p2.z - p1.z, q1.x - p1.x, q1.z - p1.z);
    const d4 = cross(p2.x - p1.x, p2.z - p1.z, q2.x - p1.x, q2.z - p1.z);
    return d1 * d2 < 0 && d3 * d4 < 0;
}

function pointInPolygon(p, poly) {
    let sign = 0;
    for (let index = 0; index < poly.length; index += 1) {
        const a = poly[index];
        const b = poly[(index + 1) % poly.length];
        const c = cross(b.x - a.x, b.z - a.z, p.x - a.x, p.z - a.z);
        if (Math.abs(c) < 1e-12) continue;
        if (sign === 0) sign = Math.sign(c);
        else if (Math.sign(c) !== sign) return false;
    }
    return true;
}

function referenceHits(box, a, b, grow = 0) {
    const poly = corners(box, grow);
    if (pointInPolygon(a, poly) || pointInPolygon(b, poly)) return true;
    for (let index = 0; index < 4; index += 1) {
        if (segmentsIntersect(a, b, poly[index], poly[(index + 1) % 4])) return true;
    }
    return false;
}

function randomBoxes(rng, count, size = 120) {
    const boxes = [];
    for (let index = 0; index < count; index += 1) {
        boxes.push(createCollider({
            id: `box-${index}`,
            type: "wall",
            cx: rng() * size,
            cz: rng() * size,
            halfW: 0.2 + rng() * 6,
            halfD: 0.2 + rng() * 2,
            yaw: rng() < 0.3 ? 0 : (rng() - 0.5) * Math.PI * 2,
        }));
    }
    return boxes;
}

describe("CollisionGrid line of sight", () => {
    const colliders = [{ id: "wall", type: "wall", minX: -1, maxX: 1, minZ: -10, maxZ: 10 }];
    const grid = new CollisionGrid().build(colliders);

    it("blocks line of sight behind a partition (ported from perception.test.js)", () => {
        expect(grid.losSegment2_5D(-5, 1.2, 0, 5, 1.5, 0)).toBe(false);
        expect(grid.losSegment2_5D(-5, 1.2, 0, -5, 1.5, 8)).toBe(true);
        expect(grid.hasLineOfSight(-5, 0, 5, 0)).toBe(false);
        expect(grid.hasLineOfSight(-5, 0, -5, 8)).toBe(true);
    });

    it("does not see the player through cover (ported canEnemySeePlayer case)", () => {
        const eye = eyeHeight(0.8);
        expect(eye).toBeCloseTo(0.8 * 0.72 + 0.4, 6);
        expect(grid.losSegment2_5D(-6, eye, 0, 6, 1.7 - 0.2, 0)).toBe(false);
    });

    it("tests oriented boxes in their own frame (yaw)", () => {
        // A thin 10 m wall rotated 45°: its AABB hull covers (±3.6, ±3.6) but the
        // corner of the hull is empty.
        const wall = createCollider({ id: "diag", type: "wall", cx: 0, cz: 0, halfW: 5, halfD: 0.2, yaw: Math.PI / 4 });
        const diagonal = new CollisionGrid().build([wall]);
        expect(diagonal.hasLineOfSight(-6, 0, 6, 0)).toBe(false);
        // Through the empty corners of the AABB hull: clear.
        expect(referenceHits(wall, { x: 2.2, z: 3.4 }, { x: 3.4, z: 2.2 })).toBe(false);
        expect(diagonal.hasLineOfSight(2.2, 3.4, 3.4, 2.2)).toBe(true);
        const corner = [{ x: -3.4, z: -2.6 }, { x: -2.6, z: -3.4 }];
        expect(referenceHits(wall, corner[0], corner[1])).toBe(false);
        expect(diagonal.hasLineOfSight(corner[0].x, corner[0].z, corner[1].x, corner[1].z)).toBe(true);
    });

    it("matches an independent segment–OBB reference on random scenes (DDA covers every cell)", () => {
        for (let seed = 1; seed <= 6; seed += 1) {
            const rng = mulberry32(seed * 977);
            const boxes = randomBoxes(rng, 60);
            const scene = new CollisionGrid().build(boxes);
            for (let query = 0; query < 400; query += 1) {
                const a = { x: -20 + rng() * 160, z: -20 + rng() * 160 };
                const b = { x: -20 + rng() * 160, z: -20 + rng() * 160 };
                const expected = !boxes.some((box) => referenceHits(box, a, b));
                expect(scene.hasLineOfSight(a.x, a.z, b.x, b.z)).toBe(expected);
            }
        }
    });

    it("low crate (top 1.0) does not block 1.6 → 1.6 m but blocks 0.5 → 0.6 m", () => {
        const crate = createCollider({ id: "crate", type: "prop", cx: 0, cz: 0, halfW: 0.6, halfD: 0.6 });
        crate.top = 1.0;
        const scene = new CollisionGrid().build([crate]);
        expect(scene.losSegment2_5D(-5, 1.6, 0, 5, 1.6, 0)).toBe(true);
        expect(scene.losSegment2_5D(-5, 0.5, 0, 5, 0.6, 0)).toBe(false);
        // A rising line: still below the top at the near edge (blocked), above it
        // over the whole crate when it starts higher (clear).
        expect(scene.losSegment2_5D(-1, 0.5, 0, 5, 3, 0)).toBe(false);
        expect(scene.losSegment2_5D(-1, 0.9, 0, 5, 3, 0)).toBe(true);
        // Flat sight ignores heights.
        expect(scene.hasLineOfSight(-5, 0, 5, 0)).toBe(false);
    });

    it("blocksSight: false lets sight through but still blocks movement clearance", () => {
        const grate = createCollider({ id: "grate", type: "prop", cx: 0, cz: 0, halfW: 0.3, halfD: 4 });
        grate.blocksSight = false;
        const scene = new CollisionGrid().build([grate]);
        expect(scene.losSegment2_5D(-5, 1, 0, 5, 1, 0)).toBe(true);
        expect(scene.hasLineOfSight(-5, 0, 5, 0)).toBe(true);
        expect(scene.thickClear(-5, 0, 5, 0, 0.3)).toBe(false);
    });

    it("tests every collider once per ray (stamp counter)", () => {
        // A 60 m wall beside the ray sits in every cell the ray crosses.
        const longWall = createCollider({ id: "long", type: "wall", cx: 30, cz: 1.2, halfW: 30, halfD: 0.2 });
        const scene = new CollisionGrid().build([longWall]);
        expect(scene.cellsX).toBeGreaterThan(10);
        expect(scene.losSegment2_5D(0, 1, 0, 60, 1, 0)).toBe(true);
        expect(scene.lastRayTests).toBe(1);
        const raysBefore = scene.rays;
        scene.hasLineOfSight(0, 0, 60, 0);
        expect(scene.lastRayTests).toBe(1);
        expect(scene.rays).toBe(raysBefore + 1);
    });

    it("ignores hull-shell colliders by default", () => {
        const shell = createCollider({ id: "hull", type: "hull-shell", cx: 0, cz: 0, halfW: 50, halfD: 50 });
        const scene = new CollisionGrid().build([shell]);
        expect(scene.count).toBe(0);
        expect(scene.hasLineOfSight(-5, 0, 5, 0)).toBe(true);
    });
});

describe("CollisionGrid thickClear and isInside", () => {
    it("checks corridor clearance for a given radius", () => {
        // Corridor 3 m wide along X (inner faces at z = ±1.5), narrowed to
        // ±0.8 by two bumps around x = 10.
        const walls = [
            createCollider({ id: "n", type: "wall", cx: 10, cz: 2, halfW: 12, halfD: 0.5 }),
            createCollider({ id: "s", type: "wall", cx: 10, cz: -2, halfW: 12, halfD: 0.5 }),
            createCollider({ id: "bn", type: "wall", cx: 10, cz: 1.15, halfW: 0.5, halfD: 0.35 }),
            createCollider({ id: "bs", type: "wall", cx: 10, cz: -1.15, halfW: 0.5, halfD: 0.35 }),
        ];
        const scene = new CollisionGrid().build(walls);
        expect(scene.thickClear(0, 0, 20, 0, 0.7)).toBe(true);
        expect(scene.thickClear(0, 0, 20, 0, 1.0)).toBe(false);
        expect(scene.thickClear(0, 0, 6, 0, 1.4)).toBe(true);
        expect(scene.thickClear(0, 0, 20, 1.2, 0.5)).toBe(false);
    });

    it("an agent touching a wall can still slide along it", () => {
        const wall = createCollider({ id: "w", type: "wall", cx: 0, cz: 1, halfW: 10, halfD: 0.5 });
        const scene = new CollisionGrid().build([wall]);
        const r = 0.6;
        // Agent centre exactly r from the wall face (z = 0.5 − r).
        expect(scene.thickClear(-5, 0.5 - r, 5, 0.5 - r, r)).toBe(true);
        // ...but never through it.
        expect(scene.thickClear(-5, 0.5 - r, -5, 3, r)).toBe(false);
    });

    it("C4: an agent pinned on a corner sees no short cut past it (getting closer is blocked)", () => {
        // wall below a 2 m doorway: box x −12..−11, z −20.5..−14.5; agent touching its corner
        const wall = createCollider({ id: "w", type: "wall", cx: -11.5, cz: -17.5, halfW: 0.5, halfD: 3 });
        const scene = new CollisionGrid().build([wall]);
        const r = 0.52;
        // a cut through the corner region (the old rule tested the solid box only)
        expect(scene.thickClear(-10.88, -13.99, -16, -15, r)).toBe(false);
        // through the middle of the doorway and away from the wall: clear
        expect(scene.thickClear(-10.88, -13.99, -13, -13.4, r)).toBe(true);
        expect(scene.thickClear(-10.88, -13.99, -9, -13.5, r)).toBe(true);
    });

    it("matches a grown-box reference on random scenes", () => {
        const rng = mulberry32(4242);
        const boxes = randomBoxes(rng, 50);
        const scene = new CollisionGrid().build(boxes);
        let compared = 0;
        for (let query = 0; query < 2000 && compared < 400; query += 1) {
            const r = 0.2 + rng() * 1.3;
            const a = { x: rng() * 120, z: rng() * 120 };
            const b = { x: a.x + (rng() - 0.5) * 30, z: a.z + (rng() - 0.5) * 30 };
            // Reference excludes starts inside a grown box (special start rule).
            if (boxes.some((box) => referenceHits(box, a, a, r))) continue;
            compared += 1;
            const expected = !boxes.some((box) => referenceHits(box, a, b, r));
            expect(scene.thickClear(a.x, a.z, b.x, b.z, r)).toBe(expected);
        }
        expect(compared).toBeGreaterThan(100);
    });

    it("isInside agrees with collision.js isInsideAnyCollider", () => {
        const rng = mulberry32(77);
        const boxes = randomBoxes(rng, 40);
        const scene = new CollisionGrid().build(boxes);
        for (let query = 0; query < 1000; query += 1) {
            const x = rng() * 120;
            const z = rng() * 120;
            const r = rng() * 1.5;
            expect(scene.isInside(x, z, r)).toBe(isInsideAnyCollider({ x, z }, r, boxes));
        }
    });

    it("rebuilds when colliders change and keeps the version", () => {
        const scene = new CollisionGrid().build([], 1);
        expect(scene.hasLineOfSight(0, 0, 10, 0)).toBe(true);
        scene.build([createCollider({ id: "barrel", type: "barrel", cx: 5, cz: 0, halfW: 0.5, halfD: 0.5 })], 2);
        expect(scene.version).toBe(2);
        expect(scene.hasLineOfSight(0, 0, 10, 0)).toBe(false);
    });
});
