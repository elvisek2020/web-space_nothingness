import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
    PORTAL_DEFAULTS,
    PortalVisibility,
    clipPolygonW,
    createPortalScratch,
    createRect,
    distanceToBounds,
    intersectRect,
    isInsideDoorway,
    isRectEmpty,
    multiplyMat4,
    polygonToNdcRect,
    portalCorners,
    projectPortal,
    transformPoints,
} from "../../app/static/js/render/room-visibility.js";

/*
 * Test station (top view, x to the right, z downwards), floor 0, ceiling 3.2:
 *
 *   z  0 ┌──────────┬──────────┐
 *        │    A     ╪    D     │   door AD: x=10, z=5, axis "z"
 *   z 10 ├────╪─────┴──────────┘   door AB: x=5,  z=10, axis "x"
 *        │    B     │
 *   z 20 ├─╪────────┤              door BC: x=1.5, z=20, axis "x"  (offset to the left)
 *        │    C     │              door BE: x=5,   z=20 would be centred (see chain test)
 *   z 30 └──────────┘
 */
function room(id, minX, maxX, minZ, maxZ, extra = {}) {
    return {
        id,
        bounds: { minX, maxX, minZ, maxZ },
        floorY: 0,
        ceilingY: 3.2,
        ...extra,
    };
}

function station({ bcX = 1.5 } = {}) {
    return {
        generator: "v7",
        rooms: [
            room("A", 0, 10, 0, 10),
            room("B", 0, 10, 10, 20),
            room("C", 0, 10, 20, 30),
            room("D", 10, 20, 0, 10),
        ],
        doors: [
            { id: "AB", a: "A", b: "B", x: 5, z: 10, width: 2, axis: "x", kind: "open" },
            { id: "BC", a: "B", b: "C", x: bcX, z: 20, width: 2, axis: "x", kind: "bulkhead" },
            { id: "AD", a: "A", b: "D", x: 10, z: 5, width: 2, axis: "z", kind: "open" },
        ],
    };
}

/** Camera at (x, 1.6, z) looking horizontally towards (tx, tz); returns { camera, viewProj }. */
function view(x, z, tx, tz, { fov = 75, aspect = 16 / 10, far = 70 } = {}) {
    const camera = new THREE.PerspectiveCamera(fov, aspect, 0.05, far);
    camera.position.set(x, 1.6, z);
    // three.js cameras look along -Z; forward after a yaw θ is (-sin θ, -cos θ)
    camera.rotation.set(0, Math.atan2(-(tx - x), -(tz - z)), 0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    const viewProj = new Float64Array(16);
    multiplyMat4(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, viewProj);
    return { camera, viewProj };
}

function visibleIds(visibility) {
    return [...visibility.visibleRooms].sort();
}

describe("matrix and clipping helpers", () => {
    it("multiplyMat4 matches THREE.Matrix4.multiplyMatrices", () => {
        const { camera } = view(3, 4, 8, 9);
        const expected = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        const out = new Float64Array(16);
        multiplyMat4(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, out);
        expected.elements.forEach((value, index) => expect(out[index]).toBeCloseTo(value, 10));
        // aliasing out with an input is allowed
        const a = Array.from(camera.projectionMatrix.elements);
        multiplyMat4(a, camera.matrixWorldInverse.elements, a);
        expected.elements.forEach((value, index) => expect(a[index]).toBeCloseTo(value, 10));
    });

    it("transformPoints matches Vector4.applyMatrix4", () => {
        const { viewProj } = view(0, 0, 0, 10);
        const points = [1, 2, 7, -3, 0.5, 4];
        const out = new Float64Array(8);
        transformPoints(viewProj, points, 2, out);
        const matrix = new THREE.Matrix4().fromArray(viewProj);
        const v = new THREE.Vector4(1, 2, 7, 1).applyMatrix4(matrix);
        expect([out[0], out[1], out[2], out[3]].map((n) => +n.toFixed(9))).toEqual(v.toArray().map((n) => +n.toFixed(9)));
    });

    it("portalCorners spans the opening along its axis", () => {
        const out = new Float64Array(12);
        portalCorners({ x: 5, z: 10, width: 2, axis: "x" }, 0, 2.7, out);
        expect(Array.from(out)).toEqual([4, 0, 10, 6, 0, 10, 6, 2.7, 10, 4, 2.7, 10]);
        portalCorners({ x: 10, z: 5, width: 2, axis: "z" }, 0.5, 3, out);
        expect(Array.from(out)).toEqual([10, 0.5, 4, 10, 0.5, 6, 10, 3, 6, 10, 3, 4]);
    });

    it("clipPolygonW keeps everything in front and cuts corners behind the camera", () => {
        const output = new Float64Array(32);
        const front = [0, 0, 0, 1, 1, 0, 0, 2, 1, 1, 0, 2, 0, 1, 0, 1];
        expect(clipPolygonW(front, 4, 0.01, output)).toBe(4);
        expect(Array.from(output.slice(0, 16))).toEqual(front);

        // two vertices behind (w < 0): the quad becomes a quad with w >= minW everywhere
        const straddling = [-1, -1, 0, -1, 1, -1, 0, 1, 1, 1, 0, 1, -1, 1, 0, -1];
        const count = clipPolygonW(straddling, 4, 0.01, output);
        expect(count).toBe(4);
        for (let i = 0; i < count; i += 1) {
            expect(output[i * 4 + 3]).toBeGreaterThanOrEqual(0.01 - 1e-12);
        }
        // one vertex behind: pentagon
        const oneBehind = [0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 0, 1, 0, 1, 0, -1];
        expect(clipPolygonW(oneBehind, 4, 0.01, output)).toBe(5);

        const behind = [0, 0, 0, -1, 1, 0, 0, -2, 1, 1, 0, -1, 0, 1, 0, -0.5];
        expect(clipPolygonW(behind, 4, 0.01, output)).toBe(0);
    });

    it("polygonToNdcRect divides by w and bounds the polygon", () => {
        const rect = createRect();
        expect(polygonToNdcRect([1, 1, 0, 2, -2, 0.5, 0, 2, 0, -1, 0, 1], 3, rect)).toBe(true);
        expect(rect).toEqual({ minX: -1, minY: -1, maxX: 0.5, maxY: 0.5 });
        expect(polygonToNdcRect([], 0, rect)).toBe(false);
    });

    it("intersectRect and isRectEmpty", () => {
        const out = createRect();
        expect(intersectRect(createRect(-1, -1, 0.5, 0.5), createRect(0, 0, 1, 1), out)).toBe(true);
        expect(out).toEqual({ minX: 0, minY: 0, maxX: 0.5, maxY: 0.5 });
        expect(intersectRect(createRect(-1, -1, -0.5, 1), createRect(0, -1, 1, 1), out)).toBe(false);
        expect(isRectEmpty(out)).toBe(true);
        expect(isRectEmpty(createRect(0, 0, 0, 1))).toBe(true);
        // aliasing
        const a = createRect(-1, -1, 1, 1);
        intersectRect(a, createRect(-0.5, -0.5, 2, 2), a);
        expect(a).toEqual({ minX: -0.5, minY: -0.5, maxX: 1, maxY: 1 });
    });

    it("isInsideDoorway and distanceToBounds", () => {
        const door = { x: 5, z: 10, width: 2, axis: "x" };
        expect(isInsideDoorway(5.5, 10.4, door)).toBe(true);
        expect(isInsideDoorway(5.5, 10.7, door)).toBe(false);
        expect(isInsideDoorway(6.5, 10, door)).toBe(false);
        const side = { x: 10, z: 5, width: 2, axis: "z" };
        expect(isInsideDoorway(9.6, 5.9, side)).toBe(true);
        expect(distanceToBounds(5, 5, { minX: 0, maxX: 10, minZ: 0, maxZ: 10 })).toBe(0);
        expect(distanceToBounds(13, 14, { minX: 0, maxX: 10, minZ: 0, maxZ: 10 })).toBe(5);
    });
});

describe("projectPortal", () => {
    it("projects a door straight ahead around the screen centre", () => {
        const { viewProj } = view(5, 5, 5, 10);
        const rect = createRect();
        expect(projectPortal(viewProj, { x: 5, z: 10, width: 2, axis: "x" }, 0, 2.7, rect, createPortalScratch()))
            .toBe(true);
        expect(rect.minX).toBeLessThan(0);
        expect(rect.maxX).toBeGreaterThan(0);
        expect(rect.maxX).toBeCloseTo(-rect.minX, 6);
    });

    it("returns false for a door fully behind the camera", () => {
        const { viewProj } = view(5, 5, 5, 0);
        expect(projectPortal(viewProj, { x: 5, z: 10, width: 2, axis: "x" }, 0, 2.7, createRect(), createPortalScratch()))
            .toBe(false);
    });

    it("clips a door corner behind the camera instead of mirroring it", () => {
        // camera 0.8 m in front of the door plane (outside the doorway rule), looking along +x:
        // the left corner (x = 4) is behind the camera, the right one (x = 6) in front
        const { viewProj } = view(4.5, 9.2, 10, 9.2);
        const rect = createRect();
        expect(projectPortal(viewProj, { x: 5, z: 10, width: 2, axis: "x" }, 0, 2.7, rect, createPortalScratch()))
            .toBe(true);
        // the door is to the right of the view direction (+z is to the right when looking along +x)
        expect(rect.maxX).toBeGreaterThan(1);
        expect(rect.minX).toBeGreaterThan(-1);
        expect(rect.minY).toBeLessThan(0);
        expect(rect.maxY).toBeGreaterThan(0);

        // without clipping the corner behind the camera flips to the wrong side
        const scratch = createPortalScratch();
        portalCorners({ x: 5, z: 10, width: 2, axis: "x" }, 0, 2.7, scratch.corners);
        transformPoints(viewProj, scratch.corners, 4, scratch.clip);
        const naive = createRect();
        polygonToNdcRect(scratch.clip, 4, naive);
        expect(naive.minX).toBeLessThan(rect.minX);
    });
});

describe("PortalVisibility", () => {
    it("camera in A facing the door to B sees B; with its back to the door it does not", () => {
        const visibility = new PortalVisibility(station({ bcX: 5 }));
        expect(visibility.enabled).toBe(true);
        let { viewProj } = view(5, 5, 5, 10);
        visibility.update(viewProj, 5, 5, "A", 70);
        expect(visibleIds(visibility)).toEqual(["A", "B", "C"]);
        expect(visibility.isRoomVisible(1)).toBe(true);
        expect(visibility.isRoomVisible(3)).toBe(false); // D is 90° to the side

        ({ viewProj } = view(5, 5, 5, 0));
        visibility.update(viewProj, 5, 5, "A", 70);
        expect(visibleIds(visibility)).toEqual(["A"]);
        expect(visibility.visibleCount).toBe(1);
    });

    it("narrows the rectangle along a chain A → B → C", () => {
        // BC is offset to the left: from (1, 2) the door BC is straight ahead, but it can only be
        // seen through the window that door AB leaves at z = 20 (x ∈ [7.75, 12.25])
        const visibility = new PortalVisibility(station({ bcX: 1.5 }));
        const { viewProj } = view(1, 2, 1, 12);
        visibility.update(viewProj, 1, 2, "A", 70);
        expect(visibleIds(visibility)).toEqual(["A", "B"]);

        // with the doors aligned the chain continues to C
        const aligned = new PortalVisibility(station({ bcX: 5 }));
        const centred = view(5, 2, 5, 12);
        aligned.update(centred.viewProj, 5, 2, "A", 70);
        expect(visibleIds(aligned)).toEqual(["A", "B", "C"]);
    });

    it("camera standing in a doorway sees the room behind the door even when looking along the wall", () => {
        const visibility = new PortalVisibility(station());
        // in door AB (0.3 m from its plane), looking along the wall to -x: the portal is edge-on
        const { viewProj } = view(5, 10.3, 0, 10.3);
        visibility.update(viewProj, 5, 10.3, "B", 70);
        expect(visibility.visibleRooms.has("A")).toBe(true);
        expect(visibility.visibleRooms.has("B")).toBe(true);
        // same pose 2.3 m away from the door plane: the opening is outside the frustum
        const away = view(5, 12.3, 0, 12.3);
        visibility.update(away.viewProj, 5, 12.3, "B", 70);
        expect(visibility.visibleRooms.has("A")).toBe(false);
    });

    it("sees through a door whose corner is behind the camera", () => {
        const visibility = new PortalVisibility(station());
        const { viewProj } = view(4.5, 9.2, 10, 9.2);
        visibility.update(viewProj, 4.5, 9.2, "A", 70);
        expect(visibility.visibleRooms.has("B")).toBe(true);
    });

    it("closed doors stop the traversal", () => {
        const input = station({ bcX: 5 });
        const closed = new Set(["AB"]);
        const isDoorOpen = vi.fn((id) => !closed.has(id));
        const visibility = new PortalVisibility({ ...input, isDoorOpen });
        const { viewProj } = view(5, 5, 5, 10);
        visibility.update(viewProj, 5, 5, "A", 70);
        expect(visibleIds(visibility)).toEqual(["A"]);
        expect(isDoorOpen).toHaveBeenCalledWith("AB");
        closed.clear();
        visibility.update(viewProj, 5, 5, "A", 70);
        expect(visibleIds(visibility)).toEqual(["A", "B", "C"]);
    });

    it("skips rooms farther than the far plane", () => {
        const visibility = new PortalVisibility(station({ bcX: 5 }));
        const { viewProj } = view(5, 2, 5, 12);
        visibility.update(viewProj, 5, 2, "A", 15);
        expect(visibleIds(visibility)).toEqual(["A", "B"]); // C starts 18 m away
    });

    it("activeRooms adds every neighbour of the camera room", () => {
        const visibility = new PortalVisibility(station({ bcX: 5 }));
        const { viewProj } = view(5, 5, 5, 0);
        visibility.update(viewProj, 5, 5, "A", 70);
        expect([...visibility.activeRooms].sort()).toEqual(["A", "B", "D"]);
        expect(visibility.activeFlags[2]).toBe(0);
    });

    it("keeps the last known room when roomAt returns null", () => {
        const visibility = new PortalVisibility(station({ bcX: 5 }));
        const { viewProj } = view(5, 5, 5, 10);
        visibility.update(viewProj, 5, 5, "A", 70);
        visibility.update(viewProj, 5, 5, null, 70);
        expect(visibility.currentRoomIndex).toBe(0);
        expect(visibleIds(visibility)).toEqual(["A", "B", "C"]);
    });

    it("unknown camera room with no history shows everything", () => {
        const visibility = new PortalVisibility(station());
        const { viewProj } = view(5, 5, 5, 10);
        visibility.update(viewProj, 5, 5, null, 70);
        expect(visibility.visibleCount).toBe(4);
    });

    it("is disabled (everything visible) for worlds without doors", () => {
        const noDoors = new PortalVisibility({ generator: "v7", rooms: station().rooms, doors: [] });
        expect(noDoors.enabled).toBe(false);
        expect(visibleIds(noDoors)).toEqual(["A", "B", "C", "D"]);
        const { viewProj } = view(5, 5, 5, 0);
        noDoors.update(viewProj, 5, 5, "A", 70);
        expect(noDoors.visibleCount).toBe(4);
        expect(noDoors.activeRooms.size).toBe(4);
    });

    it("terminates on loops and respects the per-room visit and portal test caps", () => {
        // 3 × 3 grid of rooms with doors between all neighbours (many loops)
        const rooms = [];
        const doors = [];
        for (let row = 0; row < 3; row += 1) {
            for (let col = 0; col < 3; col += 1) {
                rooms.push(room(`r${row}${col}`, col * 6, col * 6 + 6, row * 6, row * 6 + 6));
                if (col > 0) {
                    doors.push({ id: `h${row}${col}`, a: `r${row}${col - 1}`, b: `r${row}${col}`,
                        x: col * 6, z: row * 6 + 3, width: 2, axis: "z", kind: "open" });
                }
                if (row > 0) {
                    doors.push({ id: `v${row}${col}`, a: `r${row - 1}${col}`, b: `r${row}${col}`,
                        x: col * 6 + 3, z: row * 6, width: 2, axis: "x", kind: "open" });
                }
            }
        }
        const visibility = new PortalVisibility({ generator: "v7", rooms, doors }, { maxPortalTests: 10 });
        const { viewProj } = view(3, 3, 15, 15, { fov: 100 });
        visibility.update(viewProj, 3, 3, "r00", 70);
        expect(visibility.portalTests).toBeLessThanOrEqual(10);
        expect(visibility.visibleRooms.has("r00")).toBe(true);
        expect(visibility.visibleRooms.has("r01")).toBe(true);
        expect(visibility.visibleRooms.has("r10")).toBe(true);
        expect(visibility.visibleCount).toBeGreaterThan(3);

        const unlimited = new PortalVisibility({ generator: "v7", rooms, doors });
        unlimited.update(viewProj, 3, 3, "r00", 70);
        expect(unlimited.portalTests).toBeLessThanOrEqual(PORTAL_DEFAULTS.maxPortalTests);
        unlimited._visits.forEach((visits) => expect(visits).toBeLessThanOrEqual(PORTAL_DEFAULTS.maxVisitsPerRoom));
    });

    it("reuses its output sets and only rebuilds them when visibility changes", () => {
        const visibility = new PortalVisibility(station({ bcX: 5 }));
        const visibleSet = visibility.visibleRooms;
        const activeSet = visibility.activeRooms;
        const { viewProj } = view(5, 5, 5, 10);
        expect(visibility.update(viewProj, 5, 5, "A", 70)).toBe(visibleSet);
        const clearSpy = vi.spyOn(visibleSet, "clear");
        visibility.update(viewProj, 5, 5, "A", 70);
        expect(clearSpy).not.toHaveBeenCalled();
        const back = view(5, 5, 5, 0);
        visibility.update(back.viewProj, 5, 5, "A", 70);
        expect(clearSpy).toHaveBeenCalledTimes(1);
        expect(visibility.visibleRooms).toBe(visibleSet);
        expect(visibility.activeRooms).toBe(activeSet);
    });

    it("ignores doors that reference unknown rooms", () => {
        const input = station();
        input.doors.push({ id: "ghost", a: "A", b: "nowhere", x: 0, z: 5, width: 2, axis: "z", kind: "open" });
        const visibility = new PortalVisibility(input);
        const { viewProj } = view(5, 5, 0, 5);
        expect(() => visibility.update(viewProj, 5, 5, "A", 70)).not.toThrow();
        expect(visibleIds(visibility)).toEqual(["A"]);
    });
});
