import * as THREE from "three";
import { propMaterial } from "./render/materials.js";
import { FEATURES, GAME_CONFIG, WEAPONS } from "./config.js";
import { sharedMerge } from "./systems.js";
import { disposeObject3D } from "./visual-utils.js";

// VIS-8: pickups are real-sized props lying on the floor, PBR without glow: a portable
// medkit 0.45 × 0.16 × 0.3 m with a printed red cross, an ammo can 0.35 × 0.2 × 0.15 m,
// an oxygen bottle Ø 0.18 × 0.6 m, the weapon at its real length (≈ 1 m) and the turret kit
// as a hard case. No glow sprite, no light of their own (the old green point light of every
// medkit flooded rooms and kept a transient slot of the pool busy), no bobbing or spinning;
// the minimap and the context hint make them findable. Two meshes per pickup (case + mark)
// with geometries shared by every pickup of the kind (no upload when an elite drops one).

/** Case colours of the fallback materials (the v7 look comes from materials-v7.js#propBuilder). */
const CASE_COLORS = Object.freeze({
    health: 0xe4e7e6,
    ammo: 0x5c6440,
    weapon: 0x3c4247,
    oxygen: 0x4f7fae,
    turret: 0x8f9396,
});
/** Printed marks: red cross, yellow band, grey grip, light blue band, orange band. */
const MARK_COLORS = Object.freeze({
    health: 0xa8231c,
    ammo: 0xc49a2a,
    weapon: 0xb7bbbe,
    oxygen: 0x8cc4ea,
    turret: 0xd9772a,
});
/** Faint emission of the printed marks (≤ 0.4, readable in the dark, no glow into the room). */
export const PICKUP_MARK_EMISSION = 0.3;

/** Real dimensions of the pickup cases in metres (x × y × z, y up; the bottle: diameter × height). */
export const PICKUP_DIMENSIONS = Object.freeze({
    health: Object.freeze({ x: 0.45, y: 0.16, z: 0.3 }),
    ammo: Object.freeze({ x: 0.35, y: 0.2, z: 0.15 }),
    oxygen: Object.freeze({ x: 0.18, y: 0.6, z: 0.18 }),
    turret: Object.freeze({ x: 0.55, y: 0.22, z: 0.36 }),
    weapon: Object.freeze({ x: 1.05, y: 0.08, z: 0.2 }),
});

const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
/** Cylinder lying along X. */
const tubeX = (radius, length, x, y, z, segments = 10) => new THREE.CylinderGeometry(radius, radius, length, segments)
    .rotateZ(Math.PI / 2)
    .translate(x, y, z);
const tubeY = (radius, length, x, y, z, segments = 14) => new THREE.CylinderGeometry(radius, radius, length, segments)
    .translate(x, y, z);

/** [case parts, mark parts] per pickup shape (feet on y = 0, length along X). */
const SHAPES = Object.freeze({
    health: () => [[
        box(0.45, 0.16, 0.3, 0, 0.08, 0),
        box(0.14, 0.03, 0.03, 0, 0.09, -0.165), // carrying handle
        box(0.04, 0.05, 0.012, -0.15, 0.1, -0.155), // latches
        box(0.04, 0.05, 0.012, 0.15, 0.1, -0.155),
    ], [
        box(0.17, 0.006, 0.055, 0, 0.162, 0), // cross on the lid
        box(0.055, 0.006, 0.17, 0, 0.162, 0),
    ]],
    ammo: () => [[
        box(0.35, 0.17, 0.15, 0, 0.085, 0),
        box(0.36, 0.03, 0.16, 0, 0.185, 0), // lid
        box(0.12, 0.018, 0.025, 0, 0.21, 0), // handle
    ], [
        box(0.352, 0.03, 0.152, 0, 0.13, 0), // stencilled band
    ]],
    oxygen: () => [[
        tubeY(0.09, 0.46, 0, 0.23, 0),
        new THREE.SphereGeometry(0.09, 14, 7, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.46, 0), // shoulder
        tubeY(0.022, 0.07, 0, 0.565, 0, 8), // valve
        tubeY(0.012, 0.05, 0.03, 0.58, 0, 6), // valve knob stem
    ], [
        tubeY(0.0915, 0.06, 0, 0.36, 0), // band
    ]],
    turret: () => [[
        box(0.55, 0.22, 0.36, 0, 0.11, 0),
        box(0.16, 0.03, 0.03, 0, 0.235, 0), // handle on the lid
    ], [
        box(0.552, 0.035, 0.362, 0, 0.17, 0), // orange band
    ]],
    // Weapons lie on their side: the gun's up axis is world +Z.
    shotgun: () => [[
        box(0.3, 0.05, 0.08, 0.02, 0.025, 0), // receiver
        tubeX(0.018, 0.52, 0.43, 0.025, -0.012), // barrel
        tubeX(0.015, 0.42, 0.37, 0.025, 0.028), // magazine tube
        box(0.32, 0.04, 0.1, -0.29, 0.02, 0.018), // stock
        box(0.05, 0.04, 0.1, -0.08, 0.02, 0.07), // grip
    ], [
        tubeX(0.027, 0.15, 0.34, 0.027, 0.028), // pump
    ]],
    flamethrower: () => [[
        tubeX(0.065, 0.36, -0.2, 0.065, 0), // fuel tank
        tubeX(0.022, 0.5, 0.23, 0.05, 0), // fuel line / barrel
        tubeX(0.036, 0.12, 0.46, 0.05, 0), // nozzle shroud
        box(0.05, 0.05, 0.11, 0.02, 0.03, 0.075), // grip
        box(0.18, 0.04, 0.04, -0.2, 0.135, 0), // carry handle
    ], [
        tubeX(0.024, 0.05, 0.545, 0.05, 0), // igniter
    ]],
});

/** @type {Map<string, { case: THREE.BufferGeometry, mark: THREE.BufferGeometry }>} */
const geometryCache = new Map();

/** Shared case and mark geometries of a shape (built once per page, never disposed). */
export function pickupGeometries(shape) {
    let entry = geometryCache.get(shape);
    if (!entry) {
        const [caseParts, markParts] = SHAPES[shape]();
        entry = { case: sharedMerge(caseParts), mark: sharedMerge(markParts) };
        geometryCache.set(shape, entry);
    }
    return entry;
}

/** Shape key of a pickup kind (weapons by subtype). */
export function pickupShape(kind, subtype = null) {
    if (kind === "weapon") return subtype === "flamethrower" ? "flamethrower" : "shotgun";
    return kind;
}

/** Case and mark materials (C4 keys pickup-case:<kind>, pickup-cross:<kind>). */
function pickupMaterials(kind) {
    const caseMaterial = propMaterial(`pickup-case:${kind}`, () => new THREE.MeshStandardMaterial({
        color: CASE_COLORS[kind],
        roughness: kind === "health" ? 0.45 : 0.6,
        metalness: kind === "oxygen" || kind === "weapon" ? 0.55 : 0.15,
    }));
    const markMaterial = propMaterial(`pickup-cross:${kind}`, () => new THREE.MeshStandardMaterial({
        color: MARK_COLORS[kind],
        emissive: MARK_COLORS[kind],
        emissiveIntensity: PICKUP_MARK_EMISSION,
        roughness: 0.5,
        metalness: 0,
    }));
    return { caseMaterial, markMaterial };
}

/**
 * Pickup model (production factory and warmup specimen): two meshes on the floor.
 * @returns {THREE.Group}
 */
export function createPickupModel(kind, subtype = null) {
    const geometries = pickupGeometries(pickupShape(kind, subtype));
    const { caseMaterial, markMaterial } = pickupMaterials(kind);
    const group = new THREE.Group();
    const body = new THREE.Mesh(geometries.case, caseMaterial);
    body.name = "pickup-case";
    const mark = new THREE.Mesh(geometries.mark, markMaterial);
    mark.name = "pickup-mark";
    group.add(body, mark);
    return group;
}

export class PickupManager {
    /**
     * @param {{ lights?: object|null, visibility?: object|null }} [services] room visibility
     *   hooks (ctx.visibility, 01 §4.5) cull the pickups by room; pickups hold no light (VIS-8)
     */
    constructor(scene, world, levelConfig, quality = "high", callbacks = {}, random = Math.random, services = {}) {
        this.scene = scene;
        this.quality = quality;
        this.callbacks = callbacks;
        this.random = random;
        this.lights = services.lights ?? null;
        this.visibility = services.visibility ?? null;
        /** PERF-4 / C8: reused radar array and entries, valid until the next call. */
        this._radar = [];
        this._radarEntries = [];
        this.pickups = world.pickupPoints.map((position) => this._create(position, "health"));
        if (world.weaponPoint && levelConfig.weaponPickup) {
            this.pickups.push(this._create(world.weaponPoint, "weapon", levelConfig.weaponPickup));
        }
        world.ammoPoints.forEach(({ position, type }) => {
            this.pickups.push(this._create(position, "ammo", type));
        });
        if (world.oxygenPickupPoint) {
            this.pickups.push(this._create(world.oxygenPickupPoint, "oxygen"));
        }
        if (world.turretKitPoint) {
            this.pickups.push(this._create(world.turretKitPoint, "turret"));
        }
    }

    _create(position, kind, subtype = null) {
        const group = createPickupModel(kind, subtype);
        // On the floor with a random heading (one random() per pickup, as the old bob phase).
        group.position.set(position.x, 0, position.z);
        group.rotation.y = this.random() * Math.PI * 2;
        group.name = `pickup-${kind}`;
        // Static from here on: no matrix update per frame.
        group.updateMatrix();
        group.matrixAutoUpdate = false;
        group.children.forEach((child) => {
            child.updateMatrix();
            child.matrixAutoUpdate = false;
        });
        this.scene.add(group);
        this.visibility?.track(group);
        return { group, kind, subtype, collected: false };
    }

    update(delta, elapsed, player) {
        const eye = player.camera.position;
        const radiusSq = GAME_CONFIG.pickup.radius * GAME_CONFIG.pickup.radius;
        const pickups = this.pickups;
        for (let index = 0; index < pickups.length; index += 1) {
            const pickup = pickups[index];
            if (pickup.collected) continue;
            // Horizontal distance: the pickup lies on the floor, the camera is at eye height.
            const dx = pickup.group.position.x - eye.x;
            const dz = pickup.group.position.z - eye.z;
            if (dx * dx + dz * dz < radiusSq && this._collect(pickup, player)) {
                pickup.collected = true;
                this._release(pickup);
            }
        }
    }

    _collect(pickup, player) {
        let collected = false;
        if (pickup.kind === "health") collected = player.heal(GAME_CONFIG.pickup.heal);
        if (pickup.kind === "weapon") collected = player.unlockWeapon(pickup.subtype);
        if (pickup.kind === "ammo") collected = player.addAmmo(
            pickup.subtype,
            WEAPONS[pickup.subtype].ammoPickup,
        );
        if (pickup.kind === "oxygen") {
            this.callbacks.onOxygenPickup?.(FEATURES.oxygen.pickupAmount);
            collected = true;
        }
        if (pickup.kind === "turret") {
            this.callbacks.onTurretKit?.();
            collected = true;
        }
        if (collected && pickup.kind !== "health") {
            player.audio?.pickup();
        }
        if (collected) {
            this.callbacks.onCollected?.(pickup.kind, pickup.subtype);
        }
        return collected;
    }

    /**
     * Elite drop: ammo for a special weapon the player already owns, else a medkit.
     * Returns the created pickup (or null).
     */
    addDrop(position, player) {
        const owned = ["shotgun", "flamethrower"].filter((type) => player.unlockedWeapons?.has(type));
        const point = new THREE.Vector3(position.x, 0, position.z);
        const pickup = owned.length
            ? this._create(point, "ammo", owned[Math.floor(this.random() * owned.length)])
            : this._create(point, "health");
        pickup.dropped = true;
        this.pickups.push(pickup);
        return pickup;
    }

    /**
     * Pickups still lying around (C8): one reused array of reused { position } entries, valid
     * only until the next call; consumers read it right away (HUD radar, minimap).
     */
    getRadarEntities() {
        const out = this._radar;
        const entries = this._radarEntries;
        let count = 0;
        for (let index = 0; index < this.pickups.length; index += 1) {
            const pickup = this.pickups[index];
            if (pickup.collected) continue;
            const entry = entries[count] ?? (entries[count] = { position: null });
            entry.position = pickup.group.position;
            out[count] = entry;
            count += 1;
        }
        out.length = count;
        return out;
    }

    _release(pickup) {
        this.visibility?.untrack(pickup.group);
        disposeObject3D(pickup.group);
    }

    dispose() {
        this.pickups.forEach((pickup) => {
            if (!pickup.collected) this._release(pickup);
        });
        this.pickups = [];
    }
}

/** Pickup kinds of the warmup specimen: every case and cross material and every mesh shape. */
const SPECIMEN_KINDS = Object.freeze([
    ["health", null], ["ammo", "shotgun"], ["ammo", "flamethrower"], ["weapon", "shotgun"],
    ["weapon", "flamethrower"], ["oxygen", null], ["turret", null],
]);

/**
 * Prewarm specimen (05 §4.6, 01 §4.3): one pickup of every kind built by the production
 * factory (createPickupModel: the same shared geometries and materials). Registered by
 * game/providers.js#createProviders.
 * @returns {THREE.Group}
 */
export function createPickupWarmupSpecimen() {
    const group = new THREE.Group();
    group.name = "pickup-specimens";
    SPECIMEN_KINDS.forEach(([kind, subtype], index) => {
        const pickup = createPickupModel(kind, subtype);
        pickup.name = `pickup-specimen-${kind}${subtype ? `-${subtype}` : ""}`;
        pickup.position.set(index * 1.2, 0, 0);
        group.add(pickup);
    });
    return group;
}
