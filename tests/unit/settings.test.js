// [INT] New key actions (flashlight, map) and default-key deduplication (05 §3.7).
import { describe, expect, it } from "vitest";
import {
    ACTIONS,
    ACTION_LABELS,
    DEFAULT_BINDINGS,
    actionForCode,
    bindingLabel,
    defaultSettings,
    loadSettings,
    normalizeSettings,
} from "../../app/static/js/settings.js";

/** Stored bindings of a v6 player: every action except the two new ones. */
function v6Bindings(overrides = {}) {
    const bindings = Object.fromEntries(
        ACTIONS.filter((action) => action !== "flashlight" && action !== "map")
            .map((action) => [action, [...DEFAULT_BINDINGS[action]]]),
    );
    return { ...bindings, ...overrides };
}

function memoryStorage(initial = {}) {
    const values = new Map(Object.entries(initial));
    return {
        getItem: (key) => (values.has(key) ? values.get(key) : null),
        setItem: (key, value) => values.set(key, String(value)),
    };
}

describe("flashlight and map actions", () => {
    it("are bindable actions with Czech labels and Q / N as defaults", () => {
        expect(ACTIONS).toContain("flashlight");
        expect(ACTIONS).toContain("map");
        expect(ACTION_LABELS.flashlight).toBe("Baterka");
        expect(ACTION_LABELS.map).toBe("Mapa stanice");
        expect(DEFAULT_BINDINGS.flashlight).toEqual(["KeyQ"]);
        expect(DEFAULT_BINDINGS.map).toEqual(["KeyN"]);
        expect(defaultSettings().bindings.flashlight).toEqual(["KeyQ"]);
        expect(bindingLabel(defaultSettings(), "map")).toBe("N");
    });

    it("keep F, M, Tab and G free for fullscreen, mute, the OS and the rebinding E2E test", () => {
        const newKeys = [...DEFAULT_BINDINGS.flashlight, ...DEFAULT_BINDINGS.map];
        ["KeyF", "KeyM", "Tab", "KeyG"].forEach((code) => expect(newKeys).not.toContain(code));
    });

    it("default bindings never share a key between two actions", () => {
        const codes = ACTIONS.flatMap((action) => DEFAULT_BINDINGS[action]);
        expect(new Set(codes).size).toBe(codes.length);
        ACTIONS.forEach((action) => expect(DEFAULT_BINDINGS[action]?.length, action).toBeGreaterThan(0));
    });
});

describe("normalizeSettings deduplicates default keys of missing actions", () => {
    it("gives v6 settings without conflicts the new defaults", () => {
        const settings = normalizeSettings({ bindings: v6Bindings() });
        expect(settings.bindings.flashlight).toEqual(["KeyQ"]);
        expect(settings.bindings.map).toEqual(["KeyN"]);
    });

    it("leaves a new action unbound when a stored action already uses its default key", () => {
        const settings = normalizeSettings({ bindings: v6Bindings({ interact: ["KeyQ"], turret: ["KeyT", "KeyN"] }) });
        expect(settings.bindings.flashlight).toEqual([]);
        expect(settings.bindings.map).toEqual([]);
        expect(actionForCode(settings, "KeyQ")).toBe("interact");
        expect(actionForCode(settings, "KeyN")).toBe("turret");
        expect(bindingLabel(settings, "flashlight")).toBe("nepřiřazeno");
    });

    it("drops only the conflicting default key and keeps the rest", () => {
        const settings = normalizeSettings({ bindings: v6Bindings({ map: undefined, weapon1: ["KeyN"] }) });
        expect(settings.bindings.map).toEqual([]);
        expect(settings.bindings.flashlight).toEqual(["KeyQ"]);
        // An old action missing from storage is deduplicated the same way.
        const partial = normalizeSettings({ bindings: { forward: ["KeyE"] } });
        expect(partial.bindings.forward).toEqual(["KeyE"]);
        expect(partial.bindings.interact).toEqual([]);
        expect(partial.bindings.back).toEqual(DEFAULT_BINDINGS.back);
    });

    it("keeps explicitly stored bindings of the new actions, including an empty one", () => {
        const settings = normalizeSettings({ bindings: v6Bindings({ flashlight: [], map: ["KeyB"] }) });
        expect(settings.bindings.flashlight).toEqual([]);
        expect(settings.bindings.map).toEqual(["KeyB"]);
    });

    it("never produces a key bound to two actions from v6 data", () => {
        const settings = normalizeSettings({ bindings: v6Bindings({ interact: ["KeyQ"], mute: ["KeyN"] }) });
        const codes = ACTIONS.flatMap((action) => settings.bindings[action]);
        expect(new Set(codes).size).toBe(codes.length);
    });

    it("applies when loading stored v6 settings from localStorage", () => {
        const storage = memoryStorage({
            orion_settings: JSON.stringify({ sensitivity: 1.2, fov: 80, volume: 0.5, bindings: v6Bindings({ interact: ["KeyQ"] }) }),
        });
        const settings = loadSettings(storage);
        expect(settings.fov).toBe(80);
        expect(settings.bindings.interact).toEqual(["KeyQ"]);
        expect(settings.bindings.flashlight).toEqual([]);
        expect(settings.bindings.map).toEqual(["KeyN"]);
    });

    it("normalizes the camera effect settings of the v7 look (R-INT4)", () => {
        expect(defaultSettings()).toMatchObject({ cameraShake: 1, headBob: true, filmGrain: true });
        expect(normalizeSettings({ cameraShake: 0.35, headBob: false, filmGrain: false }))
            .toMatchObject({ cameraShake: 0.35, headBob: false, filmGrain: false });
        expect(normalizeSettings({ cameraShake: 7 }).cameraShake).toBe(1);
        expect(normalizeSettings({ cameraShake: -1 }).cameraShake).toBe(0);
        expect(normalizeSettings({ cameraShake: "x", headBob: "no", filmGrain: 0 }))
            .toMatchObject({ cameraShake: 1, headBob: true, filmGrain: true });
    });

    it("without stored bindings returns the defaults", () => {
        expect(normalizeSettings({ fov: 70 }).bindings).toEqual(defaultSettings().bindings);
        expect(normalizeSettings(null).bindings).toEqual(defaultSettings().bindings);
    });
});
