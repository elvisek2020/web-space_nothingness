// [INT] Session flow regressions of the v7 review: a score save racing "Hrát znovu"
// (CORR-1) and a start that fails (CORR-4). DOM, network and the renderer are mocked; the
// real session.js, scoring.js and state.js run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../app/static/js/ui/screens.js", () => ({
    observeScreens: vi.fn(),
    showScreen: vi.fn(),
    setPauseHint: vi.fn(),
    renderBriefing: vi.fn(),
    renderStats: vi.fn(),
    renderUpgradeOptions: vi.fn(),
    renderLevelComplete: vi.fn(),
    renderEndScreen: vi.fn(),
    setBoardMode: vi.fn(),
}));
vi.mock("../../app/static/js/api.js", async (importOriginal) => ({
    ...(await importOriginal()),
    beginRun: vi.fn(),
    submitScore: vi.fn(),
    refreshLeaderboards: vi.fn(),
}));
vi.mock("../../app/static/js/game/renderer-host.js", () => ({
    initRenderer: vi.fn(),
    applyBrightness: vi.fn(),
    resizeRenderer: vi.fn(),
}));
vi.mock("../../app/static/js/game/level-runtime.js", () => ({
    createLevelRuntime: vi.fn(() => ({ lighting: null })),
    disposeLevelRuntime: vi.fn(),
    createLevelSystems: vi.fn(() => []),
}));

const api = await import("../../app/static/js/api.js");
const screens = await import("../../app/static/js/ui/screens.js");
const rendererHost = await import("../../app/static/js/game/renderer-host.js");
const levelRuntime = await import("../../app/static/js/game/level-runtime.js");
const { EVENTS, EventBus } = await import("../../app/static/js/core/events.js");
const { RunState, SessionState } = await import("../../app/static/js/game/state.js");
const { SAVING_TEXT, ZERO_SCORE_TEXT } = await import("../../app/static/js/game/scoring.js");
const session = await import("../../app/static/js/game/session.js");

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function endScreen() {
    const statusElement = { textContent: "Odesílám záznam do terminálu…" };
    const hidden = new Set(["hidden"]);
    const retryButton = {
        classList: {
            add: (name) => hidden.add(name),
            remove: (name) => hidden.delete(name),
            contains: (name) => hidden.has(name),
        },
    };
    return { statusElement, retryButton };
}

function makeContext() {
    const bus = new EventBus({ rethrow: true });
    const ctx = {
        flags: { test: true, debug: false },
        bus,
        audio: { setPaused: vi.fn(), unlock: vi.fn(async () => {}) },
        streamsReady: Promise.resolve([]),
        providers: { prewarm: Object.assign(vi.fn(async () => null), { ensureSessionWarm: vi.fn(async () => null) }) },
        loop: {},
        canvas: { id: "game-canvas" },
        renderer: null,
        session: new SessionState(),
        run: new RunState(),
        player: {
            score: 0,
            active: false,
            releaseInputs: vi.fn(),
            addScore(amount) {
                this.score += amount;
            },
        },
        rendererReady: null,
    };
    return ctx;
}

let screen;

beforeEach(() => {
    vi.stubGlobal("sessionStorage", { getItem: () => "Ripley" });
    vi.stubGlobal("document", { pointerLockElement: null, exitPointerLock: vi.fn() });
    screen = endScreen();
    screens.renderEndScreen.mockImplementation(() => screen);
    api.beginRun.mockImplementation(async () => ({ token: "token", seed: null }));
    rendererHost.initRenderer.mockImplementation(() => {});
    levelRuntime.createLevelRuntime.mockImplementation(() => ({ lighting: null }));
});

afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

/** Ends the current run with `score` points (what forceGameOver does in E2E). */
function endRun(ctx, score) {
    ctx.player.score = score;
    ctx.session.sessionActive = true;
    return session.finishRun(ctx, false);
}

describe("score save vs. \"Hrát znovu\" (CORR-1)", () => {
    it("a save of run 1 that finishes during run 2 never marks run 2 as saved; both scores are posted", async () => {
        const ctx = makeContext();
        await session.startNewGame(ctx, "classic");
        const firstPost = deferred();
        api.submitScore.mockImplementationOnce(() => firstPost.promise);
        api.submitScore.mockImplementationOnce(async () => ({ id: 2, rank: 1 }));

        const firstEnd = endRun(ctx, 500);
        expect(api.submitScore).toHaveBeenCalledTimes(1);
        expect(screen.statusElement.textContent).toBe(SAVING_TEXT);

        // "Hrát znovu" (autofocus + Enter) while the first POST is still in flight; the new
        // run waits for its token, so the session is loading when the old save lands.
        const token = deferred();
        api.beginRun.mockImplementationOnce(() => token.promise);
        const restart = session.startNewGame(ctx, "classic");
        await Promise.resolve();
        expect(ctx.run.generation).toBe(2);
        firstPost.resolve({ id: 1, rank: 1 });
        await firstEnd;
        expect(ctx.session.transitioning).toBe(true); // the old finishRun left the loading run alone
        expect(ctx.run.scoreSubmitted).toBe(false);
        expect(ctx.run.lastSavedScoreId).toBeNull();
        expect(api.refreshLeaderboards).not.toHaveBeenCalled();
        token.resolve({ token: "token-2", seed: null });
        await expect(restart).resolves.toBe(true);
        expect(ctx.session.phase === "loading").toBe(false);
        expect(ctx.session.gameRunning).toBe(true);

        // Run 2 ends: its score is posted and the end screen shows run 2's result.
        screen.statusElement.textContent = "Záznam byl bezpečně uložen · 1. místo v žebříčku."; // left over from run 1
        await endRun(ctx, 700);
        expect(api.submitScore.mock.calls.map(([payload]) => payload.score)).toEqual([500, 700]);
        expect(api.submitScore.mock.calls[1][0].token).toBe("token-2");
        expect(ctx.run.scoreSubmitted).toBe(true);
        expect(ctx.run.lastSavedScoreId).toBe(2);
        expect(api.refreshLeaderboards).toHaveBeenCalledWith("classic", 2);
        expect(ctx.session.transitioning).toBe(false);
    });

    it("run 2 ending while run 1 is still saving is posted too (no shared scoreSaving)", async () => {
        const ctx = makeContext();
        await session.startNewGame(ctx, "classic");
        const firstPost = deferred();
        api.submitScore.mockImplementationOnce(() => firstPost.promise);
        api.submitScore.mockImplementationOnce(async () => ({ id: 22, rank: 2 }));
        const firstEnd = endRun(ctx, 500);
        await session.startNewGame(ctx, "classic");
        await endRun(ctx, 700);
        expect(api.submitScore).toHaveBeenCalledTimes(2);
        expect(screen.statusElement.textContent).toBe("Záznam byl bezpečně uložen · 2. místo v žebříčku.");
        // the late answer of run 1 must not overwrite run 2's status line
        firstPost.resolve({ id: 11, rank: 1 });
        await firstEnd;
        expect(screen.statusElement.textContent).toBe("Záznam byl bezpečně uložen · 2. místo v žebříčku.");
        expect(ctx.run.lastSavedScoreId).toBe(22);
    });

    it("a failed save of run 1 shows no error and no retry button on run 2's end screen", async () => {
        const ctx = makeContext();
        await session.startNewGame(ctx, "classic");
        const firstPost = deferred();
        api.submitScore.mockImplementationOnce(() => firstPost.promise);
        const firstEnd = endRun(ctx, 500);
        await session.startNewGame(ctx, "classic");
        api.submitScore.mockImplementationOnce(() => new Promise(() => {})); // run 2 still sending
        endRun(ctx, 700);
        firstPost.reject(Object.assign(new Error("Spojení selhalo."), { retryable: true }));
        await firstEnd;
        expect(screen.statusElement.textContent).toBe(SAVING_TEXT);
        expect(screen.retryButton.classList.contains("hidden")).toBe(true);
    });

    it("never submits a run without points and clears the previous status first", async () => {
        const ctx = makeContext();
        await session.startNewGame(ctx, "classic");
        await endRun(ctx, 0);
        expect(api.submitScore).not.toHaveBeenCalled();
        expect(screen.statusElement.textContent).toBe(ZERO_SCORE_TEXT);
        expect(ctx.run.pendingSave).toBeNull();
        expect(ctx.session.transitioning).toBe(false);
    });

    it("the retry button resends only the current run's record", async () => {
        const ctx = makeContext();
        await session.startNewGame(ctx, "classic");
        api.submitScore.mockImplementationOnce(async () => {
            throw Object.assign(new Error("Spojení s terminálem selhalo."), { retryable: true });
        });
        await endRun(ctx, 300);
        expect(screen.retryButton.classList.contains("hidden")).toBe(false);
        api.submitScore.mockImplementationOnce(async () => ({ id: 5, rank: 4 }));
        const { saveRunScore } = await import("../../app/static/js/game/scoring.js");
        await saveRunScore(ctx);
        expect(api.submitScore).toHaveBeenCalledTimes(2);
        expect(screen.statusElement.textContent).toBe("Záznam byl bezpečně uložen · 4. místo v žebříčku.");
        await saveRunScore(ctx); // already stored: no third request
        expect(api.submitScore).toHaveBeenCalledTimes(2);
    });
});

describe("failed start (CORR-4)", () => {
    it("without WebGL the session returns to rest, rendererReady is cleared and startFailed is emitted", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const ctx = makeContext();
        const failures = [];
        ctx.bus.on(EVENTS.startFailed, (payload) => failures.push(payload));
        rendererHost.initRenderer.mockImplementationOnce(() => {
            throw new Error("THREE.WebGLRenderer: Error creating WebGL context.");
        });
        await expect(session.startNewGame(ctx, "classic")).resolves.toBe(false);
        expect(ctx.session).toMatchObject({ starting: false, transitioning: false, sessionActive: false, gameRunning: false });
        expect(ctx.rendererReady).toBeNull();
        expect(screens.showScreen).toHaveBeenLastCalledWith("menu-screen");
        expect(failures).toEqual([{ kind: "webgl", message: session.START_FAILURE_MESSAGES.webgl }]);
        expect(failures[0].message).toContain("WebGL");
        expect(api.beginRun).not.toHaveBeenCalled();
        // the next click tries again and starts the run
        await expect(session.startNewGame(ctx, "classic")).resolves.toBe(true);
        expect(rendererHost.initRenderer).toHaveBeenCalledTimes(2);
        expect(ctx.session.gameRunning).toBe(true);
        expect(error).toHaveBeenCalled();
    });

    it("a sector that cannot be built reports kind load and leaves the menu usable", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const ctx = makeContext();
        const failures = [];
        ctx.bus.on(EVENTS.startFailed, (payload) => failures.push(payload));
        levelRuntime.createLevelRuntime.mockImplementationOnce(() => {
            throw new Error("world contract violated");
        });
        await expect(session.startNewGame(ctx, "classic")).resolves.toBe(false);
        expect(failures).toEqual([{ kind: "load", message: "Sektor se nepodařilo připravit. Zkus to prosím znovu." }]);
        expect(ctx.session.transitioning).toBe(false);
        expect(ctx.rendererReady).not.toBeNull(); // the renderer itself is fine and stays
        await expect(session.startNewGame(ctx, "classic")).resolves.toBe(true);
    });

    it("an offline start (no token) still starts the run", async () => {
        const ctx = makeContext();
        api.beginRun.mockImplementationOnce(async () => null);
        await expect(session.startNewGame(ctx, "daily")).resolves.toBe(true);
        expect(ctx.run.token).toBeNull();
        expect(ctx.run.daySeed).toBeGreaterThan(20000000);
    });

    it("settleWithin: a stuck bake or prewarm times out with a warning, a rejection only warns", async () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const stuck = session.settleWithin(new Promise(() => {}), session.LOADING_TIMEOUTS.lightingMs, "lighting bake");
        await vi.advanceTimersByTimeAsync(session.LOADING_TIMEOUTS.lightingMs);
        await expect(stuck).resolves.toEqual({ value: null, timedOut: true, failed: false });
        await expect(session.settleWithin(Promise.reject(new Error("x")), 10, "prewarm")).resolves
            .toEqual({ value: null, timedOut: false, failed: true });
        await expect(session.settleWithin(Promise.resolve(7), 10, "prewarm")).resolves
            .toEqual({ value: 7, timedOut: false, failed: false });
        await expect(session.settleWithin(undefined, 10, "lighting")).resolves
            .toEqual({ value: undefined, timedOut: false, failed: false });
        expect(warn).toHaveBeenCalledTimes(2);
        expect(session.LOADING_TIMEOUTS).toEqual({ lightingMs: 20_000, prewarmMs: 30_000 });
    });

    it("pause keeps the lost-context text and resume waits for the restore (CORR-8)", async () => {
        const ctx = makeContext();
        await session.startNewGame(ctx, "classic");
        ctx.graphicsLost = true;
        expect(session.pauseGame(ctx)).toBe(true);
        expect(screens.setPauseHint).toHaveBeenLastCalledWith(session.CONTEXT_LOST_HINT);
        screens.showScreen.mockClear();
        session.resumeGame(ctx);
        expect(screens.showScreen).not.toHaveBeenCalled();
        ctx.graphicsLost = false;
        session.resumeGame(ctx);
        expect(screens.showScreen).toHaveBeenCalledWith("game-screen");
    });
});
