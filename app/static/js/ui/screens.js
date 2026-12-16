// [INT] Screens: switching, briefing, statistics, upgrades, end screens, pause hint
// and the leaderboard tabs (moved from main.js, 05 §1.1).
import { FEATURES, LEVEL_CONFIGS, LEVEL_COUNT, WEAPONS } from "../config.js";
import { loadLeaderboard } from "../api.js";
import { accuracy, formatDuration, formatPercent, UPGRADES } from "../progression.js";
import { TOTAL_SURVIVORS } from "../game/state.js";
import { LEVEL_THREATS_V7 } from "../config/level-threats.js";
import { dismissConfirm } from "./dialog.js";
import { bossLabel, enemyLabel } from "./text.js";

let screenObserver = null;
let currentScreenId = null;

/** Registers the single listener told about every showScreen() (SessionState.screen). */
export function observeScreens(callback) {
    screenObserver = typeof callback === "function" ? callback : null;
}

export function showScreen(screenId) {
    // UI-M1: a question asked over another screen does not survive the change (its answer
    // would act on a screen the player no longer sees); the same screen again keeps it.
    if (screenId !== currentScreenId) dismissConfirm();
    currentScreenId = screenId;
    document.querySelectorAll(".screen").forEach((screen) => screen.classList.add("hidden"));
    const screen = document.getElementById(screenId);
    screen?.classList.remove("hidden");
    document.body.classList.toggle("game-active", screenId === "game-screen");
    // Keyboard users: Enter/Space immediately triggers the screen's primary action.
    screen?.querySelector("[data-autofocus]")?.focus({ preventScroll: true });
    screenObserver?.(screenId);
}

export function setPauseHint(text) {
    const hint = document.getElementById("pause-hint");
    if (hint) hint.textContent = text;
}

export function renderBriefing(ctx, index) {
    const config = LEVEL_CONFIGS[index];
    document.getElementById("briefing-kicker").textContent = ctx.run.mode === "daily"
        ? `DENNÍ MISE · SEKTOR ${config.number}/${LEVEL_COUNT}`
        : `SEKTOR ${config.number}/${LEVEL_COUNT}`;
    document.getElementById("briefing-title").textContent = config.name;
    document.getElementById("briefing-subtitle").textContent = config.subtitle;
    // The AI spawns the population of LEVEL_THREATS_V7 (03 §12.3) with the v7 names.
    const threatTable = LEVEL_THREATS_V7[index] ?? config;
    const threats = [...new Set([
        ...Object.keys(threatTable.enemies || {}),
        ...Object.keys(threatTable.elite || {}),
    ])].map((type) => enemyLabel(type)).filter(Boolean);
    const lines = [
        `Hrozby: ${threats.join(", ") || "neznámé"}${Object.keys(threatTable.elite || {}).length ? " (i elitní)" : ""}`,
        `Boss: ${bossLabel(threatTable.boss ?? config.boss)}`,
    ];
    if (config.weaponPickup) lines.push(`Zbraň v sektoru: ${WEAPONS[config.weaponPickup]?.label}`);
    if (config.airlock) lines.push("Přechodová komora k dispozici");
    if (config.oxygenZone) lines.push("Pozor: modul bez kyslíku");
    const survivors = FEATURES.survivors.countByLevel[index] || 0;
    if (survivors) lines.push(`Přeživší k záchraně: ${survivors}`);
    if (index === LEVEL_COUNT - 1) lines.push("Po pádu Královny: 60 s na útěk");
    const list = document.getElementById("briefing-list");
    list.replaceChildren(...lines.map((line) => {
        const item = document.createElement("li");
        item.textContent = line;
        return item;
    }));
}

export function renderStats(target, stats, extra = []) {
    const rows = [
        ["Čas", formatDuration(stats.seconds)],
        ["Zabití", String(stats.killCount)],
        ["Přesnost", formatPercent(accuracy(stats))],
        ["Utržené poškození", String(Math.round(stats.damageTaken))],
        ["Nejdelší kombo", String(stats.bestCombo)],
        ...extra,
    ];
    const kills = Object.entries(stats.kills).sort((a, b) => b[1] - a[1]);
    if (kills.length) rows.push(["Podle typu", kills.map(([label, count]) => `${label} ${count}`).join(", ")]);
    target.replaceChildren(...rows.flatMap(([term, value]) => {
        const dt = document.createElement("dt");
        dt.textContent = term;
        const dd = document.createElement("dd");
        dd.textContent = value;
        return [dt, dd];
    }));
}

export function renderUpgradeOptions(ctx) {
    ctx.run.selectedUpgrade = null;
    const container = document.getElementById("upgrade-options");
    container.replaceChildren(...Object.entries(UPGRADES).map(([key, upgrade]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-outline upgrade-option";
        button.dataset.upgrade = key;
        button.setAttribute("role", "radio");
        button.setAttribute("aria-checked", "false");
        const title = document.createElement("strong");
        title.textContent = upgrade.label;
        const description = document.createElement("span");
        description.textContent = upgrade.description;
        button.append(title, description);
        button.addEventListener("click", () => {
            ctx.run.selectedUpgrade = key;
            container.querySelectorAll(".upgrade-option").forEach((option) => {
                option.setAttribute("aria-checked", String(option === button));
            });
            document.getElementById("next-level-btn").focus({ preventScroll: true });
        });
        return button;
    }));
}

/** Sector summary screen (the DOM half of session.completeLevel). */
export function renderLevelComplete(ctx, bonus, { explored = null, explorationBonus = 0 } = {}) {
    const { run } = ctx;
    const bonusLine = document.getElementById("level-bonus");
    const bonuses = [];
    if (bonus) bonuses.push(`Bonus za sektor bez zranění: +${bonus}`);
    if (explorationBonus) bonuses.push(`Bonus za průzkum stanice: +${explorationBonus}`);
    bonusLine.textContent = bonuses.join(" · ");
    bonusLine.classList.toggle("hidden", bonuses.length === 0);
    // "Průzkum" row only with the v7 minimap model (02 §16 #4).
    const extra = explored === null
        ? []
        : [["Průzkum", `${formatPercent(explored)}${explorationBonus ? ` · +${explorationBonus}` : ""}`]];
    renderStats(document.getElementById("level-stats"), run.sectorStats, extra);
    renderUpgradeOptions(ctx);
    document.getElementById("level-score").textContent = String(ctx.player.score);
    document.getElementById("level-complete-copy").textContent =
        `${LEVEL_CONFIGS[run.levelIndex].name} je bez biologických cílů.`;
    showScreen("level-complete-screen");
}

/**
 * Game over / victory screen (the DOM half of session.finishRun).
 * @returns {{ statusElement: HTMLElement, retryButton: HTMLElement | null }}
 */
export function renderEndScreen(ctx, victory) {
    const { run } = ctx;
    const screenId = victory ? "victory-screen" : "gameover-screen";
    const scoreElement = document.getElementById(victory ? "victory-score" : "gameover-score");
    const statusElement = document.getElementById(
        victory ? "victory-save-status" : "gameover-save-status",
    );
    scoreElement.textContent = String(ctx.player.score);
    const extra = [
        ["Dosažený sektor", `${run.levelIndex + 1}/${LEVEL_COUNT}`],
        ["Režim", run.mode === "daily" ? "Denní mise" : "Klasická mise"],
    ];
    if (victory) {
        document.getElementById("victory-time-bonus").textContent = String(run.lastTimeBonus);
        document.getElementById("victory-survivors").textContent = `${run.rescuedSurvivors}/${TOTAL_SURVIVORS}`;
        renderStats(document.getElementById("victory-stats"), run.runStats, extra);
    } else {
        document.getElementById("gameover-reason").textContent = run.gameOverReason;
        renderStats(document.getElementById("gameover-stats"), run.runStats, extra);
    }
    showScreen(screenId);
    return {
        statusElement,
        retryButton: document.getElementById(victory ? "victory-save-retry" : "gameover-save-retry"),
    };
}

export function setBoardMode(mode, load = true) {
    document.querySelectorAll("[data-board-mode]").forEach((tab) => {
        tab.setAttribute("aria-selected", String(tab.dataset.boardMode === mode));
    });
    if (load) loadLeaderboard(document.querySelector("[data-board-panel]"), mode);
}
