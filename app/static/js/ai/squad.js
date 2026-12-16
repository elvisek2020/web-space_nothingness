// SquadBoard (doc 03, 8.6 and 9.1): squads with a shared target, roles
// (presser / flanker / ranged / support), attack tokens with a fair queue,
// surround slots and split search points. Pure module: no three.js, no DOM.

import { AI_SUBSTATES, ROLE, SQUAD, TACTICS } from "./behavior-defaults.js";
import { DEFAULT_SEARCH } from "./nav-graph.js";
import { headingTowards } from "./math.js";
import { assignSlots, surroundSlots } from "./tactics.js";

export const TOKEN_KIND = Object.freeze({ MELEE: "melee", RANGED: "ranged" });

/** Target id of the player in token pools. */
export const PLAYER_TARGET = 0;

class TokenPool {
    constructor(capacity) {
        this.holder = new Int32Array(capacity);
        this.release = new Float64Array(capacity); // Infinity while held, else when the hold ends
        this.holders = 0;
        this.waiter = new Int32Array(capacity);
        this.since = new Float64Array(capacity);
        this.lastAsk = new Float64Array(capacity);
        this.waiters = 0;
    }

    holderIndex(agentId) {
        for (let i = 0; i < this.holders; i += 1) if (this.holder[i] === agentId) return i;
        return -1;
    }

    waiterIndex(agentId) {
        for (let i = 0; i < this.waiters; i += 1) if (this.waiter[i] === agentId) return i;
        return -1;
    }

    removeHolder(index) {
        for (let i = index + 1; i < this.holders; i += 1) {
            this.holder[i - 1] = this.holder[i];
            this.release[i - 1] = this.release[i];
        }
        this.holders -= 1;
    }

    removeWaiter(index) {
        for (let i = index + 1; i < this.waiters; i += 1) {
            this.waiter[i - 1] = this.waiter[i];
            this.since[i - 1] = this.since[i];
            this.lastAsk[i - 1] = this.lastAsk[i];
        }
        this.waiters -= 1;
    }

    purge(now, waitExpiry) {
        for (let i = this.holders - 1; i >= 0; i -= 1) if (this.release[i] <= now) this.removeHolder(i);
        for (let i = this.waiters - 1; i >= 0; i -= 1) if (now - this.lastAsk[i] > waitExpiry) this.removeWaiter(i);
    }

    clear() {
        this.holders = 0;
        this.waiters = 0;
    }
}

function isPursuing(sub) {
    return sub === AI_SUBSTATES.CHASE || sub === AI_SUBSTATES.FLANK || sub === AI_SUBSTATES.ENGAGE;
}

export class SquadBoard {
    /**
     * options: { meleeTokens = 2, rangedTokens = 2, tokenHold = 0.6, waitExpiry = 1,
     *            capacity = 32, updateInterval = 0.2 }
     */
    constructor(options = {}) {
        this.meleeTokens = options.meleeTokens ?? SQUAD.meleeTokensEarly;
        this.rangedTokens = options.rangedTokens ?? SQUAD.rangedTokens;
        this.tokenHold = options.tokenHold ?? SQUAD.tokenHold;
        this.waitExpiry = options.waitExpiry ?? SQUAD.waitExpiry;
        this.capacity = options.capacity ?? SQUAD.poolCapacity;
        this.updateInterval = options.updateInterval ?? SQUAD.updateInterval;
        this.squads = [];
        this.squadOfAgent = new Map();
        this.flankFailedAt = new Map();
        this.pools = new Map();
        this.slots = new Map();
        this._timer = Infinity;
        this._state = null;
        this._stateGraph = null;
        const maxSlots = TACTICS.maxSlots;
        this._slotBuf = new Float64Array(2 * maxSlots);
        this._slotValid = new Uint8Array(maxSlots);
        this._assign = new Int32Array(maxSlots);
        this._ringIdx = new Int32Array(maxSlots);
        this._ringX = new Float64Array(maxSlots);
        this._ringZ = new Float64Array(maxSlots);
        this._ids = new Int32Array(this.capacity);
        this._keys = new Float64Array(this.capacity);
    }

    /** Melee tokens: 2 in sectors 1–4, 3 in sectors 5–9 (ranged stay 2). */
    setSector(sector) {
        this.meleeTokens = sector >= SQUAD.lateFromSector ? SQUAD.meleeTokensLate : SQUAD.meleeTokensEarly;
    }

    // -------------------------------------------------------- membership

    create(memberIds = []) {
        const id = this.squads.length;
        this.squads.push({
            id,
            members: [],
            leader: -1,
            presser: -1,
            target: { valid: false, x: 0, z: 0, t: -Infinity, node: -1 },
            searchClaims: new Map(), // node → agentId
            active: true,
        });
        memberIds.forEach((agentId) => this.join(id, agentId));
        return id;
    }

    join(squadId, agentId) {
        const squad = this.squads[squadId];
        if (!squad) return false;
        this.leave(agentId);
        squad.members.push(agentId);
        squad.active = true;
        if (squad.leader < 0) squad.leader = agentId;
        this.squadOfAgent.set(agentId, squadId);
        return true;
    }

    leave(agentId) {
        const squadId = this.squadOfAgent.get(agentId);
        if (squadId === undefined) return;
        const squad = this.squads[squadId];
        this.squadOfAgent.delete(agentId);
        this.releaseSearch(agentId);
        const index = squad.members.indexOf(agentId);
        if (index >= 0) squad.members.splice(index, 1);
        if (squad.leader === agentId) squad.leader = squad.members.length > 0 ? squad.members[0] : -1;
        if (squad.presser === agentId) squad.presser = -1;
        if (squad.members.length === 0) squad.active = false;
    }

    /** Agent died or despawned: drops squad, tokens, claims and slot. */
    remove(agentId) {
        this.leave(agentId);
        this.pools.forEach((pool) => {
            const h = pool.holderIndex(agentId);
            if (h >= 0) pool.removeHolder(h);
            const w = pool.waiterIndex(agentId);
            if (w >= 0) pool.removeWaiter(w);
        });
        this.slots.delete(agentId);
        this.flankFailedAt.delete(agentId);
    }

    squadOf(agentId) {
        return this.squadOfAgent.get(agentId) ?? -1;
    }

    members(squadId) {
        return this.squads[squadId]?.members ?? [];
    }

    /**
     * Squad to join for a reinforcement / summoned / woken agent: the one with a
     * member nearest by graph within maxDist (25 m). nodeOfAgent(id) → nav node.
     * Returns −1 when none (the caller then creates its own squad).
     */
    nearestSquad(graph, fromNode, nodeOfAgent, maxDist = SQUAD.joinRadius) {
        if (fromNode < 0) return -1;
        if (this._stateGraph !== graph) {
            this._state = graph.createSearchState();
            this._stateGraph = graph;
        }
        graph.dijkstraBounded(fromNode, maxDist, DEFAULT_SEARCH, this._state);
        let best = -1;
        let bestDist = Infinity;
        for (let s = 0; s < this.squads.length; s += 1) {
            const squad = this.squads[s];
            if (!squad.active) continue;
            for (let i = 0; i < squad.members.length; i += 1) {
                const node = nodeOfAgent(squad.members[i]);
                const d = this._state.dist(node);
                if (d < bestDist) {
                    bestDist = d;
                    best = squad.id;
                }
            }
        }
        return best;
    }

    // -------------------------------------------------------- shared target

    shareTarget(squadId, x, z, node, now) {
        const squad = this.squads[squadId];
        if (!squad) return;
        squad.target.valid = true;
        squad.target.x = x;
        squad.target.z = z;
        squad.target.node = node;
        squad.target.t = now;
    }

    target(squadId) {
        return this.squads[squadId]?.target ?? null;
    }

    // -------------------------------------------------------- roles

    /** A flank route was rejected: no flanker role for this agent for 5 s. */
    reportFlankFailed(agentId, now) {
        this.flankFailedAt.set(agentId, now);
    }

    presserOf(squadId) {
        return this.squads[squadId]?.presser ?? -1;
    }

    /**
     * Roles (doc 03, 8.6), written into agent.role:
     * ranged types → ranged, damage-less types → support, idle members → none.
     * With ≥ 2 melee pursuers and ≥ 2 doors into the player's room, 1 flanker per
     * 3 agents (current flankers first, then preferredRole = flanker, then the
     * farthest); the closest pursuer is the presser.
     * ctx: { getAgent(id) → agent, player: { x, z }, playerRoomDoors, now }
     */
    assignRoles(squadId, ctx) {
        const squad = this.squads[squadId];
        if (!squad || !squad.active) return;
        const ids = this._ids;
        const keys = this._keys;
        let count = 0;
        let presser = -1;
        let presserDist = Infinity;
        const px = ctx.player?.x ?? 0;
        const pz = ctx.player?.z ?? 0;
        for (let i = 0; i < squad.members.length; i += 1) {
            const agent = ctx.getAgent(squad.members[i]);
            if (!agent || agent.dead) continue;
            const profile = agent.profile ?? null;
            const kind = profile?.attackKind ?? "melee";
            const preferred = profile?.preferredRole ?? ROLE.PRESSER;
            if (kind === "ranged" || preferred === ROLE.RANGED) {
                agent.role = ROLE.RANGED;
                continue;
            }
            if (kind === "none" || preferred === ROLE.SUPPORT) {
                agent.role = ROLE.SUPPORT;
                continue;
            }
            if (!isPursuing(agent.aiSub)) {
                agent.role = ROLE.NONE;
                continue;
            }
            const dx = (agent.pos?.x ?? 0) - px;
            const dz = (agent.pos?.z ?? 0) - pz;
            const dist = Math.sqrt(dx * dx + dz * dz);
            if (count < ids.length) {
                ids[count] = agent.id;
                keys[count] = dist;
                count += 1;
            }
            if (dist < presserDist || (dist === presserDist && agent.id < presser)) {
                presserDist = dist;
                presser = agent.id;
            }
        }
        squad.presser = presser;
        let flankers = 0;
        if (count >= SQUAD.flankMinPursuers && (ctx.playerRoomDoors ?? 0) >= SQUAD.flankMinDoors) {
            flankers = Math.max(1, Math.floor(count / SQUAD.flankerPerAgents));
        }
        // Rank candidates: current flanker, preferred flanker, farther, lower id.
        for (let i = 0; i < count; i += 1) {
            const agent = ctx.getAgent(ids[i]);
            const failedAt = this.flankFailedAt.get(ids[i]);
            const blocked = ids[i] === presser || (failedAt !== undefined && ctx.now - failedAt < SQUAD.flankFailCooldown);
            const sticky = agent.role === ROLE.FLANKER ? 0 : 1;
            const preferred = agent.profile?.preferredRole === ROLE.FLANKER ? 0 : 1;
            // Lower key = better; distance enters negated (farther first).
            keys[i] = (blocked ? 1e9 : 0) + sticky * 1e6 + preferred * 1e5 - Math.min(keys[i], 9e4);
        }
        for (let i = 1; i < count; i += 1) {
            const id = ids[i];
            const key = keys[i];
            let j = i - 1;
            while (j >= 0 && (keys[j] > key || (keys[j] === key && ids[j] > id))) {
                ids[j + 1] = ids[j];
                keys[j + 1] = keys[j];
                j -= 1;
            }
            ids[j + 1] = id;
            keys[j + 1] = key;
        }
        let assigned = 0;
        for (let i = 0; i < count; i += 1) {
            const agent = ctx.getAgent(ids[i]);
            if (assigned < flankers && keys[i] < 5e8) {
                agent.role = ROLE.FLANKER;
                assigned += 1;
            } else {
                agent.role = ROLE.PRESSER;
            }
        }
    }

    // -------------------------------------------------------- attack tokens

    _pool(targetId, kind) {
        const key = targetId * 2 + (kind === TOKEN_KIND.RANGED ? 1 : 0);
        let pool = this.pools.get(key);
        if (!pool) {
            pool = new TokenPool(this.capacity);
            this.pools.set(key, pool);
        }
        return pool;
    }

    _limit(kind) {
        return kind === TOKEN_KIND.RANGED ? this.rangedTokens : this.meleeTokens;
    }

    /**
     * Asks for an attack token (doc 03, 8.6). Never more than N tokens are out
     * (a released token stays blocked for tokenHold = 0.6 s); a free token goes
     * to whoever has waited longest. The caller asks every brain tick while it
     * wants to attack; a waiter that stops asking for > 1 s leaves the queue.
     */
    requestToken(targetId, agentId, kind, now) {
        const pool = this._pool(targetId, kind);
        pool.purge(now, this.waitExpiry);
        const held = pool.holderIndex(agentId);
        if (held >= 0 && pool.release[held] === Infinity) return true;
        let waiting = pool.waiterIndex(agentId);
        if (waiting < 0 && pool.waiters < pool.waiter.length) {
            waiting = pool.waiters;
            pool.waiter[waiting] = agentId;
            pool.since[waiting] = now;
            pool.waiters += 1;
        }
        if (waiting < 0) return false;
        pool.lastAsk[waiting] = now;
        if (held >= 0) return false; // its own hold still blocks a token
        const free = this._limit(kind) - pool.holders;
        if (free <= 0 || waiting >= free || pool.holders >= pool.holder.length) return false;
        pool.removeWaiter(waiting);
        pool.holder[pool.holders] = agentId;
        pool.release[pool.holders] = Infinity;
        pool.holders += 1;
        return true;
    }

    /** Attack over: the token returns after tokenHold seconds. */
    releaseToken(targetId, agentId, now) {
        for (let kindIndex = 0; kindIndex < 2; kindIndex += 1) {
            const pool = this.pools.get(targetId * 2 + kindIndex);
            if (!pool) continue;
            const h = pool.holderIndex(agentId);
            if (h >= 0 && pool.release[h] === Infinity) pool.release[h] = now + this.tokenHold;
            const w = pool.waiterIndex(agentId);
            if (w >= 0) pool.removeWaiter(w);
        }
    }

    holdsToken(targetId, agentId) {
        for (let kindIndex = 0; kindIndex < 2; kindIndex += 1) {
            const pool = this.pools.get(targetId * 2 + kindIndex);
            if (!pool) continue;
            const h = pool.holderIndex(agentId);
            if (h >= 0 && pool.release[h] === Infinity) return true;
        }
        return false;
    }

    /** Tokens out right now (held + in their release hold). */
    activeTokens(targetId, kind, now) {
        const pool = this._pool(targetId, kind);
        pool.purge(now, this.waitExpiry);
        return pool.holders;
    }

    queueLength(targetId, kind, now) {
        const pool = this._pool(targetId, kind);
        pool.purge(now, this.waitExpiry);
        return pool.waiters;
    }

    // -------------------------------------------------------- surround slots

    /**
     * Surround slots (doc 03, 8.6) for the agents engaging/chasing the player.
     * Melee ring 2.6 m, ranged ring 9 m; θ0 = player → closest agent of the ring.
     * ids/xs/zs/ranged: parallel arrays of length ≥ count; query: { isWalkable, thickClear }.
     */
    updateSlots(px, pz, ids, xs, zs, ranged, count, query = null, agentRadius = TACTICS.slotAgentRadius) {
        this.slots.forEach((slot) => {
            slot.valid = false;
        });
        for (let ring = 0; ring < 2; ring += 1) {
            const isRanged = ring === 1;
            const radius = isRanged ? TACTICS.slotRadiusRanged : TACTICS.slotRadiusMelee;
            const maxDist = isRanged ? TACTICS.slotRadiusRanged + TACTICS.surroundRange * 0.5 : TACTICS.surroundRange;
            let n = 0;
            let closest = -1;
            let closestDist = Infinity;
            for (let i = 0; i < count && n < this._ringIdx.length; i += 1) {
                if (Boolean(ranged?.[i]) !== isRanged) continue;
                const dx = xs[i] - px;
                const dz = zs[i] - pz;
                const d = Math.sqrt(dx * dx + dz * dz);
                if (d > maxDist) continue;
                this._ringIdx[n] = i;
                this._ringX[n] = xs[i];
                this._ringZ[n] = zs[i];
                if (d < closestDist) {
                    closestDist = d;
                    closest = n;
                }
                n += 1;
            }
            if (n === 0) continue;
            const theta0 = headingTowards(this._ringX[closest] - px, this._ringZ[closest] - pz);
            surroundSlots(px, pz, n, theta0, radius, this._slotBuf, this._slotValid, query, agentRadius);
            assignSlots(px, pz, this._slotBuf, this._slotValid, n, this._ringX, this._ringZ, n, this._assign);
            for (let a = 0; a < n; a += 1) {
                const id = ids[this._ringIdx[a]];
                let slot = this.slots.get(id);
                if (!slot) {
                    slot = { valid: false, x: 0, z: 0, index: -1 };
                    this.slots.set(id, slot);
                }
                const s = this._assign[a];
                slot.valid = s >= 0 && this._slotValid[s] === 1;
                slot.index = s;
                slot.x = s >= 0 ? this._slotBuf[2 * s] : 0;
                slot.z = s >= 0 ? this._slotBuf[2 * s + 1] : 0;
            }
        }
    }

    slotFor(agentId) {
        const slot = this.slots.get(agentId);
        return slot && slot.valid ? slot : null;
    }

    // -------------------------------------------------------- search split

    /** Claims a search point for the squad; false when another member has it. */
    claimSearch(squadId, agentId, node) {
        const squad = this.squads[squadId];
        if (!squad) return true;
        const owner = squad.searchClaims.get(node);
        if (owner !== undefined && owner !== agentId) return false;
        squad.searchClaims.set(node, agentId);
        return true;
    }

    searchClaimedBy(squadId, node) {
        return this.squads[squadId]?.searchClaims.get(node) ?? -1;
    }

    releaseSearch(agentId) {
        const squadId = this.squadOfAgent.get(agentId);
        const squad = squadId === undefined ? null : this.squads[squadId];
        if (!squad) return;
        squad.searchClaims.forEach((owner, node) => {
            if (owner === agentId) squad.searchClaims.delete(node);
        });
    }

    // -------------------------------------------------------- periodic update

    /**
     * Every 0.2 s: roles of all squads, token purge and (with ctx.slots) surround slots.
     * ctx: { getAgent, player: { x, z }, playerRoomDoors, now,
     *        slots?: { ids, xs, zs, ranged, count, query } }. Returns true when it ran.
     */
    update(dt, ctx) {
        this._timer += dt;
        if (this._timer < this.updateInterval) return false;
        this._timer = 0;
        for (let s = 0; s < this.squads.length; s += 1) {
            if (this.squads[s].active) this.assignRoles(s, ctx);
        }
        this.pools.forEach((pool) => pool.purge(ctx.now, this.waitExpiry));
        const slots = ctx.slots;
        if (slots && ctx.player) {
            this.updateSlots(ctx.player.x, ctx.player.z, slots.ids, slots.xs, slots.zs, slots.ranged, slots.count, slots.query);
        }
        return true;
    }

    clear() {
        this.squads.length = 0;
        this.squadOfAgent.clear();
        this.flankFailedAt.clear();
        this.pools.forEach((pool) => pool.clear());
        this.slots.clear();
        this._timer = Infinity;
    }
}
