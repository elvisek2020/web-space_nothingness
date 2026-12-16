// [INT] Session flow: start, loading, next sector, sector complete, pause,
// pointer lock and the end of a run (moved from main.js, 05 §1.1). The
// SessionState booleans keep their old meaning exactly.
import { EXPLORATION, LEVEL_CONFIGS } from "../config.js";
import { EVENTS } from "../core/events.js";
import { addStats, applyUpgrade, baseLoadout, emptyStats, sectorBonus, UPGRADES } from "../progression.js";
import {
    renderBriefing,
    renderEndScreen,
    renderLevelComplete,
    setPauseHint,
    showScreen,
} from "../ui/screens.js";
import { installContextLossHandlers } from "./context-loss.js";
import { createLevelRuntime } from "./level-runtime.js";
import { initRenderer } from "./renderer-host.js";
import { preparePendingSave, registerRun, saveRunScore } from "./scoring.js";

/** Czech sentences of EVENTS.startFailed (CORR-4), shown by the menu (ui, #start-error). */
export const START_FAILURE_MESSAGES = Object.freeze({
    webgl: "Prohlížeč nepodporuje WebGL nebo je vypnutá hardwarová akcelerace. Zapni ji v nastavení prohlížeče a načti stránku znovu.",
    network: "Spojení se stanicí selhalo. Zkontroluj připojení a zkus to znovu.",
    load: "Sektor se nepodařilo připravit. Zkus to prosím znovu.",
});
export const DEFAULT_PAUSE_HINT = "Hra stojí. Pokračuj kliknutím na tlačítko nebo klávesou Enter.";
export const CONTEXT_LOST_HINT = "Grafický kontext ztracen, obnovuji…";
export const RENDER_FAILED_HINT = "Vykreslování obrazu selhalo. Zkus pokračovat; když se chyba opakuje, načti stránku znovu.";
const NEXT_SECTOR_FAILED_REASON = "Další sektor se nepodařilo připravit. Dosažené skóre se ukládá.";
/** Longest wait for the lighting bake (D, worker) and the shader prewarm (A) on the loading screen. */
export const LOADING_TIMEOUTS = Object.freeze({ lightingMs: 20_000, prewarmMs: 30_000 });
const TIMED_OUT = Symbol("timed out");

/**
 * Error of a failed start; `kind` selects the message of START_FAILURE_MESSAGES.
 * @param {"webgl"|"network"|"load"} kind
 * @param {unknown} cause
 * @returns {Error & { kind: string }}
 */
export function startFailure(kind, cause) {
    if (cause instanceof Error && typeof cause.kind === "string") return cause;
    const error = new Error(`[ORION-9] start failed (${kind})`, { cause });
    error.kind = kind;
    return error;
}

/**
 * Waits for `promise` at most `ms`; a rejection or a timeout is only a warning, the
 * loading screen goes on (CORR-4: a stuck bake or compile must not freeze the start).
 * @returns {Promise<{ value: unknown, timedOut: boolean, failed: boolean }>}
 */
export async function settleWithin(promise, ms, label) {
    if (!promise || typeof promise.then !== "function") return { value: promise, timedOut: false, failed: false };
    let timer = null;
    const timeout = new Promise((resolve) => {
        timer = globalThis.setTimeout(() => resolve(TIMED_OUT), ms);
    });
    try {
        const value = await Promise.race([promise, timeout]);
        if (value === TIMED_OUT) {
            console.warn(`[ORION-9] ${label} did not finish within ${ms} ms; continuing without it`);
            return { value: null, timedOut: true, failed: false };
        }
        return { value, timedOut: false, failed: false };
    } catch (error) {
        console.warn(`[ORION-9] ${label} failed; continuing without it`, error);
        return { value: null, timedOut: false, failed: true };
    } finally {
        globalThis.clearTimeout(timer);
    }
}

export async function loadingSequence(ctx, freshRun) {
    const { session, run } = ctx;
    if (ctx.flags.test) {
        // Tests run the prewarm explicitly (05 §3.4); no slot call here.
        createLevelRuntime(ctx, run.levelIndex, { freshRun, spawnEnemies: false });
        ctx.bus.emit(EVENTS.levelReady, { index: run.levelIndex, prewarm: null });
        session.transitioning = false;
        session.sessionActive = true;
        session.gameRunning = true;
        ctx.player.active = true;
        showScreen("game-screen");
        return;
    }
    showScreen("loading-screen");
    renderBriefing(ctx, run.levelIndex);
    const progress = document.getElementById("loading-progress");
    const bar = document.getElementById("loading-progress-bar");
    const status = document.getElementById("loading-status");
    const paintProgress = (value, label) => {
        status.textContent = label;
        bar.style.width = `${value}%`;
        progress.setAttribute("aria-valuenow", String(value));
    };
    const setProgress = async (value, label) => {
        paintProgress(value, label);
        // Let the browser paint the bar before the next (blocking) stage.
        await new Promise((resolve) => window.requestAnimationFrame(() => window.setTimeout(resolve, 0)));
    };
    await setProgress(10, "Navazuji spojení s ORION-9");
    await setProgress(25, "Stavím sektor, přepážky a tlakové uzávěry");
    const level = createLevelRuntime(ctx, run.levelIndex, { freshRun });
    const shaderLabel = "Připravuji shadery a osvětlení";
    await setProgress(70, shaderLabel);
    // D: lighting bakes asynchronously in a worker (LightingSystem.ready); bounded wait (CORR-4).
    await settleWithin(level.lighting?.ready, LOADING_TIMEOUTS.lightingMs, "lighting bake");
    // Slot A (05 §3.4, §5.2): shader and upload prewarm; bounded wait as well.
    const { value: prewarm } = await settleWithin(
        ctx.providers.prewarm(ctx, level, (ratio) => {
            paintProgress(Math.round(70 + 20 * Math.min(1, Math.max(0, ratio))), shaderLabel);
        }),
        LOADING_TIMEOUTS.prewarmMs,
        "shader prewarm",
    );
    ctx.bus.emit(EVENTS.levelReady, { index: run.levelIndex, prewarm: prewarm ?? null });
    await setProgress(90, "Kalibruji motion tracker");
    await setProgress(100, "Taktické systémy připraveny");
    // Leave the briefing readable for a moment.
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    session.transitioning = false;
    session.sessionActive = true;
    showScreen("game-screen");
    requestGameLock(ctx);
}

/**
 * Starts a run. A failure (no WebGL, a sector that cannot be built) returns the session to
 * rest, shows the menu and emits EVENTS.startFailed (CORR-4); the button works again.
 * @returns {Promise<boolean>} true when the run started
 */
export async function startNewGame(ctx, mode = "classic") {
    const { session } = ctx;
    if (session.starting) return false;
    session.starting = true;
    try {
        await beginNewGame(ctx, mode);
        return true;
    } catch (error) {
        handleStartFailure(ctx, error);
        return false;
    } finally {
        session.starting = false;
    }
}

/**
 * Session back to rest after a failed start: no run, menu visible, renderer retried on the
 * next start (webgl), the menu shows the event's message.
 * @param {object} ctx GameContext
 * @param {unknown} error
 */
export function handleStartFailure(ctx, error) {
    const { session } = ctx;
    const kind = typeof error?.kind === "string" && START_FAILURE_MESSAGES[error.kind] ? error.kind : "load";
    console.error(`[ORION-9] run start failed (${kind})`, error?.cause ?? error);
    session.transitioning = false;
    session.sessionActive = false;
    session.gameRunning = false;
    session.runEnded = false;
    if (ctx.player) {
        ctx.player.active = false;
        ctx.player.releaseInputs?.();
    }
    if (kind === "webgl") ctx.rendererReady = null;
    showScreen("menu-screen");
    ctx.bus.emit(EVENTS.startFailed, { kind, message: START_FAILURE_MESSAGES[kind] });
}

/**
 * initRenderer plus the session's guards around it: the game loop pauses the run after
 * repeated render errors (CORR-5) and a lost WebGL context pauses it until the restore
 * finished (CORR-8). Idempotent; the test API calls it instead of initRenderer as well.
 * @param {object} ctx GameContext
 */
export function attachRenderer(ctx) {
    initRenderer(ctx);
    ctx.loop.onRenderFailure = () => pauseGame(ctx, RENDER_FAILED_HINT);
    installContextLossHandlers(ctx, {
        pause: (gameCtx) => pauseGame(gameCtx, CONTEXT_LOST_HINT),
        setHint: setPauseHint,
    });
}

/**
 * Renderer, pipeline, light pool and player once per page (01 §6.7): after the stream
 * installs (their provider slots build the pipeline), with the v7 scene environment
 * (R-A10) and the session part of the prewarm started in the background. Production
 * calls it right after the login, so the shaders compile while the menu is open;
 * the start of a run only awaits the same promise.
 * @returns {Promise<void>}
 */
export function prepareRenderer(ctx) {
    if (ctx.rendererReady) return ctx.rendererReady;
    const ready = (async () => {
        await ctx.streamsReady;
        try {
            attachRenderer(ctx);
        } catch (error) {
            // No WebGL context (disabled acceleration, blocklisted GPU): CORR-4.
            throw startFailure("webgl", error);
        }
        try {
            ctx.visuals?.prepareScene?.(ctx);
            // Spot 0 (cookie, shadow size) before the first compile, else every lit
            // program would compile again without/with the cookie in the sector prewarm.
            ctx.visuals?.flashlight?.prepare?.(ctx);
        } catch (error) {
            console.warn("[ORION-9] v7 scene preparation failed", error);
        }
        // Not awaited: loadingSequence's prewarm slot waits for the session warm itself.
        ctx.providers.prewarm?.ensureSessionWarm?.(ctx)
            ?.catch?.((error) => console.warn("[ORION-9] session warm-up failed", error));
    })();
    ctx.rendererReady = ready;
    // A failed preparation is not cached: the next start tries again (CORR-4).
    ready.catch(() => {
        if (ctx.rendererReady === ready) ctx.rendererReady = null;
    });
    return ready;
}

async function beginNewGame(ctx, mode) {
    const { audio, session, run } = ctx;
    // CORR-1: a new generation first, so a save of the previous run still in flight can
    // no longer write into this run (game/scoring.js#isCurrentSave).
    run.generation += 1;
    run.pendingSave = null;
    run.lastSavedScoreId = null;
    session.transitioning = true;
    audio.setPaused(false);
    session.runEnded = false;
    if (!ctx.flags.test) await audio.unlock();
    await prepareRenderer(ctx);
    // Offline (no answer within api.js RUN_REQUEST_TIMEOUT_MS) the run starts without a token.
    await registerRun(ctx, mode);
    run.loadout = baseLoadout();
    run.runStats = emptyStats();
    run.levelIndex = 0;
    session.transitioning = true;
    session.sessionActive = false;
    session.gameRunning = false;
    // Stream D switches the flashlight on for every new run (R-INT9).
    ctx.bus.emit(EVENTS.runStarted, { mode: run.mode ?? mode });
    try {
        await loadingSequence(ctx, true);
    } catch (error) {
        throw startFailure("load", error);
    }
}

export async function continueToNextLevel(ctx) {
    const { player, session, run } = ctx;
    if (run.selectedUpgrade) {
        run.loadout = applyUpgrade(run.loadout, run.selectedUpgrade);
        if (UPGRADES[run.selectedUpgrade].maxHpBonus) player.setMaxHp(run.loadout.maxHp);
        player.ammoMultiplier = run.loadout.ammoMultiplier;
        run.selectedUpgrade = null;
    }
    run.levelIndex += 1;
    session.transitioning = true;
    session.gameRunning = false;
    try {
        await loadingSequence(ctx, false);
    } catch (error) {
        // The run cannot go on: end it like a death, so the score reached so far is saved.
        console.error("[ORION-9] next sector failed to load", error);
        run.gameOverReason = NEXT_SECTOR_FAILED_REASON;
        await finishRun(ctx, false);
    }
}

export function requestGameLock(ctx) {
    const { canvas } = ctx;
    if (ctx.flags.test) {
        ctx.player.active = true;
        ctx.session.gameRunning = true;
        return;
    }
    canvas.focus();
    // 01 §6.7 #3: raw mouse movement without OS acceleration where the browser supports it.
    const lock = (options) => {
        let result;
        try {
            result = options ? canvas.requestPointerLock(options) : canvas.requestPointerLock();
        } catch (error) {
            if (options && error?.name === "NotSupportedError") return lock(null);
            handlePointerLockError(ctx);
            return;
        }
        // Chrome returns a promise; Safari/Firefox report failure via "pointerlockerror".
        result?.catch?.((error) => {
            if (options && error?.name === "NotSupportedError") lock(null);
            else handlePointerLockError(ctx);
        });
    };
    lock({ unadjustedMovement: true });
}

export function handlePointerLockError(ctx) {
    const { player, session } = ctx;
    if (!session.sessionActive || session.transitioning) return;
    session.gameRunning = false;
    player.active = false;
    player.releaseInputs();
    setPauseHint("Myš se nepodařilo zachytit. Chvilku počkej a klikni na Pokračovat.");
    showScreen("pause-screen");
}

export function completeLevel(ctx) {
    const { level, player, session, run } = ctx;
    if (session.transitioning || run.selfDestructActive) return;
    if (run.levelIndex === LEVEL_CONFIGS.length - 1) {
        level.enemies.completed = true;
        level.selfDestruct.start(level.enemies);
        return;
    }
    session.transitioning = true;
    session.gameRunning = false;
    session.sessionActive = false;
    player.active = false;
    player.releaseInputs();
    if (document.pointerLockElement === ctx.canvas) document.exitPointerLock();
    run.loadout = { ...run.loadout, turretKits: level?.turret?.kits || 0 };
    const bonus = sectorBonus(run.sectorStats, LEVEL_CONFIGS[run.levelIndex].number);
    if (bonus) player.addScore(bonus);
    // 02 §16 #4: +100 for an explored station (v7 minimap model), not multiplied by the combo.
    const explored = explorationRatio(level);
    const explorationBonus = explored !== null && explored >= EXPLORATION.minRatio ? EXPLORATION.bonus : 0;
    if (explorationBonus) player.addScore(explorationBonus);
    run.runStats = addStats(run.runStats, run.sectorStats);
    // The minimap closes the station map on this event (02 §14).
    ctx.bus.emit(EVENTS.levelCleared, { index: run.levelIndex });
    renderLevelComplete(ctx, bonus, { explored, explorationBonus });
}

/** Revealed share of the sector (0–1) or null without an exploration model (legacy world). */
export function explorationRatio(level) {
    const ratio = level?.world?.exploration?.revealedRatio?.();
    return Number.isFinite(ratio) ? ratio : null;
}

export async function finishRun(ctx, victory) {
    const { audio, player, session, run } = ctx;
    if (!player || session.runEnded || (!session.sessionActive && !session.transitioning && !victory)) return;
    const generation = run.generation;
    session.runEnded = true;
    session.gameRunning = false;
    session.sessionActive = false;
    session.transitioning = true;
    player.active = false;
    player.releaseInputs();
    audio.setPaused(false);
    if (document.pointerLockElement === ctx.canvas) document.exitPointerLock();
    run.runStats = addStats(run.runStats, run.sectorStats);
    run.sectorStats = emptyStats();
    const { statusElement, retryButton } = renderEndScreen(ctx, victory);
    // The status line and retry button are shared by every run: clear what an earlier run
    // left there before this run's save writes its own state (CORR-1).
    if (statusElement) statusElement.textContent = "";
    retryButton?.classList.add("hidden");
    if (preparePendingSave(ctx, { victory, statusElement, retryButton })) {
        await saveRunScore(ctx, run.pendingSave);
    }
    // A new run may have started while this save was in flight: it owns the session now.
    if (run.generation === generation) session.transitioning = false;
}

/**
 * @param {object} ctx GameContext
 * @param {string} [hint] pause screen text; while the WebGL context is lost it always
 *   says so (a pointer lock change must not replace it with the default text)
 * @returns {boolean} true when the game was paused
 */
export function pauseGame(ctx, hint = DEFAULT_PAUSE_HINT) {
    const { player, session } = ctx;
    if (!session.sessionActive || session.transitioning) return false;
    session.gameRunning = false;
    player.active = false;
    player.releaseInputs();
    ctx.audio.setPaused(true);
    setPauseHint(ctx.graphicsLost ? CONTEXT_LOST_HINT : hint);
    showScreen("pause-screen");
    return true;
}

export function resumeGame(ctx) {
    const { session } = ctx;
    if (!session.sessionActive || session.transitioning) return;
    // CORR-8: no resume until the restored context has its programs back.
    if (ctx.graphicsLost) return;
    ctx.audio.setPaused(false);
    showScreen("game-screen");
    requestGameLock(ctx);
}

export function abandonRun(ctx) {
    const { session } = ctx;
    if (!session.sessionActive || session.transitioning) return;
    ctx.run.gameOverReason = "Mise byla přerušena. ORION-9 zůstává v karanténě.";
    finishRun(ctx, false);
}

export function handlePointerLock(ctx) {
    const { session } = ctx;
    if (ctx.flags.test) return;
    if (document.pointerLockElement === ctx.canvas) {
        if (session.sessionActive && !session.transitioning) {
            ctx.player.active = true;
            session.gameRunning = true;
            ctx.timer.reset?.();
        }
    } else if (session.sessionActive && !session.transitioning) {
        pauseGame(ctx);
    }
}
