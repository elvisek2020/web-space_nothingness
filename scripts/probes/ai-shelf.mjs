// AI-2 probe (hotfix v7.1): "an enemy behind a shelf / an island of props with no line of sight to the player within 8 m".
// Situations are found in the live station (sight-blocking props inside rooms). For each situation and enemy type:
//   mode "approach": the player walks up to the far side of the prop, stands 10 s, fires 3 shots (away from the enemy),
//                    stands 12 s, then walks to and fro for 8 s.
//   mode "lost":     the enemy sees the player and chases; the player steps behind the prop and stands.
// Measured: seconds to notice, seconds to reach (melee ≤ 2.5 m or an attack; ranged: an attack with line of sight),
// the longest time the enemy stood (< 0.15 m/s) while it had a goal and was not attacking, path walked.
// PROBE_PORT=4174 node scripts/probes/ai-shelf.mjs [levels=1,3,5,9] [seedBase] [types=crawler,hunter,spitter] [maxSituationsPerLevel=4]
import { launchTest, installV, installMap, writeDataUrl, save, SHOTS } from "./ai-lib.mjs";
const levels = (process.argv[2] ?? "1,3,5,9").split(",").map(Number);
const seedBase = process.argv[3] && process.argv[3] !== "fixed" ? Number(process.argv[3]) : null;
const types = (process.argv[4] ?? "crawler,hunter,spitter").split(",");
const perLevel = Number(process.argv[5] ?? 4);
const label = process.env.VERIFY_LABEL ?? "after";
const tag = `${label}-${seedBase === null ? "fixed" : `seed${seedBase}`}`;
const { browser, page, logs } = await launchTest({ seedBase });
await installV(page);
await installMap(page);

await page.evaluate(() => {
    const g = window.__game, ctx = window.__ctx, v = window.__v;
    /** Body path on the walk grid with clearance ≥ r (BFS); length in metres or Infinity. */
    v.bodyWalk = (ax, az, bx, bz, r) => {
        const path = v.gridPath(ax, az, bx, bz, r);
        return path.length ? v.pathLen(path) : Infinity;
    };
    /** Situations of a sector: pairs (E enemy, P player) in one room, 3.5–7.5 m apart, a prop blocking the sight; one per room. */
    v.findShelves = (max) => {
        const world = v.world();
        const c2 = world.collision;
        const rooms = g.getRooms().filter((room) => room.zone === "room" && !room.isBoss && !room.isStart);
        const props = c2.colliders.filter((c) => c.type !== "wall" && !String(c.type).startsWith("door") && c.blocksSight);
        const segHits = (ax, az, bx, bz, c) => {
            // slab test of the segment against the AABB
            let t0 = 0, t1 = 1;
            const dx = bx - ax, dz = bz - az;
            for (const [p, d, lo, hi] of [[ax, dx, c.minX, c.maxX], [az, dz, c.minZ, c.maxZ]]) {
                if (Math.abs(d) < 1e-9) { if (p < lo || p > hi) return false; continue; }
                let u0 = (lo - p) / d, u1 = (hi - p) / d;
                if (u0 > u1) [u0, u1] = [u1, u0];
                t0 = Math.max(t0, u0); t1 = Math.min(t1, u1);
                if (t0 > t1) return false;
            }
            return true;
        };
        const out = [];
        for (const room of rooms) {
            if (out.length >= max) break;
            const b = room.bounds;
            const inRoom = props.filter((c) => c.maxX > b.minX && c.minX < b.maxX && c.maxZ > b.minZ && c.minZ < b.maxZ);
            if (!inRoom.length) continue;
            const Es = [], Ps = [];
            for (let x = b.minX + 0.75; x <= b.maxX - 0.75; x += 0.75) for (let z = b.minZ + 0.75; z <= b.maxZ - 0.75; z += 0.75) {
                if (c2.roomAt(x, z) !== room.id) continue;
                if (v.free(x, z, 0.9)) Es.push({ x, z });
                if (v.free(x, z, 0.5)) Ps.push({ x, z });
            }
            let best = null;
            for (const E of Es) for (const P of Ps) {
                const d = Math.hypot(E.x - P.x, E.z - P.z);
                if (d < 3.5 || d > 7.5) continue;
                if (best && d >= best.dist) continue;
                if (v.los(E.x, E.z, P.x, P.z) || v.los(P.x, P.z, E.x, E.z)) continue;
                const blocker = inRoom.find((c) => segHits(E.x, E.z, P.x, P.z, c));
                if (!blocker) continue;
                best = { E, P, dist: d, blocker };
            }
            if (!best) continue;
            const walk = v.bodyWalk(best.E.x, best.E.z, best.P.x, best.P.z, 0.7);
            if (!(walk < 35)) continue;
            const { E, P } = best;
            // S: where the player comes from (hidden from E, ≥ 5 m from P), preferably the whole approach hidden
            let S = null, Shidden = false, Q = null;
            const all = [...Ps];
            // door passages of the room as starting points too
            for (const door of g.getDoors().filter((dd) => dd.a === room.id || dd.b === room.id)) { const pt = v.pick(door.x, door.z, 0.5, 2); if (pt) all.push(pt); }
            for (const pt of all) {
                const dE = Math.hypot(pt.x - E.x, pt.z - E.z);
                const sees = v.los(E.x, E.z, pt.x, pt.z);
                if (!sees && dE > 6 && Math.hypot(pt.x - P.x, pt.z - P.z) > 5 && !Shidden) {
                    const path = v.gridPath(pt.x, pt.z, P.x, P.z, 0.5);
                    if (path.length && v.pathLen(path) < 25) {
                        const hidden = path.every((q2) => !v.los(E.x, E.z, q2.x, q2.z));
                        if (hidden || !S) { S = pt; Shidden = hidden; }
                    }
                }
                if (!Q && sees && dE >= 5 && dE <= 9) {
                    const path = v.gridPath(pt.x, pt.z, P.x, P.z, 0.5);
                    if (path.length && v.pathLen(path) < 14) Q = pt;
                }
            }
            const c = best.blocker;
            out.push({ room: room.id, roomType: room.type, prop: { type: c.type, w: +(c.maxX - c.minX).toFixed(1), d: +(c.maxZ - c.minZ).toFixed(1), top: c.top }, E, P, S: Shidden ? S : null, Q, dist: +best.dist.toFixed(1), walk: +walk.toFixed(1), hiddenApproach: Shidden });
        }
        return out;
    };
    v.CALM = new Set(["idle", "patrol", "wander", "dormant", "ambush", "feed", "rest", "sleep"]);
    /** One run. */
    v.shelfRun = (level, sit, type, mode) => {
        const m = v.m();
        const dt = 1 / 60;
        const player = ctx.player;
        const from = mode === "lost" ? sit.Q : sit.S ?? sit.P;
        g.setPlayerPos(from.x, from.z);
        // heading towards the prop (it stares at the shelf); "lost": towards the player
        const face = mode === "lost" ? sit.Q : sit.P;
        const heading = Math.atan2(face.x - sit.E.x, face.z - sit.E.z);
        const id = g.spawnEnemyForTest(type, sit.E.x, sit.E.z, { calmMode: "idle", heading });
        const e = v.agent(id);
        if (!e) return { error: "spawn failed" };
        const q = e.group.position;
        const spawnShift = +Math.hypot(q.x - sit.E.x, q.z - sit.E.z).toFixed(2);
        const ranged = Object.keys(e.attackDefs ?? {}).some((key) => /spit/.test(key));
        let t = 0;
        let noticedAt = null;
        let reachedAt = null;
        let sawAt = null;
        let attacks = 0;
        let lastAtk = false;
        let path = 0;
        let lx = q.x;
        let lz = q.z;
        let still = 0;
        let maxStill = 0;
        let maxStillAt = null;
        let calmAgainAt = null;
        const subLog = [];
        let lastSub = null;
        const trail = [];
        let minD = Infinity;
        let shots = 0;
        const tick = () => {
            v.lookAt(sit.P.x + (sit.P.x - sit.E.x), sit.P.z + (sit.P.z - sit.E.z)); // the player looks away from the enemy
            ctx.camera.updateMatrixWorld(); ctx.visibility?.refresh?.();
            g.tickGame(dt);
            t += dt;
            if (e.dead) return;
            const p = v.pos();
            const d = Math.hypot(q.x - p.x, q.z - p.z);
            minD = Math.min(minD, d);
            const sub = e.aiSub;
            if (sub !== lastSub) { subLog.push({ t: +t.toFixed(1), sub }); lastSub = sub; }
            const calm = v.CALM.has(sub);
            if (noticedAt === null && !calm) noticedAt = +t.toFixed(1);
            if (noticedAt !== null && reachedAt === null && calm && calmAgainAt === null) calmAgainAt = +t.toFixed(1);
            if (sawAt === null && e.perception?.losClear) sawAt = +t.toFixed(1);
            const atk = Boolean(e.attack);
            if (atk && !lastAtk) attacks += 1;
            lastAtk = atk;
            if (reachedAt === null && (ranged ? atk && e.perception?.losClear : d <= 2.5 || atk)) reachedAt = +t.toFixed(1);
            const step = Math.hypot(q.x - lx, q.z - lz);
            path += step;
            lx = q.x; lz = q.z;
            const hasGoal = !calm && !atk && reachedAt === null;
            if (hasGoal && step / dt < 0.15) {
                still += dt;
                if (still > maxStill) { maxStill = still; maxStillAt = { t: +t.toFixed(1), sub, d: +d.toFixed(1), move: e.intent?.move ?? null }; }
            } else still = 0;
            if (Math.round(t * 60) % 15 === 0) trail.push({ x: q.x, z: q.z });
        };
        const phases = [];
        const mark = (name) => phases.push({ name, t: +t.toFixed(1), sub: e.aiSub, aw: +(e.awareness ?? 0).toFixed(2), d: +Math.hypot(q.x - v.pos().x, q.z - v.pos().z).toFixed(1), noticedAt, reachedAt });
        const done = () => reachedAt !== null && t > reachedAt + 1;
        if (mode === "approach") {
            const w = v.walker(sit.P.x, sit.P.z, 7.2);
            for (let f = 0; f < 6 * 60 && !w.done(); f += 1) { w.step(dt); tick(); }
            mark("arrived");
            for (let f = 0; f < 10 * 60 && !done(); f += 1) tick();
            mark("stood 10 s");
            if (!done()) {
                // 3 shots away from the enemy
                for (let k = 0; k < 3; k += 1) {
                    v.lookAt(sit.P.x + (sit.P.x - sit.E.x), sit.P.z + (sit.P.z - sit.E.z));
                    if (player.shoot(ctx.noise.time + 100 * (k + 1))) shots += 1;
                    for (let f = 0; f < 24; f += 1) tick();
                }
                for (let f = 0; f < 12 * 60 && !done(); f += 1) tick();
                mark("after 3 shots + 12 s");
            }
            if (!done()) {
                // walking to and fro along the prop (2.5 m)
                const ax = sit.P.z - sit.E.z;
                const az = -(sit.P.x - sit.E.x);
                const n = Math.hypot(ax, az) || 1;
                const A = v.pick(sit.P.x + (ax / n) * 2.5, sit.P.z + (az / n) * 2.5, 0.5, 1.5) ?? sit.P;
                let w = v.walker(A.x, A.z, 4);
                let to = 0;
                for (let f = 0; f < 8 * 60 && !done(); f += 1) {
                    if (w.step(dt)) { to = 1 - to; w = v.walker(to ? sit.P.x : A.x, to ? sit.P.z : A.z, 4); }
                    tick();
                }
                mark("after walking 8 s");
            }
        } else {
            // the enemy has to see the player and chase (≤ 6 s), then the player steps behind the prop
            for (let f = 0; f < 6 * 60 && !(e.aiSub === "chase" || e.aiSub === "engage"); f += 1) tick();
            mark("seen");
            const chaseAt = e.aiSub === "chase" || e.aiSub === "engage" ? t : null;
            noticedAt = chaseAt === null ? noticedAt : +chaseAt.toFixed(1);
            reachedAt = null;
            const w = v.walker(sit.P.x, sit.P.z, 7.2);
            for (let f = 0; f < 4 * 60 && !w.done(); f += 1) { w.step(dt); tick(); }
            mark("behind the prop");
            for (let f = 0; f < 25 * 60 && !done(); f += 1) tick();
            mark("stood 25 s");
        }
        const p = v.pos();
        const result = {
            level, room: sit.room, roomType: sit.roomType, prop: sit.prop.type, type, mode, ranged, spawnShift, dist0: sit.dist, walk0: sit.walk,
            noticedAt, sawAt, reachedAt, calmAgainAt, attacks, shots, minD: +minD.toFixed(2), endD: +Math.hypot(q.x - p.x, q.z - p.z).toFixed(1), endSub: e.aiSub,
            path: +path.toFixed(1), maxStill: +maxStill.toFixed(1), maxStillAt, phases, subLog: subLog.slice(0, 24), seconds: +t.toFixed(1),
        };
        if (reachedAt === null || maxStill >= 10) {
            const bb = { minX: Math.min(sit.E.x, sit.P.x, q.x) - 7, maxX: Math.max(sit.E.x, sit.P.x, q.x) + 7, minZ: Math.min(sit.E.z, sit.P.z, q.z) - 7, maxZ: Math.max(sit.E.z, sit.P.z, q.z) + 7 };
            result.map = v.mapPng(bb, [
                { path: trail, color: "#e67e22" },
                { x: sit.E.x, z: sit.E.z, r: 0.25, color: "#95a5a6", label: "spawn" },
                { x: q.x, z: q.z, r: e.radius, color: "#e74c3c", label: `${type} ${e.aiSub}` },
                { x: p.x, z: p.z, r: 0.45, color: "#2ecc71", label: "player", fill: true },
            ], 26);
        }
        // remove the enemy
        g.damageEnemyForTest(id, 1e6);
        for (let f = 0; f < 10; f += 1) g.tickGame(dt);
        return result;
    };
});

const results = [];
const situations = [];
for (const level of levels) {
    const sits = await page.evaluate(async ({ level, perLevel }) => {
        const g = window.__game, ctx = window.__ctx, v = window.__v;
        await g.skipToLevel(level);
        g.setGodmode(true);
        g.unlockAllWeapons();
        g.tickGame(0.5);
        const list = v.findShelves(perLevel);
        ctx.session.gameRunning = false;
        return { seed: g.getSpawnSeed(), list };
    }, { level, perLevel });
    console.log(`S${level} seed ${sits.seed}: ${sits.list.length} situations: ${sits.list.map((s) => `${s.room}/${s.roomType}/${s.prop.type} ${s.dist} m (walk ${s.walk} m)${s.Q ? "" : " noQ"}${s.hiddenApproach ? "" : " teleport"}`).join("; ")}`);
    for (const [index, sit] of sits.list.entries()) {
        situations.push({ level, ...sit });
        for (const type of types) {
            for (const mode of ["approach", "lost"]) {
                if (mode === "lost" && !sit.Q) continue;
                const r = await page.evaluate(async ({ level, sit, type, mode }) => {
                    const g = window.__game, ctx = window.__ctx, v = window.__v;
                    // a fresh sector for every run: no leftovers (corpses, alert states, noise)
                    await g.skipToLevel(level);
                    g.setGodmode(true);
                    g.unlockAllWeapons();
                    g.tickGame(0.3);
                    const out = v.shelfRun(level, sit, type, mode);
                    ctx.session.gameRunning = false;
                    return out;
                }, { level, sit, type, mode });
                if (r.map) { r.mapFile = await writeDataUrl(`${SHOTS}/ai2-shelf-${tag}-S${level}-${index}-${type}-${mode}.png`, r.map); delete r.map; }
                results.push({ situation: `S${level}#${index}`, ...r });
                const flag = r.error ? "ERROR" : r.reachedAt === null ? "NOT REACHED" : r.maxStill >= 10 ? "STOOD ≥10 s" : "ok";
                console.log(`   S${level}#${index} ${sit.room} ${sit.prop.type} ${type} ${mode}: ${flag} noticed ${r.noticedAt}s reached ${r.reachedAt}s attacks ${r.attacks} minD ${r.minD} path ${r.path} m maxStill ${r.maxStill}s ${r.maxStillAt ? JSON.stringify(r.maxStillAt) : ""} end ${r.endSub}/${r.endD} m calmAgain ${r.calmAgainAt} shots ${r.shots} | ${(r.subLog ?? []).map((s) => `${s.t}:${s.sub}`).join(" ")}`);
            }
        }
    }
}
const ok = results.filter((r) => r.reachedAt !== null);
const summary = {};
for (const r of results) {
    const key = `${r.type}/${r.mode}`;
    summary[key] ??= { n: 0, noticed: 0, reached: 0, stood10: 0, reachTimes: [] };
    summary[key].n += 1;
    if (r.noticedAt !== null) summary[key].noticed += 1;
    if (r.reachedAt !== null) { summary[key].reached += 1; summary[key].reachTimes.push(r.reachedAt); }
    if (r.maxStill >= 10) summary[key].stood10 += 1;
}
for (const [key, s] of Object.entries(summary)) {
    s.reachTimes.sort((a, b) => a - b);
    console.log(`${key}: n ${s.n}, noticed ${s.noticed}, reached ${s.reached}, stood ≥ 10 s ${s.stood10}, reach median ${s.reachTimes[Math.floor(s.reachTimes.length / 2)] ?? "-"} s, max ${s.reachTimes[s.reachTimes.length - 1] ?? "-"} s`);
}
console.log(`total ${results.length}, reached ${ok.length}`);
console.log(save(`ai2-shelf-${tag}.json`, { situations, results, summary }));
if (logs.length) console.log("page errors:", logs.slice(0, 5));
await browser.close();
