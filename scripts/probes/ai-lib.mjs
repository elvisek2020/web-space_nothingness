// Shared helpers of the AI probes (ai-shelf, ai-pursuit, boss-height): test page launch, seeds, in-page tools.
import { chromium, GPU_ARGS, OUT_ROOT, DEFAULT_PORT } from "./lib.mjs";
import { mkdirSync, writeFileSync } from "node:fs";

export const PORT = DEFAULT_PORT;
export const BASE = `http://127.0.0.1:${PORT}`;
export const DIR = `${OUT_ROOT}/ai`;
export const OUT = `${DIR}/out`;
export const SHOTS = `${DIR}/shots`;
mkdirSync(OUT, { recursive: true });
mkdirSync(SHOTS, { recursive: true });

export { GPU_ARGS };

/** Test page (?test=1&render=full). seedBase: overrides FIXED_TEST_SEED in the browser only (route patch). */
export async function launchTest({ width = 1280, height = 720, seedBase = null, quality = "high" } = {}) {
    const browser = await chromium.launch({ headless: true, args: GPU_ARGS, channel: "chromium" });
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.route("**/test-api/index.js*", async (route) => {
        const response = await route.fetch();
        let body = await response.text();
        if (!body.includes("window.__game = createTestApi(ctx);")) throw new Error("test-api/index.js: hook not found");
        body = body.replace("window.__game = createTestApi(ctx);", "window.__game = createTestApi(ctx); window.__ctx = ctx;");
        await route.fulfill({ response, body });
    });
    if (seedBase !== null) {
        await page.route("**/game/level-runtime.js*", async (route) => {
            const response = await route.fetch();
            let body = await response.text();
            const needle = "if (ctx.flags.test) return FIXED_TEST_SEED + index;";
            if (!body.includes(needle)) throw new Error("level-runtime.js: seed hook not found");
            body = body.replace(needle, `if (ctx.flags.test) return ${Number(seedBase)} + index;`);
            await route.fulfill({ response, body });
        });
    }
    const logs = [];
    page.on("console", (m) => { if (m.type() === "error") logs.push(`[error] ${m.text().slice(0, 300)}`); });
    page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
    await page.addInitScript((q) => {
        sessionStorage.setItem("player_name", "Sonda");
        localStorage.setItem("orion_quality", q);
    }, quality);
    await page.goto(`${BASE}/?test=1&render=full`);
    await page.waitForFunction(() => typeof window.__game?.waitReady === "function");
    await page.evaluate(() => window.__game.waitReady());
    return { browser, context, page, logs };
}

export function save(name, data) {
    const path = `${OUT}/${name}`;
    writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data, null, 1));
    return path;
}

/** In-page helpers: window.__v (walk-grid BFS for the player, free-spot search, samplers). */
export async function installV(page) {
    await page.evaluate(() => {
        const g = window.__game;
        const ctx = window.__ctx;
        const v = {};
        v.m = () => ctx.level.enemies;
        v.world = () => ctx.level.world;
        v.pos = () => ctx.player.camera.position;
        v.free = (x, z, r = 0.5) => {
            const c = ctx.level.world.collision;
            return c.isWalkable(x, z) && !c.isBlocked(x, z, r);
        };
        v.pick = (x, z, r = 0.5, maxR = 6) => {
            for (let rad = 0; rad <= maxR; rad += 0.25) {
                const n = rad === 0 ? 1 : 16;
                for (let a = 0; a < n; a += 1) {
                    const px = x + Math.cos((a * Math.PI * 2) / n) * rad;
                    const pz = z + Math.sin((a * Math.PI * 2) / n) * rad;
                    if (v.free(px, pz, r)) return { x: px, z: pz };
                }
            }
            return null;
        };
        /** BFS over the AI walk grid (4-connected, clearance ≥ r). Returns cell centres + the target, [] when none. */
        v.gridPath = (ax, az, bx, bz, r = 0.5) => {
            const m = v.m();
            const grid = m.nav.walkGrid;
            const clr = m.nav.clearance;
            const cell = grid.cellSize;
            const idx = (x, z) => {
                const c = Math.floor((x - grid.originX) / cell + 1e-6);
                const rr = Math.floor((z - grid.originZ) / cell + 1e-6);
                return c < 0 || rr < 0 || c >= grid.cols || rr >= grid.rows ? -1 : rr * grid.cols + c;
            };
            const ok = (k) => k >= 0 && grid.cells[k] === 1 && clr[k] >= r - 1e-6;
            const nearestOk = (x, z) => {
                const k0 = idx(x, z);
                if (k0 < 0) return -1;
                if (ok(k0)) return k0;
                let best = -1;
                let bd = Infinity;
                const c0 = k0 % grid.cols;
                const r0 = (k0 - c0) / grid.cols;
                for (let dz = -5; dz <= 5; dz += 1) for (let dx = -5; dx <= 5; dx += 1) {
                    const c = c0 + dx;
                    const rr = r0 + dz;
                    if (c < 0 || rr < 0 || c >= grid.cols || rr >= grid.rows) continue;
                    const k = rr * grid.cols + c;
                    if (!ok(k)) continue;
                    const d = dx * dx + dz * dz;
                    if (d < bd) { bd = d; best = k; }
                }
                return best;
            };
            const s = nearestOk(ax, az);
            const t = nearestOk(bx, bz);
            if (s < 0 || t < 0) return [];
            const prev = new Int32Array(grid.cols * grid.rows).fill(-2);
            const queue = [s];
            prev[s] = -1;
            for (let h = 0; h < queue.length; h += 1) {
                const k = queue[h];
                if (k === t) break;
                const c = k % grid.cols;
                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    if ((dx < 0 && c === 0) || (dx > 0 && c === grid.cols - 1)) continue;
                    const u = k + dx + dz * grid.cols;
                    if (u < 0 || u >= prev.length || prev[u] !== -2 || !ok(u)) continue;
                    prev[u] = k;
                    queue.push(u);
                }
            }
            if (prev[t] === -2) return [];
            const out = [];
            for (let k = t; k >= 0; k = prev[k]) {
                const c = k % grid.cols;
                const rr = (k - c) / grid.cols;
                out.push({ x: grid.originX + (c + 0.5) * cell, z: grid.originZ + (rr + 0.5) * cell });
            }
            out.reverse();
            out.push({ x: bx, z: bz });
            return out;
        };
        v.pathLen = (path) => {
            let s = 0;
            for (let i = 1; i < path.length; i += 1) s += Math.hypot(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z);
            return s;
        };
        /** One frame of the player walking towards (x, z) through the real player collision. */
        v.stepTowards = (x, z, speed = 7.2, dt = 1 / 60) => {
            const p = v.pos();
            const dx = x - p.x;
            const dz = z - p.z;
            const d = Math.hypot(dx, dz);
            if (d < 0.1) return d;
            const step = Math.min(d, speed * dt);
            ctx.player.moveBy((dx / d) * step, (dz / d) * step);
            return d - step;
        };
        v.lookAt = (x, z) => {
            const p = v.pos();
            g.setViewForTest(Math.atan2(-(x - p.x), -(z - p.z)), 0);
        };
        /** Walker object: follow a grid path one frame per call. */
        v.walker = (tx, tz, speed = 7.2) => {
            const p = v.pos();
            const path = v.gridPath(p.x, p.z, tx, tz, 0.5);
            let i = 0;
            return {
                path,
                done: () => i >= path.length,
                step: (dt = 1 / 60) => {
                    if (i >= path.length) return true;
                    while (i < path.length - 1 && Math.hypot(path[i].x - v.pos().x, path[i].z - v.pos().z) < 0.45) i += 1;
                    const left = v.stepTowards(path[i].x, path[i].z, speed, dt);
                    if (left < 0.2) i += 1;
                    return i >= path.length;
                },
            };
        };
        v.agent = (id) => v.m().enemies.find((e) => e.id === id) ?? null;
        v.living = () => v.m().enemies.filter((e) => !e.dead);
        v.sub = (e) => (e.legacyStalker ? `stalker:${e.stalkerState}` : e.aiSub);
        v.brief = (e) => {
            const p = v.pos();
            const q = e.group.position;
            return {
                id: e.id, type: e.type, sub: v.sub(e), aw: +(e.awareness ?? 0).toFixed(2),
                x: +q.x.toFixed(2), y: +q.y.toFixed(2), z: +q.z.toFixed(2),
                d: +Math.hypot(q.x - p.x, q.z - p.z).toFixed(2),
                speed: +(e.speed ?? 0).toFixed(2), move: e.intent?.move ?? null,
                blocked: +(e.loco?.blocked ?? 0).toFixed(2), sees: Boolean(e.perception?.losClear),
                attack: e.attack ? `${e.attack.id}:${e.attack.phase}` : null,
                room: v.world().collision.roomAt?.(q.x, q.z) ?? null,
            };
        };
        v.los = (ax, az, bx, bz) => v.m()._sightClear(ax, 1.2, az, bx, 1.5, bz);
        window.__v = v;
    });
}

/** Adds window.__v.mapPng(bounds, marks, scale): a top-down debug map (colliders, nav nodes, marks) as a PNG data URL. */
export async function installMap(page) {
    await page.evaluate(() => {
        const v = window.__v;
        v.mapPng = (b, marks = [], scale = 24, opts = {}) => {
            const W = Math.ceil((b.maxX - b.minX) * scale);
            const H = Math.ceil((b.maxZ - b.minZ) * scale);
            const canvas = document.createElement("canvas");
            canvas.width = W;
            canvas.height = H;
            const c = canvas.getContext("2d");
            const X = (x) => (x - b.minX) * scale;
            const Z = (z) => (z - b.minZ) * scale;
            c.fillStyle = "#101418";
            c.fillRect(0, 0, W, H);
            const m = v.m();
            const grid = m.nav.walkGrid;
            // walkable cells
            for (let r = 0; r < grid.rows; r += 1) for (let col = 0; col < grid.cols; col += 1) {
                const x = grid.originX + col * grid.cellSize;
                const z = grid.originZ + r * grid.cellSize;
                if (x + grid.cellSize < b.minX || x > b.maxX || z + grid.cellSize < b.minZ || z > b.maxZ) continue;
                const k = r * grid.cols + col;
                if (grid.cells[k] !== 1) continue;
                let fill = "#26303a";
                if (opts.cellColor) fill = opts.cellColor(k, x + grid.cellSize / 2, z + grid.cellSize / 2) ?? fill;
                c.fillStyle = fill;
                c.fillRect(X(x) + 0.5, Z(z) + 0.5, grid.cellSize * scale - 1, grid.cellSize * scale - 1);
            }
            for (const col of v.world().collision.colliders) {
                if (col.maxX < b.minX || col.minX > b.maxX || col.maxZ < b.minZ || col.minZ > b.maxZ) continue;
                c.fillStyle = col.type === "wall" ? "#8a8f96" : String(col.type).startsWith("door") ? "#c0392b" : "#b9772a";
                c.fillRect(X(col.minX), Z(col.minZ), (col.maxX - col.minX) * scale, (col.maxZ - col.minZ) * scale);
                if (col.type !== "wall" && (col.maxX - col.minX) * scale > 40) {
                    c.fillStyle = "#000";
                    c.font = "10px monospace";
                    c.fillText(col.type, X(col.minX) + 2, Z(col.minZ) + 11);
                }
            }
            const graph = m.graph;
            if (opts.nodes !== false) {
                for (let i = 0; i < graph.N; i += 1) {
                    const x = graph.x[i];
                    const z = graph.z[i];
                    if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
                    c.fillStyle = opts.nodeColor ? opts.nodeColor(i) ?? "#5dade2" : "#5dade2";
                    c.beginPath();
                    c.arc(X(x), Z(z), 3, 0, Math.PI * 2);
                    c.fill();
                }
            }
            for (const mk of marks) {
                c.strokeStyle = mk.color ?? "#fff";
                c.fillStyle = mk.color ?? "#fff";
                c.lineWidth = 2;
                if (mk.path) {
                    c.beginPath();
                    mk.path.forEach((pt, i) => (i ? c.lineTo(X(pt.x), Z(pt.z)) : c.moveTo(X(pt.x), Z(pt.z))));
                    c.stroke();
                    continue;
                }
                c.beginPath();
                c.arc(X(mk.x), Z(mk.z), Math.max(3, (mk.r ?? 0.3) * scale), 0, Math.PI * 2);
                if (mk.fill) c.fill();
                else c.stroke();
                if (mk.label) {
                    c.font = "12px monospace";
                    c.fillText(mk.label, X(mk.x) + (mk.r ?? 0.3) * scale + 3, Z(mk.z) + 4);
                }
            }
            return canvas.toDataURL("image/png");
        };
    });
}

export async function writeDataUrl(path, dataUrl) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path, Buffer.from(dataUrl.split(",")[1], "base64"));
    return path;
}
