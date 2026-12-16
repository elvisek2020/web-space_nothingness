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
