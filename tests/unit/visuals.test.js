import * as THREE from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOOK, LOOK_TEST_OVERRIDES } from "../../app/static/js/config.js";
import { TextureLibrary } from "../../app/static/js/textures.js";
import { disposeObject3D } from "../../app/static/js/visual-utils.js";
import {
    cookieProfile,
    generateCookie,
    generateMacroNoise,
    generateRadialSprite,
    fillRgba,
} from "../../app/static/js/visuals/textures/maps.js";
import { PRIMARY_RECIPES, RECIPES, recipeSizes } from "../../app/static/js/visuals/textures/recipes.js";
import {
    RECIPE_FALLBACKS,
    TextureLibrary as TextureLibraryV2,
    prefetchOrder,
    resolveRecipe,
} from "../../app/static/js/visuals/textures/texture-library.js";
import { handleTextureJob } from "../../app/static/js/visuals/textures/texture-worker.js";

function fakeCanvasContext() {
    const context = {};
    [
        "fillRect", "strokeRect", "beginPath", "moveTo", "lineTo", "stroke", "arc",
        "fill", "save", "translate", "rotate", "restore", "fillText", "closePath",
    ].forEach((name) => {
        context[name] = () => {};
    });
    context.createRadialGradient = () => ({ addColorStop() {} });
    return context;
}

describe("procedural visual resources (radial sprites, disposal)", () => {
    beforeEach(() => {
        globalThis.document = {
            createElement: () => ({
                width: 0,
                height: 0,
                getContext: () => fakeCanvasContext(),
            }),
        };
    });

    afterEach(() => {
        delete globalThis.document;
    });

    it("caches the radial sprites and has no line-drawn panel textures any more (F2)", () => {
        const library = new TextureLibrary({
            capabilities: { getMaxAnisotropy: () => 16 },
        }, "low");
        const first = library.getRadialSprite("glow");
        const second = library.getRadialSprite("glow");
        expect(first).toBe(second);
        expect(library.getRadialSprite("smoke")).not.toBe(first);
        expect(first.colorSpace).toBe(THREE.SRGBColorSpace);
        expect(library.base.size).toBe(2);
        expect(library.getMaps).toBeUndefined();

        library.dispose();
        expect(library.base.size).toBe(0);
    });

    it("disposes owned geometry and material but preserves shared resources", () => {
        const root = new THREE.Group();
        const geometry = new THREE.BoxGeometry();
        const material = new THREE.MeshStandardMaterial();
        const geometryDispose = vi.spyOn(geometry, "dispose");
        const materialDispose = vi.spyOn(material, "dispose");
        root.add(new THREE.Mesh(geometry, material));
        disposeObject3D(root);
        expect(geometryDispose).toHaveBeenCalledOnce();
        expect(materialDispose).toHaveBeenCalledOnce();

        const sharedRoot = new THREE.Group();
        const sharedGeometry = new THREE.BoxGeometry();
        const sharedMaterial = new THREE.MeshStandardMaterial();
        sharedGeometry.userData.sharedVisual = true;
        sharedMaterial.userData.sharedVisual = true;
        const sharedGeometryDispose = vi.spyOn(sharedGeometry, "dispose");
        const sharedMaterialDispose = vi.spyOn(sharedMaterial, "dispose");
        sharedRoot.add(new THREE.Mesh(sharedGeometry, sharedMaterial));
        disposeObject3D(sharedRoot);
        expect(sharedGeometryDispose).not.toHaveBeenCalled();
        expect(sharedMaterialDispose).not.toHaveBeenCalled();
    });
});

const TEST_PROFILE = { ...LOOK.high, ...LOOK_TEST_OVERRIDES, anisotropy: 8 };
const fakeRenderer = (max = 4) => ({ capabilities: { getMaxAnisotropy: () => max }, initTexture: vi.fn() });

/** Worker stand-in: runs the real worker handler asynchronously (or fails). */
class FakeWorker {
    constructor({ fail = false } = {}) {
        this.fail = fail;
        this.posted = [];
        this.terminated = false;
    }

    postMessage(job) {
        this.posted.push(job);
        queueMicrotask(() => {
            if (this.terminated) return;
            if (this.fail) {
                this.onerror?.({ message: "module failed to load", preventDefault() {} });
                return;
            }
            const { message } = handleTextureJob(job);
            this.onmessage?.({ data: message });
        });
    }

    terminate() {
        this.terminated = true;
    }
}

async function settle(library) {
    for (let i = 0; i < 50 && !library.isReady; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await library.ready;
}

describe("TextureLibrary v2 (04 §7.2)", () => {
    it("generates sets synchronously in test mode with the right sizes and colour spaces", () => {
        const library = new TextureLibraryV2(fakeRenderer(4), TEST_PROFILE, { test: true });
        const set = library.getSet("floorPlate");
        expect(library.getSet("floorPlate")).toBe(set);
        expect(set.albedo).toBeInstanceOf(THREE.DataTexture);
        expect(set.albedo.image.width).toBe(128);
        expect(set.albedo.image.data).toBeInstanceOf(Uint8ClampedArray);
        expect(set.albedo.image.data.length).toBe(128 * 128 * 4);
        expect(set.orm.image.width).toBe(recipeSizes("floorPlate", TEST_PROFILE).ormSize);
        expect(set.albedo.colorSpace).toBe(THREE.SRGBColorSpace);
        expect(set.normal.colorSpace).toBe(THREE.NoColorSpace);
        expect(set.orm.colorSpace).toBe(THREE.NoColorSpace);
        for (const texture of Object.values(set)) {
            expect(texture.wrapS).toBe(THREE.RepeatWrapping);
            expect(texture.generateMipmaps).toBe(true);
            expect(texture.minFilter).toBe(THREE.LinearMipmapLinearFilter);
            expect(texture.magFilter).toBe(THREE.LinearFilter);
            expect(texture.flipY).toBe(false);
            expect(texture.anisotropy).toBe(4); // min(profile 8, renderer 4)
        }
        expect(library.getSet("hazardPaint").albedo.image.width).toBe(64); // secondary set
        const organic = library.getSet("organic");
        expect(organic.emissive.image.width).toBe(32); // organicGlands at half resolution
        expect(organic.emissive.image.data.length).toBe(32 * 32 * 4);
        expect(library.getTiledSet("organic", 2).emissive.source).toBe(organic.emissive.source);
        expect(library.isReady).toBe(true);
        expect(library.getStats()).toMatchObject({ textureSets: 3, pending: 0, workers: 0, mainThreadSets: 3 });
        library.dispose();
    });

    it("resolves planned but unimplemented sets to fallbacks and orders primary sets first", () => {
        expect(resolveRecipe("hullPanel")).toBe("hullPanel");
        for (const [name, fallback] of Object.entries(RECIPE_FALLBACKS)) {
            expect(resolveRecipe(name)).toBe(RECIPES[name] ? name : fallback);
        }
        expect(() => resolveRecipe("bogus")).toThrow(RangeError);
        const order = prefetchOrder();
        expect(order.slice(0, PRIMARY_RECIPES.length)).toEqual([...PRIMARY_RECIPES]);
        expect(new Set(order).size).toBe(order.length);
        order.forEach((name) => expect(RECIPES[name]).toBeDefined());
    });

    it("tiles sets with clones that share the source", () => {
        const library = new TextureLibraryV2(null, TEST_PROFILE, { test: true });
        const tiled = library.getTiledSet("hullPanel", 0.5);
        expect(library.getTiledSet("hullPanel", 0.5)).toBe(tiled);
        expect(tiled.albedo.repeat.toArray()).toEqual([0.5, 0.5]);
        expect(tiled.albedo.source).toBe(library.getSet("hullPanel").albedo.source);
        const wide = library.getTiledSet("hullPanel", 3, 2);
        expect(wide.albedo.repeat.toArray()).toEqual([3, 2]);
        expect(wide.orm.source).toBe(library.getSet("hullPanel").orm.source);
        // F2: the legacy getMaps/release adapter of textures.js is gone.
        expect(library.getMaps).toBeUndefined();
        library.dispose();
    });

    it("keeps getRadialSprite cached and builds cookie, macro noise and flat maps", () => {
        const library = new TextureLibraryV2(null, TEST_PROFILE, { test: true });
        expect(library.getRadialSprite("glow")).toBe(library.getRadialSprite("glow"));
        expect(library.getRadialSprite("smoke")).not.toBe(library.getRadialSprite("glow"));
        const cookie = library.getCookie();
        expect(cookie.image.width).toBe(256);
        // sRGB bytes (round 2): the GPU decodes them, so the dim spill does not band.
        expect(cookie.colorSpace).toBe(THREE.SRGBColorSpace);
        expect(cookie.wrapS).toBe(THREE.ClampToEdgeWrapping);
        const macro = library.getMacroNoise();
        expect(macro.format).toBe(THREE.RedFormat);
        expect(macro.image.data.length).toBe(256 * 256);
        expect(macro.wrapS).toBe(THREE.RepeatWrapping);
        expect(library.getFlat(0xffffff).image.data[0]).toBe(255);
        const renderer = fakeRenderer();
        library.getSet("darkMetal");
        expect(library.initAll(renderer)).toBe(3 + library.base.size);
        expect(renderer.initTexture).toHaveBeenCalled();
        library.dispose();
    });

    it("shows a flat placeholder until a worker delivers the set, then swaps the data", async () => {
        const workers = [];
        const library = new TextureLibraryV2(null, TEST_PROFILE, {
            workers: 2,
            workerFactory: () => {
                const worker = new FakeWorker();
                workers.push(worker);
                return worker;
            },
        });
        const set = library.getSet("ceilingPanel");
        const tiled = library.getTiledSet("ceilingPanel", 0.5);
        const versionBefore = tiled.albedo.version;
        expect(library.isReady).toBe(false);
        expect(set.albedo.image.width).toBe(128);
        const placeholder = set.albedo.image.data;
        expect(placeholder.length).toBe(128 * 128 * 4);
        expect(placeholder[0]).toBe(placeholder[4 * 77]); // flat
        library.prefetch();
        expect(workers).toHaveLength(2);
        expect(workers[0].posted[0].recipe).toBe("ceilingPanel");
        await settle(library);
        expect(set.albedo.image.data).not.toBe(placeholder);
        expect(set.albedo.image.width).toBe(128);
        expect(tiled.albedo.version).toBeGreaterThan(versionBefore);
        const stats = library.getStats();
        expect(stats.textureSets).toBe(prefetchOrder().length);
        expect(stats.workerSets).toBe(prefetchOrder().length);
        expect(stats.mainThreadSets).toBe(0);
        library.dispose();
        expect(workers.every((worker) => worker.terminated)).toBe(true);
    });

    it("falls back to the main thread when a worker fails", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const library = new TextureLibraryV2(null, TEST_PROFILE, {
            workers: 1,
            workerFactory: () => new FakeWorker({ fail: true }),
        });
        library.prefetch();
        await settle(library);
        const stats = library.getStats();
        expect(stats.workerFailures).toBe(1);
        expect(stats.textureSets).toBe(prefetchOrder().length);
        expect(stats.mainThreadSets).toBe(prefetchOrder().length);
        expect(library.getSet("hullPanel").albedo.image.data[3]).toBe(255);
        warn.mockRestore();
        library.dispose();
    });

    it("lists the textures with data for the prewarm upload (forEachTexture, D11)", async () => {
        const library = new TextureLibraryV2(null, TEST_PROFILE, { test: true });
        const set = library.getSet("hullPanel");
        const tiled = library.getTiledSet("hullPanel", 2, 2);
        const cookie = library.getCookie();
        const seen = new Set();
        const count = library.forEachTexture((texture) => seen.add(texture));
        expect(count).toBe(seen.size);
        [set.albedo, set.normal, set.orm, tiled.albedo, tiled.orm, cookie].forEach((texture) => expect(seen.has(texture)).toBe(true));
        library.dispose();
        // A set still in a worker is skipped (uploading it now would upload the placeholder too).
        const pending = new TextureLibraryV2(null, TEST_PROFILE, { workers: 1, workerFactory: () => ({ postMessage() {}, terminate() {} }) });
        const waiting = pending.getSet("darkMetal");
        const flat = pending.getFlat(0x123456);
        const listed = [];
        pending.forEachTexture((texture) => listed.push(texture));
        expect(listed).toEqual([flat]);
        expect(listed).not.toContain(waiting.albedo);
        pending.dispose();
    });

    // PERF-5: the CPU copy of a map is dropped right after three.js uploaded it
    // (Texture.onUpdate); a lost context regenerates the released sets.
    describe("CPU data release after upload (PERF-5)", () => {
        /** What WebGLTextures.uploadTexture does for the library: reads the data, calls onUpdate. */
        const upload = (texture) => {
            const data = texture.source.dataReady ? texture.image.data : null;
            texture.onUpdate?.(texture);
            return data;
        };

        it("keeps the data without enableCpuRelease()", () => {
            const library = new TextureLibraryV2(null, TEST_PROFILE, { test: true });
            const set = library.getSet("hullPanel");
            expect(library.cpuReleaseEnabled).toBe(false);
            expect(ArrayBuffer.isView(upload(set.albedo))).toBe(true);
            expect(ArrayBuffer.isView(set.albedo.image.data)).toBe(true);
            expect(library.getStats()).toMatchObject({ cpuRelease: false, releasedMaps: 0 });
            expect(library.cpuBytes()).toBeGreaterThan(0);
            library.dispose();
        });

        it("frees a ready map after its upload and uploads nothing on later version bumps", () => {
            const library = new TextureLibraryV2(null, TEST_PROFILE, { test: true });
            library.enableCpuRelease();
            const set = library.getSet("hullPanel");
            const bytes = library.cpuBytes();
            expect(bytes).toBe(set.albedo.image.data.byteLength + set.normal.image.data.byteLength + set.orm.image.data.byteLength);
            expect(bytes).toBeGreaterThanOrEqual(128 * 128 * 4 * 2);
            expect(ArrayBuffer.isView(upload(set.albedo))).toBe(true);
            expect(set.albedo.image.data).toBeNull();
            expect(set.albedo.image.width).toBe(128); // the size stays for texStorage2D
            expect(set.albedo.source.dataReady).toBe(false);
            expect(ArrayBuffer.isView(set.normal.image.data)).toBe(true); // not uploaded yet
            // A clone made later shares the Source: its upload reads no data and frees nothing twice.
            const tiled = library.getTiledSet("hullPanel", 2, 2);
            expect(tiled.albedo.source).toBe(set.albedo.source);
            expect(upload(tiled.albedo)).toBeNull();
            upload(tiled.normal); // a clone may be the one that uploads the Source
            expect(set.normal.image.data).toBeNull();
            upload(set.orm);
            const stats = library.getStats();
            expect(stats.releasedMaps).toBe(3);
            expect(stats.releasedBytes).toBe(bytes);
            expect(library.cpuBytes()).toBe(0);
            // Base maps (cookie, macro noise, sprites) are small and keep their data.
            const cookie = library.getCookie();
            upload(cookie);
            expect(ArrayBuffer.isView(cookie.image.data)).toBe(true);
            library.dispose();
        });

        it("drops only the placeholder fill while the set is still in a worker", async () => {
            const library = new TextureLibraryV2(null, TEST_PROFILE, { workers: 1, workerFactory: () => new FakeWorker() });
            library.enableCpuRelease();
            const set = library.getSet("ceilingPanel");
            const placeholder = upload(set.albedo);
            expect(placeholder[0]).toBe(placeholder[4 * 77]); // flat fill
            expect(set.albedo.source.dataReady).toBe(true);
            expect(library.getStats().releasedMaps).toBe(0);
            // The lazy image fills again when the renderer asks before the data arrives.
            expect(set.albedo.image.data).not.toBe(placeholder);
            await settle(library);
            const real = upload(set.albedo);
            expect(ArrayBuffer.isView(real)).toBe(true);
            expect(set.albedo.image.data).toBeNull();
            expect(library.getStats().releasedMaps).toBe(1);
            library.dispose();
        });

        it("restoreCpuData() regenerates the released sets with the same content and uploads again", async () => {
            const library = new TextureLibraryV2(null, TEST_PROFILE, { workers: 1, workerFactory: () => new FakeWorker() });
            library.enableCpuRelease();
            const set = library.getSet("hullPanel");
            const kept = library.getSet("darkMetal");
            await settle(library);
            const original = Uint8Array.from(set.albedo.image.data);
            Object.values(set).forEach(upload);
            expect(library.cpuBytes()).toBe(kept.albedo.image.data.byteLength * 2 + kept.orm.image.data.byteLength);
            const keptData = kept.albedo.image.data;
            const version = set.albedo.version;
            const restoring = library.restoreCpuData();
            expect(library.isReady).toBe(false);
            await expect(restoring).resolves.toBe(1); // only the released set
            expect(library.isReady).toBe(true);
            expect(set.albedo.source.dataReady).toBe(true);
            expect(set.albedo.version).toBeGreaterThan(version); // re-upload requested
            expect(Array.from(set.albedo.image.data.slice(0, 256))).toEqual(Array.from(original.slice(0, 256)));
            expect(kept.albedo.image.data).toBe(keptData);
            // The upload after the restore frees the data again.
            upload(set.albedo);
            expect(set.albedo.image.data).toBeNull();
            expect(library.getStats().restores).toBe(1);
            await expect(library.restoreCpuData()).resolves.toBe(1);
            library.dispose();
            await expect(library.restoreCpuData()).resolves.toBe(0);
        });
    });

    it("never hangs ready when disposed while pending", async () => {
        const library = new TextureLibraryV2(null, TEST_PROFILE, { workers: 1, workerFactory: () => null });
        library.getSet("hullPanel");
        const ready = library.ready;
        library.dispose();
        await expect(ready).resolves.toBeUndefined();
    });
});

describe("procedural maps (cookie, macro noise, sprites)", () => {
    it("follows a monotonic reflector profile without a hard ring (04 §5.6, VIS-5)", () => {
        // Round 2: a hot core with a wide spill (was a nearly flat disk: 0.88 at r 0.45, 0.5 at 0.8).
        expect(cookieProfile(0)).toBe(1);
        expect(cookieProfile(0.1)).toBe(1);
        expect(cookieProfile(0.3)).toBeCloseTo(0.4, 6);
        expect(cookieProfile(0.45)).toBeCloseTo(0.17, 6);
        expect(cookieProfile(0.8)).toBeCloseTo(0.05, 6);
        expect(cookieProfile(0.6)).toBeGreaterThan(0.05); // spill
        expect(cookieProfile(0.6)).toBeLessThan(0.12);
        for (let r = 0; r < 1; r += 0.01) expect(cookieProfile(r + 0.01)).toBeLessThanOrEqual(cookieProfile(r) + 1e-9);
        expect(cookieProfile(1)).toBe(0);
        expect(cookieProfile(1.4)).toBe(0);
        const N = 64;
        const cookie = generateCookie(N);
        const at = (x, y) => cookie[(y * N + x) * 4];
        expect(at(N / 2, N / 2)).toBeGreaterThan(220);
        expect(at(0, 0)).toBe(0);
        expect(at(N / 2, N / 2)).toBeGreaterThan(at(Math.round(N / 2 + 0.5 * N / 2), N / 2));
        // The spill at 60 % of the radius is stored sRGB encoded: ≈ 8 % linear ≈ 80 / 255.
        const spill = at(Math.round(N / 2 + 0.6 * N / 2), N / 2);
        expect(spill).toBeGreaterThan(50);
        expect(spill).toBeLessThan(120);
        expect(cookie[3]).toBe(255);
        expect(generateCookie(N)).toEqual(cookie);
    });

    it("builds tileable full-range macro noise and radial sprites", () => {
        const noise = generateMacroNoise(64);
        expect(noise).toBeInstanceOf(Uint8Array);
        expect(Math.min(...noise)).toBe(0);
        expect(Math.max(...noise)).toBe(255);
        expect(generateMacroNoise(64)).toEqual(noise);
        const glow = generateRadialSprite("glow", 32);
        expect(glow[(16 * 32 + 16) * 4 + 3]).toBeGreaterThan(200);
        expect(glow[3]).toBe(0);
        const flat = fillRgba(4, 1, 2, 3, 4);
        expect(Array.from(flat.slice(0, 8))).toEqual([1, 2, 3, 4, 1, 2, 3, 4]);
    });
});
