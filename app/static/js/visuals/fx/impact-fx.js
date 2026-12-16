// [D] Effects facade of the v7 look (04 §10, D9): one Fx per session on
// ctx.visuals.fx. It owns the pooled systems (billboard particles smoke + glow,
// decals, dust in the flashlight beam, fake light cones, dressing emitters), all
// permanently in the scene, and turns game events into effects:
//   impact, explosion, acidSplash, enemyHit, enemyDeath, muzzle, clearLevel.
//
// Rules (01 §4.6, 04 §16.3): constant programs (every material is built once per
// session and registered for the prewarm), no lights of its own (flashes use the
// light pool's transient slots: attachTransientAt), instancing, no allocation per
// effect (scratch records at module level, typed arrays, pooled handles).
//
// Sources of the events until F2 (R-INT2, R-A6):
// - bus events with the names of 04 §10.5 (FX_EVENTS) once their owners emit them,
// - EVENTS.enemyKilled (C, exists) → enemyDeath,
// - the legacy adapter of visual-utils.js (legacyBackend): createParticleBurst,
//   createShockwave, createGlowSprite and createSmokeSprite of the legacy callers draw
//   into the pools; the player's wall impact (its reused impact options object) and the
//   barrel shockwave are recognised and become impact() / explosion().
import * as THREE from "three";
import { EVENTS } from "../../core/events.js";
import { noteAllocation } from "../../core/perf.js";
import { FX, LIGHT_UNITS } from "../../config/visuals.js";
import { WEAPONS } from "../../config/weapons.js";
import { FEATURES } from "../../config/features.js";
import { mulberry32 } from "../textures/noise.js";
import { BillboardParticles, createFxLightUniforms, createParticleSpawn } from "./billboard-particles.js";
import { ContactShadows, DecalSystem, createDecalSpawn } from "./decals.js";
import { DECAL_KINDS, PARTICLE_TILES, generateDecalLitAtlas, generateDecalMultiplyAtlas, generateParticleAtlas } from "./fx-atlas.js";
import { TokenBucket, fitDecalSize, nearestCollider, obbHitNormal } from "./fx-math.js";
import { DustMotes } from "./dust.js";
import { LightCones } from "./light-cones.js";
import { Emitters } from "./emitters.js";
import { runWorld } from "../dressing/kit-library.js";
import { LAYERS } from "../layers.js";

/** Event names of 04 §10.5 not yet in core/events.js (R-INT2 adds them to EVENTS). */
export const FX_EVENTS = Object.freeze({
    projectileImpact: "projectile:impact", // { x, y, z, nx, ny, nz, surface, weapon }  (A)
    enemyHit: "enemy:hit", //                 { id, type, x, y, z, dirX, dirZ, damage, weapon, size } (C)
    playerDamaged: "player:damaged", //       { amount, sourceX, sourceZ }  (INT/A)
    explosion: "explosion", //                { x, y, z, radius }  (INT)
    acidSplash: "acid:splash", //             { x, y, z, size }  (C)
    weaponChanged: "player:weaponChanged", // { weapon }  (A)
    enemyLanded: "enemy:landed", //           { x, z, boss }  (C)
});

const SPAWN = createParticleSpawn();
const DECAL = createDecalSpawn();
const NEARBY = [];
const HIT = { nx: 0, nz: 0, edge: 0, px: 0, pz: 0 };
const FLASH_AT = { x: 0, y: 0, z: 0 };
const FLASH_REQUEST = { color: 0xffffff, intensity: 0, range: 3, priority: 1, life: 0.05, falloff: undefined, tau: 0 };
const RGB = [0, 0, 0];
const _target = new THREE.Vector3();
const _color = new THREE.Color();
const WEAPON_KEYS = Object.freeze(Object.keys(WEAPONS));
const EXPLOSION_RADIUS = FEATURES.barrels?.explosionRadius ?? 6;

function lerp(a, b, t) {
    return a + (b - a) * t;
}

function atlasTexture(data, size, name) {
    const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    texture.name = name;
    texture.colorSpace = THREE.NoColorSpace;
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.flipY = false;
    texture.needsUpdate = true;
    texture.userData.sharedVisual = true;
    return texture;
}

/** Pooled handle returned to legacy createParticleBurst / createShockwave callers. */
class LegacyHandle {
    constructor(owner) {
        this.owner = owner;
        this.object = owner.handleObject;
        this.life = 0;
        this.alive = false;
    }

    update(delta) {
        this.life -= delta;
        return this.life > 0;
    }

    dispose() {
        if (!this.alive) return;
        this.alive = false;
        this.owner._releaseHandle(this);
    }
}

export class Fx {
    /**
     * @param {object} ctx GameContext (scene, camera, renderer, lights, bus, level, player, visuals)
     * @param {{ profile: object, test?: boolean, glowTexture?: THREE.Texture|null,
     *           smokeTexture?: THREE.Texture|null }} options profile = visualProfile(q, { visuals: "v7" })
     */
    constructor(ctx, options) {
        this.ctx = ctx;
        this.profile = options.profile;
        this.test = Boolean(options.test);
        this.random = mulberry32(0x0f1e5);
        this.time = 0;
        this.light = createFxLightUniforms();
        this.root = new THREE.Group();
        this.root.name = "fx-root";

        const atlasSize = this.test ? FX.atlasSizeTest : FX.atlasSize;
        const particleAtlas = generateParticleAtlas(atlasSize);
        const multiplyAtlas = generateDecalMultiplyAtlas(Math.max(128, atlasSize));
        const litAtlas = generateDecalLitAtlas(Math.max(128, atlasSize / 2));
        this.textures = [
            atlasTexture(particleAtlas.data, particleAtlas.size, "fx-particle-atlas"),
            atlasTexture(multiplyAtlas.data, multiplyAtlas.size, "fx-decal-multiply"),
            atlasTexture(litAtlas.albedo, litAtlas.size, "fx-decal-lit"),
            atlasTexture(litAtlas.emissive, litAtlas.size, "fx-decal-lit-emissive"),
        ];
        const onActivate = () => this._invalidateLayers();
        this.smoke = new BillboardParticles({
            capacity: this.profile.particlesSmoke ?? 384,
            blending: "normal",
            atlas: this.textures[0],
            light: this.light,
            name: "fx-smoke",
            onActivate,
        });
        this.glow = new BillboardParticles({
            capacity: this.profile.particlesGlow ?? 512,
            blending: "additive",
            atlas: this.textures[0],
            light: this.light,
            name: "fx-glow",
            onActivate,
        });
        this.decals = new DecalSystem({
            dynamicCapacity: this.profile.decalsDynamic ?? 128,
            staticCapacity: this.profile.decalsStatic ?? 0,
            atlasMultiply: this.textures[1],
            atlasLit: this.textures[2],
            atlasLitEmissive: this.textures[3],
            onActivate,
        });
        // Contact shadows under props and creatures (same material and program as the multiply decals).
        const contact = this.profile.contactShadows ?? { static: 0, dynamic: 0 };
        this.contact = contact.static + contact.dynamic > 0
            ? new ContactShadows({ staticCapacity: contact.static, dynamicCapacity: contact.dynamic, material: this.decals.multiplyMaterial })
            : null;
        this.root.add(this.smoke.mesh, this.glow.mesh, this.decals.group);
        if (this.contact) this.root.add(this.contact.mesh);
        this.dust = (this.profile.dustMotes ?? 0) > 0 ? new DustMotes({ count: this.profile.dustMotes, light: this.light }) : null;
        if (this.dust) this.root.add(this.dust.points);
        this.cones = (this.profile.lightCones ?? 0) > 0 ? new LightCones({ capacity: this.profile.lightCones, time: this.light.uTime }) : null;
        if (this.cones) this.root.add(this.cones.mesh);
        this.emitters = new Emitters({
            capacity: this.profile.emitters ?? 0,
            random: this.random,
            sink: {
                steam: (x, y, z, dx, dy, dz) => this._steam(x, y, z, dx, dy, dz, FX.steam.color, 1),
                sparks: (x, y, z, dx, dy, dz) => this._emitterSparks(x, y, z, dx, dy, dz),
            },
        });
        this.decalBucket = new TokenBucket(this.profile.maxDecalsPerSecond ?? 24, Math.max(4, (this.profile.maxDecalsPerSecond ?? 24) / 2));
        this.flameBucket = new TokenBucket(FX.impact.flamethrower.decalsPerSecond, 2);
        // VIS-7: smoke behind the flamethrower stream (render/projectile-renderer.js flame hook).
        this.flameSmokeBucket = new TokenBucket(FX.flame.smokePerSecond, 6);
        this.flameFireBucket = new TokenBucket(FX.flame.firePerSecond, 8);
        this._flameCalls = 0;
        this._flameCallsLast = 0;
        this._flamePuffsPerFrame = 4;

        // Hissing acid / corpse steam (fixed slots).
        const hiss = FX.hissSlots;
        this.hiss = {
            x: new Float32Array(hiss), y: new Float32Array(hiss), z: new Float32Array(hiss),
            remaining: new Float32Array(hiss), timer: new Float32Array(hiss), cursor: 0,
        };

        // Legacy adapter state: pooled handles and sprite materials.
        this.handleObject = new THREE.Object3D();
        this.handleObject.name = "fx-legacy-handle";
        this._handles = [];
        for (let index = 0; index < FX.burstHandles; index += 1) this._handles.push(new LegacyHandle(this));
        this.glowTexture = options.glowTexture ?? null;
        this.smokeTexture = options.smokeTexture ?? null;
        this._spriteMaterials = { glow: [], smoke: [] };
        this._spritesCreated = 0;
        for (let index = 0; index < FX.spritePool; index += 1) {
            this._spriteMaterials.glow.push(this._newSpriteMaterial("glow"));
            this._spriteMaterials.smoke.push(this._newSpriteMaterial("smoke"));
        }

        this.cameraFX = null; // set by the install (visuals/view/camera-fx.js)
        this.stats = {
            impacts: 0, explosions: 0, acid: 0, deaths: 0, hits: 0, muzzles: 0,
            legacyBursts: 0, legacyShockwaves: 0, legacySprites: 0, standIns: 0, handleAllocations: 0, lights: 0,
            staticDecals: 0, emitterCandidates: 0, coneCandidates: 0,
        };
        this.level = null;
        this._subscriptions = [];
        this._subscribe();
    }

    // --- wiring ---------------------------------------------------------------------

    _subscribe() {
        const bus = this.ctx.bus;
        if (!bus?.on) return;
        const on = (type, handler) => {
            if (type) this._subscriptions.push(bus.on(type, handler));
        };
        on(FX_EVENTS.projectileImpact, (e) => this.impact(e));
        on(FX_EVENTS.enemyHit, (e) => this.enemyHit(e));
        on(FX_EVENTS.explosion, (e) => this.explosion(e.x, e.y ?? this._floorY() + 0.5, e.z, e.radius ?? EXPLOSION_RADIUS));
        on(FX_EVENTS.acidSplash, (e) => this.acidSplash(e.x, e.y ?? this._floorY(), e.z, e.size ?? 0.6));
        on(EVENTS.enemyKilled, (e) => this.enemyDeath(e));
        on(EVENTS.levelDisposed, () => this.clearLevel());
        // The prewarm specimens of other streams keep pooled sprite materials for the session.
        on(EVENTS.levelReady, () => this._topUpSprites());
    }

    /** Adds the pools to the session scene (once). */
    attach(scene) {
        if (scene && this.root.parent !== scene) scene.add(this.root);
        this.ctx.camera?.layers?.enable?.(LAYERS.VFX); // drawn by the main camera without the v7 post chain
        this._invalidateLayers();
    }

    _invalidateLayers() {
        this.ctx.rendering?.post?.scenePass?.invalidateLayers?.();
    }

    _floorY() {
        const world = this.ctx.level?.world;
        return Number.isFinite(world?.floorY) ? world.floorY : 0;
    }

    /** Sector start (providers.levelSystems): static decals, emitters, light cones. */
    beginLevel(level) {
        this.level = level;
        this.clearLevel();
        this._topUpSprites();
        const world = level?.world ?? null;
        const lighting = level?.lighting ?? null;
        if (world?.generator === "v7") this._staticDecals(world, level.seed ?? world.seed ?? 1);
        this._contactShadows(world);
        this.stats.emitterCandidates = this._emitterCandidates(lighting);
        if (this.cones) {
            const theme = lighting?.theme ?? null;
            const rooms = new Map((world?.rooms ?? []).map((room) => [room.id, room]));
            // VIS-2: haze comes from the theme or a "vent" room; "damaged" means broken lights
            // and sparks (04 §5.2), not a hazy room.
            const roomOf = (anchor) => {
                const room = rooms.get(anchor.roomId);
                const vent = Boolean(room?.tags?.includes?.("vent"));
                return { haze: theme?.haze === true || vent, floorY: room?.floorY ?? world?.floorY ?? 0 };
            };
            this.stats.coneCandidates = this.cones.setAnchors(lighting?.anchors ?? [], roomOf);
        }
        this.dust?.setHaze(Boolean(lighting?.theme?.haze));
    }

    /**
     * Static contact shadows of the sector: one soft multiply quad under every prop collider
     * and barrel (largest first when the layer is too small).
     */
    _contactShadows(world) {
        const layer = this.contact;
        if (!layer) return 0;
        layer.clear();
        const colliders = world?.collision?.colliders;
        if (!Array.isArray(colliders)) return 0;
        const floorY = Number.isFinite(world.floorY) ? world.floorY : 0;
        const list = [];
        for (const collider of colliders) {
            const type = collider?.type;
            if (!type || type === "wall" || String(type).startsWith("door")) continue;
            const width = collider.maxX - collider.minX;
            const depth = collider.maxZ - collider.minZ;
            if (!(width > 0.2 && depth > 0.2) || width > 16 || depth > 16) continue;
            list.push(collider);
        }
        if (list.length > layer.staticCapacity) {
            list.sort((a, b) => ((b.maxX - b.minX) * (b.maxZ - b.minZ)) - ((a.maxX - a.minX) * (a.maxZ - a.minZ)));
        }
        let placed = 0;
        for (const collider of list) {
            if (!layer.addBox((collider.minX + collider.maxX) / 2, (collider.minZ + collider.maxZ) / 2, collider.maxX - collider.minX, collider.maxZ - collider.minZ, floorY)) break;
            placed += 1;
        }
        if (placed > 0) this._invalidateLayers();
        this.stats.contactShadows = placed;
        return placed;
    }

    /** Round shadows under the living creatures on the floor (every frame, no allocation). */
    _creatureShadows() {
        const layer = this.contact;
        if (!layer || layer.dynamicCapacity <= 0) return;
        const enemies = this.ctx.level?.enemies?.enemies;
        layer.beginDynamic();
        if (Array.isArray(enemies)) {
            const floorY = this._floorY();
            for (let index = 0; index < enemies.length; index += 1) {
                const enemy = enemies[index];
                const group = enemy?.group;
                if (!group || enemy.dead || enemy.inVent || group.visible === false) continue;
                // Ceiling walkers and anything lifted off the floor cast no contact shadow.
                if (group.position.y - floorY > 0.6) continue;
                const radius = enemy.definition?.radius ?? 0.6;
                if (!layer.pushBlob(group.position.x, group.position.z, radius * 2.7, floorY)) break;
            }
        }
        layer.endDynamic();
    }

    /** Removes the dynamic effects of the sector (decals, particles, steam, cones). */
    clearLevel() {
        this.smoke.clear();
        this.glow.clear();
        this.decals.clear(false);
        this.contact?.clear();
        this.hiss.remaining.fill(0);
        this.emitters.clear();
        this.cones?.clear();
        this.stats.staticDecals = 0;
    }

    // --- per frame ------------------------------------------------------------------

    update(dt, t, frame) {
        const step = dt > 0 ? Math.min(dt, 0.1) : 0;
        this.time += step;
        this.light.uTime.value = this.time;
        this._refreshLight();
        this.decalBucket.refill(step);
        this.flameBucket.refill(step);
        this.flameSmokeBucket.refill(step);
        this.flameFireBucket.refill(step);
        this._creatureShadows();
        this._flameCallsLast = this._flameCalls;
        this._flameCalls = 0;
        this._flamePuffsPerFrame = Math.max(1, FX.flame.firePerSecond * Math.min(0.05, step));
        this._updateHiss(step);
        const camera = frame?.player?.camera ?? this.ctx.camera;
        const cx = camera?.position?.x ?? 0;
        const cz = camera?.position?.z ?? 0;
        if (this.profile.emitters > 0) this.emitters.update(step, cx, cz);
        this.smoke.update(step);
        this.glow.update(step);
        if (frame?.realFrame !== false) {
            this.cones?.update(cx, cz, this.time, camera?.position?.y ?? 1.6);
            this.dust?.update(camera, this.ctx.renderer);
        }
    }

    _refreshLight() {
        const uniforms = this.light;
        const ambient = this.ctx.lights?.ambient;
        if (ambient?.isAmbientLight) uniforms.uAmbient.value.copy(ambient.color).multiplyScalar(ambient.intensity);
        const spot = this.ctx.visuals?.flashlight?.spot ?? null;
        if (spot && spot.intensity > 0) {
            spot.getWorldPosition(uniforms.uSpotPos.value);
            spot.target.getWorldPosition(_target);
            uniforms.uSpotDir.value.copy(_target).sub(uniforms.uSpotPos.value).normalize();
            uniforms.uSpotColor.value.copy(spot.color).multiplyScalar(spot.intensity);
            const cone = uniforms.uSpotCone.value;
            cone.x = Math.cos(spot.angle);
            cone.y = Math.cos(spot.angle * (1 - (spot.penumbra ?? 0)));
            cone.z = spot.distance || 0;
        } else {
            uniforms.uSpotColor.value.setRGB(0, 0, 0);
        }
    }

    /** Base light of a lit particle at (x, z): the room's bounce field (lighting rig) as irradiance. */
    _litLevel(x, z) {
        const sample = this.ctx.level?.lighting?.sampleIrradiance?.(x, z);
        const value = Number.isFinite(sample) ? sample * 4.5 : 0.4;
        return Math.min(6, Math.max(0.05, value));
    }

    // --- spawning helpers (no allocation) ------------------------------------------

    _rand(min, max) {
        return min + (max - min) * this.random();
    }

    /** Fills SPAWN.v* with a random direction around (nx, ny, nz) (spread 0..1) × speed. */
    _direction(nx, ny, nz, spread, speed) {
        let x = nx + (this.random() * 2 - 1) * spread;
        let y = ny + (this.random() * 2 - 1) * spread;
        let z = nz + (this.random() * 2 - 1) * spread;
        const length = Math.hypot(x, y, z) || 1;
        x /= length;
        y /= length;
        z /= length;
        SPAWN.vx = x * speed;
        SPAWN.vy = y * speed;
        SPAWN.vz = z * speed;
    }

    _setColors(c0, c0a, c1, c1a) {
        SPAWN.color0[0] = c0[0];
        SPAWN.color0[1] = c0[1];
        SPAWN.color0[2] = c0[2];
        SPAWN.color0[3] = c0a;
        SPAWN.color1[0] = c1[0];
        SPAWN.color1[1] = c1[1];
        SPAWN.color1[2] = c1[2];
        SPAWN.color1[3] = c1a;
    }

    _sparks(x, y, z, nx, ny, nz, count, config, stretch = 0.06) {
        for (let index = 0; index < count; index += 1) {
            SPAWN.x = x;
            SPAWN.y = y;
            SPAWN.z = z;
            this._direction(nx, ny, nz, 0.85, this._rand(config.sparkSpeed[0], config.sparkSpeed[1]));
            SPAWN.life = this._rand(config.sparkLife[0], config.sparkLife[1]);
            SPAWN.size0 = 0.022;
            SPAWN.size1 = 0.01;
            SPAWN.rot = 0;
            SPAWN.rotSpeed = 0;
            this._setColors(config.sparkColor, 1, config.sparkEnd, 0);
            SPAWN.drag = 0.6;
            SPAWN.gravity = 9.8;
            SPAWN.stretch = stretch;
            SPAWN.tile = PARTICLE_TILES.spark;
            SPAWN.lit = 0;
            SPAWN.fadeIn = 0;
            this.glow.spawn(SPAWN);
        }
    }

    _flashStar(x, y, z, size, rgb, life = 0.06) {
        // VIS-7: an impact glow never outlives FX.impactGlowMaxLife (the shotgun's read as a
        // white ball for half a second).
        life = Math.min(life, FX.impactGlowMaxLife);
        SPAWN.x = x;
        SPAWN.y = y;
        SPAWN.z = z;
        SPAWN.vx = 0;
        SPAWN.vy = 0;
        SPAWN.vz = 0;
        SPAWN.life = life;
        SPAWN.size0 = size;
        SPAWN.size1 = size * 0.6;
        SPAWN.rot = this.random() * Math.PI;
        SPAWN.rotSpeed = 0;
        this._setColors(rgb, 1, rgb, 0);
        SPAWN.drag = 0;
        SPAWN.gravity = 0;
        SPAWN.stretch = 0;
        SPAWN.tile = PARTICLE_TILES.star4;
        SPAWN.lit = 0;
        SPAWN.fadeIn = 0;
        this.glow.spawn(SPAWN);
    }

    _puff(x, y, z, vx, vy, vz, size0, size1, life, grey, alpha, tile = -1) {
        SPAWN.x = x;
        SPAWN.y = y;
        SPAWN.z = z;
        SPAWN.vx = vx;
        SPAWN.vy = vy;
        SPAWN.vz = vz;
        SPAWN.life = life;
        SPAWN.size0 = size0;
        SPAWN.size1 = size1;
        SPAWN.rot = this.random() * Math.PI * 2;
        SPAWN.rotSpeed = (this.random() - 0.5) * 0.8;
        RGB[0] = grey;
        RGB[1] = grey;
        RGB[2] = grey;
        this._setColors(RGB, alpha, RGB, 0);
        SPAWN.drag = 1.2;
        SPAWN.gravity = -0.15;
        SPAWN.stretch = 0;
        SPAWN.tile = tile >= 0 ? tile : PARTICLE_TILES.smoke0 + Math.floor(this.random() * 4);
        SPAWN.lit = this._litLevel(x, z);
        SPAWN.fadeIn = 0.12;
        this.smoke.spawn(SPAWN);
    }

    _droplets(x, y, z, count, rgb, dirX = 0, dirZ = 0) {
        for (let index = 0; index < count; index += 1) {
            SPAWN.x = x;
            SPAWN.y = y;
            SPAWN.z = z;
            this._direction(dirX * 0.6, 0.7, dirZ * 0.6, 0.9, this._rand(1.2, 3.4));
            SPAWN.life = this._rand(0.45, 0.8);
            SPAWN.size0 = this._rand(0.03, 0.055);
            SPAWN.size1 = SPAWN.size0 * 0.6;
            SPAWN.rot = 0;
            SPAWN.rotSpeed = 0;
            this._setColors(rgb, 1, rgb, 0.2);
            SPAWN.drag = 0.4;
            SPAWN.gravity = 9.8;
            SPAWN.stretch = 0.025;
            SPAWN.tile = PARTICLE_TILES.droplet;
            SPAWN.lit = 0;
            SPAWN.fadeIn = 0;
            this.glow.spawn(SPAWN);
        }
    }

    _steam(x, y, z, dx, dy, dz, rgba, scale) {
        const config = FX.steam;
        SPAWN.x = x;
        SPAWN.y = y;
        SPAWN.z = z;
        const speed = config.speed * scale;
        SPAWN.vx = dx * speed + (this.random() - 0.5) * 0.3;
        SPAWN.vy = dy * speed + 0.2 + this.random() * 0.2;
        SPAWN.vz = dz * speed + (this.random() - 0.5) * 0.3;
        SPAWN.life = config.life * (0.7 + this.random() * 0.5);
        SPAWN.size0 = config.size[0] * scale;
        SPAWN.size1 = config.size[1] * scale;
        SPAWN.rot = this.random() * Math.PI * 2;
        SPAWN.rotSpeed = (this.random() - 0.5) * 0.6;
        RGB[0] = rgba[0];
        RGB[1] = rgba[1];
        RGB[2] = rgba[2];
        this._setColors(RGB, rgba[3], RGB, 0);
        SPAWN.drag = 1.4;
        SPAWN.gravity = -0.25;
        SPAWN.stretch = 0;
        SPAWN.tile = PARTICLE_TILES.steam;
        SPAWN.lit = this._litLevel(x, z);
        SPAWN.fadeIn = 0.15;
        this.smoke.spawn(SPAWN);
    }

    _emitterSparks(x, y, z, dx, dy, dz) {
        const config = FX.emitterSparks;
        this._sparks(x, y, z, dx, dy - 0.3, dz, config.count, FX.impact.shotgun, 0.05);
        this._flash(x, y, z, config.light.color, config.light.candela, 4, config.light.life, 1);
    }

    _flash(x, y, z, color, candela, range, life, priority, falloff = undefined, tau = 0) {
        const pool = this.ctx.lights;
        if (typeof pool?.attachTransientAt !== "function") return -1;
        FLASH_AT.x = x;
        FLASH_AT.y = y;
        FLASH_AT.z = z;
        FLASH_REQUEST.color = color;
        FLASH_REQUEST.intensity = candela * LIGHT_UNITS.candelaScale;
        FLASH_REQUEST.range = range;
        FLASH_REQUEST.priority = priority;
        FLASH_REQUEST.life = life;
        FLASH_REQUEST.falloff = falloff;
        FLASH_REQUEST.tau = tau;
        this.stats.lights += 1;
        return pool.attachTransientAt(FLASH_AT, FLASH_REQUEST);
    }

    _decal(kind, x, y, z, nx, ny, nz, size, rotation, isStatic = false) {
        if (!isStatic && !this.decalBucket.take()) return -1;
        DECAL.kind = kind;
        DECAL.x = x;
        DECAL.y = y;
        DECAL.z = z;
        DECAL.nx = nx;
        DECAL.ny = ny;
        DECAL.nz = nz;
        DECAL.size = size;
        DECAL.rotation = rotation;
        DECAL.variant = Math.floor(this.random() * 4);
        DECAL.static = isStatic;
        return this.decals.add(DECAL);
    }

    _hiss(x, y, z, seconds) {
        const hiss = this.hiss;
        const slot = hiss.cursor;
        hiss.cursor = (slot + 1) % hiss.x.length;
        hiss.x[slot] = x;
        hiss.y[slot] = y;
        hiss.z[slot] = z;
        hiss.remaining[slot] = seconds;
        hiss.timer[slot] = 0;
    }

    _updateHiss(dt) {
        const hiss = this.hiss;
        const interval = FX.acid.steamInterval;
        for (let slot = 0; slot < hiss.x.length; slot += 1) {
            if (hiss.remaining[slot] <= 0) continue;
            hiss.remaining[slot] -= dt;
            hiss.timer[slot] -= dt;
            if (hiss.timer[slot] > 0) continue;
            hiss.timer[slot] += interval;
            for (let k = 0; k < FX.acid.steamPerTick; k += 1) {
                this._steam(hiss.x[slot] + (this.random() - 0.5) * 0.4, hiss.y[slot] + 0.05, hiss.z[slot] + (this.random() - 0.5) * 0.4,
                    0, 0.3, 0, ACID_STEAM, 0.45);
            }
        }
    }

    // --- events (04 §10.5) ------------------------------------------------------------

    /**
     * Projectile impact on a surface (04 §10.5 table).
     * @param {{ x: number, y: number, z: number, nx: number, ny: number, nz: number,
     *           surface?: string, weapon?: string, edge?: number }} e
     */
    impact(e) {
        this.stats.impacts += 1;
        const weapon = WEAPONS[e.weapon] ? e.weapon : "pulse";
        if (e.surface === "flesh") {
            this._fleshHit(e.x, e.y, e.z, 0, 0, weapon === "shotgun" ? 0.6 : 1);
            return;
        }
        const x = e.x;
        const y = e.y;
        const z = e.z;
        const nx = e.nx ?? 0;
        const ny = e.ny ?? 0;
        const nz = e.nz ?? 0;
        const edge = e.edge ?? Infinity;
        const rotation = this.random() * Math.PI * 2;
        if (weapon === "flamethrower") {
            const config = FX.impact.flamethrower;
            if (this.random() < config.decalChance && this.flameBucket.take()) {
                const size = fitDecalSize(this._rand(DECAL_KINDS.soot.size[0], DECAL_KINDS.soot.size[1]), edge);
                if (size > 0) this._decal(config.decal, x, y, z, nx, ny, nz, size, rotation);
            }
            for (let index = 0; index < config.embers; index += 1) {
                SPAWN.x = x;
                SPAWN.y = y;
                SPAWN.z = z;
                this._direction(nx, ny + 0.4, nz, 0.9, this._rand(0.6, 1.8));
                SPAWN.life = this._rand(0.4, 0.9);
                SPAWN.size0 = 0.05;
                SPAWN.size1 = 0.02;
                SPAWN.rot = 0;
                SPAWN.rotSpeed = 0;
                RGB[0] = 3.2;
                RGB[1] = 1.2;
                RGB[2] = 0.25;
                this._setColors(RGB, 1, RGB, 0);
                SPAWN.drag = 1.5;
                SPAWN.gravity = -0.6;
                SPAWN.stretch = 0;
                SPAWN.tile = PARTICLE_TILES.ember;
                SPAWN.lit = 0;
                SPAWN.fadeIn = 0;
                this.glow.spawn(SPAWN);
            }
            return;
        }
        const config = FX.impact[weapon] ?? FX.impact.pulse;
        const kind = DECAL_KINDS[config.decal];
        const size = fitDecalSize(kind.size[0], edge);
        if (size > 0) this._decal(config.decal, x, y, z, nx, ny, nz, size, rotation);
        this._sparks(x + nx * 0.02, y + ny * 0.02, z + nz * 0.02, nx, ny, nz, config.sparks, config);
        if (config.flash) {
            this._flashStar(x + nx * 0.03, y + ny * 0.03, z + nz * 0.03, 0.3, config.sparkColor);
            this._flash(x + nx * 0.3, y + ny * 0.3, z + nz * 0.3, config.light.color, config.light.candela, 3, config.light.life, 1);
        }
        for (let index = 0; index < (config.dust ?? 0); index += 1) {
            // VIS-7: darker, shorter dust (a lit grey 0.55 puff read as a glowing ball).
            this._puff(x + nx * 0.05, y, z + nz * 0.05, nx * 0.4, 0.15, nz * 0.4, 0.1, 0.4, 0.55, 0.3, 0.25);
        }
    }

    _fleshHit(x, y, z, dirX, dirZ, scale) {
        this.stats.hits += 1;
        const config = FX.impact.flesh;
        this._droplets(x, y, z, Math.max(1, Math.round(config.droplets * scale)), config.dropletColor, dirX, dirZ);
        if (this.random() < config.acidDecalChance * scale) {
            const size = this._rand(DECAL_KINDS.acid.size[0], DECAL_KINDS.acid.size[1]) * 0.6;
            this._decal("acid", x + dirX * 0.4, this._floorY(), z + dirZ * 0.4, 0, 1, 0, size, this.random() * Math.PI * 2);
        }
    }

    /** Creature hit (04 §10.5, C's "enemy:hit"). */
    enemyHit(e) {
        const scale = e.weapon === "shotgun" ? 0.6 : 1;
        this._fleshHit(e.x, e.y ?? 1, e.z, e.dirX ?? 0, e.dirZ ?? 0, scale);
    }

    /**
     * Explosion (04 §10.5). `legacy` = the barrel bridge: barrels.js still draws its own
     * flash light, fire and smoke sprites, so only the ring, sparks, blast mark and
     * camera trauma are added.
     */
    explosion(x, y, z, radius = EXPLOSION_RADIUS, { legacy = false } = {}) {
        this.stats.explosions += 1;
        const config = FX.explosion;
        const floorY = this._floorY();
        if (!legacy) {
            this._flash(x, y + 0.6, z, config.light.color, config.light.candela, config.light.range, config.light.life, 3, "exp", config.light.tau);
            // VIS-7: the fireball fits the room (≤ 0.5 × its narrow side at the blast, so a
            // 2–2.5 m corridor does not cut it with straight edges) and stays ≤ 3 in HDR.
            const fit = Math.min(config.fireballSize, config.fireballRoomShare * this._roomWidthAt(x, z));
            const spread = Math.min(0.6, fit * 0.4);
            if (config.flash) {
                // Phase 1: a white-hot core for a few frames (glow pool, no light).
                SPAWN.x = x;
                SPAWN.y = y + 0.35;
                SPAWN.z = z;
                SPAWN.vx = 0;
                SPAWN.vy = 0;
                SPAWN.vz = 0;
                SPAWN.life = config.flash.life;
                SPAWN.size0 = fit * 0.5 * config.flash.size;
                SPAWN.size1 = fit * config.flash.size;
                SPAWN.rot = this.random() * Math.PI * 2;
                SPAWN.rotSpeed = 0;
                SPAWN.color0[0] = config.flash.color[0];
                SPAWN.color0[1] = config.flash.color[1];
                SPAWN.color0[2] = config.flash.color[2];
                SPAWN.color0[3] = 1;
                SPAWN.color1[0] = config.fireballColor[0];
                SPAWN.color1[1] = config.fireballColor[1];
                SPAWN.color1[2] = config.fireballColor[2];
                SPAWN.color1[3] = 0;
                SPAWN.drag = 0;
                SPAWN.gravity = 0;
                SPAWN.stretch = 0;
                SPAWN.tile = PARTICLE_TILES.dust; // soft gaussian (the disc tile has a hard rim)
                SPAWN.lit = 0;
                SPAWN.fadeIn = 0;
                this.glow.spawn(SPAWN);
            }
            for (let index = 0; index < config.fireball; index += 1) {
                SPAWN.x = x + (this.random() - 0.5) * spread;
                SPAWN.y = y + this.random() * 0.5;
                SPAWN.z = z + (this.random() - 0.5) * spread;
                this._direction(0, 0.5, 0, 1, this._rand(0.6, 2.4) * Math.min(1, fit / config.fireballSize + 0.3));
                SPAWN.life = this._rand(0.45, 0.85);
                SPAWN.size0 = Math.min(0.4, fit * 0.3);
                SPAWN.size1 = fit;
                SPAWN.rot = this.random() * Math.PI * 2;
                SPAWN.rotSpeed = (this.random() - 0.5) * 2;
                RGB[0] = config.fireballColor[0];
                RGB[1] = config.fireballColor[1];
                RGB[2] = config.fireballColor[2];
                _color.setRGB(1.2, 0.2, 0.04);
                SPAWN.color0[0] = RGB[0];
                SPAWN.color0[1] = RGB[1];
                SPAWN.color0[2] = RGB[2];
                SPAWN.color0[3] = 1;
                SPAWN.color1[0] = _color.r;
                SPAWN.color1[1] = _color.g;
                SPAWN.color1[2] = _color.b;
                SPAWN.color1[3] = 0;
                SPAWN.drag = 2.2;
                SPAWN.gravity = -0.8;
                SPAWN.stretch = 0;
                SPAWN.tile = this.random() < 0.5 ? PARTICLE_TILES.flame0 : PARTICLE_TILES.flame1;
                SPAWN.lit = 0;
                SPAWN.fadeIn = 0.05;
                this.glow.spawn(SPAWN);
            }
            for (let index = 0; index < config.smoke; index += 1) {
                const size = this._rand(0.5, 0.9);
                this._puff(
                    x + (this.random() - 0.5) * 2, y + this.random() * 1.2, z + (this.random() - 0.5) * 2,
                    (this.random() - 0.5) * 1.6, this._rand(1.1, 3.3), (this.random() - 0.5) * 1.6,
                    size, size * this._rand(2.6, 4), this._rand(2, 3.5), this._rand(0.06, 0.12), this._rand(0.35, 0.6),
                );
            }
        }
        // Dust ring along the floor (the shockwave of 04 §10.1 compatibility).
        const ring = legacy ? config.smoke : Math.round(config.smoke * 0.5);
        for (let index = 0; index < ring; index += 1) {
            const angle = (index / ring) * Math.PI * 2 + this.random() * 0.2;
            const speed = this._rand(3.5, 5.5);
            this._puff(x, floorY + 0.15, z, Math.cos(angle) * speed, 0.2, Math.sin(angle) * speed, 0.35, 1.6, 1.1, config.dust?.grey ?? 0.42, config.dust?.alpha ?? 0.5);
        }
        // Sparks and fragments.
        const sparks = config.sparks;
        for (let index = 0; index < sparks; index += 1) {
            const fragment = index % 3 === 0;
            SPAWN.x = x;
            SPAWN.y = y + 0.3;
            SPAWN.z = z;
            this._direction(0, 0.6, 0, 1, this._rand(4, 11));
            SPAWN.life = this._rand(0.5, 1.3);
            SPAWN.rot = this.random() * Math.PI * 2;
            SPAWN.rotSpeed = (this.random() - 0.5) * 12;
            SPAWN.drag = 0.4;
            SPAWN.gravity = 9.8;
            SPAWN.fadeIn = 0;
            if (fragment) {
                SPAWN.size0 = this._rand(0.06, 0.16);
                SPAWN.size1 = SPAWN.size0;
                RGB[0] = 0.12;
                RGB[1] = 0.11;
                RGB[2] = 0.1;
                this._setColors(RGB, 1, RGB, 1);
                SPAWN.stretch = 0;
                SPAWN.tile = PARTICLE_TILES.fragment;
                SPAWN.lit = this._litLevel(x, z);
                this.smoke.spawn(SPAWN);
            } else {
                SPAWN.size0 = 0.05;
                SPAWN.size1 = 0.015;
                RGB[0] = 6;
                RGB[1] = 2.8;
                RGB[2] = 0.7;
                _color.setRGB(1.5, 0.3, 0.05);
                SPAWN.color0[0] = RGB[0];
                SPAWN.color0[1] = RGB[1];
                SPAWN.color0[2] = RGB[2];
                SPAWN.color0[3] = 1;
                SPAWN.color1[0] = _color.r;
                SPAWN.color1[1] = _color.g;
                SPAWN.color1[2] = _color.b;
                SPAWN.color1[3] = 0;
                SPAWN.stretch = 0.05;
                SPAWN.tile = PARTICLE_TILES.spark;
                SPAWN.lit = 0;
                this.glow.spawn(SPAWN);
            }
        }
        this._decal("blastMark", x, floorY, z, 0, 1, 0, config.blastMark, this.random() * Math.PI * 2, false);
        // Camera trauma and FOV kick: 0.9 · (1 − d / 14)² (CameraFX.onExplosion).
        const camera = this.ctx.camera;
        if (camera && this.cameraFX) this.cameraFX.onExplosion(Math.hypot(camera.position.x - x, camera.position.z - z));
    }

    /** Acid splash (04 §10.5, C's "acid:splash"). */
    acidSplash(x, y, z, size = 0.6) {
        this.stats.acid += 1;
        const floorY = this._floorY();
        this._decal("acid", x, floorY, z, 0, 1, 0, Math.max(0.2, size), this.random() * Math.PI * 2);
        this._droplets(x, Math.max(y, floorY + 0.1), z, FX.acid.droplets, FX.impact.flesh.dropletColor);
        this._hiss(x, floorY, z, FX.acid.steamSeconds);
    }

    /** Creature death (EVENTS.enemyKilled { x, z, type, boss }): fragments, acid pool, steam. */
    enemyDeath(e) {
        if (!e) return;
        this.stats.deaths += 1;
        const config = FX.death;
        const floorY = this._floorY();
        const scale = e.boss ? 1.6 : 1;
        const x = e.x;
        const z = e.z;
        const y = Number.isFinite(e.y) ? e.y : floorY + 0.8 * scale;
        for (let index = 0; index < config.fragments; index += 1) {
            SPAWN.x = x + (this.random() - 0.5) * 0.4 * scale;
            SPAWN.y = y;
            SPAWN.z = z + (this.random() - 0.5) * 0.4 * scale;
            this._direction(0, 0.8, 0, 1, this._rand(2, 5));
            SPAWN.life = this._rand(0.9, 1.6);
            SPAWN.size0 = this._rand(0.06, 0.14) * scale;
            SPAWN.size1 = SPAWN.size0;
            SPAWN.rot = this.random() * Math.PI * 2;
            SPAWN.rotSpeed = (this.random() - 0.5) * 10;
            RGB[0] = 0.025;
            RGB[1] = 0.03;
            RGB[2] = 0.022;
            this._setColors(RGB, 1, RGB, 1);
            SPAWN.drag = 0.3;
            SPAWN.gravity = 9.8;
            SPAWN.stretch = 0;
            SPAWN.tile = PARTICLE_TILES.fragment;
            SPAWN.lit = this._litLevel(x, z);
            SPAWN.fadeIn = 0;
            this.smoke.spawn(SPAWN);
        }
        const size = this._rand(config.acidSize[0], config.acidSize[1]) * scale;
        this._decal("acid", x, floorY, z, 0, 1, 0, size, this.random() * Math.PI * 2);
        this._hiss(x, floorY, z, config.steamSeconds);
    }

    /**
     * Narrow side of the room at (x, z) in metres (Infinity outside every room or without a
     * world). No allocation.
     */
    _roomWidthAt(x, z) {
        const rooms = this.ctx.level?.world?.rooms ?? null;
        if (!rooms) return Infinity;
        for (let r = 0; r < rooms.length; r += 1) {
            const rects = rooms[r].rects ?? (rooms[r].bounds ? [rooms[r].bounds] : null);
            if (!rects) continue;
            for (let k = 0; k < rects.length; k += 1) {
                const rect = rects[k];
                if (x >= rect.minX && x <= rect.maxX && z >= rect.minZ && z <= rect.maxZ) {
                    return Math.min(rect.maxX - rect.minX, rect.maxZ - rect.minZ);
                }
            }
        }
        return Infinity;
    }

    /**
     * VIS-7: smoke behind the flamethrower stream, called by the instanced projectile renderer
     * for every flame projectile it draws (t = 0 at the muzzle … 1 at the end of the tongue).
     * Rate-limited (FX.flame.smokePerSecond), more smoke towards the end. No allocation.
     */
    flameTrail(x, y, z, vx, vy, vz, t, tongue = 0.4) {
        const config = FX.flame;
        // Fire puffs between the tongues: additive, short-lived, slower than the projectile so
        // the stream rolls and widens instead of marching as separate balls.
        // Round 2: the bucket is shared fairly between the tongues of a frame (the renderer
        // calls this oldest tongue first, so the far end of the stream used to take every
        // token and nothing burnt between the nozzle and the target).
        this._flameCalls += 1;
        const share = this._flameCallsLast > 0 ? Math.min(1, this._flamePuffsPerFrame / this._flameCallsLast) : 1;
        if (this.random() < share && this.flameFireBucket.take()) {
            const jitter = tongue * 0.5;
            // Spread along the stream: up to fireSpread metres behind the tongue, never
            // behind the nozzle.
            const speed = Math.hypot(vx, vy, vz);
            const back = speed > 1e-3 ? (this.random() * Math.min(config.fireSpread, t * config.length)) / speed : 0;
            SPAWN.x = x - vx * back + (this.random() - 0.5) * jitter;
            SPAWN.y = y - vy * back + (this.random() - 0.5) * jitter;
            SPAWN.z = z - vz * back + (this.random() - 0.5) * jitter;
            SPAWN.vx = vx * config.fireSpeed + (this.random() - 0.5) * 1.2;
            SPAWN.vy = vy * config.fireSpeed + this._rand(0.2, 1.1);
            SPAWN.vz = vz * config.fireSpeed + (this.random() - 0.5) * 1.2;
            SPAWN.life = this._rand(config.fireLife[0], config.fireLife[1]);
            SPAWN.size0 = tongue * config.fireSize[0];
            SPAWN.size1 = tongue * config.fireSize[1];
            SPAWN.rot = this.random() * Math.PI * 2;
            SPAWN.rotSpeed = (this.random() - 0.5) * 3;
            const [a, b, c] = config.colors;
            const u = t < 0.5 ? t * 2 : (t - 0.5) * 2;
            const from = t < 0.5 ? a : b;
            const to = t < 0.5 ? b : c;
            const k = config.fireColor;
            SPAWN.color0[0] = (from[0] + (to[0] - from[0]) * u) * k;
            SPAWN.color0[1] = (from[1] + (to[1] - from[1]) * u) * k;
            SPAWN.color0[2] = (from[2] + (to[2] - from[2]) * u) * k;
            SPAWN.color0[3] = 1;
            SPAWN.color1[0] = c[0] * k;
            SPAWN.color1[1] = c[1] * k;
            SPAWN.color1[2] = c[2] * k;
            SPAWN.color1[3] = 0;
            SPAWN.drag = 2.4;
            SPAWN.gravity = -1.2;
            SPAWN.stretch = 0;
            SPAWN.tile = this.random() < 0.5 ? PARTICLE_TILES.flame0 : PARTICLE_TILES.flame1;
            SPAWN.lit = 0;
            SPAWN.fadeIn = 0.04;
            this.glow.spawn(SPAWN);
            this.stats.flamePuffs = (this.stats.flamePuffs ?? 0) + 1;
        }
        if (t < config.smokeFrom || this.random() > config.smokeChance * t) return;
        if (!this.flameSmokeBucket.take()) return;
        const size = this._rand(config.smokeSize[0], config.smokeSize[1]);
        this._puff(
            x, y, z,
            vx * 0.15 + (this.random() - 0.5) * 0.4, this._rand(0.4, 1.0), vz * 0.15 + (this.random() - 0.5) * 0.4,
            size, size * this._rand(2.5, 3.5), this._rand(config.smokeLife[0], config.smokeLife[1]),
            this._rand(0.05, 0.09), this._rand(0.35, 0.55),
        );
    }

    /**
     * Flamethrower stream (round 2 of the realism review): every shot emits a burst of fire
     * puffs from the nozzle along the aim, spread over the 75 ms until the next shot, so the
     * fire is continuous from the gun to the target instead of separate balls near the
     * target. The nozzle sits at FX.flame.muzzle (camera space: right, up) and the stream
     * meets the crosshair `converge` metres ahead. Glow pool only: no light, no allocation.
     * @param {{x:number,y:number,z:number}} direction aim (unit vector)
     * @param {number} [interval] seconds until the next shot (weapon cooldown)
     */
    flameStream(direction, interval = 0.075) {
        const camera = this.ctx.camera;
        const config = FX.flame.stream;
        if (!camera || !config || !direction) return;
        const lean = (this.profile.particlesGlow ?? 1024) < 512;
        const puffs = lean ? Math.ceil(config.puffs * 0.5) : config.puffs;
        const e = camera.matrixWorld.elements;
        const muzzle = FX.flame.muzzle;
        const ox = camera.position.x + direction.x * config.start + e[0] * muzzle[0] + e[4] * muzzle[1];
        const oy = camera.position.y + direction.y * config.start + e[1] * muzzle[0] + e[5] * muzzle[1];
        const oz = camera.position.z + direction.z * config.start + e[2] * muzzle[0] + e[6] * muzzle[1];
        _target.set(
            camera.position.x + direction.x * config.converge - ox,
            camera.position.y + direction.y * config.converge - oy,
            camera.position.z + direction.z * config.converge - oz,
        ).normalize();
        const near = lean ? Math.ceil(config.near.puffs * 0.5) : config.near.puffs;
        for (let index = 0; index < puffs + near; index += 1) {
            // The last `near` puffs are slow and short-lived: seen from behind, the far part
            // of the stream collapses onto the crosshair, so these fill the screen between
            // the nozzle and the centre.
            const slow = index >= puffs;
            const speed = slow ? this._rand(config.near.speed[0], config.near.speed[1]) : this._rand(config.speed[0], config.speed[1]);
            const ahead = this.random() * speed * interval;
            const wobble = config.spread * speed;
            SPAWN.x = ox + _target.x * ahead;
            SPAWN.y = oy + _target.y * ahead;
            SPAWN.z = oz + _target.z * ahead;
            SPAWN.vx = _target.x * speed + (this.random() - 0.5) * wobble;
            SPAWN.vy = _target.y * speed + (this.random() - 0.5) * wobble;
            SPAWN.vz = _target.z * speed + (this.random() - 0.5) * wobble;
            SPAWN.life = slow ? this._rand(config.near.life[0], config.near.life[1]) : this._rand(config.life[0], config.life[1]);
            SPAWN.size0 = (slow ? config.near.size[0] : config.size[0]) * this._rand(0.8, 1.3);
            SPAWN.size1 = (slow ? config.near.size[1] : config.size[1]) * this._rand(0.75, 1.2);
            SPAWN.rot = this.random() * Math.PI * 2;
            SPAWN.rotSpeed = (this.random() - 0.5) * 4;
            SPAWN.color0[0] = config.hot[0];
            SPAWN.color0[1] = config.hot[1];
            SPAWN.color0[2] = config.hot[2];
            SPAWN.color0[3] = 1;
            SPAWN.color1[0] = config.cool[0];
            SPAWN.color1[1] = config.cool[1];
            SPAWN.color1[2] = config.cool[2];
            SPAWN.color1[3] = 0;
            SPAWN.drag = config.drag;
            SPAWN.gravity = config.gravity;
            SPAWN.stretch = 0;
            SPAWN.tile = this.random() < 0.5 ? PARTICLE_TILES.flame0 : PARTICLE_TILES.flame1;
            SPAWN.lit = 0;
            SPAWN.fadeIn = 0.02;
            this.glow.spawn(SPAWN);
        }
        this.stats.flameStream = (this.stats.flameStream ?? 0) + puffs + near;
    }

    /** Muzzle smoke (the flash star and light belong to the viewmodel and the player). */
    muzzle(weapon, origin, direction) {
        this.stats.muzzles += 1;
        // The flamethrower has no muzzle smoke: its stream starts with fire (a grey puff in the
        // flashlight beam read as a white ball at the nozzle).
        // Round 2: a thin dark wisp after the flash (grey 0.35, alpha ≤ 0.2; was a white puff
        // 0.6 / 0.32 that covered the flash star and hung for nine frames). The pulse rifle
        // smokes on every third shot only.
        const puffs = weapon === "shotgun" ? 2 : weapon === "flamethrower" ? 0 : (this.random() < 0.34 ? 1 : 0);
        for (let index = 0; index < puffs; index += 1) {
            this._puff(origin.x + (direction?.x ?? 0) * 0.12, origin.y + 0.02, origin.z + (direction?.z ?? 0) * 0.12,
                (direction?.x ?? 0) * 0.9, 0.22 + (direction?.y ?? 0) * 0.9, (direction?.z ?? 0) * 0.9,
                0.05, weapon === "shotgun" ? 0.34 : 0.22, weapon === "shotgun" ? 0.6 : 0.4, 0.35, weapon === "shotgun" ? 0.2 : 0.12);
        }
    }

    // --- sector decoration --------------------------------------------------------------

    _staticDecals(world, seed) {
        const capacity = this.profile.decalsStatic ?? 0;
        if (capacity <= 0) return 0;
        const random = mulberry32((seed ^ 0x5eedd3c) >>> 0);
        const collision = world.collision;
        const rooms = world.rooms ?? [];
        const perRoom = FX.staticDecalsPerRoom;
        let placed = 0;
        for (const room of rooms) {
            if (placed >= capacity) break;
            const rect = room.rects?.[0] ?? room.bounds;
            if (!rect) continue;
            const corridor = room.kind === "corridor" || room.kind === "junction" || room.kind === "shaft";
            const area = (rect.maxX - rect.minX) * (rect.maxZ - rect.minZ);
            const count = Math.min(perRoom[1], Math.max(perRoom[0], Math.round(area / 30)));
            for (let k = 0; k < count && placed < capacity; k += 1) {
                const wall = random() < 0.55;
                if (wall) {
                    // Grime / rust at the foot of a wall, facing into the room.
                    const side = Math.floor(random() * 4);
                    const along = random();
                    let x;
                    let z;
                    let nx = 0;
                    let nz = 0;
                    if (side < 2) {
                        x = lerp(rect.minX + 0.6, rect.maxX - 0.6, along);
                        z = side === 0 ? rect.minZ : rect.maxZ;
                        nz = side === 0 ? 1 : -1;
                    } else {
                        z = lerp(rect.minZ + 0.6, rect.maxZ - 0.6, along);
                        x = side === 2 ? rect.minX : rect.maxX;
                        nx = side === 2 ? 1 : -1;
                    }
                    // A wall: walkable just inside, blocked just outside.
                    if (collision?.isWalkable && (!collision.isWalkable(x + nx * 0.4, z + nz * 0.4) || collision.isWalkable(x - nx * 0.3, z - nz * 0.3))) continue;
                    const kind = random() < 0.35 ? "rust" : "grime";
                    const size = lerp(0.6, 1.6, random());
                    const y = (room.floorY ?? 0) + (kind === "rust" ? lerp(1.0, 2.2, random()) : size * 0.35);
                    if (this._decal(kind, x, y, z, nx, 0, nz, size, kind === "rust" ? 0 : random() * Math.PI * 2, true) >= 0) placed += 1;
                } else {
                    if (corridor) continue; // grate floors
                    const x = lerp(rect.minX + 1, rect.maxX - 1, random());
                    const z = lerp(rect.minZ + 1, rect.maxZ - 1, random());
                    if (collision?.isWalkable && !collision.isWalkable(x, z)) continue;
                    const wet = room.tags?.includes?.("flooded") || room.kind === "greenhouse";
                    const oily = room.kind === "service" || room.kind === "hangar" || room.kind === "storage" || room.kind === "reactor";
                    const kind = wet ? "puddle" : oily && random() < 0.6 ? "oil" : random() < 0.5 ? "scuff" : "grime";
                    const range = DECAL_KINDS[kind].size;
                    const size = lerp(range[0], range[1], random());
                    if (this._decal(kind, x, room.floorY ?? 0, z, 0, 1, 0, size, random() * Math.PI * 2, true) >= 0) placed += 1;
                }
            }
        }
        this.stats.staticDecals = placed;
        return placed;
    }

    _emitterCandidates(lighting) {
        if (!(this.profile.emitters > 0)) {
            this.emitters.clear();
            return 0;
        }
        const dressing = lighting?.dressing ?? null;
        const items = dressing?.plan?.items ?? [];
        const runs = dressing?.runs ?? [];
        const theme = lighting?.theme ?? null;
        const steamChance = Math.min(1, (theme?.emitters?.steam ?? 0.2) * 0.25);
        const sparkChance = Math.min(1, (theme?.emitters?.sparks ?? 0.1) * 0.35);
        const random = mulberry32(((this.level?.seed ?? 1) ^ 0xe317) >>> 0);
        const list = [];
        for (const item of items) {
            const run = runs[item.run];
            if (!run) continue;
            const pipe = item.key === "pipe";
            const box = item.key === "elecBox";
            if (!pipe && !box) continue;
            if (random() >= (pipe ? steamChance : sparkChance)) continue;
            const along = pipe ? lerp(item.a0 + 0.3, item.a1 - 0.3, random()) : (item.a0 + item.a1) / 2;
            const y = pipe ? (item.y0 + item.y1) / 2 : item.y1 - 0.05;
            const depth = pipe ? item.d1 : item.d1 + 0.02;
            const [x, , z] = runWorld(run, along, y, depth);
            const nx = run.axis === "x" ? 0 : run.normal;
            const nz = run.axis === "x" ? run.normal : 0;
            list.push({ kind: pipe ? "steam" : "sparks", x, y, z, dx: nx * 0.6, dy: pipe ? -0.2 : -0.4, dz: nz * 0.6 });
        }
        return this.emitters.setCandidates(list);
    }

    // --- legacy adapter (visual-utils.js, 04 §10.1 compatibility) ---------------------

    _acquireHandle(life) {
        let handle = this._handles.pop();
        if (!handle) {
            noteAllocation(1);
            this.stats.handleAllocations += 1;
            handle = new LegacyHandle(this);
        }
        handle.alive = true;
        handle.life = life;
        return handle;
    }

    _releaseHandle(handle) {
        if (this._handles.length < FX.burstHandles * 2) this._handles.push(handle);
    }

    _newSpriteMaterial(kind) {
        const glow = kind === "glow";
        const material = new THREE.SpriteMaterial({
            map: glow ? this.glowTexture : this.smokeTexture,
            color: glow ? 0xffffff : 0x89979d,
            opacity: 1,
            transparent: true,
            blending: glow ? THREE.AdditiveBlending : THREE.NormalBlending,
            depthWrite: false,
            toneMapped: !glow,
        });
        material.userData.fxPool = kind;
        material.userData.sharedVisual = false;
        return material;
    }

    /** Loading time: refills the free sprite materials so gameplay never allocates one. */
    _topUpSprites() {
        for (const kind of ["glow", "smoke"]) {
            const pool = this._spriteMaterials[kind];
            while (pool.length < FX.spritePool) pool.push(this._newSpriteMaterial(kind));
        }
    }

    _sprite(kind, color, scale, opacity) {
        let material = this._spriteMaterials[kind].pop();
        if (!material) {
            noteAllocation(1);
            material = this._newSpriteMaterial(kind);
        }
        material.color.set(color);
        material.opacity = opacity;
        material.rotation = 0;
        const sprite = new THREE.Sprite(material);
        sprite.scale.setScalar(scale);
        this._spritesCreated += 1;
        this.stats.legacySprites += 1;
        return sprite;
    }

    /** The adapter interface installed into visual-utils.js (setEffectsBackend). */
    get legacyBackend() {
        if (this._backend) return this._backend;
        this._backend = {
            burst: (parent, options) => this._legacyBurst(parent, options),
            shockwave: (parent, position, color) => this._legacyShockwave(parent, position, color),
            glowSprite: (color, scale, opacity) => (this.glowTexture ? this._sprite("glow", color, scale, opacity) : null),
            smokeSprite: (scale, opacity) => (this.smokeTexture ? this._sprite("smoke", 0x89979d, scale, opacity) : null),
            releaseMaterial: (material) => this._releaseSpriteMaterial(material),
        };
        return this._backend;
    }

    _releaseSpriteMaterial(material) {
        const kind = material?.userData?.fxPool;
        if (kind !== "glow" && kind !== "smoke") return false;
        const pool = this._spriteMaterials[kind];
        if (pool.length < FX.spritePool * 4) pool.push(material);
        return true;
    }

    _isSessionParent(parent) {
        return parent && parent === this.ctx.scene;
    }

    /**
     * D11: a legacy burst or shockwave into any parent other than the session scene (the
     * prewarm specimen groups of A and INT) gets an empty stand-in instead of the legacy
     * PointsMaterial / ring mesh. In the v7 look those never render in play (every game
     * call goes into the scene and the pools), so compiling them only cost programs.
     * The caller's random() is consumed like the legacy burst (3 × count).
     */
    _standIn(parent, options = null) {
        if (!parent?.isObject3D) return null;
        const count = Math.max(0, Math.floor(options?.count ?? 0));
        if (typeof options?.random === "function") for (let index = 0; index < count * 3; index += 1) options.random();
        this.stats.standIns += 1;
        const object = new THREE.Object3D();
        object.name = "fx-stand-in";
        parent.add(object);
        return {
            object,
            life: 0,
            update() {
                return false;
            },
            dispose() {
                object.removeFromParent();
            },
        };
    }

    _weaponOfColor(color) {
        const hex = typeof color === "number" ? color : color?.getHex?.() ?? -1;
        for (let index = 0; index < WEAPON_KEYS.length; index += 1) {
            if (WEAPONS[WEAPON_KEYS[index]].color === hex) return WEAPON_KEYS[index];
        }
        return null;
    }

    /**
     * Legacy createParticleBurst into the pools. The caller's random() is consumed
     * exactly like the legacy implementation (3 × count), so the game's seeded random
     * streams (player spread, AI) stay the same with either look.
     */
    _legacyBurst(parent, options) {
        if (!options?.position) return null;
        if (!this._isSessionParent(parent)) return this._standIn(parent, options);
        const count = Math.max(0, Math.floor(options.count ?? 20));
        const random = typeof options.random === "function" ? options.random : Math.random;
        const position = options.position;
        const life = options.life ?? 0.9;
        // The player's wall impact (player.js reuses one options object): a full impact.
        if (options === this.ctx.player?._impactOptions) {
            for (let index = 0; index < count * 3; index += 1) random();
            this._impactFromPlayer(position, options.color);
            return this._acquireHandle(life);
        }
        this.stats.legacyBursts += 1;
        const additive = options.additive !== false;
        const speed = options.speed ?? 5;
        const size = options.size ?? 0.18;
        const gravity = options.gravity ?? 4;
        _color.set(options.color ?? 0xffffff);
        const drawn = Math.max(1, Math.round(count * FX.legacyBurstScale));
        const system = additive ? this.glow : this.smoke;
        for (let index = 0; index < count; index += 1) {
            const vx = (random() - 0.5) * speed;
            const vy = random() * speed;
            const vz = (random() - 0.5) * speed;
            if (index >= drawn) continue;
            SPAWN.x = position.x;
            SPAWN.y = position.y;
            SPAWN.z = position.z;
            SPAWN.vx = vx;
            SPAWN.vy = vy;
            SPAWN.vz = vz;
            SPAWN.life = life * (0.6 + this.random() * 0.4);
            SPAWN.size0 = size * 1.4;
            SPAWN.size1 = size * 0.4;
            SPAWN.rot = this.random() * Math.PI * 2;
            SPAWN.rotSpeed = 0;
            const gain = additive ? 2.2 : 1;
            RGB[0] = _color.r * gain;
            RGB[1] = _color.g * gain;
            RGB[2] = _color.b * gain;
            this._setColors(RGB, 1, RGB, 0);
            SPAWN.drag = 0.5;
            SPAWN.gravity = gravity;
            SPAWN.stretch = additive ? 0.03 : 0;
            SPAWN.tile = additive ? PARTICLE_TILES.ember : PARTICLE_TILES.smoke0;
            SPAWN.lit = additive ? 0 : this._litLevel(position.x, position.z);
            SPAWN.fadeIn = 0;
            system.spawn(SPAWN);
        }
        return this._acquireHandle(life);
    }

    /** Wall impact of a player projectile (bridge until player.js emits projectile:impact, R-A6). */
    _impactFromPlayer(position, color) {
        const weapon = this._weaponOfColor(color) ?? this.ctx.player?.activeWeapon ?? "pulse";
        const camera = this.ctx.camera;
        let nx = 0;
        let nz = 0;
        let x = position.x;
        let z = position.z;
        let edge = Infinity;
        const collision = this.ctx.player?.collision ?? this.ctx.level?.world?.collision ?? null;
        const count = collision?.nearbyColliders ? collision.nearbyColliders(position.x, position.z, 0.8, NEARBY) : 0;
        const collider = count > 0 ? nearestCollider(NEARBY, count, position.x, position.z, 1.5) : null;
        if (collider) {
            obbHitNormal(collider, position.x, position.z, HIT);
            nx = HIT.nx;
            nz = HIT.nz;
            x = HIT.px;
            z = HIT.pz;
            edge = HIT.edge;
        } else if (camera) {
            nx = camera.position.x - position.x;
            nz = camera.position.z - position.z;
            const length = Math.hypot(nx, nz) || 1;
            nx /= length;
            nz /= length;
        }
        IMPACT.x = x;
        IMPACT.y = position.y;
        IMPACT.z = z;
        IMPACT.nx = nx;
        IMPACT.ny = 0;
        IMPACT.nz = nz;
        IMPACT.surface = collider?.type === "barrel" ? "barrel" : "metal";
        IMPACT.weapon = weapon;
        IMPACT.edge = edge;
        this.impact(IMPACT);
    }

    _legacyShockwave(parent, position, _tint) {
        if (!position) return null;
        if (!this._isSessionParent(parent)) return this._standIn(parent);
        this.stats.legacyShockwaves += 1;
        this.explosion(position.x, position.y, position.z, EXPLOSION_RADIUS, { legacy: true });
        return this._acquireHandle(0.65);
    }

    // --- prewarm, stats, dispose -------------------------------------------------------

    /** Prewarm specimens (05 §4.6, 04 §16.2 item 2): every pool with count ≥ 1, sprites. */
    createWarmupSpecimens() {
        const group = new THREE.Group();
        group.name = "fx-specimens";
        group.add(this.smoke.createWarmupSpecimen(), this.glow.createWarmupSpecimen(), this.decals.createWarmupSpecimen());
        if (this.dust) group.add(this.dust.createWarmupSpecimen());
        if (this.cones) group.add(this.cones.createWarmupSpecimen());
        // D11: the pooled sprites of the adapter (barrel fire and smoke, pickup and eye glows,
        // muzzle flash and smoke until R-A6), so their programs do not depend on the legacy
        // specimens of A and INT. Glow is not tone mapped, smoke is (two programs on low).
        if (this.glowTexture) {
            const glow = this._sprite("glow", 0xffbf43, 0.5, 0.8);
            glow.position.set(-0.6, 0.3, 0);
            group.add(glow);
        }
        if (this.smokeTexture) {
            const smoke = this._sprite("smoke", 0x89979d, 0.5, 0.5);
            smoke.position.set(-0.6, 0.8, 0);
            group.add(smoke);
        }
        // Stream D's factory runs after A's (player, legacy props): their sprite specimens
        // hold pooled materials for the session, so the free pool is refilled here.
        this._topUpSprites();
        return group;
    }

    getStats() {
        return {
            particles: { smoke: this.smoke.getStats(), glow: this.glow.getStats() },
            particlesPeak: this.smoke.peak + this.glow.peak,
            particlesLive: this.smoke.count + this.glow.count,
            decals: this.decals.getStats(),
            contact: this.contact ? this.contact.getStats() : null,
            dust: this.dust ? this.dust.count : 0,
            cones: this.cones ? { capacity: this.cones.capacity, candidates: this.cones.candidates, assigned: this.cones.assigned } : null,
            emitters: { capacity: this.emitters.capacity, candidates: this.emitters.count, active: this.emitters.activeCount, ...this.emitters.emitted },
            spritePool: { glow: this._spriteMaterials.glow.length, smoke: this._spriteMaterials.smoke.length },
            handlesFree: this._handles.length,
            ...this.stats,
        };
    }

    dispose() {
        this._subscriptions.forEach((off) => off());
        this._subscriptions.length = 0;
        this.smoke.dispose();
        this.glow.dispose();
        this.decals.dispose();
        this.contact?.dispose();
        this.dust?.dispose();
        this.cones?.dispose();
        this.root.removeFromParent();
        this.textures.forEach((texture) => texture.dispose());
    }
}

const ACID_STEAM = Object.freeze([0.55, 0.7, 0.45, 0.14]);
const IMPACT = { x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, surface: "metal", weapon: "pulse", edge: Infinity };

/** One Fx per session (ctx.visuals.fx). */
export function createFx(ctx, options) {
    return new Fx(ctx, options);
}

