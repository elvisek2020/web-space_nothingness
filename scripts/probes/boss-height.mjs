// AI-1 probe (hotfix v7.1): every boss encounter of S1–S9, ≥ 60 s of fight per run, height sampled every tick.
//   run "open"   : sector cleared first → boss in the unlocked arena; fight in the arena (walk, corner, wall)
//                  and in the corridor outside; the boss is damaged down to ~15 % HP (enrage phases)
//   run "sealed" : terminal → arena entry → sealed arena with the sector's enemies alive; fight inside
// PROBE_PORT=4174 node scripts/probes/boss-height.mjs [levels=1..9] [seedBase]
import { launchTest, installV, save, SHOTS } from "./ai-lib.mjs";

const levels = (process.argv[2] ?? "1,2,3,4,5,6,7,8,9").split(",").map(Number);
const seedBase = process.argv[3] ? Number(process.argv[3]) : null;
const tag = seedBase === null ? "fixed" : `seed${seedBase}`;
const { browser, page, logs } = await launchTest({ seedBase });
await installV(page);

await page.evaluate(() => {
    const g = window.__game;
    const ctx = window.__ctx;
    const v = window.__v;
    const S = {};
    window.__s = S;
    S.reset = () => {
        S.t = 0;
        S.agents = new Map();
        S.events = [];
        S.minBossDist = Infinity;
    };
    const rec = (e) => {
        let r = S.agents.get(e.id);
        if (!r) {
            r = {
                id: e.id, type: e.type, boss: Boolean(e.definition.boss), radius: e.radius, stalker: Boolean(e.legacyStalker),
                frames: 0, lifted: 0, run: 0, maxRun: 0, maxLift: 0, maxLiftAt: null, airRuns: [],
                attackFrames: 0, attacks: {}, subs: {},
                sphereLowMax: -Infinity, sphereLowMaxAt: null, sphereHighFrames: 0, sphereFrames: 0,
                boneLowMax: -Infinity, boneFrames: 0,
                stalkerStates: {}, jumpRun: 0, maxJumpRun: 0, midAirRun: 0, maxMidAir: 0, groundSeen: false, afterGround: {},
                ventFrames: 0, minDist: Infinity, hp0: e.hp,
            };
            S.agents.set(e.id, r);
        }
        return r;
    };
    const tmp = { x: 0, y: 0, z: 0 };
    S.sample = (dt) => {
        S.t += dt;
        const floorY = v.world().floorY ?? 0;
        const p = v.pos();
        for (const e of v.m().enemies) {
            if (e.dead) continue;
            const r = rec(e);
            const q = e.group.position;
            const d = Math.hypot(q.x - p.x, q.z - p.z);
            r.minDist = Math.min(r.minDist, d);
            r.frames += 1;
            const sub = v.sub(e);
            r.subs[sub] = (r.subs[sub] ?? 0) + 1;
            if (e.attack) {
                r.attackFrames += 1;
                const key = `${e.attack.id}:${e.attack.phase}`;
                r.attacks[key] = (r.attacks[key] ?? 0) + 1;
            }
            if (e.inVent || e.vent?.active || e.ventLurk) {
                r.ventFrames += 1;
                continue;
            }
            const groundY = floorY + e.radius * 0.72;
            const lift = q.y - groundY;
            if (e.legacyStalker) {
                const st = e.stalkerState;
                r.stalkerStates[st] = (r.stalkerStates[st] ?? 0) + 1;
                if (st === "ground") r.groundSeen = true;
                if (r.groundSeen) r.afterGround[st] = (r.afterGround[st] ?? 0) + 1;
                if (st === "jump") {
                    r.jumpRun += dt;
                    r.maxJumpRun = Math.max(r.maxJumpRun, r.jumpRun);
                } else r.jumpRun = 0;
                // on the floor phase the body must be at ground height
                if (st === "ground") {
                    if (Math.abs(lift) > 0.03) {
                        r.lifted += 1;
                        r.run += dt;
                        r.maxRun = Math.max(r.maxRun, r.run);
                        if (lift > r.maxLift) {
                            r.maxLift = lift;
                            r.maxLiftAt = { t: +S.t.toFixed(2), sub, attack: e.attack ? `${e.attack.id}:${e.attack.phase}` : null, y: q.y };
                        }
                    } else r.run = 0;
                } else r.run = 0;
                // hanging in mid-air outside the jump / return arcs
                const hang = v.m()._stalkerHangY ? v.m()._stalkerHangY(e) : Infinity;
                const mid = st !== "jump" && st !== "return" && lift > 0.2 && q.y < hang - 0.2;
                if (mid) {
                    r.midAirRun += dt;
                    r.maxMidAir = Math.max(r.maxMidAir, r.midAirRun);
                } else r.midAirRun = 0;
            } else if (lift > 0.03) {
                r.lifted += 1;
                r.run += dt;
                r.maxRun = Math.max(r.maxRun, r.run);
                if (lift > r.maxLift) {
                    r.maxLift = lift;
                    r.maxLiftAt = { t: +S.t.toFixed(2), sub, attack: e.attack ? `${e.attack.id}:${e.attack.phase}` : null, airborne: Boolean(e.airborne), y: q.y, dist: d };
                }
            } else {
                if (r.run > 0) r.airRuns.push(+r.run.toFixed(3));
                r.run = 0;
            }
            if (lift < -0.03 && !e.legacyStalker) {
                r.below = (r.below ?? 0) + 1;
                r.minLift = Math.min(r.minLift ?? 0, lift);
            }
            if (e.definition.boss && e.rig) {
                S.minBossDist = Math.min(S.minBossDist, d);
                const spheres = e.rig.updateHitSpheres();
                let low = Infinity;
                for (let i = 0; i < spheres.length; i += 1) low = Math.min(low, spheres[i].y - spheres[i].r);
                low -= floorY;
                const stalkerAloft = e.legacyStalker && e.stalkerState !== "ground";
                if (!stalkerAloft) {
                    r.sphereFrames += 1;
                    if (low > 0.5) r.sphereHighFrames += 1;
                    if (low > r.sphereLowMax) {
                        r.sphereLowMax = low;
                        r.sphereLowMaxAt = { t: +S.t.toFixed(2), sub, attack: e.attack ? `${e.attack.id}:${e.attack.phase}` : null };
                    }
                    if (r.frames % 3 === 0 && e.rig.bones?.length) {
                        let bl = Infinity;
                        for (const bone of e.rig.bones) {
                            bone.updateWorldMatrix(true, false);
                            const y = bone.matrixWorld.elements[13];
                            if (y < bl) bl = y;
                        }
                        r.boneFrames += 1;
                        r.boneLowMax = Math.max(r.boneLowMax, bl - floorY);
                    }
                }
            }
        }
    };
    S.report = () => [...S.agents.values()].map((r) => {
        if (r.run > 0 && !r.stalker) r.airRuns.push(+r.run.toFixed(3));
        const e = v.agent(r.id);
        return {
            id: r.id, type: r.type, boss: r.boss, radius: r.radius,
            seconds: +(r.frames / 60).toFixed(1),
            liftedPct: +(100 * r.lifted / Math.max(1, r.frames)).toFixed(2),
            maxLift: +r.maxLift.toFixed(3), maxLiftAt: r.maxLiftAt, longestLifted: +r.maxRun.toFixed(2),
            airRuns: r.airRuns.length, airRunMax: r.airRuns.length ? Math.max(...r.airRuns) : 0,
            below: r.below ?? 0, minLift: +(r.minLift ?? 0).toFixed(3),
            attackSeconds: +(r.attackFrames / 60).toFixed(1), attacks: r.attacks, subs: r.subs,
            sphereLowMax: Number.isFinite(r.sphereLowMax) ? +r.sphereLowMax.toFixed(3) : null, sphereLowMaxAt: r.sphereLowMaxAt,
            sphereHighPct: r.sphereFrames ? +(100 * r.sphereHighFrames / r.sphereFrames).toFixed(2) : null,
            boneLowMax: Number.isFinite(r.boneLowMax) ? +r.boneLowMax.toFixed(3) : null,
            stalker: r.stalker ? { states: r.stalkerStates, maxJump: +r.maxJumpRun.toFixed(2), maxMidAir: +r.maxMidAir.toFixed(2), afterGround: r.afterGround } : undefined,
            ventSeconds: +(r.ventFrames / 60).toFixed(1), minDist: +r.minDist.toFixed(2),
            hpEnd: e && !e.dead ? +(e.hp / e.maxHp).toFixed(2) : "dead",
        };
    });
    /** Bosses alive (definition.boss). */
    S.bosses = () => v.living().filter((e) => e.definition.boss);
    S.nearestBoss = () => {
        const p = v.pos();
        let best = null;
        let bd = Infinity;
        for (const e of S.bosses()) {
            const d = Math.hypot(e.group.position.x - p.x, e.group.position.z - p.z);
            if (d < bd) { bd = d; best = e; }
        }
        return best;
    };
    /**
     * One phase: mode "stand" at (x, z) or "walk" a loop of points for `seconds`; samples every tick.
     * damage: fraction of max HP per second dealt to every boss (never below 12 %).
     * stopOnAttack: return early when a boss is in the active phase of an attack within 7 m.
     */
    S.phase = ({ name, seconds, points, teleport = false, damage = 0, stopOnAttack = false }) => {
        const dt = 1 / 60;
        if (teleport) g.setPlayerPos(points[0].x, points[0].z);
        let index = 0;
        let walker = v.walker(points[0].x, points[0].z);
        const t0 = S.t;
        let stopped = null;
        for (let f = 0; f < Math.round(seconds * 60); f += 1) {
            if (walker.step(dt) && points.length > 1) {
                index = (index + 1) % points.length;
                walker = v.walker(points[index].x, points[index].z);
            }
            const boss = S.nearestBoss();
            if (boss) v.lookAt(boss.group.position.x, boss.group.position.z);
            if (damage > 0) {
                for (const b of S.bosses()) {
                    if (b.hp / b.maxHp > 0.12) g.damageEnemyForTest(b.id, b.maxHp * damage * dt);
                }
            }
            g.tickGame(dt);
            S.sample(dt);
            if (stopOnAttack && boss?.attack && boss.attack.phase !== "recovery") {
                const p = v.pos();
                const d = Math.hypot(boss.group.position.x - p.x, boss.group.position.z - p.z);
                if (d < 7 && v.los(p.x, p.z, boss.group.position.x, boss.group.position.z)) {
                    stopped = { id: boss.id, attack: `${boss.attack.id}:${boss.attack.phase}`, d: +d.toFixed(2), y: +boss.group.position.y.toFixed(3) };
                    break;
                }
            }
        }
        ctx.session.gameRunning = false; // freeze between evaluate calls
        const boss = S.nearestBoss();
        if (boss) {
            const p = v.pos();
            const q = boss.group.position;
            g.setViewForTest(Math.atan2(-(q.x - p.x), -(q.z - p.z)), Math.max(-0.6, Math.min(0.3, Math.atan2(boss.radius * 0.72 - p.y, Math.max(1, Math.hypot(q.x - p.x, q.z - p.z))))));
        }
        g.renderFrames(2);
        return { name, seconds: +(S.t - t0).toFixed(1), stopped, player: { x: +v.pos().x.toFixed(1), z: +v.pos().z.toFixed(1), room: g.getPlayerRoomId() }, bosses: S.bosses().map(v.brief) };
    };
    /** Spots of the fight: arena loop, a corner, a wall, the corridor outside the arena door. */
    S.spots = () => {
        const rooms = g.getRooms();
        const arena = rooms.find((room) => room.isBoss);
        const b = arena.bounds;
        const cx = arena.center.x;
        const cz = arena.center.z;
        const hw = (b.maxX - b.minX) / 2;
        const hd = (b.maxZ - b.minZ) / 2;
        const loop = [[-0.55, -0.55], [0.55, -0.55], [0.55, 0.55], [-0.55, 0.55]].map(([fx, fz]) => v.pick(cx + fx * hw, cz + fz * hd, 0.5, 5)).filter(Boolean);
        const corner = v.pick(b.minX + 0.9, b.minZ + 0.9, 0.5, 4);
        const corner2 = v.pick(b.maxX - 0.9, b.maxZ - 0.9, 0.5, 4);
        const wall = v.pick(cx, b.maxZ - 0.8, 0.5, 4);
        const doors = g.getDoors().filter((door) => door.a === arena.id || door.b === arena.id);
        const outside = [];
        for (const door of doors) {
            const otherId = door.a === arena.id ? door.b : door.a;
            const other = rooms.find((room) => room.id === otherId);
            if (!other) continue;
            // direction out of the arena through the door
            const dx = door.x - cx;
            const dz = door.z - cz;
            const horizontal = door.axis === "x" ? false : true;
            const ox = Math.abs(dx) > Math.abs(dz) ? Math.sign(dx) : 0;
            const oz = Math.abs(dx) > Math.abs(dz) ? 0 : Math.sign(dz);
            const inside = v.pick(door.x - ox * 3.2, door.z - oz * 3.2, 0.5, 2.5);
            const near = v.pick(door.x + ox * 4, door.z + oz * 4, 0.5, 3);
            const far = v.pick(other.center.x, other.center.z, 0.5, 6);
            outside.push({ door: door.id, width: door.width, kind: door.kind, otherId, zone: other.zone, inside, near, far, horizontal });
        }
        return { arenaId: arena.id, bounds: b, loop, corner, corner2, wall, outside };
    };
});

const results = [];
for (const level of levels) {
    for (const mode of ["open", "sealed"]) {
        const t0 = Date.now();
        const setup = await page.evaluate(async ({ level, mode }) => {
            const g = window.__game;
            const ctx = window.__ctx;
            const v = window.__v;
            const S = window.__s;
            await g.skipToLevel(level, { spawnEnemies: true });
            g.setGodmode(true);
            g.unlockAllWeapons();
            g.tickGame(3.5);
            S.reset();
            const spots = S.spots();
            let how;
            if (mode === "open") {
                g.clearLivingEnemies();
                g.tickGame(0.05);
                how = "cleared first";
            } else {
                const ok = g.activateTerminalForTest();
                g.tickGame(0.2);
                how = `terminal ${ok}`;
            }
            ctx.session.gameRunning = false;
            return { spots, how, seed: g.getSpawnSeed(), boss: g.getBossState(), objectives: g.getObjectives?.() ?? null, enemies: g.getEnemies().length };
        }, { level, mode });
        const spots = setup.spots;
        const out = spots.outside.find((o) => o.near && o.far && o.inside) ?? spots.outside[0];
        const phases = [];
        const shot = async (name) => {
            const path = `${SHOTS}/ai1-${tag}-S${level}-${mode}-${name}.png`;
            await page.screenshot({ path });
            return path;
        };
        const run = async (spec) => {
            const r = await page.evaluate((s) => window.__s.phase(s), spec);
            phases.push(r);
            return r;
        };
        const shots = [];
        if (mode === "open") {
            // 1. step into the arena doorway area (the boss notices), stand
            await run({ name: "enter-stand", seconds: 6, points: [out.inside], teleport: true, damage: 0.014 });
            // 2. until the first attack: screenshot
            const hit = await run({ name: "until-attack", seconds: 8, points: [out.inside], damage: 0.014, stopOnAttack: true });
            if (hit.stopped) shots.push(await shot("attack"));
            // 3. walk a loop in the arena
            await run({ name: "arena-loop", seconds: 15, points: spots.loop, damage: 0.014 });
            // 4. corner
            await run({ name: "corner", seconds: 10, points: [spots.corner], damage: 0.014 });
            shots.push(await shot("corner"));
            // 5. wall
            await run({ name: "wall", seconds: 8, points: [spots.wall], damage: 0.014 });
            // 6. walk out to the corridor outside the arena, stand
            await run({ name: "corridor-near", seconds: 10, points: [out.near], damage: 0.014 });
            shots.push(await shot("corridor"));
            // 7. walk on (centre of the neighbouring zone) and back to the door
            await run({ name: "corridor-walk", seconds: 12, points: [out.far, out.near], damage: 0.014 });
            const hit2 = await run({ name: "corridor-attack", seconds: 6, points: [out.near], damage: 0.014, stopOnAttack: true });
            if (hit2.stopped) shots.push(await shot("corridor-attack"));
        } else {
            // walk in through the door, 4 m inside → the arena seals
            await run({ name: "approach", seconds: 0.5, points: [out.near], teleport: true });
            await run({ name: "enter", seconds: 5, points: [spots.loop[0] ?? out.inside] });
            await run({ name: "arena-loop", seconds: 20, points: spots.loop });
            const hit = await run({ name: "until-attack", seconds: 8, points: [spots.loop[0]], stopOnAttack: true });
            if (hit.stopped) shots.push(await shot("attack"));
            await run({ name: "corner2", seconds: 14, points: [spots.corner2 ?? spots.corner] });
            shots.push(await shot("corner"));
            await run({ name: "wall", seconds: 10, points: [spots.wall] });
            await run({ name: "loop-again", seconds: 10, points: spots.loop });
        }
        const report = await page.evaluate(() => ({ agents: window.__s.report(), t: window.__s.t, objectives: window.__game.getObjectives?.() ?? null, minBossDist: window.__s.minBossDist }));
        const bosses = report.agents.filter((a) => a.boss);
        const others = report.agents.filter((a) => !a.boss);
        const summary = {
            level, mode, tag, seed: setup.seed, how: setup.how, fightSeconds: +report.t.toFixed(1), wallMs: Date.now() - t0,
            sealed: report.objectives?.arenaSealed ?? null,
            bossTypes: bosses.map((b) => b.type), minBossDist: +report.minBossDist.toFixed(2),
            bosses, phases, shots,
            othersLifted: others.filter((a) => a.liftedPct > 0 || (a.stalker && a.stalker.maxMidAir > 0)).map((a) => ({ id: a.id, type: a.type, liftedPct: a.liftedPct, maxLift: a.maxLift, airRunMax: a.airRunMax, airRuns: a.airRuns, at: a.maxLiftAt, stalker: a.stalker })),
            othersCount: others.length,
            out: { door: out?.door, width: out?.width, zone: out?.zone },
        };
        results.push(summary);
        console.log(`S${level} ${mode}: ${summary.fightSeconds}s, bosses ${bosses.map((b) => `${b.type}#${b.id} lifted ${b.liftedPct}% max ${b.maxLift} run ${b.longestLifted}s sphereLowMax ${b.sphereLowMax} boneLowMax ${b.boneLowMax} atk ${b.attackSeconds}s minD ${b.minDist} hp ${b.hpEnd}${b.stalker ? ` stalker ${JSON.stringify(b.stalker)}` : ""}`).join(" | ")} sealed=${summary.sealed} (${summary.wallMs} ms)`);
        if (summary.othersLifted.length) console.log("   others lifted:", JSON.stringify(summary.othersLifted).slice(0, 900));
    }
}
console.log(save(`ai1-boss-height-${tag}.json`, results));
if (logs.length) console.log("page errors:", logs.slice(0, 10));
await browser.close();
