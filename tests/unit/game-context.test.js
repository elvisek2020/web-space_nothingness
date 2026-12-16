// [INT] URL options of test runs: ?render=full (05 §3.2); ?flags= is gone since F2.
import { describe, expect, it } from "vitest";
import * as context from "../../app/static/js/game/context.js";
import {
    initialQuality,
    leanTestRender,
    readUrlOptions,
    runtimeQuality,
} from "../../app/static/js/game/context.js";

describe("readUrlOptions", () => {
    it("ignores ?render= in production and debug runs", () => {
        expect(readUrlOptions("?render=full", { test: false })).toEqual({ fullRender: false });
        expect(readUrlOptions("?debug=1&render=full", {})).toEqual({ fullRender: false });
    });

    it("accepts ?render=full only in test runs; ?flags= has no meaning any more (F2)", () => {
        expect(readUrlOptions("?test=1&render=full", { test: true }).fullRender).toBe(true);
        expect(readUrlOptions(new URLSearchParams("render=full"), { test: true }).fullRender).toBe(true);
        expect(readUrlOptions("?test=1&render=lean", { test: true }).fullRender).toBe(false);
        expect(readUrlOptions("?test=1&flags=world:legacy", { test: true })).toEqual({ fullRender: false });
        expect(context).not.toHaveProperty("parseEngineFlags");
    });
});

describe("runtime quality and lean test rendering", () => {
    const ctx = (flags, quality = "high") => ({ flags: { test: false, debug: false, fullRender: false, ...flags }, quality });

    it("test runs render lean on low, ?render=full renders like production", () => {
        expect(runtimeQuality(ctx({ test: true }))).toBe("low");
        expect(leanTestRender(ctx({ test: true }))).toBe(true);
        expect(runtimeQuality(ctx({ test: true, fullRender: true }))).toBe("high");
        expect(runtimeQuality(ctx({ test: true, fullRender: true }, "low"))).toBe("low");
        expect(leanTestRender(ctx({ test: true, fullRender: true }))).toBe(false);
    });

    it("production uses the stored quality with the full pipeline", () => {
        expect(runtimeQuality(ctx({}, "low"))).toBe("low");
        expect(runtimeQuality(ctx({ debug: true }))).toBe("high");
        expect(leanTestRender(ctx({}))).toBe(false);
    });
});

describe("initialQuality (01 §4.7, moved from render/install.js in F2)", () => {
    const storage = (value) => ({ getItem: () => value });
    const software = () => ({ tier: "software" });
    const discrete = () => ({ tier: "discrete" });

    it("keeps the player's stored choice", () => {
        expect(initialQuality({ storage: storage("low"), probe: discrete })).toBe("low");
        expect(initialQuality({ storage: storage("high"), probe: software })).toBe("high");
    });

    it("picks the GPU tier's default in production and high in test runs", () => {
        expect(initialQuality({ storage: storage(null), probe: software })).toBe("low");
        expect(initialQuality({ storage: storage(null), probe: discrete })).toBe("high");
        expect(initialQuality({ test: true, storage: storage(null), probe: software })).toBe("high");
        expect(initialQuality({ storage: { getItem: () => { throw new Error("denied"); } }, probe: () => { throw new Error("no gl"); } }))
            .toBe("high");
    });
});
