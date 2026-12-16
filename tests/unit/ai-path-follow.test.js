import { describe, expect, it } from "vitest";
import { createCollider } from "../../app/static/js/collision.js";
import { MOVE_RADIUS_RATIO } from "../../app/static/js/ai/defaults.js";
import { CollisionGrid } from "../../app/static/js/ai/los.js";
import {
    PathFollower,
    arrivalRadius,
    canChaseDirectly,
    cornerRadius,
    lookaheadDistance,
    predictTarget,
    stringPull,
} from "../../app/static/js/ai/path-follow.js";
import { PathService } from "../../app/static/js/ai/path-service.js";
import { createLocomotion, createLocomotionProfile, steerStep } from "../../app/static/js/ai/steering.js";
import { gridGraph, mulberry32, pointSegmentDistance } from "./ai-helpers.js";

describe("string pulling", () => {
    const xs = [0, 4, 8, 12, 16, 20];
    const zs = [0, 0, 0, 0, 0, 0];

    it("skips waypoints that are directly reachable (stub LOS), at most 4 ahead", () => {
        let rays = 0;
        const clear = () => {
            rays += 1;
            return true;
        };
        const out = stringPull(0, 0, xs, zs, 0, xs.length, 0.5, clear);
        expect(out.index).toBe(3);
        expect(out.rays).toBe(3);
        expect(rays).toBe(3);
        expect(stringPull(0, 0, xs, zs, 4, xs.length, 0.5, clear).index).toBe(5);
        expect(stringPull(0, 0, xs, zs, 5, xs.length, 0.5, clear).rays).toBe(0);
    });

    it("never skips a waypoint hidden behind an obstacle", () => {
        // Waypoint 1 is hidden; waypoint 2 would be visible but must not be taken.
        const hidden = new Set([1]);
        const clear = (ax, az, bx) => !hidden.has(xs.indexOf(bx));
        const out = stringPull(0, 0, xs, zs, 0, xs.length, 0.5, clear);
        expect(out.index).toBe(0);
        expect(out.rays).toBe(1);
    });

    it("with real geometry the chosen waypoint is always reachable", () => {
        // Wall between the agent and the goal; the path goes around its end.
        const wall = createCollider({ id: "w", type: "wall", cx: 5, cz: 0, halfW: 0.3, halfD: 6 });
        const grid = new CollisionGrid().build([wall]);
        const px = [0, 0, 5, 10, 10];
        const pz = [0, 8, 8, 8, 0];
        const radius = 0.8 * MOVE_RADIUS_RATIO;
        const clear = (ax, az, bx, bz, r) => grid.thickClear(ax, az, bx, bz, r);
        const follower = new PathFollower().setPoints(px, pz);
        follower.repull(0, 0, radius, clear);
        expect(follower.target).toBe(1);
        expect(grid.thickClear(0, 0, px[follower.target], pz[follower.target], radius)).toBe(true);
        expect(grid.thickClear(0, 0, 10, 0, radius)).toBe(false);
        // Past the end of the wall the goal is in sight.
        follower.repull(7, 8, radius, clear);
        expect(follower.target).toBe(4);
    });
});

describe("pure pursuit", () => {
    function polylineDistance(point, agentX, agentZ, follower) {
        let best = pointSegmentDistance(point.x, point.z, agentX, agentZ, follower.xs[follower.target], follower.zs[follower.target]);
        for (let index = follower.target; index < follower.count - 1; index += 1) {
            best = Math.min(
                best,
                pointSegmentDistance(point.x, point.z, follower.xs[index], follower.zs[index], follower.xs[index + 1], follower.zs[index + 1]),
            );
        }
        return best;
    }

    it("the steering point lies on the polyline agent → target → following waypoints", () => {
        const rng = mulberry32(31);
        const out = {};
        for (let trial = 0; trial < 300; trial += 1) {
            const count = 3 + Math.floor(rng() * 5);
            const xs = [];
            const zs = [];
            let x = 0;
            let z = 0;
            for (let index = 0; index < count; index += 1) {
                x += 1 + rng() * 6;
                z += (rng() - 0.5) * 8;
                xs.push(x);
                zs.push(z);
            }
            const follower = new PathFollower().setPoints(xs, zs);
            follower.target = Math.floor(rng() * (count - 1));
            const agentX = xs[follower.target] + (rng() - 0.5) * 6;
            const agentZ = zs[follower.target] + (rng() - 0.5) * 6;
            follower.steer(agentX, agentZ, 1 + rng() * 6, 10, out);
            if (out.done) continue;
            expect(polylineDistance(out, agentX, agentZ, follower)).toBeLessThan(1e-4);
            expect(out.speedScale).toBeGreaterThan(0);
            expect(out.speedScale).toBeLessThanOrEqual(1);
        }
    });

    it("lookahead and corner radius follow the doc formulas", () => {
        expect(lookaheadDistance(1)).toBeCloseTo(1.2, 6);
        expect(lookaheadDistance(5)).toBeCloseTo(2.5, 6);
        expect(lookaheadDistance(11)).toBeCloseTo(3.5, 6);
        expect(cornerRadius(1)).toBeCloseTo(0.8, 6);
        expect(cornerRadius(6)).toBeCloseTo(2.1, 6);
        expect(cornerRadius(11)).toBeCloseTo(3.5, 6); // capped by the lookahead
        expect(arrivalRadius(4, 8)).toBeCloseTo(1 + 0.3, 6);
    });

    it("rounds corners: near the waypoint the point moves onto the next segment", () => {
        const follower = new PathFollower().setPoints([0, 10, 10], [0, 0, 10]);
        follower.target = 1;
        const out = {};
        follower.steer(4, 0, 5, 10, out); // far from the corner: on the first segment
        expect(out.z).toBeCloseTo(0, 6);
        expect(out.x).toBeCloseTo(4 + lookaheadDistance(5), 6);
        follower.steer(9.2, 0, 5, 10, out); // inside the corner radius (1.75 m)
        expect(out.x).toBeCloseTo(10, 6);
        expect(out.z).toBeGreaterThan(0.5);
        // Passing the corner advances the target and asks for a new string pull.
        follower.needsRepull = false;
        follower.steer(10.1, 0.6, 5, 10, out);
        expect(follower.target).toBe(2);
        expect(follower.needsRepull).toBe(true);
    });

    function simulate(follower, profile, speed, seconds, onStep) {
        const loco = createLocomotion(follower.xs[0], follower.zs[0], Math.atan2(follower.xs[1] - follower.xs[0], follower.zs[1] - follower.zs[0]));
        const out = {};
        const dt = 1 / 60;
        for (let step = 0; step < seconds * 60; step += 1) {
            follower.steer(loco.x, loco.z, speed, profile.decel, out);
            const dx = out.x - loco.x;
            const dz = out.z - loco.z;
            const length = Math.hypot(dx, dz);
            const wanted = out.done ? 0 : speed * out.speedScale;
            steerStep(loco, length > 1e-9 ? (dx / length) * wanted : 0, length > 1e-9 ? (dz / length) * wanted : 0, profile, dt);
            loco.x += loco.vx * dt;
            loco.z += loco.vz * dt;
            onStep(loco, out);
        }
        return loco;
    }

    it("arrival never overshoots the goal (3 s simulation)", () => {
        const profile = createLocomotionProfile({ walk: 2, run: 6, accel: 10, decel: 8, turnRate: 12, turnRateAtRun: 12, moveConeDeg: 180 });
        for (const speed of [2, 4, 6]) {
            const follower = new PathFollower().setPoints([0, 2, 4], [0, 0, 0]);
            let maxX = -Infinity;
            const loco = simulate(follower, profile, speed, 3, (state) => {
                maxX = Math.max(maxX, state.x);
            });
            expect(maxX).toBeLessThanOrEqual(4 + 1e-3);
            expect(Math.hypot(loco.x - 4, loco.z)).toBeLessThan(0.1);
            expect(Math.hypot(loco.vx, loco.vz)).toBeLessThan(0.3);
        }
    });

    it("follows an L-shaped path to its end", () => {
        const profile = createLocomotionProfile({ walk: 2, run: 5, accel: 12, decel: 10, turnRate: 9, turnRateAtRun: 5, moveConeDeg: 40 });
        const follower = new PathFollower().setPoints([0, 8, 8], [0, 0, 8]);
        let maxZ = -Infinity;
        const loco = simulate(follower, profile, 4, 6, (state) => {
            maxZ = Math.max(maxZ, state.z);
        });
        expect(maxZ).toBeLessThanOrEqual(8 + 1e-3);
        expect(Math.hypot(loco.x - 8, loco.z - 8)).toBeLessThan(0.15);
    });
});

describe("path sources and chase helpers", () => {
    it("builds a rolling path from the flow field (start + 3 hops)", () => {
        const graph = gridGraph(6, 1, 4);
        const service = new PathService(graph);
        service.updateFlowFields(0.016, 5, 0b0001);
        const follower = new PathFollower().fillFromFlow(graph, service, 0, 0);
        expect(follower.count).toBe(4);
        expect(Array.from(follower.xs.slice(0, 4))).toEqual([0, 4, 8, 12]);
        const atGoal = new PathFollower().fillFromFlow(graph, service, 0, 5);
        expect(atGoal.count).toBe(1);
    });

    it("copies nodes of an A* path and appends an exact end point", () => {
        const graph = gridGraph(4, 4, 4);
        const path = graph.findPath(0, 15);
        const follower = new PathFollower(2).setFromNodes(graph, path);
        expect(follower.count).toBe(path.length);
        follower.appendPoint(13, 13);
        expect(follower.count).toBe(path.length + 1);
        expect(follower.remaining(0, 0)).toBeCloseTo(24 + Math.hypot(1, 1), 4);
    });

    it("direct chase only with LOS and a graph route close to the straight line", () => {
        expect(canChaseDirectly(10, 9, true)).toBe(true);
        expect(canChaseDirectly(20, 9, true)).toBe(false);
        expect(canChaseDirectly(10, 9, false)).toBe(false);
        const out = predictTarget(1, 2, 4, -4, {});
        expect(out.x).toBeCloseTo(2, 6);
        expect(out.z).toBeCloseTo(1, 6);
    });
});
