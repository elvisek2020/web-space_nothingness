// [B] Room visibility after the performance review (PERF-2, R6): depthOf(roomIndex) per frame
// (−1 invisible, 0 camera zone, n doors away) from a preallocated Int16Array, portal chains
// at most VISIBILITY_RULES.maxDepth deep, and the distance limit from the FogExp2 density.
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { FOG_EXP2_97, visibilityFar } from "../../app/static/js/world/install.js";
import { buildWorldV7 } from "../../app/static/js/world/level-builder.js";
import { VISIBILITY_RULES } from "../../app/static/js/world/visibility.js";

const testMaterial = () => new THREE.MeshBasicMaterial();

function build(sector, seed = 424242 + sector - 1) {
    const ctx = { flags: { test: true }, scene: null, noise: null };
    return buildWorldV7(ctx, LEVEL_CONFIGS[sector - 1], seed, { quality: "low", materialFactory: testMaterial });
}

function cameraAt(x, z, yaw) {
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.05, 180);
    camera.position.set(x, 1.7, z);
    camera.rotation.set(0, yaw, 0, "YXZ");
    camera.updateMatrixWorld();
    return camera;
}

/** Opens every animated door (as if an actor stood in each). */
function openAll(world) {
    const doors = world.runtime.doors;
    for (let i = 0; i < 60; i += 1) {
        for (const door of world.doors) doors.hooks.requestOpen?.(door.id);
        doors.update(1 / 60, null, null);
    }
}

describe("visibility depthOf (R6)", () => {
    it("0 for the camera zone, n for zones n open doors away, −1 for hidden zones", () => {
        const world = build(9);
        openAll(world);
        const visibility = world.visibility;
        const start = world.rooms.findIndex((room) => room.id === world.startRoomId);
        // Before the first update every zone counts as near (no LOD information yet).
        expect(visibility.depthOf(start)).toBe(0);
        expect(visibility.depthOf(-1)).toBe(-1);
        expect(visibility.depthOf(world.rooms.length)).toBe(-1);
        let checked = 0;
        // Several corridor views: every visible zone at depth n > 0 has a visible neighbour at n − 1.
        const corridors = world.rooms.filter((room) => room.zone === "corridor" || room.zone === "junction").slice(0, 12);
        for (const room of corridors) {
            for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
                visibility.update(cameraAt(room.anchor.x, room.anchor.z, yaw), world.collision, 140);
                const camera = world.rooms.findIndex((item) => item.id === room.id);
                expect(visibility.depthOf(camera)).toBe(0);
                world.rooms.forEach((zone, index) => {
                    const depth = visibility.depthOf(index);
                    expect(depth >= 0, zone.id).toBe(visibility.isRoomVisible(index));
                    expect(depth).toBeLessThanOrEqual(VISIBILITY_RULES.maxDepth);
                    if (depth <= 0) return;
                    checked += 1;
                    const parents = world.doors.filter((door) => door.a === zone.id || door.b === zone.id)
                        .map((door) => world.rooms.findIndex((item) => item.id === (door.a === zone.id ? door.b : door.a)))
                        .filter((other) => visibility.depthOf(other) === depth - 1);
                    if (depth < VISIBILITY_RULES.maxDepth) expect(parents.length, `${zone.id} depth ${depth}`).toBeGreaterThan(0);
                });
            }
        }
        expect(checked).toBeGreaterThan(20);
        // Culling off (prewarm): every zone near.
        const restore = visibility.showAll();
        world.rooms.forEach((_, index) => expect(visibility.depthOf(index)).toBe(0));
        restore();
        world.runtime.dispose();
    });

    it("closed doors: only the camera zone has depth 0, the rest −1", () => {
        const world = build(1);
        const visibility = world.visibility;
        const startPoint = world.playerStart;
        visibility.update(cameraAt(startPoint.x, startPoint.z, world.features.playerStart.yaw), world.collision, 100);
        const start = world.rooms.findIndex((room) => room.id === world.startRoomId);
        expect(visibility.depthOf(start)).toBe(0);
        world.rooms.forEach((_, index) => {
            if (visibility.isRoomVisible(index)) expect(visibility.depthOf(index)).toBeGreaterThanOrEqual(0);
            else expect(visibility.depthOf(index)).toBe(-1);
        });
        world.runtime.dispose();
    });

    it("depths are stable across repeated updates of the same view (one buffer, refilled in place)", () => {
        const world = build(5);
        openAll(world);
        const room = world.rooms.find((item) => item.zone === "junction");
        const camera = cameraAt(room.anchor.x, room.anchor.z, 0.7);
        world.visibility.update(camera, world.collision, 120);
        const first = world.rooms.map((_, index) => world.visibility.depthOf(index));
        for (let i = 0; i < 20; i += 1) world.visibility.update(camera, world.collision, 120);
        expect(world.rooms.map((_, index) => world.visibility.depthOf(index))).toEqual(first);
        expect(first.filter((depth) => depth > 0).length).toBeGreaterThan(0);
        world.runtime.dispose();
    });
});

describe("portal limits (PERF-2)", () => {
    it("chains stop at maxDepth ≤ 10 and the far limit follows the FogExp2 density", () => {
        expect(VISIBILITY_RULES.maxDepth).toBeLessThanOrEqual(10);
        expect(VISIBILITY_RULES.maxDepth).toBeGreaterThanOrEqual(8);
        // 1 − e^−(1.873)² ≈ 0.97: from that distance a zone is at least 97 % fog.
        expect(1 - Math.exp(-(FOG_EXP2_97 ** 2))).toBeCloseTo(0.97, 3);
        const exp2 = (density) => ({ fog: Object.assign(new THREE.FogExp2(0x070a0c, density)) });
        expect(visibilityFar(exp2(0.032))).toBeCloseTo(FOG_EXP2_97 / 0.032 + 8, 9);
        expect(visibilityFar(exp2(0.022))).toBeCloseTo(FOG_EXP2_97 / 0.022 + 8, 9);
        expect(visibilityFar(exp2(0.005))).toBe(150); // never past the backdrop sphere
        expect(visibilityFar({ fog: new THREE.Fog(0, 10, 70) })).toBe(78);
        expect(visibilityFar({ fog: null })).toBe(100);
        expect(visibilityFar(null)).toBe(100);
    });

    it("a zone beyond the far limit is not traversed, the same view with a larger limit is", () => {
        const world = build(9);
        openAll(world);
        const visibility = world.visibility;
        let found = false;
        for (const room of world.rooms.filter((item) => item.zone !== "room")) {
            for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
                const camera = cameraAt(room.anchor.x, room.anchor.z, yaw);
                visibility.update(camera, world.collision, 1000);
                const far = visibility.stats().visibleRooms;
                visibility.update(camera, world.collision, 25);
                const near = visibility.stats().visibleRooms;
                expect(near).toBeLessThanOrEqual(far);
                world.rooms.forEach((zone, index) => {
                    if (!visibility.isRoomVisible(index)) return;
                    const b = zone.bounds;
                    const dx = Math.max(b.minX - room.anchor.x, 0, room.anchor.x - b.maxX);
                    const dz = Math.max(b.minZ - room.anchor.z, 0, room.anchor.z - b.maxZ);
                    expect(Math.hypot(dx, dz), zone.id).toBeLessThanOrEqual(25 + 1e-6);
                });
                if (near < far) found = true;
            }
            if (found) break;
        }
        expect(found).toBe(true);
        world.runtime.dispose();
    });
});
