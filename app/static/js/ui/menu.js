// [INT] Login, menu, leaderboard tabs and all DOM event wiring (moved from
// main.js initUi, 05 §1.1). wireUi = wireMenu + wireGlobalKeys + wireSettings +
// wireLifecycle; the split keeps every listener and its options unchanged.
import { LIGHTING } from "../config.js";
import { installLeaderboardErrorHandling, validatePlayerName } from "../api.js";
import { actionForCode, resetBindings, saveSettings } from "../settings.js";
import { disposeVisuals } from "../visual-utils.js";
import { applyBrightness } from "../game/renderer-host.js";
import { saveRunScore } from "../game/scoring.js";
import {
    abandonRun,
    continueToNextLevel,
    handlePointerLock,
    handlePointerLockError,
    pauseGame,
    prepareRenderer,
    requestGameLock,
    resumeGame,
    startNewGame,
} from "../game/session.js";
import { EVENTS } from "../core/events.js";
import { installDebugOverlay } from "./debug-overlay.js";
import { askConfirm, CONFIRM_TEXT } from "./dialog.js";
import { bindStartError } from "./start-error.js";
import { wireHudEvents } from "./hud-bindings.js";
import { setBoardMode, showScreen } from "./screens.js";
import { applySettings, cancelRebind, closeSettings, handleRebindKey, openSettings } from "./settings-screen.js";

function showLoginError(message) {
    const error = document.getElementById("login-error");
    error.textContent = message;
    error.classList.add("show");
}

/**
 * Validates the name and shows the menu. In production the renderer, the light pool
 * and the session warm-up start right away (01 §6.7), so the shaders compile while
 * the player reads the menu; the start of a run awaits the same promise.
 * @param {object} [ctx] GameContext
 */
export function login(ctx = null) {
    const input = document.getElementById("player-name");
    const name = input.value.normalize("NFC").trim();
    const error = validatePlayerName(name);
    if (error) {
        showLoginError(error);
        input.focus();
        return;
    }
    sessionStorage.setItem("player_name", name);
    document.getElementById("login-error").classList.remove("show");
    showScreen("menu-screen");
    if (ctx && !ctx.flags.test) {
        prepareRenderer(ctx).catch((failure) => console.error("[ORION-9] renderer preparation failed", failure));
    }
}

export function toggleFullscreen(ctx) {
    if (document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
    } else {
        document.documentElement.requestFullscreen?.().catch(() => {
            ctx.hud.showMessage("CELOU OBRAZOVKU PROHLÍŽEČ NEPOVOLIL", 1400);
        });
    }
}

/** Login, menu buttons, end screens, leaderboard tabs, quality and brightness. */
export function wireMenu(ctx) {
    const { session, run } = ctx;
    installLeaderboardErrorHandling();
    const savedName = sessionStorage.getItem("player_name");
    if (savedName) document.getElementById("player-name").value = savedName;
    const qualityToggle = document.getElementById("quality-toggle");
    qualityToggle.textContent = ctx.quality === "high" ? "VYSOKÁ" : "NÍZKÁ";
    ctx.brightness = Math.max(
        LIGHTING.brightness.min,
        Math.min(ctx.brightness, LIGHTING.brightness.max),
    );
    applyBrightness(ctx);

    // UI-M1: both irreversible actions ask in the game's own modal dialog (ui/dialog.js);
    // the game under it stays paused and a cancelled question changes nothing.
    document.getElementById("main-title").addEventListener("click", async () => {
        if (session.sessionActive) {
            // A key capture pending on the settings screen would take the dialog's keys.
            cancelRebind(ctx);
            const leave = await askConfirm({
                ...CONFIRM_TEXT.leave,
                // The title is no focus target: after a cancel the screen's main button gets it.
                opener: null,
                fallbackFocus: () => document.querySelector(".screen:not(.hidden) [data-autofocus]"),
            });
            if (!leave) return;
        }
        window.location.reload();
    });
    document.getElementById("abandon-btn").addEventListener("click", async (event) => {
        const opener = event.currentTarget;
        if (await askConfirm({ ...CONFIRM_TEXT.abandon(ctx.player?.score ?? 0), opener })) abandonRun(ctx);
    });
    document.getElementById("gameover-save-retry").addEventListener("click", () => saveRunScore(ctx));
    document.getElementById("victory-save-retry").addEventListener("click", () => saveRunScore(ctx));
    document.getElementById("mobile-continue").addEventListener("click", () => {
        document.getElementById("mobile-warning").classList.add("hidden");
    });
    document.getElementById("join-btn").addEventListener("click", () => login(ctx));
    document.getElementById("player-name").addEventListener("keydown", (event) => {
        if (event.key === "Enter") login(ctx);
    });
    // CORR-4: a failed start returns to the menu with core's message (EVENTS.startFailed);
    // every new start hides it again. The catch keeps a rejected start off the console
    // as an unhandled rejection (core reports and recovers it).
    const startError = bindStartError(ctx.bus, document.getElementById("start-error"), EVENTS);
    const start = (mode) => {
        startError.hide();
        Promise.resolve(startNewGame(ctx, mode)).catch(() => {});
    };
    document.getElementById("start-btn").addEventListener("click", () => start("classic"));
    document.getElementById("daily-btn").addEventListener("click", () => start("daily"));
    document.getElementById("resume-btn").addEventListener("click", () => resumeGame(ctx));
    document.getElementById("next-level-btn").addEventListener("click", () => continueToNextLevel(ctx));
    document.getElementById("retry-btn").addEventListener("click", () => start(run.mode));
    document.getElementById("victory-retry-btn").addEventListener("click", () => start(run.mode));
    document.querySelectorAll("[data-board-mode]").forEach((tab) => {
        tab.addEventListener("click", () => setBoardMode(tab.dataset.boardMode));
    });
    qualityToggle.addEventListener("click", (event) => {
        ctx.quality = ctx.quality === "high" ? "low" : "high";
        localStorage.setItem("orion_quality", ctx.quality);
        event.currentTarget.textContent = ctx.quality === "high" ? "VYSOKÁ" : "NÍZKÁ";
        // Mid-run (settings opened from pause) a reload would throw the run away.
        if (ctx.renderer && !session.sessionActive) window.location.reload();
    });
    const brightnessSliders = document.querySelectorAll("[data-brightness-slider]");
    brightnessSliders.forEach((slider) => {
        slider.value = String(ctx.brightness);
        slider.addEventListener("input", (event) => {
            ctx.brightness = Number(event.currentTarget.value);
            localStorage.setItem("orion_brightness", String(ctx.brightness));
            brightnessSliders.forEach((other) => { other.value = String(ctx.brightness); });
            applyBrightness(ctx);
        });
    });
    if (!window.matchMedia("(any-pointer: fine)").matches && !ctx.flags.test) {
        document.getElementById("mobile-warning").classList.remove("hidden");
    }
}

/** Mute and fullscreen (buttons and their key actions); debug overlay keys. */
export function wireGlobalKeys(ctx) {
    const { audio, settings } = ctx;
    const muteButtons = document.querySelectorAll("[data-mute-toggle]");
    const syncMute = () => muteButtons.forEach((button) => {
        button.textContent = audio.muted ? "ZVUK VYPNUTÝ" : "ZVUK ZAPNUTÝ";
    });
    const toggleMute = () => {
        audio.setMuted(!audio.muted);
        localStorage.setItem("orion_muted", audio.muted ? "1" : "0");
        syncMute();
    };
    audio.setMuted(localStorage.getItem("orion_muted") === "1");
    syncMute();
    muteButtons.forEach((button) => button.addEventListener("click", toggleMute));
    window.addEventListener("keydown", (event) => {
        if (event.repeat || event.target?.tagName === "INPUT") return;
        const action = actionForCode(settings, event.code);
        if (action === "mute") toggleMute();
        if (action === "fullscreen") toggleFullscreen(ctx);
    });
    document.querySelectorAll("[data-fullscreen-toggle]").forEach((button) => {
        button.addEventListener("click", () => toggleFullscreen(ctx));
    });
    installDebugOverlay(ctx);
}

/** Settings screen (menu + pause), inputs and key rebinding. */
export function wireSettings(ctx) {
    const { settings } = ctx;
    document.getElementById("settings-btn").addEventListener("click", () => openSettings(ctx));
    document.querySelectorAll("[data-open-settings]").forEach((button) => button.addEventListener("click", () => openSettings(ctx)));
    document.getElementById("settings-back-btn").addEventListener("click", () => closeSettings(ctx));
    document.getElementById("reset-bindings-btn").addEventListener("click", () => {
        resetBindings(settings);
        saveSettings(settings);
        applySettings(ctx);
        document.getElementById("rebind-hint").textContent = "Klávesy vráceny na výchozí.";
    });
    document.getElementById("reset-tips-btn").addEventListener("click", () => {
        ctx.tips.reset();
        document.getElementById("rebind-hint").textContent = "Nápovědy se znovu zobrazí.";
    });
    document.querySelectorAll("[data-setting]").forEach((input) => {
        input.addEventListener("input", () => {
            const name = input.dataset.setting;
            settings[name] = input.type === "checkbox" ? input.checked : Number(input.value);
            saveSettings(settings);
            applySettings(ctx);
        });
    });
    // Capture phase: a key being rebound must not also trigger its old action.
    window.addEventListener("keydown", (event) => handleRebindKey(ctx, event), true);
    applySettings(ctx);
}

/** Focus, tab visibility, pointer lock and unload. */
export function wireLifecycle(ctx) {
    const { audio, canvas, session } = ctx;
    // Losing focus (Alt/Cmd+Tab, another window) must not leave keys "held".
    window.addEventListener("blur", () => ctx.player?.releaseInputs());
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            ctx.player?.releaseInputs();
            if (session.gameRunning && !ctx.flags.test) pauseGame(ctx);
            audio.setPaused(true);
        } else if (!(session.sessionActive && !session.gameRunning)) {
            // Back from another tab: resume sound unless the pause screen is up.
            audio.setPaused(false);
        }
    });
    document.addEventListener("pointerlockerror", () => {
        if (!ctx.flags.test) handlePointerLockError(ctx);
    });
    // After a failed/early lock attempt, clicking the game view tries again.
    canvas.addEventListener("click", () => {
        if (!ctx.flags.test && session.sessionActive && !session.gameRunning && !session.transitioning
            && document.pointerLockElement !== canvas) requestGameLock(ctx);
    });
    document.addEventListener("pointerlockchange", () => handlePointerLock(ctx));
    window.addEventListener("beforeunload", () => {
        disposeVisuals();
        ctx.rendering?.dispose();
    }, { once: true });
}

export function wireUi(ctx) {
    wireHudEvents(ctx);
    wireMenu(ctx);
    wireGlobalKeys(ctx);
    wireSettings(ctx);
    wireLifecycle(ctx);
}
