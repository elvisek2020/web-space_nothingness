// [A after F0] The one game loop (05 §3.3). frame() is the requestAnimationFrame
// path; the test API's tickGame calls step() with realFrame = false, so tests run
// exactly the systems a player runs.
// A2: frame() feeds core/perf.js (frame CPU time, rAF interval, hitches) and runs the
// shader compile watchdog after rendering (01 §4.4).
// A4: an optional frame cap (render/frame-pacing.js, set by render/install.js) skips
// whole rAF callbacks on high refresh displays, and every rendered frame while playing
// feeds the pipeline's adaptive resolution (rendering.sampleFrame, 01 §4.7, §4.8).
// REN-1 (hotfix v7.1): a skipped callback shows the previous frame only while the canvas
// still holds it. After the canvas was reallocated (window resize, new pixel ratio:
// rendering.needsRedraw) the browser would present it empty, so the cap never skips then.
// The adaptive resolution itself no longer touches the canvas after a frame was drawn
// (rendering.sampleFrame only notes the scale; render() applies it before drawing).
import * as THREE from "three";
import { perf as sharedPerf } from "../core/perf.js";

/**
 * Update order with gaps, so a stream can slot a system in without touching
 * foreign code (register it through providers.levelSystems with its own order).
 */
export const SYSTEM_ORDER = Object.freeze({
    player: 100,
    worldTracking: 150, // B: player's room → bus "room:entered"
    level: 200, //         build animation (builder.update)
    lighting: 250, //      A + D: light pool assignment, flicker, flashlight
    enemies: 300, //       C
    pickups: 400,
    barrels: 500,
    airlock: 600,
    oxygen: 700,
    survivors: 800,
    turret: 900,
    selfDestruct: 1000,
    feedback: 1100, //     sectorStats.seconds, combo.expire, heartbeat, tips, context hint
    hudRadar: 1200, //     realFrameOnly
    visibility: 1240, //   B: portal visibility of the camera (realFrameOnly), light pool room filter
    minimap: 1250, //      B: model always, drawing only on real frames (≤ 15 Hz)
    roomCulling: 1260, //  A: tracked dynamic roots hidden by room (realFrameOnly, render/visibility-hooks.js)
});

/** Longest simulated step; a slower frame runs in slow motion instead of tunnelling. */
export const MAX_FRAME_DELTA = 0.05;

/**
 * CORR-5: in production a system that throws this many frames in a row is switched off
 * (the other systems and the render go on); the render pauses the run after as many
 * consecutive failures. Test and debug runs let every error propagate as before.
 */
export const MAX_CONSECUTIVE_ERRORS = 5;

/**
 * @typedef {object} FrameContext
 * @property {object} ctx          GameContext
 * @property {object|null} level   LevelRuntime of the current sector
 * @property {object|null} player
 * @property {boolean} realFrame   false in tickGame
 * @property {number} frameIndex
 */

/**
 * @typedef {object} GameSystem
 * @property {string} id
 * @property {number} order                 SYSTEM_ORDER value
 * @property {boolean} [realFrameOnly]      DOM and drawing: skipped by step(…, false)
 * @property {(dt: number, t: number, frame: FrameContext) => void} update
 */

function assertSystem(system) {
    if (!system || typeof system.update !== "function" || !Number.isFinite(system.order)) {
        throw new TypeError(`GameLoop system needs a finite order and update(), got ${system?.id ?? system}`);
    }
}

export class GameLoop {
    /** @param {object} ctx GameContext */
    constructor(ctx) {
        this.ctx = ctx;
        /** @type {GameSystem[]} */
        this.systems = [];
        this.frameIndex = 0;
        /** Optional debug overlay ({ update(delta) }), drawn after the scene. */
        this.overlay = null;
        /** @type {FrameContext} reused every step (no per-frame allocation) */
        this.frameContext = { ctx, level: null, player: null, realFrame: true, frameIndex: 0 };
        this._audioForward = new THREE.Vector3(0, 0, -1);
        /** PerfMonitor fed by frame() (core/perf.js; tests may swap it). */
        this.perf = sharedPerf;
        this._lastRenderAt = 0;
        /**
         * Optional 60 fps cap ({ shouldRender(now), targetIntervalMs }, render/frame-pacing.js).
         * Skipped rAF callbacks neither simulate nor render (01 §4.7). null = every frame.
         */
        this.frameCap = null;
        /**
         * CORR-5: production isolates system and render errors (an exception in one system
         * no longer stops the render and every later system); test/debug runs rethrow.
         */
        this.isolateErrors = !(ctx.flags?.test || ctx.flags?.debug);
        /** @type {Map<object, number>} consecutive failures per system (only failing ones) */
        this._systemErrors = new Map();
        /** @type {Set<object>} systems switched off after MAX_CONSECUTIVE_ERRORS failures */
        this.disabledSystems = new Set();
        this._renderErrors = 0;
        this._renderErrorLogged = false;
        /** Called after MAX_CONSECUTIVE_ERRORS render failures (session.js pauses the run). */
        this.onRenderFailure = null;
        if (ctx.flags?.debug && !this.perf.onCompile) {
            // ?debug=1: every runtime compile after the prewarm is a regression (01 §4.4).
            this.perf.onCompile = (label) => console.warn("[ORION-9] runtime shader compile", label);
        }
        this._tick = (now) => {
            globalThis.requestAnimationFrame(this._tick);
            if (this.frameCap && !this.frameCap.shouldRender(now) && !this._canvasNeedsFrame()) return;
            this.frame();
        };
    }

    /**
     * REN-1: true when the visible canvas was reallocated since the last draw (it is empty);
     * the frame cap must not skip this callback, or one black frame is presented.
     */
    _canvasNeedsFrame() {
        return this.ctx.rendering?.needsRedraw === true && document.body.classList.contains("game-active");
    }

    /** Replaces the system list (level-runtime calls it once a sector is built). Stable sort by order. */
    setSystems(systems) {
        const list = (systems || []).filter(Boolean);
        list.forEach(assertSystem);
        this.systems = list.sort((a, b) => a.order - b.order);
        // A new sector gives every system a fresh start.
        this._systemErrors.clear();
        this.disabledSystems.clear();
    }

    /** Starts the requestAnimationFrame loop. */
    start() {
        this._tick();
    }

    /**
     * One rendered frame: timer, clamped delta, audio listener, step(), render, overlay,
     * then frame statistics and the compile watchdog (only for frames that rendered).
     */
    frame() {
        const { ctx } = this;
        if (!ctx.renderer || !ctx.scene || !ctx.camera) return;
        const startedAt = globalThis.performance?.now?.() ?? 0;
        ctx.timer.update();
        const delta = Math.min(ctx.timer.getDelta(), MAX_FRAME_DELTA);
        const elapsed = ctx.timer.getElapsed();
        if (ctx.session.gameRunning) {
            ctx.camera.getWorldDirection(this._audioForward);
            ctx.audio.setListener(ctx.camera.position, this._audioForward);
            this.step(delta, elapsed, true);
        }
        // Canvas is hidden behind pause/end screens: skip SSAO/bloom work there.
        const rendered = document.body.classList.contains("game-active");
        if (rendered) this._render(delta);
        this.overlay?.update(delta);
        if (rendered) this._measure(startedAt);
        else this._lastRenderAt = 0;
    }

    /** Render; in production a failure is logged once and N failures in a row pause the run. */
    _render(delta) {
        const { ctx } = this;
        if (!this.isolateErrors) {
            ctx.rendering.render(delta);
            return;
        }
        try {
            ctx.rendering.render(delta);
            this._renderErrors = 0;
        } catch (error) {
            this._renderErrors += 1;
            if (!this._renderErrorLogged) {
                this._renderErrorLogged = true;
                console.error("[ORION-9] render failed", error);
            }
            if (this._renderErrors >= MAX_CONSECUTIVE_ERRORS) {
                this._renderErrors = 0;
                console.error(`[ORION-9] render failed ${MAX_CONSECUTIVE_ERRORS} frames in a row; pausing the game`);
                this.onRenderFailure?.(error);
            }
        }
    }

    /** A system threw in production: log its first error, switch it off after N in a row. */
    _systemFailed(system, error) {
        const count = (this._systemErrors.get(system) ?? 0) + 1;
        this._systemErrors.set(system, count);
        if (count === 1) console.error(`[ORION-9] system "${system.id ?? "?"}" failed`, error);
        if (count >= MAX_CONSECUTIVE_ERRORS) {
            this.disabledSystems.add(system);
            this._systemErrors.delete(system);
            console.error(`[ORION-9] system "${system.id ?? "?"}" disabled after ${MAX_CONSECUTIVE_ERRORS} failures in a row`);
        }
    }

    /**
     * Frame CPU time, interval since the previous rendered frame, watchdog and the
     * adaptive resolution sample (no allocation). Only frames in phase "playing" feed
     * the adaptive resolution; the first frame after a pause or loading has no interval.
     */
    _measure(startedAt) {
        const { ctx } = this;
        const now = globalThis.performance?.now?.() ?? 0;
        const interval = this._lastRenderAt > 0 ? startedAt - this._lastRenderAt : 0;
        this._lastRenderAt = startedAt;
        const playing = Boolean(ctx.session?.gameRunning) && (ctx.session.phase ?? "playing") === "playing";
        this.perf.noteFrame(now - startedAt, interval, playing);
        const programs = ctx.renderer.info?.programs;
        if (programs) this.perf.observePrograms(programs);
        if (playing && interval > 0 && ctx.rendering?.sampleFrame) {
            ctx.rendering.sampleFrame(interval, startedAt / 1000, this.frameCap?.targetIntervalMs);
        }
    }

    /**
     * Runs the systems in order. Shared by frame() and the test API's tickGame.
     * @param {number} dt seconds
     * @param {number} t elapsed game seconds
     * @param {boolean} [realFrame] false skips realFrameOnly systems
     */
    step(dt, t, realFrame = true) {
        const { ctx } = this;
        const session = ctx.session;
        if (!session.gameRunning) return;
        if (ctx.noise) ctx.noise.time = t;
        const frame = this.frameContext;
        frame.level = ctx.level;
        frame.player = ctx.player;
        frame.realFrame = realFrame;
        frame.frameIndex = this.frameIndex;
        this.frameIndex += 1;
        const systems = this.systems;
        const isolate = this.isolateErrors;
        const disabled = this.disabledSystems;
        const failing = this._systemErrors;
        for (let index = 0; index < systems.length; index += 1) {
            const system = systems[index];
            if (!realFrame && system.realFrameOnly) continue;
            if (!isolate) {
                system.update(dt, t, frame);
            } else if (disabled.size === 0 || !disabled.has(system)) {
                try {
                    system.update(dt, t, frame);
                    if (failing.size !== 0 && failing.has(system)) failing.delete(system);
                } catch (error) {
                    this._systemFailed(system, error);
                }
            }
            // Each system can end the run (death, escape): stop as soon as it does, so a
            // death and an escape in the same frame cannot both happen.
            if (!session.gameRunning) break;
        }
    }
}
