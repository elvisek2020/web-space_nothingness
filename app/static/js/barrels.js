import * as THREE from "three";
import { propMaterial } from "./render/materials.js";
import { FEATURES, NOISE, VISUALS } from "./config.js";
import { EVENTS } from "./core/events.js";
import { disposeObject3D } from "./visual-utils.js";

// Scratch objects of the projectile test (no allocation per projectile and barrel).
const SEGMENT = new THREE.Line3();
const CLOSEST = new THREE.Vector3();

export class BarrelManager {
    /**
     * @param {object} world WorldData; barrel colliders go through world.collision.addDynamic/removeDynamic
     * @param {{ noise?: object|null, bus?: object|null, visibility?: object|null }} [services] NoiseBus
     *   (05 §4.3) and the EventBus: the explosion is the bus event "explosion" (R-INT2); stream D's
     *   effects draw the fireball, smoke, sparks, scorch decal and the pool's flash from it. Room
     *   visibility hooks (ctx.visibility, 01 §4.5) cull the barrels by room.
     */
    constructor(scene, positions, world, audio, services = {}) {
        this.scene = scene;
        this.world = world;
        this.audio = audio;
        this.noise = services.noise ?? null;
        this.bus = services.bus ?? null;
        this.visibility = services.visibility ?? null;
        this.barrels = positions.map((position, index) => this._create(position, index));
        this.chainTimers = new Set();
        this.disposed = false;
        /** Reused options of enemyManager.damageInRadius (C2: only enemies the blast can see). */
        this._blastOptions = { requireSight: true, sightFrom: { x: 0, z: 0 } };
    }

    /**
     * CORR-6: floor-plan line of sight from the blast to a point (walls and closed doors stop
     * the blast, the damage to the player and the chain reaction). True without collision data.
     */
    _blastReaches(from, x, z) {
        const collision = this.world?.collision;
        if (typeof collision?.hasLineOfSight !== "function") return true;
        return collision.hasLineOfSight(from.x, from.z, x, z, 0);
    }

    _create(position, index) {
        const group = new THREE.Group();
        const shell = propMaterial("barrel-shell", () => new THREE.MeshPhysicalMaterial({
            color: 0xffffff,
            ...VISUALS.materials.barrel,
            emissive: 0x3a0005,
            emissiveIntensity: 0.45,
            envMapIntensity: 0.95,
        }));
        const band = propMaterial("barrel-band", () => new THREE.MeshStandardMaterial({
            color: 0xffffff,
            metalness: 0.68,
            roughness: 0.34,
        }));
        group.add(new THREE.Mesh(new THREE.CylinderGeometry(0.48, 0.48, 1.35, 20), shell));
        for (const y of [-0.42, 0.42]) {
            const ring = new THREE.Mesh(new THREE.TorusGeometry(0.49, 0.065, 8, 20), band);
            ring.rotation.x = Math.PI / 2;
            ring.position.y = y;
            group.add(ring);
        }
        const rim = new THREE.Mesh(new THREE.TorusGeometry(0.43, 0.035, 8, 20), band);
        rim.rotation.x = Math.PI / 2;
        rim.position.y = 0.69;
        group.add(rim);
        group.position.copy(position);
        this.scene.add(group);
        this.visibility?.track(group);
        const collider = {
            id: `barrel-${index}`,
            type: "barrel",
            minX: position.x - 0.5,
            maxX: position.x + 0.5,
            minZ: position.z - 0.5,
            maxZ: position.z + 0.5,
        };
        this.world.collision.addDynamic(collider);
        // Sooty wreck material, resolved at sector start (shared; same program as the bands).
        const wreckMaterial = propMaterial("barrel-wreck", () => new THREE.MeshStandardMaterial({
            color: 0x2c2826,
            metalness: 0.68,
            roughness: 0.5,
        }));
        return { group, collider, hp: FEATURES.barrels.hp, exploded: false, wreckMaterial };
    }

    update(player, enemyManager) {
        const projectiles = player.projectiles;
        for (let p = 0; p < projectiles.length; p += 1) {
            const projectile = projectiles[p];
            if (projectile.dead) continue;
            SEGMENT.set(projectile.previousPosition || projectile.mesh.position, projectile.mesh.position);
            let barrel = null;
            for (let b = 0; b < this.barrels.length; b += 1) {
                const item = this.barrels[b];
                if (item.exploded) continue;
                SEGMENT.closestPointToPoint(item.group.position, true, CLOSEST);
                if (CLOSEST.distanceTo(item.group.position) < projectile.radius + 0.65) {
                    barrel = item;
                    break;
                }
            }
            if (!barrel) continue;
            projectile.dead = true;
            barrel.hp -= projectile.damage;
            if (barrel.hp <= 0) this._explode(barrel, player, enemyManager);
        }
    }

    _explode(barrel, player, enemyManager) {
        if (barrel.exploded || this.disposed) return;
        barrel.exploded = true;
        const position = barrel.group.position.clone();
        // Round 2 (realism review): the barrel leaves a burnt, flattened wreck instead of
        // vanishing. Same meshes with the shared sooty "barrel-wreck" material (created at
        // sector start, same program as the bands), no collider.
        this._wreck(barrel);
        // Removed before the sight tests: the barrel itself must not shadow its own blast.
        this.world.collision.removeDynamic(barrel.collider);
        this.audio?.explosion();
        this.noise?.emit("explosion", position.x, position.z, NOISE.explosionRadius, NOISE.explosionLoudness, "world");
        const eye = player.camera.position;
        const playerDistance = position.distanceTo(eye);
        if (playerDistance <= FEATURES.barrels.explosionRadius && this._blastReaches(position, eye.x, eye.z)) {
            const falloff = 1 - playerDistance / FEATURES.barrels.explosionRadius;
            player.damage(FEATURES.barrels.playerDamage * falloff);
        }
        const options = this._blastOptions;
        options.sightFrom.x = position.x;
        options.sightFrom.z = position.z;
        const killed = enemyManager.damageInRadius(
            position,
            FEATURES.barrels.explosionRadius,
            FEATURES.barrels.damage,
            "barrel",
            options,
        );
        if (killed > 0) player.addScore(killed * FEATURES.barrels.bonusScore);
        this.barrels.forEach((other) => {
            if (other.exploded || other.group.position.distanceTo(position) > FEATURES.barrels.chainRadius) return;
            if (!this._blastReaches(position, other.group.position.x, other.group.position.z)) return;
            const timer = window.setTimeout(() => {
                this.chainTimers.delete(timer);
                this._explode(other, player, enemyManager);
            }, 120);
            this.chainTimers.add(timer);
        });
        this._createExplosion(position);
    }

    /** Turns an exploded barrel into its wreck (squashed, tilted, burnt dark metal). */
    _wreck(barrel) {
        const group = barrel.group;
        const wreck = barrel.wreckMaterial;
        group.traverse((object) => {
            if (object.isMesh) object.material = wreck;
        });
        const squash = 0.42;
        const base = group.position.y - 0.675;
        const turn = (group.position.x * 12.9898 + group.position.z * 78.233) % (Math.PI * 2);
        group.scale.set(1.14, squash, 1.08);
        group.rotation.set(0.1, turn, -0.14);
        group.position.y = base + 0.675 * squash + 0.03;
        barrel.wreck = true;
    }

    _createExplosion(position) {
        this.bus?.emit(EVENTS.explosion, {
            x: position.x,
            y: position.y,
            z: position.z,
            radius: FEATURES.barrels.explosionRadius,
        });
    }

    getState() {
        return this.barrels.map((barrel) => ({
            position: { x: barrel.group.position.x, z: barrel.group.position.z },
            exploded: barrel.exploded,
        }));
    }

    dispose() {
        this.disposed = true;
        this.chainTimers.forEach((timer) => window.clearTimeout(timer));
        this.chainTimers.clear();
        this.barrels.forEach((barrel) => {
            this.visibility?.untrack(barrel.group);
            disposeObject3D(barrel.group);
            if (barrel.exploded) return;
            if (this.world.collision.colliders.includes(barrel.collider)) this.world.collision.removeDynamic(barrel.collider);
        });
    }
}
