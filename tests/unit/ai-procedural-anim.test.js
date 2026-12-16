import { describe, expect, it } from "vitest";
import { ANIM, GAIT_DEFS } from "../../app/static/js/ai/behavior-defaults.js";
import {
    BodyLean,
    CriticalSpring,
    GaitController,
    HeadLook,
    SpineChain,
    TrailFollower,
    TwitchTrack,
    breathPeriod,
    breathScale,
    cheapLegAngle,
    crouchScale,
    poseWeights,
    solveTwoBone,
} from "../../app/static/js/ai/procedural-anim.js";
import { createRng } from "../../app/static/js/core/rng.js";
import { mulberry32 } from "./ai-helpers.js";

const DEG = Math.PI / 180;

function dist3(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

// Leg layouts (body space, +Z forward) with the phase groups of doc 03, 13.3.
const HEXAPOD = [
    { rest: [-0.45, 0, 0.35], phase: 0, group: 0 }, // L1
    { rest: [0.45, 0, 0], phase: 0, group: 0 }, // R2
    { rest: [-0.45, 0, -0.35], phase: 0, group: 0 }, // L3
    { rest: [0.45, 0, 0.35], phase: 0.5, group: 1 }, // R1
    { rest: [-0.45, 0, 0], phase: 0.5, group: 1 }, // L2
    { rest: [0.45, 0, -0.35], phase: 0.5, group: 1 }, // R3
];
const TROT = [
    { rest: [-0.35, 0, 0.6], phase: 0, group: 0 },
    { rest: [0.35, 0, -0.6], phase: 0, group: 0 },
    { rest: [0.35, 0, 0.6], phase: 0.5, group: 1 },
    { rest: [-0.35, 0, -0.6], phase: 0.5, group: 1 },
];
const RAM_WALK = [
    { rest: [-0.5, 0, 0.7], phase: 0, group: 0 }, // LF
    { rest: [0.5, 0, -0.6], phase: 0.25, group: 1 }, // RH
    { rest: [0.5, 0, 0.7], phase: 0.5, group: 2 }, // RF
    { rest: [-0.5, 0, -0.6], phase: 0.75, group: 3 }, // LH
];
const OCTOPOD = [0, 1, 2, 3].flatMap((pair) => [
    { rest: [-0.7, 0, 0.6 - pair * 0.4], phase: pair * 0.25, group: pair },
    { rest: [0.7, 0, 0.6 - pair * 0.4], phase: pair * 0.25 + 0.125, group: pair },
]);
const TRIPOD_DIMMER = [0, 1, 2].map((index) => ({
    rest: [Math.sin((index * 2 * Math.PI) / 3) * 0.8, 0, Math.cos((index * 2 * Math.PI) / 3) * 0.8],
    phase: index / 3,
    group: index,
}));

/**
 * Drives a body along a speed / turn profile and checks the gait invariants:
 * feet in stance never move, at most half of the legs swing.
 */
function simulateGait(legs, def, { runSpeed, seconds = 12, profile }) {
    const gait = new GaitController(legs, def, { runSpeed });
    const dt = 1 / 60;
    let x = 0;
    let z = 0;
    let heading = 0;
    gait.reset(x, z, heading);
    const n = legs.length;
    const before = new Float64Array(3 * n);
    const swingBefore = new Uint8Array(n);
    let maxStanceShift = 0;
    let maxSwing = 0;
    let maxDeviation = 0;
    let swings = 0;
    for (let frame = 0; frame < Math.round(seconds / dt); frame += 1) {
        const t = frame * dt;
        const { speed, yawRate } = profile(t);
        heading += yawRate * dt;
        const vx = Math.sin(heading) * speed;
        const vz = Math.cos(heading) * speed;
        x += vx * dt;
        z += vz * dt;
        before.set(gait.feet);
        swingBefore.set(gait.swinging);
        gait.update(dt, x, z, heading, vx, vz, yawRate);
        for (let i = 0; i < n; i += 1) {
            if (!swingBefore[i] && !gait.swinging[i]) {
                const shift = Math.hypot(
                    gait.feet[3 * i] - before[3 * i],
                    gait.feet[3 * i + 1] - before[3 * i + 1],
                    gait.feet[3 * i + 2] - before[3 * i + 2],
                );
                maxStanceShift = Math.max(maxStanceShift, shift);
            }
            if (!swingBefore[i] && gait.swinging[i]) swings += 1;
            maxDeviation = Math.max(maxDeviation, gait.deviation(i));
        }
        maxSwing = Math.max(maxSwing, gait.swingCount);
    }
    return { gait, maxStanceShift, maxSwing, maxDeviation, swings };
}

// Speed ramps 0 → 6.2 m/s and back, with turning at 2–3 rad/s in the middle.
const RAMP_AND_TURN = (t) => {
    const speed = t < 6 ? Math.min(6.2, t * 1.3) : Math.max(0, 6.2 - (t - 6) * 1.5);
    const yawRate = t > 2 && t < 4 ? 2.5 : t > 7 && t < 8.5 ? -3 : 0;
    return { speed, yawRate };
};

describe("solveTwoBone (doc 03, 13.4)", () => {
    const rng = mulberry32(7);

    it("keeps both bone lengths (error < 1e-9) and reaches reachable targets", () => {
        for (let trial = 0; trial < 500; trial += 1) {
            const L1 = 0.3 + rng();
            const L2 = 0.3 + rng();
            const hip = { x: rng() * 4 - 2, y: rng() * 2, z: rng() * 4 - 2 };
            const r = Math.abs(L1 - L2) + 0.01 + rng() * (L1 + L2 - Math.abs(L1 - L2) - 0.02) * 0.99;
            const theta = rng() * Math.PI * 2;
            const phi = rng() * Math.PI - Math.PI / 2;
            const target = {
                x: hip.x + Math.cos(phi) * Math.sin(theta) * r,
                y: hip.y + Math.sin(phi) * r,
                z: hip.z + Math.cos(phi) * Math.cos(theta) * r,
            };
            const pole = { x: rng() - 0.5, y: rng() - 0.5, z: rng() - 0.5 };
            const out = solveTwoBone(hip, target, L1, L2, pole);
            expect(Math.abs(dist3(out.knee, hip) - L1)).toBeLessThan(1e-9);
            expect(Math.abs(dist3(out.foot, out.knee) - L2)).toBeLessThan(1e-9);
            expect(out.reached).toBe(true);
            expect(dist3(out.foot, target)).toBeLessThan(1e-9);
        }
    });

    it("an unreachable target gives a stretched leg pointing at it", () => {
        const hip = { x: 0, y: 1, z: 0 };
        const target = { x: 3, y: 0, z: 4 };
        const out = solveTwoBone(hip, target, 0.6, 0.5, { x: 0, y: 0, z: 1 });
        expect(out.reached).toBe(false);
        expect(dist3(out.foot, hip)).toBeCloseTo(1.1 * 0.999, 9);
        const dir = { x: 3 / Math.hypot(3, -1, 4), y: -1 / Math.hypot(3, -1, 4), z: 4 / Math.hypot(3, -1, 4) };
        const fx = (out.foot.x - hip.x) / dist3(out.foot, hip);
        const fy = (out.foot.y - hip.y) / dist3(out.foot, hip);
        const fz = (out.foot.z - hip.z) / dist3(out.foot, hip);
        expect(fx * dir.x + fy * dir.y + fz * dir.z).toBeCloseTo(1, 9);
        expect(Math.abs(dist3(out.knee, hip) - 0.6)).toBeLessThan(1e-9);
        expect(Math.abs(dist3(out.foot, out.knee) - 0.5)).toBeLessThan(1e-9);
    });

    it("bends the knee towards the pole and survives a pole parallel to the leg", () => {
        const hip = { x: 0, y: 1, z: 0 };
        const target = { x: 0, y: 0.2, z: 0.3 };
        const forward = solveTwoBone(hip, target, 0.6, 0.6, { x: 0, y: 0, z: 1 });
        expect(forward.knee.z).toBeGreaterThan(target.z / 2);
        const backward = solveTwoBone(hip, target, 0.6, 0.6, { x: 0, y: 0, z: -1 });
        expect(backward.knee.z).toBeLessThan(target.z / 2);
        const straightDown = solveTwoBone(hip, { x: 0, y: 0.2, z: 0 }, 0.6, 0.6, { x: 0, y: -1, z: 0 });
        expect(Number.isFinite(straightDown.knee.x + straightDown.knee.y + straightDown.knee.z)).toBe(true);
        expect(Math.abs(dist3(straightDown.knee, hip) - 0.6)).toBeLessThan(1e-9);
    });
});

describe("GaitController (doc 03, 13.4)", () => {
    it.each([
        ["crawler hexapod (tripod)", HEXAPOD, GAIT_DEFS.crawler, 5.2],
        ["hunter quadruped (trot)", TROT, GAIT_DEFS.hunter, 6],
        ["ram quadruped (walk)", RAM_WALK, GAIT_DEFS.ram, 3.6],
        ["stalker octopod (wave)", OCTOPOD, GAIT_DEFS.stalker, 4.4],
        ["dimmer tripod (wave)", TRIPOD_DIMMER, GAIT_DEFS.dimmer, 4.6],
    ])("%s: stance feet never slide, at most half of the legs swing", (name, legs, def, runSpeed) => {
        const result = simulateGait(legs, def, { runSpeed, profile: RAMP_AND_TURN });
        expect(result.maxStanceShift).toBe(0);
        expect(result.maxSwing).toBeLessThanOrEqual(Math.floor(legs.length / 2));
        expect(result.swings).toBeGreaterThan(20);
        expect(result.maxDeviation).toBeLessThan(def.maxReach * 1.5);
    });

    it("turning on the spot also steps (foot speed includes yaw rate × leg span)", () => {
        const result = simulateGait(HEXAPOD, GAIT_DEFS.crawler, {
            runSpeed: 5.2,
            seconds: 4,
            profile: () => ({ speed: 0, yawRate: 3 }),
        });
        expect(result.swings).toBeGreaterThan(6);
        expect(result.maxStanceShift).toBe(0);
        expect(result.maxDeviation).toBeLessThan(GAIT_DEFS.crawler.maxReach * 1.2);
    });

    it("at rest the steps stop: no swing and static feet shortly after stopping", () => {
        const gait = new GaitController(HEXAPOD, GAIT_DEFS.crawler, { runSpeed: 5.2 });
        const dt = 1 / 60;
        let z = 0;
        gait.reset(0, 0, 0);
        for (let frame = 0; frame < 120; frame += 1) {
            z += 4 * dt;
            gait.update(dt, 0, z, 0, 0, 4, 0);
        }
        let lastSwingFrame = -1;
        for (let frame = 0; frame < 180; frame += 1) {
            gait.update(dt, 0, z, 0, 0, 0, 0);
            if (gait.swingCount > 0) lastSwingFrame = frame;
            expect(gait.swingCount).toBeLessThanOrEqual(3);
        }
        expect(lastSwingFrame * dt).toBeLessThan(1.5);
        const snapshot = Float64Array.from(gait.feet);
        for (let frame = 0; frame < 120; frame += 1) gait.update(dt, 0, z, 0, 0, 0, 0);
        expect(Array.from(gait.feet)).toEqual(Array.from(snapshot));
        for (let i = 0; i < 6; i += 1) expect(gait.deviation(i)).toBeLessThanOrEqual(ANIM.idleCorrectionRatio * GAIT_DEFS.crawler.maxReach + 1e-9);
    });

    it("feet follow the contact plane: ceiling walkers lift towards −Y", () => {
        const gait = new GaitController(HEXAPOD, GAIT_DEFS.stalker, { runSpeed: 4.4 });
        gait.reset(0, 0, 0, 4, -1);
        let minY = Infinity;
        let maxY = -Infinity;
        for (let frame = 0; frame < 120; frame += 1) {
            gait.update(1 / 60, 0, (frame + 1) * 0.04, 0, 0, 2.4, 0, 4, -1);
            for (let i = 0; i < 6; i += 1) {
                minY = Math.min(minY, gait.footY(i));
                maxY = Math.max(maxY, gait.footY(i));
            }
        }
        expect(maxY).toBeCloseTo(4, 9);
        expect(minY).toBeLessThan(4 - 0.05);
        expect(gait.heightOffset()).toBeLessThan(0.3);
    });
});

describe("SpineChain, TrailFollower, HeadLook", () => {
    it("spine links follow the root with lag, settle and stay stable for big dt", () => {
        const spine = new SpineChain(4);
        spine.reset(0);
        spine.update(0.5, 1 / 60);
        expect(spine.angles[0]).toBeGreaterThan(spine.angles[3]); // lag towards the tail
        for (let frame = 0; frame < 600; frame += 1) spine.update(0.5, 1 / 60);
        for (let i = 0; i < 4; i += 1) expect(spine.angles[i]).toBeCloseTo(0.5, 4);
        spine.update(-0.5, 0.5); // substeps keep the integration stable
        for (let i = 0; i < 4; i += 1) expect(Number.isFinite(spine.angles[i]) && Math.abs(spine.angles[i]) < 1).toBe(true);
    });

    it("tail wave stays within ~0.15 rad of the root", () => {
        const tail = SpineChain.tail(6);
        tail.reset(0);
        let max = 0;
        for (let frame = 0; frame < 600; frame += 1) {
            tail.update(0, 1 / 60);
            max = Math.max(max, Math.abs(tail.angles[5]));
        }
        expect(max).toBeGreaterThan(0.01);
        expect(max).toBeLessThan(ANIM.tailWaveAmplitude * 1.5);
    });

    it("trail follower: straight path bones at exactly i × segLen behind the head", () => {
        const trail = new TrailFollower({ segments: 24, segLen: 0.15 });
        trail.reset(0, 0, 0);
        for (let frame = 1; frame <= 120; frame += 1) trail.update(0, frame * 0.05);
        trail.solve();
        for (let i = 0; i <= 24; i += 1) {
            expect(trail.xs[i]).toBeCloseTo(0, 6);
            expect(trail.zs[i]).toBeCloseTo(120 * 0.05 - i * 0.15, 4); // Float32 ring buffer
            expect(trail.headings[i]).toBeCloseTo(0, 6);
        }
    });

    it("trail follower: on a circle every bone lies on the head's path, spaced by segLen", () => {
        const R = 3;
        const trail = new TrailFollower({ segments: 24, segLen: 0.15 });
        trail.reset(R, 0, 0);
        const speed = 2;
        let angle = 0;
        for (let frame = 0; frame < 300; frame += 1) {
            angle += (speed / R) / 60;
            trail.update(R * Math.cos(angle), R * Math.sin(angle));
        }
        trail.solve();
        for (let i = 0; i <= 24; i += 1) {
            expect(Math.abs(Math.hypot(trail.xs[i], trail.zs[i]) - R)).toBeLessThan(2e-3);
            if (i > 0) {
                const a = Math.atan2(trail.zs[i - 1], trail.xs[i - 1]);
                const b = Math.atan2(trail.zs[i], trail.xs[i]);
                let d = a - b;
                if (d < -Math.PI) d += 2 * Math.PI;
                if (d > Math.PI) d -= 2 * Math.PI;
                expect(d * R).toBeCloseTo(0.15, 2);
            }
        }
    });

    it("head look holds its limits and asks for a body turn after 0.4 s beyond +20°", () => {
        const head = new HeadLook();
        let turned = false;
        for (let frame = 0; frame < 60; frame += 1) {
            turned = head.update(150 * DEG, 80 * DEG, 1 / 60) || turned;
            expect(Math.abs(head.yaw)).toBeLessThanOrEqual(70 * DEG + 1e-12);
            expect(Math.abs(head.pitch)).toBeLessThanOrEqual(40 * DEG + 1e-12);
            if (frame < 20) expect(head.wantsBodyTurn).toBe(false);
        }
        expect(turned).toBe(true);
        expect(head.yaw).toBeCloseTo(70 * DEG, 2);
        head.update(30 * DEG, 0, 1 / 60);
        expect(head.wantsBodyTurn).toBe(false);
        // within the limit + 20° the body does not turn
        const calm = new HeadLook();
        for (let frame = 0; frame < 120; frame += 1) calm.update(85 * DEG, 0, 1 / 60);
        expect(calm.wantsBodyTurn).toBe(false);
    });

    it("aimAt converts a world point into body-relative yaw and pitch", () => {
        const head = new HeadLook();
        for (let frame = 0; frame < 120; frame += 1) head.aimAt(0, 1, 0, 0, 3, 1, 3, 1 / 60);
        expect(head.yaw).toBeCloseTo(45 * DEG, 3);
        expect(head.pitch).toBeCloseTo(0, 6);
    });
});

describe("breathing, twitches, poses, springs", () => {
    it("breathing periods and amplitude", () => {
        expect(breathPeriod("calm")).toBe(2.4);
        expect(breathPeriod("combat")).toBe(0.9);
        expect(breathPeriod("dormant")).toBe(3.5);
        expect(breathPeriod("unknown")).toBe(2.4);
        let min = Infinity;
        let max = -Infinity;
        for (let t = 0; t < 2.4; t += 0.01) {
            const s = breathScale(t, 2.4);
            min = Math.min(min, s);
            max = Math.max(max, s);
        }
        expect(max).toBeCloseTo(1.025, 3);
        expect(min).toBeCloseTo(0.975, 3);
        expect(breathScale(0, 2.4, 0.025, ANIM.breathPhaseOffset)).not.toBeCloseTo(1, 3);
    });

    it("twitches follow a Poisson process (λ = 0.5/s) with bounded amplitude", () => {
        const track = new TwitchTrack(createRng(1234).fork("twitch"));
        let max = 0;
        for (let frame = 0; frame < 60 * 400; frame += 1) {
            max = Math.max(max, Math.abs(track.update(1 / 60)));
        }
        const rate = track.events / 400;
        expect(rate).toBeGreaterThan(0.4);
        expect(rate).toBeLessThan(0.6);
        expect(max).toBeLessThanOrEqual(ANIM.twitchAmplitude + 1e-12);
    });

    it("attack pose weights: crouch in windup, fast lunge, slow return", () => {
        expect(poseWeights("windup", 1).crouch).toBe(1);
        expect(poseWeights("windup", 0).crouch).toBe(0);
        expect(poseWeights("active", 0.6).strike).toBe(1);
        expect(poseWeights("active", 0.6).crouch).toBe(0);
        expect(poseWeights("recovery", 0.5).strike).toBeCloseTo(0.5, 6);
        expect(poseWeights(null, 0.5)).toEqual({ crouch: 0, strike: 0 });
        expect(crouchScale(1)).toBeCloseTo(0.85, 12);
        expect(crouchScale(0)).toBe(1);
        expect(cheapLegAngle(0.25, 0, 0.4)).toBeCloseTo(0.4, 12);
    });

    it("critical spring never overshoots and body lean is clipped to ±12°", () => {
        const spring = new CriticalSpring(0);
        let max = 0;
        for (let frame = 0; frame < 300; frame += 1) max = Math.max(max, spring.step(1, 8, 1 / 60));
        expect(max).toBeLessThanOrEqual(1 + 1e-12);
        expect(spring.value).toBeCloseTo(1, 4);
        const lean = new BodyLean();
        for (let frame = 0; frame < 300; frame += 1) lean.update(1 / 60, 40, 6, 3);
        expect(Math.abs(lean.pitch)).toBeLessThanOrEqual(12 * DEG + 1e-12);
        expect(Math.abs(lean.roll)).toBeLessThanOrEqual(12 * DEG + 1e-12);
        expect(lean.pitch).toBeLessThan(0); // accelerating leans forward (negative pitch)
        expect(lean.roll).toBeGreaterThan(0);
    });
});
