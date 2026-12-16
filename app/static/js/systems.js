import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { FEATURES, GAME_CONFIG, NOISE } from "./config.js";
import { circleIntersectsAabb, isInsideAnyCollider } from "./collision.js";
import { propMaterial } from "./render/materials.js";
import {
    createGlowSprite,
    disposeObject3D,
} from "./visual-utils.js";

// Every system takes an optional last `services` argument:
// { lights: LightPool (05 §4.4), noise: NoiseBus (05 §4.3), visibility: room visibility
// hooks (ctx.visibility, 01 §4.5: survivors, the turret and the escape module are culled by room) }.
// Invariants of this file: no system creates a THREE light (flashes borrow a slot of the fixed
// pool, so the scene's light count and with it every lit shader stays as prewarmed), and every
// material that first appears during play is part of createSystemWarmupSpecimen (a material the
// prewarm has not seen compiles its shader in the middle of the game: a visible hitch).

/**
 * Yaw that turns a model whose front faces −Z towards (dx, dz) (CORR-7). Object3D.lookAt
 * turns +Z to the target, which put the turret's barrels and the survivors' visors backwards.
 * @param {number} dx target x − own x
 * @param {number} dz target z − own z
 * @returns {number}
 */
export function yawFacingMinusZ(dx, dz) {
    return Math.atan2(dx, dz) + Math.PI;
}

// --- Airlock wind (CORR-3) --------------------------------------------------------------
// One PointsMaterial per page, never disposed: a material created on every activation was a
// new shader program after the prewarm ("points"), compiled again in every sector because
// disposing the last user released the program. The warmup specimen draws the same instance.
const WIND_PARTICLES = 90;
let windMaterial = null;

/** The shared decompression wind material (lazily created, userData.sharedVisual = true). */
export function airlockWindMaterial() {
    if (!windMaterial) {
        windMaterial = propMaterial("airlock-wind", () => new THREE.PointsMaterial({
            color: 0xc8efff,
            size: 0.09,
            transparent: true,
            opacity: 0.7,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
        }));
        windMaterial.userData.sharedVisual = true;
    }
    return windMaterial;
}

// --- Survivor model (VIS-8) -------------------------------------------------------------
// A plain humanoid (legs, hips, torso, arms, helmet, backpack) in a dark grey work suit with
// light grey reflective stripes and a barely lit visor; front (visor) on −Z, backpack on +Z.
// Three merged geometries shared by every survivor (one per material): 3 draw calls each.
let survivorGeometries = null;

/** A primitive moved into the model's space (optionally tilted around Z first). */
function part(geometry, x, y, z, rotationZ = 0) {
    if (rotationZ) geometry.rotateZ(rotationZ);
    geometry.translate(x, y, z);
    return geometry;
}

/** One shared geometry from indexed primitives (position, normal, uv); the parts are disposed. */
export function sharedMerge(parts) {
    const merged = mergeGeometries(parts, false);
    if (!merged) throw new Error("Prop parts have incompatible attributes");
    parts.forEach((geometry) => geometry.dispose());
    merged.computeBoundingSphere();
    merged.userData.sharedVisual = true;
    return merged;
}

/** Suit, visor and stripe geometries of the survivor (built once per page). */
export function survivorGeometrySet() {
    if (survivorGeometries) return survivorGeometries;
    // Rounded torso and hips: cylinders flattened front to back (a box read as a robot).
    const flat = (geometry, depth) => geometry.scale(1, 1, depth);
    const suit = sharedMerge([
        part(new THREE.CylinderGeometry(0.105, 0.085, 0.8, 10), -0.115, 0.5, 0), // legs (thigh to ankle)
        part(new THREE.CylinderGeometry(0.105, 0.085, 0.8, 10), 0.115, 0.5, 0),
        part(new THREE.BoxGeometry(0.17, 0.11, 0.3), -0.115, 0.055, -0.05), // boots
        part(new THREE.BoxGeometry(0.17, 0.11, 0.3), 0.115, 0.055, -0.05),
        part(flat(new THREE.CylinderGeometry(0.205, 0.2, 0.2, 12), 0.7), 0, 0.96, 0), // hips
        part(flat(new THREE.CylinderGeometry(0.235, 0.2, 0.52, 12), 0.66), 0, 1.3, 0), // torso, wider at the shoulders
        part(new THREE.SphereGeometry(0.105, 10, 6), -0.27, 1.49, 0), // shoulders
        part(new THREE.SphereGeometry(0.105, 10, 6), 0.27, 1.49, 0),
        part(new THREE.CylinderGeometry(0.075, 0.06, 0.58, 8), -0.3, 1.2, 0, -0.1), // arms, hands away from the hips
        part(new THREE.CylinderGeometry(0.075, 0.06, 0.58, 8), 0.3, 1.2, 0, 0.1),
        part(new THREE.SphereGeometry(0.065, 8, 6), -0.333, 0.875, 0), // gloves
        part(new THREE.SphereGeometry(0.065, 8, 6), 0.333, 0.875, 0),
        part(new THREE.CylinderGeometry(0.11, 0.135, 0.07, 10), 0, 1.585, 0), // helmet collar
        part(new THREE.SphereGeometry(0.165, 16, 12), 0, 1.745, 0), // helmet
        part(new THREE.BoxGeometry(0.2, 0.13, 0.06), 0, 1.34, -0.165), // chest control unit
        part(new THREE.BoxGeometry(0.36, 0.5, 0.18), 0, 1.28, 0.215), // backpack
        part(new THREE.CylinderGeometry(0.05, 0.05, 0.42, 8), 0.12, 1.3, 0.325), // oxygen cylinder
    ]);
    const visor = sharedMerge([
        // Front patch of a slightly larger sphere: phi around −Z, theta around the eyes.
        part(new THREE.SphereGeometry(0.172, 14, 8, Math.PI * 1.5 - 0.65, 1.3, Math.PI * 0.36, Math.PI * 0.26), 0, 1.745, 0),
    ]);
    const stripe = sharedMerge([
        part(flat(new THREE.CylinderGeometry(0.217, 0.214, 0.05, 12), 0.66), 0, 1.18, 0), // chest bands
        part(flat(new THREE.CylinderGeometry(0.233, 0.23, 0.05, 12), 0.66), 0, 1.42, 0),
        part(new THREE.CylinderGeometry(0.098, 0.096, 0.05, 10), -0.115, 0.32, 0), // leg bands
        part(new THREE.CylinderGeometry(0.098, 0.096, 0.05, 10), 0.115, 0.32, 0),
        part(new THREE.CylinderGeometry(0.077, 0.076, 0.045, 8), -0.29, 1.3, 0, -0.1), // arm bands
        part(new THREE.CylinderGeometry(0.077, 0.076, 0.045, 8), 0.29, 1.3, 0, 0.1),
        part(new THREE.BoxGeometry(0.37, 0.04, 0.19), 0, 1.44, 0.215), // backpack band
    ]);
    survivorGeometries = { suit, visor, stripe };
    return survivorGeometries;
}

/** PBR materials of the survivor (C4 keys; the v7 look comes from render/materials-v7.js#propBuilder). */
function survivorMaterials() {
    return {
        suit: propMaterial("survivor-suit", () => new THREE.MeshStandardMaterial({
            color: 0x3b4046,
            roughness: 0.85,
            metalness: 0,
        })),
        visor: propMaterial("survivor-visor", () => new THREE.MeshStandardMaterial({
            color: 0x1c2a30,
            emissive: 0x39bfff,
            emissiveIntensity: 0.2,
            metalness: 0.2,
            roughness: 0.1,
        })),
        stripe: propMaterial("survivor-stripe", () => new THREE.MeshStandardMaterial({
            color: 0xb9bec2,
            roughness: 0.5,
            metalness: 0,
        })),
    };
}

/**
 * Survivor model (production factory and warmup specimen): feet on y = 0, visor on −Z.
 * @returns {THREE.Group}
 */
export function createSurvivorModel() {
    const geometries = survivorGeometrySet();
    const materials = survivorMaterials();
    const group = new THREE.Group();
    for (const key of ["suit", "visor", "stripe"]) {
        const mesh = new THREE.Mesh(geometries[key], materials[key]);
        mesh.name = `survivor-${key}`;
        group.add(mesh);
    }
    return group;
}

// --- Turret placement (CORR-2) ------------------------------------------------------------
/**
 * A closed or locked door overlaps the circle: collision.isDoorShotBlocked (world C1), else
 * isShotBlocked minus the colliders isBlocked already reports.
 */
function doorCutsFootprint(collision, x, z, radius) {
    if (typeof collision.isDoorShotBlocked === "function") return collision.isDoorShotBlocked(x, z, radius);
    if (typeof collision.isShotBlocked !== "function") return false;
    return collision.isShotBlocked(x, z, radius) && !(collision.isBlocked?.(x, z, radius) ?? false);
}

/** Distances (× placementDistance) tried in order; the last ones are short (≈ 1 m). */
const TURRET_PLACEMENT_SCALES = Object.freeze([1, 0.75, 0.5, 1.25, 1.5, 0.42]);
const TURRET_HALF_SIZE = 0.55;
/** The turret looks for a new visible target at most this often (between, it keeps its target). */
export const TURRET_RETARGET_INTERVAL = 0.25;
export const TURRET_BLOCKED_HINT = "Věžičku sem nelze postavit.";

export class AirlockSystem {
    constructor(scene, position, audio, callbacks = {}, services = {}) {
        this.scene = scene;
        this.position = position;
        this.audio = audio;
        this.callbacks = callbacks;
        this.noise = services.noise ?? null;
        this.used = false;
        this.activeRemaining = 0;
        this.particles = null;
        /** Unit XZ direction the decompression wind blows (02 §16 #6); legacy +X. */
        this.ventDirection = { x: 1, z: 0 };
        /**
         * CORR-6: the decompression reaches the airlock room only. roomId + collision come from
         * setRoom() (v7 world); sightOrigin is the interaction point in front of the panel (the
         * panel itself sits in the wall and would block every line of sight).
         */
        this.roomId = null;
        this.collision = null;
        this.sightOrigin = null;
        this._windPositions = null;
    }

    /**
     * v7 world: the airlock's room, the collision facade and a point inside the room.
     * @param {{ roomId?: string|null, collision?: object|null, sightOrigin?: { x: number, z: number }|null }} options
     */
    setRoom({ roomId = null, collision = null, sightOrigin = null } = {}) {
        this.roomId = roomId;
        this.collision = collision;
        this.sightOrigin = sightOrigin ? { x: sightOrigin.x, z: sightOrigin.z } : null;
    }

    /**
     * Options for enemyManager.killInRadius (C2): only enemies in the airlock room, or in a
     * door passage (no room) with a line of sight from inside the room. Without room data:
     * line of sight from the sight origin.
     */
    _suctionOptions() {
        const from = this.sightOrigin ?? this.position;
        const collision = this.collision;
        if (this.roomId && typeof collision?.roomAt === "function") {
            const roomId = this.roomId;
            return {
                skipVent: true,
                sightFrom: from,
                filter: (enemy) => {
                    const position = enemy.group.position;
                    const room = collision.roomAt(position.x, position.z);
                    if (room === roomId) return true;
                    if (room != null) return false;
                    return typeof collision.hasLineOfSight === "function"
                        && collision.hasLineOfSight(from.x, from.z, position.x, position.z, 0);
                },
            };
        }
        return { requireSight: true, sightFrom: from };
    }

    /** v7 world: world.features.airlock.ventDirection (towards the outer hatch). */
    setVentDirection(direction) {
        const length = Math.hypot(direction?.x ?? 0, direction?.z ?? 0);
        if (!(length > 1e-6)) return;
        this.ventDirection.x = direction.x / length;
        this.ventDirection.z = direction.z / length;
    }

    isNear(player) {
        return Boolean(
            this.position
            && player.camera.position.distanceTo(this.position) <= FEATURES.airlock.interactionRadius,
        );
    }

    interact(player, enemyManager) {
        if (!this.isNear(player) || this.used) return false;
        this.used = true;
        this.activeRemaining = FEATURES.airlock.duration;
        const killed = enemyManager.killInRadius(
            this.position,
            FEATURES.airlock.suctionRadius,
            "airlock",
            this._suctionOptions(),
        );
        player.addScore(killed * FEATURES.airlock.scoreBonus);
        this.audio?.decompression();
        this.noise?.emit("alarm", this.position.x, this.position.z, NOISE.airlockRadius, NOISE.airlockLoudness, "world");
        this._createWind();
        this.callbacks.onActivated?.(killed);
        return true;
    }

    _createWind() {
        // Deterministic particle cloud (no Math.random): the same pattern every activation.
        const geometry = new THREE.BufferGeometry();
        const positions = new Float32Array(WIND_PARTICLES * 3);
        for (let index = 0; index < WIND_PARTICLES; index += 1) {
            const a = (index * 0.618034) % 1;
            const b = (index * 0.754878) % 1;
            const c = (index * 0.569840) % 1;
            positions[index * 3] = this.position.x + (a - 0.5) * 12;
            positions[index * 3 + 1] = b * 4;
            positions[index * 3 + 2] = this.position.z + (c - 0.5) * 12;
        }
        geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        this.particles = new THREE.Points(geometry, airlockWindMaterial());
        this.particles.name = "airlock-wind";
        this.scene.add(this.particles);
    }

    update(delta) {
        if (this.activeRemaining <= 0) return;
        this.activeRemaining -= delta;
        if (this.particles) {
            const positions = this.particles.geometry.attributes.position;
            const dx = this.ventDirection.x * delta * 7;
            const dz = this.ventDirection.z * delta * 7;
            for (let index = 0; index < positions.count; index += 1) {
                positions.setX(index, positions.getX(index) + dx);
                positions.setZ(index, positions.getZ(index) + dz);
            }
            positions.needsUpdate = true;
        }
        if (this.activeRemaining <= 0) this._removeWind();
    }

    /** Removes the wind; only the geometry is disposed, the material is shared for the page. */
    _removeWind() {
        if (!this.particles) return;
        this.scene.remove(this.particles);
        this.particles.geometry.dispose();
        this.particles = null;
    }

    dispose() {
        this._removeWind();
    }
}

export class OxygenSystem {
    constructor(zone, audio, callbacks = {}) {
        this.zone = zone;
        this.audio = audio;
        this.callbacks = callbacks;
        this.oxygen = FEATURES.oxygen.max;
        this.inZone = false;
        this.warningTimer = 0;
    }

    update(delta, player) {
        if (!this.zone) return;
        const { x, z } = player.camera.position;
        this.inZone = x >= this.zone.minX && x <= this.zone.maxX
            && z >= this.zone.minZ && z <= this.zone.maxZ;
        if (this.inZone) {
            this.oxygen = Math.max(0, this.oxygen - delta);
            if (this.oxygen <= 0) player.damage(FEATURES.oxygen.damagePerSecond * delta);
            if (this.oxygen <= FEATURES.oxygen.warningThreshold) {
                this.warningTimer -= delta;
                if (this.warningTimer <= 0) {
                    this.warningTimer = 0.8;
                    this.audio?.oxygenWarning();
                }
            }
        } else {
            this.oxygen = Math.min(
                FEATURES.oxygen.max,
                this.oxygen + FEATURES.oxygen.refillRate * delta,
            );
        }
        this.callbacks.onChange?.(this.oxygen, this.inZone);
    }

    refill(amount = FEATURES.oxygen.pickupAmount) {
        this.oxygen = Math.min(FEATURES.oxygen.max, this.oxygen + amount);
        this.callbacks.onChange?.(this.oxygen, this.inZone);
    }
}

export class SurvivorManager {
    constructor(scene, positions, audio, callbacks = {}, services = {}) {
        this.scene = scene;
        this.audio = audio;
        this.callbacks = callbacks;
        this.lights = services.lights ?? null;
        this.visibility = services.visibility ?? null;
        this.total = positions.length;
        this.rescued = 0;
        /** PERF-4 / C8: reused radar array and entries, valid until the next call. */
        this._radar = [];
        this._radarEntries = [];
        this.survivors = positions.map((position, index) => this._create(position, index));
    }

    _create(position, index) {
        const group = createSurvivorModel();
        // Feet on the floor (the world point carries the old floating height).
        group.position.set(position.x, 0, position.z);
        group.name = `survivor-${index}`;
        this.scene.add(group);
        this.visibility?.track(group);
        return { group, rescued: false };
    }

    update(player) {
        const eye = player.camera.position;
        const radius = FEATURES.survivors.rescueRadius;
        for (let index = 0; index < this.survivors.length; index += 1) {
            const survivor = this.survivors[index];
            if (survivor.rescued) continue;
            const group = survivor.group;
            const dx = eye.x - group.position.x;
            const dz = eye.z - group.position.z;
            // CORR-7: the visor (−Z) faces the player; never Object3D.lookAt.
            group.rotation.y = yawFacingMinusZ(dx, dz);
            // Horizontal distance: the survivor stands on the floor, the camera is at eye height.
            if (dx * dx + dz * dz <= radius * radius) {
                survivor.rescued = true;
                this.rescued += 1;
                player.addScore(FEATURES.survivors.score);
                this.audio?.survivorTeleport();
                this._teleportEffect(group.position);
                this.visibility?.untrack(group);
                disposeObject3D(group);
                this.callbacks.onRescued?.(this.rescued, this.total);
            }
        }
    }

    _teleportEffect(position) {
        // Teleport flash through the light pool (05 §4.4), gone after 350 ms as before.
        const flash = new THREE.Object3D();
        flash.name = "teleport-flash";
        flash.position.set(position.x, 1.2, position.z);
        this.scene.add(flash);
        this.lights?.attachTransient(flash, { color: 0x48aaff, intensity: 14, range: 8, priority: 2, life: 0.35 });
        window.setTimeout(() => {
            this.lights?.detach(flash);
            this.scene.remove(flash);
        }, 350);
    }

    /**
     * Survivors still waiting (C8): one reused array of reused { position } entries, valid
     * only until the next call; consumers read it right away (HUD radar, minimap, test API).
     */
    getRadarEntities() {
        const out = this._radar;
        const entries = this._radarEntries;
        let count = 0;
        for (let index = 0; index < this.survivors.length; index += 1) {
            const survivor = this.survivors[index];
            if (survivor.rescued) continue;
            const entry = entries[count] ?? (entries[count] = { position: null });
            entry.position = survivor.group.position;
            out[count] = entry;
            count += 1;
        }
        out.length = count;
        return out;
    }

    dispose() {
        this.survivors.forEach((survivor) => {
            if (survivor.rescued) return;
            this.visibility?.untrack(survivor.group);
            disposeObject3D(survivor.group);
        });
    }
}

export class TurretSystem {
    /** @param {object} world WorldData; the turret collider goes through world.collision.addDynamic/removeDynamic */
    constructor(scene, world, audio, callbacks = {}, services = {}) {
        this.scene = scene;
        this.world = world;
        this.audio = audio;
        this.callbacks = callbacks;
        this.lights = services.lights ?? null;
        this.noise = services.noise ?? null;
        this.visibility = services.visibility ?? null;
        this._muzzlePatch = { intensity: 0 };
        this.kits = 0;
        // Upgrades between sectors: extra seconds of turret lifetime.
        this.lifetimeBonus = 0;
        this.active = null;
    }

    addKit() {
        this.kits += 1;
        this.callbacks.onHint?.(`[T] VĚŽIČKA (${this.kits})`);
    }

    place(player) {
        if (this.kits <= 0 || this.active) return false;
        const position = this.findPlacement(player);
        if (!position) {
            this.callbacks.onHint?.(TURRET_BLOCKED_HINT);
            return false;
        }
        const group = this._createModel();
        group.position.set(position.x, 0, position.z);
        // Face the way the player looks until the first target (barrels on −Z).
        group.rotation.y = yawFacingMinusZ(position.x - player.camera.position.x, position.z - player.camera.position.z);
        this.scene.add(group);
        this.visibility?.track(group);
        const collider = {
            id: "active-turret",
            type: "turret",
            minX: position.x - TURRET_HALF_SIZE,
            maxX: position.x + TURRET_HALF_SIZE,
            minZ: position.z - TURRET_HALF_SIZE,
            maxZ: position.z + TURRET_HALF_SIZE,
            // A 1.2 m tripod blocks movement, not sight: otherwise every line of sight from the
            // turret's own centre (getNearestVisible, AI grid) started inside its collider.
            top: 1.3,
            blocksSight: false,
        };
        this.world.collision.addDynamic(collider);
        const muzzle = group.userData.muzzle;
        this.active = {
            group,
            collider,
            remaining: FEATURES.turret.lifetime + this.lifetimeBonus,
            ammo: FEATURES.turret.ammo,
            cooldown: 0,
            target: null,
            retarget: 0,
            muzzleIntensity: 0,
            muzzleHandle: this.lights
                ? this.lights.attachTransient(muzzle, { color: 0xffe15a, intensity: 0, range: 5, priority: 2 })
                : -1,
        };
        this.kits -= 1;
        return true;
    }

    /**
     * CORR-2: the first candidate in front of the player (TURRET_PLACEMENT_SCALES ×
     * placementDistance, the short ones last) that is on the walkable floor, visible from the
     * player (no wall between), clear of every collider by 0.6 m and not overlapping the
     * player. null when there is none (e.g. facing a wall at arm's length).
     * @returns {{ x: number, z: number }|null}
     */
    findPlacement(player) {
        const collision = this.world.collision;
        const origin = player.camera.position;
        const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(player.camera.quaternion);
        forward.y = 0;
        if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1);
        forward.normalize();
        const playerRadius = GAME_CONFIG.player.radius + 0.05;
        for (const scale of TURRET_PLACEMENT_SCALES) {
            const distance = FEATURES.turret.placementDistance * scale;
            const x = origin.x + forward.x * distance;
            const z = origin.z + forward.z * distance;
            if (typeof collision.isWalkable === "function" && !collision.isWalkable(x, z)) continue;
            if (typeof collision.hasLineOfSight === "function"
                && !collision.hasLineOfSight(origin.x, origin.z, x, z, 0.2)) continue;
            if (isInsideAnyCollider({ x, z }, 0.6, collision.colliders)) continue;
            // Not in the passage of a closed or locked door (the leaf would cut the turret).
            if (doorCutsFootprint(collision, x, z, TURRET_HALF_SIZE)) continue;
            const box = {
                minX: x - TURRET_HALF_SIZE,
                maxX: x + TURRET_HALF_SIZE,
                minZ: z - TURRET_HALF_SIZE,
                maxZ: z + TURRET_HALF_SIZE,
            };
            if (circleIntersectsAabb(origin.x, origin.z, playerRadius, box)) continue;
            return { x, z };
        }
        return null;
    }

    _createModel() {
        const group = new THREE.Group();
        const metal = propMaterial("turret-metal", () => new THREE.MeshPhysicalMaterial({
            color: 0x5d6870,
            metalness: 0.88,
            roughness: 0.24,
            clearcoat: 0.3,
        }));
        for (let index = 0; index < 3; index += 1) {
            const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.07, 1.2, 6), metal);
            const angle = index * Math.PI * 2 / 3;
            leg.rotation.z = 0.45;
            leg.rotation.y = angle;
            leg.position.set(Math.cos(angle) * 0.28, 0.48, Math.sin(angle) * 0.28);
            group.add(leg);
        }
        const head = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.32, 0.48), metal);
        head.position.y = 1.05;
        head.name = "turret-head";
        group.add(head);
        for (const side of [-1, 1]) {
            const barrel = new THREE.Mesh(
                new THREE.CylinderGeometry(0.055, 0.07, 0.82, 10),
                metal,
            );
            barrel.rotation.x = Math.PI / 2;
            barrel.position.set(side * 0.2, 1.05, -0.56);
            group.add(barrel);
        }
        // Muzzle flash point; the light comes from the light pool in place() (05 §4.4).
        const muzzle = new THREE.Object3D();
        muzzle.name = "turret-muzzle";
        muzzle.position.set(0, 0, -0.55);
        head.add(muzzle);
        const sensor = createGlowSprite(0xffe15a, 0.36, 0.75);
        sensor.position.set(0, 0.08, -0.28);
        head.add(sensor);
        group.userData.muzzle = muzzle;
        return group;
    }

    update(delta, enemyManager) {
        if (!this.active) {
            this.callbacks.onLifetime?.(0);
            return;
        }
        const active = this.active;
        active.remaining -= delta;
        active.cooldown -= delta;
        active.retarget -= delta;
        const position = active.group.position;
        const range = FEATURES.turret.range;
        let target = active.target;
        if (target && (target.dead || target.inVent || target.group.position.distanceTo(position) > range)) target = null;
        if (!target || active.retarget <= 0) {
            // CORR-2: only an enemy the turret can see (C3), looked up ≈ 4× per second.
            active.retarget = TURRET_RETARGET_INTERVAL;
            target = typeof enemyManager.getNearestVisible === "function"
                ? enemyManager.getNearestVisible(position, range)
                : enemyManager.getNearest(position, range);
        }
        active.target = target ?? null;
        if (target) {
            const aim = target.group.position;
            // CORR-7: the barrels (−Z) point at the target; never Object3D.lookAt.
            active.group.rotation.y = yawFacingMinusZ(aim.x - position.x, aim.z - position.z);
            if (active.cooldown <= 0 && active.ammo > 0) {
                // The held target may have moved behind a wall since the lookup.
                if (this._canSee(position, aim)) {
                    enemyManager.damageEnemy(target, FEATURES.turret.damage, "turret");
                    active.cooldown = FEATURES.turret.cooldown;
                    active.ammo -= 1;
                    active.muzzleIntensity = 12;
                    this.audio?.turretShot();
                    this.noise?.emit("turret", position.x, position.z, NOISE.turretRadius, NOISE.turretLoudness, "turret");
                } else {
                    active.target = null;
                    active.retarget = 0;
                }
            }
        }
        active.muzzleIntensity = Math.max(0, active.muzzleIntensity - delta * 80);
        if (active.muzzleHandle > 0) {
            this._muzzlePatch.intensity = active.muzzleIntensity;
            this.lights.updateTransient?.(active.muzzleHandle, this._muzzlePatch);
        }
        this.callbacks.onLifetime?.(active.remaining);
        if (active.remaining <= 0 || active.ammo <= 0) this._remove();
    }

    /** Floor-plan line of sight turret → target (walls and closed doors); true without collision data. */
    _canSee(from, to) {
        const collision = this.world?.collision;
        if (typeof collision?.hasLineOfSight !== "function") return true;
        return collision.hasLineOfSight(from.x, from.z, to.x, to.z, 0);
    }

    _remove() {
        if (!this.active) return;
        this.lights?.detach(this.active.group.userData.muzzle);
        this.visibility?.untrack(this.active.group);
        disposeObject3D(this.active.group);
        if (this.world.collision.colliders.includes(this.active.collider)) this.world.collision.removeDynamic(this.active.collider);
        this.active = null;
        this.callbacks.onLifetime?.(0);
    }

    dispose() {
        this._remove();
    }
}

export class SelfDestructSystem {
    constructor(scene, escapePoint, audio, callbacks = {}, services = {}) {
        this.scene = scene;
        this.escapePoint = escapePoint;
        this.audio = audio;
        this.callbacks = callbacks;
        this.lights = services.lights ?? null;
        this.noise = services.noise ?? null;
        this.visibility = services.visibility ?? null;
        this.beacon = null;
        this.active = false;
        this.remaining = FEATURES.selfDestruct.duration;
        this.graceRemaining = 0;
        this.module = null;
    }

    start(enemyManager) {
        if (this.active || !this.escapePoint) return;
        this.active = true;
        this.remaining = FEATURES.selfDestruct.duration;
        this.graceRemaining = 0.5;
        this.audio?.selfDestructAlarm();
        this.noise?.emit(
            "alarm",
            this.escapePoint.x,
            this.escapePoint.z,
            NOISE.selfDestructRadius,
            NOISE.selfDestructLoudness,
            "world",
        );
        this._createEscapeModule();
        const escape = new THREE.Vector3(this.escapePoint.x, 0, this.escapePoint.z);
        // Nav nodes 7–24 m from the escape module: always inside the station
        // (the old fixed −Z offsets put them in the void outside the hull).
        const nodes = (enemyManager.world?.nav?.nodes || [])
            .map((node) => new THREE.Vector3(node.x, 0, node.z))
            .filter((point) => {
                const distance = point.distanceTo(escape);
                return distance >= 7 && distance <= 24;
            })
            .sort((a, b) => a.distanceTo(escape) - b.distanceTo(escape));
        for (let index = 0; index < FEATURES.selfDestruct.finalCrawlers; index += 1) {
            const point = nodes.length ? nodes[index % nodes.length].clone() : null;
            enemyManager.spawn("crawler", point);
        }
        this.callbacks.onStart?.(this.remaining);
    }

    _createEscapeModule() {
        const group = new THREE.Group();
        const hull = new THREE.Mesh(
            new THREE.CylinderGeometry(1.8, 2.4, 4, 10),
            propMaterial("escape-hull", () => new THREE.MeshPhysicalMaterial({
                color: 0xc7d2d8,
                emissive: 0x35ff8b,
                emissiveIntensity: 1.1,
                metalness: 0.82,
                roughness: 0.22,
                clearcoat: 0.35,
            })),
        );
        hull.rotation.x = Math.PI / 2;
        hull.position.y = 1.6;
        group.add(hull);
        // Escape beacon through the light pool (05 §4.4).
        const beacon = new THREE.Object3D();
        beacon.name = "escape-beacon";
        beacon.position.y = 2.2;
        group.add(beacon);
        this.lights?.attachTransient(beacon, { color: 0x35ff8b, intensity: 14, range: 18, priority: 2 });
        this.beacon = beacon;
        const portalGlow = createGlowSprite(0x35ff8b, 4.8, 0.34);
        portalGlow.position.y = 1.8;
        group.add(portalGlow);
        group.position.copy(this.escapePoint);
        this.scene.add(group);
        this.visibility?.track(group);
        this.module = group;
    }

    update(delta, player) {
        if (!this.active) return;
        this.remaining -= delta;
        this.graceRemaining = Math.max(0, this.graceRemaining - delta);
        this.callbacks.onTick?.(this.remaining);
        if (
            this.graceRemaining <= 0
            && player.camera.position.distanceTo(this.escapePoint) <= FEATURES.selfDestruct.escapeRadius
        ) {
            this.active = false;
            const bonus = Math.ceil(this.remaining) * FEATURES.selfDestruct.scorePerSecond;
            player.addScore(bonus);
            this.callbacks.onEscaped?.(bonus);
        } else if (this.remaining <= 0) {
            this.active = false;
            this.callbacks.onExploded?.();
            player.damage(GAME_CONFIG.player.maxHp * 2);
        }
    }

    dispose() {
        if (this.beacon) this.lights?.detach(this.beacon);
        if (this.module) {
            this.visibility?.untrack(this.module);
            disposeObject3D(this.module);
        }
    }
}

/**
 * Prewarm specimen (05 §4.6, 01 §4.3): the turret, the escape module, a survivor and the
 * airlock wind (the same shared PointsMaterial as _createWind, CORR-3), which appear only
 * during a sector, built by the production factories without light bindings. Registered by
 * game/providers.js#createProviders.
 * @returns {THREE.Group}
 */
export function createSystemWarmupSpecimen() {
    const group = new THREE.Group();
    group.name = "system-specimens";
    const turret = TurretSystem.prototype._createModel.call({});
    turret.scale.setScalar(0.5);
    group.add(turret);
    const escapeOwner = { lights: null, scene: group, escapePoint: new THREE.Vector3(2, 0, 0) };
    SelfDestructSystem.prototype._createEscapeModule.call(escapeOwner);
    escapeOwner.module?.scale.setScalar(0.2);
    const survivor = createSurvivorModel();
    survivor.name = "survivor-specimen";
    survivor.position.set(-1.2, 0, 0);
    survivor.scale.setScalar(0.5);
    group.add(survivor);
    const windGeometry = new THREE.BufferGeometry();
    windGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0.5, 0, 0.2, 0.6, 0, -0.2, 0.4, 0]), 3));
    const wind = new THREE.Points(windGeometry, airlockWindMaterial());
    wind.name = "airlock-wind-specimen";
    group.add(wind);
    return group;
}
