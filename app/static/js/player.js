import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { effectMaterial, propMaterial } from "./render/materials.js";
import { GAME_CONFIG, NOISE, VISUALS, WEAPONS } from "./config.js";
import { EVENTS } from "./core/events.js";
import { obbHitNormal } from "./visuals/fx/fx-math.js";
import { actionForCode, defaultSettings, isActionHeld } from "./settings.js";
import {
    createGlowSprite,
    createParticleBurst,
    createSmokeSprite,
    disposeObject3D,
    getFrameAllocations,
    getVisuals,
    noteAllocation,
    resetFrameAllocations,
} from "./visual-utils.js";

// Pooled projectiles kept per weapon type (more are disposed when they come back).
const PROJECTILE_POOL_SIZE = 32;
const BASE_LOOK_SENSITIVITY = 0.0022;
const WEAPON_ACTIONS = { weapon1: "pulse", weapon2: "shotgun", weapon3: "flamethrower" };
const SMOKE_POOL_SIZE = 12;
const SMOKE_LIFE = 0.65;
const SMOKE_OPACITY = 0.42;
const EMPTY_COLLIDERS = Object.freeze([]);
const WEAPON_COLORS = Object.freeze({ pulse: 0x19cfc4, shotgun: 0xffa93d, flamethrower: 0xff5125 });
const MUZZLE_POSITION = Object.freeze({ x: 0.04, y: 0.05, z: -1.24 });
// Knock-back of applyImpulse (03 §17 #2, the ram's 9 m/s): exponential damping per second
// and a cap on the stacked speed.
const IMPULSE_DAMPING = 6;
const IMPULSE_MAX_SPEED = 14;
const INDICATOR_COUNT = 4;
/** GAME-2: a projectile closer than this to the floor hits it (and stops). */
const FLOOR_HIT_HEIGHT = 0.02;
/**
 * Pseudo colliders of the surfaces that are no collider (GAME-1, GAME-2): _spawnImpact uses
 * their fixed normal instead of obbHitNormal; `surface` goes to D's projectile:impact.
 * The door normal is filled per hit (collision.raycastCircle, else against the flight).
 */
const FLOOR_SURFACE = Object.freeze({ type: "floor", surface: "floor", normal: Object.freeze({ x: 0, y: 1, z: 0 }) });
const CEILING_SURFACE = Object.freeze({ type: "ceiling", surface: "ceiling", normal: Object.freeze({ x: 0, y: -1, z: 0 }) });

/**
 * One indexed geometry from part geometries already transformed into the model's space
 * (same attributes: position, normal, uv). The parts are disposed. A5: viewmodel draw calls.
 * @param {THREE.BufferGeometry[]} parts
 * @returns {THREE.BufferGeometry}
 */
export function mergeParts(parts) {
    const merged = mergeGeometries(parts, false);
    if (!merged) throw new Error("Viewmodel parts have incompatible attributes");
    parts.forEach((geometry) => geometry.dispose());
    merged.computeBoundingSphere();
    return merged;
}

/**
 * Shows `lit` of the INDICATOR_COUNT ammo indicators of a viewmodel lit (accent) and the rest
 * unlit ("off" material) through the draw ranges of the two indicator meshes; an empty range
 * hides its mesh (three would still issue an empty draw call). No allocation.
 * @param {THREE.Group} model weapon viewmodel (_buildWeaponModel)
 * @param {number} lit 0..INDICATOR_COUNT
 */
export function setAmmoIndicators(model, lit) {
    const { indicatorLit, indicatorUnlit, indicatorStride } = model.userData;
    if (!indicatorLit || !indicatorUnlit) return;
    const count = Math.max(0, Math.min(INDICATOR_COUNT, Math.floor(lit)));
    indicatorLit.geometry.setDrawRange(0, count * indicatorStride);
    indicatorLit.visible = count > 0;
    indicatorUnlit.geometry.setDrawRange(count * indicatorStride, (INDICATOR_COUNT - count) * indicatorStride);
    indicatorUnlit.visible = count < INDICATOR_COUNT;
}

// Hot-path constants and scratch objects (01 §4.9: no allocation per frame or per shot).
const UP = new THREE.Vector3(0, 1, 0);
const FORWARD = new THREE.Vector3(0, 0, -1);
// Look of the instanced projectiles per weapon (legacy glow sprite sizes). The flame is
// additive glow only (no opaque core), so overlapping blobs build up like fire
// (01 §4.6: the flame belongs to particles once stream D's pools exist).
// Round 2 (realism review): the drawn tracer does not follow the collision radius. Pulse
// bolts are thin HDR streaks (core radius 1.2 cm, ≥ 1.8 m long, × 9 so they pass the bloom
// threshold), shotgun pellets short thin tracers; both leave the viewmodel's muzzle
// (projectile-renderer.js TRACER_LOOK). The collision radii in config/weapons.js are unchanged.
const PROJECTILE_LOOKS = Object.freeze({
    pulse: { glowSize: 0.18, coreScale: 1, coreRadius: 0.015, minStreak: 1.8, streakSeconds: 0.05, coreIntensity: 9, glowOpacity: 0.55, tracer: true },
    shotgun: { glowSize: 0.05, coreScale: 1, coreRadius: 0.006, minStreak: 0.7, streakSeconds: 0.025, coreIntensity: 7, glowOpacity: 0.4, tracer: true },
    flamethrower: { glowSize: 0.95, coreScale: 0, glowOpacity: 1 },
});

/**
 * A3 (01 §4.6): factory of the instanced projectile renderer
 * (render/projectile-renderer.js), installed by render/install.js. Without it (unit
 * tests) projectiles stay pooled meshes.
 * @type {((scene: THREE.Scene, player: Player) => object)|null}
 */
let projectileRendererFactory = null;

/** Installs (or with null removes) the projectile renderer factory for new players. */
export function configureProjectileRenderer(factory) {
    projectileRendererFactory = typeof factory === "function" ? factory : null;
}

/** The installed projectile renderer factory (null = pooled meshes). */
export function getProjectileRendererFactory() {
    return projectileRendererFactory;
}

/**
 * Circle vs collider without allocation: the same answer as collision.js
 * circleIntersectsObb (AABB when yaw is 0, otherwise the oriented box).
 */
function circleHitsCollider(x, z, radius, box) {
    const yaw = box.yaw ?? 0;
    if (!yaw) {
        const closestX = Math.max(box.minX, Math.min(x, box.maxX));
        const closestZ = Math.max(box.minZ, Math.min(z, box.maxZ));
        const dx = x - closestX;
        const dz = z - closestZ;
        return dx * dx + dz * dz < radius * radius;
    }
    const cx = box.cx ?? (box.minX + box.maxX) / 2;
    const cz = box.cz ?? (box.minZ + box.maxZ) / 2;
    const explicitHalf = box.halfW != null && box.halfD != null;
    const halfW = explicitHalf ? box.halfW : (box.maxX - box.minX) / 2;
    const halfD = explicitHalf ? box.halfD : (box.maxZ - box.minZ) / 2;
    const dx = x - cx;
    const dz = z - cz;
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const localX = dx * cos - dz * sin;
    const localZ = dx * sin + dz * cos;
    const ox = localX - Math.max(-halfW, Math.min(localX, halfW));
    const oz = localZ - Math.max(-halfD, Math.min(localZ, halfD));
    return ox * ox + oz * oz < radius * radius;
}

/**
 * Where a projectile stopped (one reused record per pooled projectile): the real collider,
 * or the type, surface and normal of a pseudo collider (door, floor, ceiling).
 */
function createHitRecord() {
    return { collider: null, type: "", surface: "", nx: 0, ny: 0, nz: 0 };
}

/** projectile:impact surface of a collider or pseudo collider (D's 04 §10.5 table). */
function impactSurface(collider) {
    if (collider.surface) return collider.surface;
    if (collider.type === "barrel") return "barrel";
    if (collider.type === "door-locked") return "door";
    return "metal";
}

export class Player {
    /**
     * @param {{ lights?: object|null, noise?: object|null, visuals?: object|null, bus?: object|null }} [services]
     *   lights: LightPool (05 §4.4) for the muzzle flash. The player never creates a light:
     *     the number of lights in the scene is constant for the whole session, because three.js
     *     recompiles every lit shader when it changes (the old freeze before the first shot);
     *   noise: NoiseBus (05 §4.3): gunshots, footsteps and projectile impacts;
     *   visuals: ctx.visuals of stream D (visuals: "v7"): the procedural weapons and effects (R-A6);
     *   bus: EventBus for player:shot, player:weaponChanged and projectile:impact (05 §3.5).
     */
    constructor(camera, scene, canvas, audio, callbacks = {}, services = {}) {
        this.camera = camera;
        this.scene = scene;
        this.canvas = canvas;
        this.audio = audio;
        this.callbacks = callbacks;
        this.lights = services.lights ?? null;
        this.noise = services.noise ?? null;
        this.visuals = services.visuals ?? null;
        this.bus = services.bus ?? null;
        /** ViewmodelController of stream D (visuals: "v7") or null for the legacy models. */
        this.viewmodel = null;
        this.viewmodelInput = null;
        // Reused bus payloads (no allocation per shot or impact).
        this._shotEvent = { weapon: "pulse", pellets: 1 };
        this._weaponEvent = { weapon: "pulse" };
        this._impactEvent = { x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, surface: "metal", weapon: "pulse", edge: Infinity };
        this._hit = { nx: 0, nz: 0, edge: 0, px: 0, pz: 0 }; // obbHitNormal output (pure module of D)
        // GAME-1: reused pseudo collider of a closed door hit and the raycastCircle output.
        this._doorSurface = { type: "door", surface: "door", normal: { x: 0, y: 0, z: 0 } };
        this._pseudoSurface = { type: "", surface: "", normal: { x: 0, y: 0, z: 0 } };
        this._doorRay = { t: 0, x: 0, z: 0, nx: 0, nz: 0, colliderType: "" };
        /**
         * GAME-2: floor and ceiling heights of the sector (setWorldShape): room id → ceilingY,
         * the highest ceiling as the fallback outside rooms (door passages).
         */
        this._floorY = 0;
        this._ceilingY = Infinity;
        /** @type {Map<string, number>} */
        this._ceilingByRoom = new Map();
        this._lookDX = 0;
        this._lookDY = 0;
        /** Horizontal velocity in m/s from the last update (03 §17 #2: AI prediction). */
        this.velocity = { x: 0, z: 0 };
        this._lastX = NaN;
        this._lastZ = NaN;
        this._impulseX = 0;
        this._impulseZ = 0;
        this.maxHp = GAME_CONFIG.player.maxHp;
        this.hp = this.maxHp;
        this.score = 0;
        this.settings = defaultSettings();
        this.ammoMultiplier = 1;
        this.heat = 0;
        this.overheated = false;
        // Lock counts game time (pause does not cool the barrel down faster).
        this.overheatRemaining = 0;
        this.yaw = 0;
        this.pitch = 0;
        this.keys = new Set();
        /** WorldCollision of the current sector (05 §4.2); set by reset()/setWorld(). */
        this.collision = null;
        /** Live projectiles; the array is compacted in place (enemies and barrels read it). */
        this.projectiles = [];
        /** @type {Record<string, object[]>} released projectiles per weapon type */
        this.projectilePools = Object.fromEntries(Object.keys(WEAPONS).map((type) => [type, []]));
        this.smokePool = [];
        /** Live muzzle smoke puffs { sprite, velocity, life }, compacted in place. */
        this.activeSmoke = [];
        this._smokeRecords = [];
        this.lastShot = -Infinity;
        this.weaponKick = 0;
        this.active = false;
        this.godmode = false;
        this.mouseHeld = false;
        this.unlockedWeapons = new Set(["pulse"]);
        this.ammo = {
            pulse: Infinity,
            shotgun: 0,
            flamethrower: 0,
        };
        this.activeWeapon = "pulse";
        this.random = Math.random;
        this.visualEffects = [];
        this._tmpDirection = new THREE.Vector3();
        this._tmpPosition = new THREE.Vector3();
        this._tmpShot = new THREE.Vector3();
        this._moveResult = { x: 0, z: 0 };
        /** Reused options of the impact spark burst (no object literal per wall hit). */
        this._impactOptions = {
            position: null, color: null, count: 9, speed: 3.5, life: 0.38, size: 0.09, gravity: 5, random: Math.random,
        };
        this._muzzleHandle = -1;
        this._muzzleIntensity = 0;
        this._muzzlePatch = { intensity: 0 };
        this._muzzleColorPatch = { color: WEAPON_COLORS.pulse, intensity: 0 };
        // Gameplay colliders minus the hull shell, cached per collision version (01 §4.9).
        this._solid = [];
        this._solidSource = null;
        this._solidVersion = -1;
        this._solidLength = -1;
        // NoiseBus rate limits (05 §4.3).
        this._stepDistance = 0;
        this._impactNoiseCooldown = 0;
        this._lastFlameNoiseAt = -Infinity;

        this._onKeyDown = (event) => {
            this.keys.add(event.code);
            // Actions only while playing: not on pause / level-complete / end screens.
            if (event.repeat || !this.active) return;
            const action = actionForCode(this.settings, event.code);
            if (WEAPON_ACTIONS[action]) this.selectWeapon(WEAPON_ACTIONS[action]);
            if (action === "interact") this.callbacks.onInteract?.();
            if (action === "turret") this.callbacks.onTurret?.();
            // Consumed by streams D (flashlight) and B (station map) through ctx.bus (05 §3.7).
            if (action === "flashlight") this.callbacks.onFlashlight?.();
            if (action === "map") this.callbacks.onMap?.();
        };
        this._onKeyUp = (event) => this.keys.delete(event.code);
        this._onMouseMove = (event) => this._look(event);
        this._onMouseDown = (event) => {
            if (event.button === 0 && this.active && document.pointerLockElement === this.canvas) {
                this.mouseHeld = true;
                this.shoot(performance.now() / 1000);
            }
        };
        this._onMouseUp = (event) => {
            if (event.button === 0) this.mouseHeld = false;
        };
        this._onWheel = (event) => {
            if (!this.active) return;
            event.preventDefault();
            this.cycleWeapon(event.deltaY > 0 ? 1 : -1);
        };
        window.addEventListener("keydown", this._onKeyDown);
        window.addEventListener("keyup", this._onKeyUp);
        document.addEventListener("mousemove", this._onMouseMove);
        document.addEventListener("mousedown", this._onMouseDown);
        document.addEventListener("mouseup", this._onMouseUp);
        this.canvas.addEventListener("wheel", this._onWheel, { passive: false });

        this._createWeapon();
        /**
         * Instanced projectile renderer (A3) or null: projectiles are then records with a
         * mesh proxy { position, material: { color }, visible } that enemies.js, barrels.js
         * and the v7 AI read like a mesh; nothing is added to the scene per shot.
         */
        this.projectileRenderer = projectileRendererFactory ? projectileRendererFactory(scene, this) : null;
        if (this.projectileRenderer) {
            Object.keys(WEAPONS).forEach((type) => {
                this.projectileRenderer.setLook(type, { color: WEAPONS[type].color, ...PROJECTILE_LOOKS[type] });
            });
        }
        /** Shared { color } of each weapon's projectile proxies (projectile.mesh.material). */
        this._projectileLooks = Object.fromEntries(Object.keys(WEAPONS).map((type) => [
            type,
            Object.freeze({ color: new THREE.Color(WEAPONS[type].color) }),
        ]));
        this._warmPools();
    }

    /** Colliders of the current sector (the collision facade's array; projectiles test them). */
    get colliders() {
        return this.collision?.colliders ?? EMPTY_COLLIDERS;
    }

    get bounds() {
        return this.collision?.bounds ?? null;
    }

    _warmPools() {
        try {
            getVisuals();
        } catch {
            return;
        }
        Object.keys(WEAPONS).forEach((type) => {
            for (let index = 0; index < 16; index += 1) {
                this._releaseProjectile(this._acquireProjectile(type));
            }
        });
        for (let index = 0; index < 8; index += 1) {
            this._releaseSmoke(this._acquireSmoke());
            this._smokeRecords.push({ sprite: null, velocity: new THREE.Vector3(), life: 0 });
        }
        for (let index = 0; index < 6; index += 1) {
            const burst = createParticleBurst(this.scene, {
                position: this.camera.position,
                count: 9,
                life: 0.01,
                speed: 0.01,
                size: 0.05,
                gravity: 0,
                random: () => 0.5,
            });
            burst.dispose();
        }
        resetFrameAllocations();
    }

    /**
     * Weapon viewmodels (01 §4.9): the three models are built once with their materials
     * and switching weapons only toggles `visible`. Rebuilding and disposing them on
     * every switch released shader programs that then compiled again mid-game.
     * The muzzle point (light) and the muzzle flash sprite are shared by the models.
     */
    _createWeapon() {
        if (this._createViewmodel()) return;
        this.weapon = new THREE.Group();
        this.weapon.position.set(0.38, -0.31, -0.58);
        this.weapon.rotation.set(-0.08, -0.12, 0);
        this.camera.add(this.weapon);
        const dark = propMaterial("weapon-dark", () => new THREE.MeshPhysicalMaterial({
            color: 0x111a1f,
            metalness: 0.88,
            roughness: 0.24,
            clearcoat: 0.34,
            clearcoatRoughness: 0.18,
            envMapIntensity: 1.1,
        }));
        /** @type {Record<string, THREE.Group>} */
        this.weaponModels = {};
        Object.keys(WEAPONS).forEach((type) => {
            const model = this._buildWeaponModel(type, dark);
            model.visible = false;
            this.weaponModels[type] = model;
            this.weapon.add(model);
        });
        // Muzzle flash light through the light pool (05 §4.4, transient slot 0 in FixedLightPool).
        this.muzzlePoint = new THREE.Object3D();
        this.muzzlePoint.name = "muzzle";
        this.muzzlePoint.position.set(MUZZLE_POSITION.x, MUZZLE_POSITION.y, MUZZLE_POSITION.z);
        this.weapon.add(this.muzzlePoint);
        this._muzzleIntensity = 0;
        this._muzzleHandle = this.lights
            ? this.lights.attachTransient(this.muzzlePoint, {
                color: WEAPON_COLORS.pulse,
                intensity: 0,
                range: 5,
                priority: 3,
            })
            : -1;
        this.muzzleFlash = createGlowSprite(WEAPON_COLORS.pulse, 0.7, 0);
        this.muzzleFlash.position.copy(this.muzzlePoint.position);
        // Hidden while its opacity is 0 (R-A9 of stream D): an idle sprite still wrote its
        // quad into override passes (SSAO normals), a rectangle around the barrel.
        this.muzzleFlash.visible = false;
        this.weapon.add(this.muzzleFlash);
        this._showWeaponModel("pulse");
    }

    /**
     * R-A6 (visuals: "v7"): the procedural weapons of stream D (one controller per session,
     * shared materials) in place of the legacy models. The muzzle slot of the light pool
     * follows the active muzzle; the flash star, recoil and shells are the controller's.
     * @returns {boolean} false without stream D's viewmodel (legacy models)
     */
    _createViewmodel() {
        let viewmodel = null;
        try {
            viewmodel = this.visuals?.ensureViewmodel?.() ?? null;
        } catch (error) {
            console.warn("[ORION-9] v7 viewmodel unavailable, using the legacy weapon", error);
            viewmodel = null;
        }
        if (!viewmodel) return false;
        viewmodel.attach(this.camera, this.scene);
        this.viewmodel = viewmodel;
        this.viewmodelInput = {
            speed: 0, lookDX: 0, lookDY: 0, heat: 0, ammoRatio: 1, ammo: Infinity, flashlightOn: true, firing: false, floorY: 0,
        };
        this.weapon = viewmodel.root; // getState / test API read only its existence
        this.weaponModels = {};
        this.muzzlePoint = viewmodel.muzzleAnchor;
        this._muzzleIntensity = 0;
        this._muzzleHandle = this.lights
            ? this.lights.attachTransient(this.muzzlePoint, {
                color: WEAPON_COLORS.pulse,
                intensity: 0,
                range: 5,
                priority: 3,
            })
            : -1;
        this.muzzleFlash = null; // the controller draws the flash star
        this._showWeaponModel("pulse");
        return true;
    }

    /** Builds the viewmodel of one weapon type (called once per type). */
    _buildWeaponModel(type, dark) {
        const model = new THREE.Group();
        model.name = `weapon-${type}`;
        const colors = WEAPON_COLORS;
        const accent = propMaterial(`weapon-accent:${type}`, () => new THREE.MeshStandardMaterial({
            color: colors[type],
            emissive: colors[type],
            emissiveIntensity: VISUALS.emissive.stripIntensity,
            metalness: 0.72,
            roughness: 0.2,
            envMapIntensity: 1,
        }));
        // Ammo indicators switch between two prepared materials instead of toggling
        // `transparent` on one (that would change the program key, 01 §4.1 rule 4).
        // "On" looks exactly like the accent (the old clone with full emission).
        const indicatorOff = propMaterial(`weapon-indicator-off:${type}`, () => {
            const material = accent.clone();
            material.emissiveIntensity = 0.05;
            material.opacity = 0.35;
            material.transparent = true;
            return material;
        });
        // A5 (01 §5 draw calls): the parts are merged into one mesh per material (dark,
        // accent) and the four ammo indicators into one geometry drawn by two meshes with
        // complementary draw ranges (lit = accent, unlit = "off" material). 3–4 draw calls
        // instead of 11–13, same look, same materials (program keys unchanged).
        const darkParts = [];
        const accentParts = [];
        const part = (list, geometry, x = 0, y = 0, z = 0, rotationX = 0) => {
            const holder = new THREE.Object3D();
            holder.position.set(x, y, z);
            holder.rotation.x = rotationX;
            holder.updateMatrix();
            list.push(geometry.applyMatrix4(holder.matrix));
        };
        const bodySize = type === "shotgun" ? [0.3, 0.22, 0.95] : [0.25, 0.2, 0.78];
        part(darkParts, new THREE.BoxGeometry(...bodySize, 2, 2, 3), 0, 0, -0.3);
        for (const side of [-1, 1]) {
            part(
                accentParts,
                new THREE.BoxGeometry(0.035, 0.05, bodySize[2] * 0.88),
                side * bodySize[0] * 0.52,
                bodySize[1] * 0.12,
                -0.3,
            );
        }
        const barrelCount = type === "shotgun" ? 2 : 1;
        for (let index = 0; index < barrelCount; index += 1) {
            const radius = type === "flamethrower" ? 0.075 : 0.05;
            const x = (index - (barrelCount - 1) / 2) * 0.1;
            part(darkParts, new THREE.CylinderGeometry(radius, radius * 1.15, 0.72, 12), x, 0.05, -0.88, Math.PI / 2);
            part(accentParts, new THREE.TorusGeometry(radius * 1.6, radius * 0.34, 6, 16), x, 0.05, -0.75);
        }
        part(accentParts, new THREE.BoxGeometry(0.05, 0.06, 0.16), 0, 0.13, -0.36);
        part(darkParts, new THREE.BoxGeometry(0.13, 0.34, 0.2), 0, -0.2, -0.18, -0.28);
        if (type === "flamethrower") {
            part(darkParts, new THREE.CylinderGeometry(0.12, 0.12, 0.48, 12), -0.15, -0.05, -0.25, Math.PI / 2);
        }
        const body = new THREE.Mesh(mergeParts(darkParts), dark);
        body.name = `weapon-${type}-body`;
        model.add(body);
        const trim = new THREE.Mesh(mergeParts(accentParts), accent);
        trim.name = `weapon-${type}-accent`;
        model.add(trim);
        const indicatorParts = [];
        for (let index = 0; index < INDICATOR_COUNT; index += 1) {
            part(indicatorParts, new THREE.BoxGeometry(0.025, 0.025, 0.065), 0.135, 0.04, -0.12 - index * 0.09);
        }
        const indicatorStride = indicatorParts[0].index.count;
        const litGeometry = mergeParts(indicatorParts);
        // Second geometry over the same buffers: the draw range lives on the geometry.
        const unlitGeometry = new THREE.BufferGeometry();
        unlitGeometry.setIndex(litGeometry.index);
        for (const name of Object.keys(litGeometry.attributes)) unlitGeometry.setAttribute(name, litGeometry.attributes[name]);
        unlitGeometry.boundingSphere = litGeometry.boundingSphere;
        const indicatorLit = new THREE.Mesh(litGeometry, accent);
        indicatorLit.name = `weapon-${type}-ammo-lit`;
        const indicatorUnlit = new THREE.Mesh(unlitGeometry, indicatorOff);
        indicatorUnlit.name = `weapon-${type}-ammo-unlit`;
        model.add(indicatorLit, indicatorUnlit);
        model.userData.indicatorLit = indicatorLit;
        model.userData.indicatorUnlit = indicatorUnlit;
        model.userData.indicatorStride = indicatorStride;
        model.userData.indicatorOn = accent;
        model.userData.indicatorOff = indicatorOff;
        setAmmoIndicators(model, INDICATOR_COUNT);
        return model;
    }

    /** Shows the model of `type`, recolours the shared muzzle light and flash, resets the flash. */
    _showWeaponModel(type) {
        if (this.viewmodel) {
            this.viewmodel.setWeapon(type); // lower/raise 0.25 s, no allocation
            this._muzzleIntensity = 0;
            if (this._muzzleHandle > 0 && this.lights) {
                this._muzzleColorPatch.color = WEAPON_COLORS[type];
                this._muzzleColorPatch.intensity = 0;
                this.lights.updateTransient?.(this._muzzleHandle, this._muzzleColorPatch);
            }
            this._weaponEvent.weapon = type;
            this.bus?.emit(EVENTS.weaponChanged, this._weaponEvent);
            return;
        }
        Object.keys(this.weaponModels).forEach((key) => {
            this.weaponModels[key].visible = key === type;
        });
        const color = WEAPON_COLORS[type];
        this._muzzleIntensity = 0;
        if (this._muzzleHandle > 0 && this.lights) {
            this._muzzleColorPatch.color = color;
            this._muzzleColorPatch.intensity = 0;
            this.lights.updateTransient?.(this._muzzleHandle, this._muzzleColorPatch);
        }
        this.muzzleFlash.material.color.set(color);
        this.muzzleFlash.material.opacity = 0;
        this.muzzleFlash.visible = false;
        this.muzzleFlash.scale.setScalar(0.7);
    }

    /**
     * New run: full reset at `position` in the sector described by `collision` (WorldCollision).
     */
    reset(position, collision, score = 0, maxHp = GAME_CONFIG.player.maxHp) {
        this.maxHp = maxHp;
        this.hp = this.maxHp;
        this.score = score;
        this.ammoMultiplier = 1;
        this.heat = 0;
        this.overheated = false;
        this.overheatRemaining = 0;
        this.camera.position.copy(position);
        this.yaw = 0;
        this.pitch = 0;
        this.camera.rotation.set(0, 0, 0);
        this.collision = collision;
        this.keys.clear();
        this.active = true;
        this.godmode = false;
        this.unlockedWeapons = new Set(["pulse"]);
        this.ammo = { pulse: Infinity, shotgun: 0, flamethrower: 0 };
        this.activeWeapon = "pulse";
        this._showWeaponModel("pulse");
        this._stepDistance = 0;
        this._impactNoiseCooldown = 0;
        this._lastFlameNoiseAt = -Infinity;
        this._resetMotion();
        this.clearProjectiles();
        this.callbacks.onHealth?.(this.hp, this.maxHp);
        this.callbacks.onScore?.(this.score);
        this._notifyWeapon();
    }

    /** Raise max HP (upgrade) and heal to full. */
    setMaxHp(maxHp) {
        this.maxHp = maxHp;
        this.hp = maxHp;
        this.callbacks.onHealth?.(this.hp, this.maxHp);
    }

    /** Forget held keys and mouse button (pause, blur, tab switch) so nothing stays stuck. */
    releaseInputs() {
        this.keys.clear();
        this.mouseHeld = false;
    }

    /** Next sector of the same run: move to `position`, collide with `collision` (WorldCollision). */
    setWorld(position, collision) {
        this.camera.position.copy(position);
        this.collision = collision;
        this._resetMotion();
        this.clearProjectiles();
    }

    /**
     * Floor and ceiling heights the projectiles stop at (GAME-2). Called by level-runtime for
     * every sector with its WorldData (rooms[].ceilingY, floorY, ceilingY).
     * @param {{ rooms?: Array<{ id: string, ceilingY: number }>, floorY?: number, ceilingY?: number }|null} world
     */
    setWorldShape(world) {
        this._ceilingByRoom.clear();
        this._floorY = Number.isFinite(world?.floorY) ? world.floorY : 0;
        let highest = Number.isFinite(world?.ceilingY) ? world.ceilingY : -Infinity;
        for (const room of world?.rooms ?? []) {
            if (!Number.isFinite(room?.ceilingY)) continue;
            this._ceilingByRoom.set(room.id, room.ceilingY);
            highest = Math.max(highest, room.ceilingY);
        }
        this._ceilingY = Number.isFinite(highest) ? highest : Infinity;
    }

    /** Ceiling height above (x, z): the room's, else the sector's highest (no allocation). */
    _ceilingAt(x, z) {
        if (this._ceilingByRoom.size === 0) return this._ceilingY;
        const roomId = this.collision?.roomAt?.(x, z);
        const ceiling = roomId == null ? undefined : this._ceilingByRoom.get(roomId);
        return ceiling ?? this._ceilingY;
    }

    /**
     * GAME-1: a closed or locked door at the circle. collision.isDoorShotBlocked (world C1)
     * when present, else isShotBlocked minus what isBlocked already covers (colliders are
     * tested separately with their height, see _blockingCollider).
     */
    _doorBlocks(x, z, radius) {
        const collision = this.collision;
        if (!collision) return false;
        if (typeof collision.isDoorShotBlocked === "function") return collision.isDoorShotBlocked(x, z, radius);
        if (typeof collision.isShotBlocked !== "function") return false;
        return collision.isShotBlocked(x, z, radius) && !(collision.isBlocked?.(x, z, radius) ?? false);
    }

    /**
     * Fills the reused door pseudo collider for a hit between (ax, az) and the projectile at
     * `position`: the door face and point from collision.raycastCircle when it reports the door,
     * else the point itself and the normal against the horizontal flight direction.
     */
    _doorSurfaceAt(ax, az, position, velocity, radius) {
        const surface = this._doorSurface;
        const ray = this._doorRay;
        const normal = surface.normal;
        if (this.collision?.raycastCircle?.(ax, az, position.x, position.z, radius, ray) && ray.colliderType === "door") {
            normal.x = ray.nx;
            normal.z = ray.nz;
            position.x = ray.x;
            position.z = ray.z;
        } else {
            const length = Math.hypot(velocity.x, velocity.z) || 1;
            normal.x = -velocity.x / length;
            normal.z = -velocity.z / length;
        }
        normal.y = 0;
        return surface;
    }

    /** Sets the view direction (start heading of a v7 sector). */
    face(yaw, pitch = 0) {
        this.yaw = yaw;
        this.pitch = pitch;
        this.camera.rotation.set(pitch, yaw, 0, "YXZ");
    }

    /**
     * Knock-back in m/s (03 §17 #2, the ram's charge): moves the player through the
     * collision and decays exponentially. Stacked impulses are capped.
     */
    applyImpulse(vx, vz) {
        if (!this.active || !Number.isFinite(vx) || !Number.isFinite(vz)) return;
        this._impulseX += vx;
        this._impulseZ += vz;
        const speed = Math.hypot(this._impulseX, this._impulseZ);
        if (speed > IMPULSE_MAX_SPEED) {
            this._impulseX *= IMPULSE_MAX_SPEED / speed;
            this._impulseZ *= IMPULSE_MAX_SPEED / speed;
        }
    }

    _resetMotion() {
        this._impulseX = 0;
        this._impulseZ = 0;
        this.velocity.x = 0;
        this.velocity.z = 0;
        this._lastX = NaN;
        this._lastZ = NaN;
        this._lookDX = 0;
        this._lookDY = 0;
    }

    _look(event) {
        if (!this.active || document.pointerLockElement !== this.canvas) return;
        const sensitivity = BASE_LOOK_SENSITIVITY * (this.settings.sensitivity || 1);
        this.yaw -= event.movementX * sensitivity;
        this.pitch -= event.movementY * sensitivity * (this.settings.invertY ? -1 : 1);
        this._lookDX += event.movementX; // weapon sway of the v7 viewmodel
        this._lookDY += event.movementY;
        this.pitch = THREE.MathUtils.clamp(this.pitch, -Math.PI / 2.15, Math.PI / 2.15);
        this.camera.rotation.set(this.pitch, this.yaw, 0, "YXZ");
    }

    getInputDebug() {
        return {
            keys: [...this.keys],
            mouseHeld: this.mouseHeld,
            yaw: this.yaw,
            pitch: this.pitch,
            insideCollider: this._blocked(
                this.camera.position.x,
                this.camera.position.z,
                GAME_CONFIG.player.radius,
            ),
            position: {
                x: this.camera.position.x,
                y: this.camera.position.y,
                z: this.camera.position.z,
            },
            allocations: getFrameAllocations(),
        };
    }

    _projectileMaterial(type) {
        // Shared per weapon (render/materials.js, F0.8; same cache key as before).
        return effectMaterial(`projectile-${type}`);
    }

    _acquireProjectile(type) {
        const pool = this.projectilePools[type];
        if (pool.length) {
            const pooled = pool.pop();
            pooled.dead = false;
            pooled.stopped = false;
            pooled.mesh.visible = true;
            return pooled;
        }
        noteAllocation(type === "flamethrower" ? 1 : 2);
        const definition = WEAPONS[type];
        if (this.projectileRenderer) {
            // A3: a record with a mesh proxy; the renderer draws it as two instances.
            return {
                mesh: {
                    isProjectileProxy: true,
                    position: new THREE.Vector3(),
                    material: this._projectileLooks[type],
                    visible: true,
                },
                previousPosition: new THREE.Vector3(),
                velocity: new THREE.Vector3(),
                life: 0,
                travelled: 0,
                damage: definition.damage,
                radius: definition.projectileRadius,
                weapon: type,
                burnDamage: definition.burnDamage || 0,
                burnDuration: definition.burnDuration || 0,
                dead: false,
                stopped: false,
                hit: createHitRecord(),
            };
        }
        const geometry = getVisuals().getGeometry(
            `projectile-${type}`,
            () => new THREE.SphereGeometry(definition.projectileRadius, 10, 8),
        );
        const mesh = new THREE.Mesh(geometry, this._projectileMaterial(type));
        mesh.add(createGlowSprite(
            definition.color,
            type === "flamethrower" ? 0.72 : 0.48,
            0.82,
        ));
        if (type !== "flamethrower") {
            // A binding, not a PointLight of its own: LegacyLightPool adds a child light
            // (as before F0); FixedLightPool lends a transient slot only while the mesh
            // flies (it re-enters the scene from the pool) and a slot is free (priority 1).
            this.lights?.attachTransient(mesh, { color: definition.color, intensity: 4, range: 3, priority: 1 });
        }
        return {
            mesh,
            previousPosition: new THREE.Vector3(),
            velocity: new THREE.Vector3(),
            life: 0,
            damage: definition.damage,
            radius: definition.projectileRadius,
            weapon: type,
            burnDamage: definition.burnDamage || 0,
            burnDuration: definition.burnDuration || 0,
            dead: false,
            stopped: false,
            hit: createHitRecord(),
        };
    }

    /**
     * Prewarm specimens of the player (01 §4.3, 05 §4.6; registered by render/install.js):
     * real instances from the production paths with the shared materials and geometries,
     * never light bindings (specimens must not hold light slots):
     * - a projectile of every weapon (mesh + glow sprite),
     * - a muzzle smoke puff and an impact spark burst,
     * - clones of the three weapon viewmodels (they share geometry and materials; the
     *   hidden models are compiled with the scene but their buffers upload only here),
     * - the "off" ammo indicator of every weapon (not on any mesh while the magazine is full).
     * @returns {THREE.Group}
     */
    createWarmupSpecimens() {
        const group = new THREE.Group();
        group.name = "player-specimens";
        if (this.projectileRenderer) {
            // A3: the instanced cores and glows (count ≥ 1, same materials and attributes).
            group.add(this.projectileRenderer.createWarmupSpecimen());
        }
        if (this.viewmodel) {
            // v7: the weapons and effects are stream D's specimens ("v7-viewmodel", "v7-fx").
            return group;
        }
        // The muzzle flash sprite is hidden until the first shot (R-A9): compile it here.
        const flash = createGlowSprite(WEAPON_COLORS.pulse, 0.7, 0.82);
        flash.position.set(-0.4, 0.3, 0);
        group.add(flash);
        Object.keys(WEAPONS).forEach((type, index) => {
            const definition = WEAPONS[type];
            if (!this.projectileRenderer) {
                const geometry = getVisuals().getGeometry(
                    `projectile-${type}`,
                    () => new THREE.SphereGeometry(definition.projectileRadius, 10, 8),
                );
                const projectile = new THREE.Mesh(geometry, this._projectileMaterial(type));
                projectile.add(createGlowSprite(definition.color, type === "flamethrower" ? 0.72 : 0.48, 0.82));
                projectile.position.set(index * 0.3, 0, 0);
                group.add(projectile);
            }

            const model = this.weaponModels?.[type];
            if (model) {
                // Mesh copies sharing geometry and material (Object3D.clone would JSON-copy
                // userData, which holds the indicator meshes and materials).
                const copy = new THREE.Group();
                model.children.forEach((child) => {
                    if (!child.isMesh) return;
                    const mesh = new THREE.Mesh(child.geometry, child.material);
                    mesh.position.copy(child.position);
                    mesh.quaternion.copy(child.quaternion);
                    mesh.scale.copy(child.scale);
                    copy.add(mesh);
                });
                copy.position.set(index * 0.6, -0.6, 0);
                group.add(copy);
                const indicator = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.025, 0.065), model.userData.indicatorOff);
                indicator.position.set(index * 0.3, 0.3, 0);
                group.add(indicator);
            }
        });
        const smoke = createSmokeSprite(0.3, 0.42);
        smoke.position.set(0, 0.6, 0);
        group.add(smoke);
        const sparks = createParticleBurst(group, {
            position: { x: 0, y: 0.9, z: 0 },
            count: 9,
            life: 1,
            speed: 0.01,
            size: 0.09,
            gravity: 0,
            random: () => 0.5,
        });
        sparks.object.name = "impact-sparks-specimen";
        return group;
    }

    _releaseProjectile(projectile) {
        projectile.mesh.visible = false;
        projectile.dead = true;
        const pool = this.projectilePools[projectile.weapon];
        if (projectile.mesh.isProjectileProxy) {
            // A3: nothing in the scene; a full pool lets the record go to the GC.
            if (pool.length < PROJECTILE_POOL_SIZE) pool.push(projectile);
            return;
        }
        projectile.mesh.removeFromParent();
        if (pool.length < PROJECTILE_POOL_SIZE) {
            pool.push(projectile);
        } else {
            this.lights?.detach(projectile.mesh);
            disposeObject3D(projectile.mesh);
        }
    }

    _acquireSmoke() {
        if (this.smokePool.length) return this.smokePool.pop();
        noteAllocation(1);
        return createSmokeSprite(0.3, 0.42);
    }

    _releaseSmoke(sprite) {
        sprite.removeFromParent();
        if (this.smokePool.length < SMOKE_POOL_SIZE) {
            sprite.material.opacity = 0;
            this.smokePool.push(sprite);
        } else {
            disposeObject3D(sprite);
        }
    }

    _acquireSmokeRecord() {
        if (this._smokeRecords.length) return this._smokeRecords.pop();
        noteAllocation(1);
        return { sprite: null, velocity: new THREE.Vector3(), life: 0 };
    }

    update(delta, elapsed) {
        if (!this.active) return;
        resetFrameAllocations();
        const direction = this._tmpDirection.set(0, 0, 0);
        if (isActionHeld(this.settings, this.keys, "forward")) direction.z -= 1;
        if (isActionHeld(this.settings, this.keys, "back")) direction.z += 1;
        if (isActionHeld(this.settings, this.keys, "left")) direction.x -= 1;
        if (isActionHeld(this.settings, this.keys, "right")) direction.x += 1;
        this._coolDown(delta);
        this._impactNoiseCooldown = Math.max(0, this._impactNoiseCooldown - delta);
        const moving = direction.lengthSq() > 0;
        if (moving) {
            direction.normalize().applyAxisAngle(UP, this.yaw);
            const movement = direction.multiplyScalar(
                GAME_CONFIG.player.speed * Math.min(delta, 0.05),
            );
            this.moveBy(movement.x, movement.z);
        }
        if (this._impulseX !== 0 || this._impulseZ !== 0) {
            const step = Math.min(delta, 0.05);
            this.moveBy(this._impulseX * step, this._impulseZ * step);
            const decay = Math.exp(-IMPULSE_DAMPING * delta);
            this._impulseX *= decay;
            this._impulseZ *= decay;
            if (Math.abs(this._impulseX) + Math.abs(this._impulseZ) < 0.05) {
                this._impulseX = 0;
                this._impulseZ = 0;
            }
        }
        this._updateVelocity(delta);
        if (this.mouseHeld && this.activeWeapon === "flamethrower") {
            this.shoot(performance.now() / 1000);
        }

        if (this.viewmodel) {
            this._updateViewmodel(delta);
            this._updateProjectiles(delta);
            this._updateSmoke(delta);
            this._updateVisualEffects(delta);
            return;
        }
        const bob = moving ? Math.sin(elapsed * 10) * 0.012 : 0;
        this.weaponKick = Math.max(0, this.weaponKick - delta * 5.5);
        this.weapon.position.y = -0.31 + bob;
        this.weapon.position.z = -0.58 + this.weaponKick * 0.12;
        this.weapon.rotation.x = -0.08 + this.weaponKick * 0.16;
        this._setMuzzleIntensity(Math.max(0, this._muzzleIntensity - delta * 90));
        this.muzzleFlash.material.opacity = Math.max(
            0,
            this.muzzleFlash.material.opacity - delta * 12,
        );
        this.muzzleFlash.visible = this.muzzleFlash.material.opacity > 0;
        this.muzzleFlash.scale.setScalar(
            0.65 + this.muzzleFlash.material.opacity * 0.55,
        );
        this._updateProjectiles(delta);
        this._updateSmoke(delta);
        this._updateVisualEffects(delta);
    }

    _updateVelocity(delta) {
        const position = this.camera.position;
        if (delta > 0 && Number.isFinite(this._lastX)) {
            const vx = (position.x - this._lastX) / delta;
            const vz = (position.z - this._lastZ) / delta;
            // A teleport (setPlayerPos, next sector) is not a velocity.
            const fast = vx * vx + vz * vz > 900;
            this.velocity.x = fast ? 0 : vx;
            this.velocity.z = fast ? 0 : vz;
        }
        this._lastX = position.x;
        this._lastZ = position.z;
    }

    /** Per frame input of the v7 viewmodel (sway, walk, heat glow, ammo display). */
    _updateViewmodel(delta) {
        const input = this.viewmodelInput;
        input.speed = Math.hypot(this.velocity.x, this.velocity.z);
        input.lookDX = this._lookDX;
        input.lookDY = this._lookDY;
        this._lookDX = 0;
        this._lookDY = 0;
        input.heat = this.heat;
        const weapon = this.viewmodel.weaponType;
        const ammo = this.ammo[weapon];
        input.ammo = Number.isFinite(ammo) ? ammo : Infinity;
        const max = (WEAPONS[weapon]?.ammo ?? 0) * (this.ammoMultiplier || 1);
        input.ammoRatio = Number.isFinite(ammo) ? Math.max(0, Math.min(1, ammo / Math.max(1, max))) : 1;
        input.firing = this.mouseHeld;
        const flashlight = this.visuals?.flashlight;
        input.flashlightOn = flashlight ? flashlight.on !== false : true;
        input.floorY = this.collision?.floorY ?? 0;
        this.viewmodel.update(delta, input);
        this._setMuzzleIntensity(Math.max(0, this._muzzleIntensity - delta * 90));
    }

    _coolDown(delta) {
        const pulse = WEAPONS.pulse;
        if (this.heat <= 0 && !this.overheated) return;
        const before = this.heat;
        this.heat = Math.max(0, this.heat - pulse.coolRate * delta);
        this.overheatRemaining = Math.max(0, this.overheatRemaining - delta);
        if (this.overheated && this.overheatRemaining <= 0 && this.heat <= pulse.resumeHeat) {
            this.overheated = false;
            this.callbacks.onHeat?.(this.heat, this.overheated);
        }
        if (before !== this.heat) this.callbacks.onHeat?.(this.heat, this.overheated);
    }

    /**
     * Moves the camera by (x, z) through the sector's WorldCollision (05 §4.2) and emits
     * a footstep noise after every NOISE.footstepDistance metres actually walked (05 §4.3).
     */
    moveBy(x, z) {
        const position = this.camera.position;
        const fromX = position.x;
        const fromZ = position.z;
        if (!this.collision) {
            position.x += x;
            position.z += z;
        } else {
            const resolved = this.collision.moveCircle(
                position.x,
                position.z,
                x,
                z,
                GAME_CONFIG.player.radius,
                this._moveResult,
            );
            position.x = resolved.x;
            position.z = resolved.z;
        }
        const dx = position.x - fromX;
        const dz = position.z - fromZ;
        this._stepDistance += Math.sqrt(dx * dx + dz * dz);
        if (this._stepDistance >= NOISE.footstepDistance) {
            this._stepDistance %= NOISE.footstepDistance;
            this.noise?.emit(
                "footstep",
                position.x,
                position.z,
                NOISE.footstepRadius,
                NOISE.footstepLoudness,
                "player",
            );
        }
    }

    _blocked(x, z, radius) {
        return this.collision ? this.collision.isBlocked(x, z, radius) : false;
    }

    _setMuzzleIntensity(intensity) {
        const changed = intensity !== this._muzzleIntensity;
        this._muzzleIntensity = intensity;
        if (!changed || this._muzzleHandle < 0 || !this.lights) return;
        this._muzzlePatch.intensity = intensity;
        this.lights.updateTransient?.(this._muzzleHandle, this._muzzlePatch);
    }

    /**
     * Colliders projectiles stop at: the sector's colliders without the hull shell
     * (as collision.js gameplayColliders), rebuilt only when the list changes.
     */
    _gameplayColliders() {
        const colliders = this.colliders;
        const version = this.collision?.version ?? 0;
        if (colliders !== this._solidSource || version !== this._solidVersion
            || colliders.length !== this._solidLength) {
            this._solidSource = colliders;
            this._solidVersion = version;
            this._solidLength = colliders.length;
            const solid = this._solid;
            solid.length = 0;
            for (let index = 0; index < colliders.length; index += 1) {
                if (colliders[index].type !== "hull-shell") solid.push(colliders[index]);
            }
        }
        return this._solid;
    }

    /**
     * First gameplay collider (in list order) that the circle touches, or undefined.
     * Same result as the old `gameplayColliders(...).find(isInsideAnyCollider(...))`,
     * without the per-call arrays (01 §4.9).
     * GAME-2: with `y`, a collider whose finite `top` lies below the projectile (top + radius)
     * is flown over: a bench (0.8 m), console or cryo bed (1.1 m) no longer stops a shot at
     * chest height, just as the AI already sees and spits over them.
     * @param {number} x
     * @param {number} z
     * @param {number} radius
     * @param {number} [y] projectile height (omitted: every collider counts, as before)
     */
    _blockingCollider(x, z, radius, y = -Infinity) {
        const solid = this._gameplayColliders();
        for (let index = 0; index < solid.length; index += 1) {
            const box = solid[index];
            if (box.maxX < x - radius || box.minX > x + radius || box.maxZ < z - radius || box.minZ > z + radius) {
                continue;
            }
            if (Number.isFinite(box.top) && y > box.top + radius) continue;
            if (circleHitsCollider(x, z, radius, box)) return box;
        }
        return undefined;
    }

    shoot(now) {
        const definition = WEAPONS[this.activeWeapon];
        if (now - this.lastShot < definition.cooldown) return false;
        if (definition.heatPerShot && this.overheated) {
            this.callbacks.onOverheat?.();
            return false;
        }
        const cost = definition.ammoCost || 1;
        if (Number.isFinite(this.ammo[this.activeWeapon]) && this.ammo[this.activeWeapon] < cost) {
            this.callbacks.onEmptyWeapon?.(definition.label);
            return false;
        }
        this.lastShot = now;
        if (Number.isFinite(this.ammo[this.activeWeapon])) {
            this.ammo[this.activeWeapon] -= cost;
        }
        if (definition.heatPerShot) {
            this.heat = Math.min(1, this.heat + definition.heatPerShot);
            if (this.heat >= 1) {
                this.overheated = true;
                this.overheatRemaining = definition.overheatLock;
                this.callbacks.onOverheat?.();
            }
            this.callbacks.onHeat?.(this.heat, this.overheated);
        }
        this.weaponKick = 1;
        this._setMuzzleIntensity(12);
        if (this.viewmodel) {
            // R-A6: recoil, flash star, pump and shell of the v7 weapon; smoke from D's pool.
            this.viewmodel.onShot(this.activeWeapon);
            const fx = this.visuals?.fx;
            if (this.activeWeapon === "flamethrower" && fx?.flameStream) {
                // Continuous fire from the nozzle to the target (stream D's glow pool).
                this._tmpDirection.copy(FORWARD).applyQuaternion(this.camera.quaternion);
                fx.flameStream(this._tmpDirection, definition.cooldown);
            }
            if (fx?.muzzle && (this.activeWeapon !== "flamethrower" || this.random() < 0.22)) {
                this.viewmodel.muzzleWorldPosition(this._tmpPosition);
                this._tmpDirection.copy(FORWARD).applyQuaternion(this.camera.quaternion);
                fx.muzzle(this.activeWeapon, this._tmpPosition, this._tmpDirection);
            }
        } else {
            this.muzzleFlash.material.opacity = 1;
            this.muzzleFlash.visible = true;
            this.muzzleFlash.scale.setScalar(this.activeWeapon === "shotgun" ? 1.35 : 0.9);
            if (this.activeWeapon !== "flamethrower" || this.random() < 0.22) {
                this._spawnMuzzleSmoke();
            }
        }
        // Gunshot noise (05 §4.3); the enemy runtime hears ctx.noise itself.
        // The flamethrower fires every 75 ms but is heard at most once per 0.3 s.
        const flame = this.activeWeapon === "flamethrower";
        if (!flame || now - this._lastFlameNoiseAt >= NOISE.flamethrowerMinInterval) {
            if (flame) this._lastFlameNoiseAt = now;
            this.noise?.emit(
                "gunshot",
                this.camera.position.x,
                this.camera.position.z,
                definition.soundRadius ?? 14,
                NOISE.gunshotLoudness[this.activeWeapon] ?? 1,
                "player",
            );
        }
        this.audio?.weaponShot(this.activeWeapon);

        for (let index = 0; index < definition.pellets; index += 1) {
            const direction = this._tmpShot
                .copy(FORWARD)
                .applyQuaternion(this.camera.quaternion)
                .normalize();
            if (definition.spread) {
                direction.x += (this.random() - 0.5) * definition.spread;
                direction.y += (this.random() - 0.5) * definition.spread;
                direction.z += (this.random() - 0.5) * definition.spread;
                direction.normalize();
            }
            const position = this._tmpPosition
                .copy(this.camera.position)
                .addScaledVector(direction, 0.8);
            position.y -= 0.08;
            const projectile = this._acquireProjectile(this.activeWeapon);
            projectile.mesh.position.copy(position);
            projectile.previousPosition.copy(position);
            projectile.velocity.copy(direction).multiplyScalar(definition.projectileSpeed);
            projectile.life = definition.projectileLife;
            projectile.damage = definition.damage;
            projectile.radius = definition.projectileRadius;
            projectile.burnDamage = definition.burnDamage || 0;
            projectile.burnDuration = definition.burnDuration || 0;
            projectile.travelled = 0;
            projectile.dead = false;
            projectile.stopped = false;
            if (!projectile.mesh.isProjectileProxy) this.scene.add(projectile.mesh);
            this.projectiles.push(projectile);
        }
        this.callbacks.onShot?.(definition.pellets);
        // Camera punch / FOV kick of stream D (05 §3.5 player:shot).
        this._shotEvent.weapon = this.activeWeapon;
        this._shotEvent.pellets = definition.pellets;
        this.bus?.emit(EVENTS.playerShot, this._shotEvent);
        this._notifyWeapon();
        // Empty special weapon: fall back to the pulse rifle instead of clicking.
        if (Number.isFinite(this.ammo[this.activeWeapon]) && this.ammo[this.activeWeapon] < cost) {
            const empty = definition.label;
            this.selectWeapon("pulse");
            this.callbacks.onAutoSwitch?.(empty);
        }
        return true;
    }

    /** Muzzle smoke puff from preallocated records (no clone, vector or closure per shot). */
    _spawnMuzzleSmoke() {
        const sprite = this._acquireSmoke();
        const record = this._acquireSmokeRecord();
        const scale = this.activeWeapon === "shotgun" ? 0.42 : 0.28;
        sprite.scale.setScalar(scale);
        sprite.material.opacity = SMOKE_OPACITY;
        this.muzzlePoint.getWorldPosition(sprite.position);
        this.scene.add(sprite);
        record.sprite = sprite;
        record.life = SMOKE_LIFE;
        record.velocity.copy(FORWARD).applyQuaternion(this.camera.quaternion).multiplyScalar(0.7);
        record.velocity.y += 0.28;
        this.activeSmoke.push(record);
    }

    _updateSmoke(delta) {
        const smoke = this.activeSmoke;
        let write = 0;
        for (let read = 0; read < smoke.length; read += 1) {
            const record = smoke[read];
            record.life -= delta;
            const sprite = record.sprite;
            sprite.position.addScaledVector(record.velocity, delta);
            sprite.scale.addScalar(delta * 0.24);
            sprite.material.opacity = Math.max(0, record.life / SMOKE_LIFE * SMOKE_OPACITY);
            if (record.life > 0) {
                smoke[write] = record;
                write += 1;
            } else {
                this._recycleSmoke(record);
            }
        }
        smoke.length = write;
    }

    _recycleSmoke(record) {
        this._releaseSmoke(record.sprite);
        record.sprite = null;
        this._smokeRecords.push(record);
    }

    /** Particle bursts (impacts); compacted in place. */
    _updateVisualEffects(delta) {
        const effects = this.visualEffects;
        let write = 0;
        for (let read = 0; read < effects.length; read += 1) {
            const effect = effects[read];
            if (effect.update(delta)) {
                effects[write] = effect;
                write += 1;
            } else {
                effect.dispose();
            }
        }
        effects.length = write;
    }

    _updateProjectiles(delta) {
        const projectiles = this.projectiles;
        const substep = GAME_CONFIG.world.collisionSubstep;
        const bounds = this.bounds;
        const floorY = this._floorY + FLOOR_HIT_HEIGHT;
        for (let index = 0; index < projectiles.length; index += 1) {
            const projectile = projectiles[index];
            if (projectile.dead) continue;
            if (projectile.stopped) {
                // It hit a surface last frame and no enemy or barrel took it on its last
                // segment: the impact effect now, then it is gone.
                this._finishStoppedProjectile(projectile);
                continue;
            }
            projectile.life -= delta;
            const position = projectile.mesh.position;
            projectile.previousPosition.copy(position);
            const distance = projectile.velocity.length() * delta;
            projectile.travelled = (projectile.travelled ?? 0) + distance;
            const steps = Math.max(1, Math.ceil(distance / substep));
            for (let step = 0; step < steps && !projectile.dead && !projectile.stopped; step += 1) {
                const fromX = position.x;
                const fromZ = position.z;
                position.addScaledVector(projectile.velocity, delta / steps);
                const { x, y, z } = position;
                const radius = projectile.radius;
                // Barrels take the hit themselves (barrels.js: damage, explosion).
                const blockingCollider = this._blockingCollider(x, z, radius, y);
                if (blockingCollider?.type === "barrel") break;
                let surface = blockingCollider ?? null;
                // GAME-1: closed and locked doors stop shots like they stop the AI's sight and acid.
                if (!surface && this._doorBlocks(x, z, radius)) {
                    surface = this._doorSurfaceAt(fromX, fromZ, position, projectile.velocity, radius);
                }
                // GAME-2: floor and ceiling (the shot no longer flies on under the floor or out
                // through the ceiling into the void).
                if (!surface && y < floorY) {
                    position.y = this._floorY;
                    surface = FLOOR_SURFACE;
                }
                if (!surface && y > this._ceilingAt(x, z)) surface = CEILING_SURFACE;
                if (surface) {
                    // Stays one more frame at the surface, so the enemies (order 300) and the
                    // barrels still test its last segment: a crawler right in front of a door
                    // or a wall, or on the floor in front of the hit point, still takes the hit.
                    this._stopProjectile(projectile, surface);
                } else if (
                    projectile.life <= 0
                    || (bounds && (
                        x < bounds.minX || x > bounds.maxX
                        || z < bounds.minZ || z > bounds.maxZ
                    ))
                ) {
                    projectile.dead = true;
                }
            }
        }
        this._removeDeadProjectiles();
        this.projectileRenderer?.sync(projectiles, this.camera);
    }

    /** Remembers where the projectile stopped (pseudo collider normals are copied: they are reused). */
    _stopProjectile(projectile, surface) {
        const hit = projectile.hit ?? (projectile.hit = createHitRecord());
        if (surface.normal) {
            hit.collider = null;
            hit.type = surface.type;
            hit.surface = surface.surface;
            hit.nx = surface.normal.x;
            hit.ny = surface.normal.y;
            hit.nz = surface.normal.z;
        } else {
            hit.collider = surface;
        }
        projectile.stopped = true;
    }

    /** Impact effect and noise of a projectile stopped last frame; it dies here. */
    _finishStoppedProjectile(projectile) {
        const hit = projectile.hit;
        let collider = hit?.collider ?? null;
        if (!collider && hit) {
            const pseudo = this._pseudoSurface;
            pseudo.type = hit.type;
            pseudo.surface = hit.surface;
            pseudo.normal.x = hit.nx;
            pseudo.normal.y = hit.ny;
            pseudo.normal.z = hit.nz;
            collider = pseudo;
        }
        if (collider) this._spawnImpact(projectile.mesh.position, projectile.mesh.material.color, collider, projectile.weapon);
        projectile.stopped = false;
        projectile.dead = true;
    }

    /** Releases dead projectiles and compacts the live ones in place (same array, same order). */
    _removeDeadProjectiles() {
        const projectiles = this.projectiles;
        let write = 0;
        for (let read = 0; read < projectiles.length; read += 1) {
            const projectile = projectiles[read];
            if (projectile.dead) {
                this._releaseProjectile(projectile);
            } else {
                projectiles[write] = projectile;
                write += 1;
            }
        }
        projectiles.length = write;
    }

    /** Wall impact: sparks and an impact noise at most once per NOISE.impactMinInterval (05 §4.3). */
    _spawnImpact(position, color, collider = null, weapon = this.activeWeapon) {
        if (this._impactNoiseCooldown <= 0) {
            this._impactNoiseCooldown = NOISE.impactMinInterval;
            this.noise?.emit("impact", position.x, position.z, NOISE.impactRadius, NOISE.impactLoudness, "player");
        }
        if (this.visuals?.fx && this.bus && collider) {
            // R-A6: decal, sparks and the pool's flash of stream D (projectile:impact).
            const event = this._impactEvent;
            if (collider.normal) {
                // Door, floor or ceiling (GAME-1, GAME-2): fixed normal, no box to project on.
                event.x = position.x;
                event.y = position.y;
                event.z = position.z;
                event.nx = collider.normal.x;
                event.ny = collider.normal.y;
                event.nz = collider.normal.z;
                event.edge = Infinity;
            } else {
                obbHitNormal(collider, position.x, position.z, this._hit);
                event.x = this._hit.px;
                event.y = position.y;
                event.z = this._hit.pz;
                event.nx = this._hit.nx;
                event.ny = 0;
                event.nz = this._hit.nz;
                event.edge = this._hit.edge;
            }
            event.weapon = weapon;
            event.surface = impactSurface(collider);
            this.bus.emit(EVENTS.projectileImpact, event);
            // Same random() consumption as the legacy spark burst (3 × count), so the seeded
            // streams (pellet spread in test runs) stay identical with either look.
            const count = getVisuals().quality === "high" ? 9 : 4;
            for (let index = 0; index < count * 3; index += 1) this.random();
            return;
        }
        // createParticleBurst is stream D's adapter (visual-utils.js); D9 moves it to a fixed pool.
        // It reads the options right away, so one scratch object serves every impact.
        const options = this._impactOptions;
        options.position = position;
        options.color = color;
        options.count = getVisuals().quality === "high" ? 9 : 4;
        options.random = this.random;
        this.visualEffects.push(createParticleBurst(this.scene, options));
        options.position = null;
        options.color = null;
    }

    /**
     * @param {number} amount
     * @param {{position?: {x:number,z:number}, label?: string}|null} source attacker,
     *        used for the damage-direction indicator and the cause of death.
     */
    damage(amount, source = null) {
        if (!this.active || this.godmode || amount <= 0) return;
        this.hp = Math.max(0, this.hp - amount);
        this.audio?.playerHurt();
        this.callbacks.onHealth?.(this.hp, this.maxHp);
        this.callbacks.onDamage?.(amount, source);
        if (this.hp <= 0) {
            this.active = false;
            this.callbacks.onDeath?.(source);
        }
    }

    heal(amount) {
        if (this.hp >= this.maxHp) return false;
        this.hp = Math.min(this.maxHp, this.hp + amount);
        this.audio?.pickup();
        this.callbacks.onHealth?.(this.hp, this.maxHp);
        this.callbacks.onHeal?.();
        return true;
    }

    selectWeapon(type) {
        if (!WEAPONS[type] || !this.unlockedWeapons.has(type)) return false;
        this.activeWeapon = type;
        this._showWeaponModel(type);
        this._notifyWeapon();
        return true;
    }

    cycleWeapon(direction) {
        const available = Object.keys(WEAPONS).filter((type) => this.unlockedWeapons.has(type));
        const current = available.indexOf(this.activeWeapon);
        const next = (current + direction + available.length) % available.length;
        this.selectWeapon(available[next]);
    }

    unlockWeapon(type) {
        if (!WEAPONS[type]) return false;
        const wasLocked = !this.unlockedWeapons.has(type);
        this.unlockedWeapons.add(type);
        if (wasLocked) {
            this.ammo[type] = Math.max(this.ammo[type] || 0, Math.round(WEAPONS[type].ammo * this.ammoMultiplier));
            this.selectWeapon(type);
        }
        return wasLocked;
    }

    addAmmo(type, amount = WEAPONS[type]?.ammoPickup || 0) {
        if (!WEAPONS[type] || !Number.isFinite(this.ammo[type])) return false;
        this.ammo[type] += Math.round(amount * this.ammoMultiplier);
        this._notifyWeapon();
        return true;
    }

    _notifyWeapon() {
        const definition = WEAPONS[this.activeWeapon];
        const ammo = this.ammo[this.activeWeapon];
        const ratio = Number.isFinite(ammo)
            ? Math.max(0, Math.min(1, ammo / Math.max(1, definition.ammo)))
            : 1;
        const model = this.weaponModels?.[this.activeWeapon];
        if (model) setAmmoIndicators(model, Math.ceil(ratio * INDICATOR_COUNT));
        this.callbacks.onWeapon?.(
            definition.label,
            ammo,
            this.activeWeapon,
            {
                unlocked: [...this.unlockedWeapons],
                ammo: { ...this.ammo },
            },
        );
    }

    setGodmode(enabled) {
        this.godmode = Boolean(enabled);
    }

    addScore(amount) {
        this.score = Math.min(GAME_CONFIG.scoreMax, this.score + amount);
        this.callbacks.onScore?.(this.score);
    }

    clearProjectiles() {
        this.projectiles.forEach((projectile) => this._releaseProjectile(projectile));
        this.projectiles.length = 0;
        this.projectileRenderer?.clear();
        this.activeSmoke.forEach((record) => this._recycleSmoke(record));
        this.activeSmoke.length = 0;
        this.visualEffects.forEach((effect) => effect.dispose());
        this.visualEffects.length = 0;
    }

    dispose() {
        this.active = false;
        this.clearProjectiles();
        Object.values(this.projectilePools).forEach((pool) => {
            pool.forEach((projectile) => {
                if (projectile.mesh.isProjectileProxy) return; // instanced: nothing to free per record
                this.lights?.detach(projectile.mesh);
                disposeObject3D(projectile.mesh);
            });
            pool.length = 0;
        });
        this.smokePool.forEach((sprite) => disposeObject3D(sprite));
        this.smokePool = [];
        this.projectileRenderer?.dispose();
        this.projectileRenderer = null;
        window.removeEventListener("keydown", this._onKeyDown);
        window.removeEventListener("keyup", this._onKeyUp);
        document.removeEventListener("mousemove", this._onMouseMove);
        document.removeEventListener("mousedown", this._onMouseDown);
        document.removeEventListener("mouseup", this._onMouseUp);
        this.canvas.removeEventListener("wheel", this._onWheel);
        if (this.muzzlePoint) this.lights?.detach(this.muzzlePoint);
        if (this.viewmodel) {
            // The controller lives for the session (stream D); only detach it from the camera.
            this.viewmodel.detach();
            return;
        }
        // Indicator "off" materials may not be on any mesh right now.
        Object.values(this.weaponModels).forEach((model) => model.userData.indicatorOff?.dispose());
        disposeObject3D(this.weapon);
    }
}
