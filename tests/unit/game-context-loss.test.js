// [INT] Lost / restored WebGL context (CORR-8, PERF-5): listeners on a fake canvas, pause,
// locked resume button and the order restore hooks → session warm → sector prewarm → unlock.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    CONTEXT_RESTORED_HINT,
    installContextLossHandlers,
    restoreGraphics,
} from "../../app/static/js/game/context-loss.js";
import { createProviders } from "../../app/static/js/game/providers.js";

function fakeDocument() {
    const attributes = new Map();
    const button = {
        disabled: false,
        setAttribute: (name, value) => attributes.set(name, value),
        removeAttribute: (name) => attributes.delete(name),
        attributes,
    };
    return {
        button,
        pointerLockElement: null,
        exitPointerLock: vi.fn(),
        getElementById: (id) => (id === "resume-btn" ? button : null),
    };
}

function setup({ level = { id: "sector" } } = {}) {
    const order = [];
    const canvas = new EventTarget();
    const providers = createProviders();
    providers.prewarm = Object.assign(
        vi.fn(async (ctx, sector) => {
            order.push(`prewarm:${sector.id}`);
            return { programsAfter: 41 };
        }),
        { ensureSessionWarm: vi.fn(async () => order.push("session")) },
    );
    providers.contextRestoreHooks.push(async () => {
        await Promise.resolve();
        order.push("hook:a");
    });
    providers.contextRestoreHooks.push(() => order.push("hook:b"));
    const doc = fakeDocument();
    const ctx = { canvas, renderer: { domElement: canvas }, providers, level };
    const pause = vi.fn(() => order.push("pause"));
    const setHint = vi.fn((text) => order.push(`hint:${text}`));
    const warn = vi.fn();
    const dispose = installContextLossHandlers(ctx, { pause, setHint, document: doc, warn });
    return { ctx, canvas, doc, pause, setHint, warn, order, dispose, providers };
}

afterEach(() => vi.restoreAllMocks());

describe("installContextLossHandlers", () => {
    it("a lost context is prevented (so it can come back), pauses the run and locks Pokračovat", () => {
        const { ctx, canvas, doc, pause } = setup();
        const event = new Event("webglcontextlost", { cancelable: true });
        canvas.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(ctx.graphicsLost).toBe(true);
        expect(pause).toHaveBeenCalledWith(ctx);
        expect(doc.button.disabled).toBe(true);
        expect(doc.button.attributes.get("aria-busy")).toBe("true");
        // a second loss event does not pause twice
        canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
        expect(pause).toHaveBeenCalledTimes(1);
    });

    it("leaves pointer lock while the context is lost", () => {
        const { ctx, canvas, doc } = setup();
        doc.pointerLockElement = ctx.canvas;
        canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
        expect(doc.exitPointerLock).toHaveBeenCalledTimes(1);
    });

    it("restore: hooks in order, then the session warm-up, then the sector prewarm, then Pokračovat is unlocked", async () => {
        const { ctx, canvas, doc, order, setHint } = setup();
        canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
        canvas.dispatchEvent(new Event("webglcontextrestored"));
        expect(ctx.graphicsRestoring).toBeInstanceOf(Promise);
        expect(doc.button.disabled).toBe(true); // still locked while the programs compile
        // a duplicate restored event does not start a second restore
        const running = ctx.graphicsRestoring;
        canvas.dispatchEvent(new Event("webglcontextrestored"));
        expect(ctx.graphicsRestoring).toBe(running);
        await running;
        expect(order).toEqual(["pause", "hook:a", "hook:b", "session", "prewarm:sector", `hint:${CONTEXT_RESTORED_HINT}`]);
        expect(ctx.graphicsLost).toBe(false);
        expect(ctx.graphicsRestoring).toBeNull();
        expect(doc.button.disabled).toBe(false);
        expect(doc.button.attributes.has("aria-busy")).toBe(false);
        expect(setHint).toHaveBeenLastCalledWith("Grafika obnovena. Pokračuj kliknutím nebo klávesou Enter.");
    });

    it("a failing hook or prewarm is logged and the game still becomes resumable", async () => {
        const { ctx, canvas, doc, providers, warn } = setup();
        providers.contextRestoreHooks.unshift(() => {
            throw new Error("hook broke");
        });
        providers.prewarm.mockImplementationOnce(async () => {
            throw new Error("compile broke");
        });
        canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
        canvas.dispatchEvent(new Event("webglcontextrestored"));
        await ctx.graphicsRestoring;
        expect(warn).toHaveBeenCalledWith("[ORION-9] context restore hook failed", expect.any(Error));
        expect(warn).toHaveBeenCalledWith("[ORION-9] sector prewarm after context restore failed", expect.any(Error));
        expect(doc.button.disabled).toBe(false);
        expect(ctx.graphicsLost).toBe(false);
    });

    it("installs once per canvas and removes its listeners on dispose", () => {
        const { ctx, canvas, dispose, pause } = setup();
        const again = installContextLossHandlers(ctx, { pause, setHint() {}, document: fakeDocument() });
        expect(again).toBe(dispose);
        dispose();
        canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
        expect(pause).not.toHaveBeenCalled();
    });

    it("without a canvas it is a no-op", () => {
        expect(installContextLossHandlers({ canvas: null, renderer: null }, { pause() {}, setHint() {} })).toBeTypeOf("function");
    });
});

describe("restoreGraphics", () => {
    it("without a sector only the hooks and the session warm-up run", async () => {
        const { ctx, order } = setup({ level: null });
        const report = await restoreGraphics(ctx, () => {});
        expect(order).toEqual(["hook:a", "hook:b", "session"]);
        expect(report).toEqual({ hooks: 2, failedHooks: 0, prewarm: null });
    });

    it("skips a missing prewarm slot", async () => {
        const providers = createProviders();
        const report = await restoreGraphics({ providers, level: { id: "x" } }, () => {});
        expect(report).toEqual({ hooks: 0, failedHooks: 0, prewarm: null });
    });
});
