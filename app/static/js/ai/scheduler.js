// AI LOD scheduler: tiers T0–T3, phased brain ticks, per-frame budgets for
// sight rays, A* and noise Dijkstra (doc 03, 16.1–16.2). Pure module.
//
// Agents are plain objects with a numeric `id`. Before plan() the caller sets
// schedDistance (graph distance to the player, else euclidean), schedCombat
// (CHASE/ENGAGE/FLANK), schedOnScreen (room in the active/visible set) and
// wantsLos (sight prefilter passed). plan() writes tier, brainDue/brainDt,
// losGranted/losDt, locoDue/locoDt/locoAbstract and animDue/animDt.

import { AI_BUDGETS, AI_TIERS, TIER_PERIOD } from "./defaults.js";
import { goldenPhase } from "./math.js";

const EPS = 1e-9;

/** Tier from the distance to the player (doc 03, 16.2). */
export function computeTier(distance, combat = false, onScreen = false) {
    const t0 = AI_TIERS[0];
    if (distance <= t0.maxDist || (combat && distance <= t0.combatDist) || (onScreen && distance <= t0.screenDist)) {
        return 0;
    }
    if (distance <= AI_TIERS[1].maxDist) return 1;
    if (distance <= AI_TIERS[2].maxDist) return 2;
    return 3;
}

function brainPeriod(tier) {
    return 1 / AI_TIERS[tier].brainHz;
}

/** Smallest t >= now on the agent's global phase grid (t = phase·period + k·period). */
export function alignedNext(now, phase, period) {
    if (!Number.isFinite(period)) return Infinity;
    const offset = phase * period;
    return offset + Math.max(0, Math.ceil((now - offset) / period - EPS)) * period;
}

/** Initialises the scheduling fields of an agent (phase = frac(id × 0.618)). */
export function initSchedule(agent, now = 0) {
    const phase = goldenPhase(agent.id ?? 0);
    agent.schedPhase = phase;
    if (agent.schedDistance === undefined) agent.schedDistance = Infinity;
    if (agent.schedCombat === undefined) agent.schedCombat = false;
    if (agent.schedOnScreen === undefined) agent.schedOnScreen = false;
    if (agent.wantsLos === undefined) agent.wantsLos = false;
    agent.tier = computeTier(agent.schedDistance, agent.schedCombat, agent.schedOnScreen);
    agent.nextTierAt = alignedNext(now, phase, TIER_PERIOD);
    agent.nextBrainAt = alignedNext(now, phase, brainPeriod(agent.tier));
    agent.lastBrainAt = now;
    agent.nextLosAt = alignedNext(now, phase, AI_TIERS[agent.tier].losInterval);
    agent.lastLosAt = -Infinity;
    agent.locoAccum = 0;
    agent.animAccum = 0;
    agent.brainDue = false;
    agent.brainDt = 0;
    agent.losGranted = false;
    agent.losDt = 0;
    agent.locoDue = false;
    agent.locoDt = 0;
    agent.locoAbstract = false;
    agent.animDue = false;
    agent.animDt = 0;
    return agent;
}

export class Scheduler {
    /**
     * @param {{ quality?: "high" | "low", budgets?: { losRays: number, astar: number, dijkstra: number }, maxAgents?: number }} [options]
     */
    constructor(options = {}) {
        this.budget = options.budgets ?? AI_BUDGETS[options.quality ?? "high"] ?? AI_BUDGETS.high;
        this.frameIndex = 0;
        this.now = 0;
        this.rays = 0;
        this.astar = 0;
        this.dijkstra = 0;
        this.brainTicks = 0;
        this.byTier = [0, 0, 0, 0];
        this._due = new Int32Array(options.maxAgents ?? 128);
        this._keys = new Float64Array(options.maxAgents ?? 128);
        this.stats = { frames: 0, rays: 0, maxRays: 0, brainTicks: 0, maxBrainTicks: 0, raysDenied: 0 };
    }

    setQuality(quality) {
        this.budget = AI_BUDGETS[quality] ?? this.budget;
    }

    _ensure(count) {
        if (count <= this._due.length) return;
        let size = this._due.length;
        while (size < count) size *= 2;
        this._due = new Int32Array(size);
        this._keys = new Float64Array(size);
    }

    _onTierChange(agent, tier, now) {
        agent.tier = tier;
        agent.nextBrainAt = Math.min(agent.nextBrainAt, alignedNext(now, agent.schedPhase, brainPeriod(tier)));
        const interval = AI_TIERS[tier].losInterval;
        agent.nextLosAt = Number.isFinite(interval)
            ? Math.min(agent.nextLosAt, alignedNext(now, agent.schedPhase, interval))
            : Infinity;
    }

    /**
     * Plans one frame for agents[0..count). dt = frame time (s), now = AI clock.
     * Returns the number of sight rays granted.
     */
    plan(agents, count, now, dt) {
        this.frameIndex += 1;
        this.now = now;
        this.rays = 0;
        this.astar = 0;
        this.dijkstra = 0;
        this.brainTicks = 0;
        this.byTier[0] = 0;
        this.byTier[1] = 0;
        this.byTier[2] = 0;
        this.byTier[3] = 0;
        this._ensure(count);
        let dueCount = 0;

        for (let index = 0; index < count; index += 1) {
            const agent = agents[index];
            if (!agent) continue;
            if (agent.dead) {
                agent.brainDue = false;
                agent.losGranted = false;
                agent.locoDue = false;
                agent.animDue = false;
                continue;
            }
            if (agent.nextTierAt === undefined) initSchedule(agent, now);

            if (now + EPS >= agent.nextTierAt) {
                const tier = computeTier(agent.schedDistance, agent.schedCombat, agent.schedOnScreen);
                if (tier !== agent.tier) this._onTierChange(agent, tier, now);
                agent.nextTierAt += TIER_PERIOD;
                if (agent.nextTierAt <= now) {
                    agent.nextTierAt += Math.ceil((now - agent.nextTierAt) / TIER_PERIOD + EPS) * TIER_PERIOD;
                }
            }
            const tier = agent.tier;
            const def = AI_TIERS[tier];
            this.byTier[tier] += 1;

            // Brain tick, phase kept stable: next = previous due time + period.
            if (now + EPS >= agent.nextBrainAt) {
                const period = brainPeriod(tier);
                agent.brainDue = true;
                agent.brainDt = now - agent.lastBrainAt;
                agent.lastBrainAt = now;
                agent.nextBrainAt += period;
                if (agent.nextBrainAt <= now + EPS) {
                    agent.nextBrainAt += Math.ceil((now + EPS - agent.nextBrainAt) / period + EPS) * period;
                }
                this.brainTicks += 1;
            } else {
                agent.brainDue = false;
            }

            // Locomotion: every frame (T0/T1), every 2nd frame (T2), abstract 2 Hz (T3).
            agent.locoAccum += dt;
            agent.locoAbstract = Boolean(def.abstract);
            let locoDue;
            if (def.abstract) locoDue = agent.locoAccum + EPS >= 1 / def.locoHz;
            else if ((def.locoEvery ?? 1) <= 1) locoDue = true;
            else locoDue = (this.frameIndex + agent.id) % def.locoEvery === 0;
            agent.locoDue = locoDue;
            if (locoDue) {
                agent.locoDt = agent.locoAccum;
                agent.locoAccum = 0;
            }

            // Animation: full (T0), half rate (T1), 15 Hz (T2), hidden (T3).
            agent.animAccum += dt;
            let animDue = false;
            if (def.abstract) {
                agent.animAccum = 0;
            } else if (def.animHz) {
                animDue = agent.animAccum + EPS >= 1 / def.animHz;
            } else {
                animDue = (def.animEvery ?? 1) <= 1 || (this.frameIndex + agent.id) % def.animEvery === 0;
            }
            agent.animDue = animDue;
            if (animDue) {
                agent.animDt = agent.animAccum;
                agent.animAccum = 0;
            }

            agent.losGranted = false;
            if (agent.wantsLos && Number.isFinite(def.losInterval) && now + EPS >= agent.nextLosAt) {
                const waited = Number.isFinite(agent.lastLosAt) ? now - agent.lastLosAt : 1e6;
                this._due[dueCount] = index;
                this._keys[dueCount] = tier * 1e7 - waited; // lower tier first, then longest wait
                dueCount += 1;
            }
        }

        // Insertion sort of the due list by key (≤ MAX_ENEMIES agents, no allocation).
        const due = this._due;
        const keys = this._keys;
        for (let i = 1; i < dueCount; i += 1) {
            const item = due[i];
            const key = keys[i];
            let j = i - 1;
            while (j >= 0 && keys[j] > key) {
                due[j + 1] = due[j];
                keys[j + 1] = keys[j];
                j -= 1;
            }
            due[j + 1] = item;
            keys[j + 1] = key;
        }
        const budget = this.budget.losRays;
        for (let k = 0; k < dueCount; k += 1) {
            if (this.rays >= budget) {
                this.stats.raysDenied += dueCount - k;
                break;
            }
            const agent = agents[due[k]];
            const interval = AI_TIERS[agent.tier].losInterval;
            const since = Number.isFinite(agent.lastLosAt) ? now - agent.lastLosAt : interval;
            agent.losGranted = true;
            agent.losDt = Math.min(Math.max(0, since), interval * 1.5);
            agent.lastLosAt = now;
            agent.nextLosAt = now + interval;
            this.rays += 1;
        }

        this.stats.frames += 1;
        this.stats.brainTicks += this.brainTicks;
        if (this.brainTicks > this.stats.maxBrainTicks) this.stats.maxBrainTicks = this.brainTicks;
        this.stats.rays += this.rays;
        if (this.rays > this.stats.maxRays) this.stats.maxRays = this.rays;
        return this.rays;
    }

    get remainingRays() {
        return Math.max(0, this.budget.losRays - this.rays);
    }

    /** Lower-priority ray (path smoothing) from what vision left this frame. */
    takeRay() {
        if (this.rays >= this.budget.losRays) return false;
        this.rays += 1;
        this.stats.rays += 1;
        if (this.rays > this.stats.maxRays) this.stats.maxRays = this.rays;
        return true;
    }

    takeAstar() {
        if (this.astar >= this.budget.astar) return false;
        this.astar += 1;
        return true;
    }

    takeDijkstra() {
        if (this.dijkstra >= this.budget.dijkstra) return false;
        this.dijkstra += 1;
        return true;
    }
}
