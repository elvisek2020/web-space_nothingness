// [INT] Provider slots, stream installs and the sector systems (05 §3.4, §5.2).
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../../app/static/js/core/events.js";
import { NoiseBus } from "../../app/static/js/core/noise-bus.js";
import { installAi } from "../../app/static/js/ai/install.js";
import { GameLoop, SYSTEM_ORDER } from "../../app/static/js/game/loop.js";
import { applyStartView, createLevelSystems } from "../../app/static/js/game/level-runtime.js";
import { createProviders, installStreams, REQUIRED_SLOTS } from "../../app/static/js/game/providers.js";
import { configureProjectileRenderer } from "../../app/static/js/player.js";
import { emptyStats } from "../../app/static/js/progression.js";
import { installRender } from "../../app/static/js/render/install.js";
import { setMaterialOverrides } from "../../app/static/js/render/materials.js";
import { configurePipeline } from "../../app/static/js/render/pipeline.js";
import { installVisuals } from "../../app/static/js/render/visuals-install.js";
import { initializeVisuals, setEffectsBackend } from "../../app/static/js/visual-utils.js";
import { installWorld } from "../../app/static/js/world/install.js";

const SLOTS = [
    "world", "minimap", "enemies", "lighting", "flashlight", "lightPool",
    "prewarm", "postChain", "warmupSpecimens", "levelSystems", "contextRestoreHooks",
];

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("createProviders (empty slots, F2)", () => {
    it("has exactly the slots of 05 §3.4; the required ones throw until a stream fills them", () => {
        const providers = createProviders();
        expect(Object.keys(providers).sort()).toEqual([...SLOTS].sort());
        expect(REQUIRED_SLOTS).toEqual(["world", "enemies", "lighting", "lightPool", "prewarm", "postChain"]);
        REQUIRED_SLOTS.forEach((slot) => {
            expect(providers[slot].missing, slot).toBe(true);
            expect(() => providers[slot]({}), slot).toThrow(new RegExp(`"${slot}" was not installed`));
        });
        expect(providers.minimap({}, {})).toBeNull();
        expect(providers.flashlight({})).toBeNull();
        expect(providers.levelSystems).toEqual([]);
        expect(providers.contextRestoreHooks).toEqual([]);
    });

    it("registers INT's warmup specimens: every pickup kind, turret and escape module, without lights", () => {
        // The radial glow sprites draw on a <canvas>; Node has none, so a no-op 2D context stands in.
        const context = new Proxy({}, { get: () => () => ({ addColorStop() {} }), set: () => true });
        vi.stubGlobal("document", { createElement: () => ({ width: 0, height: 0, getContext: () => context }) });
        initializeVisuals({ capabilities: { getMaxAnisotropy: () => 1 } }, "low");
        const providers = createProviders();
        expect(providers.warmupSpecimens.map((factory) => factory.specimenName)).toEqual(["int-pickups", "int-systems"]);
        const [pickups, systems] = providers.warmupSpecimens.map((factory) => factory({}));
        expect(pickups.children).toHaveLength(7);
        expect(systems.getObjectByName("turret-head")).toBeTruthy();
        expect(systems.getObjectByName("escape-beacon")).toBeTruthy();
        let lights = 0;
        [pickups, systems].forEach((group) => group.traverse((object) => {
            if (object.isLight) lights += 1;
        }));
        expect(lights).toBe(0);
    });

    it("returns fresh arrays per call (no shared mutable state between contexts)", () => {
        const a = createProviders();
        const b = createProviders();
        expect(a.levelSystems).not.toBe(b.levelSystems);
        expect(a.warmupSpecimens).not.toBe(b.warmupSpecimens);
        expect(a.contextRestoreHooks).not.toBe(b.contextRestoreHooks);
    });
});

describe("installStreams", () => {
    it("the four stream installs fill every required slot (no flags since F2)", async () => {
        const ctx = { flags: { test: true }, bus: new EventBus(), providers: createProviders(), loop: null };
        const failed = await installStreams(ctx, [
            ["render", installRender],
            ["world", installWorld],
            ["ai", installAi],
            ["visuals", installVisuals],
        ]);
        expect(failed).toEqual([]);
        REQUIRED_SLOTS.forEach((slot) => expect(ctx.providers[slot].missing, slot).toBeUndefined());
        expect(ctx.providers.minimap).not.toBe(createProviders().minimap);
        const names = ctx.providers.warmupSpecimens.map((factory) => factory.specimenName).filter(Boolean);
        expect(names).toEqual(expect.arrayContaining(["int-pickups", "int-systems", "player", "world-v7", "ai-v7-enemies"]));
        configurePipeline(null);
        configureProjectileRenderer(null);
        setMaterialOverrides(null);
        setEffectsBackend(null);
    });

    it("contextRestoreHooks (C5): a stream registers through ??= and keeps the hook; the slot is copied per install", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const ctx = { providers: createProviders() };
        const hook = () => {};
        const failed = await installStreams(ctx, [
            ["visuals", (gameCtx) => {
                (gameCtx.providers.contextRestoreHooks ??= []).push(hook);
            }],
            ["broken", (gameCtx) => {
                gameCtx.providers.contextRestoreHooks.push(() => {});
                throw new Error("boom");
            }],
        ]);
        expect(failed).toEqual(["broken"]);
        expect(ctx.providers.contextRestoreHooks).toEqual([hook]);
        // a provider object of an older version without the slot still installs
        const legacy = { providers: { ...createProviders(), contextRestoreHooks: undefined } };
        await installStreams(legacy, [["noop", () => {}]]);
        expect(legacy.providers.contextRestoreHooks).toBeUndefined();
    });

    it("runs installers in order and keeps successful overrides", async () => {
        const ctx = { providers: createProviders() };
        const order = [];
        const world = () => ({});
        await installStreams(ctx, [
            ["a", async () => {
                await Promise.resolve();
                order.push("a");
            }],
            ["b", (gameCtx) => {
                order.push("b");
                gameCtx.providers.world = world;
                gameCtx.providers.levelSystems.push({ id: "x", order: 150, create: () => null });
            }],
        ]);
        expect(order).toEqual(["a", "b"]);
        expect(ctx.providers.world).toBe(world);
        expect(ctx.providers.levelSystems).toHaveLength(1);
    });

    it("rolls back a failing installer, so the other streams stay consistent", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const ctx = { providers: createProviders() };
        const missingEnemies = ctx.providers.enemies;
        const failed = await installStreams(ctx, [
            ["ai", async (gameCtx) => {
                gameCtx.providers.enemies = () => null;
                gameCtx.providers.warmupSpecimens.push(() => null);
                gameCtx.providers.contextRestoreHooks.push(() => null);
                await import("./does-not-exist-v7.js");
            }],
            ["visuals", (gameCtx) => {
                gameCtx.providers.flashlight = () => ({ dispose() {} });
            }],
        ]);
        expect(failed).toEqual(["ai"]);
        expect(ctx.providers.enemies).toBe(missingEnemies);
        expect(ctx.providers.warmupSpecimens).toHaveLength(2);
        expect(ctx.providers.contextRestoreHooks).toEqual([]);
        expect(ctx.providers.flashlight({})).toMatchObject({});
        expect(error).toHaveBeenCalledTimes(1);
    });
});

function levelContext(level, noise = new NoiseBus()) {
    const player = { hp: 100, maxHp: 100, camera: { position: { x: 0, z: 0 } }, update() {} };
    const ctx = {
        session: { gameRunning: true },
        flags: { test: true },
        level,
        player,
        noise,
        run: { sectorStats: emptyStats() },
        combo: { expire: () => false },
        hud: { setCombo() {}, setContextHint() {}, updateRadar() {} },
        audio: {},
        settings: { bindings: { interact: ["KeyE"], turret: ["KeyT"] } },
        tips: { take: () => null },
    };
    ctx.loop = new GameLoop(ctx);
    ctx.loop.setSystems(createLevelSystems(ctx));
    return { ctx, player };
}

describe("createLevelSystems with provider systems", () => {
    it("adds lighting, flashlight, minimap and extra systems by their order", () => {
        const calls = [];
        const system = (id, order, extra = {}) => ({ id, order, update: () => calls.push(id), dispose() {}, ...extra });
        const level = {
            builderUpdate: () => calls.push("level"),
            lighting: system("lighting", SYSTEM_ORDER.lighting),
            flashlight: system("flashlight", 260),
            minimap: system("minimap", SYSTEM_ORDER.minimap, { realFrameOnly: true }),
            extra: [system("worldTracking", SYSTEM_ORDER.worldTracking), { id: "noUpdate", dispose() {} }],
        };
        const { ctx } = levelContext(level);
        expect(ctx.loop.systems.map((item) => item.id)).toEqual([
            "player", "worldTracking", "level", "lighting", "flashlight", "enemies", "pickups", "barrels",
            "airlock", "oxygen", "survivors", "turret", "selfDestruct", "feedback", "hudRadar", "minimap",
        ]);
        ctx.loop.step(1 / 60, 1, false);
        expect(calls).toEqual(["worldTracking", "level", "lighting", "flashlight"]);
    });
});

describe("applyStartView (F2, replaces B's worldStartView factory)", () => {
    it("turns the player to the v7 start heading with a level pitch", () => {
        const camera = new THREE.PerspectiveCamera();
        camera.rotation.order = "YXZ";
        const player = {
            camera, yaw: 0, pitch: 0.4,
            face(yaw, pitch) {
                this.yaw = yaw;
                this.pitch = pitch;
                camera.rotation.set(pitch, yaw, 0, "YXZ");
            },
        };
        expect(applyStartView(player, { features: { playerStart: { x: 1, z: 2, yaw: Math.PI / 2 } } })).toBe(true);
        expect(player.yaw).toBeCloseTo(Math.PI / 2, 9);
        expect(player.pitch).toBe(0);
        expect(camera.rotation.y).toBeCloseTo(Math.PI / 2, 9);
    });

    it("leaves the view alone without a start heading", () => {
        const player = { yaw: 1.2, pitch: 0.1, camera: { rotation: { set() { throw new Error("no call"); } } } };
        expect(applyStartView(player, { features: null })).toBe(false);
        expect(applyStartView(player, {})).toBe(false);
        expect(player.yaw).toBe(1.2);
    });
});
