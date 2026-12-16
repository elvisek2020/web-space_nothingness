// Hearing: noise propagates along the navigation graph, not through walls
// (doc 03, 7.3). Reads the public NoiseBus (core/noise-bus.js, doc 05 4.3) and
// the internal AiSignals ring buffer. Pure module, no allocations per frame.

import { AI_SIGNALS, HEARING } from "./defaults.js";
import { SOUND_SEARCH } from "./nav-graph.js";

function createSampleRecord() {
    return {
        seq: 0,
        kind: "",
        x: 0,
        z: 0,
        radius: 0,
        loudness: 0,
        source: "",
        sourceId: -1,
        time: 0,
        windowStart: 0,
        isSignal: false,
        hasExact: false,
        exactX: 0,
        exactZ: 0,
        exactNode: -1,
    };
}

function copyRecord(target, source) {
    target.seq = source.seq;
    target.kind = source.kind;
    target.x = source.x;
    target.z = source.z;
    target.radius = source.radius;
    target.loudness = source.loudness;
    target.source = source.source;
    target.sourceId = source.sourceId;
    target.time = source.time;
    target.windowStart = source.windowStart;
    target.isSignal = source.isSignal;
    target.hasExact = source.hasExact;
    target.exactX = source.exactX;
    target.exactZ = source.exactZ;
    target.exactNode = source.exactNode;
    return target;
}

/** Fixed-capacity FIFO of preallocated sample records. */
class RecordRing {
    constructor(capacity) {
        this.items = Array.from({ length: capacity }, createSampleRecord);
        this.head = 0;
        this.size = 0;
    }

    get capacity() {
        return this.items.length;
    }

    at(index) {
        return this.items[(this.head + index) % this.items.length];
    }

    /** Reserves the next slot (evicts the oldest when full) and returns it for filling. */
    pushSlot() {
        if (this.size === this.items.length) {
            this.head = (this.head + 1) % this.items.length;
            this.size -= 1;
        }
        const slot = this.items[(this.head + this.size) % this.items.length];
        this.size += 1;
        return slot;
    }

    /** Removes the oldest record and returns it (valid until the next pushSlot). */
    shift() {
        if (this.size === 0) return null;
        const record = this.items[this.head];
        this.head = (this.head + 1) % this.items.length;
        this.size -= 1;
        return record;
    }

    clear() {
        this.head = 0;
        this.size = 0;
    }
}

/**
 * Internal enemy-to-enemy signals (pack_call, shriek_alarm, death, vent_bang,
 * ram_impact). Ring buffer with sequence numbers, same reading model as NoiseBus.
 */
export class AiSignals {
    constructor(capacity = HEARING.signalCapacity) {
        this.items = Array.from({ length: capacity }, createSampleRecord);
        this.time = 0;
        this._seq = 0;
    }

    get lastSeq() {
        return this._seq;
    }

    /**
     * Emits a signal. `exact` = precise player position shared with the pack
     * ({ x, z, node? }); radius/loudness default to AI_SIGNALS[kind].
     */
    emit(kind, x, z, radius = null, sourceId = -1, exact = null, loudness = null) {
        const table = AI_SIGNALS[kind];
        this._seq += 1;
        const record = this.items[this._seq % this.items.length];
        record.seq = this._seq;
        record.kind = kind;
        record.x = x;
        record.z = z;
        record.radius = radius ?? table?.radius ?? 10;
        record.loudness = loudness ?? table?.loudness ?? 0.5;
        record.source = "enemy";
        record.sourceId = sourceId;
        record.time = this.time;
        record.windowStart = this.time;
        record.isSignal = true;
        record.hasExact = Boolean(exact);
        record.exactX = exact ? exact.x : 0;
        record.exactZ = exact ? exact.z : 0;
        record.exactNode = exact ? exact.node ?? -1 : -1;
        return this._seq;
    }

    /** Calls fn for every signal newer than seq (at most capacity back). Returns the last seq. */
    forEachSince(seq, fn) {
        const first = Math.max(seq + 1, this._seq - this.items.length + 1);
        for (let s = first; s <= this._seq; s += 1) fn(this.items[s % this.items.length]);
        return this._seq;
    }

    clear() {
        this._seq = 0;
        this.items.forEach((item) => {
            item.seq = 0;
        });
    }
}

/**
 * Bounded sound Dijkstra from the node nearest to (x, z). Distances land in
 * `state` (state.dist(node)). Returns the source node (-1 when the graph is empty).
 */
export function propagateNoise(graph, x, z, radius, state, rangeFactor = HEARING.rangeFactor, seedBuf = new Float64Array(2)) {
    const source = graph.nodeAt(x, z);
    if (source < 0) {
        state.begin();
        return -1;
    }
    seedBuf[0] = source;
    seedBuf[1] = graph.lastNearestDist;
    graph.dijkstraBounded(seedBuf, radius * rangeFactor, SOUND_SEARCH, state);
    return source;
}

/** Sound distance of a listener standing distToNode from its nav node (Infinity = unreached). */
export function soundDistance(state, node, distToNode = 0) {
    if (node < 0) return Infinity;
    return state.dist(node) + distToNode;
}

/**
 * Hearing intensity (1 − dist / (radius · hearingMult))^falloff; 0 when out of range.
 * falloff 1 = linear; < 1 keeps the sound loud over most of its reach (GAME-7, gunshots).
 */
export function hearingIntensity(dist, radius, hearingMult = 1, falloff = 1) {
    const reach = radius * hearingMult;
    if (!(reach > 0) || !(dist <= reach)) return 0;
    const linear = 1 - dist / reach;
    return falloff === 1 ? linear : linear ** falloff;
}

function defaultHearingMult(agent) {
    return agent.senses?.hearingMult ?? agent.hearingMult ?? 1;
}

const SCALED_KINDS = new Set(HEARING.scaledKinds ?? []);

export class Hearing {
    /**
     * @param {import("./nav-graph.js").NavGraph} graph
     * @param {object} [options] rangeFactor, mergeDistance, mergeWindow,
     *   maxPropagationsPerFrame, queueCapacity, hearingMultOf(agent, record)
     */
    constructor(graph, options = {}) {
        this.graph = graph;
        this.state = graph.createSearchState();
        this.rangeFactor = options.rangeFactor ?? HEARING.rangeFactor;
        this.mergeDistance = options.mergeDistance ?? HEARING.mergeDistance;
        this.mergeWindow = options.mergeWindow ?? HEARING.mergeWindow;
        this.maxPropagationsPerFrame = options.maxPropagationsPerFrame ?? HEARING.maxPropagationsPerFrame;
        this.globalAlarmRadius = options.globalAlarmRadius ?? HEARING.globalAlarmRadius;
        this.hearingMultOf = options.hearingMultOf ?? defaultHearingMult;
        // World scale of the NoiseBus radii (C4: the v7 station is ≈ 2.5× the octagon's area, the
        // radii of doc 03 7.3 were tuned for the octagon). Signals and the global alarm keep theirs.
        this.radiusScale = options.radiusScale ?? 1;
        // Per-kind reach on top of radiusScale (GAME-7: { gunshot: 1.375 } on the v7 station,
        // HEARING.kindScale); empty by default, the v7 runtime sets it like radiusScale.
        this.kindScale = options.kindScale ?? null;
        // Per-kind shape of the intensity over the reach (GAME-7: { gunshot: 0.4 } on the v7
        // station, HEARING.kindFalloff); linear by default.
        this.kindFalloff = options.kindFalloff ?? null;
        // Open air between two points of one space: (sx, sz, lx, lz) → boolean, set by the v7
        // runtime (same room or corridor and no wall on the straight line). Sound then takes
        // the straight distance when it is shorter than the way round along the graph: a shelf
        // in the middle of a room does not make a shot 4 m away sound 25 m far (hotfix AI-2).
        this.direct = options.direct ?? null;
        const capacity = options.queueCapacity ?? HEARING.queueCapacity;
        this.noiseQueue = new RecordRing(capacity);
        this.signalQueue = new RecordRing(Math.max(8, capacity >> 1));
        this.recent = new RecordRing(16); // propagated records still inside the merge interval
        this.current = createSampleRecord(); // record being propagated (stable during onHear)
        this.lastSeq = 0;
        this.lastSignalSeq = 0;
        this.candidates = new Int32Array(options.maxCandidates ?? 256);
        this._seed = new Float64Array(2);
        this._scratch = createSampleRecord();
        this._onNoise = (sample) => this._ingest(sample, false);
        this._onSignal = (sample) => this._ingest(sample, true);
        this.stats = { samples: 0, merged: 0, propagations: 0, dijkstra: 0, heard: 0 };
        this.frame = { propagations: 0, dijkstra: 0 };
    }

    beginFrame() {
        this.frame.propagations = 0;
        this.frame.dijkstra = 0;
    }

    /** Sequence numbers to start from (call at sector start with bus.lastSeq). */
    resetCursor(noiseSeq = 0, signalSeq = 0) {
        this.lastSeq = noiseSeq;
        this.lastSignalSeq = signalSeq;
        this.noiseQueue.clear();
        this.signalQueue.clear();
        this.recent.clear();
    }

    /** Pulls new samples from the NoiseBus and AiSignals, copies and merges them. */
    consume(noise, signals = null) {
        if (noise) this.lastSeq = noise.forEachSince(this.lastSeq, this._onNoise);
        if (signals) this.lastSignalSeq = signals.forEachSince(this.lastSignalSeq, this._onSignal);
    }

    _matches(record, sample, isSignal) {
        if (record.isSignal !== isSignal || record.kind !== sample.kind) return false;
        if (isSignal ? record.sourceId !== (sample.sourceId ?? -1) : record.source !== sample.source) return false;
        // Outside the merge window. A sample older than the record (the game clock restarted:
        // a test harness stepping two clocks) is a new sound, never a repeat of the old one.
        const age = (sample.time ?? 0) - record.windowStart;
        if (age > this.mergeWindow + 1e-9 || age < -1e-9) return false;
        const dx = record.x - sample.x;
        const dz = record.z - sample.z;
        return dx * dx + dz * dz <= this.mergeDistance * this.mergeDistance;
    }

    _ingest(sample, isSignal) {
        this.stats.samples += 1;
        const queue = isSignal ? this.signalQueue : this.noiseQueue;
        const loudness = sample.loudness ?? 1;
        for (let index = queue.size - 1; index >= 0; index -= 1) {
            const record = queue.at(index);
            if (!this._matches(record, sample, isSignal)) continue;
            record.radius = Math.max(record.radius, this._scaled(sample.radius, isSignal, sample.kind));
            record.loudness = Math.max(record.loudness, loudness);
            record.x = sample.x;
            record.z = sample.z;
            record.seq = sample.seq;
            record.time = sample.time ?? 0;
            if (isSignal && sample.hasExact) {
                record.hasExact = true;
                record.exactX = sample.exactX;
                record.exactZ = sample.exactZ;
                record.exactNode = sample.exactNode;
            }
            this.stats.merged += 1;
            return;
        }
        // Already propagated within the merge interval and not louder: nothing new to tell.
        for (let index = this.recent.size - 1; index >= 0; index -= 1) {
            const record = this.recent.at(index);
            if (!this._matches(record, sample, isSignal)) continue;
            if (this._scaled(sample.radius, isSignal, sample.kind) <= record.radius && loudness <= record.loudness && !(isSignal && sample.hasExact)) {
                this.stats.merged += 1;
                return;
            }
        }
        const slot = queue.pushSlot();
        slot.seq = sample.seq;
        slot.kind = sample.kind;
        slot.x = sample.x;
        slot.z = sample.z;
        slot.radius = this._scaled(sample.radius, isSignal, sample.kind);
        slot.loudness = loudness;
        slot.source = sample.source ?? "";
        slot.sourceId = isSignal ? sample.sourceId ?? -1 : -1;
        slot.time = sample.time ?? 0;
        slot.windowStart = slot.time;
        slot.isSignal = isSignal;
        slot.hasExact = Boolean(isSignal && sample.hasExact);
        slot.exactX = slot.hasExact ? sample.exactX : 0;
        slot.exactZ = slot.hasExact ? sample.exactZ : 0;
        slot.exactNode = slot.hasExact ? sample.exactNode ?? -1 : -1;
    }

    /**
     * NoiseBus radius after the world scale (only the loud kinds, HEARING.scaledKinds,
     * never footsteps) and the per-kind reach (kindScale[kind], GAME-7). Signals and the
     * global alarm keep their radius.
     */
    _scaled(radius, isSignal, kind) {
        if (isSignal || radius >= this.globalAlarmRadius) return radius;
        const world = this.radiusScale !== 1 && SCALED_KINDS.has(kind) ? this.radiusScale : 1;
        const perKind = this.kindScale?.[kind] ?? 1;
        return world === 1 && perKind === 1 ? radius : radius * world * perKind;
    }

    get pending() {
        return this.noiseQueue.size + this.signalQueue.size;
    }

    /**
     * Propagates up to maxPropagations queued sounds (signals first). For each
     * listener that hears it calls onHear(agent, intensity, record). `hash` is the
     * AgentHash (ids = indices into `agents`); agents need navNode, distToNode, dead.
     * Returns the number of propagations run.
     */
    process(hash, agents, onHear, maxPropagations = this.maxPropagationsPerFrame) {
        let done = 0;
        while (done < maxPropagations) {
            const next = this.signalQueue.size > 0 ? this.signalQueue.shift() : this.noiseQueue.shift();
            if (!next) break;
            const record = copyRecord(this.current, next);
            copyRecord(this.recent.pushSlot(), record);
            this._propagate(record, hash, agents, onHear);
            done += 1;
        }
        return done;
    }

    /**
     * Propagates one sample right now, outside the queue and the per-frame limit
     * (legacy alertBySound shim, test API emitNoise). Returns how many listeners heard it.
     * sample: { kind, x, z, radius, loudness?, source?, time? }.
     */
    hearNow(sample, hash, agents, onHear) {
        const record = this.current;
        record.seq = sample.seq ?? 0;
        record.kind = sample.kind;
        record.x = sample.x;
        record.z = sample.z;
        record.radius = this._scaled(sample.radius, false, sample.kind);
        record.loudness = sample.loudness ?? 1;
        record.source = sample.source ?? "";
        record.sourceId = -1;
        record.time = sample.time ?? 0;
        record.windowStart = record.time;
        record.isSignal = false;
        record.hasExact = false;
        record.exactX = 0;
        record.exactZ = 0;
        record.exactNode = -1;
        copyRecord(this.recent.pushSlot(), record);
        const before = this.stats.heard;
        this._propagate(record, hash, agents, onHear);
        return this.stats.heard - before;
    }

    /** consume() + process() in one call. */
    update(noise, signals, hash, agents, onHear, maxPropagations = this.maxPropagationsPerFrame) {
        this.consume(noise, signals);
        return this.process(hash, agents, onHear, maxPropagations);
    }

    _propagate(record, hash, agents, onHear) {
        this.stats.propagations += 1;
        this.frame.propagations += 1;
        if (record.radius >= this.globalAlarmRadius) {
            // Self-destruct: everybody hears it at full intensity, no graph search.
            for (let index = 0; index < agents.length; index += 1) {
                const agent = agents[index];
                if (!agent || agent.dead) continue;
                this.stats.heard += 1;
                onHear(agent, 1, record);
            }
            return;
        }
        const source = propagateNoise(this.graph, record.x, record.z, record.radius, this.state, this.rangeFactor, this._seed);
        this.stats.dijkstra += 1;
        this.frame.dijkstra += 1;
        if (source < 0) return;
        const reach = record.radius * this.rangeFactor;
        const falloff = record.isSignal ? 1 : this.kindFalloff?.[record.kind] ?? 1;
        const found = hash.query(record.x, record.z, reach, this.candidates);
        for (let index = 0; index < found; index += 1) {
            const agent = agents[this.candidates[index]];
            if (!agent || agent.dead) continue;
            if (record.isSignal && record.sourceId >= 0 && agent.id === record.sourceId) continue;
            let dist = soundDistance(this.state, agent.navNode ?? -1, agent.distToNode ?? 0);
            if (this.direct !== null && agent.pos) {
                const dx = agent.pos.x - record.x;
                const dz = agent.pos.z - record.z;
                const straight = Math.sqrt(dx * dx + dz * dz);
                if (straight < dist && straight <= reach && this.direct(record.x, record.z, agent.pos.x, agent.pos.z)) dist = straight;
            }
            if (!Number.isFinite(dist)) continue;
            const intensity = hearingIntensity(dist, record.radius, this.hearingMultOf(agent, record), falloff);
            if (intensity <= 0) continue;
            this.stats.heard += 1;
            onHear(agent, intensity, record);
        }
    }
}
