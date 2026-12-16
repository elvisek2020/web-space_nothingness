import { describe, expect, it, vi } from "vitest";
import { EVENTS, EventBus } from "../../app/static/js/core/events.js";
import { AI_EVENTS } from "../../app/static/js/config/enemies.js";
import { FX_EVENTS } from "../../app/static/js/visuals/fx/impact-fx.js";
import { OBJECTIVE_EVENTS } from "../../app/static/js/world/objectives.js";

describe("EventBus", () => {
    it("calls handlers synchronously in registration order with the payload", () => {
        const bus = new EventBus();
        const calls = [];
        bus.on("a", (payload) => calls.push(["first", payload]));
        bus.on("a", (payload) => calls.push(["second", payload]));
        bus.on("b", () => calls.push(["other"]));
        bus.emit("a", { index: 2 });
        expect(calls).toEqual([["first", { index: 2 }], ["second", { index: 2 }]]);
        bus.emit("missing", 1);
        expect(calls).toHaveLength(2);
    });

    it("unsubscribes idempotently, also from inside a handler", () => {
        const bus = new EventBus();
        const calls = [];
        let offSecond = null;
        const offFirst = bus.on("x", () => {
            calls.push("first");
            offSecond();
        });
        offSecond = bus.on("x", () => calls.push("second"));
        bus.emit("x");
        expect(calls).toEqual(["first"]);
        expect(bus.listenerCount("x")).toBe(1);
        offFirst();
        offFirst();
        bus.emit("x");
        expect(calls).toEqual(["first"]);
        expect(bus.listenerCount("x")).toBe(0);
    });

    it("runs handlers added during emit only from the next emit", () => {
        const bus = new EventBus();
        const calls = [];
        bus.on("x", () => {
            calls.push("outer");
            if (calls.length === 1) bus.on("x", () => calls.push("late"));
        });
        bus.emit("x");
        expect(calls).toEqual(["outer"]);
        bus.emit("x");
        expect(calls).toEqual(["outer", "outer", "late"]);
    });

    it("reports handler errors and continues in production mode", () => {
        const onError = vi.fn();
        const bus = new EventBus({ onError });
        const after = vi.fn();
        bus.on("x", () => { throw new Error("boom"); });
        bus.on("x", after);
        bus.emit("x", 1);
        expect(onError).toHaveBeenCalledWith(expect.any(Error), "x");
        expect(after).toHaveBeenCalledWith(1);
    });

    it("rethrows handler errors in test/debug mode and stays usable", () => {
        const bus = new EventBus({ rethrow: true });
        const after = vi.fn();
        bus.on("x", () => { throw new Error("boom"); });
        bus.on("x", after);
        expect(() => bus.emit("x")).toThrow("boom");
        expect(after).not.toHaveBeenCalled();
        const off = bus.on("y", after);
        off();
        bus.emit("y");
        expect(after).not.toHaveBeenCalled();
    });

    it("clear removes everything, even during emit", () => {
        const bus = new EventBus();
        const calls = [];
        bus.on("x", () => { calls.push("a"); bus.clear(); });
        bus.on("x", () => calls.push("b"));
        bus.emit("x");
        expect(calls).toEqual(["a"]);
        expect(bus.listenerCount("x")).toBe(0);
        bus.on("x", () => calls.push("c"));
        bus.emit("x");
        expect(calls).toEqual(["a", "c"]);
    });

    it("rejects non-function handlers", () => {
        expect(() => new EventBus().on("x", null)).toThrow(TypeError);
    });
});

describe("EVENTS catalog (05 §3.5)", () => {
    it("has the documented, unique event names", () => {
        expect(EVENTS).toMatchObject({
            runStarted: "run:started",
            levelBuilt: "level:built",
            levelReady: "level:ready",
            levelDisposed: "level:disposed",
            levelCleared: "level:cleared",
            roomEntered: "room:entered",
            enemyKilled: "enemy:killed",
            enemyAlerted: "enemy:alerted",
            bossSpawned: "boss:spawned",
            flashlightToggled: "flashlight:toggled",
            playerShot: "player:shot",
            inputFlashlight: "input:flashlight",
            inputMap: "input:map",
        });
        const values = Object.values(EVENTS);
        expect(new Set(values).size).toBe(values.length);
        expect(Object.isFrozen(EVENTS)).toBe(true);
    });

    it("carries the streams' F1 events with the same strings (F2)", () => {
        Object.entries(OBJECTIVE_EVENTS).forEach(([key, value]) => expect(EVENTS[key], key).toBe(value));
        Object.entries(FX_EVENTS).forEach(([key, value]) => expect(EVENTS[key], key).toBe(value));
        expect(EVENTS.enemyAlarm).toBe(AI_EVENTS.alarm);
        expect(EVENTS.enemyFlash).toBe(AI_EVENTS.flash);
        expect(EVENTS.enemyImpulse).toBe(AI_EVENTS.impulse);
    });
});
