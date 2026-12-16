// [INT] Session and run state (05 §1.2, §3.2). The booleans keep the exact
// meaning they had as `let` variables in main.js; `phase` is only derived from
// them for the test API and debugging, it never drives the game.
import { FEATURES } from "../config.js";
import { baseLoadout, emptyStats } from "../progression.js";

export const DEFAULT_GAME_OVER_REASON = "ORION-9 zůstává v karanténě.";

/** Survivors over all sectors (end screen and HUD counter). */
export const TOTAL_SURVIVORS = FEATURES.survivors.countByLevel.reduce((sum, count) => sum + count, 0);

export const SESSION_PHASES = Object.freeze([
    "menu",
    "loading",
    "awaitingLock",
    "playing",
    "paused",
    "levelComplete",
    "ending",
    "ended",
]);

export class SessionState {
    constructor() {
        this.gameRunning = false;
        this.sessionActive = false;
        this.transitioning = false;
        this.runEnded = false;
        this.starting = false;
        this.settingsReturnScreen = "menu-screen";
        this.captureAction = null;
        /** Id of the visible `.screen`; ui/screens.js#showScreen keeps it current. */
        this.screen = "login-screen";
    }

    /** @returns {"menu"|"loading"|"awaitingLock"|"playing"|"paused"|"levelComplete"|"ending"|"ended"} */
    get phase() {
        if (this.runEnded) return this.transitioning ? "ending" : "ended";
        // Settings opened from another screen count as that screen.
        const screen = this.screen === "settings-screen" ? this.settingsReturnScreen : this.screen;
        if (screen === "level-complete-screen") return "levelComplete";
        if (this.transitioning || this.starting) return "loading";
        if (!this.sessionActive) return "menu";
        if (this.gameRunning) return "playing";
        // Game view without pointer lock yet (after loading or "Pokračovat").
        return screen === "game-screen" ? "awaitingLock" : "paused";
    }
}

export class RunState {
    constructor() {
        this.mode = "classic";
        this.token = null;
        this.daySeed = null;
        this.levelIndex = 0;
        this.loadout = baseLoadout();
        this.runStats = emptyStats();
        this.sectorStats = emptyStats();
        this.selectedUpgrade = null;
        /**
         * Bumped at the very start of every new run (CORR-1): a score save that finishes
         * after "Hrát znovu" belongs to the old generation and never touches the new run.
         */
        this.generation = 0;
        this.lastSavedScoreId = null;
        /**
         * Save of the finished run (game/scoring.js#preparePendingSave):
         * { generation, payload, statusElement, retryButton, saving, submitted, savedId }.
         * The record, not the run, carries the saving state, so an older save in flight
         * keeps writing into its own record only.
         */
        this.pendingSave = null;
        this.rescuedSurvivors = 0;
        this.gameOverReason = DEFAULT_GAME_OVER_REASON;
        this.lastTimeBonus = 0;
        this.selfDestructActive = false;
    }

    /** The current run's score is being sent (derived from its save record). */
    get scoreSaving() {
        return Boolean(this.pendingSave?.saving);
    }

    /** The current run's score is stored (derived from its save record). */
    get scoreSubmitted() {
        return Boolean(this.pendingSave?.submitted);
    }
}
