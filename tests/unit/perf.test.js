import { describe, expect, it, vi } from "vitest";
import {
    getFrameAllocations,
    HITCH_INTERVAL_MS,
    noteAllocation,
    perf,
    PerfMonitor,
    programLabel,
    RECENT_COMPILES,
    resetFrameAllocations,
} from "../../app/static/js/core/perf.js";
import { DebugOverlay, programToken, scaleLine } from "../../app/static/js/ui/debug-overlay.js";
import * as visualUtils from "../../app/static/js/visual-utils.js";

let nextProgramId = 1;
/** Stand-in for a three.js WebGLProgram (id grows like programIdCount). */
function program(name = "", cacheKey = "physical,STANDARD,highp") {
    nextProgramId += 1;
    return { id: nextProgramId, name, cacheKey };
}

/** three.js WebGLPrograms.releaseProgram: swap the last entry into the hole. */
function release(list, item) {
    const index = list.indexOf(item);
    list[index] = list[list.length - 1];
    list.pop();
}

describe("allocation counter", () => {
    it("counts per frame and resets", () => {
        resetFrameAllocations();
        noteAllocation();
        noteAllocation(2);
        expect(getFrameAllocations()).toBe(3);
        expect(resetFrameAllocations()).toBe(3);
        expect(getFrameAllocations()).toBe(0);
    });

    it("stays re-exported from visual-utils.js", () => {
        expect(visualUtils.noteAllocation).toBe(noteAllocation);
        expect(visualUtils.resetFrameAllocations).toBe(resetFrameAllocations);
        expect(visualUtils.getFrameAllocations).toBe(getFrameAllocations);
    });
});

describe("PerfMonitor (skeleton for 01 §4.4)", () => {
    it("summarises frames, hitches only while playing, and allocations since reset", () => {
        const monitor = new PerfMonitor({ window: 8 });
        noteAllocation(5);
        monitor.reset();
        noteAllocation(2);
        monitor.noteFrame(4, 16, true);
        monitor.noteFrame(6, 80, true);
        monitor.noteFrame(5, 90, false);
        const snap = monitor.snapshot({ drawCalls: 120 });
        expect(snap.frames).toBe(3);
        expect(snap.frameCpuMsAvg).toBeCloseTo(5);
        expect(snap.frameCpuMsMax).toBe(6);
        expect(snap.frameCpuMsP95).toBe(6);
        expect(snap.intervalMsP95).toBe(90);
        expect(snap.hitches).toBe(1);
        expect(snap.allocations).toBe(2);
        expect(snap.drawCalls).toBe(120);
        expect(snap.renderScale).toBe(1);
        monitor.reset();
        expect(monitor.snapshot().frames).toBe(0);
        resetFrameAllocations();
    });

    it("counts compile events only above the prewarm baseline", () => {
        const monitor = new PerfMonitor();
        expect(monitor.notePrograms(30, "a")).toBe(false);
        monitor.setProgramBaseline(40);
        expect(monitor.notePrograms(40)).toBe(false);
        expect(monitor.notePrograms(41, "MeshStandardMaterial")).toBe(true);
        expect(monitor.notePrograms(41)).toBe(false);
        const snap = monitor.snapshot();
        expect(snap.compileEvents).toBe(1);
        expect(snap.lastCompiledProgram).toBe("MeshStandardMaterial");
        expect(snap.programs).toBe(41);
        expect(snap.programsBaseline).toBe(40);
    });

    it("keeps a fixed sample window", () => {
        const monitor = new PerfMonitor({ window: 4 });
        for (let index = 1; index <= 10; index += 1) monitor.noteFrame(index, 16);
        const snap = monitor.snapshot();
        expect(snap.frames).toBe(10);
        expect(snap.frameCpuMsP95).toBe(10);
        expect(snap.frameCpuMsAvg).toBeCloseTo(5.5);
    });
});

describe("PerfMonitor compile watchdog (01 §4.4)", () => {
    it("counts nothing before the prewarm baseline", () => {
        const monitor = new PerfMonitor();
        const programs = [program(), program()];
        expect(monitor.observePrograms(programs)).toBe(0);
        programs.push(program());
        expect(monitor.observePrograms(programs)).toBe(0);
        expect(monitor.snapshot().compileEvents).toBe(0);
        expect(monitor.snapshot().programs).toBe(3);
    });

    it("counts every program compiled after the baseline, with its label", () => {
        const monitor = new PerfMonitor();
        const programs = [program(), program(), program()];
        monitor.setProgramBaseline(programs);
        expect(monitor.observePrograms(programs)).toBe(0);
        programs.push(program("", "points,highp,srgb-linear"), program("SSAOShader"));
        expect(monitor.observePrograms(programs)).toBe(2);
        expect(monitor.observePrograms(programs)).toBe(0);
        const snap = monitor.snapshot();
        expect(snap.compileEvents).toBe(2);
        expect(snap.lastCompiledProgram).toBe("SSAOShader");
        expect(snap.recentCompiles).toEqual(["points", "SSAOShader"]);
        expect(snap.programs).toBe(5);
        expect(snap.programsBaseline).toBe(3);
    });

    it("catches a program that was released and compiled again (same length)", () => {
        const monitor = new PerfMonitor();
        const first = program();
        const programs = [first, program(), program()];
        monitor.setProgramBaseline(programs);
        release(programs, first);
        expect(monitor.observePrograms(programs)).toBe(0);
        programs.push(program("again"));
        expect(programs).toHaveLength(3);
        expect(monitor.observePrograms(programs)).toBe(1);
        expect(monitor.snapshot().lastCompiledProgram).toBe("again");
    });

    it("keeps the baseline across reset() and clears it on request", () => {
        const monitor = new PerfMonitor();
        const programs = [program()];
        monitor.setProgramBaseline(programs);
        programs.push(program());
        monitor.observePrograms(programs);
        monitor.reset();
        expect(monitor.snapshot().compileEvents).toBe(0);
        expect(monitor.snapshot().recentCompiles).toEqual([]);
        expect(monitor.snapshot().programsBaseline).toBe(1);
        programs.push(program());
        expect(monitor.observePrograms(programs)).toBe(1);
        monitor.clearProgramBaseline();
        programs.push(program());
        expect(monitor.observePrograms(programs)).toBe(0);
        expect(monitor.snapshot().compileEvents).toBe(1);
    });

    it("calls onCompile for every runtime compile and keeps the last RECENT_COMPILES labels", () => {
        const onCompile = vi.fn();
        const monitor = new PerfMonitor({ onCompile });
        const programs = [];
        monitor.setProgramBaseline(programs);
        for (let index = 0; index < RECENT_COMPILES + 3; index += 1) programs.push(program(`p${index}`));
        expect(monitor.observePrograms(programs)).toBe(RECENT_COMPILES + 3);
        expect(onCompile).toHaveBeenCalledTimes(RECENT_COMPILES + 3);
        expect(onCompile).toHaveBeenLastCalledWith(`p${RECENT_COMPILES + 2}`, programs.at(-1));
        expect(monitor.snapshot().recentCompiles).toHaveLength(RECENT_COMPILES);
        expect(monitor.snapshot().recentCompiles[0]).toBe("p3");
    });

    it("labels programs by name, else by the shader id of the cache key", () => {
        expect(programLabel({ name: "OutputShader", cacheKey: "x" })).toBe("OutputShader");
        expect(programLabel({ name: "", cacheKey: "sprite,highp,srgb" })).toBe("sprite");
        expect(programLabel({ name: "", cacheKey: "" })).toBe("program");
        expect(programLabel(null)).toBeNull();
    });

    it("is shared through the module instance", () => {
        expect(perf).toBeInstanceOf(PerfMonitor);
    });
});

describe("PerfMonitor hitches (01 §4.4)", () => {
    it("counts intervals over 50 ms only while playing and not on the first frame after a pause", () => {
        const monitor = new PerfMonitor();
        const over = HITCH_INTERVAL_MS + 1;
        monitor.noteFrame(2, 16, false); // menu / loading
        monitor.noteFrame(2, over, true); // first playing frame: the pause itself, not a hitch
        expect(monitor.hitches).toBe(0);
        monitor.noteFrame(2, over, true);
        expect(monitor.hitches).toBe(1);
        monitor.noteFrame(2, HITCH_INTERVAL_MS, true); // exactly 50 ms is fine
        monitor.noteFrame(2, over, false); // paused
        monitor.noteFrame(2, over, true); // resumed
        expect(monitor.hitches).toBe(1);
        monitor.noteFrame(2, 300, true);
        expect(monitor.hitches).toBe(2);
        monitor.reset();
        expect(monitor.hitches).toBe(0);
        monitor.noteFrame(2, over, true); // still playing across reset(): counts
        expect(monitor.hitches).toBe(1);
    });
});

describe("debug overlay tokens (05 §3.8, 01 §4.4)", () => {
    it("formats PROG with runtime compiles and the SCALE/ROOMS line", () => {
        expect(programToken(42, 0)).toBe("PROG 42");
        expect(programToken(43, 1)).toBe("PROG 43 (+1)");
        expect(scaleLine(1, 0)).toBe("SCALE 1.00 · ROOMS -");
        expect(scaleLine(0.85, 7)).toBe("SCALE 0.85 · ROOMS 7");
        expect(scaleLine(Number.NaN, 3)).toBe("SCALE 1.00 · ROOMS 3");
        // A4: GPU tier and fps cap of stream A's pipeline
        expect(scaleLine(0.85, 0, { tier: "integrated", capFps: 60, capMeasured: true }))
            .toBe("SCALE 0.85 · ROOMS - · TIER integrated · CAP 60");
        expect(scaleLine(1, 4, { tier: "discrete", capFps: null, capMeasured: true })).toBe("SCALE 1.00 · ROOMS 4 · TIER discrete · CAP off");
        expect(scaleLine(1, 4, { tier: "software", capFps: null, capMeasured: false })).toBe("SCALE 1.00 · ROOMS 4 · TIER software · CAP …");
    });
});

describe("debug overlay top-down view (A5)", () => {
    it("shows every room while the top-down camera is on and restores the visibility after", () => {
        const calls = [];
        const showAll = (name) => () => {
            calls.push(`${name}:show`);
            return () => calls.push(`${name}:restore`);
        };
        const vector = () => ({ x: 0, y: 1.7, z: 0, set(x, y, z) { Object.assign(this, { x, y, z }); }, clone() { return { ...this }; }, copy(v) { Object.assign(this, v); } });
        const camera = {
            fov: 75, near: 0.1, far: 90,
            position: vector(),
            rotation: { ...vector(), set() {}, clone() { return {}; }, copy() {} },
            updateProjectionMatrix() {},
        };
        const ctx = {
            camera,
            rendering: { autoFar: true },
            visibility: { showAll: showAll("hooks") },
            level: { world: { bounds: { minX: -50, maxX: 50, minZ: -40, maxZ: 40 }, visibility: { showAll: showAll("world") } } },
        };
        const overlay = new DebugOverlay(ctx);
        overlay.toggleTopDownCamera();
        expect(overlay.topDownCamera).toBe(true);
        expect(calls).toEqual(["world:show", "hooks:show"]);
        expect(ctx.rendering.autoFar).toBe(false);
        overlay.toggleTopDownCamera();
        expect(overlay.topDownCamera).toBe(false);
        expect(calls).toEqual(["world:show", "hooks:show", "world:restore", "hooks:restore"]);
        expect(ctx.rendering.autoFar).toBe(true);
        expect(overlay.restoreRooms).toBeNull();

        // Legacy world without room visibility: nothing to restore, no error.
        ctx.visibility = null;
        ctx.level.world.visibility = undefined;
        overlay.toggleTopDownCamera();
        overlay.toggleTopDownCamera();
        expect(calls).toHaveLength(4);
    });
});
