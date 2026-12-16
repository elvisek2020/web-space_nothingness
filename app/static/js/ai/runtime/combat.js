// [C] Attack execution of the v7 runtime (doc 03, 8.6, 10–12; step C3). The brain picks an
// attack (intent.attack); this module runs its telegraphed phases (ai/attacks.js) and their
// effects: melee strikes in the active phase (reach + arc, so a sidestep beats them), the
// hunter's pounce, the ram's charge and stomp, the eel's lunge, ballistic acid with puddles,
// the shrieker's alarm, the dimmer's flash and its feeding on room lights, the ceiling
// stalker's floor slash with a windup. No lights, no allocations in the hot path.
import * as THREE from "three";
import { AI_EVENTS, AI_SUBSTATES } from "../../config/enemies.js";
import { effectMaterial } from "../../render/materials.js";
import { disposeObject3D, getVisuals } from "../../visual-utils.js";
import { bossGroundY, STALKER_STATES } from "../../stalker-physics.js";
import {
    ATTACK_EVENT,
    ATTACK_PHASE,
    WINDUP_TURN_SCALE,
    attackReadyFor,
    beginAttack,
    endActive,
    flashStrength,
    interruptWindup,
    stepAttack,
    strikeConnects,
    windupProgress,
} from "../attacks.js";
import { aimLob, createAim, createLob, leadTarget } from "../ballistics.js";
import { BRAIN } from "../behavior-defaults.js";
import { headingTowards, wrapAngle } from "../math.js";
import { MOVE_RADIUS_RATIO } from "./constants.js";

const S = AI_SUBSTATES;
const PUDDLE_POOL = 8;
const SPIT_HEIGHT = 0.9; // launch height above the floor (m)
const PLAYER_HIT_HEIGHT = 1.1; // acid aim height on the player (m)
const WALL_RATIO = 0.35; // a charge that keeps less than this share of its step hit a wall
const ALARM_MESSAGE = "POPLACH V SEKTORU";
const FLASH_MESSAGE = "OSLNĚNÍ";

const _aim = createAim();
const _lob = createLob();
const _dir = new THREE.Vector3();
const _from = new THREE.Vector3();
const _exact = { x: 0, z: 0, node: -1 };
const _payload = { x: 0, z: 0, id: 0, wounded: false, strength: 0, vx: 0, vz: 0 };

function horizontalDistance(ax, az, bx, bz) {
    const dx = bx - ax;
    const dz = bz - az;
    return Math.sqrt(dx * dx + dz * dz);
}

export class CombatRuntime {
    /** @param {import("./enemy-manager.js").EnemyManagerV7} manager */
    constructor(manager) {
        this.m = manager;
        this.puddles = [];
        this.puddlePool = [];
        /** Room power fallback (no lighting.setRoomPower): roomId → power 0–1 for the AI's light model. */
        this.roomPower = new Map();
        this.fedRooms = new Map(); // roomId → feeding dimmer count
        this.lastFlash = 0;
        this.lastAlarmAt = -Infinity;
        this.stats = { attacks: 0, strikes: 0, shrieks: 0, flashes: 0, charges: 0, wallImpacts: 0, spits: 0, puddles: 0, panics: 0 };
    }

    // ------------------------------------------------------------ main step

    /**
     * Starts the intent's attack when it is ready, advances the running one and applies its
     * effects. Returns true when the attack moved the body this frame (skip the locomotion).
     */
    update(agent, dt, player, passive) {
        const m = this.m;
        if (!agent.attack) {
            if (passive) return false;
            const id = agent.intent.attack;
            const def = id ? agent.attackDefs?.[id] : null;
            if (!def || !attackReadyFor(agent, def, m.clock)) return false;
            this._begin(agent, def, player);
            return false; // the windup counts from the next step: the full telegraph is visible
        }
        const slot = agent.attack;
        const def = slot.def;
        const events = stepAttack(agent, dt);
        if (events & ATTACK_EVENT.ACTIVE) this._onActive(agent, slot, player);
        if (events & ATTACK_EVENT.HIT && def.kind === "melee") this._meleeStrike(agent, def, player);
        if (events & ATTACK_EVENT.RECOVERY && def.motion) this._settle(agent);
        if (!agent.attack || slot.phase !== ATTACK_PHASE.ACTIVE || !def.motion) return false;
        switch (def.kind) {
            case "charge":
                this._charge(agent, slot, def, dt, player);
                return true;
            case "lunge":
                this._lunge(agent, slot, def, dt, player);
                return true;
            case "leap":
                this._leap(agent, slot, def, dt, player);
                return true;
            default:
                return false;
        }
    }

    _begin(agent, def, player) {
        const m = this.m;
        const scale = (agent.cooldownMultiplier ?? 1) * (agent.brain?.cooldownScale ?? 1);
        beginAttack(agent, def, m.clock, scale, player.camera.position.x, player.camera.position.z);
        this.stats.attacks += 1;
        m._noteContact();
        m._voice(agent, "windup", def.kind === "shriek" || def.kind === "flash" ? 1 : 0.8);
    }

    /** The active phase starts: ranged shots, shrieks, flashes, stomps, motion setup. */
    _onActive(agent, slot, player) {
        const m = this.m;
        const def = slot.def;
        const position = agent.group.position;
        slot.startX = position.x;
        slot.startZ = position.z;
        switch (def.kind) {
            case "ranged":
                this._spit(agent, def, player);
                break;
            case "shriek":
                this._shriek(agent, def, player, false);
                break;
            case "flash":
                this._flash(agent, def, player);
                break;
            case "area": {
                const target = player.camera.position;
                if (horizontalDistance(position.x, position.z, target.x, target.z) <= def.radius + 0.4) this._hurt(agent, player, def.damage);
                m._effectBurst(position, agent.definition.color, 0.55, 6);
                break;
            }
            case "charge":
                slot.speed = Math.max(agent.speed ?? 0, 2);
                this.stats.charges += 1;
                break;
            case "leap": {
                // landing on the predicted position (partial lead), a little short of the player
                const target = player.camera.position;
                const tracked = m.player;
                const distance = horizontalDistance(position.x, position.z, target.x, target.z);
                leadTarget(position.x, position.z, target.x, target.z, tracked.vx, tracked.vz, distance / Math.max(0.1, def.active), def.lead ?? 0.6, _aim);
                let ax = _aim.x - position.x;
                let az = _aim.z - position.z;
                const length = Math.sqrt(ax * ax + az * az) || 1;
                const travel = Math.min(def.range + 1, Math.max(0, length - 0.8));
                ax = position.x + (ax / length) * travel;
                az = position.z + (az / length) * travel;
                if (!m.collision.isWalkable(ax, az)) {
                    ax = position.x + ((target.x - position.x) / Math.max(1e-6, distance)) * Math.max(0, distance - 0.8);
                    az = position.z + ((target.z - position.z) / Math.max(1e-6, distance)) * Math.max(0, distance - 0.8);
                }
                slot.aimX = ax;
                slot.aimZ = az;
                slot.prevT = 0;
                agent.heading = headingTowards(ax - position.x, az - position.z);
                agent.loco.heading = agent.heading;
                m._applyHeading(agent);
                break;
            }
            default:
                break;
        }
        if (def.kind !== "shriek" && def.kind !== "flash") m._voice(agent, "attack", 1);
        agent.strikeAt = m.clock;
    }

    // ------------------------------------------------------------ strikes

    _hurt(agent, player, amount) {
        if (!(amount > 0)) return false;
        player.damage(Math.round(amount * (agent.damageMultiplier ?? 1)), this.m._source(agent));
        agent.strikes = (agent.strikes ?? 0) + 1;
        if (agent.attack) agent.attack.connected = true;
        this.stats.strikes += 1;
        this.m._noteContact();
        return true;
    }

    /** Melee strike moment: damage only within reach and arc of the heading right now. */
    _meleeStrike(agent, def, player) {
        const position = agent.group.position;
        const target = player.camera.position;
        if (strikeConnects(position.x, position.z, agent.heading, target.x, target.z, def.reach, def.arcDeg)) {
            this._hurt(agent, player, def.damage);
        }
    }

    /** Motion attacks end: keep a little of the speed (no long slide), feet re-plant. */
    _settle(agent) {
        const loco = agent.loco;
        const speed = Math.sqrt(loco.vx * loco.vx + loco.vz * loco.vz);
        if (speed > 1.5) {
            loco.vx *= 1.5 / speed;
            loco.vz *= 1.5 / speed;
        }
        const floorY = this.m.world.floorY ?? 0;
        agent.group.position.y = bossGroundY(agent.radius, floorY);
        agent.airborne = false;
    }

    /** Moves the body by (dx, dz) with the world collision; returns the distance kept along (dirX, dirZ). */
    _move(agent, dx, dz) {
        const m = this.m;
        const position = agent.group.position;
        const out = m.collision.moveCircle(position.x, position.z, dx, dz, agent.radius * MOVE_RADIUS_RATIO, m._moveOut);
        const mx = out.x - position.x;
        const mz = out.z - position.z;
        position.x = out.x;
        position.z = out.z;
        const loco = agent.loco;
        loco.x = out.x;
        loco.z = out.z;
        const want = Math.sqrt(dx * dx + dz * dz);
        return want > 1e-9 ? (mx * dx + mz * dz) / want : 0;
    }

    _setVelocity(agent, vx, vz) {
        agent.loco.vx = vx;
        agent.loco.vz = vz;
        agent.vx = vx;
        agent.vz = vz;
        agent.speed = Math.sqrt(vx * vx + vz * vz);
    }

    /** Ram charge: 11 m/s along a slowly turning heading; the player or a wall ends it. */
    _charge(agent, slot, def, dt, player) {
        const m = this.m;
        const target = player.camera.position;
        const position = agent.group.position;
        const want = headingTowards(target.x - position.x, target.z - position.z);
        const maxTurn = def.turnRate * dt;
        const turn = Math.max(-maxTurn, Math.min(maxTurn, wrapAngle(want - agent.heading)));
        agent.heading = wrapAngle(agent.heading + turn);
        agent.loco.heading = agent.heading;
        slot.speed = Math.min(def.speed * (agent.speedMultiplier ?? 1), (slot.speed ?? 0) + def.accel * dt);
        const fx = Math.sin(agent.heading);
        const fz = Math.cos(agent.heading);
        const step = slot.speed * dt;
        const kept = this._move(agent, fx * step, fz * step);
        slot.travelled += Math.max(0, kept);
        this._setVelocity(agent, fx * slot.speed, fz * slot.speed);
        m._applyHeading(agent);
        if (!slot.connected && strikeConnects(position.x, position.z, agent.heading, target.x, target.z, def.reach, def.arcDeg, agent.radius)) {
            this._hurt(agent, player, def.damage);
            const impulse = def.impulse ?? 0;
            if (impulse > 0) {
                player.applyImpulse?.(fx * impulse, fz * impulse);
                _payload.vx = fx * impulse;
                _payload.vz = fz * impulse;
                _payload.id = agent.id;
                m.bus?.emit(AI_EVENTS.impulse, _payload);
            }
            endActive(agent);
            return;
        }
        if (step > 0.02 && kept < WALL_RATIO * step && slot.phaseT > 0.1) {
            this._wallImpact(agent, def);
            return;
        }
        if (slot.phaseT >= def.active) endActive(agent); // ran out (2.2 s)
    }

    /** Charge into a wall: ram_impact (20 m), stunned 1.8 s and × 2 damage from every side. */
    _wallImpact(agent, def) {
        const m = this.m;
        const position = agent.group.position;
        agent.attack = null;
        agent.timers.stun = def.stun ?? 1.8;
        agent.vulnerableUntil = m.clock + (def.stun ?? 1.8);
        slotlessStop(agent);
        m.signals.emit("ram_impact", position.x, position.z, null, agent.id, null, null);
        m.noise?.emit("impact", position.x, position.z, 20, 0.8, "enemy");
        m._effectBurst(position, 0xb8c4cc, 1, 10);
        m._voice(agent, "hurt", 1);
        this.stats.wallImpacts += 1;
    }

    /** Eel lunge: 3.2 m in 0.18 s along the heading locked at the end of the windup. */
    _lunge(agent, slot, def, dt, player) {
        const target = player.camera.position;
        const position = agent.group.position;
        const speed = def.range / Math.max(0.05, def.active);
        const fx = Math.sin(agent.heading);
        const fz = Math.cos(agent.heading);
        const step = Math.min(speed * dt, Math.max(0, def.range - slot.travelled));
        const kept = this._move(agent, fx * step, fz * step);
        slot.travelled += Math.max(0, kept);
        this._setVelocity(agent, fx * speed, fz * speed);
        if (!slot.connected && strikeConnects(position.x, position.z, agent.heading, target.x, target.z, def.reach, def.arcDeg, agent.radius)) {
            this._hurt(agent, player, def.damage);
            endActive(agent);
            return;
        }
        if (slot.travelled >= def.range - 1e-3 || slot.phaseT >= def.active || (step > 0.02 && kept < WALL_RATIO * step)) endActive(agent);
    }

    /** Hunter pounce: ballistic arc onto the landing spot chosen at take-off. */
    _leap(agent, slot, def, dt, player) {
        const m = this.m;
        const position = agent.group.position;
        const t = Math.min(1, slot.phaseT / Math.max(0.05, def.active));
        const px = slot.startX + (slot.aimX - slot.startX) * t;
        const pz = slot.startZ + (slot.aimZ - slot.startZ) * t;
        const dx = px - position.x;
        const dz = pz - position.z;
        this._move(agent, dx, dz);
        this._setVelocity(agent, dx / Math.max(1e-4, dt), dz / Math.max(1e-4, dt));
        const floorY = m.world.floorY ?? 0;
        const base = floorY + (agent.rig?.template?.baseHeight ?? agent.radius);
        position.y = base + (def.apex ?? 1) * 4 * t * (1 - t);
        agent.airborne = t < 1;
        if (t >= 1 - 1e-6) {
            agent.airborne = false;
            const target = player.camera.position;
            if (strikeConnects(position.x, position.z, agent.heading, target.x, target.z, def.reach, def.arcDeg, agent.radius)) {
                this._hurt(agent, player, def.damage);
            }
            m._effectBurst(position, 0x8a8f86, 0.4, 5);
            endActive(agent);
        }
    }

    // ------------------------------------------------------------ acid (doc 03, 10.1)

    /** Ballistic spit (salvo with spread for bosses) on the predicted player position. */
    _spit(agent, def, player) {
        const m = this.m;
        const position = agent.group.position;
        const target = player.camera.position;
        const tracked = m.player;
        const floorY = m.world.floorY ?? 0;
        const sy = floorY + SPIT_HEIGHT * (agent.definition.boss ? 1.6 : 1);
        const flight = def.flight ?? [0.6, 1.1];
        const opts = m._lobOptions ??= { gravity: 9, factor: 0.6, ceilingY: Infinity, minDistance: 6, maxDistance: 16, minTime: 0.6, maxTime: 1.1 };
        opts.gravity = def.gravity ?? 9;
        opts.factor = def.lead ?? 0.6;
        // the lower of the two rooms' ceilings (v7 rooms are 3–14 m high, C4)
        opts.ceilingY = m.ceilingAt
            ? Math.min(m.ceilingAt(position.x, position.z), m.ceilingAt(target.x, target.z))
            : m.world.ceilingY ?? Infinity;
        opts.minTime = flight[0];
        opts.maxTime = flight[1];
        opts.maxDistance = def.range;
        const count = agent.definition.burst || 1;
        for (let index = 0; index < count; index += 1) {
            aimLob(position.x, sy, position.z, target.x, floorY + PLAYER_HIT_HEIGHT, target.z, tracked.vx, tracked.vz, opts, _lob);
            let vx = _lob.vx;
            let vz = _lob.vz;
            if (count > 1) {
                const angle = (index - (count - 1) / 2) * ((def.spreadDeg ?? 12) * Math.PI) / 180;
                const c = Math.cos(angle);
                const s = Math.sin(angle);
                const rx = vx * c + vz * s;
                vz = -vx * s + vz * c;
                vx = rx;
            }
            const projectile = m._acquireAcid(Boolean(agent.definition.boss));
            projectile.mesh.position.set(position.x, sy, position.z);
            projectile.velocity.set(vx, _lob.vy, vz);
            projectile.gravity = opts.gravity;
            projectile.life = _lob.t + 1.5;
            projectile.damage = Math.round(def.damage * (agent.damageMultiplier ?? 1));
            projectile.hitRadius = def.hitRadius ?? 0.55;
            projectile.puddle = def.puddle ?? null;
            projectile.sourceLabel = agent.definition.label;
            projectile.ballistic = true;
            m.scene.add(projectile.mesh);
            m.acidProjectiles.push(projectile);
        }
        this.stats.spits += 1;
    }

    /** v7: a closed or locked door leaf on the glob's step (world.collision.raycastCircle, C4). */
    _doorHit(ax, az, bx, bz) {
        const collision = this.m.collision;
        if (collision?.kind !== "v7" || !collision.raycastCircle) return false;
        const hit = this._rayHit ??= { t: 0, x: 0, z: 0, nx: 0, nz: 0, colliderType: null };
        return collision.raycastCircle(ax, az, bx, bz, 0, hit) && hit.colliderType === "door";
    }

    /** Moves the acid globs (gravity), splashes them on walls and the floor, hits the player. */
    updateAcid(delta, player) {
        const m = this.m;
        const floorY = m.world.floorY ?? 0;
        const target = player.camera.position;
        const list = m.acidProjectiles;
        for (let i = 0; i < list.length; i += 1) {
            const projectile = list[i];
            const mesh = projectile.mesh;
            projectile.life -= delta;
            _from.copy(mesh.position);
            if (projectile.ballistic) projectile.velocity.y -= (projectile.gravity ?? 9) * delta;
            mesh.position.addScaledVector(projectile.velocity, delta);
            // walls (2.5D line of sight in motion)
            if (
                !m.losGrid.losSegment2_5D(_from.x, _from.y, _from.z, mesh.position.x, mesh.position.y, mesh.position.z, 0)
                || this._doorHit(_from.x, _from.z, mesh.position.x, mesh.position.z)
            ) {
                this._splash(projectile, _from.x, floorY, _from.z, player);
                projectile.life = 0;
                continue;
            }
            const dy = mesh.position.y - (target.y - 0.55);
            const d = horizontalDistance(mesh.position.x, mesh.position.z, target.x, target.z);
            if (d < (projectile.hitRadius ?? projectile.radius + 0.45) && Math.abs(dy) < 0.95) {
                _dir.copy(projectile.velocity).multiplyScalar(-0.4).add(mesh.position);
                player.damage(projectile.damage, { position: _dir.clone(), label: projectile.sourceLabel || "Kyselina" });
                this._splash(projectile, mesh.position.x, floorY, mesh.position.z, player, true);
                projectile.life = 0;
                continue;
            }
            if (mesh.position.y <= floorY + 0.05) {
                this._splash(projectile, mesh.position.x, floorY, mesh.position.z, player);
                projectile.life = 0;
            }
        }
        let write = 0;
        for (let read = 0; read < list.length; read += 1) {
            const projectile = list[read];
            if (projectile.life > 0) list[write++] = projectile;
            else m._releaseAcid(projectile);
        }
        list.length = write;
        this._updatePuddles(delta, player);
    }

    _splash(projectile, x, floorY, z, player, direct = false) {
        const m = this.m;
        _from.set(x, floorY + 0.3, z);
        m._effectBurst(_from, 0x9dff38, direct ? 0.55 : 0.4, direct ? 14 : 8);
        const puddle = projectile.puddle;
        if (puddle && m.collision.isWalkable(x, z)) this._addPuddle(x, floorY, z, puddle);
    }

    _addPuddle(x, floorY, z, def) {
        const m = this.m;
        let puddle = this.puddlePool.pop();
        if (!puddle) {
            if (this.puddles.length >= PUDDLE_POOL) puddle = this.puddles.shift();
            else puddle = { mesh: createPuddleMesh(), life: 0, radius: 2, dps: 5, tick: 0 };
        }
        puddle.life = def.seconds;
        puddle.maxLife = def.seconds;
        puddle.radius = def.radius;
        puddle.dps = def.dps;
        puddle.mesh.position.set(x, floorY + 0.025, z);
        puddle.mesh.scale.set(def.radius, 1, def.radius);
        puddle.mesh.visible = true;
        if (!puddle.mesh.parent) m.scene.add(puddle.mesh);
        this.puddles.push(puddle);
        this.stats.puddles += 1;
    }

    /** Puddles burn the player standing in them (dps), shrink and go back to the pool. */
    _updatePuddles(delta, player) {
        if (!this.puddles.length) return;
        const target = player.camera.position;
        let write = 0;
        for (let i = 0; i < this.puddles.length; i += 1) {
            const puddle = this.puddles[i];
            puddle.life -= delta;
            const p = puddle.mesh.position;
            if (puddle.life > 0 && horizontalDistance(p.x, p.z, target.x, target.z) <= puddle.radius) {
                puddle.tick += puddle.dps * delta;
                if (puddle.tick >= 1) {
                    const whole = Math.floor(puddle.tick);
                    puddle.tick -= whole;
                    player.damage(whole, { position: p, label: "Kyselina" });
                }
            }
            if (puddle.life > 0) {
                const fade = Math.min(1, puddle.life / 0.6);
                const size = puddle.radius * (0.6 + 0.4 * fade);
                puddle.mesh.scale.set(size, 1, size);
                this.puddles[write++] = puddle;
            } else {
                puddle.mesh.visible = false;
                puddle.tick = 0;
                this.puddlePool.push(puddle);
            }
        }
        this.puddles.length = write;
    }

    // ------------------------------------------------------------ shrieker, dimmer

    /** Alarm (doc 03, 10.2): signal with the exact player position (40 m, wounded 20 m), enemy:alarm. */
    _shriek(agent, def, player, wounded) {
        const m = this.m;
        const position = agent.group.position;
        const target = player.camera.position;
        _exact.x = target.x;
        _exact.z = target.z;
        _exact.node = m.player.node;
        m.signals.emit("shriek_alarm", position.x, position.z, wounded ? def.woundedRange : def.range, agent.id, _exact, wounded ? 0.5 : 1);
        agent.lastShriekAt = m.clock;
        this.stats.shrieks += 1;
        _payload.x = position.x;
        _payload.z = position.z;
        _payload.id = agent.id;
        _payload.wounded = wounded;
        m.bus?.emit(AI_EVENTS.alarm, _payload);
        // Stand-in until the HUD listens for enemy:alarm (request for INT in progress/c.md).
        if (m.clock - this.lastAlarmAt > 4 && !(m.bus?.listenerCount?.(AI_EVENTS.alarm) > 0)) {
            m.ctx?.hud?.showMessage?.(ALARM_MESSAGE, 2200);
        }
        this.lastAlarmAt = m.clock;
        m._voice(agent, "attack", wounded ? 0.6 : 1);
        m._noteContact();
    }

    /** A hit that does not kill a shrieker makes it shriek at once at half range. */
    _woundedShriek(agent) {
        const def = agent.attackDefs?.shriek;
        if (!def || agent.dead) return;
        const m = this.m;
        if (m.clock - (agent.lastShriekAt ?? -Infinity) < (def.woundedCooldown ?? 2)) return;
        if (agent.attack?.phase === ATTACK_PHASE.WINDUP) agent.attack = null;
        const player = m._playerRef;
        if (player) this._shriek(agent, def, player, true);
    }

    /** Dimmer flash (doc 03, 10.2): enemy:flash with the strength by gaze and distance. */
    _flash(agent, def, player) {
        const m = this.m;
        const position = agent.group.position;
        const camera = player.camera;
        const lx = position.x + Math.sin(agent.heading) * 0.6;
        const lz = position.z + Math.cos(agent.heading) * 0.6;
        const ly = (m.world.floorY ?? 0) + 1.9;
        _dir.set(lx - camera.position.x, ly - camera.position.y, lz - camera.position.z);
        const distance = _dir.length();
        let lookDot = 1;
        if (camera.getWorldDirection && distance > 1e-6) {
            camera.getWorldDirection(_from);
            lookDot = _from.dot(_dir) / distance;
        }
        const strength = flashStrength(def, distance, lookDot);
        agent.lastFlashStrength = strength;
        this.lastFlash = strength;
        this.stats.flashes += 1;
        _payload.strength = strength;
        _payload.id = agent.id;
        m.bus?.emit(AI_EVENTS.flash, _payload);
        if (strength >= 0.3 && !(m.bus?.listenerCount?.(AI_EVENTS.flash) > 0)) m.ctx?.hud?.showMessage?.(FLASH_MESSAGE, 1200);
        m._effectBurst(_from.set(lx, ly, lz), 0xe8e2ff, 0.5, 10);
        m._voice(agent, "attack", 1);
    }

    /** Room light the AI sees in room `index` (lighting provider, the fallback power, the base light). */
    roomLight(roomIndex) {
        const m = this.m;
        const room = roomIndex >= 0 ? m.nav.rooms[roomIndex] : null;
        if (!room) return 1;
        // D's v7 rig: getRoomLight = the power of the room's lights (0–1, dimmers and
        // broken lamps included); the legacy rig has none, then the feeding map is the model.
        const lighting = m.ctx?.level?.lighting;
        if (lighting?.getRoomLight && room.id !== undefined) {
            const light = lighting.getRoomLight(room.id);
            // 0 also means "no anchors / unknown room" (visuals/room-light.js): then the own model
            if (Number.isFinite(light) && light > 0) return room.baseLight * Math.min(1, light);
        }
        return room.baseLight * (this.roomPower.get(room.id) ?? 1);
    }

    _setRoomPower(roomId, power, seconds) {
        const lighting = this.m.ctx?.level?.lighting;
        if (lighting?.setRoomPower) lighting.setRoomPower(roomId, power, seconds);
        // fallback / AI view: the AI light model always follows the feeding
        if (power >= 1) this.roomPower.delete(roomId);
        else this.roomPower.set(roomId, power);
    }

    /**
     * Dimmer feeding (doc 03, 10.2): while idling (feeding) in a lit room it dims that room to
     * 15 % over 3 s; leaving the room or the calm state restores it (3 s), death restores it in 1 s.
     */
    feed(agent) {
        const feeding = agent.definition.feeding;
        if (!feeding || agent.dead) return;
        const m = this.m;
        const position = agent.group.position;
        const calm = agent.aiSub === S.IDLE;
        const roomId = calm ? m.collision?.roomAt?.(position.x, position.z) ?? null : null;
        if (roomId !== null && roomId !== agent.feedRoom) {
            const index = m.nav.roomIndex.get(roomId) ?? -1;
            const room = index >= 0 ? m.nav.rooms[index] : null;
            if (room && room.baseLight >= feeding.minLight) {
                this.stopFeeding(agent, feeding.rampSeconds);
                agent.feedRoom = roomId;
                this.fedRooms.set(roomId, (this.fedRooms.get(roomId) ?? 0) + 1);
                this._setRoomPower(roomId, feeding.power, feeding.rampSeconds);
            }
        } else if (!calm && agent.feedRoom !== null && agent.feedRoom !== undefined) {
            this.stopFeeding(agent, feeding.rampSeconds);
        }
    }

    stopFeeding(agent, seconds) {
        const roomId = agent.feedRoom;
        if (roomId === null || roomId === undefined) return;
        agent.feedRoom = null;
        const left = (this.fedRooms.get(roomId) ?? 1) - 1;
        if (left > 0) {
            this.fedRooms.set(roomId, left);
            return;
        }
        this.fedRooms.delete(roomId);
        this._setRoomPower(roomId, 1, seconds);
    }

    // ------------------------------------------------------------ damage reactions

    /** Called for every damage the agent takes (projectiles, explosions, tests). */
    onDamaged(agent, amount, source) {
        if (agent.dead) return;
        agent.damageTaken = (agent.damageTaken ?? 0) + amount;
        if (agent.family === "shrieker") this._woundedShriek(agent);
        // a flame hit sends the eel away at once (doc 03, 10.2)
        if (agent.family === "eel" && source === "flamethrower" && agent.brain && !agent.attack) agent.brain.forceRetreat = true;
    }

    /**
     * Burning panic (doc 03, 11): an agent that catches fire (not a boss, not the sessile
     * shrieker, the boid swarm or the eel, which flees from every flame hit anyway) panics
     * with a 30 % chance: the windup breaks off and it flees for 1.5 s (a forced retreat
     * that ends by time, brain.panicUntil), then it fights on. Returns true on a panic.
     */
    onIgnited(agent) {
        if (agent.dead || !agent.brain || agent.legacyStalker || agent.static || agent.definition.boss) return false;
        if (agent.family === "swarm" || agent.family === "eel" || agent.brain.panicUntil > this.m.clock) return false;
        if (agent.aiSub === S.RETREAT || agent.aiSub === S.RECOVER) return false; // already fleeing or recovering
        if (this.m._random() >= BRAIN.panicChance) return false;
        interruptWindup(agent);
        agent.brain.forceRetreat = true;
        agent.brain.panicUntil = this.m.clock + BRAIN.panicSeconds;
        this.stats.panics += 1;
        return true;
    }

    // ------------------------------------------------------------ ceiling stalker on the floor

    /**
     * Floor phase of the legacy ceiling cycle with a telegraphed slash (windup 0.3 s, 14
     * damage) instead of the legacy instant hit; returns to the ceiling when the timer runs out.
     */
    stalkerGround(agent, delta, player, passive) {
        const m = this.m;
        const definition = agent.definition;
        const position = agent.group.position;
        const target = player.camera.position;
        const floorY = bossGroundY(agent.radius, m.world.floorY ?? 0);
        agent.stalkerTimer -= delta;
        agent.soundTimer -= delta;
        if (agent.alertTimer > 0) agent.alertTimer = Math.max(0, agent.alertTimer - delta);
        position.y = floorY;
        agent.group.userData.model.rotation.z = 0;
        const dx = target.x - position.x;
        const dz = target.z - position.z;
        const distance = Math.sqrt(dx * dx + dz * dz);
        const slash = agent.attackDefs?.slash;
        if (!agent.attack) {
            let routed = false;
            if (distance > (slash?.range ?? definition.attackRange) * 0.8 && distance > 1e-6) {
                const step = definition.speed * (agent.speedMultiplier ?? 1) * delta;
                // hunt mode (GAME-3): along the graph around the walls (straight when the way is clear)
                routed = m._stalkerRoute?.(agent, delta) === true;
                const dirX = routed ? m._stalkerRouteDir.x : dx / distance;
                const dirZ = routed ? m._stalkerRouteDir.z : dz / distance;
                this._move(agent, dirX * step, dirZ * step);
                if (routed) m._face(agent, dirX, dirZ);
            }
            if (!routed) m._faceTarget(agent, target);
            if (!passive && slash && distance <= slash.range && attackReadyFor(agent, slash, m.clock)) {
                beginAttack(agent, slash, m.clock, agent.cooldownMultiplier ?? 1);
                m._voice(agent, "windup", 0.8);
            }
        } else {
            // windup: turns at half rate towards the player (a sidestep beats the slash)
            const want = headingTowards(dx, dz);
            const heading = agent.group.rotation.y;
            const maxTurn = 7 * WINDUP_TURN_SCALE * delta;
            agent.group.rotation.y = wrapAngle(heading + Math.max(-maxTurn, Math.min(maxTurn, wrapAngle(want - heading))));
            agent.heading = agent.group.rotation.y;
            const slot = agent.attack;
            const events = stepAttack(agent, delta);
            if (events & ATTACK_EVENT.ACTIVE) {
                agent.strikeAt = m.clock;
                m._voice(agent, "attack", 1);
            }
            if (events & ATTACK_EVENT.HIT) this._meleeStrike(agent, slot.def, player);
        }
        if (agent.stalkerTimer <= 0 && !agent.attack) {
            if (m._stalkerMayReturn?.(agent) === false) {
                agent.stalkerTimer = 0; // stays on the floor (no ceiling to crawl on, or hunting)
            } else {
                agent.stalkerState = STALKER_STATES.RETURN;
                agent.stalkerTimer = definition.returnDuration;
                agent.returnStartY = position.y;
            }
        }
    }

    // ------------------------------------------------------------ animation input

    /** Pose weights of an attack in progress: crouch over the windup, strike in the active phase. */
    poseOf(agent, out) {
        const slot = agent.attack;
        out.crouch = 0;
        out.strike = 0;
        out.charged = false;
        if (!slot) return false;
        if (slot.phase === ATTACK_PHASE.WINDUP) {
            out.crouch = windupProgress(agent);
            out.charged = true;
        } else if (slot.phase === ATTACK_PHASE.ACTIVE) {
            out.strike = 1;
            out.charged = slot.def.kind === "flash" || slot.def.kind === "shriek";
        } else {
            const recovery = Math.max(0.05, slot.def.recovery);
            out.strike = Math.max(0, 1 - slot.phaseT / recovery);
        }
        return true;
    }

    dispose() {
        this.puddles.concat(this.puddlePool).forEach((puddle) => disposeObject3D(puddle.mesh));
        this.puddles = [];
        this.puddlePool = [];
        const lighting = this.m.ctx?.level?.lighting;
        this.fedRooms.forEach((count, roomId) => lighting?.setRoomPower?.(roomId, 1, 0));
        this.fedRooms.clear();
        this.roomPower.clear();
    }
}

function slotlessStop(agent) {
    agent.loco.vx = 0;
    agent.loco.vz = 0;
    agent.vx = 0;
    agent.vz = 0;
    agent.speed = 0;
}

/** Flat acid puddle (the acid glob's material, so no new program; doc 03 16.4: no light). */
export function createPuddleMesh() {
    const geometry = getVisuals().getGeometry("acid-puddle", () => {
        const circle = new THREE.CircleGeometry(1, 18);
        circle.rotateX(-Math.PI / 2);
        // a ragged rim: every second rim vertex pulled in
        const position = circle.attributes.position;
        for (let i = 2; i < position.count; i += 2) {
            position.setX(i, position.getX(i) * 0.8);
            position.setZ(i, position.getZ(i) * 0.8);
        }
        circle.userData.sharedVisual = true;
        return circle;
    });
    const mesh = new THREE.Mesh(geometry, effectMaterial("acid"));
    mesh.name = "acid-puddle";
    mesh.renderOrder = 1;
    return mesh;
}
