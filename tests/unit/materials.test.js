// [D] v7 materials (04 §7.1, §12, §13, §20.1; 05 §4.5): shared per key,
// sharedVisual, one program key for all baked surfaces, creature variants for
// the hit/burn swap, legacy fallback through setMaterialOverrides.
import * as THREE from "three";
import {
    applyViewmodelLighting,
    VIEWMODEL_PROGRAM_KEY,
    viewmodelLightsChunk,
} from "../../app/static/js/visuals/view/viewmodel-lighting.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENEMY_TYPES } from "../../app/static/js/config.js";
import {
    applyBakedPatch,
    BAKED_ATTRIBUTE,
    BAKED_DEFAULT_IRRADIANCE,
    BAKED_PROGRAM_KEY,
    ensureBakedAttribute,
    patchBakedShader,
} from "../../app/static/js/visuals/bake/baked-material.js";
import {
    applyGlassPatch,
    createMaterialsV7,
    CREATURE_LOOK,
    desaturated,
    GLASS_LOOK,
    GLASS_PROGRAM_KEY,
    SURFACE_SPECS,
    surfaceBand,
    surfaceKey,
} from "../../app/static/js/render/materials-v7.js";
import {
    getMaterialOverrides,
    propMaterial,
    setMaterialOverrides,
    SURFACE_KINDS,
    surfaceMaterial,
    creatureMaterials as creatureMaterialsFacade,
} from "../../app/static/js/render/materials.js";

function createMaterials({ quality = "high" } = {}) {
    return createMaterialsV7({ quality: () => quality, test: () => true });
}

afterEach(() => {
    setMaterialOverrides(null);
});

describe("v7 surface materials", () => {
    it("shares one material per kind, band and room kind", () => {
        const materials = createMaterials();
        const floor = materials.surfaceMaterial("floor");
        expect(materials.surfaceMaterial("floor", { accent: 0x39ffc8 })).toBe(floor);
        expect(materials.surfaceMaterial("floor", { roomKind: "lab" })).not.toBe(floor);
        expect(materials.surfaceMaterial("wall")).toBe(materials.surfaceMaterial("wall", { tags: ["band:mid"] }));
        expect(materials.surfaceMaterial("wall", { tags: ["band:lower"] }))
            .not.toBe(materials.surfaceMaterial("wall", { tags: ["band:upper"] }));
        expect(floor.userData.sharedVisual).toBe(true);
        expect(floor.name).toBe("v7-surface:floor||*");
        expect(surfaceKey("wall", { tags: ["band:lower"], roomKind: "corridor" })).toBe("wall|lower|corridor");
        expect(surfaceBand("wall", ["band:bogus"])).toBe("mid");
        expect(surfaceBand("floor", ["band:lower"])).toBe("");
    });

    it("gives every baked surface the same program key and the ORM packing", () => {
        const materials = createMaterials();
        for (const kind of SURFACE_KINDS.filter((item) => item !== "glass")) {
            const material = materials.surfaceMaterial(kind);
            expect(material, kind).toBeInstanceOf(THREE.MeshStandardMaterial);
            expect(material.customProgramCacheKey(), kind).toBe(BAKED_PROGRAM_KEY);
            expect(material.roughnessMap).toBe(material.metalnessMap);
            expect(material.aoMap).toBe(material.roughnessMap);
            expect(material.roughness).toBe(1);
            expect(material.metalness).toBe(1);
            expect(material.map.colorSpace).toBe(THREE.SRGBColorSpace);
            expect(material.normalMap.colorSpace).toBe(THREE.NoColorSpace);
            expect(material.aoMap.colorSpace).toBe(THREE.NoColorSpace);
            expect(material.userData.bakedUniforms.uMacroNoise.value).toBeInstanceOf(THREE.DataTexture);
        }
        const grate = materials.surfaceMaterial("grate");
        expect(grate.alphaTest).toBe(0.5);
        expect(grate.side).toBe(THREE.DoubleSide);
        const glass = materials.surfaceMaterial("glass");
        expect(glass).toBeInstanceOf(THREE.MeshPhysicalMaterial);
        expect(glass.transparent).toBe(true);
        expect(glass.depthWrite).toBe(false);
        expect(glass.customProgramCacheKey()).not.toBe(BAKED_PROGRAM_KEY);
        expect(BAKED_PROGRAM_KEY).toBe("orion-baked-v1");
    });

    // REN-2 (hotfix v7.1): the panes mirrored the point lights of the pool and the flashlight
    // as burnt white highlights with a bloom halo ("zbytečně světlé odrazy v oknech").
    describe("glass: a dark, clear pane with a faint glint (REN-2)", () => {
        it("stays a dark, clear, smooth pane without a transmission pass", () => {
            const glass = createMaterials().surfaceMaterial("glass");
            expect(glass.opacity).toBe(GLASS_LOOK.opacity);
            expect(glass.opacity).toBeGreaterThanOrEqual(0.12); // the pane does not vanish
            expect(glass.opacity).toBeLessThanOrEqual(0.3); //    stars and the planet stay visible
            expect(glass.color.getHex()).toBe(GLASS_LOOK.color);
            const { r, g, b } = glass.color;
            expect(0.2126 * r + 0.7152 * g + 0.0722 * b).toBeLessThan(0.02); // dark: no milky veil
            expect(glass.metalness).toBe(0);
            expect(glass.transmission).toBe(0);
            // Smooth: the glint keeps the size of a lamp's mirror image (a wide lobe under the
            // knee would become a large milky disc).
            expect(glass.roughness).toBe(GLASS_LOOK.roughness);
            expect(glass.roughness).toBeLessThanOrEqual(0.1);
        });

        it("limits what the pane reflects with a soft knee far below the bloom threshold, in its own program", () => {
            const glass = createMaterials().surfaceMaterial("glass");
            expect(glass.userData.glassPatch).toBe(true);
            expect(glass.customProgramCacheKey()).toBe(GLASS_PROGRAM_KEY);
            expect(glass.customProgramCacheKey()).not.toBe(BAKED_PROGRAM_KEY);
            expect(glass.userData.glassMaxReflection.value).toBe(GLASS_LOOK.maxReflection);
            // The picture gains at most opacity × ceiling (scene-linear): a faint glint, two orders
            // of magnitude below the bloom threshold (6 / exposure ≥ 2.5), yet not nothing.
            const gain = GLASS_LOOK.opacity * GLASS_LOOK.maxReflection;
            expect(gain).toBeLessThan(0.06);
            expect(gain).toBeGreaterThan(0.01);
            const shader = {
                uniforms: {},
                fragmentShader: THREE.ShaderLib.physical.fragmentShader,
                vertexShader: THREE.ShaderLib.physical.vertexShader,
            };
            glass.onBeforeCompile(shader);
            expect(shader.uniforms.uGlassMaxReflection).toBe(glass.userData.glassMaxReflection);
            expect(shader.fragmentShader).toContain("uniform float uGlassMaxReflection;");
            // The knee follows the sum of the direct and the environment specular and comes
            // before the pane's light is put together: s' = s · m / (luma(s) + m) < m.
            const knee = shader.fragmentShader.indexOf("totalSpecular *= uGlassMaxReflection / ( orionGlassLuma + uGlassMaxReflection );");
            expect(knee).toBeGreaterThan(shader.fragmentShader.indexOf("vec3 totalSpecular ="));
            expect(knee).toBeLessThan(shader.fragmentShader.indexOf("vec3 outgoingLight ="));
            expect(shader.vertexShader).toBe(THREE.ShaderLib.physical.vertexShader);
            const out = (luma) => (luma * GLASS_LOOK.maxReflection) / (luma + GLASS_LOOK.maxReflection);
            expect(out(0.01)).toBeCloseTo(0.01, 2); // faint reflections pass almost unchanged
            expect(out(500)).toBeLessThan(GLASS_LOOK.maxReflection); // a mirrored point light
            expect(out(1e6)).toBeLessThan(GLASS_LOOK.maxReflection);
        });

        it("the patch survives a shader without the expected line (three.js update) with a warning", () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const material = applyGlassPatch(new THREE.MeshPhysicalMaterial());
            const shader = { uniforms: {}, fragmentShader: "void main() {}" };
            expect(() => material.onBeforeCompile(shader)).not.toThrow();
            expect(shader.fragmentShader).toBe("void main() {}");
            expect(warn).toHaveBeenCalledTimes(1);
            warn.mockRestore();
        });

        it("is one shared material for every pane (windows and props): one program", () => {
            const materials = createMaterials();
            expect(materials.surfaceMaterial("glass")).toBe(materials.surfaceMaterial("glass", { roomKind: undefined }));
            expect(materials.surfaceMaterial("glass").userData.sharedVisual).toBe(true);
        });
    });

    it("tiles textures in metres and shares the GPU source between materials of one set", () => {
        const materials = createMaterials();
        const floor = materials.surfaceMaterial("floor");
        expect(floor.map.repeat.x).toBeCloseTo(1 / SURFACE_SPECS.floor.tile, 10);
        const lower = materials.surfaceMaterial("wall", { tags: ["band:lower"] });
        const trim = materials.surfaceMaterial("trim");
        expect(lower.map).toBe(trim.map); // darkMetal, both 1 m tiles
        const door = materials.surfaceMaterial("door");
        const mid = materials.surfaceMaterial("wall");
        expect(door.map.source).toBe(mid.map.source); // hullPanel, one Source
        expect(door.color.r).toBeCloseTo(0.85, 6);
        expect(materials.surfaceMaterial("floor").userData.bakedUniforms.uMacroStrength.value.toArray()).toEqual([0.22, 0.16]);
        expect(materials.surfaceMaterial("ceiling").userData.bakedUniforms.uMacroStrength.value.toArray()).toEqual([0.18, 0.12]);
        expect(materials.surfaceMaterial("wall", { tags: ["band:lower"] }).userData.bakedUniforms.uBaseGrime.value).toBe(0.8);
        // Round 2: room palette and world-space stains; one shared tint texture for every surface.
        const midUniforms = mid.userData.bakedUniforms;
        expect(midUniforms.uTintStain.value.toArray()).toEqual([SURFACE_SPECS["wall|mid"].roomTint, SURFACE_SPECS["wall|mid"].stain]);
        expect(midUniforms.uRoomTint).toBe(floor.userData.bakedUniforms.uRoomTint);
        expect(midUniforms.uRoomTintRect).toBe(floor.userData.bakedUniforms.uRoomTintRect);
        expect(trim.userData.bakedUniforms.uTintStain.value.toArray()).toEqual([0, 0]);
        // Cargo paint: two tinted variants of the crate set (same program).
        const crate = materials.surfaceMaterial("crate");
        const crateAlt = materials.surfaceMaterial("crateAlt");
        expect(crateAlt).not.toBe(crate);
        expect(crateAlt.map.source).toBe(crate.map.source);
        expect(crate.color.r).toBeLessThan(0.7);
    });

    it("uses the caller's repeat without macro noise for an explicit repeat", () => {
        const materials = createMaterials();
        const legacy = materials.surfaceMaterial("hazard", { repeatX: 2, repeatY: 1 });
        expect(legacy).not.toBe(materials.surfaceMaterial("hazard"));
        expect(legacy.map.repeat.toArray()).toEqual([2, 1]);
        expect(legacy.userData.bakedUniforms.uMacroStrength.value.toArray()).toEqual([0, 0]);
        expect(materials.surfaceMaterial("hazard", { repeatX: 2, repeatY: 1 })).toBe(legacy);
    });

    it("keys explicit emission separately", () => {
        const materials = createMaterials();
        const plain = materials.surfaceMaterial("fixture");
        const glowing = materials.surfaceMaterial("fixture", { emissive: 0x39ffc8, emissiveIntensity: 0.8 });
        expect(glowing).not.toBe(plain);
        expect(glowing.emissive.getHex()).toBe(0x39ffc8);
        expect(glowing.emissiveIntensity).toBe(0.8);
        expect(glowing.customProgramCacheKey()).toBe(BAKED_PROGRAM_KEY);
    });

    // VIS-9 (V1): props.js emits foliage, screen, screenWarm and cryoGlass.
    it("has own materials for foliage, screens and cryo glass on the baked program (VIS-9)", () => {
        const materials = createMaterials();
        const trim = materials.surfaceMaterial("trim");
        const foliage = materials.surfaceMaterial("foliage");
        const screen = materials.surfaceMaterial("screen");
        const warm = materials.surfaceMaterial("screenWarm");
        const cryo = materials.surfaceMaterial("cryoGlass");
        for (const material of [foliage, screen, warm, cryo]) {
            expect(material).not.toBe(trim);
            expect(material.customProgramCacheKey()).toBe(BAKED_PROGRAM_KEY);
            expect(material.userData.sharedVisual).toBe(true);
        }
        // Foliage: organic set tinted dark green, no emission, opaque.
        expect(foliage.map.name).toBe("v7-organic-albedo");
        expect(foliage.color.g).toBeGreaterThan(foliage.color.r);
        expect(foliage.color.g).toBeLessThan(0.4);
        expect(foliage.emissive.getHex()).toBe(0);
        expect(foliage.transparent).toBe(false);
        // Screens: dark glass with the UI as emissive map (0.6 m tiles), emission 0.5–0.8,
        // the warm variant differs only in colour (same maps → same program).
        expect(screen.color.r).toBeLessThan(0.1);
        expect(screen.emissiveMap).toBeTruthy();
        expect(screen.emissiveMap.repeat.x).toBeCloseTo(1 / 0.6, 6);
        expect(screen.emissiveIntensity).toBeGreaterThanOrEqual(0.5);
        expect(screen.emissiveIntensity).toBeLessThanOrEqual(0.8);
        expect(warm.emissiveMap.source).toBe(screen.emissiveMap.source);
        expect(warm.emissive.getHex()).not.toBe(screen.emissive.getHex());
        expect(warm.map).toBe(screen.map);
        // Cryo glass: frosted and opaque (a transparent surface compiles its own program),
        // cold inner glow without a map (one program with the surfaces).
        expect(cryo.transparent).toBe(false);
        expect(cryo.emissiveMap).toBeNull();
        expect(cryo.emissiveIntensity).toBeGreaterThan(0);
        expect(cryo.color.b).toBeGreaterThan(cryo.color.r);
        // The prewarm specimen goes through the same factory for every new key.
        const used = new Set(materials.createWarmupSpecimen().children.map((mesh) => mesh.material));
        for (const material of [foliage, screen, warm, cryo]) expect(used.has(material)).toBe(true);
    });

    it("registers a prewarm specimen with every surface kind and band", () => {
        const materials = createMaterials();
        const specimen = materials.createWarmupSpecimen();
        const used = new Set(specimen.children.map((mesh) => mesh.material));
        expect(used.has(materials.surfaceMaterial("grate"))).toBe(true);
        expect(used.has(materials.surfaceMaterial("glass"))).toBe(true);
        expect(used.has(materials.surfaceMaterial("wall", { tags: ["band:upper"] }))).toBe(true);
        expect(specimen.children.length).toBe(Object.keys(SURFACE_SPECS).length + 1);
        expect(specimen.children[0].geometry.getAttribute(BAKED_ATTRIBUTE)).toBeDefined();
    });
});

describe("baked surface patch", () => {
    it("patches the r185 standard shader chunks", () => {
        const shader = {
            uniforms: {},
            vertexShader: THREE.ShaderLib.physical.vertexShader,
            fragmentShader: THREE.ShaderLib.physical.fragmentShader,
        };
        const uniforms = { uMacroNoise: { value: null }, uMacroStrength: { value: new THREE.Vector2() }, uBaseGrime: { value: 0 } };
        patchBakedShader(shader, uniforms);
        expect(shader.uniforms.uBaseGrime).toBe(uniforms.uBaseGrime);
        expect(shader.vertexShader).toContain("attribute vec3 bakedIrradiance;");
        expect(shader.vertexShader).toContain("orionWorld = instanceMatrix * orionWorld;");
        expect(shader.fragmentShader).toContain("irradiance = max( irradiance + vBaked - ambientLightColor, vec3( 0.0 ) );");
        expect(shader.fragmentShader).toContain("roughnessFactor = clamp(");
        expect(() => patchBakedShader({ uniforms: {}, vertexShader: "", fragmentShader: "" }, uniforms)).toThrow();
    });

    it("adds a constant bakedIrradiance once and on first render", () => {
        const geometry = new THREE.BoxGeometry();
        const attribute = ensureBakedAttribute(geometry);
        expect(attribute.itemSize).toBe(3);
        expect(attribute.count).toBe(geometry.attributes.position.count);
        expect(attribute.array[0]).toBeCloseTo(BAKED_DEFAULT_IRRADIANCE, 6);
        expect(ensureBakedAttribute(geometry, 0.5)).toBe(attribute);
        expect(ensureBakedAttribute(geometry, [0.1, 0.2, 0.3], { force: true }).array[1]).toBeCloseTo(0.2, 6);
        expect(ensureBakedAttribute(new THREE.BufferGeometry())).toBeNull();

        const material = applyBakedPatch(new THREE.MeshStandardMaterial(), { macroNoise: null, baseGrime: 0.3 });
        const plain = new THREE.BoxGeometry();
        material.onBeforeRender(null, null, null, plain, null, null);
        expect(plain.getAttribute(BAKED_ATTRIBUTE)).toBeDefined();
        expect(plain.userData.bakedFallback).toBe(true);
        expect(material.userData.bakedUniforms.uBaseGrime.value).toBe(0.3);
    });
});

describe("v7 creature materials", () => {
    it("shares one set per type and variant with hit and burn variants", () => {
        const materials = createMaterials();
        const variant = { elite: false, boss: false, color: ENEMY_TYPES.crawler.color };
        const a = materials.creatureMaterials("crawler", variant);
        expect(materials.creatureMaterials("crawler", { ...variant })).toBe(a);
        expect(materials.creatureMaterials("crawler", { ...variant, elite: true })).not.toBe(a);
        expect(Object.isFrozen(a)).toBe(true);
        for (const key of ["shell", "dark", "eye", "plate", "shellHit", "shellBurn", "glowCharged"]) {
            expect(a[key], key).toBeInstanceOf(THREE.Material);
            expect(a[key].userData.sharedVisual, key).toBe(true);
        }
        expect(a.hit).toBe(a.shellHit);
        expect(a.burnt).toBe(a.shellBurn);
        expect(a.flesh).toBe(a.dark);
        expect(a.glow).toBe(a.eye);
        expect(a.sac).toBeUndefined();
        expect(materials.creatureMaterials("spitter", { elite: false, boss: false, color: ENEMY_TYPES.spitter.color }).sac)
            .toBeInstanceOf(THREE.Material);
        // Round 2: the glands flare on a hit; the body no longer turns into a flat white silhouette.
        expect(a.shellHit.emissiveIntensity).toBe(CREATURE_LOOK.hit.intensity);
        expect(a.shell.emissiveMap.name).toBe("v7-organic-emissive"); // organicGlands
        expect(a.shell.normalMap.repeat.x).toBe(a.shell.emissiveMap.repeat.x);
        expect(a.shell.normalMap.repeat.x).toBe(CREATURE_LOOK.repeat);
        expect(a.shellHit.emissiveMap).toBe(a.shell.emissiveMap); // gland mask, not a white map
        expect(a.shellHit.emissiveIntensity).toBeGreaterThan(a.shell.emissiveIntensity * 4);
        expect(a.shellBurn.emissiveMap.name).toBe("v7-organic-albedo"); // embers follow the relief
        expect(a.glowCharged.emissiveIntensity).toBeGreaterThan(a.eye.emissiveIntensity);
    });

    it("keeps shell, hit and burn on one program (same type and maps)", () => {
        const materials = createMaterials({ quality: "high" });
        const set = materials.creatureMaterials("hunter", { elite: true, boss: false, color: ENEMY_TYPES.hunter.color });
        for (const variant of [set.shellHit, set.shellBurn]) {
            expect(variant.type).toBe(set.shell.type);
            expect(Boolean(variant.normalMap)).toBe(Boolean(set.shell.normalMap));
            expect(Boolean(variant.emissiveMap)).toBe(true);
            expect(Boolean(variant.roughnessMap)).toBe(Boolean(set.shell.roughnessMap));
            expect(variant.vertexColors).toBe(set.shell.vertexColors);
            expect(variant.sheen > 0).toBe(set.shell.sheen > 0);
            expect(variant.clearcoat > 0).toBe(set.shell.clearcoat > 0);
        }
    });

    it("follows LOOK.creatureShading per quality and the vertexColors option", () => {
        const low = createMaterials({ quality: "low" }).creatureMaterials("crawler", { elite: false, boss: false, color: 0x59c45a });
        expect(low.shell.type).toBe("MeshStandardMaterial");
        expect(low.shell.vertexColors).toBe(false);
        const medium = createMaterials({ quality: "medium" }).creatureMaterials("crawler", { elite: false, boss: false, color: 0x59c45a });
        expect(medium.shell).toBeInstanceOf(THREE.MeshPhysicalMaterial);
        expect(medium.shell.clearcoat).toBe(CREATURE_LOOK.clearcoat);
        // The coat follows the relief (round 2): same normal map on the clearcoat.
        expect(medium.shell.clearcoatNormalMap).toBe(medium.shell.normalMap);
        expect(low.shell.clearcoatNormalMap ?? null).toBeNull();
        expect(medium.shell.sheen).toBe(0);
        const high = createMaterials({ quality: "high" });
        const shell = high.creatureMaterials("crawler", { elite: false, boss: false, color: 0x59c45a, vertexColors: true }).shell;
        expect(shell.sheen).toBeGreaterThan(0); // keeps the sheen program variant
        expect(shell.sheen).toBeLessThanOrEqual(0.1);
        expect(shell.vertexColors).toBe(true);
        const elite = high.creatureMaterials("crawler", { elite: true, boss: false, color: 0x59c45a }).shell;
        expect(elite.sheenColor.getHex()).toBe(new THREE.Color(CREATURE_LOOK.sheenColor).getHex());
    });

    // VIS-3: dark wet chitin with the type colour as a tint only; light in points.
    it("draws dark wet chitin with point bioluminescence (VIS-3)", () => {
        const high = createMaterials({ quality: "high" });
        for (const type of ["crawler", "hunter", "spitter", "praetorian"]) {
            const color = ENEMY_TYPES[type].color;
            const set = high.creatureMaterials(type, { elite: false, boss: false, color });
            const typeColor = new THREE.Color(color);
            const luminance = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
            expect(luminance(set.shell.color), type).toBeLessThan(luminance(typeColor) * 0.35);
            expect(luminance(set.shell.color), type).toBeLessThan(0.07);
            expect(set.shell.color.getHex()).toBe(desaturated(typeColor, CREATURE_LOOK.desaturate).lerp(new THREE.Color(CREATURE_LOOK.chitin), CREATURE_LOOK.chitinMix).getHex());
            // Round 2: no purple or green body left (saturation of the shell colour).
            const max = Math.max(set.shell.color.r, set.shell.color.g, set.shell.color.b);
            const min = Math.min(set.shell.color.r, set.shell.color.g, set.shell.color.b);
            expect((max - min) / Math.max(max, 1e-6), type).toBeLessThan(0.5);
            // Relief instead of a mirror coat: rougher base, weaker coat with its own normals.
            expect(set.shell.roughness).toBeGreaterThanOrEqual(0.5);
            expect(set.shell.roughness).toBeLessThanOrEqual(0.7);
            expect(set.shell.normalScale.x).toBeGreaterThanOrEqual(1);
            expect(set.shell.clearcoat).toBeLessThanOrEqual(0.5);
            expect(set.shell.clearcoatRoughness).toBeGreaterThanOrEqual(0.2);
            expect(set.shell.clearcoatNormalMap).toBe(set.shell.normalMap);
            expect(set.shell.emissiveIntensity).toBeGreaterThanOrEqual(0.1);
            expect(set.shell.emissiveIntensity).toBeLessThanOrEqual(0.2);
            expect(set.shell.emissiveMap).toBeTruthy(); // glands only
            expect(set.eye.emissiveIntensity).toBe(2.2);
            expect(set.glowCharged.emissiveIntensity).toBe(5.5);
        }
        const elite = high.creatureMaterials("crawler", { elite: true, boss: false, color: ENEMY_TYPES.crawler.color });
        expect(elite.shell.emissiveIntensity).toBeCloseTo(CREATURE_LOOK.glandIntensity * 1.4, 5);
        const boss = high.creatureMaterials("queen", { elite: false, boss: true, color: ENEMY_TYPES.queen.color });
        expect(boss.shell.emissiveIntensity).toBeCloseTo(CREATURE_LOOK.glandIntensity * 1.6, 5);
        const sac = high.creatureMaterials("spitter", { elite: false, boss: false, color: ENEMY_TYPES.spitter.color }).sac;
        expect(sac.color.getHex()).toBe(new THREE.Color(CREATURE_LOOK.sac.color).getHex());
        // × SAC_EMISSION_SCALE 0.35 on the rigs ≈ 0.03: a dim translucent sac, not a neon ball
        // (round 2: the auto exposure of a dark room made 0.07 of neon green the brightest object).
        expect(sac.emissiveIntensity).toBeGreaterThan(0);
        expect(sac.emissiveIntensity).toBeLessThanOrEqual(0.1);
        expect(sac.emissive.g).toBeLessThan(0.3);
        expect(sac.opacity).toBeCloseTo(CREATURE_LOOK.sac.opacity, 5);
        expect(sac.normalMap).toBeTruthy(); // veined membrane on medium / high
        // ENEMY_TYPES colours are untouched (HUD, AI).
        expect(ENEMY_TYPES.crawler.color).toBe(0x59c45a);
    });
});

describe("v7 prop and effect materials", () => {
    it("shares allowlisted props and keeps the legacy factory for the rest", () => {
        const materials = createMaterials();
        const factory = vi.fn(() => new THREE.MeshStandardMaterial());
        const barrel = materials.propMaterial("barrel-shell", factory);
        expect(barrel).toBe(materials.propMaterial("barrel-shell", factory));
        expect(barrel.userData.sharedVisual).toBe(true);
        expect(factory).not.toHaveBeenCalled();
        expect(materials.propMaterial("pickup-case:ammo", factory)).not.toBe(materials.propMaterial("pickup-case:health", factory));
        expect(materials.propMaterial("airlock-wind", factory)).toBeNull();
        expect(materials.effectMaterial("projectile-pulse", {})).toBeNull();
    });

    // VIS-8 (V5): survivors and pickups do not glow into the room.
    it("draws survivors and pickup marks without strong emission (VIS-8)", () => {
        const materials = createMaterials();
        const factory = vi.fn(() => new THREE.MeshStandardMaterial({ emissive: 0xffffff, emissiveIntensity: 3 }));
        const suit = materials.propMaterial("survivor-suit", factory);
        const visor = materials.propMaterial("survivor-visor", factory);
        const stripe = materials.propMaterial("survivor-stripe", factory);
        expect(factory).not.toHaveBeenCalled();
        expect(suit.roughness).toBeCloseTo(0.85, 5);
        const { r, g, b } = suit.color;
        expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(0.02); // neutral grey
        expect(visor.emissiveIntensity).toBeLessThanOrEqual(0.3);
        expect(stripe.emissiveIntensity).toBeLessThanOrEqual(0.15);
        expect(stripe.color.r).toBeGreaterThan(0.3);
        // No program of their own (the low profile is at its budget of 32): suit and stripe are
        // plain standard materials without maps, the visor a clearcoat-only physical material.
        for (const material of [suit, stripe]) {
            expect(material.type).toBe("MeshStandardMaterial");
            expect(material.map ?? null).toBeNull();
            expect(material.emissiveMap ?? null).toBeNull();
            expect(material.normalMap ?? null).toBeNull();
            expect(material.transparent).toBe(false);
        }
        expect(visor.type).toBe("MeshPhysicalMaterial");
        expect(visor.clearcoat).toBeGreaterThan(0);
        expect(visor.sheen).toBe(0);
        expect(visor.map ?? null).toBeNull();
        for (const kind of ["health", "ammo", "weapon", "oxygen", "turret"]) {
            const cross = materials.propMaterial(`pickup-cross:${kind}`, factory);
            const caseMaterial = materials.propMaterial(`pickup-case:${kind}`, factory);
            expect(cross.emissiveIntensity, kind).toBeLessThanOrEqual(0.3);
            expect(cross.map, kind).toBe(caseMaterial.map); // crate set: same program as the case
            expect(cross.type).toBe(caseMaterial.type);
        }
        expect(factory).not.toHaveBeenCalled();
    });

    it("keeps legacy weapon parts but makes every weapon material ignore the flashlight spot", () => {
        const materials = createMaterials();
        const factory = vi.fn(() => new THREE.MeshStandardMaterial({ color: 0x39ffc8 }));
        const accent = materials.propMaterial("weapon-accent:pulse", factory);
        expect(factory).toHaveBeenCalledOnce();
        expect(accent.color.getHex()).toBe(0x39ffc8);
        expect(materials.propMaterial("weapon-accent:pulse", factory)).toBe(accent);
        expect(accent.userData.sharedVisual).toBe(true);
        const dark = materials.propMaterial("weapon-dark", factory);
        // Ammo indicators clone the accent: the clone copies userData, not the patch.
        const indicatorOff = materials.propMaterial("weapon-indicator-off:pulse", () => {
            const material = accent.clone();
            material.transparent = true;
            return material;
        });
        expect(indicatorOff).not.toBe(accent);
        const cloneShader = { fragmentShader: "#include <lights_fragment_begin>" };
        indicatorOff.onBeforeCompile(cloneShader, null);
        expect(cloneShader.fragmentShader).toContain("#if 0 // orion: the viewmodel ignores the flashlight spot");
        for (const material of [accent, dark, indicatorOff]) {
            expect(material.userData.viewmodelLighting).toBe(true);
            expect(material.customProgramCacheKey()).toBe(VIEWMODEL_PROGRAM_KEY);
        }
        // The patch compiles the spot loop out of the real r185 physical shader.
        const shader = {
            uniforms: {},
            vertexShader: THREE.ShaderLib.physical.vertexShader,
            fragmentShader: THREE.ShaderLib.physical.fragmentShader,
        };
        accent.onBeforeCompile(shader, null);
        expect(shader.fragmentShader).not.toContain("#include <lights_fragment_begin>");
        expect(shader.fragmentShader).toContain("#if 0 // orion: the viewmodel ignores the flashlight spot");
        expect(shader.fragmentShader).toContain("NUM_POINT_LIGHTS > 0");
        expect(viewmodelLightsChunk()).not.toContain("#if ( NUM_SPOT_LIGHTS > 0 ) && defined( RE_Direct )");
        // Idempotent and chained.
        const custom = new THREE.MeshStandardMaterial();
        const calls = [];
        custom.onBeforeCompile = () => calls.push("own");
        applyViewmodelLighting(applyViewmodelLighting(custom));
        custom.onBeforeCompile({ fragmentShader: "#include <lights_fragment_begin>" }, null);
        expect(calls).toEqual(["own"]);
    });
});

describe("render/materials.js facade with v7 overrides", () => {
    it("routes the factories to v7 and back to legacy", () => {
        const materials = createMaterials();
        setMaterialOverrides(materials);
        expect(getMaterialOverrides()).toBe(materials);
        expect(surfaceMaterial("floor", { accent: 0x39ffc8 })).toBe(materials.surfaceMaterial("floor"));
        const legacyFactory = vi.fn(() => new THREE.PointsMaterial());
        const wind = propMaterial("airlock-wind", legacyFactory);
        expect(legacyFactory).toHaveBeenCalledOnce();
        expect(wind.userData.sharedVisual).toBeUndefined();
        const creature = creatureMaterialsFacade("crawler", { elite: false, boss: false, color: 0x59c45a, ranged: false });
        expect(creature.shellHit).toBeDefined();
        setMaterialOverrides(null);
        const legacy = creatureMaterialsFacade("crawler", { elite: false, boss: false, color: 0x59c45a, ranged: false });
        expect(legacy.shellHit).toBeUndefined();
        expect(legacy.shell).not.toBe(creatureMaterialsFacade("crawler", { elite: false, boss: false, color: 0x59c45a, ranged: false }).shell);
    });

    it("reports stats and disposes everything", () => {
        const materials = createMaterials();
        materials.surfaceMaterial("floor");
        materials.creatureMaterials("crawler", { elite: false, boss: false, color: 0x59c45a });
        const stats = materials.getStats();
        expect(stats.programKey).toBe(BAKED_PROGRAM_KEY);
        expect(stats.surfaces).toBe(1);
        expect(stats.creatures).toBe(1);
        expect(stats.textures.textureSets).toBeGreaterThan(0);
        const floor = materials.surfaceMaterial("floor");
        const dispose = vi.spyOn(floor, "dispose");
        materials.dispose();
        expect(dispose).toHaveBeenCalledOnce();
        expect(materials.getStats().surfaces).toBe(0);
    });
});
