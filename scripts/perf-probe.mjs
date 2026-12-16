#!/usr/bin/env node
// [A] Development hitch probe (01 §8 A2, Appendix A). Not part of CI.
// Starts its own server with the test API, opens the game in test mode with the light
// pool, waits for the production content (texture workers and the bake worker), runs
// __game.prewarm() and fires the events that used to stall a frame (first shot of every
// weapon, pickups, barrel explosion, arriving and dying enemies, turret, airlock).
// For every event it reports new shader programs, compile events of the watchdog, the
// longest interval of the game's own requestAnimationFrame frames after the event and
// whether the scene's light set changed.
//
// ?render=full (the default here) draws the PRODUCTION look since TEST-1: composer,
// shadows, the stored quality, 1024² textures from the module workers, the bake worker,
// the dressing, light cones, dust and emitters. --lean drops ?render=full: the lean test
// profile (low quality, no composer, LOOK_TEST_OVERRIDES: 128² textures, no bake, no
// dressing), which is NOT what the game draws.
//
//   node scripts/perf-probe.mjs                 SwiftShader (default headless)
//   node scripts/perf-probe.mjs --gpu           real GPU (macOS: ANGLE Metal)
//   options: --lean, --level 2, --port 8791, --no-prewarm, --strict, --quality high|low
// --strict exits with 1 when any event compiles a program, changes the light set or has a
// frame over 50 ms. The airlock event runs only in sectors with an airlock (S3 to S9).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name, fallback) => {
    const index = argv.indexOf(name);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const PORT = Number(option("--port", "8791"));
const LEVEL = Number(option("--level", "2"));
const GPU = flag("--gpu");
const FULL = !flag("--lean");
const PREWARM = !flag("--no-prewarm");
const STRICT = flag("--strict");
const QUALITY = option("--quality", "high");
const HITCH_MS = 50;

function gpuArgs() {
    if (!GPU) return [];
    if (process.platform === "darwin") return ["--enable-gpu", "--use-angle=metal", "--ignore-gpu-blocklist"];
    return ["--enable-gpu", "--ignore-gpu-blocklist"];
}

async function startServer() {
    const python = existsSync(join(ROOT, ".venv/bin/python")) ? join(ROOT, ".venv/bin/python") : "python3";
    const dir = mkdtempSync(join(tmpdir(), "orion-perf-probe-"));
    const server = spawn(python, ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", String(PORT)], {
        cwd: ROOT,
        env: {
            ...process.env,
            DB_PATH: join(dir, "probe.sqlite"),
            ENABLE_TEST_API: "true",
            MIN_SECONDS_PER_SECTOR: "0",
            SCORE_RATE_LIMIT: "1000",
            RUN_RATE_LIMIT: "1000",
        },
        stdio: ["ignore", "ignore", "pipe"],
    });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${PORT}/`);
            if (response.ok) return { server, dir };
        } catch {
            // not up yet
        }
        await new Promise((done) => setTimeout(done, 200));
    }
    server.kill();
    throw new Error(`server on port ${PORT} did not start`);
}

/** Runs in the page: event helpers over window.__game only (no project internals). */
function installProbe() {
    const game = window.__game;
    const probe = {
        clock: 500,
        lastEnemy: null,
        async frames(count) {
            const intervals = [];
            let previous = performance.now();
            for (let index = 0; index < count; index += 1) {
                await new Promise((done) => requestAnimationFrame(done));
                const now = performance.now();
                intervals.push(now - previous);
                previous = now;
            }
            return intervals;
        },
        collect(kind) {
            const pickup = game.getPickups().find((item) => item.kind === kind && !item.collected);
            if (pickup) {
                game.setPlayerPos(pickup.position.x, pickup.position.z);
                game.tickGame(0.05);
            }
            const start = game.getPlayerStart();
            game.setPlayerPos(start.x, start.z);
            return Boolean(pickup);
        },
        actions: {
            shoot: () => {
                probe.clock += 1;
                game.shoot(probe.clock);
            },
            collect: (kind) => probe.collect(kind),
            barrel: () => game.shootBarrel(0),
            spawn: (type) => {
                const start = game.getPlayerStart();
                probe.lastEnemy = game.spawnEnemyForTest(type, start.x + 2, start.z - 5, { elite: true });
            },
            kill: () => probe.lastEnemy !== null && game.damageEnemyForTest(probe.lastEnemy, 1e6),
            turret: () => {
                probe.collect("turret");
                game.placeTurret();
            },
            // V8 (CORR-3): the decompression wind of the airlock (sectors 3 to 9).
            airlock: () => {
                const airlock = game.getFeatures().airlock;
                if (!airlock) return false;
                game.setPlayerPos(airlock.x, airlock.z);
                const used = game.interact();
                game.tickGame(0.1);
                const start = game.getPlayerStart();
                game.setPlayerPos(start.x, start.z);
                return used !== false;
            },
        },
        lights() {
            const stats = game.getRenderStats();
            return JSON.stringify({ lights: stats.lights, inScene: stats.lightPool?.inScene ?? null });
        },
        async event(label, action, value) {
            const programs0 = game.getRenderStats().programs;
            const lights0 = probe.lights();
            await probe.frames(2);
            game.resetPerf();
            const outcome = probe.actions[action](value);
            const intervals = await probe.frames(45);
            const perf = game.getPerf();
            return {
                label: outcome === false ? `${label} (skipped: not in this sector)` : label,
                lightsChanged: probe.lights() !== lights0,
                programs: `${programs0}→${game.getRenderStats().programs}`,
                newPrograms: game.getRenderStats().programs - programs0,
                compileEvents: perf.compileEvents,
                recent: perf.recentCompiles,
                maxIntervalMs: Math.round(Math.max(...intervals) * 10) / 10,
                over50: intervals.filter((interval) => interval > 50).length,
                cpuMaxMs: Math.round(perf.frameCpuMsMax * 10) / 10,
            };
        },
    };
    window.__perfProbe = probe;
}

const EVENTS = [
    ["first pulse shot", "shoot"],
    ["second pulse shot", "shoot"],
    ["weapon pickup", "collect", "weapon", "Digit2"],
    ["first shotgun shot", "shoot"],
    ["first flamethrower shot", "shoot", undefined, "Digit3", true],
    ["health pickup", "collect", "health", "Digit1"],
    ["barrel explosion", "barrel"],
    ...["crawler", "hunter", "spitter", "praetorian", "queen"].flatMap((type) => [
        [`enemy arrives (${type}, elite)`, "spawn", type],
        [`enemy killed (${type})`, "kill"],
    ]),
    ["turret placed", "turret"],
    ["airlock decompression", "airlock"],
];

async function main() {
    const { server, dir } = await startServer();
    const browser = await chromium.launch({ headless: true, args: gpuArgs() });
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        page.on("pageerror", (error) => console.error("[page error]", error.message));
        await page.addInitScript((quality) => {
            sessionStorage.setItem("player_name", "Perf Probe");
            localStorage.setItem("orion_quality", quality);
        }, QUALITY);
        await page.goto(`http://127.0.0.1:${PORT}/?test=1${FULL ? "&render=full" : ""}`);
        await page.waitForFunction(() => typeof window.__game?.waitReady === "function");
        await page.evaluate(() => window.__game.waitReady());
        await page.evaluate(installProbe);
        const setup = await page.evaluate(async ({ level, prewarm }) => {
            const game = window.__game;
            game.setGodmode(true);
            await game.skipToLevel(level);
            await window.__perfProbe.frames(30);
            // TEST-1: ?render=full generates the production textures in module workers and bakes
            // in the bake worker; the prewarm runs once both are done, like the loading screen.
            const waitStart = performance.now();
            while (performance.now() - waitStart < 40000) {
                const visual = game.getVisualStats();
                if (visual.bake?.mode !== "pending" && !(visual.texturePending > 0)) break;
                await new Promise((done) => setTimeout(done, 100));
            }
            const waitedMs = Math.round(performance.now() - waitStart);
            await window.__perfProbe.frames(30);
            const started = performance.now();
            const report = prewarm ? await game.prewarm() : null;
            const ms = performance.now() - started;
            await window.__perfProbe.frames(30);
            // The adapter the browser really uses (SwiftShader fallback shows up here).
            const gl = document.createElement("canvas").getContext("webgl2");
            const info = gl?.getExtension("WEBGL_debug_renderer_info");
            const adapter = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl?.getParameter(gl.RENDERER) ?? "no WebGL2";
            gl?.getExtension("WEBGL_lose_context")?.loseContext();
            const visual = game.getVisualStats();
            const look = {
                waitedMs,
                bake: visual.bake?.mode ?? null,
                dressing: visual.dressing ? { density: visual.dressing.density, items: visual.dressing.items } : null,
                textureSize: visual.lighting?.look?.textureSize ?? null,
                cones: visual.fx?.cones ?? null,
                lean: visual.lighting?.look?.lean ?? null,
            };
            return { report, ms: Math.round(ms), stats: game.getRenderStats(), adapter, look };
        }, { level: LEVEL, prewarm: PREWARM });

        const results = [];
        for (const [label, action, value, key, unlock] of EVENTS) {
            if (unlock) await page.evaluate(() => window.__game.unlockAllWeapons());
            if (key) await page.keyboard.press(key);
            results.push(await page.evaluate(
                ({ name, actionName, argument }) => window.__perfProbe.event(name, actionName, argument),
                { name: label, actionName: action, argument: value },
            ));
        }

        const profile = `${setup.stats.quality}${setup.stats.composer ? " composer" : " direct"}${setup.stats.shadows ? " shadows" : ""}`;
        console.log(`perf-probe: S${LEVEL}, ${profile}, ${GPU ? "GPU" : "SwiftShader"}`);
        console.log(`adapter: ${setup.adapter}`);
        console.log(`look: ${JSON.stringify(setup.look)}`);
        if (setup.report) {
            const { report } = setup;
            console.log(`prewarm ${setup.ms} ms: programs ${report.programsBefore}→${report.programsAfter}, `
                + `specimens ${report.specimens}, session ${Math.round(report.session?.ms ?? 0)} ms`);
        } else {
            console.log("prewarm skipped (--no-prewarm): compile events are not counted without a baseline");
        }
        for (const result of results) {
            console.log(`${result.label.padEnd(32)} programs ${result.programs.padEnd(8)} compiles ${result.compileEvents}  `
                + `max frame interval ${String(result.maxIntervalMs).padStart(6)} ms  >${HITCH_MS} ms ${result.over50}  `
                + `cpu max ${result.cpuMaxMs} ms${result.lightsChanged ? "  LIGHTS CHANGED" : ""}`
                + `${result.recent.length ? `  ${result.recent.join(",")}` : ""}`);
        }
        const failed = results.filter((result) => result.newPrograms > 0 || result.compileEvents > 0 || result.over50 > 0
            || result.lightsChanged);
        console.log(failed.length
            ? `${failed.length} event(s) compiled, stalled or changed the light set`
            : "no compiles, no frame over 50 ms, constant light set");
        if (STRICT && failed.length) process.exitCode = 1;
    } finally {
        await browser.close();
        server.kill();
        rmSync(dir, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
