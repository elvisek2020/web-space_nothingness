import { defineConfig } from "@playwright/test";

// PW_PORT lets several E2E suites run at once (one port per agent or terminal).
// Each port gets its own server, SQLite file, results and HTML report.
const rawPort = process.env.PW_PORT ?? "4173";
const PORT = Number.parseInt(rawPort, 10);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535 || String(PORT) !== rawPort.trim()) {
    throw new Error(`PW_PORT must be a port number between 1024 and 65535, got "${rawPort}"`);
}
const BASE_URL = `http://127.0.0.1:${PORT}`;
const DB_PATH = `/tmp/vetrelci-stanice-e2e-${PORT}.sqlite`;

export default defineConfig({
    testDir: "./tests/e2e",
    outputDir: `test-results/${PORT}`,
    timeout: 30_000,
    expect: { timeout: 7_000 },
    fullyParallel: false,
    workers: 1,
    retries: 0,
    reporter: [["list"], ["html", { open: "never", outputFolder: `playwright-report/${PORT}` }]],
    use: {
        baseURL: BASE_URL,
        headless: true,
        viewport: { width: 1280, height: 800 },
    },
    webServer: {
        command: `rm -f ${DB_PATH} ${DB_PATH}-wal ${DB_PATH}-shm && DB_PATH=${DB_PATH} SCORE_RATE_LIMIT=1000 RUN_RATE_LIMIT=1000 MIN_SECONDS_PER_SECTOR=0 ENABLE_TEST_API=true .venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port ${PORT}`,
        url: `${BASE_URL}/`,
        reuseExistingServer: false,
        timeout: 30_000,
    },
});
