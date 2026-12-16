import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
    MOVE_RADIUS_RATIO as LEGACY_MOVE_RADIUS_RATIO,
    STUCK_PROBE_RATIO as LEGACY_STUCK_PROBE_RATIO,
    headingTowards as legacyHeadingTowards,
} from "../../app/static/js/enemies.js";
import { createCollider } from "../../app/static/js/collision.js";
import { AgentHash } from "../../app/static/js/ai/agent-hash.js";
import {
    MOVE_RADIUS_RATIO,
    SIZE_CLASS,
    SIZE_CLASS_WIDTH,
    STEERING,
    STUCK_PROBE_RATIO,
    sizeClassForRadius,
} from "../../app/static/js/ai/defaults.js";
import { CollisionGrid } from "../../app/static/js/ai/los.js";
import { headingTowards, wrapAngle } from "../../app/static/js/ai/math.js";
import {
    BLOCK,
    afterMove,
    composeDesired,
    createLocomotion,
    createLocomotionProfile,
    queueSpeedLimit,
    separationForce,
    steerStep,
    updateBlocked,
    wallFeelers,
} from "../../app/static/js/ai/steering.js";

const DEG = Math.PI / 180;

describe("invariants shared with enemies.js", () => {
    it("stuck probe is strictly smaller than the movement clearance and matches enemies.js", () => {
        expect(STUCK_PROBE_RATIO).toBeLessThan(MOVE_RADIUS_RATIO);
        expect(MOVE_RADIUS_RATIO).toBe(LEGACY_MOVE_RADIUS_RATIO);
        expect(STUCK_PROBE_RATIO).toBe(LEGACY_STUCK_PROBE_RATIO);
    });

    it.each([0, 45, 90, 135, 180, -135, -90, -45])("headingTowards matches enemies.js and keeps models upright (%i°)", (deg) => {
        const dx = Math.sin(deg * DEG);
        const dz = Math.cos(deg * DEG);
        expect(headingTowards(dx, dz)).toBeCloseTo(legacyHeadingTowards(dx, dz), 12);
        const object = new THREE.Object3D();
        object.rotation.set(0, headingTowards(dx, dz), 0);
        const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(object.quaternion);
        expect(forward.x).toBeCloseTo(dx, 6);
        expect(forward.z).toBeCloseTo(dz, 6);
    });

    it("size classes follow the width table", () => {
        expect(SIZE_CLASS_WIDTH).toEqual([0.8, 1.55, 2.15, 2.6, 3.2]);
        expect(sizeClassForRadius(0.15)).toBe(SIZE_CLASS.SMALL);
        expect(sizeClassForRadius(0.4)).toBe(SIZE_CLASS.SMALL);
        expect(sizeClassForRadius(0.55)).toBe(SIZE_CLASS.MEDIUM);
        expect(sizeClassForRadius(0.85)).toBe(SIZE_CLASS.MEDIUM);
        expect(sizeClassForRadius(1.15)).toBe(SIZE_CLASS.LARGE);
        // hotfix AI-3: the alpha, the shield bearer and the mutant are "heavy" (3 m corridors
        // carry them), only the queen is "huge"
        expect(sizeClassForRadius(1.35)).toBe(SIZE_CLASS.HEAVY);
        expect(sizeClassForRadius(1.55)).toBe(SIZE_CLASS.HEAVY);
        expect(sizeClassForRadius(1.6)).toBe(SIZE_CLASS.HEAVY);
        expect(sizeClassForRadius(2.0)).toBe(SIZE_CLASS.HUGE);
        expect(sizeClassForRadius(2.6)).toBe(SIZE_CLASS.HUGE);
    });
});

describe("kinematic steering", () => {
    const profile = createLocomotionProfile({ walk: 1.5, run: 5, accel: 10, decel: 14, turnRate: 6, turnRateAtRun: 3, moveConeDeg: 35 });

    it("limits acceleration and deceleration per step", () => {
        const loco = createLocomotion(0, 0, 0);
        const dt = 0.05;
        steerStep(loco, 0, 5, profile, dt);
        expect(Math.hypot(loco.vx, loco.vz)).toBeCloseTo(profile.accel * dt, 6);
        for (let step = 0; step < 40; step += 1) steerStep(loco, 0, 5, profile, dt);
        expect(loco.vz).toBeCloseTo(5, 6);
        steerStep(loco, 0, 0, profile, dt);
        expect(loco.vz).toBeCloseTo(5 - profile.decel * dt, 6);
    });

    it("limits the turn rate, slower at run speed", () => {
        const loco = createLocomotion(0, 0, 0);
        const dt = 0.05;
        steerStep(loco, 5, 0, profile, dt); // target heading +90°
        expect(loco.heading).toBeCloseTo(profile.turnRate * dt, 6);
        const running = createLocomotion(0, 0, 0);
        running.vz = 5;
        steerStep(running, 5, 0, profile, dt);
        expect(running.heading).toBeCloseTo(profile.turnRateAtRun * dt, 6);
    });

    it("turns first when the target is outside the move cone (no walking tail-first)", () => {
        const loco = createLocomotion(0, 0, 0);
        const dt = 1 / 60;
        let maxSpeedWhileTurning = 0;
        let steps = 0;
        // Target straight behind (heading +Z, desired −Z).
        while (Math.abs(wrapAngle(Math.PI - loco.heading)) > (35 + 30) * DEG && steps < 600) {
            steerStep(loco, 0, -5, profile, dt);
            steps += 1;
            // Still outside cone + fade after this step's turn: must not have moved.
            if (Math.abs(wrapAngle(Math.PI - loco.heading)) > (35 + 30) * DEG) {
                maxSpeedWhileTurning = Math.max(maxSpeedWhileTurning, Math.hypot(loco.vx, loco.vz));
            }
        }
        expect(steps).toBeGreaterThan(10);
        expect(maxSpeedWhileTurning).toBeLessThan(1e-9);
        for (let step = 0; step < 120; step += 1) steerStep(loco, 0, -5, profile, dt);
        expect(loco.vz).toBeLessThan(-4);
        // Velocity never pointed backwards relative to the heading.
        expect(Math.abs(wrapAngle(headingTowards(loco.vx, loco.vz) - loco.heading))).toBeLessThan(35 * DEG);
    });

    it("types with strafe may side-step without turning", () => {
        const strafer = createLocomotionProfile({ ...profile, strafe: 2, turnRate: 0.001, turnRateAtRun: 0.001 });
        const loco = createLocomotion(0, 0, 0);
        for (let step = 0; step < 60; step += 1) steerStep(loco, 4, 0, strafer, 1 / 60);
        expect(loco.vx).toBeCloseTo(2, 3);
        expect(Math.abs(loco.vz)).toBeLessThan(0.01);
        expect(Math.abs(loco.heading)).toBeLessThan(0.01);
    });

    it("face mode 'look' turns towards a look heading independent of movement", () => {
        const loco = createLocomotion(0, 0, 0);
        for (let step = 0; step < 120; step += 1) steerStep(loco, 0, 0, profile, 1 / 60, Math.PI / 2);
        expect(loco.heading).toBeCloseTo(Math.PI / 2, 6);
    });

    it("composeDesired clips the sum to the gait speed", () => {
        const out = composeDesired({}, 0, 10, 2, 3, 0);
        expect(Math.hypot(out.x, out.z)).toBeCloseTo(2, 6);
        expect(out.x).toBeGreaterThan(0);
        const plain = composeDesired({}, 3, 4, 2);
        expect(plain.x).toBeCloseTo(1.2, 6);
        expect(plain.z).toBeCloseTo(1.6, 6);
    });
});

describe("separation and queueing", () => {
    function hashOf(xs, zs) {
        return new AgentHash().rebuild(xs, zs, xs.length);
    }

    it("separation pushes two overlapping agents apart", () => {
        const xs = [0, 0.3];
        const zs = [0, 0];
        const radii = [0.5, 0.5];
        const out = {};
        const ids = new Int32Array(8);
        for (let step = 0; step < 200; step += 1) {
            const hash = hashOf(xs, zs);
            const forces = [0, 1].map((id) => ({ ...separationForce(id, xs[id], zs[id], radii[id], hash, xs, zs, radii, 0.5, out, ids) }));
            forces.forEach((force, id) => {
                xs[id] += force.x * STEERING.separationWeight * 0.05;
                zs[id] += force.z * STEERING.separationWeight * 0.05;
            });
        }
        expect(Math.hypot(xs[1] - xs[0], zs[1] - zs[0])).toBeGreaterThan(1.0 * 1.0);
        expect(xs[0]).toBeLessThan(0);
        expect(xs[1]).toBeGreaterThan(0.3);
    });

    it("agents on the same spot split in opposite directions", () => {
        const xs = [2, 2];
        const zs = [2, 2];
        const radii = [0.5, 0.5];
        const hash = hashOf(xs, zs);
        const ids = new Int32Array(8);
        const a = { ...separationForce(0, 2, 2, 0.5, hash, xs, zs, radii, 0.5, {}, ids) };
        const b = { ...separationForce(1, 2, 2, 0.5, hash, xs, zs, radii, 0.5, {}, ids) };
        expect(a.x + b.x).toBeCloseTo(0, 6);
        expect(a.z + b.z).toBeCloseTo(0, 6);
        expect(Math.hypot(a.x, a.z)).toBeCloseTo(1, 6);
    });

    it("queues behind a slower neighbour going the same way", () => {
        // Agent 0 heads +Z at 4 m/s; agent 1 is 1 m ahead doing 1.5 m/s the same way.
        const xs = [0, 0.1, 1.2, 0];
        const zs = [0, 1, 0, 1.2];
        const vxs = [0, 0, 0, 0];
        const vzs = [4, 1.5, 1.5, -2];
        const ids = new Int32Array(8);
        const hash = hashOf(xs.slice(0, 2), zs.slice(0, 2));
        expect(queueSpeedLimit(0, 0, 0, 0, 4, hash, xs, zs, vxs, vzs, ids)).toBeCloseTo(1.5, 6);
        // Neighbour beside us (90°) or coming towards us: no cap.
        const beside = hashOf([0, 1.2], [0, 0]);
        expect(queueSpeedLimit(0, 0, 0, 0, 4, beside, [0, 1.2], [0, 0], [0, 0], [4, 1.5], ids)).toBe(Infinity);
        const oncoming = hashOf([0, 0], [0, 1.2]);
        expect(queueSpeedLimit(0, 0, 0, 0, 4, oncoming, [0, 0], [0, 1.2], [0, 0], [4, -2], ids)).toBe(Infinity);
        // A faster neighbour ahead does not slow us down.
        expect(queueSpeedLimit(0, 0, 0, 0, 1, hash, xs, zs, vxs, vzs, ids)).toBe(Infinity);
    });
});

describe("blocking, replanning and rescue", () => {
    it("blocked movement asks for a replan at 0.6 s and a rescue at 2.5 s, once each", () => {
        const loco = createLocomotion(0, 0, 0);
        const dt = 1 / 60;
        const events = [];
        for (let frame = 1; frame <= 200; frame += 1) {
            loco.vx = 0;
            loco.vz = 3; // intends to move…
            const code = afterMove(loco, loco.x, loco.z, dt); // …but the wall keeps it in place
            if (code !== BLOCK.NONE) events.push({ code, t: frame * dt });
        }
        expect(events.map((event) => event.code)).toEqual([BLOCK.REPLAN, BLOCK.RESCUE]);
        expect(events[0].t).toBeCloseTo(STEERING.replanAfter, 1);
        expect(events[1].t).toBeCloseTo(STEERING.rescueAfter, 1);
        expect(events[0].t).toBeGreaterThanOrEqual(STEERING.replanAfter - 1e-9);
        expect(events[1].t).toBeGreaterThanOrEqual(STEERING.rescueAfter - 1e-9);
    });

    it("sliding along a wall (≥ 25 % of the intended move) is not blocking; free movement resets", () => {
        const state = { blocked: 0 };
        expect(updateBlocked(state, 0.1, 0.03, 0.5)).toBe(BLOCK.NONE);
        expect(state.blocked).toBe(0);
        updateBlocked(state, 0.1, 0.01, 0.5);
        expect(state.blocked).toBeCloseTo(0.5, 9);
        updateBlocked(state, 0.1, 0.1, 0.016);
        expect(state.blocked).toBe(0);
        // Standing still on purpose is never "blocked".
        updateBlocked(state, 0, 0, 5);
        expect(state.blocked).toBe(0);
    });

    it("after a move the velocity equals the actual displacement (wall slide)", () => {
        const loco = createLocomotion(0, 0, 0);
        loco.vx = 3;
        loco.vz = 3;
        afterMove(loco, 0.05, 0, 0.05); // collision removed the z part
        expect(loco.vx).toBeCloseTo(1, 9);
        expect(loco.vz).toBeCloseTo(0, 9);
        expect(loco.x).toBe(0.05);
    });
});

describe("wall feelers", () => {
    const wall = createCollider({ id: "w", type: "wall", cx: 0, cz: 1.5, halfW: 10, halfD: 0.2 });
    const grid = new CollisionGrid().build([wall]);
    const isInside = (x, z) => grid.isInside(x, z, STEERING.feelerProbeRadius);

    it("a wall ahead deflects sideways", () => {
        const out = wallFeelers(0, 0, 0, 2.5, isInside, {});
        expect(out.hits & 1).toBe(1);
        expect(Math.abs(out.x)).toBeCloseTo(1, 6);
        expect(out.z).toBeCloseTo(0, 6);
    });

    it("C4: only the forward probe hits → slide to the side of the seek target", () => {
        const left = wallFeelers(0, 0, 0, 2.5, isInside, {}, -1, 1);
        const right = wallFeelers(0, 0, 0, 2.5, isInside, {}, 1, 1);
        expect(left.hits & 1).toBe(1);
        expect(Math.sign(left.x)).toBe(-1);
        expect(Math.sign(right.x)).toBe(1);
    });

    it("a wall on one side steers to the other side", () => {
        // Heading +X with the wall at +Z: the −35° probe (towards +Z) hits.
        const out = wallFeelers(0, 0.85, Math.PI / 2, 2, isInside, {});
        expect(out.hits).toBe(4);
        expect(out.z).toBeLessThan(0); // away from the wall
        const clear = wallFeelers(0, -5, Math.PI / 2, 2, isInside, {});
        expect(clear.hits).toBe(0);
        expect(clear.x).toBe(0);
        expect(clear.z).toBe(0);
    });
});
