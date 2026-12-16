// Path requests with a per-frame A* budget, an LRU path cache and flow fields
// towards the player per size class (doc 03, 5.2). Pure module.

import { PATH_SERVICE, SIZE_CLASS_NAMES } from "./defaults.js";
import { SEARCH_MODE } from "./nav-graph.js";

/** Shared empty result: a computed request with no path (length 0). Do not write into it. */
export const NO_PATH = new Int32Array(0);

function createRecord() {
    return {
        agentId: 0,
        start: -1,
        goal: -1,
        sizeClass: 0,
        ventMask: false,
        penaltyKey: 0,
        penalty: null,
    };
}

export class PathService {
    /**
     * @param {import("./nav-graph.js").NavGraph} graph
     * @param {{ cacheSize?: number, flowInterval?: number, flowMinInterval?: number, sizeClasses?: number }} [options]
     */
    constructor(graph, options = {}) {
        this.graph = graph;
        this.cacheSize = options.cacheSize ?? PATH_SERVICE.cacheSize;
        this.flowInterval = options.flowInterval ?? PATH_SERVICE.flowInterval;
        this.flowMinInterval = options.flowMinInterval ?? PATH_SERVICE.flowMinInterval;
        this.sizeClasses = options.sizeClasses ?? SIZE_CLASS_NAMES.length;

        this.pending = new Map(); // agentId → record, insertion order = age
        this.results = new Map(); // agentId → Int32Array (NO_PATH = unreachable)
        this.cache = new Map(); // numeric key → Int32Array, Map order = LRU order
        this.cacheVersion = graph.navVersion;
        this._pool = [];
        this._searchOpts = { sizeClass: 0, canVent: false, penalty: null, mode: SEARCH_MODE.WALK, maxExpansions: Infinity };

        this.flow = [];
        for (let index = 0; index < this.sizeClasses; index += 1) {
            this.flow.push({
                state: graph.createSearchState(),
                source: -1,
                version: -1,
                age: Infinity,
                valid: false,
                opts: { sizeClass: index, canVent: false, penalty: null, mode: SEARCH_MODE.WALK, maxExpansions: Infinity },
            });
        }

        this.stats = { requests: 0, searches: 0, cacheHits: 0, flowUpdates: 0, expanded: 0 };
        this.frame = { searches: 0, flowUpdates: 0 };
    }

    /** Resets per-frame counters (AiStats: astar per frame). */
    beginFrame() {
        this.frame.searches = 0;
        this.frame.flowUpdates = 0;
    }

    _key(start, goal, sizeClass, ventMask) {
        return ((start * this.graph.N + goal) * 4 + sizeClass) * 2 + (ventMask ? 1 : 0);
    }

    _syncVersion() {
        if (this.cacheVersion !== this.graph.navVersion) {
            this.cache.clear();
            this.cacheVersion = this.graph.navVersion;
            this.flow.forEach((field) => {
                field.valid = false;
            });
        }
    }

    _cacheGet(key) {
        const value = this.cache.get(key);
        if (value === undefined) return undefined;
        this.cache.delete(key);
        this.cache.set(key, value);
        return value;
    }

    _cachePut(key, value) {
        if (this.cache.has(key)) this.cache.delete(key);
        this.cache.set(key, value);
        while (this.cache.size > this.cacheSize) {
            const oldest = this.cache.keys().next().value;
            this.cache.delete(oldest);
        }
    }

    /**
     * Queues a path request. A pending request of the same agent is overwritten
     * (it keeps its place in the queue). Cached paths resolve immediately.
     */
    request(req) {
        this.stats.requests += 1;
        this._syncVersion();
        const agentId = req.agentId;
        const sizeClass = req.sizeClass ?? 0;
        const ventMask = Boolean(req.ventMask);
        const penaltyKey = req.penaltyKey ?? 0;
        const penalty = req.penalty ?? null;
        this.results.delete(agentId);

        if (penaltyKey === 0 && penalty === null) {
            const cached = this._cacheGet(this._key(req.start, req.goal, sizeClass, ventMask));
            if (cached !== undefined) {
                this.stats.cacheHits += 1;
                this._release(agentId);
                this.results.set(agentId, cached);
                return true;
            }
        }
        let record = this.pending.get(agentId);
        if (!record) {
            record = this._pool.pop() ?? createRecord();
            this.pending.set(agentId, record);
        }
        record.agentId = agentId;
        record.start = req.start;
        record.goal = req.goal;
        record.sizeClass = sizeClass;
        record.ventMask = ventMask;
        record.penaltyKey = penaltyKey;
        record.penalty = penalty;
        return false;
    }

    _release(agentId) {
        const record = this.pending.get(agentId);
        if (!record) return;
        this.pending.delete(agentId);
        record.penalty = null;
        this._pool.push(record);
    }

    /** Drops a pending request and its result (agent died or changed its mind). */
    cancel(agentId) {
        this._release(agentId);
        this.results.delete(agentId);
    }

    isPending(agentId) {
        return this.pending.has(agentId);
    }

    /** Runs A* for up to maxSearches oldest requests. Returns the number of A* searches run. */
    process(maxSearches = PATH_SERVICE.maxSearchesPerFrame) {
        this._syncVersion();
        let searches = 0;
        while (searches < maxSearches && this.pending.size > 0) {
            const agentId = this.pending.keys().next().value;
            const record = this.pending.get(agentId);
            const cacheable = record.penaltyKey === 0 && record.penalty === null;
            const key = cacheable ? this._key(record.start, record.goal, record.sizeClass, record.ventMask) : 0;
            let path = cacheable ? this._cacheGet(key) : undefined;
            if (path !== undefined) {
                this.stats.cacheHits += 1;
            } else {
                const opts = this._searchOpts;
                opts.sizeClass = record.sizeClass;
                opts.canVent = record.ventMask;
                opts.penalty = record.penalty;
                const length = this.graph.astar(record.start, record.goal, opts);
                opts.penalty = null;
                searches += 1;
                this.stats.searches += 1;
                this.frame.searches += 1;
                this.stats.expanded += this.graph.lastExpanded;
                path = length > 0 ? this.graph.pathBuf.slice(0, length) : NO_PATH;
                if (cacheable) this._cachePut(key, path);
            }
            this.results.set(agentId, path);
            this._release(agentId);
        }
        return searches;
    }

    /** Computed path of an agent (NO_PATH = unreachable), or null while pending / never asked. */
    get(agentId) {
        return this.results.get(agentId) ?? null;
    }

    // ------------------------------------------------------------ flow fields

    /**
     * Refreshes flow fields towards playerNode. activeMask: bit per size class that
     * has a pursuer. A field refreshes every flowInterval, or after flowMinInterval
     * when the player node changed. Returns the number of fields recomputed.
     */
    updateFlowFields(dt, playerNode, activeMask = (1 << this.sizeClasses) - 1) {
        this._syncVersion();
        let updated = 0;
        for (let index = 0; index < this.flow.length; index += 1) {
            const field = this.flow[index];
            field.age += dt;
            if (!(activeMask & (1 << index)) || playerNode < 0) continue;
            const due =
                !field.valid ||
                field.version !== this.graph.navVersion ||
                field.age >= this.flowInterval - 1e-9 ||
                (field.source !== playerNode && field.age >= this.flowMinInterval - 1e-9);
            if (!due) continue;
            this.graph.dijkstraBounded(playerNode, Infinity, field.opts, field.state);
            field.source = playerNode;
            field.version = this.graph.navVersion;
            field.age = 0;
            field.valid = true;
            updated += 1;
        }
        this.stats.flowUpdates += updated;
        this.frame.flowUpdates += updated;
        return updated;
    }

    /** Next node towards the player from `node`; -1 at the player node or when unreachable. */
    flowNextHop(sizeClass, node) {
        const field = this.flow[sizeClass];
        if (!field || !field.valid) return -1;
        return field.state.prevOf(node);
    }

    /** Graph distance from `node` to the player (Infinity if unknown or unreachable). */
    flowDistance(sizeClass, node) {
        const field = this.flow[sizeClass];
        if (!field || !field.valid) return Infinity;
        return field.state.dist(node);
    }

    flowSource(sizeClass) {
        const field = this.flow[sizeClass];
        return field && field.valid ? field.source : -1;
    }

    clear() {
        Array.from(this.pending.keys()).forEach((agentId) => this._release(agentId));
        this.results.clear();
        this.cache.clear();
        this.flow.forEach((field) => {
            field.valid = false;
            field.source = -1;
            field.age = Infinity;
        });
    }
}
