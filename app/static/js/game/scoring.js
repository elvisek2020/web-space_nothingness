// [INT] Run token, kills and saving the score (moved from main.js, 05 §1.5).
// Flow that must survive the redesign: POST /api/runs → token; a run with
// score <= 0 is never submitted; failures offer "Zkusit uložit znovu".
// CORR-1: every save is bound to the run that produced it (run.generation). A save that
// finishes after the player started the next run updates only its own record: it never
// marks the new run as saved, never writes into the (shared) end screen elements and
// never refreshes the board with the old id.
import { beginRun, refreshLeaderboards, SAVE_FAILED, submitScore } from "../api.js";
import { showTip } from "../ui/hud-bindings.js";
import { setBoardMode } from "../ui/screens.js";

export const ZERO_SCORE_TEXT = "Bez bodů se záznam do žebříčku neukládá.";
export const SAVING_TEXT = "Odesílám záznam do terminálu…";

export async function registerRun(ctx, mode) {
    const { run } = ctx;
    run.mode = mode === "daily" ? "daily" : "classic";
    const response = await beginRun(run.mode);
    run.token = response?.token || null;
    run.daySeed = response?.seed || null;
    if (run.mode === "daily" && !run.daySeed) {
        // Offline: the daily layout comes from the server; fall back to a local date seed.
        const now = new Date();
        run.daySeed = now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate();
    }
}

export function registerKill(ctx, info) {
    const { combo, hud, player, run } = ctx;
    const multiplier = combo.registerKill(ctx.timer.getElapsed());
    player.addScore(Math.round(info.baseScore * multiplier));
    run.sectorStats.kills[info.label] = (run.sectorStats.kills[info.label] || 0) + 1;
    run.sectorStats.killCount += 1;
    run.sectorStats.bestCombo = Math.max(run.sectorStats.bestCombo, combo.count);
    hud.setCombo(combo.count, multiplier);
    if (combo.count >= 3) showTip(ctx, "combo");
}

/** True while `save` belongs to the run on screen (no newer run has started since). */
export function isCurrentSave(run, save) {
    return Boolean(save) && save.generation === run.generation && run.pendingSave === save;
}

/**
 * Prepares run.pendingSave (a record of the current run generation) for the end screen.
 * @returns {boolean} true when the score should be submitted now
 */
export function preparePendingSave(ctx, { victory, statusElement, retryButton }) {
    const { player, run } = ctx;
    if (player.score <= 0) {
        // Empty runs would only push real results out of the top 10 (the server refuses them too).
        run.pendingSave = null;
        if (statusElement) statusElement.textContent = ZERO_SCORE_TEXT;
        return false;
    }
    run.pendingSave = {
        generation: run.generation,
        payload: {
            name: sessionStorage.getItem("player_name") || "Neznámý člen",
            score: player.score,
            level: run.levelIndex + 1,
            victory: Boolean(victory),
            token: run.token,
        },
        mode: run.mode,
        statusElement,
        retryButton,
        saving: false,
        submitted: false,
        savedId: null,
    };
    return true;
}

/**
 * Sends a save record (default: the current run's). After the await only the record is
 * written unconditionally; run state, the end screen and the boards only while the
 * record still belongs to the run on screen.
 * @param {object} ctx GameContext
 * @param {object|null} [save] record from preparePendingSave
 */
export async function saveRunScore(ctx, save = ctx.run.pendingSave) {
    const { run } = ctx;
    if (!save || save.saving || save.submitted) return;
    const { payload, statusElement, retryButton } = save;
    save.saving = true;
    if (isCurrentSave(run, save)) {
        retryButton?.classList.add("hidden");
        if (statusElement) statusElement.textContent = SAVING_TEXT;
    }
    try {
        const saved = await submitScore(payload);
        save.submitted = true;
        save.savedId = Number.isInteger(saved?.id) ? saved.id : null;
        if (!isCurrentSave(run, save)) return;
        run.lastSavedScoreId = save.savedId;
        if (statusElement) {
            statusElement.textContent = saved?.rank
                ? `Záznam byl bezpečně uložen · ${saved.rank}. místo v žebříčku${save.mode === "daily" ? " denní mise" : ""}.`
                : "Záznam byl bezpečně uložen.";
        }
        setBoardMode(save.mode, false);
        refreshLeaderboards(save.mode, run.lastSavedScoreId);
    } catch (error) {
        if (!isCurrentSave(run, save)) return;
        if (statusElement) {
            statusElement.textContent = error instanceof Error && error.message ? error.message : SAVE_FAILED;
        }
        if (error?.retryable !== false) retryButton?.classList.remove("hidden");
    } finally {
        save.saving = false;
    }
}
