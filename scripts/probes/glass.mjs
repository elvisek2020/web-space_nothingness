// REN-2: screenshots and brightness of the hull windows (glass panes).
//
//   node scripts/probes/glass.mjs <port> <high|low> <tag> [levels=1,2,3] [--max=3]
//
// Test page (?test=1&render=full), real GPU. For the largest window panes of each level, from the
// inside of the room: frontal view (3.2 m) and an oblique view along the wall, each
//   lit / flashlight on, lit / flashlight off, room lights off / flashlight on.
// Besides the screenshot the script measures what the glass adds to the picture: the same frame
// with the glass meshes hidden is subtracted (film grain off), inside the pane's screen rect:
//   glassMean / glassP99 / glassMax – added luma (0..1, display referred) by the pane
//   bloomMean / bloomMax            – part of it that comes from the bloom pass
//   hot                              – share of pane pixels the glass lifts by more than 0.25
//   starsKept                        – luma of the bright background pixels with glass / without
import { chromium, GPU_ARGS, OUT_ROOT, DEFAULT_PORT } from "./lib.mjs";
import { mkdirSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const flags = Object.fromEntries(argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")));
const [PORT = DEFAULT_PORT, QUALITY = "high", TAG = "before", LEVELS = "1,2,3"] = argv.filter((a) => !a.startsWith("--"));
const MAX = Number(flags.max ?? 3);
const OUT = `${OUT_ROOT}/windows-${TAG}-${QUALITY}`;
mkdirSync(OUT, { recursive: true });
const W = 1600;
const H = 900;

const browser = await chromium.launch({
    headless: true,
    channel: "chromium",
    args: GPU_ARGS,
});
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 300)); });
await page.route("**/static/js/main.js*", async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    body = body.replace("wireUi(ctx);", "window.__ctx = ctx; wireUi(ctx);");
    await route.fulfill({ response, body });
});
await page.addInitScript((q) => {
    localStorage.setItem("orion_quality", q);
    sessionStorage.setItem("player_name", "Sonda");
}, QUALITY);
await page.goto(`http://127.0.0.1:${PORT}/?test=1&render=full`);
await page.waitForFunction(() => typeof window.__game?.waitReady === "function", null, { timeout: 90000 });
await page.evaluate(() => window.__game.waitReady());

const frames = (n) => page.evaluate((count) => new Promise((resolve) => {
    let i = 0;
    const tick = () => { i += 1; if (i >= count) resolve(); else requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
}), n);

/** Canvas pixels (downscaled 2×) of the current frame as luma Float32 → stats inside rect vs. a reference. */
async function grab() {
    return page.evaluate(() => new Promise((resolve) => {
        const ctx = window.__ctx;
        const original = ctx.rendering.render.bind(ctx.rendering);
        // sample in the same task as the render (the drawing buffer is not preserved)
        const proto = Object.getPrototypeOf(ctx.rendering);
        ctx.rendering.render = (delta) => {
            proto.render.call(ctx.rendering, delta);
            const c = document.createElement("canvas");
            c.width = ctx.canvas.clientWidth >> 1;
            c.height = ctx.canvas.clientHeight >> 1;
            const g = c.getContext("2d", { willReadFrequently: true });
            g.drawImage(ctx.canvas, 0, 0, c.width, c.height);
            const d = g.getImageData(0, 0, c.width, c.height).data;
            const out = new Float32Array(c.width * c.height);
            for (let i = 0, k = 0; i < d.length; i += 4, k += 1) out[k] = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
            delete ctx.rendering.render;
            window.__grabs = window.__grabs ?? [];
            window.__grabs.push({ w: c.width, h: c.height, luma: out });
            resolve(window.__grabs.length - 1);
        };
        void original;
    }));
}

const results = [];
for (const level of LEVELS.split(",").map(Number)) {
    await page.evaluate(async (n) => {
        const game = window.__game;
        await game.skipToLevel(n);
        game.setGodmode(true);
        const t0 = performance.now();
        while (performance.now() - t0 < 40000) {
            const v = game.getVisualStats();
            if (v.bake?.mode !== "pending" && !(v.texturePending > 0)) break;
            await new Promise((r) => setTimeout(r, 100));
        }
        await game.prewarm();
        window.__ctx.settings.filmGrain = false;
    }, level);
    // Panes: static glass meshes, quads at least 2 m wide; the inside is the side with a room.
    const panes = await page.evaluate(() => {
        const ctx = window.__ctx;
        const world = ctx.level.world;
        const out = [];
        for (const mesh of world.staticMeshes ?? []) {
            if (mesh.userData?.materialKey !== "glass") continue;
            const p = mesh.geometry.attributes.position.array;
            for (let v = 0; v + 12 <= p.length; v += 12) {
                let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
                for (let k = 0; k < 4; k += 1) {
                    minX = Math.min(minX, p[v + k * 3]); maxX = Math.max(maxX, p[v + k * 3]);
                    minY = Math.min(minY, p[v + k * 3 + 1]); maxY = Math.max(maxY, p[v + k * 3 + 1]);
                    minZ = Math.min(minZ, p[v + k * 3 + 2]); maxZ = Math.max(maxZ, p[v + k * 3 + 2]);
                }
                if (maxY - minY < 1.2) continue;
                const perp = maxX - minX < 1e-3 ? "x" : maxZ - minZ < 1e-3 ? "z" : null;
                if (!perp) continue;
                const lo = perp === "x" ? minZ : minX;
                const hi = perp === "x" ? maxZ : maxX;
                if (hi - lo < 2) continue;
                const plane = perp === "x" ? minX : minZ;
                const mid = (lo + hi) / 2;
                // inside = the side where a room is 1.2 m from the pane
                let inside = 0;
                let roomId = null;
                for (const s of [1, -1]) {
                    const x = perp === "x" ? plane + s * 1.2 : mid;
                    const z = perp === "x" ? mid : plane + s * 1.2;
                    const r = world.collision.roomAt(x, z);
                    if (r) { inside = s; roomId = r; }
                }
                if (!inside) continue;
                const room = world.rooms.find((r) => r.id === roomId);
                out.push({ perp, plane, lo, hi, y0: minY, y1: maxY, inside, roomId, type: room?.type ?? null, width: hi - lo, anchors: (world.lightAnchors ?? world.anchors ?? []).filter((a) => a.roomId === roomId).length });
            }
        }
        out.sort((a, b) => b.width * (b.y1 - b.y0) - a.width * (a.y1 - a.y0));
        // one pane per room
        const seen = new Set();
        return out.filter((pane) => (seen.has(pane.roomId) ? false : (seen.add(pane.roomId), true)));
    });
    console.log(`level ${level}: ${panes.length} rooms with windows:`, panes.slice(0, 8).map((p) => `${p.roomId}/${p.type}/${p.width.toFixed(1)}m`).join(" "));

    let taken = 0;
    for (const pane of panes) {
        if (taken >= MAX) break;
        // camera spots: frontal 3.2 m, oblique along the wall
        const mid = (pane.lo + pane.hi) / 2;
        const views = [
            { name: "front", along: mid + 0.6, dist: 3.2, lookAlong: mid, pitch: 0.02 },
            { name: "oblique", along: pane.lo - 0.4, dist: 1.3, lookAlong: pane.lo + (pane.hi - pane.lo) * 0.75, pitch: 0.0 },
        ];
        let usable = 0;
        for (const view of views) {
            const cam = pane.perp === "x" ? { x: pane.plane + pane.inside * view.dist, z: view.along } : { x: view.along, z: pane.plane + pane.inside * view.dist };
            const look = pane.perp === "x" ? { x: pane.plane, z: view.lookAlong } : { x: view.lookAlong, z: pane.plane };
            const ok = await page.evaluate(({ cam }) => window.__game.isWalkable(cam.x, cam.z) && !window.__game.isInsideAnyCollider({ x: cam.x, y: 0, z: cam.z }), { cam });
            if (!ok) continue;
            usable += 1;
            const yaw = Math.atan2(-(look.x - cam.x), -(look.z - cam.z));
            for (const variant of ["lit-flash", "lit-noflash", "dark-flash"]) {
                const rect = await page.evaluate(async ({ cam, yaw, pitch, variant, pane }) => {
                    const ctx = window.__ctx;
                    const game = window.__game;
                    game.setPlayerPos(cam.x, cam.z);
                    game.setViewForTest(yaw, pitch);
                    game.setFlashlight(variant !== "lit-noflash");
                    ctx.level.lighting.setRoomPower(pane.roomId, variant === "dark-flash" ? 0 : 1, 0);
                    // screen rect of the pane
                    const { Vector3 } = await import("three");
                    ctx.camera.updateMatrixWorld();
                    let minX = 1, maxX = -1, minY = 1, maxY = -1;
                    for (const along of [pane.lo, pane.hi]) for (const y of [pane.y0, pane.y1]) {
                        const v = pane.perp === "x" ? new Vector3(pane.plane, y, along) : new Vector3(along, y, pane.plane);
                        v.project(ctx.camera);
                        if (v.z > 1) continue;
                        minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x); minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y);
                    }
                    const clamp = (v) => Math.max(-1, Math.min(1, v));
                    return { x0: (clamp(minX) + 1) / 2, x1: (clamp(maxX) + 1) / 2, y0: (1 - clamp(maxY)) / 2, y1: (1 - clamp(minY)) / 2 };
                }, { cam, yaw, pitch: view.pitch, variant, pane });
                await page.waitForTimeout(2600); // exposure, light pool, room power ramp
                const name = `s${level}-${pane.roomId}-${view.name}-${variant}`;
                await page.screenshot({ path: `${OUT}/${name}.png` });
                // four grabs: glass × bloom
                const setGlass = (on) => page.evaluate((visible) => {
                    for (const mesh of window.__ctx.level.world.staticMeshes ?? []) if (mesh.userData?.materialKey === "glass") mesh.visible = visible;
                }, on);
                const setBloom = (on) => page.evaluate((enabled) => { const b = window.__ctx.rendering.bloomPass; if (b) b.enabled = enabled; }, on);
                const g = {};
                for (const [key, glass, bloom] of [["gb", true, true], ["g", true, false], ["b", false, true], ["n", false, false]]) {
                    await setGlass(glass);
                    await setBloom(bloom);
                    await frames(4);
                    g[key] = await grab();
                }
                await setGlass(true);
                await setBloom(true);
                const stats = await page.evaluate(({ g, rect }) => {
                    const G = window.__grabs;
                    const a = G[g.gb], noBloom = G[g.g], noGlass = G[g.b], none = G[g.n];
                    const x0 = Math.floor(rect.x0 * a.w), x1 = Math.ceil(rect.x1 * a.w), y0 = Math.floor(rect.y0 * a.h), y1 = Math.ceil(rect.y1 * a.h);
                    const add = [];
                    const bloomAdd = [];
                    let hot = 0;
                    const bg = [];
                    for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
                        const k = y * a.w + x;
                        const d = a.luma[k] - noGlass.luma[k];
                        add.push(d);
                        if (d > 0.25) hot += 1;
                        bloomAdd.push((a.luma[k] - noBloom.luma[k]) - (noGlass.luma[k] - none.luma[k]));
                        bg.push([noGlass.luma[k], a.luma[k]]);
                    }
                    const n = add.length || 1;
                    const sorted = [...add].sort((p, q) => p - q);
                    const mean = (xs) => xs.reduce((s, v) => s + v, 0) / (xs.length || 1);
                    // stars: the brightest 1 % of the background (without glass) and what the glass leaves of them
                    bg.sort((p, q) => q[0] - p[0]);
                    const top = bg.slice(0, Math.max(1, Math.floor(bg.length * 0.01)));
                    const starsRef = mean(top.map((p) => p[0]));
                    const starsWith = mean(top.map((p) => p[1]));
                    window.__grabs.length = 0;
                    return {
                        pixels: n,
                        paneMeanWith: +mean(bg.map((p) => p[1])).toFixed(4),
                        paneMeanWithout: +mean(bg.map((p) => p[0])).toFixed(4),
                        glassMean: +mean(add).toFixed(4),
                        glassP99: +(sorted[Math.floor(n * 0.99)] ?? 0).toFixed(4),
                        glassMax: +(sorted[n - 1] ?? 0).toFixed(4),
                        hot: +(hot / n).toFixed(4),
                        bloomMean: +mean(bloomAdd).toFixed(4),
                        bloomMax: +bloomAdd.reduce((m, v) => (v > m ? v : m), 0).toFixed(4),
                        starsRef: +starsRef.toFixed(4),
                        starsWith: +starsWith.toFixed(4),
                    };
                }, { g, rect });
                await page.evaluate((roomId) => window.__ctx.level.lighting.setRoomPower(roomId, 1, 0), pane.roomId);
                results.push({ level, room: pane.roomId, type: pane.type, view: view.name, variant, file: `${OUT}/${name}.png`, ...stats });
                console.log(JSON.stringify(results[results.length - 1]));
            }
        }
        if (usable) taken += 1;
    }
}
const programs = await page.evaluate(() => ({ programs: window.__game.getRenderStats().programs, perf: window.__game.getPerf?.().compileEvents ?? null }));
await browser.close();
const agg = (variantFilter) => {
    const rows = results.filter(variantFilter);
    const mean = (key) => +(rows.reduce((s, r) => s + r[key], 0) / (rows.length || 1)).toFixed(4);
    const max = (key) => +Math.max(0, ...rows.map((r) => r[key])).toFixed(4);
    return { views: rows.length, glassMean: mean("glassMean"), glassP99: mean("glassP99"), glassMaxWorst: max("glassMax"), hotMean: mean("hot"), hotWorst: max("hot"), bloomMean: mean("bloomMean"), bloomMaxWorst: max("bloomMax"), starsKept: +(mean("starsWith") / (mean("starsRef") || 1)).toFixed(3) };
};
const summary = {
    tag: TAG, quality: QUALITY, programs,
    all: agg(() => true),
    litFlash: agg((r) => r.variant === "lit-flash"),
    litNoFlash: agg((r) => r.variant === "lit-noflash"),
    darkFlash: agg((r) => r.variant === "dark-flash"),
    errors,
};
writeFileSync(`${OUT}/result.json`, JSON.stringify({ summary, results }, null, 1));
console.log(JSON.stringify(summary, null, 1));
console.log(`out: ${OUT}`);
