// [A] render/prewarm.js (01 §4.3, 05 §4.6): specimen root, culling switch, compile with
// the game's render target, order of the prewarm steps and the watchdog baseline.
// Runs in Node over a real THREE.Scene with a fake renderer (no WebGL).
import * as THREE from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { perf } from "../../app/static/js/core/perf.js";
import {
    buildWarmupRoot,
    collectTextures,
    compileForTarget,
    disableCulling,
    ensureSessionWarm,
    placeInFrontOf,
    prewarm,
    sceneRenderTarget,
    sessionWarmState,
    stripLights,
} from "../../app/static/js/render/prewarm.js";

let programId = 1000;

function fakeRenderer({ compileDelayMs = 0 } = {}) {
    const renderer = {
        info: { programs: [{ id: (programId += 1) }, { id: (programId += 1) }] },
        shadowMap: { enabled: true, needsUpdate: false },
        bound: null,
        compileCalls: [],
        initTexture: vi.fn(),
        getRenderTarget() {
            return this.bound;
        },
        setRenderTarget(target) {
            this.bound = target;
        },
        compileAsync(object, camera, targetScene) {
            this.compileCalls.push({ object, camera, targetScene, target: this.bound });
            // compileAsync creates the programs synchronously (compile()).
            this.info.programs.push({ id: (programId += 1), name: "", cacheKey: "physical,x" });
            return new Promise((resolve) => setTimeout(resolve, compileDelayMs));
        },
    };
    return renderer;
}

function fakeContext({ composer = true, specimens = [] } = {}) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 100);
    camera.position.set(1, 1.6, 2);
    scene.add(camera);
    const renderer = fakeRenderer();
    const readBuffer = { isWebGLRenderTarget: true, name: "readBuffer" };
    const frames = [];
    const rendering = {
        quality: "high",
        composer: composer ? { readBuffer } : null,
        sceneRenderTarget: () => (composer ? readBuffer : null),
        render: vi.fn(() => {
            // State of the scene while the frame renders.
            const root = scene.getObjectByName("prewarm-specimens");
            let culled = 0;
            scene.traverse((object) => {
                if (object.frustumCulled) culled += 1;
            });
            frames.push({
                culled,
                rootVisible: root?.visible ?? null,
                shadowNeedsUpdate: renderer.shadowMap.needsUpdate,
                bound: renderer.bound,
            });
            renderer.shadowMap.needsUpdate = false;
        }),
    };
    const spot = new THREE.SpotLight();
    spot.castShadow = true;
    return {
        ctx: {
            renderer,
            rendering,
            scene,
            camera,
            lights: { getSpot: (index) => (index === 0 ? spot : null) },
            providers: { warmupSpecimens: specimens },
            level: null,
        },
        frames,
        readBuffer,
        spot,
    };
}

beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback) => setTimeout(callback, 0));
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("buildWarmupRoot", () => {
    it("collects objects, arrays and nulls, skips a throwing factory and strips lights", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const box = () => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        const withLight = () => {
            const group = new THREE.Group();
            group.add(box(), new THREE.PointLight());
            return group;
        };
        const broken = () => {
            throw new Error("boom");
        };
        broken.specimenName = "broken-stream";
        const { root, failed, strippedLights } = buildWarmupRoot({}, [
            box, () => [box(), box()], () => null, broken, withLight, () => "not an object",
        ]);
        expect(root.name).toBe("prewarm-specimens");
        expect(root.children).toHaveLength(4);
        expect(failed).toEqual(["broken-stream"]);
        expect(strippedLights).toBe(1);
        let lights = 0;
        root.traverse((object) => {
            if (object.isLight) lights += 1;
        });
        expect(lights).toBe(0);
        expect(warn).toHaveBeenCalled();
    });

    it("stripLights leaves the root itself alone", () => {
        const light = new THREE.PointLight();
        light.add(new THREE.SpotLight());
        expect(stripLights(light)).toBe(1);
        expect(light.children).toHaveLength(0);
    });
});

describe("disableCulling", () => {
    it("turns culling off, shows objects, room groups and empty instanced meshes, then restores", () => {
        const scene = new THREE.Scene();
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        const keptOff = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        keptOff.frustumCulled = false;
        const hidden = new THREE.Group();
        hidden.visible = false;
        const room = new THREE.Group();
        room.visible = false;
        const instanced = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 4);
        instanced.count = 0;
        const light = new THREE.PointLight();
        light.visible = false;
        scene.add(mesh, keptOff, hidden, room, instanced, light);
        const restoreVisibility = vi.fn();
        const world = { roomGroups: new Map([["r1", room]]), visibility: { showAll: vi.fn(() => restoreVisibility) } };

        const restore = disableCulling(scene, { show: [hidden, light], world });
        expect(mesh.frustumCulled).toBe(false);
        expect(instanced.frustumCulled).toBe(false);
        expect(hidden.visible).toBe(true);
        expect(room.visible).toBe(true);
        expect(instanced.count).toBe(1);
        expect(light.visible).toBe(false); // lights never change (constant light set)
        expect(world.visibility.showAll).toHaveBeenCalledTimes(1);

        restore();
        expect(mesh.frustumCulled).toBe(true);
        expect(keptOff.frustumCulled).toBe(false);
        expect(hidden.visible).toBe(false);
        expect(room.visible).toBe(false);
        expect(instanced.count).toBe(0);
        expect(restoreVisibility).toHaveBeenCalledTimes(1);
    });

    it("shows the roots culled by room (ctx.visibility, A5) for the upload frame", () => {
        const scene = new THREE.Scene();
        const culled = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        culled.visible = false;
        scene.add(culled);
        const restoreHooks = vi.fn(() => {
            culled.visible = false;
        });
        const hooks = {
            showAll: vi.fn(() => {
                culled.visible = true;
                return restoreHooks;
            }),
        };
        const restore = disableCulling(scene, { hooks });
        expect(hooks.showAll).toHaveBeenCalledTimes(1);
        expect(culled.visible).toBe(true);
        // Revealed before the traversal: its frustum culling is off for the upload frame too.
        expect(culled.frustumCulled).toBe(false);
        restore();
        expect(restoreHooks).toHaveBeenCalledTimes(1);
        expect(culled.visible).toBe(false);
        expect(culled.frustumCulled).toBe(true);
        // A failing hook never breaks the prewarm.
        const broken = { showAll: () => { throw new Error("boom"); } };
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        expect(() => disableCulling(scene, { hooks: broken })()).not.toThrow();
        warn.mockRestore();
    });

    it("uses setEnabled of B's room visibility when it has no showAll (only once it hid rooms)", () => {
        const scene = new THREE.Scene();
        const visibility = (enabled, frames) => ({
            setEnabled: vi.fn(),
            stats: vi.fn(() => ({ enabled, frames })),
        });
        const active = visibility(true, 3);
        const restore = disableCulling(scene, { world: { visibility: active } });
        expect(active.setEnabled.mock.calls).toEqual([[false]]);
        restore();
        expect(active.setEnabled.mock.calls).toEqual([[false], [true]]);

        // Switched off (debug) or not updated yet (every zone still visible): left alone.
        [visibility(false, 3), visibility(true, 0)].forEach((idle) => {
            disableCulling(scene, { world: { visibility: idle } })();
            expect(idle.setEnabled).not.toHaveBeenCalled();
        });
    });
});

describe("helpers", () => {
    it("compileForTarget binds the target only for the synchronous compile", async () => {
        const renderer = fakeRenderer({ compileDelayMs: 5 });
        const previous = { name: "previous" };
        const target = { name: "target" };
        renderer.bound = previous;
        const pending = compileForTarget(renderer, new THREE.Group(), new THREE.Camera(), new THREE.Scene(), target);
        expect(renderer.compileCalls[0].target).toBe(target);
        expect(renderer.bound).toBe(previous); // restored before the promise resolves
        await pending;
    });

    it("sceneRenderTarget prefers the pipeline method, else the composer read buffer", () => {
        const target = {};
        expect(sceneRenderTarget({ sceneRenderTarget: () => target })).toBe(target);
        expect(sceneRenderTarget({ composer: { readBuffer: target } })).toBe(target);
        expect(sceneRenderTarget({ composer: null })).toBeNull();
    });

    it("placeInFrontOf puts the object on the view axis", () => {
        const camera = new THREE.PerspectiveCamera();
        camera.position.set(2, 1, 5);
        const object = new THREE.Object3D();
        placeInFrontOf(object, camera, 3);
        expect(object.position.x).toBeCloseTo(2);
        expect(object.position.y).toBeCloseTo(1);
        expect(object.position.z).toBeCloseTo(2);
    });

    it("collectTextures finds material maps and shader uniforms", () => {
        const map = new THREE.Texture();
        const normalMap = new THREE.Texture();
        const uniformMap = new THREE.Texture();
        const root = new THREE.Group();
        root.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ map, normalMap })));
        root.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.ShaderMaterial({ uniforms: { tMap: { value: uniformMap } } })));
        expect([...collectTextures(root)]).toEqual(expect.arrayContaining([map, normalMap, uniformMap]));
    });
});

describe("prewarm", () => {
    it("runs the steps of 01 §4.3 in order and sets the watchdog baseline", async () => {
        const specimen = () => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
        const { ctx, frames, readBuffer } = fakeContext({ specimens: [specimen, specimen] });
        const levelMesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
        ctx.scene.add(levelMesh);
        const ready = vi.fn();
        const level = { lighting: { ready: Promise.resolve().then(ready) }, world: null };
        const progress = [];

        const report = await prewarm(ctx, level, (ratio) => progress.push(ratio));

        // Session warm: specimen root compiled with the composer target, then the sector (the scene).
        const root = ctx.scene.getObjectByName("prewarm-specimens");
        expect(root.parent).toBe(ctx.scene);
        expect(root.children).toHaveLength(2);
        expect(ctx.renderer.compileCalls.map((call) => call.object)).toEqual([root, ctx.scene]);
        ctx.renderer.compileCalls.forEach((call) => {
            expect(call.target).toBe(readBuffer);
            expect(call.targetScene).toBe(ctx.scene);
        });
        expect(ready).toHaveBeenCalled();
        // Frame 1: culling off, specimens visible, shadows redrawn; frame 2: normal.
        expect(frames).toHaveLength(2);
        expect(frames[0]).toMatchObject({ culled: 0, rootVisible: true, shadowNeedsUpdate: true, bound: null });
        expect(frames[1].culled).toBeGreaterThan(0);
        expect(frames[1]).toMatchObject({ rootVisible: false, shadowNeedsUpdate: true });
        expect(root.visible).toBe(false);
        expect(levelMesh.frustumCulled).toBe(true);
        expect(perf.programsBaseline).toBe(ctx.renderer.info.programs.length);
        expect(report).toMatchObject({
            programsBefore: 2,
            programsAfter: ctx.renderer.info.programs.length,
            specimens: 2,
            postPasses: true,
            shadows: true,
        });
        expect(report.session.failedSpecimens).toEqual([]);
        expect(progress.at(-1)).toBe(1);
        expect([...progress].sort((a, b) => a - b)).toEqual(progress);
        expect(sessionWarmState(ctx)).toMatchObject({ done: true, root });
    });

    it("warms the session once; later sectors only compile the scene", async () => {
        const factory = vi.fn(() => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
        const { ctx } = fakeContext({ composer: false, specimens: [factory] });
        const first = ensureSessionWarm(ctx);
        expect(ensureSessionWarm(ctx)).toBe(first);
        await prewarm(ctx, null);
        await prewarm(ctx, null);
        expect(factory).toHaveBeenCalledTimes(1);
        expect(ctx.scene.children.filter((child) => child.name === "prewarm-specimens")).toHaveLength(1);
        // Lean pipeline: compiled for the canvas (no target bound).
        ctx.renderer.compileCalls.forEach((call) => expect(call.target).toBeNull());
        expect(ctx.renderer.compileCalls).toHaveLength(3);
    });

    it("reports a missing renderer instead of hanging", async () => {
        await expect(prewarm({ scene: new THREE.Scene() }, null)).rejects.toThrow(/renderer/);
        await expect(ensureSessionWarm({ providers: {} })).rejects.toThrow(/renderer/);
    });
});
