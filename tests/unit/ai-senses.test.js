import { describe, expect, it } from "vitest";
import { HEARING, NOISE, PERCEPTION_DEFAULTS } from "../../app/static/js/ai/defaults.js";
import { headingTowards } from "../../app/static/js/ai/math.js";
import {
    AWARENESS,
    HEAR_RESULT,
    angleFactor,
    applyVision,
    awarenessLevel,
    createMemory,
    createPerception,
    createSenses,
    createSightQuery,
    evaluateSight,
    hearEvent,
    lightFactor,
    markVisited,
    onDamaged,
    rememberSighting,
    sensePresence,
    setAwarenessFloor,
    updateAwareness,
    visibilityOf,
    wasVisited,
} from "../../app/static/js/ai/senses.js";
import { buildNavGraph } from "../../app/static/js/ai/nav-graph.js";
import { mulberry32 } from "./ai-helpers.js";

const DIRECTIONS_DEG = [0, 45, 90, 135, 180, -135, -90, -45];
const DEG = Math.PI / 180;

function query(overrides = {}) {
    const q = createSightQuery(createSenses({ visionRange: 20, fovDeg: 110, sightGain: 1.6 }));
    return Object.assign(q, overrides);
}

describe("vision", () => {
    it.each(DIRECTIONS_DEG)("sees a target straight ahead and not behind (%i°)", (deg) => {
        const rad = deg * DEG;
        const tx = Math.sin(rad) * 6;
        const tz = Math.cos(rad) * 6;
        const q = query({ heading: headingTowards(tx, tz), px: tx, pz: tz });
        expect(visibilityOf(q)).toBeGreaterThan(0);
        q.px = -tx;
        q.pz = -tz;
        expect(visibilityOf(q)).toBe(0);
    });

    it("the cone uses heading + headYaw, never the mesh rotation", () => {
        // Body faces +Z, head turned 90° to +X. A stale group.rotation is ignored.
        const q = query({ heading: 0, headYaw: Math.PI / 2, px: 8, pz: 0 });
        q.group = { rotation: { y: Math.PI } };
        expect(visibilityOf(q)).toBeGreaterThan(0);
        q.px = 0;
        q.pz = 8; // straight ahead of the body, 90° off the head: outside cone + periphery
        expect(visibilityOf(q)).toBe(0);
        q.headYaw = 0;
        expect(visibilityOf(q)).toBeGreaterThan(0);
    });

    it("periphery counts 0.35", () => {
        const senses = createSenses({ fovDeg: 110, peripheralDeg: 30 });
        expect(angleFactor(50 * DEG, senses)).toBe(1);
        expect(angleFactor(70 * DEG, senses)).toBeCloseTo(PERCEPTION_DEFAULTS.peripheralFactor, 6);
        expect(angleFactor(-84 * DEG, senses)).toBeCloseTo(0.35, 6);
        expect(angleFactor(86 * DEG, senses)).toBe(0);
        const ahead = query({ px: 0, pz: 5 });
        const side = query({ px: Math.sin(70 * DEG) * 5, pz: Math.cos(70 * DEG) * 5 });
        expect(visibilityOf(side) / visibilityOf(ahead)).toBeCloseTo(0.35, 6);
        expect(angleFactor(Math.PI, createSenses({ fovDeg: 360 }))).toBe(1);
    });

    it("room light scales visibility between 0.35 and 1", () => {
        const senses = createSenses();
        expect(lightFactor(0, senses)).toBeCloseTo(0.35, 6);
        expect(lightFactor(1, senses)).toBeCloseTo(1, 6);
        expect(lightFactor(0.2, senses)).toBeCloseTo(0.35 + 0.65 * 0.2, 6);
        expect(lightFactor(0, createSenses({ ignoresDarkness: true }))).toBe(1);
        expect(lightFactor(0, senses, true)).toBe(1); // lit by the player's flashlight
        const dark = query({ px: 0, pz: 5, roomLight: 0 });
        const lit = query({ px: 0, pz: 5, roomLight: 1 });
        expect(visibilityOf(dark) / visibilityOf(lit)).toBeCloseTo(0.35, 6);
    });

    it("range fades from 0.35 R to R, movement and muzzle flash raise visibility", () => {
        const near = query({ px: 0, pz: 5 });
        const far = query({ px: 0, pz: 18 });
        const outside = query({ px: 0, pz: 21 });
        expect(visibilityOf(near)).toBeCloseTo(0.6, 6); // standing player: motion 0.6
        expect(visibilityOf(far)).toBeLessThan(visibilityOf(near));
        expect(visibilityOf(outside)).toBe(0);
        const running = query({ px: 0, pz: 5, playerSpeed: 8 });
        expect(visibilityOf(running)).toBeCloseTo(1, 6);
        const firing = query({ px: 0, pz: 5, playerSpeed: 8, firing: true });
        expect(visibilityOf(firing)).toBeCloseTo(2, 6);
    });

    it("point-blank reveal within 3.5 m (|Δ| ≤ 150°) sets awareness to 1", () => {
        const behindish = query({ heading: 0, px: Math.sin(140 * DEG) * 3, pz: Math.cos(140 * DEG) * 3 });
        expect(evaluateSight(behindish)).toBe(true);
        expect(behindish.visibility).toBe(0);
        expect(behindish.instant).toBe(true);
        const perception = createPerception();
        expect(applyVision(perception, behindish, true, 0.1, 1)).toBe(true);
        expect(perception.awareness).toBe(1);
        expect(perception.lastSeenAt).toBe(1);

        const tooFar = query({ heading: 0, px: Math.sin(140 * DEG) * 4, pz: Math.cos(140 * DEG) * 4 });
        expect(evaluateSight(tooFar)).toBe(false);
        const straightBehind = query({ heading: 0, px: 0, pz: -3 });
        expect(evaluateSight(straightBehind)).toBe(false);
        const blocked = createPerception();
        expect(applyVision(blocked, behindish, false, 0.1, 1)).toBe(false);
        expect(blocked.awareness).toBe(0);
    });

    it("room hops prefilter skips rays to far rooms", () => {
        const q = query({ px: 0, pz: 5 });
        expect(evaluateSight(q, 2)).toBe(true);
        expect(evaluateSight(q, 3)).toBe(false);
    });

    it("awareness grows with visibility × sightGain × dt", () => {
        const perception = createPerception();
        const q = query({ px: 0, pz: 5 });
        evaluateSight(q);
        applyVision(perception, q, true, 0.25, 0.25);
        expect(perception.awareness).toBeCloseTo(0.6 * 1.6 * 0.25, 6);
        expect(perception.lastSeenAt).toBe(-Infinity);
        for (let step = 2; step <= 8; step += 1) applyVision(perception, q, true, 0.25, step * 0.25);
        expect(perception.awareness).toBe(1);
        expect(updateAwareness(perception, 0.25, 2)).toBe(AWARENESS.COMBAT);
    });

    it("setPerceptionEnabled(false) means no gain from sight or sound", () => {
        const perception = createPerception();
        const memory = createMemory(0);
        const q = query({ px: 0, pz: 2 });
        evaluateSight(q);
        expect(applyVision(perception, q, true, 0.1, 1, { enabled: false })).toBe(false);
        expect(hearEvent(perception, memory, 1, { kind: "gunshot", x: 0, z: 0, radius: 28, loudness: 1 }, 1, { enabled: false })).toBe(HEAR_RESULT.NONE);
        expect(perception.awareness).toBe(0);
        expect(memory.heard.valid).toBe(false);
    });

    it("grace period caps awareness at 0.29 (sight, point-blank, sound, damage)", () => {
        const rng = mulberry32(1);
        const perception = createPerception();
        const memory = createMemory(0);
        const q = query({ px: 0, pz: 2 });
        evaluateSight(q);
        expect(applyVision(perception, q, true, 1, 1, { grace: true })).toBe(false);
        expect(perception.awareness).toBeCloseTo(PERCEPTION_DEFAULTS.graceCap, 6);
        hearEvent(perception, memory, 1, { kind: "gunshot", x: 0, z: 0, radius: 28, loudness: 1 }, 1, { rng, grace: true });
        onDamaged(perception, memory, 0, 0, 1, rng, { grace: true });
        expect(perception.awareness).toBeLessThanOrEqual(0.29);
        expect(updateAwareness(perception, 0.1, 1.1, { grace: true })).toBe(AWARENESS.CALM);
    });
});

describe("awareness meter", () => {
    it("decays without stimulus: CALM 0.08/s, otherwise 0.05/s", () => {
        const calm = createPerception();
        calm.awareness = 0.2;
        updateAwareness(calm, 1, 10);
        expect(calm.awareness).toBeCloseTo(0.12, 6);
        const suspicious = createPerception();
        suspicious.awareness = 0.5;
        suspicious.level = awarenessLevel(0.5);
        expect(suspicious.level).toBe(AWARENESS.SUSPICIOUS);
        updateAwareness(suspicious, 1, 10);
        expect(suspicious.awareness).toBeCloseTo(0.45, 6);
        // A fresh stimulus holds the meter for 0.5 s.
        suspicious.lastStimulusAt = 10.8;
        updateAwareness(suspicious, 0.1, 11);
        expect(suspicious.awareness).toBeCloseTo(0.45, 6);
    });

    it("levels have hysteresis", () => {
        expect(awarenessLevel(0.29)).toBe(AWARENESS.CALM);
        expect(awarenessLevel(0.3)).toBe(AWARENESS.SUSPICIOUS);
        expect(awarenessLevel(0.65)).toBe(AWARENESS.ALERT);
        expect(awarenessLevel(0.27, AWARENESS.SUSPICIOUS)).toBe(AWARENESS.SUSPICIOUS);
        expect(awarenessLevel(0.24, AWARENESS.SUSPICIOUS)).toBe(AWARENESS.CALM);
        expect(awarenessLevel(0.62, AWARENESS.ALERT)).toBe(AWARENESS.ALERT);
        expect(awarenessLevel(0.59, AWARENESS.ALERT)).toBe(AWARENESS.SUSPICIOUS);
        expect(awarenessLevel(0.62, AWARENESS.COMBAT)).toBe(AWARENESS.ALERT);
        expect(awarenessLevel(0.1, AWARENESS.CALM, true)).toBe(AWARENESS.COMBAT);
        // Through updateAwareness: falling SUSPICIOUS → CALM only below 0.25.
        const perception = createPerception();
        perception.awareness = 0.31;
        updateAwareness(perception, 0, 0);
        expect(perception.level).toBe(AWARENESS.SUSPICIOUS);
        updateAwareness(perception, 1, 5); // 0.26
        expect(perception.level).toBe(AWARENESS.SUSPICIOUS);
        updateAwareness(perception, 1, 6); // 0.21
        expect(perception.level).toBe(AWARENESS.CALM);
    });

    it("combat lasts loseSightSeconds, then a 0.4 floor holds for 20 s", () => {
        const perception = createPerception();
        perception.awareness = 1;
        perception.lastSeenAt = 0;
        expect(updateAwareness(perception, 0.1, 2.9)).toBe(AWARENESS.COMBAT);
        expect(updateAwareness(perception, 0.1, 3.2)).toBe(AWARENESS.ALERT);
        for (let t = 3.3; t < 20; t += 0.5) updateAwareness(perception, 0.5, t);
        expect(perception.awareness).toBeCloseTo(PERCEPTION_DEFAULTS.combatFloor, 6);
        for (let t = 20; t < 40; t += 0.5) updateAwareness(perception, 0.5, t);
        expect(perception.awareness).toBeLessThan(0.4);
    });

    it("a search floor of 0.15 holds for 30 s", () => {
        const perception = createPerception();
        setAwarenessFloor(perception, PERCEPTION_DEFAULTS.searchFloor, PERCEPTION_DEFAULTS.searchFloorSeconds, 0);
        for (let t = 1; t < 30; t += 1) updateAwareness(perception, 1, t);
        expect(perception.awareness).toBeCloseTo(0.15, 6);
        updateAwareness(perception, 1, 31);
        expect(perception.awareness).toBeCloseTo(0.07, 6);
    });
});

describe("hearing reaction and memory", () => {
    it("gain = I × (0.6 + 0.9 × loudness): shotgun 1.5, pulse 1.14, footstep ≈ 0.74 (capped at 0.95)", () => {
        const gains = [
            [NOISE.gunshotLoudness.shotgun, 1.5],
            [NOISE.gunshotLoudness.pulse, 1.14],
            [NOISE.footstepLoudness, 0.735],
        ];
        gains.forEach(([loudness, expected]) => {
            expect(HEARING.baseGain + HEARING.loudnessGain * loudness).toBeCloseTo(expected, 6);
        });
        const rng = mulberry32(5);
        const perception = createPerception();
        const memory = createMemory(0);
        hearEvent(perception, memory, 0.5, { kind: "footstep", x: 0, z: 0, radius: 4.5, loudness: 0.15 }, 1, { rng });
        expect(perception.awareness).toBeCloseTo(0.5 * 0.735, 6);
        hearEvent(perception, memory, 1, { kind: "gunshot", x: 0, z: 0, radius: 28, loudness: 1 }, 2, { rng });
        expect(perception.awareness).toBeCloseTo(0.95, 6);
        expect(updateAwareness(perception, 0.1, 2)).toBe(AWARENESS.ALERT); // never COMBAT from sound
        // Scavengers: death signal gain × 2.5.
        const scavenger = createPerception();
        hearEvent(scavenger, createMemory(0), 0.2, { kind: "death", x: 0, z: 0, radius: 18, loudness: 0.5, isSignal: true }, 1, { rng, gainMult: HEARING.scavengerDeathGain });
        expect(scavenger.awareness).toBeCloseTo(0.2 * 1.05 * 2.5, 6);
    });

    it("C4: the same sound again within the repeat window builds up (capped), other kinds do not", () => {
        const rng = mulberry32(3);
        const shot = { kind: "gunshot", x: 0, z: 0, radius: 14, loudness: 0.6 };
        const perception = createPerception();
        const memory = createMemory(0);
        const gain = 0.2 * (HEARING.baseGain + HEARING.loudnessGain * 0.6);
        hearEvent(perception, memory, 0.2, shot, 1, { rng });
        expect(perception.awareness).toBeCloseTo(gain, 6);
        hearEvent(perception, memory, 0.2, shot, 1.25, { rng });
        expect(perception.awareness).toBeCloseTo(gain * (1 + HEARING.repeatGain), 6);
        for (let k = 0; k < 40; k += 1) hearEvent(perception, memory, 0.2, shot, 1.5 + k * 0.25, { rng });
        expect(perception.awareness).toBeCloseTo(HEARING.awarenessCap, 6);
        // after the window, or for another kind, it is the plain max again
        const late = createPerception();
        const lateMemory = createMemory(0);
        hearEvent(late, lateMemory, 0.2, shot, 1, { rng });
        hearEvent(late, lateMemory, 0.2, shot, 1 + HEARING.repeatWindow + 0.1, { rng });
        expect(late.awareness).toBeCloseTo(gain, 6);
        hearEvent(late, lateMemory, 0.2, { ...shot, kind: "impact" }, 3, { rng });
        expect(late.awareness).toBeCloseTo(gain, 6);
    });

    it("pack call with an exact position sets ALERT and a shared LKP without error", () => {
        const perception = createPerception();
        const memory = createMemory(0);
        const record = { kind: "pack_call", x: 0, z: 0, radius: 25, loudness: 0.8, isSignal: true, hasExact: true, exactX: 12.5, exactZ: -3, exactNode: 7 };
        expect(hearEvent(perception, memory, 0.1, record, 4, {})).toBe(HEAR_RESULT.ALERT);
        expect(perception.awareness).toBeCloseTo(PERCEPTION_DEFAULTS.alert, 6);
        expect(memory.lkp).toMatchObject({ valid: true, x: 12.5, z: -3, node: 7, t: 4 });
        expect(updateAwareness(perception, 0.1, 4)).toBe(AWARENESS.ALERT);
    });

    it("self-destruct alarm is reported for hunt mode", () => {
        const perception = createPerception();
        const memory = createMemory(0);
        expect(hearEvent(perception, memory, 1, { kind: "alarm", x: 0, z: 0, radius: 999, loudness: 1 }, 1, {})).toBe(HEAR_RESULT.GLOBAL_ALARM);
        expect(perception.awareness).toBeGreaterThanOrEqual(0.65);
    });

    it("damage sets awareness ≥ 0.9 and remembers the shooter within 2 m", () => {
        const rng = mulberry32(8);
        for (let trial = 0; trial < 100; trial += 1) {
            const perception = createPerception();
            const memory = createMemory(0);
            onDamaged(perception, memory, 10, -4, 3, rng);
            expect(perception.awareness).toBeGreaterThanOrEqual(0.9);
            expect(Math.hypot(memory.damagedFrom.x - 10, memory.damagedFrom.z + 4)).toBeLessThanOrEqual(2 + 1e-9);
            expect(memory.lastDamagedAt).toBe(3);
        }
    });

    it("remembers sightings and searched rooms for 60 s", () => {
        const memory = createMemory(4);
        rememberSighting(memory, 3, 4, 1, -1, 9, 12);
        expect(memory.lkp).toMatchObject({ valid: true, x: 3, z: 4, node: 9, t: 12 });
        expect(memory.lkpVel).toEqual({ x: 1, z: -1 });
        markVisited(memory, 2, 10);
        expect(wasVisited(memory, 2, 69)).toBe(true);
        expect(wasVisited(memory, 2, 71)).toBe(false);
        expect(wasVisited(memory, 1, 11)).toBe(false);
    });

    it("accepts createRng streams from core/rng.js and stays deterministic", async () => {
        const { createRng } = await import("../../app/static/js/core/rng.js");
        const run = () => {
            const memory = createMemory(0);
            const rng = createRng(0xa11ce).fork("agent-3");
            hearEvent(createPerception(), memory, 0.3, { kind: "gunshot", x: 4, z: -2, radius: 14, loudness: 0.6 }, 1, { rng });
            onDamaged(createPerception(), memory, 1, 1, 1, rng);
            return [memory.heard.x, memory.heard.z, memory.damagedFrom.x, memory.damagedFrom.z];
        };
        expect(run()).toEqual(run());
    });

    it("needs a deterministic rng for the heard-position error", () => {
        expect(() => hearEvent(createPerception(), createMemory(0), 0.5, { kind: "gunshot", x: 0, z: 0, radius: 14, loudness: 0.6 }, 0, {})).toThrow(TypeError);
    });
});

describe("proximity sense (hotfix v7.1, AI-2)", () => {
    const P = PERCEPTION_DEFAULTS;

    it("awareness rises by presenceGain × strength per second, capped at the hearing cap, never combat", () => {
        const perception = createPerception();
        const memory = createMemory(1);
        const strength = 1 - 3 / P.presenceRange; // 3 m away
        let t = 0;
        let suspiciousAt = null;
        let alertAt = null;
        for (let i = 0; i < 60 * 30; i += 1) {
            t += 1 / 60;
            expect(sensePresence(perception, memory, strength, 1 / 60, t, 4, 5, 7)).toBe(true);
            if (suspiciousAt === null && perception.awareness >= P.suspicious) suspiciousAt = t;
            if (alertAt === null && perception.awareness >= P.alert) alertAt = t;
        }
        expect(suspiciousAt).toBeCloseTo(P.suspicious / (P.presenceGain * strength), 1);
        expect(alertAt).toBeCloseTo(P.alert / (P.presenceGain * strength), 1);
        expect(alertAt).toBeLessThan(4); // 3 m behind a shelf: an investigation within a few seconds
        expect(perception.awareness).toBe(HEARING.awarenessCap);
        expect(perception.lastSeenAt).toBe(-Infinity);
        expect(perception.lastStimulusAt).toBeCloseTo(t, 6);
        // the player's very position is the stimulus
        expect(memory.heard).toMatchObject({ valid: true, x: 4, z: 5, kind: "presence", node: 7 });
        expect(memory.lkp.valid).toBe(false);
    });

    it("out of range, switched off and in the spawn grace it does nothing (or stays under the grace cap)", () => {
        const perception = createPerception();
        const memory = createMemory(1);
        expect(sensePresence(perception, memory, 0, 1, 1, 0, 0, -1)).toBe(false);
        expect(sensePresence(perception, memory, 0.8, 1, 1, 0, 0, -1, { enabled: false })).toBe(false);
        expect(perception.awareness).toBe(0);
        expect(memory.heard.valid).toBe(false);
        for (let i = 0; i < 600; i += 1) sensePresence(perception, memory, 1, 1 / 60, i / 60, 0, 0, -1, { grace: true });
        expect(perception.awareness).toBeLessThanOrEqual(P.graceCap);
        expect(memory.heard.valid).toBe(false);
        // a dormant sleeper (hearing × 0.6) is slower
        const sleeper = createPerception();
        const awake = createPerception();
        for (let i = 0; i < 60; i += 1) {
            sensePresence(sleeper, createMemory(1), 0.5, 1 / 60, i / 60, 0, 0, -1, { scale: 0.6 });
            sensePresence(awake, createMemory(1), 0.5, 1 / 60, i / 60, 0, 0, -1);
        }
        expect(sleeper.awareness).toBeCloseTo(awake.awareness * 0.6, 5);
    });

    it("the stimulus is refreshed every presenceRefresh s; a chaser on the player's heels keeps its LKP on it", () => {
        const perception = createPerception();
        const memory = createMemory(1);
        perception.awareness = 0.9;
        sensePresence(perception, memory, 0.5, 0.05, 10, 1, 1, 3);
        expect(memory.heard.t).toBe(10);
        sensePresence(perception, memory, 0.5, 0.05, 10.2, 2, 2, 4);
        expect(memory.heard.x).toBe(1); // too soon
        sensePresence(perception, memory, 0.5, 0.05, 10 + P.presenceRefresh, 2, 2, 4);
        expect(memory.heard).toMatchObject({ x: 2, z: 2, node: 4 });
        expect(memory.lkp.valid).toBe(false); // it never saw the player: no last known position to move
        // lost sight a second ago: the last known position follows the player
        rememberSighting(memory, 9, 9, 3, 0, 5, 20);
        perception.lastSeenAt = 20;
        perception.awareness = 1;
        sensePresence(perception, memory, 0.5, 0.05, 21, 6, 7, 8);
        expect(memory.lkp).toMatchObject({ valid: true, x: 6, z: 7, node: 8, t: 21 });
        expect(memory.lkpVel).toEqual({ x: 0, z: 0 });
        expect(perception.awareness).toBe(1); // already above the cap: untouched
        // long after the sighting the LKP stays where it was
        sensePresence(perception, memory, 0.5, 0.05, 21 + P.loseSightSeconds + 1, 0, 0, 1);
        expect(memory.lkp).toMatchObject({ x: 6, z: 7 });
        expect(memory.heard).toMatchObject({ x: 0, z: 0 });
    });

    it("a heard point on open floor is kept as it is (v7 walk grid); off the floor it snaps to a node", () => {
        const { graph } = (() => {
            const g = buildNavGraph({ nodes: [{ x: 1, z: 1 }, { x: 9, z: 1 }], edges: [{ a: 0, b: 1, width: 2 }] });
            return { graph: g };
        })();
        const record = { kind: "gunshot", x: 4.2, z: 1.3, radius: 14, loudness: 0.6, isSignal: false, hasExact: false };
        const snapped = createMemory(1);
        hearEvent(createPerception(), snapped, 1, record, 1, { rng: mulberry32(1), graph });
        expect(snapped.heard).toMatchObject({ x: 1, z: 1, node: 0 }); // no walk grid: the nearest node
        const cols = 20;
        const rows = 4;
        const cells = new Uint8Array(cols * rows).fill(1);
        const navNode = new Int16Array(cols * rows).fill(0);
        graph.setLocator({ cellSize: 0.5, originX: 0, originZ: 0, cols, rows, cells, navNode });
        const exact = createMemory(1);
        hearEvent(createPerception(), exact, 1, record, 1, { rng: mulberry32(1), graph });
        expect(exact.heard.x).toBeCloseTo(4.2, 6);
        expect(exact.heard.z).toBeCloseTo(1.3, 6);
        expect(exact.heard.node).toBe(0);
        cells[Math.floor(1.3 / 0.5) * cols + Math.floor(4.2 / 0.5)] = 2; // a prop on that cell
        const blocked = createMemory(1);
        hearEvent(createPerception(), blocked, 1, record, 1, { rng: mulberry32(1), graph });
        expect(blocked.heard).toMatchObject({ x: 1, z: 1, node: 0 });
    });
});
