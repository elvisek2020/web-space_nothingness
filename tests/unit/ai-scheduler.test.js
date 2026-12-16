import { describe, expect, it } from "vitest";
import { AI_BUDGETS, AI_TIERS, TIER_PERIOD } from "../../app/static/js/ai/defaults.js";
import { Scheduler, alignedNext, computeTier, initSchedule } from "../../app/static/js/ai/scheduler.js";
import { mulberry32 } from "./ai-helpers.js";

const DT = 1 / 60;

function makeAgents(distances) {
    return distances.map((distance, id) => ({ id, schedDistance: distance, schedCombat: false, schedOnScreen: false, wantsLos: true, dead: false }));
}

describe("tier assignment", () => {
    it.each([
        [10, false, false, 0],
        [22, false, false, 0],
        [30, false, false, 1],
        [30, true, false, 0],
        [45, true, false, 1],
        [25, false, true, 0],
        [35, false, true, 1],
        [50, false, false, 1],
        [60, false, false, 2],
        [100, false, false, 2],
        [150, true, true, 3],
        [Infinity, false, false, 3],
    ])("distance %d (combat %s, on screen %s) → T%i", (distance, combat, onScreen, tier) => {
        expect(computeTier(distance, combat, onScreen)).toBe(tier);
    });

    it("phases are aligned to a global grid", () => {
        expect(alignedNext(0, 0.5, 0.25)).toBeCloseTo(0.125, 9);
        expect(alignedNext(0.2, 0.5, 0.25)).toBeCloseTo(0.375, 9);
        expect(alignedNext(0.375, 0.5, 0.25)).toBeCloseTo(0.375, 9);
        expect(alignedNext(1, 0.3, Infinity)).toBe(Infinity);
    });

    it("tier changes are re-evaluated phased over 0.25 s, not all in one frame", () => {
        const agents = makeAgents(new Array(40).fill(10));
        const scheduler = new Scheduler({ quality: "low" });
        let now = 0;
        for (let frame = 0; frame < 30; frame += 1, now += DT) scheduler.plan(agents, agents.length, now, DT);
        agents.forEach((agent) => {
            agent.schedDistance = 70;
        });
        const changedAt = [];
        for (let frame = 0; frame < 30; frame += 1, now += DT) {
            scheduler.plan(agents, agents.length, now, DT);
            changedAt.push(agents.filter((agent) => agent.tier === 2).length);
        }
        const perFrame = changedAt.map((count, index) => count - (changedAt[index - 1] ?? 0));
        expect(changedAt[changedAt.length - 1]).toBe(40);
        expect(Math.max(...perFrame)).toBeLessThanOrEqual(10);
        expect(changedAt.findIndex((count) => count === 40)).toBeLessThanOrEqual(Math.ceil(TIER_PERIOD / DT) + 1);
    });
});

describe("budgets", () => {
    for (const quality of ["low", "high"]) {
        it(`never exceeds the ${quality} ray budget (1000 frames, 48 agents, plus smoothing rays)`, () => {
            const rng = mulberry32(quality === "low" ? 1 : 2);
            const agents = makeAgents(Array.from({ length: 48 }, () => rng() * 140));
            const scheduler = new Scheduler({ quality });
            const budget = AI_BUDGETS[quality];
            let now = 0;
            for (let frame = 0; frame < 1000; frame += 1, now += DT) {
                // Agents wander between tiers and change their mind about needing rays.
                agents.forEach((agent) => {
                    agent.schedDistance = Math.max(0, agent.schedDistance + (rng() - 0.5) * 2);
                    agent.wantsLos = rng() < 0.9;
                    agent.schedCombat = rng() < 0.1;
                });
                const granted = scheduler.plan(agents, agents.length, now, DT);
                expect(granted).toBeLessThanOrEqual(budget.losRays);
                expect(agents.filter((agent) => agent.losGranted).length).toBe(granted);
                let smoothing = 0;
                while (scheduler.takeRay()) smoothing += 1;
                expect(granted + smoothing).toBe(budget.losRays);
                expect(scheduler.rays).toBe(budget.losRays);
                let astar = 0;
                while (scheduler.takeAstar()) astar += 1;
                let dijkstra = 0;
                while (scheduler.takeDijkstra()) dijkstra += 1;
                expect(astar).toBe(budget.astar);
                expect(dijkstra).toBe(budget.dijkstra);
            }
            expect(scheduler.stats.maxRays).toBe(budget.losRays);
        });
    }

    it("every T0 agent gets a sight ray within 0.15 s (48 agents, low budget)", () => {
        const rng = mulberry32(9);
        const distances = Array.from({ length: 48 }, (_, index) => (index < 30 ? rng() * 20 : 25 + rng() * 120));
        const agents = makeAgents(distances);
        const scheduler = new Scheduler({ quality: "low" });
        const lastGrant = new Map();
        let worst = 0;
        let now = 0;
        for (let frame = 0; frame < 1000; frame += 1, now += DT) {
            scheduler.plan(agents, agents.length, now, DT);
            agents.forEach((agent) => {
                if (agent.tier !== 0) return;
                if (agent.losGranted) {
                    if (lastGrant.has(agent.id)) worst = Math.max(worst, now - lastGrant.get(agent.id));
                    lastGrant.set(agent.id, now);
                } else if (lastGrant.has(agent.id)) {
                    worst = Math.max(worst, now - lastGrant.get(agent.id));
                }
            });
        }
        expect(lastGrant.size).toBe(30);
        expect(worst).toBeLessThanOrEqual(0.15 + 1e-9);
    });

    it("all 45 agents in T0 still get rays within 0.15 s on the low budget", () => {
        const agents = makeAgents(new Array(45).fill(8));
        const scheduler = new Scheduler({ quality: "low" });
        const lastGrant = new Array(45).fill(-1);
        let worst = 0;
        let now = 0;
        for (let frame = 0; frame < 600; frame += 1, now += DT) {
            scheduler.plan(agents, agents.length, now, DT);
            agents.forEach((agent) => {
                if (agent.losGranted) {
                    if (lastGrant[agent.id] >= 0) worst = Math.max(worst, now - lastGrant[agent.id]);
                    lastGrant[agent.id] = now;
                }
            });
        }
        expect(worst).toBeLessThanOrEqual(0.15 + 1e-9);
        expect(scheduler.stats.maxRays).toBeLessThanOrEqual(AI_BUDGETS.low.losRays);
    });

    it("sight dt is the time since the previous ray, capped at 1.5 × interval", () => {
        const agents = makeAgents([10]);
        const scheduler = new Scheduler();
        let now = 0;
        const dts = [];
        for (let frame = 0; frame < 120; frame += 1, now += DT) {
            agents[0].wantsLos = frame < 30 || frame > 90;
            scheduler.plan(agents, 1, now, DT);
            if (agents[0].losGranted) dts.push(agents[0].losDt);
        }
        expect(dts.length).toBeGreaterThan(5);
        dts.forEach((dt) => expect(dt).toBeLessThanOrEqual(AI_TIERS[0].losInterval * 1.5 + 1e-9));
    });
});

describe("phased brain ticks and locomotion rates", () => {
    it("at most a third of 45 T0 agents tick their brain in one frame (20 Hz)", () => {
        const agents = makeAgents(new Array(45).fill(5));
        const scheduler = new Scheduler();
        const ticks = new Array(45).fill(0);
        let maxPerFrame = 0;
        let now = 0;
        for (let frame = 0; frame < 600; frame += 1, now += DT) {
            scheduler.plan(agents, agents.length, now, DT);
            const count = agents.filter((agent) => agent.brainDue).length;
            if (frame > 0) maxPerFrame = Math.max(maxPerFrame, count);
            agents.forEach((agent) => {
                if (agent.brainDue) ticks[agent.id] += 1;
            });
        }
        expect(maxPerFrame).toBeLessThanOrEqual(Math.ceil(45 / 3) + 1);
        // 10 s at 20 Hz ≈ 200 ticks each, brain dt ≈ 0.05 s.
        ticks.forEach((count) => expect(Math.abs(count - 200)).toBeLessThanOrEqual(2));
        expect(agents[3].brainDt).toBeCloseTo(0.05, 2);
    });

    it("brain rates per tier: 20 / 8 / 3 / 1 Hz", () => {
        const agents = makeAgents([5, 40, 80, 200]);
        const scheduler = new Scheduler();
        const ticks = [0, 0, 0, 0];
        let now = 0;
        for (let frame = 0; frame < 600; frame += 1, now += DT) {
            scheduler.plan(agents, agents.length, now, DT);
            agents.forEach((agent, index) => {
                if (agent.brainDue) ticks[index] += 1;
            });
        }
        expect(agents.map((agent) => agent.tier)).toEqual([0, 1, 2, 3]);
        [20, 8, 3, 1].forEach((hz, index) => expect(Math.abs(ticks[index] - hz * 10)).toBeLessThanOrEqual(2));
        expect(scheduler.byTier).toEqual([1, 1, 1, 1]);
    });

    it("T2 moves every 2nd frame with a doubled dt, T3 moves abstractly at 2 Hz without sight rays", () => {
        const agents = makeAgents([80, 200]);
        const scheduler = new Scheduler();
        let t2Moves = 0;
        let t3Moves = 0;
        let t3Rays = 0;
        let now = 0;
        for (let frame = 0; frame < 120; frame += 1, now += DT) {
            scheduler.plan(agents, agents.length, now, DT);
            if (agents[0].locoDue) {
                t2Moves += 1;
                if (frame > 1) expect(agents[0].locoDt).toBeCloseTo(2 * DT, 9);
            }
            if (agents[1].locoDue) {
                t3Moves += 1;
                expect(agents[1].locoAbstract).toBe(true);
            }
            if (agents[1].losGranted) t3Rays += 1;
            expect(agents[1].animDue).toBe(false);
        }
        expect(t2Moves).toBe(60);
        expect(t3Moves).toBe(4);
        expect(t3Rays).toBe(0);
    });

    it("dead agents are skipped and initSchedule is idempotent", () => {
        const agents = makeAgents([5, 5]);
        agents[1].dead = true;
        const scheduler = new Scheduler();
        scheduler.plan(agents, 2, 0, DT);
        expect(agents[1].brainDue).toBe(false);
        expect(agents[1].nextTierAt).toBeUndefined();
        const agent = initSchedule({ id: 7, schedDistance: 60 }, 3);
        expect(agent.tier).toBe(2);
        expect(agent.nextBrainAt).toBeGreaterThanOrEqual(3);
    });
});
