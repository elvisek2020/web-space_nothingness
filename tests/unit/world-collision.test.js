// [B] v7 WorldCollision (02 §13, 05 §4.2): the static grid of collision.js,
// createGridCollision (moveCircle, line of sight, doors, shots, dynamic colliders,
// raycastCircle of 01 §6.1 #4). Pure Node: v7 WorldData without three.
import { beforeAll, describe, expect, it } from "vitest";

import { GAME_CONFIG } from "../../app/static/js/config.js";
import {
    buildStaticGrid,
    circleIntersectsObb,
    createCollider,
    moveWithSubsteps,
    queryStaticGrid,
    queryStaticGridBox,
    queryStaticGridRect,
} from "../../app/static/js/collision.js";
import { COLLISION_METHODS, DOOR_STATE, V7_COLLISION_METHODS } from "../../app/static/js/world/contract.js";
import { createGridCollision } from "../../app/static/js/world/collision-world.js";
import { box, lcg, syntheticWorld, worldFor } from "./world-helpers.js";

const idsOf = (list, count = list.length) => list.slice(0, count).map((c) => c.id).sort();

function bruteRect(colliders, minX, maxX, minZ, maxZ) {
    return colliders.filter((c) => !(c.maxX < minX || c.minX > maxX || c.maxZ < minZ || c.minZ > maxZ)).map((c) => c.id).sort();
}

/**
 * Two rooms split by a partition at x ∈ [−0.5, 0.5] with a 2 m bulkhead (door-0,
 * z ∈ [−1, 1]); room B is split again by a zero-depth hatch line at x = 5 (door-2);
 * door-1 is an open portal. Room A holds a low crate and a tall rack.
 */
function twoRooms() {
    const walls = [
        box("north", "wall", -10, 10, -6, -5),
        box("south", "wall", -10, 10, 5, 6),
        box("west", "wall", -10, -9, -5, 5),
        box("east", "wall", 9, 10, -5, 5),
        box("partition-n", "wall", -0.5, 0.5, -5, -1),
        box("partition-s", "wall", -0.5, 0.5, 1, 5),
    ];
    const props = [
        box("crate", "crate", -6.5, -5.5, 2.5, 3.5, { top: 0.9, blocksSight: false }),
        box("rack", "rack", -6.5, -5.5, -4, -2, { top: 3, blocksSight: true }),
    ];
    const doors = [
        { id: "door-0", index: 0, kind: "bulkhead", axis: "z", x: 0, z: 0, width: 2, rect: { minX: -0.5, maxX: 0.5, minZ: -1, maxZ: 1 } },
        { id: "door-1", index: 1, kind: "open", axis: "z", x: 7, z: 0, width: 2, rect: { minX: 7, maxX: 7, minZ: -1, maxZ: 1 } },
        { id: "door-2", index: 2, kind: "bulkhead", axis: "z", x: 5, z: 0, width: 10, rect: { minX: 5, maxX: 5, minZ: -5, maxZ: 5 } },
    ];
    const source = syntheticWorld({
        originX: -10,
        originZ: -6,
        width: 20,
        depth: 12,
        walls,
        props,
        doors,
        roomCount: 3,
        roomOf: (x) => (x < 0.5 ? 0 : x < 5 ? 1 : 2),
    });
    return { source, collision: createGridCollision(source) };
}

describe("collision.js static grid (02 §13)", () => {
    const random = lcg(2026);
    const colliders = [];
    for (let i = 0; i < 400; i++) {
        const x = -60 + random() * 120;
        const z = -45 + random() * 90;
        const w = random() < 0.1 ? 4 + random() * 30 : 0.2 + random() * 3;
        const d = random() < 0.1 ? 4 + random() * 30 : 0.2 + random() * 3;
        colliders.push(box(`c-${i}`, "prop", x - w / 2, x + w / 2, z - d / 2, z + d / 2));
    }

    it("queryStaticGrid returns exactly the brute-force AABB overlap set", () => {
        for (const cell of [6, 2.5, 17]) {
            const grid = buildStaticGrid(colliders, cell);
            const out = [];
            for (let q = 0; q < 1500; q++) {
                const x = -70 + random() * 140;
                const z = -55 + random() * 110;
                const r = random() * 9;
                const count = queryStaticGrid(grid, x, z, r, out);
                expect(count).toBe(out.length);
                expect(idsOf(out)).toEqual(bruteRect(colliders, x - r, x + r, z - r, z + r));
            }
        }
    });

    it("rect and box queries agree with brute force; trim = false keeps the array", () => {
        const grid = buildStaticGrid(colliders);
        const out = [];
        const queryBox = new Float64Array(4);
        for (let q = 0; q < 800; q++) {
            const minX = -70 + random() * 140;
            const minZ = -55 + random() * 110;
            const maxX = minX + random() * 25;
            const maxZ = minZ + random() * 25;
            const expected = bruteRect(colliders, minX, maxX, minZ, maxZ);
            expect(idsOf(out, queryStaticGridRect(grid, minX, maxX, minZ, maxZ, out))).toEqual(expected);
            queryBox.set([minX, maxX, minZ, maxZ]);
            out.length = 0;
            out.push(...colliders.slice(0, 50)); // stale entries beyond `count` stay untouched
            const count = queryStaticGridBox(grid, queryBox, out, false);
            expect(idsOf(out, count)).toEqual(expected);
            expect(out.length).toBe(Math.max(50, count));
        }
    });

    it("handles touching edges, queries outside the grid and an empty list", () => {
        const grid = buildStaticGrid([box("a", "wall", 0, 6, 0, 6), box("b", "wall", 6, 12, 0, 6)]);
        const out = [];
        expect(idsOf(out, queryStaticGrid(grid, 6, 3, 0, out))).toEqual(["a", "b"]); // closed overlap
        expect(queryStaticGrid(grid, 100, 100, 5, out)).toBe(0);
        expect(queryStaticGrid(grid, -100, -100, 5, out)).toBe(0);
        const empty = buildStaticGrid([]);
        expect(queryStaticGrid(empty, 0, 0, 50, out)).toBe(0);
        // Stamp wrap-around keeps de-duplication working.
        grid.mark = 0xfffffffe;
        expect(idsOf(out, queryStaticGrid(grid, 6, 3, 1, out))).toEqual(["a", "b"]);
        expect(idsOf(out, queryStaticGrid(grid, 6, 3, 1, out))).toEqual(["a", "b"]);
    });
});

describe("createGridCollision on a hand-made world", () => {
    it("implements WorldCollision plus the v7 methods", () => {
        const { collision, source } = twoRooms();
        [...COLLISION_METHODS, ...V7_COLLISION_METHODS].forEach((name) => expect(typeof collision[name], name).toBe("function"));
        expect(collision.colliders).toBe(source.colliders);
        expect(collision.bounds).toBe(source.bounds);
        expect(collision.version).toBe(0);
        expect(collision.doorCount).toBe(3);
    });

    it("answers isWalkable and roomAt in O(1) from walkGrid", () => {
        const { collision } = twoRooms();
        expect(collision.isWalkable(-5, 0)).toBe(true);
        expect(collision.isWalkable(0, 3)).toBe(false); // partition
        expect(collision.isWalkable(0, 0)).toBe(true); // door passage
        expect(collision.isWalkable(-6, -3)).toBe(true); // floor under the rack (cell 2)
        expect(collision.isWalkable(-30, 0)).toBe(false);
        expect(collision.roomAt(-5, 0)).toBe("room-0");
        expect(collision.roomAt(3, 0)).toBe("room-1");
        expect(collision.roomAt(7, 0)).toBe("room-2");
        expect(collision.roomAt(0, 3)).toBeNull();
        expect(collision.roomAt(50, 50)).toBeNull();
    });

    it("line of sight: walls block, the open door does not, the thick ray respects the jamb", () => {
        const { collision } = twoRooms();
        expect(collision.hasLineOfSight(-5, 4, 3, 4)).toBe(false);
        expect(collision.hasLineOfSight(-5, 0, 3, 0)).toBe(true);
        expect(collision.hasLineOfSight(-5, 0, 3, 0, 0.5)).toBe(true);
        expect(collision.hasLineOfSight(-5, 0.7, 3, 0.7, 0.2)).toBe(true);
        expect(collision.hasLineOfSight(-5, 0.7, 3, 0.7, 0.5)).toBe(false); // +0.5 ray runs into the jamb
        expect(collision.hasLineOfSight(-4, 1, -4, 1)).toBe(true);
        expect(collision.hasLineOfSight(-8.5, -4.5, 8.5, 4.5)).toBe(false); // diagonal through the partition
    });

    it("line of sight: a low crate does not block, a tall rack does", () => {
        const { collision } = twoRooms();
        expect(collision.hasLineOfSight(-8, 3, -4, 3)).toBe(true);
        expect(collision.hasLineOfSight(-8, -3, -4, -3)).toBe(false);
        expect(collision.hasLineOfSight(-8, -1.9, -4, -1.9)).toBe(true); // 0.1 m beside the rack
        expect(collision.hasLineOfSight(-8, -1.9, -4, -1.9, 0.5)).toBe(false);
        expect(collision.hasLineOfSight(-6, -6.5 + 1.6, -6, -1)).toBe(false); // from below through the rack
    });

    it("line of sight: closed or locked doors block, opening restores it", () => {
        const { collision } = twoRooms();
        expect(collision.setDoorState(0, "closed")).toBe(true);
        expect(collision.getDoorState("door-0")).toBe(DOOR_STATE.CLOSED);
        expect(collision.hasLineOfSight(-5, 0, 3, 0)).toBe(false);
        expect(collision.hasLineOfSight(-3, 0, -0.2, 0)).toBe(true); // ends in the passage before the leaf
        expect(collision.setDoorState("door-0", DOOR_STATE.LOCKED)).toBe(true);
        expect(collision.hasLineOfSight(-5, 0.5, 3, -0.5)).toBe(false);
        expect(collision.setDoorState(0, "open")).toBe(true);
        expect(collision.hasLineOfSight(-5, 0, 3, 0)).toBe(true);
    });

    it("line of sight: a closed zero-depth hatch blocks rays that cross its line", () => {
        const { collision } = twoRooms();
        expect(collision.hasLineOfSight(2, 0, 8, 0)).toBe(true);
        collision.setDoorState(2, "closed");
        expect(collision.hasLineOfSight(2, 0, 8, 0)).toBe(false);
        expect(collision.hasLineOfSight(2, -3, 8, 4)).toBe(false);
        expect(collision.hasLineOfSight(2, 0, 4.9, 3)).toBe(true);
        expect(collision.hasLineOfSight(5.1, 0, 8, 0)).toBe(true);
    });

    it("open portals never close; unknown doors and states are rejected", () => {
        const { collision } = twoRooms();
        const version = collision.doorVersion;
        expect(collision.setDoorState(1, "closed")).toBe(false);
        expect(collision.getDoorState(1)).toBe(DOOR_STATE.OPEN);
        expect(collision.setDoorState(9, "closed")).toBe(false);
        expect(collision.setDoorState("door-x", "closed")).toBe(false);
        expect(collision.setDoorState(0, "ajar")).toBe(false);
        expect(collision.setDoorState(0, 7)).toBe(false);
        expect(collision.doorVersion).toBe(version);
        expect(collision.setDoorState(0, "closed")).toBe(true);
        expect(collision.setDoorState(0, "closed")).toBe(false);
        expect(collision.doorVersion).toBe(version + 1);
    });

    it("unlocked doors never block movement; closed doors block shots (passage, ±0.5 m at hatches)", () => {
        const { collision } = twoRooms();
        const out = { x: 0, z: 0 };
        collision.setDoorState(0, "closed");
        collision.setDoorState(2, "locked");
        expect(collision.isBlocked(0, 0, 0.1)).toBe(false);
        expect(collision.isShotBlocked(0, 0, 0.1)).toBe(true);
        expect(collision.isShotBlocked(0.4, 0.9, 0.05)).toBe(true);
        expect(collision.isShotBlocked(5.3, 2, 0.1)).toBe(true);
        expect(collision.isShotBlocked(6, 2, 0.1)).toBe(false);
        expect(collision.isShotBlocked(-0.7, 3, 0.25)).toBe(true); // wall
        const moved = collision.moveCircle(-3, 0, 6, 0, 0.45, out);
        expect(moved).toBe(out);
        expect(out.x).toBeCloseTo(3, 9);
        collision.setDoorState(0, "open");
        expect(collision.isShotBlocked(0, 0, 0.1)).toBe(false);
    });

    it("isDoorShotBlocked (R1): only closed or locked doors, never walls, props or dynamic colliders", () => {
        const { collision } = twoRooms();
        // All doors open: nothing blocks, a wall or a prop alone does not count either.
        expect(collision.isDoorShotBlocked(0, 0, 0.1)).toBe(false);
        expect(collision.isDoorShotBlocked(-0.7, 3, 0.25)).toBe(false); // partition wall
        expect(collision.isDoorShotBlocked(-6, 3, 0.2)).toBe(false); // low crate
        expect(collision.isShotBlocked(-6, 3, 0.2)).toBe(true);
        collision.addDynamic(box("barrel", "barrel", 2, 3, -0.5, 0.5, { top: 1.2, blocksSight: false }));
        expect(collision.isDoorShotBlocked(2.5, 0, 0.1)).toBe(false);
        // Closed deep door: the whole passage; locked zero-depth hatch: ±0.5 m around its line.
        collision.setDoorState(0, "closed");
        collision.setDoorState(2, "locked");
        expect(collision.isDoorShotBlocked(0, 0, 0.1)).toBe(true);
        expect(collision.isDoorShotBlocked(0.4, 0.9, 0.05)).toBe(true);
        expect(collision.isDoorShotBlocked(-0.62, 0, 0.1)).toBe(false); // just outside the passage
        expect(collision.isDoorShotBlocked(-0.55, 0, 0.1)).toBe(true); // circle reaches into it
        expect(collision.isDoorShotBlocked(5.3, 2, 0.1)).toBe(true);
        expect(collision.isDoorShotBlocked(4.45, 2, 0.1)).toBe(true);
        expect(collision.isDoorShotBlocked(6, 2, 0.1)).toBe(false);
        expect(collision.isDoorShotBlocked(7, 0, 0.1)).toBe(false); // open portal never closes
        collision.setDoorState(0, "open");
        expect(collision.isDoorShotBlocked(0, 0, 0.1)).toBe(false);
        collision.setDoorState(2, "open");
        expect(collision.isDoorShotBlocked(5, 0, 0.3)).toBe(false);
    });

    it("isDoorShotBlocked agrees with the door part of isShotBlocked in the v7 S1 world", async () => {
        const { world } = await worldFor(1, 424242);
        const c = world.collision;
        const random = lcg(77);
        world.doors.forEach((door, index) => {
            if (door.kind !== "open" && index % 2 === 0) c.setDoorState(door.id, index % 4 === 0 ? "locked" : "closed");
        });
        let blocked = 0;
        for (const door of world.doors) {
            for (let k = 0; k < 12; k++) {
                const x = door.x + (random() - 0.5) * 4;
                const z = door.z + (random() - 0.5) * 4;
                const r = 0.05 + random() * 0.3;
                const doorHit = c.isDoorShotBlocked(x, z, r);
                const staticHit = c.isBlocked(x, z, r);
                if (doorHit) blocked++;
                // isShotBlocked = isBlocked || door part.
                expect(c.isShotBlocked(x, z, r), `${door.id} ${x} ${z}`).toBe(staticHit || doorHit);
            }
        }
        expect(blocked).toBeGreaterThan(10);
    });

    it("moveCircle (allocation-free probe) matches moveWithSubsteps, also against a rotated dynamic box", () => {
        const { collision, source } = twoRooms();
        const rotated = createCollider({ id: "turret", type: "turret", cx: -3, cz: 2, halfW: 0.6, halfD: 0.3, yaw: 0.7 });
        collision.addDynamic(rotated);
        const random = lcg(5150);
        const out = { x: 0, z: 0 };
        for (let i = 0; i < 400; i++) {
            const x = -8 + random() * 16;
            const z = -4 + random() * 8;
            const dx = (random() - 0.5) * 6;
            const dz = (random() - 0.5) * 6;
            const r = 0.1 + random() * 0.4;
            if (collision.isBlocked(x, z, r)) continue;
            collision.moveCircle(x, z, dx, dz, r, out);
            const ref = moveWithSubsteps({ x, z }, { x: dx, z: dz }, r, source.colliders, source.bounds, GAME_CONFIG.world.collisionSubstep);
            expect(out.x, `case ${i}`).toBeCloseTo(ref.x, 9);
            expect(out.z, `case ${i}`).toBeCloseTo(ref.z, 9);
        }
    });

    it("moveCircleFrom (input in one record, PERF-4) equals moveCircle, also with the input as `out`", () => {
        const { collision } = twoRooms();
        collision.addDynamic(createCollider({ id: "turret", type: "turret", cx: -3, cz: 2, halfW: 0.6, halfD: 0.3, yaw: 0.7 }));
        const random = lcg(808);
        const out = { x: 0, z: 0 };
        const input = { x: 0, z: 0, dx: 0, dz: 0, radius: 0 };
        for (let i = 0; i < 300; i++) {
            input.x = -8 + random() * 16;
            input.z = -4 + random() * 8;
            input.dx = (random() - 0.5) * 6;
            input.dz = (random() - 0.5) * 6;
            input.radius = 0.1 + random() * 0.4;
            const want = collision.moveCircle(input.x, input.z, input.dx, input.dz, input.radius, { x: 0, z: 0 });
            expect(collision.moveCircleFrom(input, out)).toBe(out);
            expect(out).toEqual(want);
            // In place: the record ends at the new position, delta and radius untouched.
            const { dx, dz, radius } = input;
            collision.moveCircleFrom(input, input);
            expect(input).toEqual({ x: want.x, z: want.z, dx, dz, radius });
        }
        expect(collision.moveCircleFrom({ x: -5, z: 0, dx: 0, dz: 0, radius: 0.3 })).toEqual({ x: -5, z: 0 });
    });

    it("dynamic colliders: version, movement, nearbyColliders, sight only with blocksSight", () => {
        const { collision, source } = twoRooms();
        const out = { x: 0, z: 0 };
        const barrel = box("barrel", "barrel", 2, 3, -0.5, 0.5, { top: 1.2, blocksSight: false });
        const lockedDoor = box("locked", "door", 6, 6.5, -5, 5, { top: 6, blocksSight: true });
        const before = source.colliders.length;
        collision.addDynamic(barrel);
        expect(collision.version).toBe(1);
        expect(source.colliders).toHaveLength(before + 1);
        expect(collision.isBlocked(2.5, 0, 0.1)).toBe(true);
        expect(collision.moveCircle(1, 0, 3, 0, 0.45, out).x).toBeLessThan(2 - 0.45 + 1e-9);
        expect(collision.hasLineOfSight(1, 0, 4, 0)).toBe(true); // low barrel
        collision.addDynamic(lockedDoor);
        expect(collision.hasLineOfSight(4, 0, 8, 0)).toBe(false);
        const near = [];
        expect(idsOf(near, collision.nearbyColliders(4, 0, 2.2, near))).toEqual(["barrel", "locked"]);
        collision.removeDynamic(lockedDoor);
        collision.removeDynamic(barrel);
        collision.removeDynamic(barrel); // unknown: no change, still bumps the version
        expect(collision.version).toBe(5);
        expect(source.colliders).toHaveLength(before);
        expect(collision.isBlocked(2.5, 0, 0.1)).toBe(false);
        expect(collision.hasLineOfSight(4, 0, 8, 0)).toBe(true);
        // removeDynamic never touches static colliders.
        collision.removeDynamic(source.colliders[0]);
        expect(source.colliders).toHaveLength(before);
    });
});

describe("dynamic colliders in the typed mirror (PERF-4)", () => {
    // The hot paths read dynamic colliders from typed arrays rebuilt on addDynamic/removeDynamic
    // (records of mixed shapes: barrels, turret, door locks). The answers must stay those of
    // the collider records, also past the first capacity (16) and after removals.
    const shapes = (index, x, z) => {
        if (index % 3 === 0) return { id: `barrel-${index}`, type: "barrel", minX: x - 0.4, maxX: x + 0.4, minZ: z - 0.4, maxZ: z + 0.4 };
        if (index % 3 === 1) return createCollider({ id: `turret-${index}`, type: "turret", cx: x, cz: z, halfW: 0.5, halfD: 0.25, yaw: 0.3 + index * 0.37 });
        return box(`lock-${index}`, "door-locked", x - 0.3, x + 0.3, z - 0.5, z + 0.5, { top: 3, blocksSight: true });
    };

    it("isBlocked, moveCircle, raycastCircle, sight and nearbyColliders match the records for 40 colliders, also after removals", () => {
        const { collision, source } = twoRooms();
        const random = lcg(4242);
        const added = [];
        for (let index = 0; index < 40; index += 1) {
            const collider = shapes(index, -8 + random() * 16, -4 + random() * 8);
            collision.addDynamic(collider);
            added.push(collider);
        }
        const out = { x: 0, z: 0 };
        const hit = {};
        const near = [];
        const check = (tag) => {
            const dynamic = source.colliders.filter((c) => added.includes(c));
            for (let i = 0; i < 300; i += 1) {
                const x = -8.5 + random() * 17;
                const z = -4.5 + random() * 9;
                const r = 0.1 + random() * 0.4;
                const brute = source.colliders.some((c) => circleIntersectsObb(x, z, r, c));
                expect(collision.isBlocked(x, z, r), `${tag} isBlocked ${i}`).toBe(brute);
                const want = dynamic.filter((c) => !(c.maxX < x - r - 1 || c.minX > x + r + 1 || c.maxZ < z - r - 1 || c.minZ > z + r + 1)).map((c) => c.id).sort();
                const got = idsOf(near, collision.nearbyColliders(x, z, r + 1, near)).filter((id) => /^(barrel|turret|lock)-/.test(id));
                expect(got, `${tag} nearby ${i}`).toEqual(want);
                if (brute) continue;
                const dx = (random() - 0.5) * 4;
                const dz = (random() - 0.5) * 4;
                collision.moveCircle(x, z, dx, dz, r, out);
                const ref = moveWithSubsteps({ x, z }, { x: dx, z: dz }, r, source.colliders, source.bounds, GAME_CONFIG.world.collisionSubstep);
                expect(out.x, `${tag} move ${i}`).toBeCloseTo(ref.x, 9);
                expect(out.z, `${tag} move ${i}`).toBeCloseTo(ref.z, 9);
                // A swept circle never passes a point where the sampled circle is blocked by a record.
                const bx = x + dx;
                const bz = z + dz;
                let sampled = null;
                for (let k = 1; k <= 200 && sampled === null; k += 1) {
                    const t = k / 200;
                    if (dynamic.some((c) => circleIntersectsObb(x + (bx - x) * t, z + (bz - z) * t, r, c))) sampled = t;
                }
                const found = collision.raycastCircle(x, z, bx, bz, r, hit);
                if (sampled !== null) {
                    expect(found, `${tag} ray ${i}`).toBe(true);
                    expect(hit.t, `${tag} ray ${i}`).toBeLessThanOrEqual(sampled + 1e-9);
                }
                // Sight: only records with blocksSight block, by their hull box.
                const blockers = dynamic.filter((c) => c.blocksSight === true);
                const free = collision.hasLineOfSight(x, z, bx, bz, 0);
                if (free) {
                    for (const c of blockers) {
                        const mx = (c.minX + c.maxX) / 2;
                        const mz = (c.minZ + c.maxZ) / 2;
                        // The centre of a blocking hull is never strictly between the two ends of a free ray.
                        const along = ((mx - x) * (bx - x) + (mz - z) * (bz - z)) / Math.max(1e-9, (bx - x) ** 2 + (bz - z) ** 2);
                        const off = Math.abs((mx - x) * (bz - z) - (mz - z) * (bx - x)) / Math.max(1e-9, Math.hypot(bx - x, bz - z));
                        expect(along > 0.02 && along < 0.98 && off < 1e-6, `${tag} sight ${i} ${c.id}`).toBe(false);
                    }
                }
            }
        };
        check("40 colliders");
        // Remove every second collider (the mirror is rebuilt, nothing stale is read).
        for (let index = 0; index < added.length; index += 2) collision.removeDynamic(added[index]);
        const left = added.filter((_, index) => index % 2 === 1);
        added.length = 0;
        added.push(...left);
        check("after removals");
        for (const collider of left) collision.removeDynamic(collider);
        added.length = 0;
        expect(collision.isBlocked(2.5, 0, 0.1)).toBe(false);
        expect(collision.hasLineOfSight(1, 0, 4, 0)).toBe(true);
    });

    it("a sight-blocking dynamic box blocks exactly the rays through its hull", () => {
        const { collision } = twoRooms();
        const lock = box("lock", "door-locked", 2, 2.5, -1, 1, { top: 3, blocksSight: true });
        const low = { id: "barrel", type: "barrel", minX: 3, maxX: 3.6, minZ: -0.3, maxZ: 0.3 };
        collision.addDynamic(low);
        collision.addDynamic(lock);
        expect(collision.hasLineOfSight(1, 0, 4, 0)).toBe(false);
        expect(collision.hasLineOfSight(1, 1.5, 4, 1.5)).toBe(true); // beside the hull
        expect(collision.hasLineOfSight(1, 1, 4, 1)).toBe(true); // grazing its face
        collision.removeDynamic(lock);
        expect(collision.hasLineOfSight(1, 0, 4, 0)).toBe(true); // the barrel does not block sight
    });
});

describe("raycastCircle (01 §6.1 #4, B6)", () => {
    it("hits walls, closed doors and dynamic colliders at the grown face, with the face normal", () => {
        const { collision } = twoRooms();
        const hit = {};
        // West wall x ∈ [−10, −9]: the circle centre stops 0.2 m before it.
        expect(collision.raycastCircle(-5, 0, -12, 0, 0.2, hit)).toBe(true);
        expect(hit.colliderType).toBe("wall");
        expect(hit.x).toBeCloseTo(-8.8, 9);
        expect(hit.z).toBeCloseTo(0, 9);
        expect(hit.t).toBeCloseTo(3.8 / 7, 9);
        expect([hit.nx, hit.nz]).toEqual([1, 0]);
        // Through the bulkhead passage (x ∈ [−0.5, 0.5], z ∈ [−1, 1]): free while open.
        expect(collision.raycastCircle(-3, 0, 3, 0, 0.1, hit)).toBe(false);
        collision.setDoorState(0, "closed");
        expect(collision.raycastCircle(-3, 0, 3, 0, 0.1, hit)).toBe(true);
        expect(hit.colliderType).toBe("door");
        expect(hit.x).toBeCloseTo(-0.6, 9);
        expect([hit.nx, hit.nz]).toEqual([-1, 0]);
        collision.setDoorState(0, "open");
        // Locked hatch line at x = 5 blocks ±0.5 m.
        collision.setDoorState(2, "locked");
        expect(collision.raycastCircle(3, 2, 7, 2, 0.1, hit)).toBe(true);
        expect(hit.x).toBeCloseTo(4.4, 9);
        collision.setDoorState(2, "open");
        expect(collision.raycastCircle(3, 2, 7, 2, 0.1, hit)).toBe(false);
        // Dynamic barrel; a start inside reports t = 0. Without `out` only the boolean.
        const barrel = box("barrel", "barrel", 2, 3, -0.5, 0.5, { top: 1.2, blocksSight: false });
        collision.addDynamic(barrel);
        expect(collision.raycastCircle(1, 0, 4, 0, 0.1, hit)).toBe(true);
        expect(hit.colliderType).toBe("barrel");
        expect(hit.x).toBeCloseTo(1.9, 9);
        expect(collision.raycastCircle(2.5, 0, 4, 0, 0.1, hit)).toBe(true);
        expect(hit.t).toBe(0);
        expect(collision.raycastCircle(1, 0, 4, 0, 0.1)).toBe(true);
        collision.removeDynamic(barrel);
        // Parallel to a face and outside: no hit; zero-length segment in free space: no hit.
        expect(collision.raycastCircle(-8, -4.5, -1, -4.5, 0.2, hit)).toBe(false);
        expect(collision.raycastCircle(-3, 0, -3, 0, 0.2, hit)).toBe(false);
    });

    it("rotated dynamic boxes: the sweep never misses what sampling finds and stays within √2·r", () => {
        const { collision } = twoRooms();
        const random = lcg(71);
        const yawed = createCollider({ id: "turret", type: "turret", cx: 3, cz: 0, halfW: 0.8, halfD: 0.4, yaw: 0.6 });
        collision.addDynamic(yawed);
        const hit = {};
        let hits = 0;
        for (let k = 0; k < 400; k += 1) {
            const angle = random() * Math.PI * 2;
            const ax = 3 + Math.cos(angle) * 3;
            const az = Math.sin(angle) * 3;
            const bx = 3 + (random() - 0.5) * 1.5;
            const bz = (random() - 0.5) * 1.5;
            const radius = 0.05 + random() * 0.3;
            let sampled = null;
            for (let i = 0; i <= 600; i += 1) {
                const t = i / 600;
                if (circleIntersectsObb(ax + (bx - ax) * t, az + (bz - az) * t, radius, yawed)) {
                    sampled = t;
                    break;
                }
            }
            const found = collision.raycastCircle(ax, az, bx, bz, radius, hit);
            if (sampled !== null) {
                expect(found).toBe(true);
                expect(hit.t).toBeLessThanOrEqual(sampled + 1e-9);
            }
            if (found && hit.colliderType === "turret") {
                hits += 1;
                expect(circleIntersectsObb(hit.x, hit.z, radius * Math.SQRT2 + 1e-6, yawed)).toBe(true);
                expect(Math.hypot(hit.nx, hit.nz)).toBeCloseTo(1, 9);
            }
        }
        expect(hits).toBeGreaterThan(100);
    });
});

describe("createGridCollision on v7 worlds", () => {
    const worlds = [];
    beforeAll(async () => {
        for (const [sector, seed] of [[1, 11], [5, 55], [9, 99]]) worlds.push({ sector, ...(await worldFor(sector, seed)) });
    });

    it("moveCircle = moveWithSubsteps on the same data (static + dynamic colliders, bounds)", () => {
        for (const { sector, world } of worlds) {
            const random = lcg(sector * 17);
            const { collision } = world;
            const barrel = box("barrel-test", "barrel", world.playerStart.x + 1.5, world.playerStart.x + 2.2, world.playerStart.z - 0.35, world.playerStart.z + 0.35);
            collision.addDynamic(barrel);
            const out = { x: 0, z: 0 };
            let p = { x: world.playerStart.x, z: world.playerStart.z };
            for (let step = 0; step < 3000; step++) {
                if (step % 300 === 0) {
                    const s = world.spawnPoints[(step / 300) % world.spawnPoints.length];
                    p = { x: s.x, z: s.z };
                }
                const dx = (random() - 0.5) * 3;
                const dz = (random() - 0.5) * 3;
                const r = step % 4 === 0 ? 1.15 : GAME_CONFIG.player.radius;
                const expected = moveWithSubsteps(p, { x: dx, z: dz }, r, world.collision.colliders, world.bounds, GAME_CONFIG.world.collisionSubstep);
                const actual = collision.moveCircle(p.x, p.z, dx, dz, r, out);
                expect(actual).toBe(out); // the caller's object: no allocation
                if (actual.x !== expected.x || actual.z !== expected.z) {
                    expect({ sector, step, x: actual.x, z: actual.z }).toEqual({ sector, step, x: expected.x, z: expected.z });
                }
                p = expected;
            }
            collision.removeDynamic(barrel);
        }
    });

    it("isBlocked and nearbyColliders equal brute force over the collision colliders", () => {
        for (const { sector, world } of worlds) {
            const random = lcg(sector * 31);
            const { collision, bounds } = world;
            const near = [];
            for (let q = 0; q < 1500; q++) {
                const x = bounds.minX + random() * (bounds.maxX - bounds.minX);
                const z = bounds.minZ + random() * (bounds.maxZ - bounds.minZ);
                const r = random() * 4;
                const count = collision.nearbyColliders(x, z, r, near);
                expect(idsOf(near, count)).toEqual(bruteRect(world.collision.colliders, x - r, x + r, z - r, z + r));
                const blocked = world.collision.colliders.some((c) => {
                    const cx = Math.max(c.minX, Math.min(x, c.maxX));
                    const cz = Math.max(c.minZ, Math.min(z, c.maxZ));
                    return (x - cx) ** 2 + (z - cz) ** 2 < r * r;
                });
                expect(collision.isBlocked(x, z, r)).toBe(blocked);
            }
        }
    });

    it("hasLineOfSight = exact reference (empty cells and sight-blocking colliders on the segment)", () => {
        const segmentHits = (ax, az, bx, bz, c) => {
            let t0 = 0;
            let t1 = 1;
            for (const [a, d, lo, hi] of [[ax, bx - ax, c.minX, c.maxX], [az, bz - az, c.minZ, c.maxZ]]) {
                if (Math.abs(d) < 1e-12) {
                    if (a <= lo || a >= hi) return false;
                    continue;
                }
                const ta = Math.min((lo - a) / d, (hi - a) / d);
                const tb = Math.max((lo - a) / d, (hi - a) / d);
                t0 = Math.max(t0, ta);
                t1 = Math.min(t1, tb);
                if (t0 >= t1) return false;
            }
            return t0 < t1;
        };
        for (const { sector, world } of worlds) {
            const random = lcg(sector * 43);
            const grid = world.walkGrid;
            const floor = [];
            for (let k = 0; k < grid.cells.length; k++) if (grid.cells[k] === 1) floor.push(k);
            const sight = world.collision.colliders.filter((c) => c.blocksSight);
            let visible = 0;
            for (let q = 0; q < 1200; q++) {
                const pick = () => {
                    const k = floor[Math.floor(random() * floor.length)];
                    return {
                        x: grid.originX + ((k % grid.cols) + 0.1 + 0.8 * random()) * 0.5,
                        z: grid.originZ + (Math.floor(k / grid.cols) + 0.1 + 0.8 * random()) * 0.5,
                    };
                };
                const a = pick();
                const b = random() < 0.5 ? pick() : { x: a.x + (random() - 0.5) * 24, z: a.z + (random() - 0.5) * 24 };
                if (b.x < grid.originX || b.z < grid.originZ || b.x > grid.originX + grid.cols * 0.5 || b.z > grid.originZ + grid.rows * 0.5) continue;
                let blocked = sight.some((c) => segmentHits(a.x, a.z, b.x, b.z, c));
                const c0 = Math.floor((Math.min(a.x, b.x) - grid.originX) / 0.5);
                const c1 = Math.floor((Math.max(a.x, b.x) - grid.originX) / 0.5);
                const r0 = Math.floor((Math.min(a.z, b.z) - grid.originZ) / 0.5);
                const r1 = Math.floor((Math.max(a.z, b.z) - grid.originZ) / 0.5);
                for (let row = r0; row <= r1 && !blocked; row++) {
                    for (let col = c0; col <= c1 && !blocked; col++) {
                        if (grid.cells[row * grid.cols + col] !== 0) continue;
                        const x0 = grid.originX + col * 0.5;
                        const z0 = grid.originZ + row * 0.5;
                        if (segmentHits(a.x, a.z, b.x, b.z, { minX: x0, maxX: x0 + 0.5, minZ: z0, maxZ: z0 + 0.5 })) blocked = true;
                    }
                }
                const actual = world.collision.hasLineOfSight(a.x, a.z, b.x, b.z);
                if (actual === blocked) expect({ sector, q, a, b, actual }).toEqual({ sector, q, a, b, actual: !blocked });
                if (actual) visible++;
            }
            expect(visible).toBeGreaterThan(100);
        }
    });

    it("closed doors cut the line of sight between the two zones of every closable door", () => {
        for (const { world } of worlds) {
            const { collision } = world;
            let tested = 0;
            for (const door of world.doors) {
                if (door.kind === "open") continue;
                const n = door.axis === "x" ? { x: 0, z: 1 } : { x: 1, z: 0 };
                const depth = door.axis === "x" ? door.rect.maxZ - door.rect.minZ : door.rect.maxX - door.rect.minX;
                const reach = depth / 2 + 0.7;
                const a = { x: door.x - n.x * reach, z: door.z - n.z * reach };
                const b = { x: door.x + n.x * reach, z: door.z + n.z * reach };
                expect(collision.hasLineOfSight(a.x, a.z, b.x, b.z), door.id).toBe(true);
                collision.setDoorState(door.id, "closed");
                expect(collision.hasLineOfSight(a.x, a.z, b.x, b.z), door.id).toBe(false);
                expect(collision.isShotBlocked(door.x, door.z, 0.1), door.id).toBe(true);
                expect(collision.isBlocked(door.x, door.z, 0.1), door.id).toBe(false);
                collision.setDoorState(door.id, "open");
                tested++;
            }
            expect(tested).toBeGreaterThan(20);
        }
    });

    it("raycastCircle agrees with isShotBlocked sampled along random segments", () => {
        for (const { sector, world } of worlds) {
            const random = lcg(sector * 29);
            const { collision, bounds } = world;
            const hit = {};
            let hits = 0;
            let tested = 0;
            for (let k = 0; tested < 300 && k < 3000; k += 1) {
                const ax = bounds.minX + random() * (bounds.maxX - bounds.minX);
                const az = bounds.minZ + random() * (bounds.maxZ - bounds.minZ);
                if (!collision.isWalkable(ax, az)) continue;
                tested += 1;
                const angle = random() * Math.PI * 2;
                const length = 0.3 + random() * 3;
                const bx = ax + Math.cos(angle) * length;
                const bz = az + Math.sin(angle) * length;
                const radius = 0.05 + random() * 0.25;
                let sampled = null;
                for (let i = 0; i <= 300; i += 1) {
                    const t = i / 300;
                    if (collision.isShotBlocked(ax + (bx - ax) * t, az + (bz - az) * t, radius)) {
                        sampled = t;
                        break;
                    }
                }
                const found = collision.raycastCircle(ax, az, bx, bz, radius, hit);
                if (sampled !== null) {
                    expect(found, `S${sector} ${ax},${az} → ${bx},${bz}`).toBe(true);
                    expect(hit.t).toBeLessThanOrEqual(sampled + 1e-9);
                }
                if (found) {
                    hits += 1;
                    expect(collision.isShotBlocked(hit.x, hit.z, radius * Math.SQRT2 + 1e-3)).toBe(true);
                }
            }
            expect(hits).toBeGreaterThan(20);
        }
    });

    it("roomAt and isWalkable read the plan's walk grid", () => {
        for (const { world, plan } of worlds) {
            for (const room of world.rooms) {
                expect(world.collision.roomAt(room.anchor.x, room.anchor.z)).toBe(room.id);
                expect(world.collision.isWalkable(room.anchor.x, room.anchor.z)).toBe(true);
            }
            const wall = world.collision.colliders.find((c) => c.type === "wall");
            expect(world.collision.isWalkable((wall.minX + wall.maxX) / 2, (wall.minZ + wall.maxZ) / 2)).toBe(false);
            expect(world.walkGrid.cells).toBe(plan.walk.cells);
        }
    });
});
