// [INT] SessionState / RunState (05 §1.2, §3.2): defaults of the old main.js
// variables and the derived `phase`.
import { describe, expect, it } from "vitest";
import { FEATURES } from "../../app/static/js/config.js";
import { baseLoadout, emptyStats } from "../../app/static/js/progression.js";
import {
    DEFAULT_GAME_OVER_REASON,
    RunState,
    SESSION_PHASES,
    SessionState,
    TOTAL_SURVIVORS,
} from "../../app/static/js/game/state.js";

function session(fields) {
    return Object.assign(new SessionState(), fields);
}

describe("SessionState", () => {
    it("starts like the old main.js booleans", () => {
        const state = new SessionState();
        expect(state).toMatchObject({
            gameRunning: false,
            sessionActive: false,
            transitioning: false,
            runEnded: false,
            starting: false,
            settingsReturnScreen: "menu-screen",
            captureAction: null,
        });
        expect(state.phase).toBe("menu");
    });

    it("derives every phase from the booleans and the visible screen", () => {
        const cases = [
            [{ screen: "menu-screen" }, "menu"],
            [{ starting: true, transitioning: true, screen: "loading-screen" }, "loading"],
            [{ transitioning: true, screen: "loading-screen" }, "loading"],
            [{ sessionActive: true, screen: "game-screen" }, "awaitingLock"],
            [{ sessionActive: true, gameRunning: true, screen: "game-screen" }, "playing"],
            [{ sessionActive: true, screen: "pause-screen" }, "paused"],
            [{ sessionActive: true, screen: "settings-screen", settingsReturnScreen: "pause-screen" }, "paused"],
            [{ transitioning: true, screen: "level-complete-screen" }, "levelComplete"],
            [{ runEnded: true, transitioning: true, screen: "gameover-screen" }, "ending"],
            [{ runEnded: true, screen: "victory-screen" }, "ended"],
            [{ screen: "settings-screen", settingsReturnScreen: "menu-screen" }, "menu"],
        ];
        for (const [fields, phase] of cases) {
            expect(session(fields).phase, JSON.stringify(fields)).toBe(phase);
            expect(SESSION_PHASES).toContain(phase);
        }
        expect(new Set(cases.map(([, phase]) => phase))).toEqual(new Set(SESSION_PHASES));
    });
});

describe("RunState", () => {
    it("starts like the old main.js run variables", () => {
        const run = new RunState();
        expect(run).toMatchObject({
            mode: "classic",
            token: null,
            daySeed: null,
            levelIndex: 0,
            selectedUpgrade: null,
            lastSavedScoreId: null,
            scoreSubmitted: false,
            scoreSaving: false,
            pendingSave: null,
            rescuedSurvivors: 0,
            gameOverReason: DEFAULT_GAME_OVER_REASON,
            lastTimeBonus: 0,
            selfDestructActive: false,
        });
        expect(run.loadout).toEqual(baseLoadout());
        expect(run.runStats).toEqual(emptyStats());
        expect(run.sectorStats).toEqual(emptyStats());
        expect(new RunState().sectorStats).not.toBe(run.sectorStats);
    });

    it("counts survivors over all sectors", () => {
        expect(TOTAL_SURVIVORS).toBe(FEATURES.survivors.countByLevel.reduce((sum, count) => sum + count, 0));
        expect(TOTAL_SURVIVORS).toBeGreaterThan(0);
    });
});
