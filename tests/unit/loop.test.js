// [INT → A] GameLoop: one step() for the rAF frame and tickGame (05 §3.3, §7.2).
import { afterEach, describe, expect, it, vi } from "vitest";
import { perf, PerfMonitor } from "../../app/static/js/core/perf.js";
import { GameLoop, MAX_CONSECUTIVE_ERRORS, MAX_FRAME_DELTA, SYSTEM_ORDER } from "../../app/static/js/game/loop.js";
import { createLevelSystems } from "../../app/static/js/game/level-runtime.js";
import { emptyStats } from "../../app/static/js/progression.js";

function fakeContext(overrides = {}) {
    return {
        session: { gameRunning: true },
        level: { id: "level" },
        player: { id: "player" },
        noise: { time: 0 },
        ...overrides,
    };
}

function recorder(calls, id, order, extra = {}) {
    return {
        id,
        order,
        update: (dt, t, frame) => calls.push({ id, dt, t, realFrame: frame.realFrame }),
        ...extra,
    };
}

describe("SYSTEM_ORDER", () => {
    it("is frozen with unique values", () => {
        expect(Object.isFrozen(SYSTEM_ORDER)).toBe(true);
        const values = Object.values(SYSTEM_ORDER);
        expect(new Set(values).size).toBe(values.length);
        values.forEach((value) => expect(Number.isInteger(value)).toBe(true));
    });

    it("keeps the update order of the old animate() and leaves slots for the streams", () => {
        const legacy = [
            "player", "level", "enemies", "pickups", "barrels", "airlock", "oxygen",
            "survivors", "turret", "selfDestruct", "feedback", "hudRadar",
        ];
        for (let index = 1; index < legacy.length; index += 1) {
            expect(SYSTEM_ORDER[legacy[index]]).toBeGreaterThan(SYSTEM_ORDER[legacy[index - 1]]);
        }
        expect(SYSTEM_ORDER.worldTracking).toBe(150);
        expect(SYSTEM_ORDER.lighting).toBe(250);
        expect(SYSTEM_ORDER.minimap).toBe(1250);
        expect(SYSTEM_ORDER.player).toBeLessThan(SYSTEM_ORDER.worldTracking);
        expect(SYSTEM_ORDER.worldTracking).toBeLessThan(SYSTEM_ORDER.level);
        expect(SYSTEM_ORDER.level).toBeLessThan(SYSTEM_ORDER.lighting);
        expect(SYSTEM_ORDER.lighting).toBeLessThan(SYSTEM_ORDER.enemies);
        expect(SYSTEM_ORDER.hudRadar).toBeLessThan(SYSTEM_ORDER.minimap);
    });
});

describe("GameLoop.step", () => {
    it("runs systems sorted by order (stable for equal orders)", () => {
        const loop = new GameLoop(fakeContext());
        const calls = [];
        loop.setSystems([
            recorder(calls, "c", 300),
            null,
            recorder(calls, "a", 100),
            recorder(calls, "b1", 200),
            recorder(calls, "b2", 200),
        ]);
        loop.step(0.016, 1.5);
        expect(calls.map((call) => call.id)).toEqual(["a", "b1", "b2", "c"]);
        expect(calls[0]).toEqual({ id: "a", dt: 0.016, t: 1.5, realFrame: true });
    });

    it("rejects a system without update() or a finite order", () => {
        const loop = new GameLoop(fakeContext());
        expect(() => loop.setSystems([{ id: "x", order: 100 }])).toThrow(TypeError);
        expect(() => loop.setSystems([{ id: "x", order: Number.NaN, update() {} }])).toThrow(TypeError);
    });

    it("stops right after the system that ends the run", () => {
        const ctx = fakeContext();
        const loop = new GameLoop(ctx);
        const calls = [];
        loop.setSystems([
            recorder(calls, "player", 100),
            {
                id: "enemies",
                order: 300,
                update: () => {
                    calls.push({ id: "enemies" });
                    ctx.session.gameRunning = false; // e.g. the player died
                },
            },
            recorder(calls, "selfDestruct", 1000),
            recorder(calls, "feedback", 1100),
        ]);
        loop.step(1 / 60, 2);
        expect(calls.map((call) => call.id)).toEqual(["player", "enemies"]);
        // A stopped run stays stopped for the following steps (tickGame keeps calling step).
        loop.step(1 / 60, 2 + 1 / 60);
        expect(calls).toHaveLength(2);
    });

    it("does nothing while the game is not running", () => {
        const loop = new GameLoop(fakeContext({ session: { gameRunning: false } }));
        const update = vi.fn();
        loop.setSystems([{ id: "x", order: 100, update }]);
        loop.step(0.02, 3);
        expect(update).not.toHaveBeenCalled();
        expect(loop.frameIndex).toBe(0);
    });

    it("skips realFrameOnly systems in step(…, false) only", () => {
        const loop = new GameLoop(fakeContext());
        const calls = [];
        loop.setSystems([
            recorder(calls, "player", 100),
            recorder(calls, "hudRadar", 1200, { realFrameOnly: true }),
            recorder(calls, "minimap", 1250),
        ]);
        loop.step(1 / 60, 1, false);
        expect(calls.map((call) => call.id)).toEqual(["player", "minimap"]);
        expect(calls.every((call) => call.realFrame === false)).toBe(true);
        calls.length = 0;
        loop.step(1 / 60, 1, true);
        expect(calls.map((call) => call.id)).toEqual(["player", "hudRadar", "minimap"]);
    });

    it("passes one reused frame context with the live level and player", () => {
        const ctx = fakeContext();
        const loop = new GameLoop(ctx);
        const frames = [];
        loop.setSystems([{
            id: "probe",
            order: 100,
            update: (dt, t, frame) => frames.push({ frame, level: frame.level, index: frame.frameIndex }),
        }]);
        loop.step(0.01, 0.5);
        ctx.level = { id: "next sector" };
        loop.step(0.01, 0.51, false);
        expect(frames[0].frame).toBe(frames[1].frame);
        expect(frames[0].frame.ctx).toBe(ctx);
        expect(frames[0].level.id).toBe("level");
        expect(frames[1].level.id).toBe("next sector");
        expect(frames.map((entry) => entry.index)).toEqual([0, 1]);
        expect(frames[1].frame.player).toBe(ctx.player);
        expect(ctx.noise.time).toBe(0.51);
    });
});

describe("GameLoop.frame", () => {
    afterEach(() => vi.unstubAllGlobals());

    function frameContext({ running = true, delta = 0.2, active = true } = {}) {
        vi.stubGlobal("document", { body: { classList: { contains: (name) => active && name === "game-active" } } });
        return fakeContext({
            session: { gameRunning: running },
            renderer: {},
            scene: {},
            camera: { position: { x: 1, y: 2, z: 3 }, getWorldDirection: vi.fn((target) => target) },
            timer: { update: vi.fn(), getDelta: () => delta, getElapsed: () => 7 },
            audio: { setListener: vi.fn() },
            rendering: { render: vi.fn() },
        });
    }

    it("clamps the delta, sets the listener, steps, renders and updates the overlay", () => {
        const ctx = frameContext();
        const loop = new GameLoop(ctx);
        const calls = [];
        loop.setSystems([recorder(calls, "player", 100)]);
        loop.overlay = { update: vi.fn() };
        loop.frame();
        expect(ctx.timer.update).toHaveBeenCalledTimes(1);
        expect(ctx.audio.setListener).toHaveBeenCalledWith(ctx.camera.position, expect.anything());
        expect(calls).toEqual([{ id: "player", dt: MAX_FRAME_DELTA, t: 7, realFrame: true }]);
        expect(ctx.rendering.render).toHaveBeenCalledWith(MAX_FRAME_DELTA);
        expect(loop.overlay.update).toHaveBeenCalledWith(MAX_FRAME_DELTA);
    });

    it("renders a paused game without stepping and skips rendering behind other screens", () => {
        const paused = frameContext({ running: false, delta: 0.01 });
        const loop = new GameLoop(paused);
        const update = vi.fn();
        loop.setSystems([{ id: "x", order: 100, update }]);
        loop.frame();
        expect(update).not.toHaveBeenCalled();
        expect(paused.audio.setListener).not.toHaveBeenCalled();
        expect(paused.rendering.render).toHaveBeenCalledWith(0.01);

        const hidden = frameContext({ active: false });
        new GameLoop(hidden).frame();
        expect(hidden.rendering.render).not.toHaveBeenCalled();
    });

    it("waits for the renderer before touching the timer", () => {
        const ctx = frameContext();
        ctx.renderer = null;
        new GameLoop(ctx).frame();
        expect(ctx.timer.update).not.toHaveBeenCalled();
    });

    it("feeds frame times and the compile watchdog only for rendered frames (A2, 01 §4.4)", () => {
        const ctx = frameContext();
        const programs = [{ id: 1 }, { id: 2 }];
        ctx.renderer = { info: { programs } };
        ctx.session.phase = "playing";
        const loop = new GameLoop(ctx);
        const monitor = new PerfMonitor();
        loop.perf = monitor;
        monitor.setProgramBaseline(programs);
        let now = 1000;
        vi.spyOn(performance, "now").mockImplementation(() => now);
        ctx.rendering.render = vi.fn(() => {
            now += 4;
        });
        loop.frame();
        now = 1016;
        loop.frame();
        now = 1100; // 80 ms interval: a hitch while playing
        programs.push({ id: 3, name: "", cacheKey: "points,highp" });
        loop.frame();
        expect(monitor.frames).toBe(3);
        expect(monitor.hitches).toBe(1);
        expect(monitor.snapshot().frameCpuMsMax).toBe(4);
        expect(monitor.compileEvents).toBe(1);
        expect(monitor.lastCompiledProgram).toBe("points");

        vi.stubGlobal("document", { body: { classList: { contains: () => false } } });
        loop.frame();
        expect(monitor.frames).toBe(3); // hidden canvas: nothing rendered, nothing measured
        vi.restoreAllMocks();
    });

    it("feeds the adaptive resolution only with playing frame intervals and the cap's target (A4)", () => {
        const ctx = frameContext();
        ctx.renderer = { info: { programs: [] } };
        ctx.session.phase = "playing";
        const sampleFrame = vi.fn();
        ctx.rendering.sampleFrame = sampleFrame;
        const loop = new GameLoop(ctx);
        loop.perf = new PerfMonitor();
        loop.frameCap = { targetIntervalMs: 16.67 };
        let now = 2000;
        vi.spyOn(performance, "now").mockImplementation(() => now);
        loop.frame(); // first frame: no interval yet
        expect(sampleFrame).not.toHaveBeenCalled();
        now = 2020;
        loop.frame();
        expect(sampleFrame).toHaveBeenCalledWith(20, 2.02, 16.67);
        ctx.session.phase = "paused";
        now = 2040;
        loop.frame();
        expect(sampleFrame).toHaveBeenCalledTimes(1);
        vi.restoreAllMocks();
    });

    it("skips whole rAF callbacks the frame cap rejects (A4, 01 §4.7)", () => {
        const ctx = frameContext();
        const loop = new GameLoop(ctx);
        const callbacks = [];
        vi.stubGlobal("requestAnimationFrame", (callback) => callbacks.push(callback));
        const frame = vi.spyOn(loop, "frame");
        loop.frameCap = { shouldRender: vi.fn((now) => now % 2 === 0) };
        loop._tick(2);
        loop._tick(3);
        loop._tick(4);
        expect(loop.frameCap.shouldRender).toHaveBeenCalledTimes(3);
        expect(frame).toHaveBeenCalledTimes(2);
        expect(callbacks).toHaveLength(3); // the loop keeps running on skipped frames
        loop.frameCap = null;
        loop._tick(5);
        expect(frame).toHaveBeenCalledTimes(3);
    });

    it("the frame cap never skips a frame while the visible canvas is empty (REN-1)", () => {
        const ctx = frameContext();
        const loop = new GameLoop(ctx);
        vi.stubGlobal("requestAnimationFrame", () => {});
        const frame = vi.spyOn(loop, "frame").mockImplementation(() => {});
        loop.frameCap = { shouldRender: () => false };
        loop._tick(1);
        expect(frame).not.toHaveBeenCalled(); // the canvas still holds the previous frame
        // The canvas was reallocated (window resize, new pixel ratio): the browser would
        // present it empty, so this callback is drawn although the cap says skip.
        ctx.rendering.needsRedraw = true;
        loop._tick(2);
        expect(frame).toHaveBeenCalledTimes(1);
        ctx.rendering.needsRedraw = false;
        loop._tick(3);
        expect(frame).toHaveBeenCalledTimes(1);
        // Hidden canvas (pause, menu): nothing to protect, the cap decides.
        ctx.rendering.needsRedraw = true;
        vi.stubGlobal("document", { body: { classList: { contains: () => false } } });
        loop._tick(4);
        expect(frame).toHaveBeenCalledTimes(1);
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("warns about runtime compiles in ?debug=1 (shared monitor)", () => {
        const previous = perf.onCompile;
        perf.onCompile = null;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        new GameLoop(frameContext({}));
        expect(perf.onCompile).toBeNull();
        new GameLoop({ ...frameContext({}), flags: { debug: true } });
        perf.onCompile("physical");
        expect(warn).toHaveBeenCalledWith("[ORION-9] runtime shader compile", "physical");
        perf.onCompile = previous;
        warn.mockRestore();
    });
});

describe("error isolation (CORR-5)", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    function throwing(id, order, calls) {
        return { id, order, update: () => { calls.push(id); throw new Error(`${id} broke`); } };
    }

    it("production: a throwing system neither stops the later systems nor the render, and is disabled after N failures", () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.stubGlobal("document", { body: { classList: { contains: (name) => name === "game-active" } } });
        const ctx = fakeContext({
            flags: { test: false, debug: false },
            renderer: {},
            scene: {},
            camera: { position: { x: 0, y: 0, z: 0 }, getWorldDirection: (target) => target },
            timer: { update() {}, getDelta: () => 0.016, getElapsed: () => 1 },
            audio: { setListener() {} },
            rendering: { render: vi.fn() },
        });
        const loop = new GameLoop(ctx);
        expect(loop.isolateErrors).toBe(true);
        const calls = [];
        loop.setSystems([recorder(calls, "player", 100), throwing("enemies", 300, calls), recorder(calls, "minimap", 1250)]);
        for (let frame = 0; frame < MAX_CONSECUTIVE_ERRORS + 2; frame += 1) loop.frame();
        const ids = calls.map((call) => call.id ?? call);
        expect(ids.filter((id) => id === "enemies")).toHaveLength(MAX_CONSECUTIVE_ERRORS);
        expect(ids.filter((id) => id === "minimap")).toHaveLength(MAX_CONSECUTIVE_ERRORS + 2);
        expect(ctx.rendering.render).toHaveBeenCalledTimes(MAX_CONSECUTIVE_ERRORS + 2);
        expect([...loop.disabledSystems].map((system) => system.id)).toEqual(["enemies"]);
        // logged once with the system id, then once when it was switched off
        const messages = error.mock.calls.map((call) => String(call[0]));
        expect(messages.filter((message) => message.includes('system "enemies" failed'))).toHaveLength(1);
        expect(messages.filter((message) => message.includes('system "enemies" disabled'))).toHaveLength(1);
        // a new sector gives it a fresh start
        loop.setSystems(loop.systems);
        expect(loop.disabledSystems.size).toBe(0);
    });

    it("production: only consecutive failures count (a system that recovers is not disabled)", () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const loop = new GameLoop(fakeContext({ flags: {} }));
        let fail = true;
        const flaky = { id: "flaky", order: 100, update: () => { if (fail) throw new Error("x"); } };
        loop.setSystems([flaky]);
        for (let round = 0; round < 3; round += 1) {
            fail = true;
            for (let frame = 0; frame < MAX_CONSECUTIVE_ERRORS - 1; frame += 1) loop.step(0.016, frame);
            fail = false;
            loop.step(0.016, 10);
        }
        expect(loop.disabledSystems.size).toBe(0);
    });

    it("production: repeated render failures pause through onRenderFailure; the loop keeps running", () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.stubGlobal("document", { body: { classList: { contains: (name) => name === "game-active" } } });
        const ctx = fakeContext({
            flags: {},
            renderer: {},
            scene: {},
            camera: { position: { x: 0, y: 0, z: 0 }, getWorldDirection: (target) => target },
            timer: { update() {}, getDelta: () => 0.016, getElapsed: () => 1 },
            audio: { setListener() {} },
            rendering: { render: vi.fn(() => { throw new Error("gl"); }) },
        });
        const loop = new GameLoop(ctx);
        loop.onRenderFailure = vi.fn();
        const update = vi.fn();
        loop.setSystems([{ id: "player", order: 100, update }]);
        for (let frame = 0; frame < MAX_CONSECUTIVE_ERRORS; frame += 1) expect(() => loop.frame()).not.toThrow();
        expect(loop.onRenderFailure).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledTimes(MAX_CONSECUTIVE_ERRORS);
    });

    it("test and debug runs rethrow system and render errors as before", () => {
        for (const flags of [{ test: true }, { debug: true }]) {
            const loop = new GameLoop(fakeContext({ flags }));
            expect(loop.isolateErrors).toBe(false);
            const calls = [];
            loop.setSystems([throwing("enemies", 300, calls), recorder(calls, "minimap", 1250)]);
            expect(() => loop.step(0.016, 1)).toThrow("enemies broke");
            expect(calls).toEqual(["enemies"]);
        }
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.stubGlobal("document", { body: { classList: { contains: () => true } } });
        const loop = new GameLoop(fakeContext({
            flags: { test: true },
            session: { gameRunning: false },
            renderer: {},
            scene: {},
            camera: {},
            timer: { update() {}, getDelta: () => 0.016, getElapsed: () => 1 },
            rendering: { render: () => { throw new Error("gl"); } },
        }));
        expect(() => loop.frame()).toThrow("gl");
        warn.mockRestore();
    });
});

describe("level systems (old animate/tickGame body)", () => {
    function levelContext() {
        const calls = [];
        const log = (name) => (...args) => calls.push([name, ...args]);
        const player = {
            hp: 100,
            maxHp: 100,
            camera: { position: { x: 0, z: 0 } },
            update: log("player"),
        };
        const level = {
            builderUpdate: log("builder"),
            enemies: { update: log("enemies"), getRadarEntities: () => [] },
            pickups: { pickups: [], update: log("pickups"), getRadarEntities: () => [] },
            barrels: { update: log("barrels") },
            airlock: { used: false, update: log("airlock"), isNear: () => false },
            oxygen: { inZone: false, update: log("oxygen") },
            survivors: { update: log("survivors"), getRadarEntities: () => [] },
            turret: { kits: 0, active: false, update: log("turret") },
            selfDestruct: { update: log("selfDestruct") },
        };
        const ctx = fakeContext({
            flags: { test: true },
            level,
            player,
            run: { sectorStats: emptyStats() },
            combo: { expire: vi.fn(() => false) },
            hud: { setCombo: vi.fn(), setContextHint: vi.fn(), updateRadar: log("radar") },
            audio: {},
            settings: { bindings: { interact: ["KeyE"], turret: ["KeyT"] } },
            tips: { take: () => null },
        });
        const loop = new GameLoop(ctx);
        ctx.loop = loop;
        loop.setSystems(createLevelSystems(ctx));
        return { ctx, loop, calls, level, player };
    }

    it("updates the sector in the old animate() order with its arguments (barrels without dt since F2)", () => {
        const { ctx, loop, calls, level, player } = levelContext();
        loop.step(0.02, 4, true);
        expect(calls).toEqual([
            ["player", 0.02, 4],
            ["builder", 4],
            ["enemies", 0.02, 4, player],
            ["pickups", 0.02, 4, player],
            ["barrels", player, level.enemies],
            ["airlock", 0.02],
            ["oxygen", 0.02, player],
            ["survivors", player],
            ["turret", 0.02, level.enemies],
            ["selfDestruct", 0.02, player],
            // MAP-1: the sixth argument is the minimap's sensor mask (null without a minimap).
            ["radar", player, [], [], [], 4, null],
        ]);
        expect(ctx.run.sectorStats.seconds).toBeCloseTo(0.02);
        expect(ctx.combo.expire).toHaveBeenCalledWith(4);
        expect(ctx.hud.setContextHint).toHaveBeenCalledWith("");
    });

    it("tickGame steps (realFrame = false) run the same systems without the radar", () => {
        const { ctx, loop, calls } = levelContext();
        loop.step(1 / 60, 1, false);
        expect(calls.map((call) => call[0])).toEqual([
            "player", "builder", "enemies", "pickups", "barrels", "airlock",
            "oxygen", "survivors", "turret", "selfDestruct",
        ]);
        // Feedback (sector time, combo expiry) now also runs in tickGame.
        expect(ctx.run.sectorStats.seconds).toBeCloseTo(1 / 60);
        expect(ctx.combo.expire).toHaveBeenCalledWith(1);
    });

    it("a death during the player update stops the frame before the enemies", () => {
        const { ctx, loop, calls, player } = levelContext();
        player.update = () => {
            calls.push(["player"]);
            ctx.session.gameRunning = false;
        };
        loop.step(0.02, 4, true);
        expect(calls).toEqual([["player"]]);
        expect(ctx.run.sectorStats.seconds).toBe(0);
    });

    it("only the HUD radar is realFrameOnly", () => {
        const { loop } = levelContext();
        expect(loop.systems.filter((system) => system.realFrameOnly).map((system) => system.id)).toEqual(["hudRadar"]);
        expect(loop.systems.map((system) => system.id)).toEqual([
            "player", "level", "enemies", "pickups", "barrels", "airlock", "oxygen",
            "survivors", "turret", "selfDestruct", "feedback", "hudRadar",
        ]);
    });
});
