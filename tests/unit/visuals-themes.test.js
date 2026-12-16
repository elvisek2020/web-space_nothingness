import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { LAYERS, layerMask, setLayerRecursive } from "../../app/static/js/visuals/layers.js";
import {
    LIGHT_PROFILES,
    THEME_KEYS,
    resolveTheme,
    themeByKey,
    themeForLevel,
    themeForRoom,
} from "../../app/static/js/visuals/themes.js";

const ROOT = fileURLToPath(new URL("../../app/static/js/", import.meta.url));

// Modules marked [pure] in 04 §3.1 (importable from Vitest and module workers),
// the texture worker and the config modules the pure modules import.
const PURE_MODULES = [
    "visuals/photometry.js", "visuals/flicker.js", "visuals/themes.js", "visuals/anchor-content.js",
    "visuals/exposure.js", "visuals/layers.js", "visuals/room-light.js", "visuals/ambient-tracker.js",
    "visuals/textures/noise.js", "visuals/textures/fields.js", "visuals/textures/recipes.js",
    "visuals/textures/maps.js", "visuals/textures/texture-worker.js", "visuals/post/post-effects.js",
    "visuals/bake/occupancy.js", "visuals/bake/bake-core.js", "visuals/bake/bake-worker.js",
    "visuals/shell/uv-box.js", "visuals/dressing/mesh-data.js", "visuals/dressing/wall-runs.js",
    "visuals/dressing/kit-placer.js", "visuals/dressing/kit-library.js",
    "visuals/fx/ring-allocator.js", "visuals/fx/fx-atlas.js", "visuals/fx/fx-math.js", "visuals/fx/emitters.js",
    "visuals/view/springs.js", "visuals/audio/atmosphere.js",
    "config/visuals.js", "config/render-budget.js",
];

describe("visuals themes", () => {
    it("selects the theme by sector number or explicit key", () => {
        expect(themeForLevel({ number: 1 }).key).toBe("dock");
        expect(themeForLevel({ number: 9 }).key).toBe("reactor");
        expect(themeForLevel({ number: 10 }).key).toBe("dock");
        expect(themeForLevel(4).key).toBe("greenhouse");
        expect(themeForLevel({ number: 2, visualTheme: "lab" }).key).toBe("lab");
        expect(themeForLevel(null).key).toBe("dock");
        expect(themeByKey("missing")).toBeNull();
    });

    it("resolves room overrides, light profiles and tags without touching the base theme", () => {
        const base = themeForLevel(7);
        const hangar = resolveTheme({ number: 7 }, { kind: "hangar", tags: [], lightProfile: "normal" });
        expect(hangar.mainK).toBe(3000); // round 2 (was 2200 K: a flat orange hangar)
        expect(hangar.whiteK).toBe(base.whiteK); // the white point belongs to the sector
        expect(hangar.floorE).toBe(base.floorE);
        expect(hangar.roomOverrides).toBeUndefined();
        expect(base.mainK).toBe(4000);

        const flicker = themeForRoom(base, { kind: "storage", lightProfile: "flicker", tags: ["damaged", "vent"] });
        expect(flicker.profile).toBe("flicker");
        expect(flicker.faultyRatio).toBeCloseTo(1, 10);
        expect(flicker.emitters.sparks).toBeCloseTo(base.emitters.sparks * 2, 10);
        expect(flicker.emitters.steam).toBeCloseTo(base.emitters.steam * 2, 10);
        expect(base.emitters.steam).toBe(0.2);

        const plain = resolveTheme({ number: 3 });
        expect(plain.profile).toBe("normal");
        expect(plain.growLight).toBeNull();
        plain.fog.density = 1;
        expect(themeForLevel(3).fog.density).toBe(0.018);

        expect(resolveTheme(4, { kind: "greenhouse" }).growLight).toEqual({ color: 0xff4fd8, ratio: 0.3 }); // VIS-9
        expect(resolveTheme(4, { kind: "lab", lightProfile: "weird" }).profile).toBe("normal");
        expect(LIGHT_PROFILES).toEqual(["normal", "emergency", "dark", "flicker"]);
    });
});

describe("visuals layers", () => {
    it("sets layers recursively and builds masks", () => {
        const root = new THREE.Group();
        const child = new THREE.Mesh();
        const grandChild = new THREE.Object3D();
        child.add(grandChild);
        root.add(child);
        setLayerRecursive(root, LAYERS.VIEWMODEL);
        for (const object of [root, child, grandChild]) {
            expect(object.layers.mask).toBe(1 << LAYERS.VIEWMODEL);
        }
        expect(layerMask(LAYERS.WORLD, LAYERS.VFX)).toBe(0b11);
        const camera = new THREE.PerspectiveCamera();
        camera.layers.enable(LAYERS.VFX);
        expect(camera.layers.mask).toBe(layerMask(LAYERS.WORLD, LAYERS.VFX));
        expect(setLayerRecursive(null, 1)).toBeNull();
    });
});

describe("visuals pure modules", () => {
    it("import neither three nor the DOM and only use relative imports", () => {
        for (const file of PURE_MODULES) {
            const source = fs.readFileSync(path.join(ROOT, file), "utf8");
            const imports = [...source.matchAll(/^\s*(?:import|export)[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
            for (const specifier of imports) {
                expect(specifier.startsWith("./") || specifier.startsWith("../"), `${file}: ${specifier}`).toBe(true);
            }
            expect(/\b(document|window)\./.test(source), file).toBe(false);
            expect(/Math\.random\s*\(/.test(source), file).toBe(false);
            expect(/\bnew Function\b|\beval\s*\(/.test(source), file).toBe(false);
        }
    });
});
