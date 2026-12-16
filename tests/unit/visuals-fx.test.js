// [D] D9 effects (04 §10, §20.1): ring allocator, atlases, decal maths and system,
// billboard particles, emitters and the effects facade with its legacy adapter.
import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { RingAllocator } from "../../app/static/js/visuals/fx/ring-allocator.js";
import {
    ATLAS_TILES, DECAL_KINDS, PARTICLE_TILES, generateDecalLitAtlas, generateDecalMultiplyAtlas,
    generateParticleAtlas, tileOffset,
} from "../../app/static/js/visuals/fx/fx-atlas.js";
import { TokenBucket, colliderDistance, fitDecalSize, nearestCollider, obbHitNormal } from "../../app/static/js/visuals/fx/fx-math.js";
import { DecalSystem, createDecalSpawn, patchDecalShader } from "../../app/static/js/visuals/fx/decals.js";
import {
    BillboardParticles, SOFT_PARTICLE_DISTANCE, createFxLightUniforms, createParticleMaterial, createParticleSpawn, farDepthPlaceholder,
} from "../../app/static/js/visuals/fx/billboard-particles.js";
import { Emitters } from "../../app/static/js/visuals/fx/emitters.js";
import { Fx, FX_EVENTS } from "../../app/static/js/visuals/fx/impact-fx.js";
import { CONE_LIMITS, LightCones, coneVisibility } from "../../app/static/js/visuals/fx/light-cones.js";
import { EventBus, EVENTS } from "../../app/static/js/core/events.js";
import { LAYERS } from "../../app/static/js/visuals/layers.js";
import { FX, LOOK, LOOK_TEST_OVERRIDES } from "../../app/static/js/config/visuals.js";
import {
    createGlowSprite, createParticleBurst, createShockwave, createSmokeSprite, disposeObject3D, setEffectsBackend,
} from "../../app/static/js/visual-utils.js";

const box = (minX, maxX, minZ, maxZ, extra = {}) => ({ minX, maxX, minZ, maxZ, ...extra });

describe("visuals-ring-allocator", () => {
    it("allocates free slots first, releases and reuses them", () => {
        const ring = new RingAllocator(3);
        expect([ring.alloc(), ring.alloc()]).toEqual([0, 1]);
        expect(ring.count).toBe(2);
        expect(ring.release(0)).toBe(true);
        expect(ring.release(0)).toBe(false);
        expect(ring.isAlive(0)).toBe(false);
        expect(ring.alloc()).toBe(0);
        expect(ring.lastEvicted).toBe(-1);
    });

    it("overwrites the oldest live slot when full", () => {
        const ring = new RingAllocator(3);
        ring.alloc();
        ring.alloc();
        ring.alloc();
        ring.release(1);
        expect(ring.alloc()).toBe(1); // free slot first
        expect(ring.alloc()).toBe(0); // full: oldest is slot 0
        expect(ring.lastEvicted).toBe(0);
        expect(ring.alloc()).toBe(2);
        expect(ring.evictions).toBe(2);
        expect(ring.count).toBe(3);
        ring.clear();
        expect(ring.count).toBe(0);
        expect(ring.alloc()).toBe(0);
    });
});

describe("visuals-fx atlases", () => {
    it("are deterministic 4 × 4 atlases of the requested size", () => {
        const a = generateParticleAtlas(64);
        const b = generateParticleAtlas(64);
        expect(a.size).toBe(64);
        expect(a.tiles).toBe(ATLAS_TILES);
        expect(a.data.length).toBe(64 * 64 * 4);
        expect(Buffer.from(a.data).equals(Buffer.from(b.data))).toBe(true);
        const multiply = generateDecalMultiplyAtlas(64);
        const lit = generateDecalLitAtlas(64);
        expect(multiply.data.length).toBe(64 * 64 * 4);
        expect(lit.albedo.length).toBe(lit.emissive.length);
    });

    it("keeps particle tiles transparent at their borders and decal tiles white", () => {
        const { data, size } = generateParticleAtlas(64);
        const tile = size / 4;
        const alphaAt = (t, x, y) => {
            const [u, v] = tileOffset(t);
            return data[((v * size + y) * size + (u * size + x)) * 4 + 3];
        };
        for (const t of [PARTICLE_TILES.smoke0, PARTICLE_TILES.spark, PARTICLE_TILES.disc]) {
            expect(alphaAt(t, 0, 0)).toBeLessThan(16);
            expect(alphaAt(t, tile / 2, tile / 2)).toBeGreaterThan(40);
        }
        const multiply = generateDecalMultiplyAtlas(64);
        const border = multiply.data[0]; // tile 0 corner
        expect(border).toBeGreaterThan(230);
        expect(tileOffset(5)).toEqual([0.25, 0.25]);
        expect(tileOffset(15)).toEqual([0.75, 0.75]);
        for (const kind of Object.values(DECAL_KINDS)) {
            kind.tiles.forEach((t) => expect(t).toBeGreaterThanOrEqual(0));
            expect(kind.size[0]).toBeLessThanOrEqual(kind.size[1]);
        }
    });
});

describe("visuals-decals", () => {
    it("obbHitNormal finds the face of an axis-aligned box on all four sides", () => {
        const wall = box(0, 4, 0, 1);
        const out = {};
        expect(obbHitNormal(wall, 2, -0.02, out)).toMatchObject({ nx: 0, nz: -1 });
        expect(out.pz).toBeCloseTo(0);
        expect(out.edge).toBeCloseTo(2);
        expect(obbHitNormal(wall, 2, 1.05, out)).toMatchObject({ nx: 0, nz: 1 });
        expect(obbHitNormal(wall, -0.03, 0.5, out)).toMatchObject({ nx: -1, nz: 0 });
        expect(obbHitNormal(wall, 4.01, 0.5, out)).toMatchObject({ nx: 1, nz: 0 });
        expect(out.px).toBeCloseTo(4);
    });

    it("obbHitNormal handles an oriented box (yaw)", () => {
        const yaw = Math.PI / 4;
        const collider = { cx: 0, cz: 0, halfW: 2, halfD: 0.25, yaw, minX: -2, maxX: 2, minZ: -2, maxZ: 2 };
        // Local +Z face of the box, rotated: world = (lx cos + lz sin, −lx sin + lz cos).
        const lz = 0.3;
        const x = lz * Math.sin(yaw);
        const z = lz * Math.cos(yaw);
        const out = obbHitNormal(collider, x, z, {});
        expect(out.nx).toBeCloseTo(Math.sin(yaw));
        expect(out.nz).toBeCloseTo(Math.cos(yaw));
        expect(Math.hypot(out.nx, out.nz)).toBeCloseTo(1);
        expect(colliderDistance(collider, x, z)).toBeCloseTo(0.05);
    });

    it("picks the nearest collider and fits decals near wall ends", () => {
        const list = [box(0, 1, 0, 1), box(5, 6, 0, 1)];
        expect(nearestCollider(list, 2, 4.9, 0.5)).toBe(list[1]);
        expect(nearestCollider(list, 2, 3, 0.5, 1)).toBe(null);
        expect(fitDecalSize(0.14, 1)).toBe(0.14);
        expect(fitDecalSize(1, 0.45)).toBeCloseTo(0.75);
        expect(fitDecalSize(1, 0.05)).toBe(0);
        const bucket = new TokenBucket(2, 2);
        expect([bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, false]);
        bucket.refill(0.5);
        expect(bucket.take()).toBe(true);
    });

    it("overwrites the oldest dynamic decal and never the static region", () => {
        const decals = new DecalSystem({ dynamicCapacity: 3, staticCapacity: 2, atlasMultiply: null, atlasLit: null });
        const d = createDecalSpawn();
        Object.assign(d, { kind: "grime", size: 1, static: true, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0 });
        expect(decals.add(d)).toBe(0);
        expect(decals.add(d)).toBe(1);
        expect(decals.add(d)).toBe(-1); // static region full
        Object.assign(d, { kind: "pulseScorch", size: 0.14, static: false });
        const slots = [decals.add(d), decals.add(d), decals.add(d), decals.add(d)];
        expect(slots).toEqual([2, 3, 4, 2]); // ring after the static region, 4th overwrites the oldest
        expect(decals.count).toBe(5);
        expect(decals.multiply.mesh.count).toBe(5);
        expect(decals.multiply.mesh.layers.mask).toBe(1 << LAYERS.VFX);
        // The decal faces its normal and sits 1 cm in front of the surface.
        Object.assign(d, { kind: "acid", size: 0.5, x: 1, y: 2, z: 3, nx: 1, ny: 0, nz: 0, rotation: 0 });
        const slot = decals.add(d);
        const matrix = new THREE.Matrix4();
        decals.lit.mesh.getMatrixAt(slot, matrix);
        const position = new THREE.Vector3().setFromMatrixPosition(matrix);
        expect(position.x).toBeCloseTo(1.01);
        const normal = new THREE.Vector3(0, 0, 1).transformDirection(matrix);
        expect(normal.x).toBeCloseTo(1);
        decals.clear(true);
        expect(decals.count).toBe(2);
        decals.clear();
        expect(decals.count).toBe(0);
    });

    it("patches the decal shaders with the per-instance tile and white fog for multiply", () => {
        const shader = {
            vertexShader: "#include <common>\n#include <uv_vertex>",
            fragmentShader: "#include <fog_fragment>",
        };
        patchDecalShader(shader, { multiply: true });
        expect(shader.vertexShader).toContain("attribute vec2 aUvOffset;");
        expect(shader.vertexShader).toContain("vMapUv = uv * 0.25 + aUvOffset;");
        expect(shader.fragmentShader).toContain("vec3(1.0), decalFog");
        const decals = new DecalSystem({ dynamicCapacity: 2, staticCapacity: 0, atlasMultiply: null, atlasLit: null });
        expect(decals.multiplyMaterial.customProgramCacheKey()).not.toBe(decals.litMaterial.customProgramCacheKey());
        expect(decals.multiplyMaterial.userData.sharedVisual).toBe(true);
    });
});

describe("visuals-fx billboard particles", () => {
    it("simulates in place, compacts dead particles and overwrites the oldest when full", () => {
        const system = new BillboardParticles({ capacity: 4, blending: "additive", atlas: null });
        const p = createParticleSpawn();
        const arrays = [system.px, system.color0, system.geometry.attributes.aPosSize.array];
        expect(system.mesh.visible).toBe(false);
        for (let i = 0; i < 4; i += 1) {
            Object.assign(p, { x: i, life: 1 + i, vx: 1, gravity: 0 });
            system.spawn(p);
        }
        expect(system.count).toBe(4);
        expect(system.mesh.visible).toBe(true);
        for (let i = 0; i < 5; i += 1) system.update(0.1); // steps are clamped to 0.1 s
        expect(system.px[0]).toBeCloseTo(0.5);
        Object.assign(p, { x: 10, life: 5 });
        system.spawn(p); // full: replaces the particle with the largest age / life (index 0)
        expect(system.overwritten).toBe(1);
        expect(system.px[0]).toBe(10);
        for (let i = 0; i < 16; i += 1) system.update(0.1); // particle with life 2 (index 1) dies
        expect(system.count).toBe(3);
        expect(system.geometry.instanceCount).toBe(3);
        for (let i = 0; i < 60; i += 1) system.update(0.1);
        expect(system.count).toBe(0);
        expect(system.mesh.visible).toBe(false);
        expect([system.px, system.color0, system.geometry.attributes.aPosSize.array]).toEqual(arrays);
        expect(system.peak).toBe(4);
        expect(system.mesh.layers.mask).toBe(1 << LAYERS.VFX);
        expect(system.material.blending).toBe(THREE.AdditiveBlending);
        expect(system.material.uniforms.uAdditive.value).toBe(1);
        // Smoke and glow share one program: same code, same defines.
        const smoke = new BillboardParticles({ capacity: 2, blending: "normal", atlas: null });
        expect(smoke.material.fragmentShader).toBe(system.material.fragmentShader);
        expect(smoke.material.vertexShader).toBe(system.material.vertexShader);
        expect(smoke.material.defines).toEqual(system.material.defines);
        expect(smoke.material.uniforms.uAdditive.value).toBe(0);
        const specimen = system.createWarmupSpecimen();
        expect(specimen.material).toBe(system.material);
        expect(specimen.geometry.instanceCount).toBe(1);
    });
});

describe("visuals-fx emitters", () => {
    it("runs only the nearest emitters in range at their rates", () => {
        const sink = { steam: vi.fn(), sparks: vi.fn() };
        let seed = 1;
        const random = () => {
            seed = (seed * 16807) % 2147483647;
            return seed / 2147483647;
        };
        const emitters = new Emitters({ capacity: 1, sink, random });
        emitters.setCandidates([
            { kind: "steam", x: 2, y: 2, z: 0, dx: 1, dy: 0, dz: 0 },
            { kind: "sparks", x: 40, y: 2, z: 0, dx: 0, dy: 0, dz: 1 },
            { kind: "steam", x: 5, y: 2, z: 0, dx: 0, dy: 0, dz: 1 },
        ]);
        for (let i = 0; i < 60; i += 1) emitters.update(1 / 60, 0, 0);
        expect(emitters.activeCount).toBe(1);
        expect(emitters.active[0]).toBe(0); // nearest
        expect(sink.steam.mock.calls.length).toBeGreaterThanOrEqual(5);
        expect(sink.steam.mock.calls.length).toBeLessThanOrEqual(7);
        expect(sink.steam.mock.calls[0].slice(0, 3)).toEqual([2, 2, 0]);
        expect(sink.sparks).not.toHaveBeenCalled();
        const sparks = new Emitters({ capacity: 2, sink, random });
        sparks.setCandidates([{ kind: "sparks", x: 1, y: 1, z: 1, dx: 0, dy: 0, dz: 1 }]);
        for (let i = 0; i < 600; i += 1) sparks.update(1 / 60, 0, 0);
        expect(sink.sparks.mock.calls.length).toBeGreaterThanOrEqual(1);
        expect(sink.sparks.mock.calls.length).toBeLessThanOrEqual(4);
    });
});

function fakeCtx(overrides = {}) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, 1.6, 0.05, 180);
    scene.add(camera);
    const bus = new EventBus({ rethrow: true });
    const flashes = [];
    const walls = [box(-10, 10, 5, 6, { type: "seg-wall" })];
    const collision = {
        colliders: walls,
        nearbyColliders(x, z, radius, out) {
            let count = 0;
            for (const wall of walls) {
                if (wall.maxX < x - radius || wall.minX > x + radius || wall.maxZ < z - radius || wall.minZ > z + radius) continue;
                out[count++] = wall;
            }
            out.length = count;
            return count;
        },
        isWalkable: (x, z) => z < 5 && z > -5 && Math.abs(x) < 10,
    };
    const ctx = {
        scene,
        camera,
        bus,
        lights: {
            ambient: new THREE.AmbientLight(0xffffff, 0.1),
            attachTransientAt: (position, request) => {
                flashes.push({ ...position, ...request });
                return flashes.length;
            },
        },
        level: { world: { floorY: 0, collision }, lighting: { sampleIrradiance: () => 0.2 } },
        player: { collision, activeWeapon: "pulse", _impactOptions: { count: 9, position: null, color: null } },
        visuals: {},
        flashes,
        ...overrides,
    };
    return ctx;
}

function createTestFx(ctx, profile = { ...LOOK.high, ...LOOK_TEST_OVERRIDES }) {
    const fx = new Fx(ctx, { profile, test: true, glowTexture: new THREE.Texture(), smokeTexture: new THREE.Texture() });
    fx.attach(ctx.scene);
    return fx;
}

describe("visuals-fx facade", () => {
    it("creates no light, keeps every pool in the scene and registers specimens with count ≥ 1", () => {
        const ctx = fakeCtx();
        const fx = createTestFx(ctx);
        let lights = 0;
        ctx.scene.traverse((object) => {
            if (object.isLight) lights += 1;
        });
        expect(lights).toBe(0);
        expect(fx.root.parent).toBe(ctx.scene);
        expect(ctx.camera.layers.isEnabled(LAYERS.VFX)).toBe(true);
        const specimens = fx.createWarmupSpecimens();
        let meshes = 0;
        specimens.traverse((object) => {
            if (object.isMesh) {
                meshes += 1;
                expect(object.count ?? object.geometry.instanceCount ?? 1).toBeGreaterThanOrEqual(1);
            }
        });
        expect(meshes).toBeGreaterThanOrEqual(4); // smoke, glow, 2 decal layers
        // D11: the pooled sprites of the adapter are D's own specimens (glow and smoke).
        const sprites = [];
        specimens.traverse((object) => {
            if (object.isSprite) sprites.push(object.material.userData.fxPool);
        });
        expect(sprites.sort()).toEqual(["glow", "smoke"]);
        fx.dispose();
    });

    it("turns impacts, explosions, acid and deaths into particles, decals and pool flashes", () => {
        const ctx = fakeCtx();
        const fx = createTestFx(ctx);
        fx.impact({ x: 0, y: 1.4, z: 4.99, nx: 0, ny: 0, nz: -1, weapon: "pulse", surface: "metal" });
        expect(fx.decals.count).toBe(1);
        expect(fx.glow.count).toBe(7); // 6 sparks + flash star
        expect(ctx.flashes).toHaveLength(1);
        expect(ctx.flashes[0]).toMatchObject({ priority: 1, life: 0.05 });
        fx.impact({ x: 1, y: 1.4, z: 4.99, nx: 0, ny: 0, nz: -1, weapon: "shotgun" });
        expect(fx.smoke.count).toBe(2); // dust puffs
        fx.explosion(0, 0.5, 0, 6);
        expect(ctx.flashes.at(-1)).toMatchObject({ priority: 3, falloff: "exp", tau: 0.18 });
        const before = fx.decals.count;
        fx.acidSplash(2, 0, 2, 0.6);
        bus(ctx).emit(EVENTS.enemyKilled, { id: 1, type: "crawler", x: 3, z: 1, boss: false });
        expect(fx.decals.count).toBe(before + 2);
        expect(fx.stats.deaths).toBe(1);
        fx.update(0.05, 0, { realFrame: true, player: { camera: ctx.camera } });
        expect(fx.hiss.remaining.some((value) => value > 0)).toBe(true);
        bus(ctx).emit(FX_EVENTS.projectileImpact, { x: 0, y: 1, z: 4.99, nx: 0, ny: 0, nz: -1, weapon: "flamethrower" });
        expect(fx.stats.impacts).toBe(3);
        bus(ctx).emit(EVENTS.levelDisposed, { index: 0 });
        expect(fx.decals.count).toBe(0);
        expect(fx.glow.count + fx.smoke.count).toBe(0);
        fx.dispose();
    });

    it("limits decals per second", () => {
        const ctx = fakeCtx();
        const fx = createTestFx(ctx, { ...LOOK.low, ...LOOK_TEST_OVERRIDES, maxDecalsPerSecond: 4 });
        for (let i = 0; i < 20; i += 1) fx.impact({ x: i * 0.2, y: 1, z: 4.99, nx: 0, ny: 0, nz: -1, weapon: "pulse" });
        expect(fx.decals.count).toBeLessThanOrEqual(4);
        fx.update(1, 0, { realFrame: false });
        fx.impact({ x: 0, y: 1, z: 4.99, nx: 0, ny: 0, nz: -1, weapon: "pulse" });
        expect(fx.decals.count).toBeLessThanOrEqual(5);
        fx.dispose();
    });
});

function bus(ctx) {
    return ctx.bus;
}

// VIS-2: the fake light cones only in hazy rooms (theme.haze or tag "vent", not "damaged"),
// at most 6 narrow faint cones, faded by the camera distance and hidden inside a cone.
describe("visuals-fx light cones (VIS-2)", () => {
    const anchor = (id, roomId, x, z, extra = {}) => ({
        id, roomId, kind: "ceiling", x, y: 5.2, z, intensity: 40, color: 0xffffff, flicker: "none", ...extra,
    });

    it("picks rooms by theme haze or the vent tag, never by the damaged tag", () => {
        const rooms = [
            { id: "lab", tags: ["damaged"], floorY: 0 },
            { id: "vent", tags: ["vent"], floorY: 0 },
            { id: "plain", tags: [], floorY: 0 },
        ];
        const anchors = [anchor("a", "lab", 0, 0), anchor("b", "vent", 6, 0), anchor("c", "plain", 12, 0)];
        const build = (haze) => {
            const ctx = fakeCtx();
            const fx = createTestFx(ctx, { ...LOOK.high });
            fx.beginLevel({ world: { rooms, floorY: 0 }, lighting: { theme: { haze }, anchors } });
            const candidates = fx.getStats().cones.candidates;
            fx.dispose();
            return candidates;
        };
        expect(build(false)).toBe(1); // only the vent room
        expect(build(true)).toBe(3); // a hazy theme: every room
    });

    it("keeps at most 6 cones with radius height × 0.3 (spot 0.25) and a low gain", () => {
        const cones = new LightCones({ capacity: 24 });
        expect(cones.capacity).toBe(CONE_LIMITS.maxActive);
        expect(CONE_LIMITS.maxActive).toBeLessThanOrEqual(6);
        expect(cones.strength).toBeLessThanOrEqual(0.03);
        const list = [];
        for (let i = 0; i < 12; i += 1) list.push(anchor(`a${i}`, "r", 3 + i, 0, i === 0 ? { kind: "spot" } : {}));
        expect(cones.setAnchors(list, () => ({ haze: true, floorY: 0 }))).toBe(12);
        const height = 5.2 - 0.05;
        expect(cones._radius[0]).toBeCloseTo(height * 0.25, 5);
        expect(cones._radius[1]).toBeCloseTo(height * 0.3, 5);
        expect(cones.update(0, 0, 0, 1.6)).toBe(6);
        // The six nearest (x = 3 … 8), the far ones are left out.
        const used = new Set(Array.from(cones._best).map((index) => list[index].id));
        expect(used).toEqual(new Set(["a0", "a1", "a2", "a3", "a4", "a5"]));
        cones.dispose();
    });

    it("fades with the camera distance and hides a cone the camera stands in", () => {
        const height = 5;
        const radius = height * 0.3;
        expect(coneVisibility(5, 3.4, height, radius)).toBeCloseTo(1, 5);
        expect(coneVisibility(8, 3.4, height, radius)).toBeCloseTo(1, 5);
        expect(coneVisibility(14, 3.4, height, radius)).toBe(0);
        expect(coneVisibility(11, 3.4, height, radius)).toBeGreaterThan(0);
        expect(coneVisibility(11, 3.4, height, radius)).toBeLessThan(1);
        expect(coneVisibility(0.2, 3.4, height, radius)).toBe(0); // inside the cone
        expect(coneVisibility(0.5, 3.4, height, radius)).toBe(0);
        // A camera inside writes a zero colour (no light added).
        const cones = new LightCones({ capacity: 6 });
        cones.setAnchors([anchor("x", "r", 0.1, 0)], () => ({ haze: true, floorY: 0 }));
        cones.update(0, 0, 0, 1.6);
        const colour = cones.geometry.attributes.aCone.array;
        expect(colour[0] + colour[1] + colour[2]).toBe(0);
        cones.update(5, 0, 0, 1.6);
        expect(colour[0]).toBeGreaterThan(0);
        cones.dispose();
    });
});

// VIS-7: soft particles, a fireball that fits the room, short impact glows, flame smoke.
describe("visuals-fx soft particles and fire (VIS-7)", () => {
    it("fades particles against the scene depth with one program (uniform, not a define)", () => {
        const light = createFxLightUniforms();
        expect(light.uSceneDepth.value).toBe(farDepthPlaceholder());
        expect(light.uSoftDistance.value).toBeCloseTo(SOFT_PARTICLE_DISTANCE, 6);
        const smoke = createParticleMaterial({ blending: "normal", light });
        const glow = createParticleMaterial({ blending: "additive", light });
        expect(smoke.fragmentShader).toBe(glow.fragmentShader);
        expect(smoke.fragmentShader).toContain("perspectiveDepthToViewZ");
        expect(smoke.uniforms.uSceneDepth).toBe(light.uSceneDepth); // the post chain rebinds it
        expect(Object.keys(smoke.defines ?? {})).toEqual(Object.keys(glow.defines ?? {}));
    });

    it("keeps the fireball within half the room's narrow side and HDR ≤ 3", () => {
        const corridor = { id: "c", rects: [{ minX: -10, maxX: 10, minZ: -1.1, maxZ: 1.1 }] };
        const ctx = fakeCtx();
        ctx.level.world.rooms = [corridor];
        const fx = createTestFx(ctx, { ...LOOK.high });
        const spawned = [];
        const spawn = fx.glow.spawn.bind(fx.glow);
        fx.glow.spawn = (record) => {
            spawned.push({ size1: record.size1, r: record.color0[0], tile: record.tile, life: record.life });
            return spawn(record);
        };
        fx.explosion(0, 0.5, 0, 6);
        // Round 2: one white-hot flash of a few frames (soft "dust" tile), then the fireball.
        const flash = spawned.filter((item) => item.tile === PARTICLE_TILES.dust && item.r > 3);
        expect(flash).toHaveLength(1);
        expect(flash[0].life).toBeLessThanOrEqual(0.1);
        expect(flash[0].tile).toBe(PARTICLE_TILES.dust);
        const fire = spawned.filter((item) => item.size1 > 0.5 && item.tile !== PARTICLE_TILES.dust);
        expect(fire.length).toBeGreaterThan(0);
        const share = FX.explosion.fireballRoomShare;
        for (const item of fire) {
            expect(item.size1).toBeLessThanOrEqual(share * 2.2 + 1e-6);
            expect(item.r).toBeLessThanOrEqual(3);
        }
        expect(flash[0].size1).toBeLessThanOrEqual(share * 2.2 * FX.explosion.flash.size + 1e-6);
        fx.dispose();
    });

    it("caps impact glows at 0.12 s and adds rate-limited smoke behind the flame", () => {
        const ctx = fakeCtx();
        const fx = createTestFx(ctx, { ...LOOK.high });
        const lives = [];
        const spawn = fx.glow.spawn.bind(fx.glow);
        fx.glow.spawn = (record) => {
            lives.push(record.life);
            return spawn(record);
        };
        fx._flashStar(0, 1, 0, 0.3, [1, 1, 1], 0.5);
        expect(lives.at(-1)).toBeLessThanOrEqual(0.12);
        const before = fx.smoke.count;
        fx.random = () => 0; // always below the chance
        for (let i = 0; i < 100; i += 1) fx.flameTrail(0, 1, -2, 0, 0, -12, 0.9);
        const made = fx.smoke.count - before;
        expect(made).toBeGreaterThan(0);
        expect(made).toBeLessThanOrEqual(6); // token bucket burst
        const near = fx.smoke.count;
        fx.flameTrail(0, 1, -0.2, 0, 0, -12, 0.1); // at the muzzle: no smoke
        expect(fx.smoke.count).toBe(near);
        fx.dispose();
    });

    // VIS-7: additive fire puffs fill the 1.3 m gaps between the projectile tongues; the
    // flamethrower has no grey muzzle smoke (it read as a white ball in the flashlight beam).
    it("fills the flamethrower stream with fire puffs and skips its muzzle smoke", () => {
        const fx = createTestFx(fakeCtx());
        const puffs = [];
        const spawn = fx.glow.spawn.bind(fx.glow);
        fx.glow.spawn = (record) => {
            puffs.push({ x: record.x, z: record.z, vz: record.vz, life: record.life, size0: record.size0, size1: record.size1, tile: record.tile, r: record.color0[0], g: record.color0[1], a1: record.color1[3] });
            return spawn(record);
        };
        for (let i = 0; i < 100; i += 1) fx.flameTrail(0, 1, -4, 0, 0, -17, 0.5, 0.5);
        // Rate-limited by a token bucket (burst 8), no allocation per call.
        expect(puffs.length).toBeGreaterThan(0);
        expect(puffs.length).toBeLessThanOrEqual(8);
        for (const puff of puffs) {
            expect([PARTICLE_TILES.flame0, PARTICLE_TILES.flame1]).toContain(puff.tile);
            expect(puff.life).toBeGreaterThanOrEqual(FX.flame.fireLife[0]);
            expect(puff.life).toBeLessThanOrEqual(FX.flame.fireLife[1]);
            expect(puff.size0).toBeCloseTo(0.5 * FX.flame.fireSize[0], 6);
            expect(puff.size1).toBeCloseTo(0.5 * FX.flame.fireSize[1], 6);
            // Slower than the projectile and never ahead of its tongue (spread backwards).
            expect(puff.vz).toBeGreaterThan(-17);
            expect(puff.z).toBeGreaterThanOrEqual(-4 - 0.5);
            expect(puff.z).toBeLessThanOrEqual(-4 + FX.flame.fireSpread + 0.5);
            expect(puff.g).toBeLessThan(puff.r); // orange, not white
            expect(puff.a1).toBe(0);
        }
        const smoke = fx.smoke.count;
        fx.muzzle("flamethrower", { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 });
        expect(fx.smoke.count).toBe(smoke);
        // Round 2: a thin dark wisp, the shotgun always (2), the pulse rifle on a third of its shots.
        const wisps = [];
        const puff = fx.smoke.spawn.bind(fx.smoke);
        fx.smoke.spawn = (record) => {
            wisps.push({ grey: record.color0[0], alpha: record.color0[3] });
            return puff(record);
        };
        fx.muzzle("shotgun", { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 });
        expect(fx.smoke.count).toBe(smoke + 2);
        for (const wisp of wisps) {
            expect(wisp.grey).toBeLessThanOrEqual(0.4);
            expect(wisp.alpha).toBeLessThanOrEqual(0.25);
        }
        fx.random = () => 0.9;
        fx.muzzle("pulse", { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 });
        expect(fx.smoke.count).toBe(smoke + 2);
        fx.random = () => 0.1;
        fx.muzzle("pulse", { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 });
        expect(fx.smoke.count).toBe(smoke + 3);
        fx.dispose();
    });

    it("emits a continuous flame stream from the nozzle (round 2)", () => {
        const ctx = fakeCtx();
        ctx.camera.position.set(0, 1.6, 0);
        ctx.camera.updateMatrixWorld(true);
        const fx = createTestFx(ctx);
        const puffs = [];
        const spawn = fx.glow.spawn.bind(fx.glow);
        fx.glow.spawn = (record) => {
            puffs.push({ x: record.x, y: record.y, z: record.z, vz: record.vz, life: record.life, size0: record.size0, size1: record.size1, r: record.color0[0], a1: record.color1[3], tile: record.tile });
            return spawn(record);
        };
        fx.flameStream({ x: 0, y: 0, z: -1 }, 0.075);
        const config = FX.flame.stream;
        expect(puffs).toHaveLength(config.puffs + config.near.puffs);
        for (const item of puffs) {
            // From the nozzle (right of and below the eye) forwards; fire tiles, HDR hot start.
            expect(item.x).toBeGreaterThan(0);
            expect(item.y).toBeLessThan(1.6);
            expect(item.z).toBeLessThanOrEqual(-config.start + 1e-6);
            expect(item.z).toBeGreaterThan(-config.start - config.speed[1] * 0.075 - 1e-6);
            expect(item.vz).toBeLessThan(0);
            expect([PARTICLE_TILES.flame0, PARTICLE_TILES.flame1]).toContain(item.tile);
            expect(item.r).toBeGreaterThan(1);
            expect(item.a1).toBe(0);
            expect(item.size1).toBeGreaterThan(item.size0);
        }
        // The slow puffs fill the screen between the nozzle and the crosshair.
        expect(puffs.filter((item) => item.life <= config.near.life[1] && -item.vz <= config.near.speed[1] + 1).length).toBeGreaterThanOrEqual(config.near.puffs);
        expect(fx.getStats().flameStream).toBe(config.puffs + config.near.puffs);
        fx.dispose();
    });

    it("lays contact shadows under props and creatures without a light or a new material (round 2)", () => {
        const ctx = fakeCtx();
        const crate = box(1, 2.2, -1, 0.2, { type: "crate" });
        const barrel = box(-3, -2, 2, 3, { type: "barrel" });
        ctx.level.world.collision.colliders.push(crate, barrel, box(-1, 1, -4, -3.8, { type: "door-locked" }));
        const fx = createTestFx(ctx, { ...LOOK.high });
        expect(fx.contact).toBeTruthy();
        expect(fx.contact.mesh.material).toBe(fx.decals.multiplyMaterial); // same program as the decals
        expect(fx.contact.mesh.layers.mask).toBe(1 << LAYERS.VFX);
        fx.beginLevel(ctx.level);
        // Walls and doors cast none; the crate and the barrel do.
        expect(fx.contact.staticCount).toBe(2);
        expect(fx.getStats().contact.static).toBe(2);
        const matrix = new THREE.Matrix4();
        const position = new THREE.Vector3();
        const scale = new THREE.Vector3();
        fx.contact.mesh.getMatrixAt(0, matrix);
        matrix.decompose(position, new THREE.Quaternion(), scale);
        expect(position.x).toBeCloseTo(1.6, 6);
        expect(position.z).toBeCloseTo(-0.4, 6);
        expect(position.y).toBeGreaterThan(0);
        expect(position.y).toBeLessThan(0.05);
        expect(scale.x).toBeGreaterThan(1.2); // footprint + soft margin
        expect(scale.x).toBeLessThan(1.2 + 1.3);
        // Creatures: one blob per living creature on the floor, rewritten every frame.
        const enemy = (x, y, extra = {}) => ({ group: { position: new THREE.Vector3(x, y, 0), visible: true }, definition: { radius: 0.6 }, dead: false, ...extra });
        ctx.level.enemies = { enemies: [enemy(1, 0), enemy(2, 0, { dead: true }), enemy(3, 3.5), enemy(4, 0, { inVent: true }), enemy(5, 0)] };
        fx.update(1 / 60, 0, {});
        expect(fx.contact.dynamicCount).toBe(2);
        expect(fx.contact.mesh.count).toBe(fx.contact.staticCapacity + 2);
        ctx.level.enemies.enemies.length = 0;
        fx.update(1 / 60, 0, {});
        expect(fx.contact.dynamicCount).toBe(0);
        expect(fx.contact.mesh.count).toBe(2);
        let lights = 0;
        ctx.scene.traverse((object) => {
            if (object.isLight) lights += 1;
        });
        expect(lights).toBe(0);
        fx.clearLevel();
        expect(fx.contact.staticCount).toBe(0);
        // The lean test profile has no contact layer capacity override: it keeps the profile's.
        fx.dispose();
    });
});

describe("visuals-fx legacy adapter (visual-utils.js)", () => {
    it("keeps the signatures, consumes the caller's random like the legacy burst and pools sprites", () => {
        const ctx = fakeCtx();
        const fx = createTestFx(ctx);
        setEffectsBackend(fx.legacyBackend);
        try {
            const random = vi.fn(() => 0.5);
            const handle = createParticleBurst(ctx.scene, { position: new THREE.Vector3(0, 1, 0), color: 0xff7a2f, count: 10, random });
            expect(random).toHaveBeenCalledTimes(30);
            expect(handle.update(0.1)).toBe(true);
            expect(handle.update(5)).toBe(false);
            handle.dispose();
            handle.dispose();
            expect(fx.glow.count).toBe(8); // legacyBurstScale 0.8
            // Other parents (prewarm specimen groups of A and INT) get empty stand-ins (D11): no
            // legacy Points or ring mesh, so their programs are never compiled with the v7 look.
            const group = new THREE.Group();
            const groupRandom = vi.fn(() => 0.5);
            const standIn = createParticleBurst(group, { position: { x: 0, y: 0, z: 0 }, count: 4, random: groupRandom });
            expect(groupRandom).toHaveBeenCalledTimes(12);
            expect(standIn.object.parent).toBe(group);
            expect(standIn.update(0.1)).toBe(false);
            createShockwave(group, new THREE.Vector3(1, 0, 0));
            let drawables = 0;
            group.traverse((object) => {
                if (object.isPoints || object.isMesh || object.isSprite) drawables += 1;
            });
            expect(drawables).toBe(0);
            expect(fx.stats.standIns).toBe(2);
            standIn.dispose();
            expect(standIn.object.parent).toBe(null);
            // The player's wall impact (its reused options object) becomes a full impact with a decal.
            const options = ctx.player._impactOptions;
            Object.assign(options, { position: new THREE.Vector3(0, 1.4, 4.95), color: new THREE.Color(0x55fff1), count: 9, random: vi.fn(() => 0.5) });
            createParticleBurst(ctx.scene, options).dispose();
            expect(options.random).toHaveBeenCalledTimes(27);
            expect(fx.stats.impacts).toBe(1);
            expect(fx.decals.count).toBe(1);
            // Barrel shockwave → explosion bridge (blast mark, no light of its own).
            const lightsBefore = ctx.flashes.length;
            const wave = createShockwave(ctx.scene, new THREE.Vector3(1, 0.5, 1));
            expect(wave.update(0.1)).toBe(true);
            expect(fx.stats.explosions).toBe(1);
            expect(ctx.flashes.length).toBe(lightsBefore);
            // Sprites: pooled materials, returned on disposeObject3D.
            const free = fx.getStats().spritePool.glow;
            const glow = createGlowSprite(0xffbf43, 0.8, 0.8);
            const smoke = createSmokeSprite(0.7, 0.5);
            expect(glow.material.userData.fxPool).toBe("glow");
            expect(glow.material.opacity).toBe(0.8);
            expect(glow.material.blending).toBe(THREE.AdditiveBlending);
            expect(smoke.material.userData.fxPool).toBe("smoke");
            const material = glow.material;
            const dispose = vi.spyOn(material, "dispose");
            ctx.scene.add(glow);
            disposeObject3D(glow);
            expect(dispose).not.toHaveBeenCalled();
            expect(glow.parent).toBe(null);
            expect(fx.getStats().spritePool.glow).toBe(free);
            disposeObject3D(smoke);
        } finally {
            setEffectsBackend(null);
            fx.dispose();
        }
    });
});
