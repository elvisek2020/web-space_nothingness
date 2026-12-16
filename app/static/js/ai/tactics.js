// Tactical queries over the nav graph (doc 03, 8.4–8.7): surround slots,
// flank route, retreat target, search points, ambush spot, patrol loop and
// wander target. Pure module: no three.js, no DOM. A Tactics instance owns its
// search states and buffers, so queries do not allocate.
//
// Every graph query costs one A* or Dijkstra: the brain asks the scheduler
// budget (takeAstar / takeDijkstra) before calling.

import { TACTICS } from "./behavior-defaults.js";
import { EDGE_KIND, NODE_KIND, NODE_TAG } from "./defaults.js";
import { DEG, TWO_PI, headingTowards, nextRandom, wrapAngle } from "./math.js";
import { SEARCH_MODE } from "./nav-graph.js";
import { wasVisited } from "./senses.js";

// ------------------------------------------------------------------ surround slots

/**
 * Surround slots around the player (doc 03, 8.6). Slot k sits at angle
 * θ0 + k·2π/n (direction (sin θ, cos θ), θ0 = player → presser) and radius r.
 * A slot must be walkable and have thick clearance from the player
 * (query.isWalkable(x, z, r), query.thickClear(ax, az, bx, bz, r)); otherwise it
 * slides along the circle in 15° steps to the nearest valid angle that is not
 * taken by another slot. out: Float64Array(2n) x/z pairs, valid: Uint8Array(n).
 * Returns the number of valid slots.
 */
export function surroundSlots(px, pz, count, theta0, radius, out, valid, query = null, agentRadius = TACTICS.slotAgentRadius) {
    const n = Math.min(count, TACTICS.maxSlots, Math.floor(out.length / 2), valid.length);
    const step = TACTICS.slotStepDeg * DEG;
    const spacing = n > 0 ? TWO_PI / n : TWO_PI;
    const minGap = Math.min(step, spacing) * 0.5;
    const maxShift = Math.floor(Math.PI / step);
    let validCount = 0;
    for (let k = 0; k < n; k += 1) {
        const base = theta0 + k * spacing;
        let placed = false;
        for (let shift = 0; shift <= maxShift && !placed; shift += 1) {
            for (let sign = 1; sign >= -1; sign -= 2) {
                if (shift === 0 && sign < 0) continue;
                const angle = base + sign * shift * step;
                if (!slotAngleFree(px, pz, angle, radius, out, valid, k, minGap)) continue;
                const x = px + Math.sin(angle) * radius;
                const z = pz + Math.cos(angle) * radius;
                if (query && (!query.isWalkable(x, z, agentRadius) || !query.thickClear(px, pz, x, z, agentRadius))) continue;
                out[2 * k] = x;
                out[2 * k + 1] = z;
                valid[k] = 1;
                validCount += 1;
                placed = true;
                break;
            }
        }
        if (!placed) {
            out[2 * k] = px + Math.sin(base) * radius;
            out[2 * k + 1] = pz + Math.cos(base) * radius;
            valid[k] = 0;
        }
    }
    return validCount;
}

function slotAngleFree(px, pz, angle, radius, out, valid, upTo, minGap) {
    for (let j = 0; j < upTo; j += 1) {
        if (!valid[j]) continue;
        const other = headingTowards(out[2 * j] - px, out[2 * j + 1] - pz);
        if (Math.abs(wrapAngle(other - angle)) < minGap) return false;
    }
    return true;
}

/**
 * Greedy slot assignment by the smallest angular difference (n ≤ 8, doc 03 8.6).
 * outAssign[a] = slot index or −1. Each valid slot is used at most once.
 */
export function assignSlots(px, pz, slots, valid, slotCount, agentXs, agentZs, agentCount, outAssign) {
    for (let a = 0; a < agentCount; a += 1) outAssign[a] = -1;
    let usedMask = 0;
    let assignedMask = 0;
    const rounds = Math.min(agentCount, slotCount);
    for (let round = 0; round < rounds; round += 1) {
        let bestA = -1;
        let bestS = -1;
        let bestDiff = Infinity;
        for (let a = 0; a < agentCount; a += 1) {
            if (assignedMask & (1 << a)) continue;
            const agentAngle = headingTowards(agentXs[a] - px, agentZs[a] - pz);
            for (let s = 0; s < slotCount; s += 1) {
                if (!valid[s] || usedMask & (1 << s)) continue;
                const slotAngle = headingTowards(slots[2 * s] - px, slots[2 * s + 1] - pz);
                const diff = Math.abs(wrapAngle(slotAngle - agentAngle));
                if (diff < bestDiff) {
                    bestDiff = diff;
                    bestA = a;
                    bestS = s;
                }
            }
        }
        if (bestA < 0) break;
        outAssign[bestA] = bestS;
        assignedMask |= 1 << bestA;
        usedMask |= 1 << bestS;
    }
    return outAssign;
}

// ------------------------------------------------------------------ graph tactics

export class Tactics {
    /**
     * @param {import("./nav-graph.js").NavGraph} graph
     * @param {import("./path-service.js").PathService | null} [paths] flow fields
     *   are reused for "distance to the player" when they point at the same node.
     */
    constructor(graph, paths = null) {
        this.graph = graph;
        this.paths = paths;
        const N = Math.max(1, graph.N);
        this.search = graph.createSearchState();
        this.playerState = graph.createSearchState();
        this.marked = new Uint32Array(Math.max(1, graph.M));
        this.onMain = new Uint32Array(N);
        this.markGen = 0;
        this.mainPath = new Int32Array(N);
        this.mainCount = 0;
        this.flankPath = new Int32Array(N);
        this.flankLength = 0;
        this.flankRealLength = 0;
        this.directLength = 0;
        this.retreatPath = new Int32Array(N);
        this.retreatLength = 0;
        this.retreat = { node: -1, score: -Infinity, improvement: 0, cornered: false };
        this.roomCount = graph.roomCount;
        this._roomPick = new Int32Array(Math.max(1, graph.roomCount)).fill(-1);
        this._rooms = new Int32Array(Math.max(1, graph.roomCount));
        this._roomScore = new Float64Array(Math.max(1, graph.roomCount));
        this._anchors = null;
        this._opts = { sizeClass: 0, canVent: false, penalty: null, mode: SEARCH_MODE.WALK, maxExpansions: Infinity };
        this._player = { node: -1, sizeClass: -1, version: -1, flow: false };
        this.ventEntry = new Uint8Array(N);
        for (let u = 0; u < graph.N; u += 1) {
            for (let k = graph.off[u]; k < graph.off[u + 1]; k += 1) {
                if (graph.ekind[k] === EDGE_KIND.VENT_ENTRY) this.ventEntry[u] = 1;
            }
        }
        this._flankPenalty = (k) => (this.marked[k] === this.markGen ? this.graph.len[k] * (TACTICS.flankPenalty - 1) : 0);
        this._retreatPenalty = (k) =>
            this.playerDistance(this.graph.to[k]) < TACTICS.retreatNearPlayer
                ? this.graph.len[k] * (TACTICS.retreatNearPenalty - 1)
                : 0;
        this.stats = { searches: 0 };
    }

    _searchOpts(sizeClass = 0, canVent = false, penalty = null) {
        const opts = this._opts;
        opts.sizeClass = sizeClass;
        opts.canVent = Boolean(canVent);
        opts.penalty = penalty;
        opts.mode = SEARCH_MODE.WALK;
        return opts;
    }

    // -------------------------------------------------------- player distance field

    /**
     * Makes playerDistance()/playerNextHop() valid for playerNode: reuses the
     * PathService flow field when it points at the same node, otherwise runs one
     * Dijkstra (cached until the player node, size class or navVersion changes).
     */
    preparePlayerField(playerNode, sizeClass = 0) {
        const p = this._player;
        const graph = this.graph;
        if (this.paths && this.paths.flowSource(sizeClass) === playerNode && playerNode >= 0) {
            p.node = playerNode;
            p.sizeClass = sizeClass;
            p.flow = true;
            return false;
        }
        if (p.node === playerNode && p.sizeClass === sizeClass && !p.flow && p.version === graph.navVersion) return false;
        graph.dijkstraBounded(playerNode, Infinity, this._searchOpts(sizeClass), this.playerState);
        this.stats.searches += 1;
        p.node = playerNode;
        p.sizeClass = sizeClass;
        p.version = graph.navVersion;
        p.flow = false;
        return true;
    }

    playerDistance(node) {
        const p = this._player;
        if (p.flow) return this.paths.flowDistance(p.sizeClass, node);
        return this.playerState.dist(node);
    }

    playerNextHop(node) {
        const p = this._player;
        if (p.flow) return this.paths.flowNextHop(p.sizeClass, node);
        return this.playerState.prevOf(node);
    }

    // -------------------------------------------------------- rooms

    /** Per room: the node closest to the centroid of its room nodes (−1 = empty room). */
    roomAnchors() {
        if (this._anchors) return this._anchors;
        const graph = this.graph;
        const R = graph.roomCount;
        const anchors = new Int32Array(Math.max(1, R)).fill(-1);
        const sx = new Float64Array(Math.max(1, R));
        const sz = new Float64Array(Math.max(1, R));
        const count = new Int32Array(Math.max(1, R));
        const preferKind = (v) => graph.kind[v] === NODE_KIND.ROOM;
        // Centroid of the room-kind nodes; rooms without any use all their nodes.
        const hasPreferred = new Uint8Array(Math.max(1, R));
        for (let v = 0; v < graph.N; v += 1) {
            const r = graph.room[v];
            if (r >= 0 && r < R && preferKind(v)) hasPreferred[r] = 1;
        }
        for (let v = 0; v < graph.N; v += 1) {
            const r = graph.room[v];
            if (r < 0 || r >= R || (hasPreferred[r] && !preferKind(v))) continue;
            sx[r] += graph.x[v];
            sz[r] += graph.z[v];
            count[r] += 1;
        }
        const best = new Float64Array(Math.max(1, R)).fill(Infinity);
        for (let v = 0; v < graph.N; v += 1) {
            const r = graph.room[v];
            if (r < 0 || r >= R || count[r] === 0 || (hasPreferred[r] && !preferKind(v))) continue;
            const cx = sx[r] / count[r];
            const cz = sz[r] / count[r];
            const d = (graph.x[v] - cx) ** 2 + (graph.z[v] - cz) ** 2;
            if (d < best[r]) {
                best[r] = d;
                anchors[r] = v;
            }
        }
        this._anchors = anchors;
        return anchors;
    }

    // -------------------------------------------------------- flank

    _entryNode(path, count, playerRoom) {
        const graph = this.graph;
        if (count < 2) return -1;
        if (playerRoom < 0) return path[count - 2];
        let i = count - 1;
        while (i >= 0 && graph.room[path[i]] === playerRoom) i -= 1;
        if (i < 0) return -1;
        if (i + 1 < count && graph.kind[path[i + 1]] === NODE_KIND.DOOR) return path[i + 1];
        return path[i];
    }

    _nextMark() {
        this.markGen += 1;
        if (this.markGen >= 0xfffffff0) {
            this.marked.fill(0);
            this.onMain.fill(0);
            this.markGen = 1;
        }
        return this.markGen;
    }

    /**
     * Flank route (doc 03, 8.6): A* from agentNode to playerNode with ×4 cost on
     * the presser's main route (flow field from presserNode). Accepted when
     * length ≤ 1.8 × direct + 10 m, it enters the player's room through another
     * door node than the main route, and ≤ 30 % of its nodes (outside the player's
     * room, without the start) lie on the main route. Returns the node count in
     * this.flankPath (0 = no flank, the agent stays a presser).
     * opts: { sizeClass, canVent, presserNode = agentNode }
     */
    flankRoute(agentNode, playerNode, opts = null) {
        const graph = this.graph;
        this.flankLength = 0;
        if (agentNode < 0 || playerNode < 0 || agentNode === playerNode) return 0;
        const sizeClass = opts?.sizeClass ?? 0;
        const canVent = Boolean(opts?.canVent);
        const presserNode = opts?.presserNode ?? agentNode;
        this.preparePlayerField(playerNode, sizeClass);
        const direct = this.playerDistance(agentNode);
        if (!Number.isFinite(direct)) return 0;
        this.directLength = direct;

        const gen = this._nextMark();
        this.mainCount = 0;
        let v = presserNode;
        for (let guard = 0; v >= 0 && guard <= graph.N; guard += 1) {
            this.mainPath[this.mainCount++] = v;
            this.onMain[v] = gen;
            if (v === playerNode) break;
            const next = this.playerNextHop(v);
            if (next < 0) break;
            const forward = graph.edgeBetween(v, next);
            const backward = graph.edgeBetween(next, v);
            if (forward >= 0) this.marked[forward] = gen;
            if (backward >= 0) this.marked[backward] = gen;
            v = next;
        }
        if (this.mainCount < 2 || this.mainPath[this.mainCount - 1] !== playerNode) return 0;

        const length = graph.astar(agentNode, playerNode, this._searchOpts(sizeClass, canVent, this._flankPenalty), this.search);
        this._opts.penalty = null;
        this.stats.searches += 1;
        if (length === 0) return 0;
        let real = 0;
        for (let i = 0; i < length; i += 1) {
            this.flankPath[i] = graph.pathBuf[i];
            if (i > 0) {
                const k = graph.edgeBetween(this.flankPath[i - 1], this.flankPath[i]);
                real += k >= 0 ? graph.len[k] : 0;
            }
        }
        if (real > TACTICS.flankMaxRatio * direct + TACTICS.flankSlack) return 0;

        const playerRoom = graph.room[playerNode];
        const flankEntry = this._entryNode(this.flankPath, length, playerRoom);
        const mainEntry = this._entryNode(this.mainPath, this.mainCount, playerRoom);
        if (flankEntry < 0 || flankEntry === mainEntry) return 0;

        let shared = 0;
        let counted = 0;
        for (let i = 1; i < length; i += 1) {
            const node = this.flankPath[i];
            if (playerRoom >= 0 && graph.room[node] === playerRoom) continue;
            counted += 1;
            if (this.onMain[node] === gen) shared += 1;
        }
        if (counted > 0 && shared / counted > TACTICS.flankMaxShared) return 0;
        this.flankLength = length;
        this.flankRealLength = real;
        return length;
    }

    /** Share of `path` nodes (excluding index 0) that are on the last main route. */
    sharedWithMain(path, count) {
        let shared = 0;
        for (let i = 1; i < count; i += 1) if (this.onMain[path[i]] === this.markGen) shared += 1;
        return count > 1 ? shared / (count - 1) : 0;
    }

    // -------------------------------------------------------- retreat

    /**
     * Retreat target (doc 03, 8.7) among nodes ≤ 45 m away by graph:
     *   score = playerDist(node) − playerDist(agent) − 0.3 × pathLen
     *         + 10 (NEST) + 8 (vent entry, canVent) + 6 (room > 2 hops from the player)
     * Paths into nodes closer than 5 m to the player cost ×10 (no running past
     * the player). cornered = best improvement < 8 m with the player ≤ 15 m away
     * by graph (→ berserk); a target improving < 8 m with the player far is dropped.
     * Returns this.retreat { node, score, improvement, cornered }; the path is in
     * this.retreatPath[0..retreatLength) from the agent to the target.
     * opts: { sizeClass, canVent, playerNode, playerRoom?, radius = 45 }
     */
    retreatTarget(agentNode, opts) {
        const graph = this.graph;
        const result = this.retreat;
        result.node = -1;
        result.score = -Infinity;
        result.improvement = 0;
        result.cornered = false;
        this.retreatLength = 0;
        const playerNode = opts?.playerNode ?? -1;
        if (agentNode < 0 || playerNode < 0) return result;
        const sizeClass = opts?.sizeClass ?? 0;
        const canVent = Boolean(opts?.canVent);
        this.preparePlayerField(playerNode, sizeClass);
        const base = this.playerDistance(agentNode);
        if (!Number.isFinite(base)) return result;
        const playerRoom = opts?.playerRoom ?? graph.room[playerNode];
        graph.dijkstraBounded(
            agentNode,
            opts?.radius ?? TACTICS.retreatRadius,
            this._searchOpts(sizeClass, canVent, this._retreatPenalty),
            this.search,
        );
        this._opts.penalty = null;
        this.stats.searches += 1;

        let bestNode = -1;
        let bestScore = -Infinity;
        let bestImprovement = 0;
        for (let v = 0; v < graph.N; v += 1) {
            if (v === agentNode || !this.search.reached(v)) continue;
            const playerDist = this.playerDistance(v);
            if (!Number.isFinite(playerDist) || playerDist < TACTICS.retreatNearPlayer) continue;
            const improvement = playerDist - base;
            let score = improvement - TACTICS.retreatPathWeight * this.search.dist(v);
            if (graph.tags[v] & NODE_TAG.NEST) score += TACTICS.retreatNestBonus;
            if (canVent && this.ventEntry[v]) score += TACTICS.retreatVentBonus;
            const room = graph.room[v];
            if (room >= 0 && playerRoom >= 0 && graph.hops(room, playerRoom) > TACTICS.retreatHopsMin) {
                score += TACTICS.retreatHopsBonus;
            }
            if (score > bestScore) {
                bestScore = score;
                bestNode = v;
                bestImprovement = improvement;
            }
        }
        result.score = bestScore;
        result.improvement = bestImprovement;
        // Cornered (→ berserk) only with the player close; far away a poor target is just a poor target.
        result.cornered =
            (bestNode < 0 || bestImprovement < TACTICS.corneredImprovement) && base <= TACTICS.corneredPlayerDistance;
        if (!result.cornered && bestImprovement < TACTICS.corneredImprovement) bestNode = -1;
        result.node = bestNode;
        if (bestNode >= 0) {
            let count = 0;
            for (let u = bestNode; u >= 0 && count < graph.N; u = this.search.prevOf(u)) count += 1;
            let index = count;
            for (let u = bestNode; u >= 0 && index > 0; u = this.search.prevOf(u)) this.retreatPath[--index] = u;
            this.retreatLength = count;
        }
        return result;
    }

    // -------------------------------------------------------- search

    /**
     * Search points (doc 03, 8.5): first up to `local` floor nodes of the room where the
     * player was lost (searchLocalMin–searchLocalMax m by graph, spread apart, nearest
     * first: the searcher walks round that room), then nodes from different rooms within
     * `radius` m by graph of lkpNode, sorted by (1) not searched recently
     * (memory.visitedAt), (2) towards lkpVel (up to −30 % distance), (3) distance.
     * One node per room: the room anchor when reachable, else its nearest node.
     * opts: { memory, now, dirX, dirZ, radius = 18, max = 6, rooms = 4, local = 2, sizeClass, canVent }
     * Returns the count written into out (Int32Array).
     */
    searchPoints(lkpNode, opts, out) {
        const graph = this.graph;
        if (lkpNode < 0) return 0;
        const total = Math.min(opts?.max ?? TACTICS.searchMax, out.length);
        const localMax = Math.min(opts?.local ?? TACTICS.searchLocal, total);
        const memory = opts?.memory ?? null;
        const now = opts?.now ?? 0;
        let dirX = opts?.dirX ?? 0;
        let dirZ = opts?.dirZ ?? 0;
        const dirLen = Math.sqrt(dirX * dirX + dirZ * dirZ);
        const useDir = dirLen > 0.3;
        if (useDir) {
            dirX /= dirLen;
            dirZ /= dirLen;
        }
        graph.dijkstraBounded(
            lkpNode,
            opts?.radius ?? TACTICS.searchRadius,
            this._searchOpts(opts?.sizeClass ?? 0, opts?.canVent),
            this.search,
        );
        this.stats.searches += 1;
        // --- the room where the player was lost: nodes around the shelves, nearest first
        let count = 0;
        const home = graph.room[lkpNode];
        const lkpX = graph.x[lkpNode];
        const lkpZ = graph.z[lkpNode];
        const spread2 = TACTICS.searchLocalSpread * TACTICS.searchLocalSpread;
        while (home >= 0 && count < localMax) {
            let best = -1;
            let bestDist = Infinity;
            for (let v = 0; v < graph.N; v += 1) {
                if (graph.room[v] !== home || !this.search.reached(v)) continue;
                if (graph.kind[v] !== NODE_KIND.ROOM && graph.kind[v] !== NODE_KIND.CORRIDOR) continue;
                const d = this.search.dist(v);
                if (d < TACTICS.searchLocalMin || d > TACTICS.searchLocalMax || d >= bestDist) continue;
                let ok = (graph.x[v] - lkpX) ** 2 + (graph.z[v] - lkpZ) ** 2 >= TACTICS.searchLocalMin * TACTICS.searchLocalMin;
                for (let j = 0; j < count && ok; j += 1) {
                    ok = (graph.x[v] - graph.x[out[j]]) ** 2 + (graph.z[v] - graph.z[out[j]]) ** 2 >= spread2;
                }
                if (!ok) continue;
                best = v;
                bestDist = d;
            }
            if (best < 0) break;
            out[count++] = best;
        }
        const localCount = count;
        const max = Math.min(total, localCount + (opts?.rooms ?? TACTICS.searchRooms));
        const pick = this._roomPick;
        const rooms = this._rooms;
        let roomCount = 0;
        for (let v = 0; v < graph.N; v += 1) {
            if (!this.search.reached(v)) continue;
            const r = graph.room[v];
            if (r < 0 || r >= this.roomCount) continue;
            if (pick[r] < 0) {
                rooms[roomCount++] = r;
                pick[r] = v;
            } else if (this.search.dist(v) < this.search.dist(pick[r])) {
                pick[r] = v;
            }
        }
        const anchors = this.roomAnchors();
        const lx = graph.x[lkpNode];
        const lz = graph.z[lkpNode];
        const score = this._roomScore;
        for (let i = 0; i < roomCount; i += 1) {
            const r = rooms[i];
            if (anchors[r] >= 0 && this.search.reached(anchors[r])) pick[r] = anchors[r];
            const node = pick[r];
            let s = this.search.dist(node);
            if (useDir) {
                const dx = graph.x[node] - lx;
                const dz = graph.z[node] - lz;
                const d = Math.sqrt(dx * dx + dz * dz);
                if (d > 1e-6) s *= 1 - TACTICS.searchDirectionBonus * Math.max(0, (dx * dirX + dz * dirZ) / d);
            }
            if (memory && wasVisited(memory, r, now)) s += 1e6; // searched recently → last
            score[i] = s;
        }
        while (count < max) {
            let best = -1;
            for (let i = 0; i < roomCount; i += 1) {
                if (rooms[i] < 0) continue;
                if (best < 0 || score[i] < score[best]) best = i;
            }
            if (best < 0) break;
            const node = pick[rooms[best]];
            pick[rooms[best]] = -1;
            rooms[best] = -1;
            let fresh = true;
            for (let j = 0; j < localCount && fresh; j += 1) fresh = out[j] !== node;
            if (fresh) out[count++] = node;
        }
        for (let i = 0; i < roomCount; i += 1) if (rooms[i] >= 0) pick[rooms[i]] = -1;
        if (count === 0) count = this._spreadPoints(lkpNode, out, max);
        return count;
    }

    /** Fallback without rooms: nodes in distance order, ≥ 6 m apart. */
    _spreadPoints(lkpNode, out, max) {
        const graph = this.graph;
        let count = 0;
        out[count++] = lkpNode;
        let lastDist = 0;
        while (count < max) {
            let best = -1;
            for (let v = 0; v < graph.N; v += 1) {
                if (!this.search.reached(v) || this.search.dist(v) <= lastDist) continue;
                let ok = true;
                for (let j = 0; j < count && ok; j += 1) {
                    const dx = graph.x[v] - graph.x[out[j]];
                    const dz = graph.z[v] - graph.z[out[j]];
                    ok = dx * dx + dz * dz >= TACTICS.searchMinSpread * TACTICS.searchMinSpread;
                }
                if (ok && (best < 0 || this.search.dist(v) < this.search.dist(best))) best = v;
            }
            if (best < 0) break;
            out[count++] = best;
            lastDist = this.search.dist(best);
        }
        return count;
    }

    // -------------------------------------------------------- ambush, patrol, wander

    /**
     * Nearest node (by graph, ≤ radius) tagged AMBUSH or COVER (doc 03, 8.7).
     * opts: { radius = 20, tagMask, sizeClass, canVent }. Returns −1 if none.
     */
    ambushSpot(fromNode, opts = null) {
        const graph = this.graph;
        if (fromNode < 0) return -1;
        const mask = opts?.tagMask ?? NODE_TAG.AMBUSH | NODE_TAG.COVER;
        graph.dijkstraBounded(
            fromNode,
            opts?.radius ?? TACTICS.ambushRadius,
            this._searchOpts(opts?.sizeClass ?? 0, opts?.canVent),
            this.search,
        );
        this.stats.searches += 1;
        let best = -1;
        for (let v = 0; v < graph.N; v += 1) {
            if (!(graph.tags[v] & mask) || !this.search.reached(v)) continue;
            if (best < 0 || this.search.dist(v) < this.search.dist(best)) best = v;
        }
        return best;
    }

    /**
     * Patrol loop (doc 03, 8.4): random walk over adjacent rooms (roomHops = 1)
     * without immediate return, 3–6 rooms whose anchors are ≤ 45 m by graph from
     * home. out (Int32Array ≥ maxRooms) gets room anchor nodes; the loop closes from
     * the last stop back to out[0]. Returns the count (< 2 = no patrol possible).
     * opts: { radius = 45, minRooms = 3, maxRooms = 6, sizeClass, canVent }
     */
    patrolRoute(homeNode, rng, opts, out) {
        const graph = this.graph;
        if (homeNode < 0) return 0;
        const anchors = this.roomAnchors();
        graph.dijkstraBounded(homeNode, opts?.radius ?? 45, this._searchOpts(opts?.sizeClass ?? 0, opts?.canVent), this.search);
        this.stats.searches += 1;
        // The generator's patrol routes come first (doc 03, 2.1); the random walk is the fallback.
        const designed = this._designedPatrol(rng, out);
        if (designed >= 2) return designed;
        const reachable = (r) => r >= 0 && anchors[r] >= 0 && this.search.reached(anchors[r]);
        let start = graph.room[homeNode];
        if (!reachable(start)) {
            start = -1;
            for (let r = 0; r < this.roomCount; r += 1) {
                if (reachable(r) && (start < 0 || this.search.dist(anchors[r]) < this.search.dist(anchors[start]))) start = r;
            }
        }
        if (start < 0) return 0;
        const minRooms = opts?.minRooms ?? 3;
        const maxRooms = Math.min(opts?.maxRooms ?? 6, out.length);
        const target = Math.min(maxRooms, minRooms + Math.floor(nextRandom(rng) * (maxRooms - minRooms + 1)));
        const candidates = this._rooms;
        let count = 0;
        out[count++] = anchors[start];
        let previous = -1;
        let current = start;
        while (count < target) {
            let n = 0;
            for (let pass = 0; pass < 2 && n === 0; pass += 1) {
                for (let r = 0; r < this.roomCount; r += 1) {
                    if (r === current || r === previous || !reachable(r) || graph.hops(current, r) !== 1) continue;
                    if (pass === 0 && routeHas(out, count, anchors[r])) continue;
                    candidates[n++] = r;
                }
            }
            if (n === 0) break;
            const next = candidates[Math.min(n - 1, Math.floor(nextRandom(rng) * n))];
            out[count++] = anchors[next];
            previous = current;
            current = next;
        }
        return count;
    }

    /**
     * World patrol routes (AiNav.patrolRoutes [{ nodes: Int32Array, loop }], C4). Each route
     * becomes stops: one per run of consecutive route nodes in the same room, the run node
     * nearest to the room anchor; rooms of kind "corridor" (roomKinds[r]) give no stop
     * when the route has at least two other stops.
     * @param {Array<{ nodes: Int32Array|number[], loop?: boolean }>} routes
     * @param {string[]} [roomKinds] room kind per room index
     */
    setPatrolRoutes(routes, roomKinds = null) {
        const graph = this.graph;
        const anchors = this.roomAnchors();
        this.worldRoutes = [];
        (routes ?? []).forEach((route) => {
            const nodes = route?.nodes ?? [];
            const runs = [];
            let runRoom = -2;
            let best = -1;
            let bestD = Infinity;
            const flush = () => {
                if (best >= 0 && (runs.length === 0 || runs[runs.length - 1].node !== best)) runs.push({ node: best, room: runRoom });
            };
            for (let i = 0; i < nodes.length; i += 1) {
                const v = nodes[i];
                if (v < 0 || v >= graph.N || graph.kind[v] === NODE_KIND.VENT || graph.kind[v] === NODE_KIND.DOOR) continue;
                const r = graph.room[v];
                if (r < 0) continue;
                if (r !== runRoom) {
                    flush();
                    runRoom = r;
                    best = -1;
                    bestD = Infinity;
                }
                const anchor = anchors[r];
                const d = anchor >= 0 ? Math.hypot(graph.x[v] - graph.x[anchor], graph.z[v] - graph.z[anchor]) : 0;
                if (d < bestD) {
                    bestD = d;
                    best = v;
                }
            }
            flush();
            // A closed loop that ends in its first room repeats the first stop.
            if (runs.length > 2 && runs[0].room === runs[runs.length - 1].room) runs.pop();
            let stops = runs;
            if (roomKinds) {
                const kept = runs.filter((run) => roomKinds[run.room] !== "corridor");
                if (kept.length >= 2) stops = kept;
            }
            const unique = [];
            stops.forEach((stop) => {
                if (unique.length === 0 || unique[unique.length - 1] !== stop.node) unique.push(stop.node);
            });
            if (unique.length >= 2) this.worldRoutes.push({ stops: Int32Array.from(unique), loop: Boolean(route.loop) });
        });
    }

    /**
     * Patrol loop from a world route near home (this.search holds the bounded Dijkstra from
     * home): routes with a stop within the radius, weighted 1 / (1 + d / 10) by their nearest
     * stop; the loop starts at that stop. Open routes go there and back. Returns the count.
     */
    _designedPatrol(rng, out) {
        const routes = this.worldRoutes;
        if (!routes || routes.length === 0 || out.length < 2) return 0;
        let total = 0;
        const weights = this._routeWeights ??= new Float64Array(routes.length);
        const nearest = this._routeNearest ??= new Int32Array(routes.length);
        for (let i = 0; i < routes.length; i += 1) {
            const stops = routes[i].stops;
            let bestD = Infinity;
            let best = -1;
            for (let k = 0; k < stops.length; k += 1) {
                const d = this.search.dist(stops[k]);
                if (d < bestD) {
                    bestD = d;
                    best = k;
                }
            }
            nearest[i] = best;
            weights[i] = best >= 0 && Number.isFinite(bestD) ? 1 / (1 + bestD / 10) : 0;
            total += weights[i];
        }
        if (total <= 0) return 0;
        let roll = nextRandom(rng) * total;
        let pick = routes.length - 1;
        for (let i = 0; i < routes.length; i += 1) {
            roll -= weights[i];
            if (roll < 0 && weights[i] > 0) {
                pick = i;
                break;
            }
        }
        if (weights[pick] <= 0) return 0;
        const { stops, loop } = routes[pick];
        const n = stops.length;
        const first = nearest[pick];
        let count = 0;
        if (loop) {
            for (let k = 0; k < n && count < out.length; k += 1) out[count++] = stops[(first + k) % n];
        } else {
            // there and back: first … last … second (or first … 0 … for a start in the middle)
            const sequence = this._routeSeq ??= [];
            sequence.length = 0;
            for (let k = 0; k < n; k += 1) sequence.push(stops[k]);
            for (let k = n - 2; k >= 1; k -= 1) sequence.push(stops[k]);
            const m = sequence.length;
            for (let k = 0; k < m && count < out.length; k += 1) out[count++] = sequence[(first + k) % m];
        }
        return count;
    }

    /**
     * Random node ≤ radius m by graph from home (doc 03, 8.4 WANDER), not NO_SPAWN,
     * not a vent node, not home itself. opts: { radius = 20, sizeClass, canVent }.
     */
    wanderTarget(homeNode, rng, opts = null) {
        const graph = this.graph;
        if (homeNode < 0) return -1;
        graph.dijkstraBounded(homeNode, opts?.radius ?? 20, this._searchOpts(opts?.sizeClass ?? 0, opts?.canVent), this.search);
        this.stats.searches += 1;
        let eligible = 0;
        for (let v = 0; v < graph.N; v += 1) if (this._wanderOk(v, homeNode)) eligible += 1;
        if (eligible === 0) return -1;
        let pick = Math.min(eligible - 1, Math.floor(nextRandom(rng) * eligible));
        for (let v = 0; v < graph.N; v += 1) {
            if (!this._wanderOk(v, homeNode)) continue;
            if (pick === 0) return v;
            pick -= 1;
        }
        return -1;
    }

    _wanderOk(v, homeNode) {
        const graph = this.graph;
        return (
            v !== homeNode &&
            this.search.reached(v) &&
            !(graph.tags[v] & NODE_TAG.NO_SPAWN) &&
            graph.kind[v] !== NODE_KIND.VENT
        );
    }
}

function routeHas(route, count, node) {
    for (let i = 0; i < count; i += 1) if (route[i] === node) return true;
    return false;
}
