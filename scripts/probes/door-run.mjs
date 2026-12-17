// REN-1 (B): brightness while running through doors at full speed. Test page (deterministic
// station, real rAF loop), real GPU.
//
//   node scripts/probes/door-run.mjs <port> <high|low> <tag> [levels=1,2,3,5] [--variant=none|noNear] [--shots=1]
//
// The player runs the longest nav paths of the sector at the game's speed (7.2 m/s), facing the
// way it moves, flashlight on. Per frame: luma of the frame, room, nearest door (distance,
// openness), flashlight intensity and near scale, sum of the pool's static lights.
// Per door crossing (the frame the player's room changes next to an animated door):
//   before = median luma 0.6–0.2 s before, after = median 0.8–1.2 s after,
//   min    = darkest frame from 0.1 s before to 0.45 s after,
//   dip    = 1 − min / min(before, after)             (how far the picture sinks at the door)
//   step   = largest drop between two consecutive frames in that window (share of the brighter)
//   spotAt = flashlight intensity at the crossing / its full value
// --variant=noNear switches the flashlight's near-surface dimming off (experiment).
import { chromium, GPU_ARGS, OUT_ROOT, DEFAULT_PORT } from "./lib.mjs";
import { mkdirSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const flags = Object.fromEntries(argv.filter((a) => a.startsWith("--")).map((a) => { const [k, v = "1"] = a.slice(2).split("="); return [k, v]; }));
const [PORT = DEFAULT_PORT, QUALITY = "high", TAG = "before", LEVELS = "1,2,3,5"] = argv.filter((a) => !a.startsWith("--"));
const VARIANT = flags.variant ?? "none";
const SHOTS = flags.shots === "1";
const OUT = `${OUT_ROOT}/doorrun-${TAG}-${QUALITY}`;
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({
    headless: true,
    channel: "chromium",
    args: GPU_ARGS,
});
const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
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

const all = [];
const perLevel = [];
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
        game.setFlashlight(true);
        window.__ctx.settings.filmGrain = false;
    }, level);
    const data = await page.evaluate(({ variant, shots }) => new Promise((resolve) => {
        const ctx = window.__ctx;
        const game = window.__game;
        const world = ctx.level.world;
        const player = ctx.player;
        const pipeline = ctx.rendering;
        const canvas = ctx.canvas;
        const flashlight = ctx.loop.systems.find((system) => system.id === "flashlight")?.controller ?? null;
        if (variant === "noNear" && flashlight) flashlight._updateNear = function noNear() { this.nearScale = 1; this._nearTarget = 1; this.surfaceDistance = Infinity; };
        const full = flashlight ? flashlight.baseIntensity : 1;
        // Route: nav paths between far rooms, deterministic; every waypoint is a nav node.
        const rooms = game.getRooms().filter((room) => !room.isBoss);
        const start = game.getPlayerRoomId();
        const targets = [...rooms].sort((a, b) => (a.id < b.id ? -1 : 1));
        let route = [];
        let from = start;
        for (let k = 0; k < 6; k += 1) {
            let best = [];
            let bestRoom = null;
            for (const room of targets) {
                if (room.id === from) continue;
                const path = game.getNavPath(from, room.id);
                if (path.length > best.length) { best = path; bestRoom = room; }
            }
            if (!bestRoom) break;
            route = route.concat(best);
            from = bestRoom.id;
        }
        const small = document.createElement("canvas");
        small.width = 64;
        small.height = 36;
        const c2d = small.getContext("2d", { willReadFrequently: true });
        const shot = document.createElement("canvas");
        shot.width = 640;
        shot.height = 360;
        const s2d = shot.getContext("2d");
        const hooks = world.worldHooks?.doors ?? null;
        const doors = world.doors;
        const frames = [];
        const images = [];
        let hop = 0;
        let last = 0;
        let stuck = 0;
        let done = false;
        const proto = Object.getPrototypeOf(pipeline);
        const ids = [];
        const speed = 7.2;
        const t0 = performance.now();
        pipeline.render = (delta) => {
            proto.render.call(pipeline, delta);
            if (done) return;
            c2d.drawImage(canvas, 0, 0, 64, 36);
            const d = c2d.getImageData(0, 0, 64, 36).data;
            let sum = 0;
            for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
            const p = player.camera.position;
            let nearest = null;
            let nd = Infinity;
            for (let i = 0; i < doors.length; i += 1) {
                if (doors[i].kind === "open") continue;
                const dd = Math.hypot(doors[i].x - p.x, doors[i].z - p.z);
                if (dd < nd) { nd = dd; nearest = doors[i]; }
            }
            let statics = 0;
            for (const light of ctx.lights.staticLights) statics += light.intensity;
            const room = world.collision.roomAt(p.x, p.z);
            ctx.lights.getAssignedRoomIds(ids);
            let inRoom = 0;
            for (let i = 0; i < ids.length; i += 1) if (ids[i] === room) inRoom += 1;
            frames.push([
                +performance.now().toFixed(1), +(sum / (d.length / 4) / 255).toFixed(4), room, nearest ? nearest.id : null, +nd.toFixed(2),
                nearest ? +(hooks?.getOpenness?.(nearest.id) ?? 1).toFixed(2) : 1,
                flashlight ? +(flashlight.spot.intensity / (full * (flashlight.exposureScale || 1))).toFixed(3) : 1, +statics.toFixed(1), inRoom,
                +p.x.toFixed(2), +p.z.toFixed(2), flashlight ? +flashlight.nearScale.toFixed(3) : 1,
            ]);
            if (shots && nd < 3.2 && images.length < 400) {
                s2d.drawImage(canvas, 0, 0, 640, 360);
                images.push({ frame: frames.length - 1, url: shot.toDataURL("image/jpeg", 0.75) });
            }
        };
        const tick = (now) => {
            if (done) return;
            requestAnimationFrame(tick);
            const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
            last = now;
            const target = route[hop];
            if (!target || now - t0 > 75000) {
                done = true;
                delete pipeline.render;
                resolve({ frames, images, hops: hop, route: route.length });
                return;
            }
            const p = player.camera.position;
            const dx = target.x - p.x;
            const dz = target.z - p.z;
            const d = Math.hypot(dx, dz);
            if (d < 0.5) { hop += 1; stuck = 0; return; }
            const want = Math.atan2(-dx, -dz);
            let diff = want - player.yaw;
            diff = Math.atan2(Math.sin(diff), Math.cos(diff));
            const maxTurn = 6 * dt;
            player.yaw += Math.max(-maxTurn, Math.min(maxTurn, diff));
            player.pitch = 0;
            player.camera.rotation.set(0, player.yaw, 0, "YXZ");
            const bx = p.x;
            const bz = p.z;
            if (Math.abs(diff) < 0.9) player.moveBy((dx / d) * speed * dt, (dz / d) * speed * dt);
            if (Math.hypot(p.x - bx, p.z - bz) < speed * dt * 0.15 && Math.abs(diff) < 0.9) stuck += 1; else stuck = 0;
            if (stuck > 20) {
                // slide past a jamb like walkToward does
                const side = stuck % 2 === 0 ? 1 : -1;
                player.moveBy((-dz / d) * speed * dt * side, (dx / d) * speed * dt * side);
            }
            if (stuck > 120) { hop += 1; stuck = 0; }
        };
        requestAnimationFrame(tick);
    }), { variant: VARIANT, shots: SHOTS });

    // crossings
    const F = data.frames;
    const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; };
    const crossings = [];
    for (let i = 1; i < F.length; i += 1) {
        if (F[i][2] === F[i - 1][2] || !F[i][2] || !F[i - 1][2]) continue;
        if (!(F[i][4] < 1.6)) continue; // an animated door right here
        const t = F[i][0];
        const window = (a, b) => F.filter((f) => f[0] >= t + a && f[0] <= t + b);
        const before = median(window(-600, -200).map((f) => f[1]));
        const after = median(window(800, 1200).map((f) => f[1]));
        const mid = window(-100, 450);
        if (!(before > 0) || !(after > 0) || mid.length < 5) continue;
        const min = Math.min(...mid.map((f) => f[1]));
        let step = 0;
        for (let k = 1; k < mid.length; k += 1) {
            const hi = Math.max(mid[k - 1][1], 1e-4);
            step = Math.max(step, (mid[k - 1][1] - mid[k][1]) / hi);
        }
        const reference = Math.min(before, after);
        crossings.push({
            level, frame: i, door: F[i][3], from: F[i - 1][2], to: F[i][2], openness: F[i][5], spotAt: F[i][6], near: F[i][11],
            before: +before.toFixed(4), after: +after.toFixed(4), min: +min.toFixed(4), dip: +(1 - min / reference).toFixed(3), step: +step.toFixed(3),
            inRoomAt: F[i][8],
        });
    }
    // crossings too close to each other share windows: keep them, they are real play
    const dips = crossings.map((c) => c.dip);
    const info = {
        level, frames: F.length, hops: data.hops, route: data.route, crossings: crossings.length,
        dipMedian: +median(dips).toFixed(3), dipMax: dips.length ? Math.max(...dips) : 0,
        dipsOver60: crossings.filter((c) => c.dip > 0.6).length, dipsOver40: crossings.filter((c) => c.dip > 0.4).length,
        stepMax: crossings.length ? Math.max(...crossings.map((c) => c.step)) : 0,
        spotAtMedian: +median(crossings.map((c) => c.spotAt)).toFixed(3),
        lumaMin: Math.min(...F.map((f) => f[1])),
    };
    perLevel.push(info);
    all.push(...crossings);
    console.log(JSON.stringify(info));
    writeFileSync(`${OUT}/frames-s${level}.json`, JSON.stringify(F));
    if (SHOTS) {
        // keep the frames around the three deepest crossings
        const worst = [...crossings].sort((a, b) => b.dip - a.dip).slice(0, 3);
        for (const c of worst) {
            for (const image of data.images) {
                if (image.frame >= c.frame - 12 && image.frame <= c.frame + 24 && (image.frame - c.frame) % 3 === 0) {
                    writeFileSync(`${OUT}/s${level}-${c.door}-f${String(image.frame - c.frame + 100).padStart(3, "0")}.jpg`, Buffer.from(image.url.split(",")[1], "base64"));
                }
            }
        }
    }
}
await browser.close();
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; };
const summary = {
    tag: TAG, quality: QUALITY, variant: VARIANT,
    crossings: all.length,
    dipMedian: +median(all.map((c) => c.dip)).toFixed(3),
    dipP90: +([...all.map((c) => c.dip)].sort((a, b) => a - b)[Math.floor(all.length * 0.9)] ?? 0).toFixed(3),
    dipMax: all.length ? Math.max(...all.map((c) => c.dip)) : 0,
    dipsOver60: all.filter((c) => c.dip > 0.6).length,
    dipsOver40: all.filter((c) => c.dip > 0.4).length,
    stepMax: all.length ? Math.max(...all.map((c) => c.step)) : 0,
    stepsOver40: all.filter((c) => c.step > 0.4).length,
    spotAtMedian: +median(all.map((c) => c.spotAt)).toFixed(3),
    spotAtMin: all.length ? Math.min(...all.map((c) => c.spotAt)) : 1,
    perLevel,
    errors,
};
writeFileSync(`${OUT}/result.json`, JSON.stringify({ summary, crossings: all }, null, 1));
console.log(JSON.stringify(summary, null, 1));
console.log("worst:", JSON.stringify([...all].sort((a, b) => b.dip - a.dip).slice(0, 8)));
console.log(`out: ${OUT}`);
