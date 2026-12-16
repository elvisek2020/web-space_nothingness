// [C] Base of the enemy manager (ai/runtime/enemy-manager.js#EnemyManagerV7 extends it):
// the shared state, the ceiling stalker cycle, acid pooling, damage helpers and disposal.
// F2 removed the legacy v6 manager paths (waves, ground movement, octagon segments,
// NavRouter, alertBySound); the v7 runtime overrides everything else.
import * as THREE from "three";
import { FEATURES } from "./config.js";

// Shared invariants (MOVE_RADIUS_RATIO > STUCK_PROBE_RATIO, boss summon cap, airlock
// ratio, headingTowards = Object3D.lookAt on XZ) live in ai/runtime/constants.js
// since C1; this module keeps exporting them (tests and systems import them here).
import {
    AIRLOCK_BOSS_DAMAGE_RATIO,
    headingTowards,
    MAX_BOSS_SUMMONS,
    MOVE_RADIUS_RATIO,
    STUCK_PROBE_RATIO,
} from "./ai/runtime/constants.js";

export { AIRLOCK_BOSS_DAMAGE_RATIO, headingTowards, MAX_BOSS_SUMMONS, MOVE_RADIUS_RATIO, STUCK_PROBE_RATIO };
import {
    bossGroundY,
    calculateBallisticVelocity,
    clampBallisticY,
    limitArcPeak,
    positionOnBallisticArc,
    STALKER_STATES,
} from "./stalker-physics.js";
import { disposeObject3D } from "./visual-utils.js";

// Scratch vectors of the stalker cycle (no allocation per frame, PERF-4).
const _stalkerDir = new THREE.Vector3();
const _stalkerStep = new THREE.Vector3();

export class EnemyManager {
    constructor(scene, levelConfig, world, quality, audio, callbacks = {}) {
        this.scene = scene;
        this.levelConfig = levelConfig;
        this.world = world;
        this.quality = quality;
        this.audio = audio;
        this.callbacks = callbacks;
        this.enemies = [];
        this.acidProjectiles = [];
        this.acidPool = [];
        this.effects = [];
        this.bossSpawned = false;
        this.bossDefeated = false;
        this.completed = false;
        this.started = false;
        this.spawnCursor = 0;
        this.randomSeed = levelConfig.number * 101;
        this.graceRemaining = 0;
        this.clock = 0;
        this.reinforcementWaves = 0;
        /** LightPool (05 §4.4); the acid projectiles of stream C carry no light since C2. */
        this.lights = null;
        /** Stable enemy ids (05 §3.8 getEnemies().id); the v7 runtime uses the same counter. */
        this.nextId = 1;
    }

    _random() {
        this.randomSeed = (this.randomSeed * 9301 + 49297) % 233280;
        return this.randomSeed / 233280;
    }

    rescueStuckEnemies() {
        let rescued = 0;
        this.enemies.forEach((enemy) => {
            if (enemy.dead) return;
            if (this._rescueIfStuck(enemy)) rescued += 1;
        });
        return rescued;
    }

    _source(enemy) {
        return { position: enemy.group.position.clone(), label: enemy.definition.label };
    }

    _checkEnrage(enemy) {
        const rage = FEATURES.bossRage;
        if (!enemy.definition.boss || enemy.enraged || enemy.hp > enemy.maxHp * rage.hpRatio) return;
        enemy.enraged = true;
        enemy.speedMultiplier *= rage.speedMultiplier;
        enemy.cooldownMultiplier *= rage.cooldownMultiplier;
        this.audio?.bossAlarm?.();
        this.callbacks.onBossEnraged?.(enemy.definition.label);
    }

    _face(enemy, dx, dz) {
        if (Math.abs(dx) + Math.abs(dz) < 1e-6) return;
        enemy.group.rotation.set(0, headingTowards(dx, dz), enemy.group.rotation.z);
    }

    _faceTarget(enemy, target) {
        this._face(enemy, target.x - enemy.group.position.x, target.z - enemy.group.position.z);
    }

    /**
     * Route of a ceiling stalker towards the player while it is out of leap range
     * (hunt mode, GAME-3): fills this._stalkerRouteDir with a unit XZ direction and
     * returns true, or false (crawl straight at a heard shot as before). The v7 manager
     * follows the flow field along the navigation graph.
     */
    _stalkerRoute() {
        return false;
    }

    _updateCeilingStalker(enemy, delta, elapsed, player) {
        const definition = enemy.definition;
        const playerPosition = player.camera.position;
        const position = enemy.group.position;
        const floorY = bossGroundY(enemy.radius, this.world.floorY ?? 0);
        const ceilingY = this.world.ceilingY ?? definition.ceilingY;
        const model = enemy.group.userData.model;
        const toX = playerPosition.x - position.x;
        const toZ = playerPosition.z - position.z;
        const horizontalDistance = Math.hypot(toX, toZ);
        // unit XZ direction to the player (zero when on top of it, like Vector3.normalize)
        const direction = _stalkerDir.set(toX, 0, toZ).normalize();

        enemy.stalkerTimer -= delta;
        enemy.soundTimer -= delta;
        if (enemy.alertTimer > 0) enemy.alertTimer = Math.max(0, enemy.alertTimer - delta);

        if (enemy.stalkerState === STALKER_STATES.PATROL) {
            position.y = definition.ceilingY;
            model.rotation.z = Math.PI;
            if (horizontalDistance > definition.detectionRange) {
                if (this._stalkerRoute(enemy, delta)) {
                    // hunt mode: crawl along the ceiling by the graph towards the player
                    enemy.patrolDirection.set(this._stalkerRouteDir.x, 0, this._stalkerRouteDir.z);
                } else if (enemy.alertTimer > 0) {
                    // Heard a shot but too far to leap: crawl along the ceiling towards it.
                    enemy.patrolDirection.set(direction.x, 0, direction.z);
                }
            }
            const beforeX = position.x;
            const beforeZ = position.z;
            this._moveEnemy(
                enemy,
                _stalkerStep.copy(enemy.patrolDirection).multiplyScalar(definition.patrolSpeed * delta),
            );
            const movedX = position.x - beforeX;
            const movedZ = position.z - beforeZ;
            if (movedX * movedX + movedZ * movedZ < 0.0001) {
                enemy.patrolDirection.set(
                    this._random() - 0.5,
                    0,
                    this._random() - 0.5,
                ).normalize();
            }
            this._faceTarget(enemy, playerPosition);
            this._animate(enemy, elapsed * 1.2);
            if (enemy.soundTimer <= 0) {
                this.audio?.ceilingScratch(position);
                enemy.soundTimer = 1.2 + this._random() * 1.6;
            }
            const inLeapRange = horizontalDistance <= definition.detectionRange;
            const rested = enemy.stalkerTimer <= 0;
            if (
                rested
                && inLeapRange
                && (enemy.alertTimer > 0 || this._stalkerSeesPlayer(enemy, player))
            ) {
                enemy.stalkerState = STALKER_STATES.WARNING;
                enemy.stalkerTimer = definition.warningDuration;
                this.audio?.ceilingScreech(position);
            }
            return;
        }

        if (enemy.stalkerState === STALKER_STATES.WARNING) {
            this._faceTarget(enemy, playerPosition);
            const crouch = 1 - Math.sin(
                Math.max(0, enemy.stalkerTimer) / definition.warningDuration * Math.PI,
            ) * 0.18;
            model.scale.set(1.12 - crouch * 0.12, crouch, 1.12 - crouch * 0.12);
            this._animate(enemy, elapsed * 1.7);
            if (enemy.stalkerTimer <= 0) {
                model.scale.setScalar(1);
                enemy.stalkerState = STALKER_STATES.JUMP;
                enemy.jumpElapsed = 0;
                enemy.jumpStart = (enemy.jumpStart ?? new THREE.Vector3()).copy(position);
                const limited = limitArcPeak(
                    enemy.jumpStart.y,
                    floorY,
                    definition.jumpDuration,
                    definition.jumpForce,
                    ceilingY,
                );
                // The player may have moved during the warning: cap the leap length.
                const leap = _stalkerStep.set(
                    playerPosition.x - enemy.jumpStart.x,
                    0,
                    playerPosition.z - enemy.jumpStart.z,
                );
                if (leap.length() > definition.detectionRange) leap.setLength(definition.detectionRange);
                enemy.jumpTarget = (enemy.jumpTarget ?? new THREE.Vector3()).set(
                    enemy.jumpStart.x + leap.x,
                    limited.adjustedTargetY,
                    enemy.jumpStart.z + leap.z,
                );
                const velocity = calculateBallisticVelocity(
                    enemy.jumpStart,
                    enemy.jumpTarget,
                    definition.jumpDuration,
                    definition.jumpForce,
                );
                enemy.jumpVelocity = (enemy.jumpVelocity ?? new THREE.Vector3()).set(velocity.x, velocity.y, velocity.z);
            }
            return;
        }

        if (enemy.stalkerState === STALKER_STATES.JUMP) {
            enemy.jumpElapsed = Math.min(
                definition.jumpDuration,
                enemy.jumpElapsed + delta,
            );
            const next = positionOnBallisticArc(
                enemy.jumpStart,
                enemy.jumpVelocity,
                enemy.jumpElapsed,
                definition.jumpForce,
            );
            this._moveEnemy(
                enemy,
                _stalkerStep.set(
                    next.x - position.x,
                    0,
                    next.z - position.z,
                ),
            );
            // Clamp with floorY only (bossGroundY already includes stance height).
            position.y = clampBallisticY(next.y, floorY, ceilingY, 0);
            model.rotation.z = Math.PI * (
                1 - enemy.jumpElapsed / definition.jumpDuration
            );
            this._animate(enemy, elapsed * 2);
            if (
                enemy.jumpElapsed >= definition.jumpDuration - 1e-4
                || position.y <= floorY + 0.05
            ) {
                position.y = floorY;
                model.rotation.z = 0;
                enemy.stalkerState = STALKER_STATES.GROUND;
                enemy.stalkerTimer = definition.groundDuration;
                const impactDistance = Math.hypot(
                    playerPosition.x - position.x,
                    playerPosition.z - position.z,
                );
                if (impactDistance <= definition.attackRange + 0.9) {
                    player.damage(Math.round(definition.impactDamage * enemy.damageMultiplier), this._source(enemy));
                }
                enemy.attackTimer = definition.attackCooldown;
            }
            return;
        }

        if (enemy.stalkerState === STALKER_STATES.GROUND) {
            position.y = floorY;
            model.rotation.z = 0;
            if (horizontalDistance > definition.attackRange * 0.8) {
                this._moveEnemy(
                    enemy,
                    _stalkerStep.copy(direction).multiplyScalar(definition.speed * enemy.speedMultiplier * delta),
                );
            }
            this._faceTarget(enemy, playerPosition);
            this._animate(enemy, elapsed * 1.35);
            if (enemy.attackTimer <= 0 && horizontalDistance <= definition.attackRange) {
                player.damage(Math.round(definition.damage * enemy.damageMultiplier), this._source(enemy));
                enemy.attackTimer = definition.attackCooldown;
            }
            if (enemy.stalkerTimer <= 0) {
                enemy.stalkerState = STALKER_STATES.RETURN;
                enemy.stalkerTimer = definition.returnDuration;
                enemy.returnStartY = position.y;
            }
            return;
        }

        if (enemy.stalkerState === STALKER_STATES.RETURN) {
            const progress = THREE.MathUtils.clamp(
                1 - enemy.stalkerTimer / definition.returnDuration,
                0,
                1,
            );
            position.y = THREE.MathUtils.lerp(
                enemy.returnStartY,
                definition.ceilingY,
                progress,
            );
            model.rotation.z = progress * Math.PI;
            this._animate(enemy, elapsed * 1.1);
            if (enemy.stalkerTimer <= 0) {
                position.y = definition.ceilingY;
                model.rotation.z = Math.PI;
                enemy.stalkerState = STALKER_STATES.PATROL;
                enemy.stalkerTimer = definition.returnCooldown;
                enemy.patrolDirection.set(
                    this._random() - 0.5,
                    0,
                    this._random() - 0.5,
                ).normalize();
            }
        }
    }

    _releaseAcid(projectile) {
        projectile.mesh.visible = false;
        projectile.mesh.removeFromParent();
        if (this.acidPool.length < 32) this.acidPool.push(projectile);
        else {
            this.lights?.detach(projectile.mesh);
            disposeObject3D(projectile.mesh);
        }
    }

    _updateEffects(delta) {
        this.effects = this.effects.filter((effect) => {
            const alive = effect.update(delta);
            if (!alive) effect.dispose();
            return alive;
        });
    }

    damageEnemy(enemy, damage, source = "external") {
        if (!enemy || enemy.dead || damage <= 0) return false;
        enemy.hp -= damage;
        enemy.lastDamageSource = source;
        if (enemy.hp <= 0) enemy.dead = true;
        return enemy.dead;
    }

    /**
     * Line of sight on the floor plan for the area effects (CORR-6): world.collision
     * counts closed doors; the AI grid (v7 losGrid) is the fallback; without either
     * nothing blocks (legacy behaviour).
     */
    _areaSight(ax, az, bx, bz) {
        const collision = this.collision ?? this.world?.collision ?? null;
        if (typeof collision?.hasLineOfSight === "function") return collision.hasLineOfSight(ax, az, bx, bz, 0);
        if (typeof this.losGrid?.hasLineOfSight === "function") return this.losGrid.hasLineOfSight(ax, az, bx, bz, 0);
        return true;
    }

    /**
     * Targets of an area effect into a reused scratch buffer { hits, dist } (no
     * allocation; one buffer per nesting depth, so a damage callback that sets off
     * another area effect cannot clobber the outer loop). Without options: every living
     * enemy with distanceTo(position) <= radius in array order (the pre-CORR-6 behaviour).
     * With options.requireSight: the candidates in the radius nearest first, each kept
     * only when the floor-plan LOS from options.sightFrom (default position) reaches it;
     * options.skipVent (default = requireSight) skips enemies in the ducts and
     * options.filter(enemy) === false skips an enemy. Returns the buffer; buffer.count
     * targets are valid until the buffer is released. `options` is read here and never
     * kept: callers reuse one object (barrels.js rewrites sightFrom on every explosion).
     */
    _collectAreaTargets(position, radius, options) {
        const depth = this._areaDepth ?? 0;
        this._areaDepth = depth + 1;
        const buffers = this._areaBuffers ?? (this._areaBuffers = []);
        const buffer = buffers[depth] ?? (buffers[depth] = { hits: [], dist: new Float64Array(16), count: 0 });
        if (buffer.dist.length < this.enemies.length) buffer.dist = new Float64Array(this.enemies.length * 2);
        const hits = buffer.hits;
        const dist = buffer.dist;
        const requireSight = Boolean(options?.requireSight);
        const skipVent = options?.skipVent ?? requireSight;
        const filter = typeof options?.filter === "function" ? options.filter : null;
        let count = 0;
        for (let i = 0; i < this.enemies.length; i += 1) {
            const enemy = this.enemies[i];
            if (enemy.dead) continue;
            if (skipVent && enemy.inVent) continue;
            const distance = enemy.group.position.distanceTo(position);
            if (distance > radius) continue;
            if (filter && filter(enemy) === false) continue;
            let slot = count;
            if (requireSight) {
                // insertion by distance, stable for ties (array order)
                while (slot > 0 && dist[slot - 1] > distance) {
                    hits[slot] = hits[slot - 1];
                    dist[slot] = dist[slot - 1];
                    slot -= 1;
                }
            }
            hits[slot] = enemy;
            dist[slot] = distance;
            count += 1;
        }
        if (requireSight) {
            const from = options.sightFrom ?? position;
            let kept = 0;
            for (let i = 0; i < count; i += 1) {
                const enemy = hits[i];
                const target = enemy.group.position;
                if (!this._areaSight(from.x, from.z, target.x, target.z)) continue;
                hits[kept] = enemy;
                dist[kept] = dist[i];
                kept += 1;
            }
            count = kept;
        }
        buffer.count = count;
        return buffer;
    }

    _releaseAreaTargets(buffer) {
        const hits = buffer.hits;
        for (let i = 0; i < hits.length; i += 1) hits[i] = null;
        buffer.count = 0;
        this._areaDepth = Math.max(0, (this._areaDepth ?? 1) - 1);
    }

    /**
     * Damage with a linear falloff (≥ 25 %) to the enemies within `radius`.
     * options (CORR-6, doc A1): { requireSight?: boolean, sightFrom?: { x, z },
     * skipVent?: boolean, filter?: (enemy) => boolean }, see _collectAreaTargets.
     * Without options the result is the pre-CORR-6 one.
     * @returns {number} enemies killed
     */
    damageInRadius(position, radius, damage, source = "external", options = {}) {
        const buffer = this._collectAreaTargets(position, radius, options);
        let killed = 0;
        try {
            for (let i = 0; i < buffer.count; i += 1) {
                const enemy = buffer.hits[i];
                if (enemy.dead) continue;
                const falloff = Math.max(0.25, 1 - buffer.dist[i] / radius);
                if (this.damageEnemy(enemy, damage * falloff, source)) killed += 1;
            }
        } finally {
            this._releaseAreaTargets(buffer);
        }
        return killed;
    }

    /**
     * Decompression (airlock): kills the enemies within `radius`, bosses take
     * AIRLOCK_BOSS_DAMAGE_RATIO of their HP. options as in damageInRadius.
     * @returns {number} enemies killed
     */
    killInRadius(position, radius, source = "external", options = {}) {
        const buffer = this._collectAreaTargets(position, radius, options);
        let killed = 0;
        try {
            for (let i = 0; i < buffer.count; i += 1) {
                const enemy = buffer.hits[i];
                if (enemy.dead) continue;
                if (enemy.definition.boss) {
                    // Bosses resist decompression: heavy damage, no instant kill.
                    if (this.damageEnemy(enemy, enemy.definition.hp * AIRLOCK_BOSS_DAMAGE_RATIO, source)) {
                        killed += 1;
                    }
                    continue;
                }
                enemy.dead = true;
                enemy.lastDamageSource = source;
                killed += 1;
            }
        } finally {
            this._releaseAreaTargets(buffer);
        }
        return killed;
    }

    dispose() {
        [...this.enemies].forEach((enemy) => {
            disposeObject3D(enemy.group);
        });
        this.enemies = [];
        this.acidProjectiles.forEach((projectile) => this._releaseAcid(projectile));
        this.acidProjectiles = [];
        this.acidPool.forEach((projectile) => {
            this.lights?.detach(projectile.mesh);
            disposeObject3D(projectile.mesh);
        });
        this.acidPool = [];
        this.effects.forEach((effect) => effect.dispose());
        this.effects = [];
    }
}
