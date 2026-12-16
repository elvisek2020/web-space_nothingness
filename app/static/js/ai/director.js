// Directors (doc 03, 9.2–9.3). PopulationDirector: deterministic placement of the
// sector population in groups (squads) on the AI navigation data, with calm modes.
// PacingDirector: reinforcements after loud fighting, hunt mode at the end of a
// sector, boss trigger and completion. Pure module: no three.js, no DOM, all
// randomness from the injected rng (createRng(levelSeed ^ 0xA11CE).fork(...)).

import { NODE_KIND, NODE_TAG } from "./defaults.js";

export const DIRECTOR = Object.freeze({
    minStartDistance: 30, // graph metres from the start (relaxed when the map is small)
    relaxStartDistances: Object.freeze([30, 22, 15, 0]),
    groupSpacing: 12, // between group anchors (euclidean m, relaxed when needed)
    relaxSpacing: Object.freeze([12, 7, 3, 0]),
    memberRadiusMin: 1.5,
    memberRadiusMax: 3,
    memberSpacing: 1.5,
    memberAttempts: 14,
    roomWeightDistance: 80,
    roomWeightMin: 0.3,
    roomWeightMax: 1.5,
    nestRoomBonus: 1.3,
    // hunt mode (doc 03, 8.9)
    huntRemainingMin: 3,
    huntRemainingRatio: 0.15,
    huntNoContactSeconds: 25,
    huntInterval: 10,
});

/** Group sizes per family (doc 03, 9.2 table). */
export const GROUP_SIZE = Object.freeze({
    crawler: Object.freeze([3, 4]),
    hunter: Object.freeze([2, 2]),
    spitter: Object.freeze([1, 2]),
    stalker: Object.freeze([1, 1]),
    boss: Object.freeze([1, 1]),
});

const NEST_ROOM_KINDS = new Set(["storage", "lab", "greenhouse", "reactor", "service"]);
const CALM_MODES = Object.freeze(["patrol", "wander", "idle", "dormant", "ambush"]);

function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
}

/** Splits `count` agents into group sizes drawn from [min, max] (last group takes the rest). */
export function splitGroups(count, [min, max], rng) {
    const sizes = [];
    let left = count;
    while (left > 0) {
        const size = Math.min(left, min + Math.floor(rng.float() * (max - min + 1)));
        sizes.push(size);
        left -= size;
    }
    return sizes;
}

/**
 * Calm mode of a group from the profile weights (doc 03, 12.1). DORMANT needs a
 * nest (NEST node); elsewhere the weight goes to the other modes, so the doc's
 * "20 % dormant in nests" never parks an agent in the open.
 */
export function pickGroupCalmMode(weights, rng, hasNest) {
    let total = 0;
    for (let i = 0; i < CALM_MODES.length; i += 1) {
        const mode = CALM_MODES[i];
        if (mode === "dormant" && !hasNest) continue;
        total += Math.max(0, weights?.[mode] ?? 0);
    }
    if (total <= 0) return "idle";
    let roll = rng.float() * total;
    for (let i = 0; i < CALM_MODES.length; i += 1) {
        const mode = CALM_MODES[i];
        if (mode === "dormant" && !hasNest) continue;
        const weight = Math.max(0, weights?.[mode] ?? 0);
        if (roll < weight) return mode;
        roll -= weight;
    }
    return "idle";
}

/**
 * Anchor candidates: floor nav nodes (room / corridor, no door or vent node) plus
 * the world's spawn points, each with its graph distance from the start.
 */
function collectAnchors(nav, startDist, extraPoints, playerStart) {
    const graph = nav.graph;
    const anchors = [];
    for (let v = 0; v < graph.N; v += 1) {
        const kind = graph.kind[v];
        if (kind !== NODE_KIND.ROOM && kind !== NODE_KIND.CORRIDOR) continue;
        if (!startDist.reached(v)) continue;
        anchors.push({ x: graph.x[v], z: graph.z[v], node: v, room: graph.room[v], dist: startDist.dist(v), tags: graph.tags[v] });
    }
    (extraPoints ?? []).forEach((point) => {
        const node = graph.nearestNode(point.x, point.z);
        if (node < 0 || !startDist.reached(node)) return;
        const d0 = graph.lastNearestDist;
        anchors.push({ x: point.x, z: point.z, node, room: graph.room[node], dist: startDist.dist(node) + d0, tags: graph.tags[node] & ~NODE_TAG.NO_SPAWN });
    });
    anchors.forEach((anchor) => {
        anchor.euclid = playerStart ? Math.hypot(anchor.x - playerStart.x, anchor.z - playerStart.z) : Infinity;
    });
    return anchors;
}

function roomWeight(nav, anchor) {
    const room = anchor.room >= 0 ? nav.rooms[anchor.room] : null;
    let weight = clamp(anchor.dist / DIRECTOR.roomWeightDistance, DIRECTOR.roomWeightMin, DIRECTOR.roomWeightMax);
    if (room && NEST_ROOM_KINDS.has(room.kind)) weight *= DIRECTOR.nestRoomBonus;
    return weight;
}

/**
 * PopulationDirector (doc 03, 9.2): places the wave and the elites in groups.
 * @param {object} input
 * @param {object} input.nav             AiNav (ai/level-adapter.js)
 * @param {Record<string, number>} input.enemies   LEVEL_CONFIGS[n].enemies
 * @param {Record<string, number>} [input.elite]   LEVEL_CONFIGS[n].elite
 * @param {(type: string) => { radius: number, family: string, ceilingStalker?: boolean, calm?: object }} input.typeInfo
 * @param {object} input.rng             createRng(...).fork("director")
 * @param {(x: number, z: number, radius: number, type: string) => boolean} input.isFree  walkable and not inside a collider
 * @param {(ax: number, az: number, bx: number, bz: number) => boolean} [input.hasLineOfSight]  to the player start
 * @param {{ x: number, z: number }} input.playerStart
 * @param {number} input.safeRadius      SPAWN_SAFE_RADIUS
 * @param {Array<{ x: number, z: number }>} [input.extraPoints]  WorldData.spawnPoints
 * @returns {{ spawns: object[], groups: object[], warnings: string[] }}
 */
export function planPopulation(input) {
    const { nav, rng, isFree, playerStart, safeRadius } = input;
    const graph = nav.graph;
    const warnings = [];
    const spawns = [];
    const groups = [];
    const startDist = graph.createSearchState();
    if (nav.startNode >= 0) graph.dijkstraBounded(nav.startNode, Infinity, { sizeClass: 0 }, startDist);
    const anchors = collectAnchors(nav, startDist, input.extraPoints, playerStart);
    const used = [];

    // Group list: per type (in config order), elites spread one per group first.
    const plan = [];
    const types = Object.keys(input.enemies ?? {});
    Object.keys(input.elite ?? {}).forEach((type) => {
        if (!types.includes(type)) types.push(type);
    });
    types.forEach((type) => {
        const normal = Math.max(0, input.enemies?.[type] ?? 0);
        const elite = Math.max(0, input.elite?.[type] ?? 0);
        if (normal + elite === 0) return;
        const info = input.typeInfo(type);
        if (!info) {
            warnings.push(`unknown enemy type ${type}`);
            return;
        }
        const sizes = splitGroups(normal + elite, GROUP_SIZE[info.family] ?? [1, 1], rng);
        // Elites round-robin over the groups: one per group first (doc 03, 9.2 step 7).
        const elites = sizes.map(() => 0);
        let elitesLeft = elite;
        while (elitesLeft > 0) {
            let placed = false;
            for (let g = 0; g < sizes.length && elitesLeft > 0; g += 1) {
                if (elites[g] >= sizes[g]) continue;
                elites[g] += 1;
                elitesLeft -= 1;
                placed = true;
            }
            if (!placed) break;
        }
        sizes.forEach((size, g) => {
            const members = [];
            for (let i = 0; i < size; i += 1) members.push(i < elites[g]);
            plan.push({ type, info, members });
        });
    });

    const pickAnchor = (info, groupIndex) => {
        const needsCeiling = Boolean(info.ceilingStalker);
        for (const minStart of DIRECTOR.relaxStartDistances) {
            for (const spacing of DIRECTOR.relaxSpacing) {
                for (const allowLos of [false, true]) {
                    const candidates = [];
                    let total = 0;
                    for (let i = 0; i < anchors.length; i += 1) {
                        const anchor = anchors[i];
                        if (anchor.euclid < safeRadius + 1 || anchor.dist < minStart) continue;
                        if (anchor.tags & NODE_TAG.NO_SPAWN) continue;
                        if (needsCeiling && !(anchor.tags & NODE_TAG.CEILING_OK)) continue;
                        if (!isFree(anchor.x, anchor.z, info.radius, info.type)) continue;
                        let spaced = true;
                        for (let u = 0; u < used.length && spaced; u += 1) {
                            if (Math.hypot(used[u].x - anchor.x, used[u].z - anchor.z) < spacing) spaced = false;
                        }
                        if (!spaced) continue;
                        if (!allowLos && input.hasLineOfSight && playerStart && input.hasLineOfSight(anchor.x, anchor.z, playerStart.x, playerStart.z)) continue;
                        const weight = roomWeight(nav, anchor);
                        candidates.push(anchor, weight);
                        total += weight;
                    }
                    if (candidates.length === 0) continue;
                    let roll = rng.float() * total;
                    for (let c = 0; c < candidates.length; c += 2) {
                        roll -= candidates[c + 1];
                        if (roll < 0 || c + 2 >= candidates.length) return candidates[c];
                    }
                }
            }
        }
        warnings.push(`no spawn anchor for group ${groupIndex} (${info.type})`);
        return null;
    };

    plan.forEach((entry, groupIndex) => {
        const info = { ...entry.info, type: entry.type };
        const anchor = pickAnchor(info, groupIndex);
        if (!anchor) return;
        used.push(anchor);
        const hasNest = Boolean(anchor.tags & NODE_TAG.NEST);
        const calmMode = pickGroupCalmMode(info.calm, rng, hasNest);
        const group = { id: groups.length, type: entry.type, family: info.family, anchorNode: anchor.node, x: anchor.x, z: anchor.z, calmMode, members: [] };
        groups.push(group);
        const placed = [];
        entry.members.forEach((elite, memberIndex) => {
            let x = anchor.x;
            let z = anchor.z;
            let ok = memberIndex === 0 && isFree(x, z, info.radius, info.type);
            for (let attempt = 0; !ok && attempt < DIRECTOR.memberAttempts; attempt += 1) {
                const angle = rng.float() * Math.PI * 2;
                const radius = DIRECTOR.memberRadiusMin + rng.float() * (DIRECTOR.memberRadiusMax - DIRECTOR.memberRadiusMin);
                x = anchor.x + Math.sin(angle) * radius;
                z = anchor.z + Math.cos(angle) * radius;
                if (playerStart && Math.hypot(x - playerStart.x, z - playerStart.z) < safeRadius) continue;
                if (!isFree(x, z, info.radius, info.type)) continue;
                ok = placed.every((p) => Math.hypot(p.x - x, p.z - z) >= DIRECTOR.memberSpacing);
            }
            if (!ok) {
                // Crowded anchor: the member opens its own spot (still a member of the group).
                const fallback = pickAnchor(info, groupIndex);
                if (!fallback) return;
                used.push(fallback);
                x = fallback.x;
                z = fallback.z;
            }
            placed.push({ x, z });
            const node = graph.nearestNode(x, z);
            group.members.push(spawns.length);
            spawns.push({
                type: entry.type,
                elite,
                x,
                z,
                node,
                room: node >= 0 ? graph.room[node] : -1,
                group: group.id,
                calmMode,
                homeNode: anchor.node,
            });
        });
    });
    return { spawns, groups, warnings };
}

/**
 * PacingDirector (doc 03, 9.3 and 8.9): bookkeeping only; the manager spawns and
 * pings. Reinforcements keep the legacy REINFORCEMENTS numbers.
 */
export class PacingDirector {
    /**
     * @param {{ interval: number, crawlers: number, maxWaves: number, loudWindow: number, loudRadius: number, minDistance: number }} reinforcements
     */
    constructor(reinforcements) {
        this.config = reinforcements;
        this.reinforcementTimer = reinforcements.interval;
        this.reinforcementWaves = 0;
        this.lastLoudShot = -Infinity;
        this.lastContact = 0;
        this.initialPopulation = 0;
        this.hunt = false;
        this.nextHuntPing = 0;
    }

    /** A player gunshot (or explosion) at least loudRadius loud. */
    noteLoud(now) {
        this.lastLoudShot = now;
    }

    /** Sight or damage either way: resets the hunt-mode timer. */
    noteContact(now) {
        this.lastContact = now;
        if (this.hunt) this.hunt = false;
    }

    setInitialPopulation(count, now = 0) {
        this.initialPopulation = count;
        this.lastContact = now;
    }

    /**
     * Reinforcement step: returns true when a wave should spawn now (the caller
     * picks the points and calls reinforced()). retry(seconds) delays the next check.
     */
    wantsReinforcements(dt, now, living, bossSpawned) {
        const config = this.config;
        if (bossSpawned || this.reinforcementWaves >= config.maxWaves) return false;
        this.reinforcementTimer -= dt;
        if (this.reinforcementTimer > 0) return false;
        if (!living || now - this.lastLoudShot > config.loudWindow) {
            this.reinforcementTimer = 2;
            return false;
        }
        return true;
    }

    retry(seconds) {
        this.reinforcementTimer = seconds;
    }

    reinforced() {
        this.reinforcementWaves += 1;
        this.reinforcementTimer = this.config.interval;
    }

    /**
     * Hunt mode (doc 03, 8.9): ≤ max(3, 15 % of the initial population) left and no
     * contact for 25 s. Returns true when the remaining agents should be pinged now.
     */
    huntDue(now, remaining) {
        const limit = Math.max(DIRECTOR.huntRemainingMin, Math.ceil(this.initialPopulation * DIRECTOR.huntRemainingRatio));
        const active = remaining > 0 && remaining <= limit && now - this.lastContact >= DIRECTOR.huntNoContactSeconds;
        if (!active) {
            this.hunt = false;
            return false;
        }
        if (!this.hunt) {
            this.hunt = true;
            this.nextHuntPing = now;
        }
        if (now + 1e-9 < this.nextHuntPing) return false;
        this.nextHuntPing = now + DIRECTOR.huntInterval;
        return true;
    }
}
