// [D] v7 lighting rig (04 §5, D4): enriched anchors to the FixedLightPool,
// constant light set, fog and environment as session objects, fixture lenses,
// room power.
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { FIXED_TEST_SEED, LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { LEVEL_LAYOUTS } from "../../app/static/js/config/level-layouts.js";
import { VISUAL_THEMES } from "../../app/static/js/config/visuals.js";
import { countSceneLights, DEFAULT_LIGHT_BUDGETS, FixedLightPool } from "../../app/static/js/render/light-pool.js";
import {
    ambientColor,
    createLightingV7,
    createPoolFocus,
    FOCUS_DOOR_RADIUS,
    prepareLightingSession,
    restoreLightingSession,
} from "../../app/static/js/render/lighting-rig-v7.js";
import { createEnvironmentScene, EnvironmentMaps } from "../../app/static/js/visuals/env/environment-map.js";
import {
    createLensWarmupSpecimen,
    DEAD_LENS,
    FixtureLenses,
    lensArea,
    LENS_SHAPES,
} from "../../app/static/js/visuals/fixture-lenses.js";
import { flickerFactor } from "../../app/static/js/visuals/flicker.js";
import { hexToLinearRGB, lensRadiance } from "../../app/static/js/visuals/photometry.js";
import { generateStation } from "../../app/static/js/world/generator/index.js";
import { planToWorld } from "../../app/static/js/world/plan-to-world.js";
import { optionsFor } from "./world-helpers.js";

function rect(minX, maxX, minZ, maxZ) {
    return { minX, maxX, minZ, maxZ };
}

function room(index, bounds, extra = {}) {
    return {
        id: `room-${index}`,
        index,
        kind: "storage",
        label: `M ${index}`,
        rects: [bounds],
        bounds,
        center: { x: (bounds.minX + bounds.maxX) / 2, z: (bounds.minZ + bounds.maxZ) / 2 },
        anchor: { x: (bounds.minX + bounds.maxX) / 2, z: (bounds.minZ + bounds.maxZ) / 2 },
        floorY: 0,
        ceilingY: 3.2,
        doors: [],
        tags: [],
        lightProfile: "normal",
        ...extra,
    };
}

function walkGridFor(rooms, cols, rows) {
    const roomIndex = new Uint16Array(cols * rows);
    for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
            const x = (col + 0.5) * 0.5;
            const z = (row + 0.5) * 0.5;
            const hit = rooms.find((r) => x >= r.bounds.minX && x < r.bounds.maxX && z >= r.bounds.minZ && z < r.bounds.maxZ);
            if (hit) roomIndex[row * cols + col] = hit.index + 1;
        }
    }
    return { cellSize: 0.5, originX: 0, originZ: 0, cols, rows, cells: new Uint8Array(cols * rows).fill(1), roomIndex };
}

function lightAnchor(id, roomId, x, z, kind = "ceiling", extra = {}) {
    return {
        id, x, y: 2.9, z, roomId, kind, color: 0xffffff, intensity: 3, range: 10, decay: 2,
        flicker: "none", castShadow: false, fixtureId: null, ...extra,
    };
}

/** Three rooms with anchors and one without (fill anchors in the degraded mode). */
function makeWorld({ generator = "v7", seed = 7 } = {}) {
    const rooms = [
        room(0, rect(0, 10, 0, 8), { kind: "lab" }),
        room(1, rect(10, 20, 3, 5), { kind: "corridor", ceilingY: 2.8 }),
        room(2, rect(20, 30, 0, 8), { lightProfile: "dark" }),
        room(3, rect(30, 40, 0, 8)),
    ];
    const lightAnchors = [
        lightAnchor("c0", "room-0", 2.5, 2), lightAnchor("c1", "room-0", 7.5, 2),
        lightAnchor("c2", "room-0", 2.5, 6), lightAnchor("c3", "room-0", 7.5, 6),
        lightAnchor("w0", "room-0", 0.1, 4, "wall", { y: 2.2 }),
        lightAnchor("e0", "room-0", 9.9, 4, "emergency", { y: 2.4 }),
        lightAnchor("c4", "room-1", 13, 4), lightAnchor("c5", "room-1", 17, 4),
        lightAnchor("c6", "room-2", 23, 4), lightAnchor("c7", "room-2", 27, 4),
        lightAnchor("e1", "room-2", 29.9, 4, "emergency", { y: 2.4 }),
    ];
    return {
        generator,
        seed,
        rooms,
        lightAnchors,
        walkGrid: walkGridFor(rooms, 80, 16),
        playerStart: { x: 5, y: 1.6, z: 4 },
        ceilingY: 3.2,
    };
}

function makeCtx({ budget = DEFAULT_LIGHT_BUDGETS.high } = {}) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 180);
    camera.position.set(5, 1.6, 4);
    scene.add(camera);
    const lights = new FixedLightPool(scene, budget);
    return { scene, camera, lights, renderer: null, flags: { test: true } };
}

function step(system, ctx, frames, dt = 1 / 60, start = 0) {
    const frame = { player: { camera: ctx.camera } };
    for (let i = 0; i < frames; i += 1) system.update(dt, start + i * dt, frame);
    return start + frames * dt;
}

describe("v7 lighting rig", () => {
    it("lights a sector by its theme and never adds or removes lights", () => {
        const ctx = makeCtx();
        const before = countSceneLights(ctx.scene, {});
        const world = makeWorld();
        const lab = createLightingV7(ctx, world, { number: 3, accent: 0x44ccff }, { quality: "low", test: true });
        expect(lab.theme.key).toBe("lab");
        expect(lab.order).toBe(250);
        expect(lab.anchors).toHaveLength(world.lightAnchors.length);
        expect(ctx.lights.stats().anchors).toBe(lab.anchors.length);
        expect(lab.getStats().pool).toBe("fixed");
        // Input anchors from B are untouched; ceiling anchors moved under the ceiling.
        expect(world.lightAnchors[0].y).toBe(2.9);
        expect(lab.anchors[0].y).toBeCloseTo(3.2 - 0.22, 10);
        step(lab, ctx, 30);
        expect(ctx.lights.stats().assigned).toBeGreaterThan(0);
        expect(countSceneLights(ctx.scene, {})).toEqual(before);

        // Fog: one FogExp2 for the session, background = fog colour.
        const fog = ctx.scene.fog;
        expect(fog.isFogExp2).toBe(true);
        expect(fog.color.getHex()).toBe(new THREE.Color(VISUAL_THEMES[2].fog.color).getHex());
        expect(fog.density).toBe(VISUAL_THEMES[2].fog.density);
        expect(ctx.scene.background).toBe(fog.color);
        lab.dispose();
        expect(ctx.scene.fog).toBe(fog);
        expect(ctx.scene.getObjectByName("fixture-lenses")).toBeUndefined();

        const reactor = createLightingV7(ctx, makeWorld({ seed: 9 }), { number: 9, accent: 0xff3355 }, { quality: "low", test: true });
        expect(reactor.theme.key).toBe("reactor");
        expect(ctx.scene.fog).toBe(fog);
        expect(fog.density).toBe(VISUAL_THEMES[8].fog.density);
        step(reactor, ctx, 30);
        expect(countSceneLights(ctx.scene, {})).toEqual(before);
        reactor.dispose();
    });

    it("drives the pool's ambient from the room field and keeps the hemisphere dark", () => {
        const ctx = makeCtx();
        const rig = createLightingV7(ctx, makeWorld(), { number: 1 }, { quality: "low", test: true });
        step(rig, ctx, 90);
        const floor = VISUAL_THEMES[0].ambientFloor;
        expect(ctx.lights.ambient.intensity).toBeGreaterThan(floor);
        expect(ctx.lights.ambient.intensity).toBeCloseTo(rig.tracker.value, 10);
        expect(ctx.lights.ambient.color.getHex()).toBe(new THREE.Color(ambientColor(rig.theme)).getHex());
        expect(ctx.lights.hemisphere.intensity).toBe(0);
        // Lit room vs dark room.
        expect(rig.sampleIrradiance(5, 4)).toBeGreaterThan(rig.sampleIrradiance(25, 4));
        // Dark room: only its emergency beacon is left.
        expect(rig.sampleIrradiance(25, 4)).toBeGreaterThan(floor);
        expect(rig.sampleIrradiance(25, 4)).toBeLessThan(rig.sampleIrradiance(5, 4) / 2);
        expect(rig.sampleIrradiance(35, 4)).toBeCloseTo(floor, 6); // no anchors at all
        expect(rig.getRoomLight("room-0")).toBeGreaterThan(0);
        expect(rig.getRoomLight("room-2")).toBeLessThan(1); // dark profile: main fixtures dead
        expect(rig.exposure).toBeGreaterThanOrEqual(0.8);
        expect(rig.exposure).toBeLessThanOrEqual(1.8);
        expect(rig.bakedFallbackIrradiance).toBeGreaterThanOrEqual(0.03);
        rig.dispose();
    });

    it("ramps room power on anchors, pool lights and lenses", () => {
        const ctx = makeCtx();
        const rig = createLightingV7(ctx, makeWorld(), { number: 3 }, { quality: "low", test: true });
        let t = step(rig, ctx, 30);
        const roomAnchors = rig.anchors.filter((a) => a.roomId === "room-0" && !a.dead);
        const lit = roomAnchors.find((a) => a.flicker === "none" && a.kind === "ceiling");
        const lensIndex = rig.lenses.instanceOfAnchor(rig.anchors.indexOf(lit));
        const bright = rig.lenses.colorOf(lensIndex).r;
        expect(bright).toBeGreaterThan(1); // HDR lens

        expect(rig.setRoomPower("room-0", 0, 1)).toBe(true);
        t = step(rig, ctx, 30, 1 / 60, t);
        expect(lit.powerScale).toBeCloseTo(0.5, 1);
        expect(rig.getRoomLight("room-0")).toBeLessThan(0.6);
        t = step(rig, ctx, 40, 1 / 60, t);
        expect(lit.powerScale).toBe(0);
        expect(rig.getRoomLight("room-0")).toBe(0);
        expect(rig.lenses.colorOf(lensIndex).r).toBe(Math.fround(DEAD_LENS));
        // Pool lights never light switched-off anchors.
        step(rig, ctx, 30, 1 / 60, t);
        const ids = new Set(ctx.lights.getAssignedAnchorIds([]).filter(Boolean));
        roomAnchors.forEach((a) => expect(ids.has(a.id)).toBe(false));
        expect(rig.sampleIrradiance(5, 4)).toBeCloseTo(rig.theme.ambientFloor, 6);
        expect(rig.setRoomPower("missing", 0, 1)).toBe(false);
        rig.dispose();
    });

    it("prepares the session fog before the first sector and adopts an existing FogExp2", () => {
        const ctx = makeCtx();
        expect(prepareLightingSession(ctx, { quality: "low", test: true })).toBe(true);
        const fog = ctx.scene.fog;
        expect(fog.isFogExp2).toBe(true);
        expect(fog.color.getHex()).toBe(new THREE.Color(VISUAL_THEMES[0].fog.color).getHex());
        expect(ctx.scene.background).toBe(fog.color);
        expect(prepareLightingSession(ctx)).toBe(true);
        expect(ctx.scene.fog).toBe(fog);
        const rig = createLightingV7(ctx, makeWorld(), { number: 4 }, { quality: "low", test: true });
        expect(ctx.scene.fog).toBe(fog);
        expect(fog.density).toBe(VISUAL_THEMES[3].fog.density);
        rig.dispose();
        expect(prepareLightingSession({})).toBe(false);

        // A FogExp2 created before the look (pipeline, A4) stays the session fog.
        const other = makeCtx();
        const pipelineFog = new THREE.FogExp2(0x000000, 0.01);
        other.scene.fog = pipelineFog;
        const sector = createLightingV7(other, makeWorld(), { number: 2 }, { quality: "low", test: true });
        expect(other.scene.fog).toBe(pipelineFog);
        expect(pipelineFog.density).toBe(VISUAL_THEMES[1].fog.density);
        sector.dispose();
    });

    it("is deterministic for a world seed", () => {
        const a = createLightingV7(makeCtx(), makeWorld({ seed: 42 }), { number: 5 }, { quality: "low", test: true });
        const b = createLightingV7(makeCtx(), makeWorld({ seed: 42 }), { number: 5 }, { quality: "low", test: true });
        expect(b.anchors).toEqual(a.anchors);
    });

    it("lights a real v7 station (contract data from the generator)", () => {
        const sector = 5;
        const seed = FIXED_TEST_SEED + sector - 1;
        const plan = generateStation(LEVEL_LAYOUTS[sector - 1], sector, seed, optionsFor(sector));
        const world = planToWorld(plan, LEVEL_CONFIGS[sector - 1]);
        const ctx = makeCtx();
        const before = countSceneLights(ctx.scene, {});
        const rig = createLightingV7(ctx, world, LEVEL_CONFIGS[sector - 1], { quality: "high", test: true });
        expect(rig.theme.key).toBe("service");
        expect(rig.anchors).toHaveLength(world.lightAnchors.length);
        expect(rig.lenses.instanceCount).toBeGreaterThanOrEqual(rig.anchors.length);
        ctx.camera.position.set(world.playerStart.x, 1.6, world.playerStart.z);
        step(rig, ctx, 60);
        expect(countSceneLights(ctx.scene, {})).toEqual(before);
        expect(ctx.lights.stats().assigned).toBeGreaterThan(0);
        // Every room has a field value at its anchor point, never below the floor.
        for (const r of world.rooms) {
            expect(rig.sampleIrradiance(r.anchor.x, r.anchor.z)).toBeGreaterThanOrEqual(rig.theme.ambientFloor - 1e-6);
            const light = rig.getRoomLight(r.id);
            expect(light).toBeGreaterThanOrEqual(0);
            expect(light).toBeLessThanOrEqual(1);
        }
        rig.dispose();
    });
});

// REN-1 (hotfix v7.1): the rig tells the pool where the camera is and which doors are near, so
// the pool keeps a key light in the camera's room and behind the door the player walks to.
describe("pool focus of the lighting rig (REN-1)", () => {
    const door = (id, a, b, x, z, extra = {}) => ({ id, a, b, x, z, width: 2, height: 2.2, axis: "z", kind: "door", ...extra });
    /** makeWorld() plus doors between its rooms and a door runtime with settable state. */
    function worldWithDoors() {
        const world = makeWorld();
        world.doors = [
            door("d01", "room-0", "room-1", 10, 4),
            door("d12", "room-1", "room-2", 20, 4),
            door("d23", "room-2", "room-3", 30, 4),
            door("portal", "room-0", "room-3", 5, 8, { kind: "open" }), // a zone border, always open
        ];
        const state = { openness: new Map(), locked: new Set() };
        world.worldHooks = {
            doors: {
                getOpenness: (id) => state.openness.get(id) ?? 0,
                isLocked: (id) => state.locked.has(id),
            },
        };
        world.collision = {
            roomAt: (x, z) => world.rooms.find((r) => x >= r.bounds.minX && x < r.bounds.maxX && z >= r.bounds.minZ && z < r.bounds.maxZ)?.id ?? null,
        };
        return { world, state };
    }
    function recorder() {
        const calls = [];
        return { calls, setFocus(roomId, entries, count) { calls.push({ roomId, entries: entries ? entries.slice(0, count).map((entry) => ({ ...entry })) : [] }); } };
    }

    it("hands the pool the camera's room and its doors that are near and can be walked through", () => {
        const { world, state } = worldWithDoors();
        const pool = recorder();
        const focus = createPoolFocus(world, pool);
        expect(focus.active).toBe(true);
        // In room-0, 3 m from the door to the corridor: one entry, closed.
        expect(focus.update(7, 4)).toBe(1);
        expect(focus.roomId).toBe("room-0");
        expect(pool.calls.at(-1)).toEqual({ roomId: "room-0", entries: [{ roomId: "room-1", x: 10, z: 4, open: false }] });
        // The always-open portal is no door: both sides are in sight all the time.
        expect(pool.calls.at(-1).entries.some((entry) => entry.roomId === "room-3")).toBe(false);
        // The leaves moved: open.
        state.openness.set("d01", 0.05);
        focus.update(7, 4);
        expect(pool.calls.at(-1).entries[0].open).toBe(true);
        // A locked door leads nowhere.
        state.locked.add("d01");
        expect(focus.update(7, 4)).toBe(0);
        state.locked.clear();
        // In the corridor: both of its doors, each with the room on the other side.
        expect(focus.update(15, 4)).toBe(2);
        expect(pool.calls.at(-1).roomId).toBe("room-1");
        expect(pool.calls.at(-1).entries.map((entry) => entry.roomId).sort()).toEqual(["room-0", "room-2"]);
        // A door farther than FOCUS_DOOR_RADIUS is not handed over.
        expect(FOCUS_DOOR_RADIUS).toBeGreaterThan(7);
        expect(focus.update(0.5, 4)).toBe(0);
        expect(pool.calls.at(-1)).toEqual({ roomId: "room-0", entries: [] });
    });

    it("keeps the last room between cells and reuses its entry records", () => {
        const { world } = worldWithDoors();
        const seen = [];
        const pool = { setFocus(roomId, entries, count) { seen.push({ roomId, entries, count }); } };
        const focus = createPoolFocus(world, pool);
        focus.update(15, 4);
        focus.update(15, 40); // outside every room (a door frame between two grid cells)
        expect(focus.roomId).toBe("room-1");
        expect(seen.at(-1).roomId).toBe("room-1");
        focus.update(15, 4);
        // The same array and records every frame: nothing is allocated per frame.
        expect(seen[2].entries).toBe(seen[0].entries);
        expect(seen[2].entries[0]).toBe(seen[0].entries[0]);
        focus.dispose();
        expect(seen.at(-1)).toMatchObject({ roomId: null, count: 0 });
        // Without a pool that takes a focus (legacy pool) it does nothing.
        const idle = createPoolFocus(world, {});
        expect(idle.active).toBe(false);
        expect(idle.update(15, 4)).toBe(0);
    });

    it("the rig feeds the fixed pool every frame: key light in the camera's room, entry when walking to a door", () => {
        const { world, state } = worldWithDoors();
        const ctx = makeCtx({ budget: DEFAULT_LIGHT_BUDGETS.low });
        const rig = createLightingV7(ctx, world, { number: 1, accent: 0x44ccff }, { quality: "low", test: true });
        let t = step(rig, ctx, 30);
        expect(rig.focus.roomId).toBe("room-0");
        expect(ctx.lights.focusState().roomId).toBe("room-0");
        const key = ctx.lights.focusState().roomKey;
        expect(rig.anchors.find((anchor) => anchor.id === key)?.roomId).toBe("room-0");
        expect(ctx.lights.getAssignedAnchorIds()).toContain(key);
        // Walk towards the corridor door at 7.2 m/s: the corridor is an entry, its key light is lit.
        const frame = { player: { camera: ctx.camera } };
        for (let i = 0; i < 40 && ctx.camera.position.x < 9.4; i += 1) {
            ctx.camera.position.x += 7.2 / 60;
            if (ctx.camera.position.x > 7.4) state.openness.set("d01", 1);
            rig.update(1 / 60, t, frame);
            t += 1 / 60;
        }
        const focus = ctx.lights.focusState();
        expect(focus.entryRooms).toEqual(["room-1"]);
        const entryKey = focus.entryKeys[0];
        expect(rig.anchors.find((anchor) => anchor.id === entryKey)?.roomId).toBe("room-1");
        const slot = ctx.lights.getAssignedAnchorIds().indexOf(entryKey);
        expect(slot).toBeGreaterThanOrEqual(0);
        expect(ctx.lights.getSlotFades()[slot]).toBe(1);
        rig.dispose();
        expect(ctx.lights.focusState().roomId).toBeNull();
    });
});

describe("fixture lenses", () => {
    function enriched(id, extra = {}) {
        return {
            id, roomId: "room-0", x: 2, y: 2.98, z: 3, kind: "ceiling", color: 0xffd8a8, intensity: 8, range: 10,
            flicker: "none", phase: 0.3, dead: false, powerScale: 1, fixture: "strip",
            direction: { x: 0, y: -1, z: 0 }, ...extra,
        };
    }

    it("uses two instanced meshes over shared geometry and material", () => {
        const anchors = [
            enriched("a"), enriched("b", { fixture: "highbay" }), enriched("c", { kind: "emergency", fixture: "beacon" }),
            enriched("d", { kind: "wall", fixture: "bulkhead", direction: { x: 1, y: -0.5, z: 0 } }),
        ];
        const rooms = [room(0, rect(0, 10, 0, 8))];
        const lenses = new FixtureLenses(anchors, rooms);
        expect(lenses.instanceCount).toBe(5); // beacon = 2 crossed planes
        expect(lenses.planeMesh.count).toBe(4);
        expect(lenses.diskMesh.count).toBe(1);
        expect(lenses.planeMesh.material).toBe(lenses.diskMesh.material);
        expect(lenses.planeMesh.material.fog).toBe(false);
        expect(lenses.planeMesh.material.userData.sharedVisual).toBe(true);
        expect(lenses.planeMesh.geometry.userData.sharedVisual).toBe(true);
        const other = new FixtureLenses(anchors, rooms);
        expect(other.planeMesh.material).toBe(lenses.planeMesh.material);
        expect(other.planeMesh.geometry).toBe(lenses.planeMesh.geometry);

        // Ceiling strip: flush under the ceiling, facing down.
        const matrix = new THREE.Matrix4();
        lenses.planeMesh.getMatrixAt(0, matrix);
        const position = new THREE.Vector3().setFromMatrixPosition(matrix);
        expect(position.y).toBeCloseTo(3.2 - 0.03, 6);
        const normal = new THREE.Vector3(0, 0, 1).transformDirection(matrix);
        expect(normal.y).toBeCloseTo(-1, 6);
        // Wall lens faces into the room (+X).
        lenses.planeMesh.getMatrixAt(3, matrix);
        const wallNormal = new THREE.Vector3(0, 0, 1).transformDirection(matrix);
        expect(wallNormal.x).toBeCloseTo(1, 6);
        lenses.dispose();
        other.dispose();
    });

    it("colours lenses in linear HDR, dark when dead, flickering in sync with the pool", () => {
        const anchors = [enriched("lit"), enriched("dead", { dead: true, intensity: 0 }), enriched("faulty", { flicker: "pulse" })];
        const lenses = new FixtureLenses(anchors, [room(0, rect(0, 10, 0, 8))]);
        const linear = hexToLinearRGB(0xffd8a8);
        const radiance = lensRadiance(8, lensArea("strip"));
        expect(lenses.colorOf(0).r).toBeCloseTo(linear.r * radiance, 4);
        expect(lenses.colorOf(0).r).toBeGreaterThan(1);
        const dark = Math.fround(DEAD_LENS);
        expect(lenses.colorOf(1)).toEqual({ r: dark, g: dark, b: dark });
        expect(lenses.animatedCount).toBe(1);
        for (const t of [0.1, 0.9, 1.7]) {
            lenses.update(t);
            expect(lenses.colorOf(2).r).toBeCloseTo(Math.max(DEAD_LENS, linear.r * radiance * flickerFactor("pulse", t, 0.3)), 4);
        }
        anchors[0].powerScale = 0.25;
        lenses.refreshAll(2);
        expect(lenses.colorOf(0).r).toBeCloseTo(linear.r * radiance * 0.25, 4);
        expect(lensArea("highbay")).toBeCloseTo(Math.PI * 0.09, 10);
        expect(LENS_SHAPES.strip.width).toBe(1.3);
        lenses.dispose();
    });

    it("provides a warmup specimen with the shared lens material", () => {
        const specimen = createLensWarmupSpecimen();
        expect(specimen.isInstancedMesh).toBe(true);
        expect(specimen.count).toBe(2);
        expect(specimen.instanceColor).toBeTruthy();
        expect(specimen.material.name).toBe("v7-fixture-lens");
    });
});

describe("environment scene", () => {
    it("is lit by emission only and follows the theme", () => {
        const environment = createEnvironmentScene();
        expect(countSceneLights(environment.scene, {}).total).toBe(0);
        environment.setTheme(VISUAL_THEMES[8], 0x22ff88);
        const strips = environment.scene.children.find((mesh) => mesh.material.name === "v7-env-strips").material;
        expect(strips.color.r).toBeGreaterThan(strips.color.b); // 2 700 K is warm
        expect(strips.color.r).toBeGreaterThan(1); // HDR emission
        environment.dispose();
    });

    it("keeps no PMREM program alive between sector builds (D11)", () => {
        const generators = [];
        const createGenerator = () => {
            const generator = {
                disposed: 0,
                fromScene: (scene, sigma, near, far, options) => {
                    expect(options.size).toBe(128);
                    return new THREE.WebGLRenderTarget(4, 4);
                },
                dispose() {
                    this.disposed += 1;
                },
            };
            generators.push(generator);
            return generator;
        };
        const maps = new EnvironmentMaps({}, { size: 128, createGenerator });
        const released = [];
        maps.environment.scene.traverse((object) => {
            object.material?.addEventListener("dispose", () => released.push(object.material.name));
        });
        const first = maps.update(VISUAL_THEMES[0], 0x3fd0ff);
        expect(first.name).toBe("v7-environment");
        expect(generators).toHaveLength(1);
        expect(generators[0].disposed).toBe(1);
        expect(maps.generator).toBe(null);
        // Every emission material freed its program (walls, strips, beacons, accent).
        expect(new Set(released)).toEqual(new Set(["v7-env-walls", "v7-env-strips", "v7-env-emergency", "v7-env-accent"]));
        // Same theme: no rebuild; another theme: a fresh generator, released again.
        expect(maps.update(VISUAL_THEMES[0], 0x3fd0ff)).toBe(first);
        expect(generators).toHaveLength(1);
        maps.update(VISUAL_THEMES[8], 0x3fd0ff);
        expect(generators).toHaveLength(2);
        expect(generators[1].disposed).toBe(1);
        expect(maps.builds).toBe(2);
        maps.dispose();
        // releasePrograms: false keeps one generator for the session.
        const kept = new EnvironmentMaps({}, { size: 128, createGenerator, releasePrograms: false });
        kept.update(VISUAL_THEMES[0]);
        kept.update(VISUAL_THEMES[1]);
        expect(generators).toHaveLength(3);
        expect(generators[2].disposed).toBe(0);
        kept.dispose();
        expect(generators[2].disposed).toBe(1);
    });

    it("rebuilds the current map after a lost WebGL context (CORR-8)", () => {
        let built = 0;
        const createGenerator = () => ({
            fromScene: () => {
                built += 1;
                return new THREE.WebGLRenderTarget(4, 4);
            },
            dispose() {},
        });
        const maps = new EnvironmentMaps({}, { size: 128, createGenerator });
        // nothing to rebuild before the first update
        expect(maps.rebuild()).toBe(null);
        expect(built).toBe(0);
        const first = maps.update(VISUAL_THEMES[4], 0x3fd0ff);
        let disposed = 0;
        maps.target.addEventListener("dispose", () => {
            disposed += 1;
        });
        // the same theme normally reuses the map; rebuild() renders it again for that theme
        const second = maps.rebuild();
        expect(built).toBe(2);
        expect(second).not.toBe(first);
        expect(second.name).toBe("v7-environment");
        expect(disposed).toBe(1); // the target of the lost context is released
        expect(maps.update(VISUAL_THEMES[4], 0x3fd0ff)).toBe(second);
        expect(built).toBe(2);
        maps.dispose();

        // restoreLightingSession: the scene gets the rebuilt texture; without a session or a
        // renderer it does nothing
        expect(restoreLightingSession({})).toBe(false);
        expect(restoreLightingSession({ scene: new THREE.Scene(), renderer: {} })).toBe(false);
    });
});
