// [INT] GameContext: everything the game modules share (05 §3.2). One per page;
// renderer, scene, camera and player are filled by renderer-host on the first start,
// `level` by level-runtime for every sector.
import * as THREE from "three";
import { LIGHTING } from "../config.js";
import { GameAudio } from "../audio.js";
import { EventBus } from "../core/events.js";
import { NoiseBus } from "../core/noise-bus.js";
import { Hud } from "../hud.js";
import { ComboTracker } from "../progression.js";
import { defaultQuality, probeGpuTier } from "../render/quality-detect.js";
import { loadSettings } from "../settings.js";
import { TipTracker } from "../tips.js";
import { observeScreens } from "../ui/screens.js";
import { GameLoop } from "./loop.js";
import { createProviders } from "./providers.js";
import { RunState, SessionState } from "./state.js";

/**
 * URL options of test runs (05 §3.2): ?render=full only with test (composer, shadows and
 * the stored quality like production, for N1 and the render tests). Production ignores it.
 * @param {string|URLSearchParams} search location.search or parsed parameters
 * @param {{ test?: boolean }} mode
 * @returns {{ fullRender: boolean }}
 */
export function readUrlOptions(search, { test = false } = {}) {
    const parameters = search instanceof URLSearchParams ? search : new URLSearchParams(search || "");
    return { fullRender: Boolean(test) && parameters.get("render") === "full" };
}

/**
 * Quality of the session (01 §4.7): the player's stored choice (orion_quality), else
 * from the GPU tier (software renderers start on low). Test runs never probe the GPU:
 * they pick their profile through ?render=full and orion_quality (05 §3.2).
 * @param {{ test?: boolean, storage?: Storage|null, probe?: () => { tier: string } }} [options]
 * @returns {"high"|"low"}
 */
export function initialQuality({ test = false, storage = globalThis.localStorage ?? null, probe = probeGpuTier } = {}) {
    let stored = null;
    try {
        stored = storage?.getItem("orion_quality") ?? null;
    } catch {
        stored = null;
    }
    if (stored === "low" || stored === "high") return stored;
    if (test) return "high";
    try {
        return defaultQuality(probe().tier);
    } catch {
        return "high";
    }
}

/**
 * @param {{ test?: boolean, debug?: boolean, canvas?: HTMLCanvasElement, search?: string|URLSearchParams }} options
 *   test: test API allowed (?test=1 and the server marker), checked in main.js.
 *   search: location.search for ?render=full (test only).
 */
export function createGameContext({
    test = false,
    debug = false,
    canvas = null,
    search = globalThis.location?.search ?? "",
} = {}) {
    const urlOptions = readUrlOptions(search, { test });
    const audio = new GameAudio();
    const hud = new Hud(audio);
    // THREE.Clock is deprecated in r185; Timer needs an explicit update() per frame.
    const timer = new THREE.Timer();
    timer.connect?.(document);
    const ctx = {
        flags: { test, debug, fullRender: urlOptions.fullRender },
        canvas: canvas || document.getElementById("game-canvas"),
        audio,
        hud,
        timer,
        settings: loadSettings(),
        tips: new TipTracker(),
        combo: new ComboTracker(),
        bus: new EventBus({ rethrow: test || debug }),
        noise: new NoiseBus(),
        providers: createProviders(), // slots filled by the four stream installs (main.js)
        streamsReady: Promise.resolve([]), // main.js: installStreams(...); a run starts after it
        session: new SessionState(),
        run: new RunState(),
        quality: initialQuality({ test }),
        brightness: Number(localStorage.getItem("orion_brightness")) || LIGHTING.brightness.default,
        renderer: null,
        rendering: null,
        scene: null,
        camera: null,
        player: null,
        lights: null, // LightPool (providers.lightPool), created once per renderer by initRenderer
        level: null,
        loop: null,
    };
    ctx.loop = new GameLoop(ctx);
    observeScreens((screenId) => {
        ctx.session.screen = screenId;
    });
    return ctx;
}

/**
 * Quality the renderer and level use (05 §3.2): test runs render "low"; with
 * ?render=full they use the stored quality like production ("high" by default,
 * orion_quality = "low" for the low profile).
 */
export function runtimeQuality(ctx) {
    return ctx.flags.test && !ctx.flags.fullRender ? "low" : ctx.quality;
}

/** Test runs render without composer and shadows unless ?render=full. */
export function leanTestRender(ctx) {
    return Boolean(ctx.flags.test && !ctx.flags.fullRender);
}
