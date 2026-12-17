// AI-3 probe (hotfix v7.1): a boss in a fight, the player leaves round a corner (≈15 m, ≈30 m walking distance, no line of
// sight from where the fight was) and into another room through a door. Time until the boss is within 5 m
// (melee) or attacks with a line of sight (ranged); every state the boss passes through; stalls.
// PROBE_PORT=4174 node scripts/probes/ai-pursuit.mjs [levels] [seedBase]
import { launchTest, installV, installMap, writeDataUrl, save, SHOTS } from "./ai-lib.mjs";
const levels = (process.argv[2] ?? "1,2,3,4,5,6,7,8,9").split(",").map(Number);
const seedBase = process.argv[3] ? Number(process.argv[3]) : null;
const label = process.env.VERIFY_LABEL ?? "after";
const tag = `${label}-${seedBase === null ? "fixed" : `seed${seedBase}`}`;
const { browser, page, logs } = await launchTest({ seedBase });
await installV(page);
await installMap(page);

const results = [];
for (const level of levels) {
    for (const kind of ["corner15", "corner30", "room-fits", "room-narrow"]) {
        const r = await page.evaluate(async ({ level, kind }) => {
            const g = window.__game, ctx = window.__ctx, v = window.__v;
            await g.skipToLevel(level, { spawnEnemies: true });
            g.setGodmode(true);
            g.tickGame(3.5);
            g.clearLivingEnemies();
            g.tickGame(0.05);
            const m = v.m();
            const graph = m.graph;
            const grid = m.nav.walkGrid;
            const clr = m.nav.clearance;
            const rooms = g.getRooms();
            const roomById = new Map(rooms.map((room) => [room.id, room]));
            const arena = rooms.find((room) => room.isBoss);
            const bosses = v.living().filter((e) => e.definition.boss);
            if (!bosses.length) return { level, kind, skipped: "no boss" };
            const boss = bosses[0];
            const bp = boss.group.position;
            const ranged = (boss.definition.attacks ?? boss.attackDefs ? Object.keys(boss.attackDefs ?? {}) : []).some((id) => /spit/.test(id));
            const dt = 1 / 60;
            let t = 0;
            const subs = {};
            const subLog = [];
            let lastSub = null;
            let attacks = 0;
            let attacksLos = 0;
            let lastAtk = false;
            const ring = [];
            let stallOpen = null;
            const stalls = [];
            let lastAttackT = -1e9;
            const tick = (track = true) => {
                v.lookAt(bp.x, bp.z);
                ctx.camera.updateMatrixWorld(); ctx.visibility?.refresh?.();
                g.tickGame(dt);
                t += dt;
                if (!track) return;
                const sub = v.sub(boss);
                subs[sub] = (subs[sub] ?? 0) + 1;
                if (sub !== lastSub) { subLog.push({ t: +t.toFixed(1), sub }); lastSub = sub; }
                const atk = Boolean(boss.attack);
                if (atk) lastAttackT = t;
                if (atk && !lastAtk) {
                    attacks += 1;
                    if (boss.perception?.losClear) attacksLos += 1;
                }
                lastAtk = atk;
                if (Math.round(t * 60) % 30 === 0) {
                    const p = v.pos();
                    ring.push({ x: bp.x, z: bp.z });
                    if (ring.length > 11) ring.shift();
                    const d = Math.hypot(bp.x - p.x, bp.z - p.z);
                    const still = ring.length >= 11 && Math.hypot(bp.x - ring[0].x, bp.z - ring[0].z) < 0.5;
                    const stalled = still && d > 5 && t - lastAttackT > 5;
                    if (stalled && !stallOpen) {
                        stallOpen = { from: +(t - 5).toFixed(1), to: null, x: +bp.x.toFixed(1), z: +bp.z.toFixed(1), d: +d.toFixed(1), sub, sees: Boolean(boss.perception?.losClear), navNode: boss.navNode, approachNode: boss.approachNode ?? null, room: v.world().collision.roomAt?.(bp.x, bp.z) ?? null };
                        stalls.push(stallOpen);
                    } else if (!stalled && stallOpen) { stallOpen.to = +t.toFixed(1); stallOpen = null; }
                }
            };
            // --- 1. the fight: the player walks up to the boss in its arena until it attacks (max 25 s)
            const centre = v.pick(arena.center.x, arena.center.z, 0.5, 6);
            const fightSpot = v.pick((centre.x + bp.x) / 2, (centre.z + bp.z) / 2, 0.5, 4) ?? centre;
            g.setPlayerPos(fightSpot.x, fightSpot.z);
            let fought = false;
            const engagedNow = () => Boolean(boss.brain?.fight) || boss.relentless || ["chase", "engage", "stalker:ground", "stalker:warning", "stalker:jump"].includes(v.sub(boss));
            for (let f = 0; f < 25 * 60 && !fought; f += 1) {
                if (f === 300 && !engagedNow()) g.damageEnemyForTest(boss.id, 1); // a shot wakes it
                if (boss.legacyStalker && f === 120 && boss.stalkerState === "patrol") { g.setPlayerPos(bp.x + 1.5, bp.z); }
                tick(false);
                if (attacks === 0 && boss.attack) fought = true;
                if (boss.attack) fought = true;
            }
            // a few more seconds of the fight
            for (let f = 0; f < 3 * 60; f += 1) tick(false);
            const fightState = { fought, sub: v.sub(boss), fight: Boolean(boss.brain?.fight), relentless: Boolean(boss.relentless), d: +Math.hypot(bp.x - v.pos().x, bp.z - v.pos().z).toFixed(1) };
            // --- 2. where to run: BFS distance field of the player over the walk grid
            const p0 = { x: v.pos().x, z: v.pos().z };
            const idx = (x, z) => {
                const c = Math.floor((x - grid.originX) / grid.cellSize + 1e-6);
                const rr = Math.floor((z - grid.originZ) / grid.cellSize + 1e-6);
                return c < 0 || rr < 0 || c >= grid.cols || rr >= grid.rows ? -1 : rr * grid.cols + c;
            };
            const ok = (k) => k >= 0 && grid.cells[k] === 1 && clr[k] >= 0.5 - 1e-6;
            const dist = new Float32Array(grid.cols * grid.rows).fill(-1);
            const s = idx(p0.x, p0.z);
            const queue = [s];
            dist[s] = 0;
            for (let h = 0; h < queue.length; h += 1) {
                const k = queue[h];
                const c = k % grid.cols;
                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    if ((dx < 0 && c === 0) || (dx > 0 && c === grid.cols - 1)) continue;
                    const u = k + dx + dz * grid.cols;
                    if (u < 0 || u >= dist.length || dist[u] >= 0 || !ok(u)) continue;
                    dist[u] = dist[k] + grid.cellSize;
                    queue.push(u);
                }
            }
            // the boss's reach on the graph (its nav class)
            const state = graph.createSearchState();
            graph.dijkstraBounded(boss.navNode, Infinity, { sizeClass: boss.navClass, canVent: false }, state);
            const zoneOf = (x, z) => {
                const id = v.world().collision.roomAt?.(x, z) ?? null;
                return { id, zone: id ? roomById.get(id)?.zone ?? null : null };
            };
            const cands = [];
            for (let i = 0; i < graph.N; i += 1) {
                const x = graph.x[i];
                const z = graph.z[i];
                const k = idx(x, z);
                if (k < 0 || dist[k] < 0 || !v.free(x, z, 0.5)) continue;
                const where = zoneOf(x, z);
                if (!where.id || where.id === arena.id) continue;
                const walk = dist[k] * 0.8; // 4-connected BFS overestimates the diagonal walk by up to √2
                const losFight = v.los(p0.x, p0.z, x, z) || v.los(bp.x, bp.z, x, z);
                cands.push({ i, x, z, room: where.id, zone: where.zone, walk, losFight, bossReach: state.reached(i), euclid: Math.hypot(x - p0.x, z - p0.z) });
            }
            let pool;
            if (kind === "corner15") pool = cands.filter((c) => !c.losFight && c.bossReach && c.zone !== "room" && c.walk >= 13 && c.walk <= 19).sort((a, c2) => Math.abs(a.walk - 15) - Math.abs(c2.walk - 15));
            else if (kind === "corner30") pool = cands.filter((c) => !c.losFight && c.bossReach && c.zone !== "room" && c.walk >= 26 && c.walk <= 38).sort((a, c2) => Math.abs(a.walk - 30) - Math.abs(c2.walk - 30));
            else if (kind === "room-fits") pool = cands.filter((c) => !c.losFight && c.bossReach && c.zone === "room" && c.walk >= 12 && c.walk <= 45).sort((a, c2) => a.walk - c2.walk);
            else pool = cands.filter((c) => !c.losFight && !c.bossReach && c.zone === "room" && c.walk >= 12 && c.walk <= 45).sort((a, c2) => a.walk - c2.walk);
            if (!pool.length && (kind === "corner15" || kind === "corner30")) {
                // no corridor node: any zone
                const [lo, hi, aim] = kind === "corner15" ? [13, 19, 15] : [26, 38, 30];
                pool = cands.filter((c) => !c.losFight && c.bossReach && c.walk >= lo && c.walk <= hi).sort((a, c2) => Math.abs(a.walk - aim) - Math.abs(c2.walk - aim));
            }
            if (!pool.length) return { level, kind, boss: boss.type, skipped: "no such place", fightState, cands: cands.length };
            const target = pool[0];
            // --- 3. run there, then stand; 60 s limit from leaving
            const walker = v.walker(target.x, target.z, 7.2);
            const leftAt = t;
            let arrivedAt = null;
            let within5At = null;
            let attackLosAt = null;
            const a0 = attacksLos;
            let minD = Infinity;
            let lostSightAt = null;
            const LIMIT = 60;
            const trail = [];
            for (let f = 0; f < LIMIT * 60; f += 1) {
                walker.step(dt);
                tick(true);
                const p = v.pos();
                const d = Math.hypot(bp.x - p.x, bp.z - p.z);
                if (arrivedAt === null && walker.done()) arrivedAt = +(t - leftAt).toFixed(1);
                if (lostSightAt === null && !boss.perception?.losClear && !v.los(bp.x, bp.z, p.x, p.z)) lostSightAt = +(t - leftAt).toFixed(1);
                if (arrivedAt !== null) {
                    minD = Math.min(minD, d);
                    if (within5At === null && d < 5) within5At = +(t - leftAt).toFixed(1);
                    if (attackLosAt === null && attacksLos > a0) attackLosAt = +(t - leftAt).toFixed(1);
                }
                if (f % 20 === 0) trail.push({ x: bp.x, z: bp.z });
                if (arrivedAt !== null && (ranged ? attackLosAt !== null : within5At !== null) && t - leftAt > arrivedAt + 3) break;
            }
            const p = v.pos();
            const calm = ["idle", "patrol", "wander", "investigate", "search", "suspicious", "stalker:patrol", "stalker:return"];
            const calmSeconds = {};
            for (const key of calm) if (subs[key]) calmSeconds[key] = +(subs[key] / 60).toFixed(1);
            const out = {
                level, kind, seed: g.getSpawnSeed(), boss: boss.type, ranged, navClass: boss.navClass, speed: boss.definition.speed ?? null, fightState,
                target: { node: target.i, x: +target.x.toFixed(1), z: +target.z.toFixed(1), room: target.room, zone: target.zone, walk: +target.walk.toFixed(1), euclid: +target.euclid.toFixed(1), bossReach: target.bossReach },
                arrivedAt, lostSightAt, within5At, attackLosAt, minD: +minD.toFixed(1), endD: +Math.hypot(bp.x - p.x, bp.z - p.z).toFixed(1),
                endSub: v.sub(boss), endSees: Boolean(boss.perception?.losClear), calmSeconds, subLog: subLog.slice(0, 30), stalls: stalls.map((st) => ({ ...st, to: st.to ?? +t.toFixed(1) })),
                seconds: +(t - leftAt).toFixed(1),
            };
            const failed = ranged ? attackLosAt === null : within5At === null;
            if (failed || Object.keys(calmSeconds).length) {
                const b = { minX: Math.min(p0.x, p.x, bp.x) - 8, maxX: Math.max(p0.x, p.x, bp.x) + 8, minZ: Math.min(p0.z, p.z, bp.z) - 8, maxZ: Math.max(p0.z, p.z, bp.z) + 8 };
                out.map = v.mapPng(b, [
                    { path: trail, color: "#e67e22" },
                    { x: p0.x, z: p0.z, r: 0.3, color: "#95a5a6", label: "fight" },
                    { x: bp.x, z: bp.z, r: boss.radius * 0.75, color: "#e74c3c", label: `boss ${v.sub(boss)}` },
                    { x: p.x, z: p.z, r: 0.45, color: "#2ecc71", label: "player", fill: true },
                ], 16);
            }
            ctx.session.gameRunning = false;
            return out;
        }, { level, kind });
        if (r.map) { r.mapFile = await writeDataUrl(`${SHOTS}/ai3-pursuit-${tag}-S${level}-${kind}.png`, r.map); delete r.map; }
        results.push(r);
        if (r.skipped) console.log(`S${level} ${kind}: ${r.boss ?? ""} skipped (${r.skipped})`);
        else console.log(`S${level} ${kind}: ${r.boss}${r.ranged ? " (ranged)" : ""} target ${r.target.zone} ${r.target.room} walk ${r.target.walk} m (reach ${r.target.bossReach}) | arrived ${r.arrivedAt}s lostSight ${r.lostSightAt}s | within5 ${r.within5At}s attackLos ${r.attackLosAt}s minD ${r.minD} endD ${r.endD} end ${r.endSub} | calm ${JSON.stringify(r.calmSeconds)} | stalls ${JSON.stringify(r.stalls)}`);
    }
}
console.log(save(`ai3-pursuit-${tag}.json`, results));
if (logs.length) console.log("page errors:", logs.slice(0, 5));
await browser.close();
