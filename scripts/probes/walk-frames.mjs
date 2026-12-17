// REN-1: walk the station in real time and sample the brightness of every presented frame.
//
//   node scripts/probes/walk-frames.mjs <port> <high|low> <prod|test> <levels e.g. 1,2,3,5> <seconds per level> <tag> [--dpr=2] [--size=1920x1080] [--load=N]
//
// prod: production page (real loop, pointer lock, adaptive resolution, frame cap); only sector 1
//       can be reached by walking, so further sectors are entered through the game's own
//       continueToNextLevel (imported from the page's module graph).
// test: ?test=1&render=full (real rAF loop renders, autopilot moves the player per frame).
//
// Every rendered frame: mean luma of the canvas right after pipeline.render() and again at the end
// of the rAF phase (what the compositor will present), plus the render state. Frames whose
// presented luma drops by more than 60 % against the median of the neighbouring frames are dips.
import { chromium, GPU_ARGS, OUT_ROOT, DEFAULT_PORT } from "./lib.mjs";
import { mkdirSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const flags = Object.fromEntries(argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")));
const [PORT = DEFAULT_PORT, QUALITY = "high", MODE = "prod", LEVELS = "1", SECONDS = "60", TAG = "run"] = argv.filter((a) => !a.startsWith("--"));
const DPR = Number(flags.dpr ?? 1);
const [W, H] = (flags.size ?? "1920x1080").split("x").map(Number);
const LOAD = Number(flags.load ?? 0); // extra busy-wait ms per frame (provokes the adaptive resolution)
const ORIGIN = `http://127.0.0.1:${PORT}`;
const OUT = `${OUT_ROOT}/${TAG}`;
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
    headless: true,
    channel: "chromium",
    args: GPU_ARGS,
});
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: DPR });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 300)); });
// Measurement only: expose the game context of the production page.
await page.route("**/static/js/main.js*", async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    body = body.replace("wireUi(ctx);", "window.__ctx = ctx; wireUi(ctx);");
    await route.fulfill({ response, body });
});
await page.addInitScript(({ q }) => {
    localStorage.setItem("orion_quality", q);
    sessionStorage.setItem("player_name", "Sonda");
}, { q: QUALITY });

if (MODE === "prod") {
    await page.goto(`${ORIGIN}/`);
    const name = page.locator("#player-name");
    if (await name.isVisible().catch(() => false)) {
        await name.fill("Sonda");
        await page.locator("#join-btn").click();
    }
    await page.waitForTimeout(3000);
    await page.locator("#start-btn").click();
    await page.waitForFunction(() => window.__ctx?.session?.sessionActive && document.body.classList.contains("game-active"), null, { timeout: 120000 });
    await page.waitForTimeout(1000);
    await page.mouse.click(W / 2, H / 2);
    await page.waitForTimeout(1500);
} else {
    await page.goto(`${ORIGIN}/?test=1&render=full`);
    await page.waitForFunction(() => typeof window.__game?.waitReady === "function", null, { timeout: 90000 });
    await page.evaluate(() => window.__game.waitReady());
}

/** Installs the probe (once per page). */
await page.evaluate(({ load }) => {
    const ctx = window.__ctx;
    const pipeline = ctx.rendering;
    const glCanvas = ctx.canvas;
    const small = document.createElement("canvas");
    small.width = 32;
    small.height = 18;
    const c2d = small.getContext("2d", { willReadFrequently: true });
    const luma = () => {
        c2d.drawImage(glCanvas, 0, 0, 32, 18);
        const d = c2d.getImageData(0, 0, 32, 18).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
        return sum / (d.length / 4) / 255;
    };
    const probe = {
        frames: [], // [t, lumRender, lumEnd, canvasW, scale, visible, curRoomIdx, playerRoomVisible, assigned, staticSum, exposure, x, z, yaw, lost, skipped, dtMs, ambient, envI, level]
        details: [],
        shots: [],
        resizes: [],
        rendered: false,
        lumRender: -1,
        recent: [],
        lastT: 0,
        on: true,
        auto: null,
        marks: [],
    };
    window.__probe = probe;
    const original = pipeline.render.bind(pipeline);
    pipeline.render = (delta) => {
        original(delta);
        if (load > 0) { const end = performance.now() + load; while (performance.now() < end); }
        probe.rendered = true;
        probe.lumRender = probe.on ? luma() : -1;
    };
    let lastW = glCanvas.width;
    let lastScale = pipeline.renderScale;
    const assignedRooms = [];
    const assignedIds = [];
    const detail = (reason) => {
        const level = ctx.level;
        const world = level?.world;
        const vis = world?.visibility;
        const doors = world?.doors ?? [];
        const hooks = world?.worldHooks?.doors ?? world?.runtime?.doors ?? null;
        const p = ctx.player.camera.position;
        return {
            reason,
            t: performance.now(),
            frame: probe.frames.length,
            level: ctx.run.levelIndex + 1,
            pos: [Math.round(p.x * 100) / 100, Math.round(p.z * 100) / 100],
            yaw: ctx.player.yaw,
            roomAt: world?.collision?.roomAt?.(p.x, p.z) ?? null,
            visStats: vis?.stats?.() ?? null,
            visible: vis ? [...vis.visibleRooms] : null,
            active: vis ? [...vis.activeRooms] : null,
            filter: ctx.lights?.roomFilter ? [...ctx.lights.roomFilter] : null,
            lights: ctx.lights?.stats?.() ?? null,
            assignedAnchors: [...(ctx.lights?.getAssignedAnchorIds?.(assignedIds) ?? [])],
            assignedRooms: [...(ctx.lights?.getAssignedRoomIds?.(assignedRooms) ?? [])],
            staticIntensity: (ctx.lights?.staticLights ?? []).map((l) => Math.round(l.intensity * 100) / 100),
            spot: (ctx.lights?.spotLights ?? []).map((l) => Math.round(l.intensity * 100) / 100),
            lighting: level?.lighting?.getStats ? (() => { const s = level.lighting.getStats(); return { ambient: s.ambient, exposure: s.exposure, luminance: s.luminance, env: s.envIntensity, bake: s.bake?.mode, fieldAtCamera: s.fieldAtCamera }; })() : null,
            post: pipeline.post?.getStats ? (() => { const s = pipeline.post.getStats(); return { exposureApplied: s.exposureApplied, bloomThreshold: s.bloomThreshold, damage: s.damage, desaturate: s.desaturate, ao: s.aoMode }; })() : null,
            scale: pipeline.renderScale,
            canvas: [glCanvas.width, glCanvas.height],
            composer: pipeline.composer ? [pipeline.composer.renderTarget1.width, pipeline.composer.renderTarget1.height] : null,
            contextLost: ctx.renderer.getContext().isContextLost(),
            doorsNear: doors.map((door, index) => ({ id: door.id, d: Math.hypot(door.x - p.x, door.z - p.z), o: hooks?.getOpenness?.(door.id) ?? null, kind: door.kind })).filter((d) => d.d < 8).map((d) => ({ ...d, d: Math.round(d.d * 10) / 10 })),
            phase: ctx.session.phase ?? null,
            hp: ctx.player.hp,
        };
    };
    probe.detail = detail;
    const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
    const tick = (now) => {
        requestAnimationFrame(tick);
        probe.auto?.(now);
        if (!probe.rendered) return;
        probe.rendered = false;
        if (!probe.on) return;
        const lumEnd = luma();
        const level = ctx.level;
        const world = level?.world;
        const vis = world?.visibility;
        const p = ctx.player.camera.position;
        const stats = vis?.stats?.();
        const roomAt = world?.collision?.roomAt?.(p.x, p.z) ?? null;
        let staticSum = 0;
        const statics = ctx.lights?.staticLights ?? [];
        for (let i = 0; i < statics.length; i += 1) staticSum += statics[i].intensity;
        let assigned = 0;
        ctx.lights?.getAssignedAnchorIds?.(assignedIds);
        for (let i = 0; i < assignedIds.length; i += 1) if (assignedIds[i] !== null) assigned += 1;
        const lighting = level?.lighting;
        probe.frames.push([
            Math.round(now * 10) / 10, +probe.lumRender.toFixed(4), +lumEnd.toFixed(4), glCanvas.width, pipeline.renderScale,
            stats?.visibleRooms ?? -1, stats?.currentRoomIndex ?? -1, roomAt === null ? -1 : (vis?.visibleRooms?.has(roomAt) ? 1 : 0),
            assigned, +staticSum.toFixed(2), +(lighting?.exposure ?? 0).toFixed(3), +p.x.toFixed(2), +p.z.toFixed(2), +ctx.player.yaw.toFixed(3),
            ctx.renderer.getContext().isContextLost() ? 1 : 0, ctx.loop.frameCap?.skipped ?? 0, +(now - probe.lastT).toFixed(1),
            +(lighting?.tracker?.value ?? 0).toFixed(4), +(ctx.scene.environmentIntensity ?? 0).toFixed(3), ctx.run.levelIndex + 1,
        ]);
        probe.lastT = now;
        if (glCanvas.width !== lastW || pipeline.renderScale !== lastScale) {
            probe.resizes.push({ frame: probe.frames.length - 1, t: now, from: [lastW, lastScale], to: [glCanvas.width, pipeline.renderScale], lumRender: probe.lumRender, lumEnd });
            lastW = glCanvas.width;
            lastScale = pipeline.renderScale;
        }
        // online dip detection for detail snapshots and frame grabs
        const recent = probe.recent;
        if (recent.length >= 20) {
            const m = median(recent);
            if (m > 0.004 && lumEnd < m * 0.4) {
                if (probe.details.length < 60) probe.details.push({ ...detail("dip"), lumEnd, lumRender: probe.lumRender, median: m });
                if (probe.shots.length < 12) probe.shots.push({ frame: probe.frames.length - 1, url: glCanvas.toDataURL("image/jpeg", 0.7) });
            }
        }
        recent.push(lumEnd);
        if (recent.length > 40) recent.shift();
    };
    requestAnimationFrame(tick);
}, { load: LOAD });

/** Autopilot: walks a tour over the nav graph in real time. prod: real keys, yaw set per frame; test: moveBy per frame. */
async function installAutopilot(mode) {
    await page.evaluate(({ mode }) => {
        const ctx = window.__ctx;
        const probe = window.__probe;
        const world = ctx.level.world;
        const nodes = world.nav?.nodes ?? [];
        const indexById = new Map(nodes.map((n, i) => [n.id, i]));
        const adj = nodes.map(() => []);
        for (const e of world.nav?.edges ?? []) {
            if (e.ventOnly) continue;
            const a = indexById.get(e.from);
            const b = indexById.get(e.to);
            if (a === undefined || b === undefined) continue;
            const c = Math.hypot(nodes[a].x - nodes[b].x, nodes[a].z - nodes[b].z);
            adj[a].push([b, c]);
            adj[b].push([a, c]);
        }
        const nearest = (x, z) => {
            let best = -1;
            let bd = Infinity;
            nodes.forEach((n, i) => { const d = Math.hypot(n.x - x, n.z - z); if (d < bd) { bd = d; best = i; } });
            return best;
        };
        const pathTo = (from, to) => {
            const dist = new Float64Array(nodes.length).fill(Infinity);
            const prev = new Int32Array(nodes.length).fill(-1);
            const done = new Uint8Array(nodes.length);
            dist[from] = 0;
            for (;;) {
                let u = -1;
                let bd = Infinity;
                for (let i = 0; i < nodes.length; i += 1) if (!done[i] && dist[i] < bd) { bd = dist[i]; u = i; }
                if (u < 0) break;
                done[u] = 1;
                for (const [v, c] of adj[u]) if (dist[u] + c < dist[v]) { dist[v] = dist[u] + c; prev[v] = u; }
            }
            if (!(dist[to] < Infinity)) return null;
            const out = [];
            for (let n = to; n >= 0; n = prev[n]) out.push(n);
            return out.reverse();
        };
        // Tour: rooms far apart, deterministic (largest first, alternating far ends).
        const rooms = world.rooms.filter((r) => r.anchor && !r.isBoss);
        const order = [...rooms].sort((a, b) => (a.id < b.id ? -1 : 1));
        let tourIndex = 0;
        let path = [];
        let hop = 0;
        let stuck = 0;
        let lastX = NaN;
        let lastZ = NaN;
        let lastNow = 0;
        let lookUntil = 0;
        let lookFrom = 0;
        let nextLook = 0;
        let sprint = false;
        const stats = { hops: 0, tours: 0, stuckJumps: 0, rooms: new Set() };
        probe.autoStats = stats;
        const player = ctx.player;
        const pick = () => {
            const p = player.camera.position;
            const from = nearest(p.x, p.z);
            for (let tries = 0; tries < order.length; tries += 1) {
                const room = order[(tourIndex * 7 + 3) % order.length];
                tourIndex += 1;
                const to = nearest(room.anchor.x, room.anchor.z);
                if (to === from) continue;
                const found = pathTo(from, to);
                if (found && found.length > 1) {
                    path = found.map((i) => nodes[i]);
                    hop = 0;
                    stats.tours += 1;
                    return true;
                }
            }
            return false;
        };
        probe.auto = (now) => {
            if (!ctx.session.gameRunning || !probe.autoOn) return;
            const dt = lastNow ? Math.min(0.05, (now - lastNow) / 1000) : 0;
            lastNow = now;
            const p = player.camera.position;
            const room = world.collision.roomAt(p.x, p.z);
            if (room) stats.rooms.add(room);
            if (hop >= path.length && !pick()) return;
            // look around now and then (stand still, full turn in 1.6 s)
            if (now < lookUntil) {
                const k = 1 - (lookUntil - now) / 1600;
                player.yaw = lookFrom + k * Math.PI * 2;
                player.camera.rotation.set(player.pitch, player.yaw, 0, "YXZ");
                probe.wantForward = false;
                return;
            }
            if (now > nextLook) {
                nextLook = now + 7000;
                lookUntil = now + 1600;
                lookFrom = player.yaw;
                sprint = !sprint;
                return;
            }
            const target = path[hop];
            const dx = target.x - p.x;
            const dz = target.z - p.z;
            const d = Math.hypot(dx, dz);
            if (d < 0.6) { hop += 1; stats.hops += 1; stuck = 0; return; }
            const want = Math.atan2(-dx, -dz);
            let diff = want - player.yaw;
            diff = Math.atan2(Math.sin(diff), Math.cos(diff));
            const maxTurn = 4.5 * dt;
            player.yaw += Math.max(-maxTurn, Math.min(maxTurn, diff));
            player.pitch = Math.sin(now / 900) * 0.12;
            player.camera.rotation.set(player.pitch, player.yaw, 0, "YXZ");
            probe.wantForward = Math.abs(diff) < 1.2;
            probe.wantSprint = sprint;
            if (mode === "test" && probe.wantForward) {
                const speed = 4.6 * (sprint ? 1.5 : 1) * dt;
                player.moveBy(-Math.sin(player.yaw) * speed, -Math.cos(player.yaw) * speed);
            }
            // stuck: strafe/jump to the waypoint after a while
            const moved = Math.hypot(p.x - lastX, p.z - lastZ);
            lastX = p.x;
            lastZ = p.z;
            if (probe.wantForward && moved < 0.004) stuck += 1; else stuck = Math.max(0, stuck - 1);
            if (stuck > 90) {
                stuck = 0;
                stats.stuckJumps += 1;
                hop = path.length; // new tour
            }
        };
        probe.autoOn = true;
    }, { mode });
}

async function drive(seconds) {
    // prod: real key events follow the autopilot's wishes (polled at 20 Hz)
    const end = Date.now() + seconds * 1000;
    let forward = false;
    let sprint = false;
    while (Date.now() < end) {
        if (MODE === "prod") {
            const want = await page.evaluate(() => ({ f: Boolean(window.__probe.wantForward), s: Boolean(window.__probe.wantSprint), running: window.__ctx.session.gameRunning, locked: Boolean(document.pointerLockElement) }));
            if (!want.running) {
                // pause screen (pointer lock lost): resume
                const resume = page.locator("#resume-btn");
                if (await resume.isVisible().catch(() => false)) await resume.click().catch(() => {});
                else await page.mouse.click(W / 2, H / 2).catch(() => {});
                await page.waitForTimeout(500);
                continue;
            }
            if (want.f !== forward) { forward = want.f; await (forward ? page.keyboard.down("KeyW") : page.keyboard.up("KeyW")); }
            if (want.s !== sprint) { sprint = want.s; await (sprint ? page.keyboard.down("ShiftLeft") : page.keyboard.up("ShiftLeft")); }
        }
        await page.waitForTimeout(50);
    }
    if (forward) await page.keyboard.up("KeyW");
    if (sprint) await page.keyboard.up("ShiftLeft");
}

const levels = LEVELS.split(",").map(Number);
const perLevel = [];
for (const level of levels) {
    await page.evaluate(() => { window.__probe.on = false; window.__probe.autoOn = false; });
    if (MODE === "test") {
        await page.evaluate(async (n) => {
            const game = window.__game;
            await game.skipToLevel(n, { spawnEnemies: true });
            game.setGodmode(true);
            const t0 = performance.now();
            while (performance.now() - t0 < 40000) {
                const v = game.getVisualStats();
                if (v.bake?.mode !== "pending" && !(v.texturePending > 0)) break;
                await new Promise((r) => setTimeout(r, 100));
            }
            await game.prewarm();
        }, level);
    } else {
        const current = await page.evaluate(() => window.__ctx.run.levelIndex + 1);
        if (current !== level) {
            await page.evaluate(async (n) => {
                const ctx = window.__ctx;
                const src = [...document.querySelectorAll("script[type=module]")].map((s) => s.src).find((s) => s.includes("/js/main.js"));
                const base = new URL("./game/session.js", src).href.split("?")[0];
                const session = await import(base);
                ctx.run.levelIndex = n - 2;
                await session.continueToNextLevel(ctx);
            }, level);
            await page.waitForFunction((n) => window.__ctx.run.levelIndex + 1 === n && window.__ctx.session.sessionActive && document.body.classList.contains("game-active") && !window.__ctx.session.transitioning, level, { timeout: 120000 });
            await page.waitForTimeout(800);
            await page.mouse.click(W / 2, H / 2);
            await page.waitForTimeout(1200);
        }
        // the probe measures rendering, not survival
        await page.evaluate(() => { const p = window.__ctx.player; p.godmode = true; if ("invulnerable" in p) p.invulnerable = true; });
    }
    await installAutopilot(MODE);
    await page.waitForTimeout(500);
    const startFrame = await page.evaluate(() => { const p = window.__probe; p.recent.length = 0; p.on = true; p.marks.push({ level: window.__ctx.run.levelIndex + 1, frame: p.frames.length }); return p.frames.length; });
    await drive(Number(SECONDS));
    const info = await page.evaluate(() => {
        const p = window.__probe;
        const ctx = window.__ctx;
        return {
            frames: p.frames.length,
            rooms: p.autoStats.rooms.size,
            hops: p.autoStats.hops,
            tours: p.autoStats.tours,
            stuckJumps: p.autoStats.stuckJumps,
            running: ctx.session.gameRunning,
            locked: Boolean(document.pointerLockElement),
            hp: ctx.player.hp,
            scale: ctx.rendering.renderScale,
            cap: ctx.loop.frameCap ? { refresh: ctx.loop.frameCap.refreshIntervalMs, k: ctx.loop.frameCap.framesPerRender, skipped: ctx.loop.frameCap.skipped } : null,
            totalRooms: ctx.level.world.rooms.length,
        };
    });
    perLevel.push({ level, startFrame, ...info });
    console.log(JSON.stringify({ level, startFrame, ...info }));
}

const data = await page.evaluate(() => {
    const p = window.__probe;
    return { frames: p.frames, details: p.details, shots: p.shots, resizes: p.resizes, marks: p.marks, final: p.detail("final") };
});
await page.screenshot({ path: `${OUT}/final.png` });
await browser.close();

// ---- analysis -------------------------------------------------------------------------------
const F = data.frames;
const LUM = 2; // presented luma (end of the rAF phase)
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };
const dips = [];
for (let i = 0; i < F.length; i += 1) {
    const neighbours = [];
    for (let k = Math.max(0, i - 20); k <= Math.min(F.length - 1, i + 20); k += 1) if (Math.abs(k - i) > 0) neighbours.push(F[k][LUM]);
    const m = median(neighbours);
    if (m > 0.004 && F[i][LUM] < m * 0.4) dips.push({ i, lum: F[i][LUM], lumRender: F[i][1], median: +m.toFixed(4), drop: +(1 - F[i][LUM] / m).toFixed(3) });
}
// group consecutive dip frames into events
const events = [];
for (const dip of dips) {
    const last = events[events.length - 1];
    if (last && dip.i - last.end <= 1) { last.end = dip.i; last.frames += 1; last.worst = Math.max(last.worst, dip.drop); last.minLum = Math.min(last.minLum, dip.lum); }
    else events.push({ start: dip.i, end: dip.i, frames: 1, worst: dip.drop, minLum: dip.lum, median: dip.median, lumRender: dip.lumRender });
}
for (const event of events) {
    const f = F[event.start];
    const prev = F[Math.max(0, event.start - 1)];
    event.level = f[19];
    event.t = f[0];
    event.pos = [f[11], f[12]];
    event.canvasW = [prev[3], f[3]];
    event.scale = [prev[4], f[4]];
    event.visible = [prev[5], f[5]];
    event.playerRoomVisible = f[7];
    event.assigned = [prev[8], f[8]];
    event.staticSum = [prev[9], f[9]];
    event.exposure = [prev[10], f[10]];
    event.dtMs = f[16];
    event.cause = f[1] > event.median * 0.4 && f[2] < event.median * 0.4 ? "cleared-after-render" : (prev[3] !== f[3] || prev[4] !== f[4]) ? "resize" : f[7] === 0 ? "player-room-not-visible" : "rendered-dark";
}
const short = events.filter((e) => e.frames <= 10);
const lums = F.map((f) => f[LUM]);
const intervals = F.map((f) => f[16]).filter((v) => v > 0 && v < 1000);
const summary = {
    tag: TAG, quality: QUALITY, mode: MODE, dpr: DPR, size: [W, H], load: LOAD,
    perLevel,
    frames: F.length,
    seconds: F.length ? +((F[F.length - 1][0] - F[0][0]) / 1000).toFixed(1) : 0,
    lumMedian: +median(lums).toFixed(4),
    lumMin: Math.min(...lums),
    frameMsMedian: median(intervals),
    dipFrames: dips.length,
    dipEvents: events.length,
    dipEventsShort: short.length,
    worstDrop: events.length ? Math.max(...events.map((e) => e.worst)) : 0,
    blackFrames: F.filter((f) => f[LUM] < 0.002).length,
    byCause: events.reduce((acc, e) => { acc[e.cause] = (acc[e.cause] ?? 0) + 1; return acc; }, {}),
    resizes: data.resizes.length,
    resizeList: data.resizes.slice(0, 40),
    playerRoomInvisibleFrames: F.filter((f) => f[7] === 0).length,
    emptyVisibleFrames: F.filter((f) => f[5] === 0).length,
    noLightFrames: F.filter((f) => f[8] === 0).length,
    contextLostFrames: F.filter((f) => f[14] === 1).length,
    events: events.slice(0, 60),
    errors: errors.slice(0, 20),
};
writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 1));
writeFileSync(`${OUT}/frames.json`, JSON.stringify(F));
writeFileSync(`${OUT}/details.json`, JSON.stringify({ details: data.details, final: data.final }, null, 1));
data.shots.forEach((shot) => writeFileSync(`${OUT}/dip-frame-${shot.frame}.jpg`, Buffer.from(shot.url.split(",")[1], "base64")));
const { events: _e, resizeList: _r, ...brief } = summary;
console.log(JSON.stringify(brief, null, 1));
console.log("events:", JSON.stringify(events.slice(0, 25)));
console.log("resizes:", JSON.stringify(data.resizes.slice(0, 25)));
console.log(`out: ${OUT}`);
