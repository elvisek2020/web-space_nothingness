// [A] Runtime measurement (01 §4.4): the per-frame allocation counter (moved here
// from visual-utils.js by INT in F0, re-exported there), PerfMonitor with the
// PerfSnapshot fields and the shader compile watchdog. GameLoop.frame() feeds it
// every rendered frame; render/prewarm.js sets the program baseline.
// No imports: the module runs in Node (tests/unit/perf.test.js) and in the browser.

let frameAllocations = 0;
let totalAllocations = 0;

/** Counts objects created in a hot path (pools must keep this at 0 when warm). */
export function noteAllocation(count = 1) {
    frameAllocations += count;
    totalAllocations += count;
}

/** Resets the per-frame counter and returns the value it had. */
export function resetFrameAllocations() {
    const value = frameAllocations;
    frameAllocations = 0;
    return value;
}

export function getFrameAllocations() {
    return frameAllocations;
}

/** Allocations since the last PerfMonitor.reset() (any monitor). */
export function getTotalAllocations() {
    return totalAllocations;
}

/**
 * A rendered frame whose interval exceeds this counts as a hitch (01 §4.4, §8 A2): 50 ms is
 * three missed frames at 60 Hz, the shortest stall a player notices as a stutter.
 */
export const HITCH_INTERVAL_MS = 50;
/** Names of the most recent runtime compiles kept for debugging (getPerf().recentCompiles). */
export const RECENT_COMPILES = 8;

function percentile(samples, count, ratio) {
    if (count === 0) return 0;
    const sorted = Array.from(samples.subarray(0, count)).sort((a, b) => a - b);
    return sorted[Math.min(count - 1, Math.ceil(ratio * count) - 1)];
}

/**
 * Readable label of a three.js WebGLProgram: the material name when it has one,
 * else the shader id at the start of its cache key ("physical", "sprite", …).
 * @param {{ name?: string, cacheKey?: string }|null|undefined} program
 * @returns {string|null}
 */
export function programLabel(program) {
    if (!program) return null;
    if (program.name) return String(program.name);
    const key = typeof program.cacheKey === "string" ? program.cacheKey : "";
    const comma = key.indexOf(",");
    const head = comma < 0 ? key : key.slice(0, comma);
    return head || "program";
}

/**
 * Frame statistics with a fixed-size sample window (no allocation per frame) and the
 * shader compile watchdog. Fields of snapshot() are PerfSnapshot (01 §4.4).
 *
 * Watchdog: after prewarm, setProgramBaseline(renderer.info.programs) remembers the
 * highest program id. observePrograms(renderer.info.programs) after each frame counts
 * every program with a higher id as a runtime compile, so a program that was released
 * and compiled again is caught too (a plain length comparison misses it).
 */
export class PerfMonitor {
    /**
     * @param {{ window?: number, onCompile?: ((label: string, program: object) => void)|null }} [options]
     *   onCompile: called for every runtime compile (GameLoop sets console.warn in ?debug=1)
     */
    constructor({ window = 240, onCompile = null } = {}) {
        this._cpu = new Float64Array(window);
        this._interval = new Float64Array(window);
        this.onCompile = onCompile;
        this.programsBaseline = null;
        this._idBaseline = false;
        this._seenId = -1;
        this._watchedLength = -1;
        this._watchedLast = null;
        this._wasPlaying = false;
        this.recentCompiles = [];
        this.programs = 0;
        this.reset();
    }

    /**
     * Zeroes the counters (frames, hitches, compile events, allocations). The program
     * baseline of the last prewarm stays: compiles after a reset still count.
     */
    reset() {
        this.frames = 0;
        this._cursor = 0;
        this._filled = 0;
        this._cpuSum = 0;
        this._cpuMax = 0;
        this.hitches = 0;
        this.compileEvents = 0;
        this.lastCompiledProgram = null;
        this.recentCompiles.length = 0;
        totalAllocations = 0;
    }

    /**
     * @param {number} cpuMs      duration of GameLoop.frame()
     * @param {number} intervalMs time since the previous rendered frame (0 = unknown)
     * @param {boolean} [playing] hitches count only while the phase is "playing", and not
     *   on the first playing frame after a pause, loading screen or menu
     */
    noteFrame(cpuMs, intervalMs, playing = true) {
        this.frames += 1;
        this._cpuSum += cpuMs;
        if (cpuMs > this._cpuMax) this._cpuMax = cpuMs;
        this._cpu[this._cursor] = cpuMs;
        this._interval[this._cursor] = intervalMs;
        this._cursor = (this._cursor + 1) % this._cpu.length;
        if (this._filled < this._cpu.length) this._filled += 1;
        if (playing && this._wasPlaying && intervalMs > HITCH_INTERVAL_MS) this.hitches += 1;
        this._wasPlaying = Boolean(playing);
    }

    /**
     * From now on any new program is a runtime compile (render/prewarm.js calls it
     * when the prewarm is done).
     * @param {number|ArrayLike<{ id?: number }>} programs renderer.info.programs, or a
     *   count (then only growth above the count is detected, see notePrograms)
     */
    setProgramBaseline(programs) {
        if (typeof programs === "number") {
            this.programsBaseline = programs;
            this.programs = programs;
            this._idBaseline = false;
            this._seenId = -1;
            this._watchedLength = -1;
            this._watchedLast = null;
            return;
        }
        const list = programs || [];
        let maxId = -1;
        for (let index = 0; index < list.length; index += 1) {
            const id = list[index]?.id;
            if (Number.isFinite(id) && id > maxId) maxId = id;
        }
        this.programsBaseline = list.length;
        this.programs = list.length;
        this._idBaseline = true;
        this._seenId = maxId;
        this._watchedLength = list.length;
        this._watchedLast = list.length ? list[list.length - 1] : null;
    }

    /** Forgets the baseline (no compile counts until the next prewarm). */
    clearProgramBaseline() {
        this.programsBaseline = null;
        this._idBaseline = false;
        this._seenId = -1;
        this._watchedLength = -1;
        this._watchedLast = null;
    }

    /**
     * Count-based report (no program ids available); returns true on a new compile.
     * Counts growth above both the last count and the baseline.
     */
    notePrograms(count, lastProgramName = null) {
        const grew = this.programsBaseline !== null && count > Math.max(this.programs, this.programsBaseline);
        if (grew) this._recordCompile(lastProgramName, null);
        this.programs = count;
        return grew;
    }

    /**
     * Watchdog step after a rendered frame: scans renderer.info.programs only when its
     * length or last entry changed (three.js pushes new programs at the end; a release
     * swaps the last one into the hole). No allocation unless a compile happened.
     * @param {ArrayLike<{ id: number, name?: string, cacheKey?: string }>} programs
     * @returns {number} new programs since the previous call (0 before the baseline)
     */
    observePrograms(programs) {
        if (!programs) return 0;
        const length = programs.length;
        const last = length ? programs[length - 1] : null;
        this.programs = length;
        if (length === this._watchedLength && last === this._watchedLast) return 0;
        this._watchedLength = length;
        this._watchedLast = last;
        if (this.programsBaseline === null || !this._idBaseline) return 0;
        let found = 0;
        let maxId = this._seenId;
        for (let index = 0; index < length; index += 1) {
            const program = programs[index];
            const id = program?.id;
            if (!Number.isFinite(id) || id <= this._seenId) continue;
            found += 1;
            if (id > maxId) maxId = id;
            this._recordCompile(programLabel(program), program);
        }
        this._seenId = maxId;
        return found;
    }

    _recordCompile(label, program) {
        this.compileEvents += 1;
        this.lastCompiledProgram = label;
        if (this.recentCompiles.length >= RECENT_COMPILES) this.recentCompiles.shift();
        this.recentCompiles.push(label);
        if (this.onCompile) {
            try {
                this.onCompile(label, program);
            } catch {
                // Debug hook only.
            }
        }
    }

    /** @param {object} [render] renderScale, pixelRatio, drawCalls, triangles, visibleRooms */
    snapshot(render = {}) {
        const memory = globalThis.performance?.memory;
        return {
            frames: this.frames,
            frameCpuMsAvg: this.frames ? this._cpuSum / this.frames : 0,
            frameCpuMsP95: percentile(this._cpu, this._filled, 0.95),
            frameCpuMsMax: this._cpuMax,
            intervalMsP95: percentile(this._interval, this._filled, 0.95),
            hitches: this.hitches,
            compileEvents: this.compileEvents,
            lastCompiledProgram: this.lastCompiledProgram,
            recentCompiles: [...this.recentCompiles],
            programs: this.programs,
            programsBaseline: this.programsBaseline ?? 0,
            allocations: totalAllocations,
            renderScale: render.renderScale ?? 1,
            pixelRatio: render.pixelRatio ?? 1,
            drawCalls: render.drawCalls ?? 0,
            triangles: render.triangles ?? 0,
            visibleRooms: render.visibleRooms ?? 0,
            heapMB: memory ? Math.round(memory.usedJSHeapSize / 1048576) : null,
        };
    }
}

/** Shared monitor for the game session (GameLoop, render/prewarm.js, test-api/perf.js). */
export const perf = new PerfMonitor();
