import { expect } from "@playwright/test";

/** Player name stored before the page loads so test mode skips the login screen. */
export const TEST_PLAYER_NAME = "E2E Posádka";

/**
 * Test-mode URL. Plain `?test=1` renders the lean profile (low quality, no composer, no
 * shadows, 128 px textures, no bake or dressing) so logic tests stay fast on SwiftShader.
 * `render: "full"` draws the production content and look: composer, shadows, the stored
 * quality, worker textures, baked light and dressing. Since F2 the game has no engine flags
 * (?flags= is gone).
 */
export function testGameUrl({ render } = {}) {
    let url = "/?test=1";
    if (render) url += `&render=${encodeURIComponent(render)}`;
    return url;
}

/**
 * Opens the game in test mode and waits until the test API is ready.
 * With `level` it skips to that sector (optionally with `spawnEnemies`).
 */
export async function openTestGame(page, { level, spawnEnemies, render } = {}) {
    await page.addInitScript(() => sessionStorage.setItem("player_name", "E2E Posádka"));
    await page.goto(testGameUrl({ render }));
    // main.js loads the test API with a dynamic import() only in test mode (production
    // never downloads it): wait until window.__game exists before calling it.
    await page.waitForFunction(() => typeof window.__game?.waitReady === "function");
    await page.evaluate(() => window.__game.waitReady());
    await expect(page.locator("#game-canvas")).toBeVisible();
    if (level !== undefined && level !== null) {
        await page.evaluate(
            ({ number, options }) => window.__game.skipToLevel(number, options),
            { number: level, options: spawnEnemies ? { spawnEnemies: true } : undefined },
        );
    }
}
