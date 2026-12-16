import { expect, test } from "@playwright/test";
import { openTestGame } from "./helpers.js";

test("production page does not expose test API", async ({ page }) => {
    await page.goto("/");
    expect(await page.evaluate(() => "__game" in window)).toBe(false);
    // Without a stored choice the quality follows the GPU tier (SwiftShader: low), so the
    // toggle is checked against its own starting value.
    const initial = await page.locator("#quality-toggle").textContent();
    await page.evaluate(() => {
        const brightness = document.getElementById("brightness-slider");
        brightness.value = "135";
        brightness.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("quality-toggle").click();
    });
    await page.reload();
    expect(await page.locator("#brightness-slider").inputValue()).toBe("135");
    await expect(page.locator("#quality-toggle")).toHaveText(initial === "NÍZKÁ" ? "VYSOKÁ" : "NÍZKÁ");
});

test("forceGameOver stores score in isolated leaderboard", async ({ page, request }) => {
    await openTestGame(page);
    await page.evaluate(() => window.__game.forceGameOver(150));
    await expect(page.locator("#gameover-screen")).toBeVisible();
    const response = await request.get("/partials/leaderboard");
    expect(response.ok()).toBe(true);
    expect(await response.text()).toContain("E2E Posádka");
});

test("security headers and CSP allow the full game without violations", async ({ page }) => {
    test.setTimeout(90_000);
    const violations = [];
    const consoleErrors = [];
    await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
            window.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
        });
    });
    page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));

    // High quality: the composer path with every post addon (SwiftShader alone would start on low).
    await page.addInitScript(() => localStorage.setItem("orion_quality", "high"));
    const response = await page.goto("/?debug=1");
    const headers = response.headers();
    expect(headers["content-security-policy"]).toContain("script-src 'self' 'nonce-");
    expect(headers["content-security-policy"]).not.toContain("unsafe-inline");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["x-content-type-options"]).toBe("nosniff");

    // HTMX leaderboard swap must work under CSP.
    await page.locator("#player-name").fill("CSP QA");
    await page.locator("#join-btn").click();
    await expect(page.locator("#menu-screen [data-leaderboard]")).not.toContainText("Načítám", { timeout: 10_000 });

    // Full renderer (composer, SSAO, addons via importmap) must load under CSP.
    await page.locator("#start-btn").click();
    await expect(page.locator("#render-stats")).toContainText("COMPOSER", { timeout: 25_000 });

    // Score submission (fetch to same origin) must pass connect-src.
    const saved = await page.evaluate(async () => {
        const run = await fetch("/api/runs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode: "classic" }),
        }).then((response) => response.json());
        const result = await fetch("/api/scores", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "CSP QA", score: 1, level: 1, token: run.token }),
        });
        return result.status;
    });
    expect(saved).toBe(201);

    violations.push(...(await page.evaluate(() => window.__cspViolations)));
    expect(violations).toEqual([]);
    expect(consoleErrors.filter((text) => /Content Security Policy|Refused to/i.test(text))).toEqual([]);
});

test("game page cannot be framed by another origin", async ({ page }) => {
    const response = await page.goto("/");
    const csp = response.headers()["content-security-policy"];
    expect(csp).toContain("frame-ancestors 'none'");
    const health = await page.request.get("/health");
    expect(health.ok()).toBe(true);
    expect((await health.json()).status).toBe("ok");
    const docs = await page.request.get("/api/docs");
    expect(docs.status()).toBe(404);
});

test("game-over and victory leaderboard panels refresh after saving", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => sessionStorage.setItem("player_name", "Panel QA"));
    await page.evaluate(() => window.__game.forceGameOver(240));
    await expect(page.locator("#gameover-screen")).toBeVisible();
    // Regression: htmx queued all refreshes on <body> and dropped the middle panel.
    for (const id of ["#menu-screen", "#gameover-screen", "#victory-screen"]) {
        await expect(page.locator(`${id} [data-leaderboard]`)).toContainText("Panel QA");
    }
});

test("leaderboard shows an error instead of loading forever", async ({ page }) => {
    await page.route("**/partials/leaderboard**", (route) => route.fulfill({ status: 500, body: "boom" }));
    await page.goto("/");
    await expect(page.locator("#menu-screen [data-leaderboard]")).toContainText("nepodařilo načíst");
});

test("menu fits low laptop screens without clipping under the title", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/");
    await page.locator("#player-name").fill("Layout QA");
    await page.locator("#join-btn").click();
    const box = await page.evaluate(() => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        return { header: rect(".app-header").bottom, card: rect("#menu-screen .game-card").top, start: rect("#start-btn").bottom };
    });
    expect(box.card).toBeGreaterThanOrEqual(box.header);
    expect(box.start).toBeLessThanOrEqual(720);
});

test("empty run is not written to the leaderboard", async ({ page, request }) => {
    await openTestGame(page);
    await page.evaluate(() => sessionStorage.setItem("player_name", "Nula QA"));
    await page.evaluate(() => window.__game.forceGameOver(0));
    await expect(page.locator("#gameover-save-status")).toContainText("neukládá");
    expect(await (await request.get("/partials/leaderboard")).text()).not.toContain("Nula QA");
});

test("failed score save offers retry with a Czech message", async ({ page }) => {
    await openTestGame(page);
    let attempts = 0;
    await page.route("**/api/scores", (route) => {
        attempts += 1;
        if (attempts === 1) return route.abort("failed");
        return route.continue();
    });
    await page.evaluate(() => sessionStorage.setItem("player_name", "Retry QA"));
    await page.evaluate(() => window.__game.forceGameOver(90));
    await expect(page.locator("#gameover-save-status")).toContainText("Spojení s terminálem selhalo");
    await expect(page.locator("#gameover-save-retry")).toBeVisible();
    await page.locator("#gameover-save-retry").click();
    await expect(page.locator("#gameover-save-status")).toContainText("bezpečně uložen");
    await expect(page.locator("#gameover-save-retry")).toBeHidden();
    await expect(page.locator("#gameover-screen [data-leaderboard]")).toContainText("Retry QA");
});

test("login rejects invisible characters before the run starts", async ({ page }) => {
    await page.goto("/");
    await page.locator("#player-name").fill("Rip\u200bley");
    await page.locator("#join-btn").click();
    await expect(page.locator("#login-error")).toContainText("nepovolené");
    await expect(page.locator("#menu-screen")).toBeHidden();
});

test("pause and end screens focus their primary action", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => window.__game.forceGameOver(10));
    await expect(page.locator("#retry-btn")).toBeFocused();
});

test("settings: key rebinding, look options and persistence", async ({ page }) => {
    await page.goto("/");
    await page.locator("#player-name").fill("Settings QA");
    await page.locator("#join-btn").click();
    await page.locator("#settings-btn").click();
    await expect(page.locator("#settings-screen")).toBeVisible();
    await page.locator('[data-action="interact"]').click();
    await page.keyboard.press("KeyG");
    await expect(page.locator('[data-action="interact"]')).toContainText("G");
    await page.locator("#fov-slider").fill("90");
    await page.locator("#invert-y").check();
    await page.locator("#settings-back-btn").click();
    await expect(page.locator("#menu-screen")).toBeVisible();
    await expect(page.locator('[data-binding="interact"]')).toHaveText("G");

    await page.reload();
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("orion_settings")));
    expect(stored.bindings.interact[0]).toBe("KeyG");
    expect(stored.fov).toBe(90);
    expect(stored.invertY).toBe(true);
    await expect(page.locator('[data-binding="interact"]')).toHaveText("G");
});

test("saved score is highlighted with its rank", async ({ page }) => {
    await openTestGame(page);
    await page.evaluate(() => sessionStorage.setItem("player_name", "Rank QA"));
    await page.evaluate(() => window.__game.forceGameOver(321));
    await expect(page.locator("#gameover-save-status")).toContainText("místo v žebříčku");
    await expect(page.locator("#gameover-screen tr.is-highlight")).toContainText("Rank QA");
    await expect(page.locator("#gameover-stats")).toContainText("Dosažený sektor");
});

test("daily mission registers a daily run and shows the daily briefing", async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto("/");
    await page.locator("#player-name").fill("Daily QA");
    await page.locator("#join-btn").click();
    const runRequest = page.waitForRequest((request) => request.url().endsWith("/api/runs"));
    await page.locator("#daily-btn").click();
    const body = JSON.parse((await runRequest).postData());
    expect(body.mode).toBe("daily");
    await expect(page.locator("#briefing-kicker")).toContainText("DENNÍ MISE");
    await expect(page.locator("#briefing-list")).toContainText("Boss:");
});

test("leaderboard tabs switch between overall and daily boards", async ({ page }) => {
    await page.goto("/");
    await page.locator("#player-name").fill("Tabs QA");
    await page.locator("#join-btn").click();
    const dailyLoad = page.waitForResponse((response) => response.url().includes("mode=daily"));
    await page.locator('[data-board-mode="daily"]').click();
    await dailyLoad;
    await expect(page.locator('[data-board-mode="daily"]')).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#menu-screen [data-leaderboard]")).toContainText("Denní mise");
});

test("unknown page shows a Czech error page", async ({ page }) => {
    const response = await page.goto("/neexistujici-sektor");
    expect(response.status()).toBe(404);
    await expect(page.locator("body")).toContainText("Tahle část stanice neexistuje");
    await expect(page.locator("a[href='/']")).toBeVisible();
});

// ---------------------------------------------------------------- UI-M1: modal confirmation dialog

const CONFIRM = {
    dialog: "#confirm-dialog",
    title: "#confirm-dialog-title",
    text: "#confirm-dialog-text",
    cancel: "#confirm-dialog-cancel",
    accept: "#confirm-dialog-accept",
};

/** Records native confirm / alert / prompt windows (there must be none) and dismisses them. */
function watchNativeDialogs(page) {
    const seen = [];
    page.on("dialog", async (dialog) => {
        seen.push(`${dialog.type()}: ${dialog.message()}`);
        await dialog.dismiss();
    });
    return seen;
}

/** Test game on the pause screen (test mode has no pointer lock: pauseForTest shows it). */
async function openPausedGame(page, { score = 0, name = null } = {}) {
    await openTestGame(page);
    if (name) await page.evaluate((value) => sessionStorage.setItem("player_name", value), name);
    if (score) await page.evaluate((value) => window.__game.registerKillForTest(value), score);
    expect(await page.evaluate(() => window.__game.pauseForTest())).toBe(true);
    await expect(page.locator("#pause-screen")).toBeVisible();
    await expect(page.locator(CONFIRM.dialog)).toBeHidden();
}

test("UI-M1 giving up asks in the game's modal dialog: cancel keeps the mission, confirm saves the score", async ({ page, request }) => {
    test.setTimeout(60_000);
    const nativeDialogs = watchNativeDialogs(page);
    await openPausedGame(page, { score: 300, name: "Dialog QA" });
    const score = await page.evaluate(() => window.__game.getState().score);
    expect(score).toBeGreaterThan(0);
    const dialog = page.locator(CONFIRM.dialog);

    await page.locator("#abandon-btn").click();
    await expect(dialog).toBeVisible();
    // Modal for real: top layer, labelled alert dialog, the safe answer has the focus.
    expect(await dialog.evaluate((element) => element.open && element.matches(":modal"))).toBe(true);
    await expect(dialog).toHaveAttribute("role", "alertdialog");
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await expect(dialog).toHaveAccessibleName("Vzdát misi?");
    await expect(page.locator(CONFIRM.title)).toHaveText("Vzdát misi?");
    await expect(page.locator(CONFIRM.text)).toContainText(`Dosažené skóre ${score} se uloží do žebříčku.`);
    await expect(page.locator(CONFIRM.cancel)).toHaveText("Zůstat v misi");
    await expect(page.locator(CONFIRM.accept)).toHaveText("Vzdát misi");
    await expect(page.locator(CONFIRM.cancel)).toBeFocused();

    // The page under the dialog is inert: no focus, and a real click on "Pokračovat" does nothing.
    const under = await page.evaluate(() => {
        const resume = document.getElementById("resume-btn");
        resume.focus();
        const rect = resume.getBoundingClientRect();
        return { focused: document.activeElement === resume, x: rect.x + 8, y: rect.y + 6 };
    });
    expect(under.focused).toBe(false);
    await page.mouse.click(under.x, under.y);
    await expect(dialog).toBeVisible();
    await expect(page.locator("#pause-screen")).toBeVisible();

    // No key of the game passes the dialog: movement, weapon, interact, flashlight, map, mute, fullscreen.
    const muteLabel = await page.locator("#pause-screen [data-mute-toggle]").textContent();
    for (const key of ["KeyW", "KeyA", "KeyS", "KeyD", "Digit2", "KeyE", "KeyQ", "KeyN", "KeyM", "KeyF"]) {
        await page.keyboard.down(key);
        expect(await page.evaluate(() => window.__game.getInputDebug().keys), key).toEqual([]);
        await page.keyboard.up(key);
    }
    await expect(page.locator("#pause-screen [data-mute-toggle]")).toHaveText(muteLabel);
    await expect(page.locator("#map-overlay")).toBeHidden();
    expect(await page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
    await expect(dialog).toBeVisible();

    // Focus trap: Tab and Shift+Tab cycle over the two buttons only.
    const focusTrail = [];
    for (const key of ["Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
        await page.keyboard.press(key);
        focusTrail.push(await page.evaluate(() => document.activeElement?.id ?? null));
    }
    expect(focusTrail).toEqual([
        "confirm-dialog-accept", "confirm-dialog-cancel", "confirm-dialog-accept",
        "confirm-dialog-cancel", "confirm-dialog-accept", "confirm-dialog-cancel",
    ]);

    // Esc cancels the question only: the pause stays, the mission is not over, focus returns.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#pause-screen")).toBeVisible();
    await expect(page.locator("#abandon-btn")).toBeFocused();
    expect(await page.evaluate(() => window.__game.getState().active)).toBe(false);

    // Opened with the keyboard, Enter activates the focused (cancel) button.
    await page.locator("#abandon-btn").press("Enter");
    await expect(dialog).toBeVisible();
    await expect(page.locator(CONFIRM.cancel)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#pause-screen")).toBeVisible();
    await expect(page.locator("#gameover-screen")).toBeHidden();

    // The cancelled question changed nothing: the mission goes on with its score.
    await page.locator("#resume-btn").click();
    await expect(page.locator("#game-screen")).toBeVisible();
    expect(await page.evaluate(() => window.__game.getState())).toMatchObject({ active: true, score });

    // Confirmed: the mission ends and the score is saved to the leaderboard.
    expect(await page.evaluate(() => window.__game.pauseForTest())).toBe(true);
    await page.locator("#abandon-btn").click();
    await expect(dialog).toBeVisible();
    // The confirming button arms 350 ms after opening (a double click must not confirm).
    await page.waitForTimeout(400);
    await page.locator(CONFIRM.accept).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator("#gameover-screen")).toBeVisible();
    await expect(page.locator("#gameover-reason")).toContainText("Mise byla přerušena");
    await expect(page.locator("#gameover-score")).toHaveText(String(score));
    await expect(page.locator("#gameover-save-status")).toContainText("místo v žebříčku");
    await expect(page.locator("#retry-btn")).toBeFocused();
    expect(await (await request.get("/partials/leaderboard")).text()).toContain("Dialog QA");
    expect(nativeDialogs).toEqual([]);
});

test("UI-M1 leaving a running mission asks in the dialog; without a mission the title reloads at once", async ({ page }) => {
    test.setTimeout(60_000);
    const nativeDialogs = watchNativeDialogs(page);
    await openPausedGame(page);
    const dialog = page.locator(CONFIRM.dialog);
    await page.evaluate(() => { window.__pageKept = true; });

    await page.locator("#main-title").click();
    await expect(dialog).toBeVisible();
    await expect(page.locator(CONFIRM.title)).toHaveText("Opustit rozehranou misi?");
    await expect(page.locator(CONFIRM.text)).toContainText("Skóre se neuloží.");
    await expect(page.locator(CONFIRM.cancel)).toHaveText("Zůstat v misi");
    await expect(page.locator(CONFIRM.accept)).toHaveText("Opustit misi");
    await expect(page.locator(CONFIRM.cancel)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#pause-screen")).toBeVisible();
    expect(await page.evaluate(() => window.__pageKept)).toBe(true);
    // The title is no focus target: the screen's main button takes the focus back.
    await expect(page.locator("#resume-btn")).toBeFocused();

    // Over the settings screen with a key capture pending: the dialog's Esc is not eaten
    // as the "new key" and the binding stays.
    await page.locator("#pause-screen [data-open-settings]").click();
    await expect(page.locator("#settings-screen")).toBeVisible();
    await page.locator('[data-action="interact"]').click();
    await expect(page.locator('[data-action="interact"]')).toHaveText("Stiskni klávesu…");
    await page.locator("#main-title").click();
    await expect(dialog).toBeVisible();
    await expect(page.locator("#rebind-hint")).toHaveText("Změna zrušena.");
    await page.keyboard.press("KeyG");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#settings-screen")).toBeVisible();
    await expect(page.locator('[data-action="interact"]')).toHaveText("E");
    await expect(page.locator("#settings-back-btn")).toBeFocused();
    expect(await page.evaluate(() => window.__pageKept)).toBe(true);

    // Confirmed: the page reloads.
    await page.locator("#main-title").click();
    await expect(dialog).toBeVisible();
    await page.waitForTimeout(400);
    await Promise.all([page.waitForEvent("load"), page.locator(CONFIRM.accept).click()]);
    expect(await page.evaluate(() => window.__pageKept)).toBeUndefined();

    // In the menu (no mission) the title reloads without a question.
    await page.goto("/");
    await page.locator("#player-name").fill("Titulek QA");
    await page.locator("#join-btn").click();
    await expect(page.locator("#menu-screen")).toBeVisible();
    await page.evaluate(() => { window.__pageKept = true; });
    await Promise.all([page.waitForEvent("load"), page.locator("#main-title").click()]);
    expect(await page.evaluate(() => window.__pageKept)).toBeUndefined();
    await expect(page.locator(CONFIRM.dialog)).toBeHidden();
    expect(nativeDialogs).toEqual([]);
});

test("UI-M1 the dialog fits small windows, centred over the paused game", async ({ page }) => {
    test.setTimeout(60_000);
    await openPausedGame(page);
    const dialog = page.locator(CONFIRM.dialog);
    for (const [width, height] of [[1920, 1080], [1280, 720], [1024, 600], [640, 400], [480, 320]]) {
        await page.setViewportSize({ width, height });
        await page.locator("#abandon-btn").scrollIntoViewIfNeeded();
        await page.locator("#abandon-btn").click();
        await expect(dialog).toBeVisible();
        const tag = `${width}×${height}`;
        const layout = await page.evaluate((ids) => {
            const box = (selector) => {
                const rect = document.querySelector(selector).getBoundingClientRect();
                return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
            };
            const element = document.querySelector(ids.dialog);
            return {
                dialog: box(ids.dialog),
                title: box(ids.title),
                text: box(ids.text),
                cancel: box(ids.cancel),
                accept: box(ids.accept),
                scrolls: element.scrollHeight > element.clientHeight + 1,
                modal: element.matches(":modal"),
                font: getComputedStyle(document.querySelector(ids.cancel)).fontFamily,
                pauseFont: getComputedStyle(document.getElementById("resume-btn")).fontFamily,
            };
        }, CONFIRM);
        expect(layout.modal, tag).toBe(true);
        expect(layout.scrolls, tag).toBe(false);
        for (const part of ["dialog", "title", "text", "cancel", "accept"]) {
            const rect = layout[part];
            expect(rect.left, `${tag} ${part} left`).toBeGreaterThanOrEqual(0);
            expect(rect.top, `${tag} ${part} top`).toBeGreaterThanOrEqual(0);
            expect(rect.right, `${tag} ${part} right`).toBeLessThanOrEqual(width);
            expect(rect.bottom, `${tag} ${part} bottom`).toBeLessThanOrEqual(height);
        }
        // Centred, and the buttons are comfortable targets in the pause screen's own font.
        expect(Math.abs((layout.dialog.left + layout.dialog.right) / 2 - width / 2), tag).toBeLessThanOrEqual(1);
        expect(Math.abs((layout.dialog.top + layout.dialog.bottom) / 2 - height / 2), tag).toBeLessThanOrEqual(1);
        expect(Math.min(layout.cancel.height, layout.accept.height), tag).toBeGreaterThanOrEqual(40);
        expect(layout.font, tag).toBe(layout.pauseFont);
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(page.locator("#pause-screen")).toBeVisible();
    }
});

test("UI-M1 production pause (real pointer lock path): the dialog opens under the CSP and Esc keeps the pause", async ({ page }) => {
    test.setTimeout(120_000);
    const nativeDialogs = watchNativeDialogs(page);
    await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
            window.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
        });
    });
    await page.goto("/");
    await page.locator("#player-name").fill("Pauza QA");
    await page.locator("#join-btn").click();
    await page.locator("#start-btn").click();
    // The run starts on the game screen; without a granted pointer lock it lands on the pause
    // screen by itself, with one the lock is released the way Esc releases it.
    await expect.poll(async () => page.evaluate(() => {
        if (document.pointerLockElement) document.exitPointerLock();
        return !document.getElementById("pause-screen").classList.contains("hidden");
    }), { timeout: 90_000, intervals: [500] }).toBe(true);
    const dialog = page.locator(CONFIRM.dialog);

    await page.locator("#abandon-btn").click();
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((element) => element.matches(":modal"))).toBe(true);
    // A run without points: the question says that nothing will be written.
    await expect(page.locator(CONFIRM.text)).toContainText("Bez bodů se záznam do žebříčku neukládá.");
    await expect(page.locator(CONFIRM.cancel)).toBeFocused();
    // The stylesheet of the dialog applied (no inline styles): transparent box, the card inside.
    expect(await dialog.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe("0px");

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    // Esc answered the question only: still paused, no pointer lock taken, nothing ended.
    await expect(page.locator("#pause-screen")).toBeVisible();
    expect(await page.evaluate(() => Boolean(document.pointerLockElement))).toBe(false);
    await expect(page.locator("#gameover-screen")).toBeHidden();

    await page.locator("#abandon-btn").click();
    await expect(dialog).toBeVisible();
    await page.waitForTimeout(400);
    await page.locator(CONFIRM.accept).click();
    await expect(page.locator("#gameover-screen")).toBeVisible();
    await expect(page.locator("#gameover-save-status")).toContainText("neukládá");
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    expect(nativeDialogs).toEqual([]);
});
