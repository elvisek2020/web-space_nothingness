// [C] Test API: enemies, spawning, the boss and the AI (05 §1.6, §3.8; 03 §18.2) over
// the enemy runtime (ai/runtime/enemy-manager.js). The factory reads ctx only inside
// the methods (importable and creatable in Node).
import { ENEMY_TYPES, LEVEL_COUNT, SPAWN_GRACE_SECONDS, SPAWN_SAFE_RADIUS } from "../config.js";
import { gameplayColliders, isInsideAnyCollider } from "../collision.js";
import { creatureModelInfo } from "../ai/models/catalog.js";
import { combatDefinition } from "../ai/runtime/enemy-agent.js";
import { LEVEL_THREATS_V7 } from "../config/level-threats.js";

function roundTo(value, digits = 3) {
    if (!Number.isFinite(value)) return value;
    const k = 10 ** digits;
    return Math.round(value * k) / k;
}

export function aiApi(ctx) {
    const world = () => ctx.level.world;
    const enemyManager = () => ctx.level?.enemies || null;
    const living = () => (enemyManager()?.enemies || []).filter((enemy) => !enemy.dead);
    const byId = (id) => living().find((enemy) => enemy.id === id) || null;

    function enemySummary(enemy) {
        const levelWorld = world();
        const position = enemy.group.position;
        return {
            id: enemy.id ?? null,
            type: enemy.type,
            family: enemy.family ?? null,
            state: enemy.stalkerState || null,
            aiState: enemy.aiState,
            aiSub: enemy.aiSub ?? null,
            awareness: roundTo(enemy.awareness ?? 0),
            tier: enemy.tier ?? null,
            inVent: Boolean(enemy.inVent),
            // C4: vent trip phase ("enter" | "travel" | "wait" | "rattle" | "exit"), "lurk" behind a grate, or null
            vent: enemy.vent?.active ? enemy.vent.phase : enemy.ventLurk ? "lurk" : null,
            heading: roundTo(enemy.heading ?? enemy.group.rotation.y),
            hp: roundTo(enemy.hp, 2),
            squadId: enemy.squadId ?? null,
            roomId: levelWorld.collision?.roomAt?.(position.x, position.z) ?? null,
            speed: roundTo(enemy.speed ?? 0),
            jumpElapsed: enemy.jumpElapsed ?? null,
            // C3: the telegraphed attack in progress, swarm members, sessile types
            attack: enemy.attack ? { id: enemy.attack.id, phase: enemy.attack.phase, t: roundTo(enemy.attack.t) } : null,
            members: enemy.swarm ? enemy.swarm.aliveCount : null,
            static: Boolean(enemy.static),
            maxDisplacement: roundTo(enemy.maxDisplacement ?? 0),
            position: { x: position.x, y: position.y, z: position.z },
            distanceFromStart: Math.hypot(
                position.x - levelWorld.playerStart.x,
                position.z - levelWorld.playerStart.z,
            ),
            insideCollider: isInsideAnyCollider(
                position,
                enemy.radius * 0.75,
                gameplayColliders(levelWorld.collision.colliders),
            ),
        };
    }

    return {
        /** Kills every living non-boss enemy (options.keep: spare that many, the oldest first). */
        clearLivingEnemies(options = {}) {
            const manager = enemyManager();
            let keep = Math.max(0, Math.floor(Number(options?.keep) || 0));
            (manager?.enemies || []).forEach((enemy) => {
                if (enemy.dead || enemy.definition.boss) return;
                if (keep > 0) {
                    keep -= 1;
                    return;
                }
                enemy.hp = 0;
                enemy.dead = true;
            });
            manager?._notifyCount?.();
            // Trigger boss spawn check via a tiny update tick.
            if (manager && !manager.bossSpawned) {
                const remaining = manager.enemies.filter((enemy) => !enemy.dead);
                if (remaining.length === 0) manager._spawnBoss();
            }
            return {
                remaining: manager?.enemies.filter((enemy) => !enemy.dead).length || 0,
                bossSpawned: Boolean(manager?.bossSpawned),
            };
        },
        rescueStuckEnemies: () => enemyManager()?.rescueStuckEnemies?.() || 0,
        getBossState() {
            const manager = enemyManager();
            const levelWorld = world();
            const bosses = (manager?.enemies || [])
                .filter((enemy) => !enemy.dead && enemy.definition.boss)
                .map((enemy) => ({
                    type: enemy.type,
                    position: {
                        x: enemy.group.position.x,
                        y: enemy.group.position.y,
                        z: enemy.group.position.z,
                    },
                    insideCollider: isInsideAnyCollider(
                        enemy.group.position,
                        enemy.radius * 0.75,
                        gameplayColliders(levelWorld.collision.colliders),
                    ),
                }));
            return {
                bossSpawned: Boolean(manager?.bossSpawned),
                arena: levelWorld.bossArena
                    ? {
                        x: levelWorld.bossArena.center.x,
                        z: levelWorld.bossArena.center.z,
                        roomId: levelWorld.bossArena.roomId ?? null,
                    }
                    : null,
                bosses,
            };
        },
        getSpawnRules: () => {
            const levelWorld = ctx.level?.world || null;
            return {
                safeRadius: SPAWN_SAFE_RADIUS,
                graceSeconds: SPAWN_GRACE_SECONDS,
                graceRemaining: enemyManager()?.graceRemaining || 0,
                playerStart: levelWorld
                    ? { x: levelWorld.playerStart.x, z: levelWorld.playerStart.z }
                    : null,
                seed: levelWorld?.seed ?? null,
                levelCount: LEVEL_COUNT,
            };
        },
        getSpawnSeed: () => ctx.level?.world?.seed ?? null,
        getSpawnPositions: () => living().map((enemy) => ({
            type: enemy.type,
            x: enemy.group.position.x,
            z: enemy.group.position.z,
        })),
        /** Living enemies (05 §3.8 + 03 §18.2: aiSub, awareness, tier, inVent, heading, hp, squadId, family). */
        getEnemies: () => living().map(enemySummary),
        provokeCeilingStalker() {
            const stalker = living().find((enemy) => enemy.definition.ceilingStalker);
            if (!stalker) return null;
            ctx.player.camera.position.x = stalker.group.position.x;
            ctx.player.camera.position.z = stalker.group.position.z;
            stalker.alertTimer = 5;
            stalker.stalkerState = "warning";
            stalker.stalkerTimer = 0.15;
            return {
                x: stalker.group.position.x,
                z: stalker.group.position.z,
                state: stalker.stalkerState,
            };
        },
        /**
         * AI statistics (05 §3.8: total, byState, movedSinceSpawn, perceptionMsAvg,
         * pathRequestsPerSecond; 03 §18.2: byTier, losRays, astar, dijkstra, aiMsAvg,
         * aiMsMax, inVent). `ceiling` = ceiling stalkers (not counted in movedSinceSpawn).
         * options.reset clears the per-frame maxima and timings first.
         */
        getAiStats(options = {}) {
            const manager = enemyManager();
            if (options?.reset) manager?.resetAiStats?.();
            return manager?.getAiStats() ?? null;
        },
        /** Emits a NoiseBus sample and lets the enemies hear it now; returns how many heard it. */
        emitNoise({ x, z, radius, kind = "gunshot", loudness = 1 } = {}) {
            const manager = enemyManager();
            if (!manager) return 0;
            return manager.emitNoise({ x, z, radius, kind, loudness });
        },
        /**
         * Spawns one enemy at (x, z). options: { elite } (05 §3.8) and the SpawnOpts of
         * 03 §3.1: { calmMode, state, heading, awareness, investigate }. Returns the id or null.
         */
        spawnEnemyForTest(type, x, z, options = {}) {
            const manager = enemyManager();
            if (!manager || !ENEMY_TYPES[type]) return null;
            const point = { x, y: 0, z };
            const { elite = false, ...spawnOptions } = options || {};
            const enemy = manager.spawn(type, point, Boolean(elite), spawnOptions);
            return enemy?.id ?? null;
        },
        /**
         * Damages enemy `id`; a kill is processed at once (score, combo). options:
         * { source = "test", burn: seconds of burning (flamethrower) }. Returns { killed, score }.
         */
        damageEnemyForTest(id, amount, options = {}) {
            const manager = enemyManager();
            const enemy = byId(id);
            if (!manager || !enemy) return { killed: false, score: ctx.player?.score ?? 0 };
            if (options?.burn > 0) {
                enemy.burnRemaining = Math.max(enemy.burnRemaining ?? 0, options.burn);
                enemy.burnDamage = Math.max(enemy.burnDamage ?? 0, 0.01);
            }
            const killed = manager.damageEnemy(enemy, amount, options?.source ?? "test");
            if (killed) {
                manager._removeDeadEnemies(ctx.player);
                if (!manager.bossSpawned && manager.started && manager.enemies.every((item) => item.dead)) {
                    manager._spawnBoss();
                }
            }
            return { killed: Boolean(killed), score: ctx.player?.score ?? 0 };
        },
        /** false = enemies neither see nor hear the player (05 §3.8, test N6). */
        setPerceptionEnabled(enabled) {
            const manager = enemyManager();
            manager?.setPerceptionEnabled?.(enabled);
            return Boolean(manager?.perceptionEnabled ?? true);
        },
        /** Every enemy type the runtime spawns (14). */
        getEnemyTypes: () => Object.keys(ENEMY_TYPES),
        /**
         * Rigs of the living enemies (v7, C2): geometry LOD, draw calls, vertices, the
         * material in use (shell | hit | burnt), charged glow, visibility and hit spheres.
         */
        getEnemyRigs() {
            return living().filter((enemy) => enemy.rig).map((enemy) => {
                const rig = enemy.rig;
                const materials = rig.materials;
                const shell = rig.shellMesh?.material;
                return {
                    id: enemy.id,
                    type: enemy.type,
                    elite: Boolean(enemy.elite),
                    lod: rig.lod,
                    drawCalls: rig.drawCalls,
                    vertices: rig.vertexCount,
                    material: shell === materials.hit ? "hit" : shell === materials.burnt ? "burnt" : "shell",
                    charged: rig.glowMesh?.material === materials.glowCharged && materials.glowCharged !== materials.glow,
                    visible: enemy.group.visible,
                    castShadow: Boolean(rig.shellMesh?.castShadow),
                    hitSpheres: rig.updateHitSpheres().map((sphere) => ({
                        name: sphere.name,
                        x: roundTo(sphere.x),
                        y: roundTo(sphere.y),
                        z: roundTo(sphere.z),
                        r: roundTo(sphere.r),
                    })),
                };
            });
        },
        /**
         * Balance of a type as the runtime plays it (the 12.1 numbers and the telegraphed
         * attacks of 12.2). null for unknown types.
         */
        getEnemyDefinition(type) {
            if (!ENEMY_TYPES[type]) return null;
            const definition = combatDefinition(type);
            return {
                type,
                label: definition.label,
                family: definition.family ?? null,
                hp: definition.hp,
                speed: definition.speed,
                radius: definition.radius,
                score: definition.score,
                attacks: [...(definition.attacks ?? [])],
                static: Boolean(definition.static),
                countsForClear: definition.countsForClear !== false,
            };
        },
        /** Sector population (1-based): LEVEL_THREATS_V7 with the no-vent stand-ins of the sector. */
        getLevelThreats(number) {
            const index = Math.max(1, Math.min(LEVEL_COUNT, Number(number) || 1)) - 1;
            const threat = LEVEL_THREATS_V7[index];
            const manager = enemyManager();
            const fit = (counts) => (manager?._availableThreats ? manager._availableThreats(counts) : { ...(counts || {}) });
            return {
                enemies: fit(threat.enemies),
                elite: fit(threat.elite),
                boss: threat.boss,
                bossEscort: { ...(threat.bossEscort || {}) },
            };
        },
        /** Static model facts of a type (vertices per LOD, draw calls, hit spheres). */
        getEnemyModelInfo: (type, elite = false) => (ENEMY_TYPES[type] ? creatureModelInfo(type, Boolean(elite)) : null),
        /** Corpses on the floor (v7): count and { type, age, dissolving } oldest first. */
        getCorpses() {
            const corpses = enemyManager()?.corpses;
            return {
                count: corpses?.count ?? 0,
                list: (corpses?.list ?? []).map((corpse) => ({
                    type: corpse.type,
                    x: roundTo(corpse.x),
                    z: roundTo(corpse.z),
                    age: roundTo(corpse.age),
                    dissolving: roundTo(corpse.dissolving),
                })),
            };
        },
        /** Makes enemy `id` notice the player; ceiling stalkers start their warning. */
        debugProvoke(id) {
            const manager = enemyManager();
            const enemy = byId(id);
            if (!manager || !enemy) return false;
            return manager.debugProvoke(enemy);
        },
        /**
         * Sends enemy `id` through the nearest vent (C4): walk to the grate, duct to the nearest
         * other exit ≥ 6 m away. Returns { id, entry, exit, entryPoint, exitPoint, walk, duct }
         * or null (no vents, an agent that cannot).
         */
        forceVentRoute(id) {
            const manager = enemyManager();
            const enemy = byId(id);
            return manager?.forceVentRoute && enemy ? manager.forceVentRoute(enemy) : null;
        },
        /**
         * What the hearing and navigation see between two points: sound distance along
         * the graph, walking distance, straight distance and line of sight.
         */
        probeHearing(from, to) {
            const manager = enemyManager();
            if (!manager || !from || !to) return null;
            return {
                soundDistance: roundTo(manager.soundDistance(from.x, from.z, to.x, to.z)),
                pathDistance: roundTo(manager.pathDistance(from.x, from.z, to.x, to.z)),
                euclid: roundTo(Math.hypot(to.x - from.x, to.z - from.z)),
                radiusScale: manager.hearing?.radiusScale ?? 1, // C4: gunshot radii × this on the v7 station
                // C4: the senses' line of sight (closed door leaves block it in the v7 world)
                lineOfSight: manager._sightClear(from.x, 1.2, from.z, to.x, 1.5, to.z),
            };
        },
    };
}
