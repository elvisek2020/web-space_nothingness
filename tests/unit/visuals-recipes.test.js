import { describe, expect, it } from "vitest";
import { LOOK, LOOK_TEST_OVERRIDES } from "../../app/static/js/config/visuals.js";
import {
    blur,
    cavityConvexity,
    normalFromHeight,
    panelLayout,
    raggedSpot,
    rivets,
} from "../../app/static/js/visuals/textures/fields.js";
import { fbm, hashString, mulberry32, valueNoise, createLattice, worley } from "../../app/static/js/visuals/textures/noise.js";
import {
    PLANNED_RECIPES,
    PRIMARY_RECIPES,
    RECIPES,
    RECIPE_NAMES,
    generateRecipe,
    emissiveSizeFor,
    recipeSeed,
    recipeSizes,
} from "../../app/static/js/visuals/textures/recipes.js";

function median(values) {
    const sorted = Float64Array.from(values).sort();
    return sorted.length ? sorted[sorted.length >> 1] : 0;
}

// Median of neighbour differences inside the tile vs across the wrap edge.
function tileStats(get, N) {
    const interior = [];
    const edge = [];
    for (let y = 0; y < N; y += 1) {
        for (let x = 0; x < N - 1; x += 1) {
            interior.push(Math.abs(get(x + 1, y) - get(x, y)));
        }
        edge.push(Math.abs(get(0, y) - get(N - 1, y)));
    }
    for (let x = 0; x < N; x += 1) {
        for (let y = 0; y < N - 1; y += 1) {
            interior.push(Math.abs(get(x, y + 1) - get(x, y)));
        }
        edge.push(Math.abs(get(x, 0) - get(x, N - 1)));
    }
    return { interior: median(interior), edge: median(edge) };
}

function expectTileable(get, N, slack = 1e-6) {
    const stats = tileStats(get, N);
    expect(stats.edge).toBeLessThanOrEqual(2 * stats.interior + slack);
}

const SIZES = [32, 64];

describe("visuals texture recipes", () => {
    it("implements all 13 planned PBR sets in planned order", () => {
        expect(RECIPE_NAMES).toEqual(PLANNED_RECIPES);
        expect(PLANNED_RECIPES).toHaveLength(13);
        for (const name of PRIMARY_RECIPES) {
            expect(RECIPES[name]).toBeDefined();
        }
        for (const name of RECIPE_NAMES) {
            expect(RECIPES[name].placeholder.albedo, name).toBeGreaterThanOrEqual(0);
            expect(RECIPES[name].tile, name).toBeGreaterThan(0);
        }
        expect(recipeSeed("hullPanel")).toBe((hashString("hullPanel") ^ 0x51ed) >>> 0);
        expect(() => generateRecipe("bogus", { size: 32 })).toThrow();
        expect(() => generateRecipe("hullPanel", { size: 32, ormSize: 12 })).toThrow();
    });

    it("adds the organicGlands emissive mask at half resolution and the grate alpha mask", () => {
        const organic = generateRecipe("organic", { size: 64 });
        expect(organic.emissiveSize).toBe(emissiveSizeFor(64));
        expect(organic.emissiveSize).toBe(32);
        expect(organic.emissive.length).toBe(32 * 32 * 4);
        let lit = 0;
        for (let i = 0; i < organic.emissive.length; i += 4) {
            if (organic.emissive[i] > 64) lit += 1;
        }
        expect(lit).toBeGreaterThan(0); // some glands
        expect(lit / (32 * 32)).toBeLessThan(0.25); // but sparse
        expect(generateRecipe("hullPanel", { size: 32 }).emissive).toBeUndefined();
        const grate = generateRecipe("grate", { size: 256 });
        let holes = 0;
        for (let i = 3; i < grate.albedo.length; i += 4) {
            if (grate.albedo[i] < 128) holes += 1;
        }
        expect(holes / (256 * 256)).toBeGreaterThan(0.4);
        expect(holes / (256 * 256)).toBeLessThan(0.95);
    });

    it("sizes sets by LOOK profile", () => {
        expect(recipeSizes("hullPanel", LOOK.medium)).toEqual({ size: 1024, ormSize: 1024 });
        expect(recipeSizes("hazardPaint", LOOK.medium)).toEqual({ size: 512, ormSize: 512 });
        expect(recipeSizes("darkMetal", LOOK.low)).toEqual({ size: 512, ormSize: 256 });
        expect(recipeSizes("rubber", LOOK.high)).toEqual({ size: 512, ormSize: 512 });
        expect(recipeSizes("floorPlate", { ...LOOK.high, ...LOOK_TEST_OVERRIDES })).toEqual({ size: 128, ormSize: 128 });
    });

    for (const name of RECIPE_NAMES) {
        describe(name, () => {
            for (const N of SIZES) {
                it(`has the right dimensions and is deterministic at ${N}²`, () => {
                    const a = generateRecipe(name, { size: N, includeHeight: true });
                    expect(a.size).toBe(N);
                    expect(a.albedo).toBeInstanceOf(Uint8ClampedArray);
                    expect(a.albedo.length).toBe(N * N * 4);
                    expect(a.normal.length).toBe(N * N * 4);
                    expect(a.orm.length).toBe(N * N * 4);
                    expect(a.height.length).toBe(N * N);
                    const b = generateRecipe(name, { size: N });
                    expect(b.albedo).toEqual(a.albedo);
                    expect(b.normal).toEqual(a.normal);
                    expect(b.orm).toEqual(a.orm);
                    const other = generateRecipe(name, { size: N, seed: recipeSeed(name) ^ 0x1234 });
                    expect(other.albedo).not.toEqual(a.albedo);
                    const half = generateRecipe(name, { size: N, ormSize: N / 2 });
                    expect(half.ormSize).toBe(N / 2);
                    expect(half.orm.length).toBe((N / 2) * (N / 2) * 4);
                });

                it(`tiles seamlessly at ${N}²`, () => {
                    const set = generateRecipe(name, { size: N, includeHeight: true });
                    expectTileable((x, y) => set.height[y * N + x], N);
                    const luma = (x, y) => {
                        const i = (y * N + x) * 4;
                        return 0.2126 * set.albedo[i] + 0.7152 * set.albedo[i + 1] + 0.0722 * set.albedo[i + 2];
                    };
                    expectTileable(luma, N, 2);
                    expectTileable((x, y) => set.normal[(y * N + x) * 4], N, 2);
                    expectTileable((x, y) => set.normal[(y * N + x) * 4 + 1], N, 2);
                });

                it(`encodes unit normals at ${N}²`, () => {
                    const { normal } = generateRecipe(name, { size: N });
                    for (let i = 0; i < normal.length; i += 4) {
                        const x = (normal[i] / 255) * 2 - 1;
                        const y = (normal[i + 1] / 255) * 2 - 1;
                        const z = (normal[i + 2] / 255) * 2 - 1;
                        const length = Math.hypot(x, y, z);
                        expect(Math.abs(length - 1)).toBeLessThanOrEqual(0.02);
                        expect(z).toBeGreaterThan(0);
                        expect(normal[i + 3]).toBe(255);
                    }
                });

                it(`keeps metalness at the recipe levels at ${N}²`, () => {
                    const { orm } = generateRecipe(name, { size: N });
                    const levels = RECIPES[name].metalLevels.map((v) => Math.round(v * 255));
                    let atLevel = 0;
                    let binary = 0;
                    for (let i = 2; i < orm.length; i += 4) {
                        if (levels.some((level) => Math.abs(orm[i] - level) <= 1)) {
                            atLevel += 1;
                        }
                        if (orm[i] === 0 || orm[i] === 255) {
                            binary += 1;
                        }
                    }
                    const count = orm.length / 4;
                    expect(atLevel / count).toBeGreaterThanOrEqual(0.9);
                    if (levels.every((level) => level === 0 || level === 255)) {
                        expect(binary / count).toBeGreaterThanOrEqual(0.9);
                    }
                    for (let i = 0; i < orm.length; i += 4) {
                        expect(orm[i]).toBeGreaterThan(0); // AO never fully black
                        expect(orm[i + 3]).toBe(255);
                    }
                });
            }
        });
    }
});

describe("visuals texture building blocks", () => {
    it("generates deterministic periodic noise", () => {
        const a = mulberry32(5);
        const b = mulberry32(5);
        for (let i = 0; i < 10; i += 1) {
            const v = a();
            expect(v).toBe(b());
            expect(v).toBeGreaterThanOrEqual(0);
            expect(v).toBeLessThan(1);
        }
        const lattice = createLattice(8, mulberry32(1));
        expect(valueNoise(lattice, 8, 0.3, 2.7)).toBeCloseTo(valueNoise(lattice, 8, 8.3, -5.3), 6);

        const N = 64;
        const field = fbm(N, { basePeriod: 4, octaves: 4, seed: 9 });
        expect(field.length).toBe(N * N);
        expect(Math.min(...field)).toBe(0);
        expect(Math.max(...field)).toBe(1);
        expect(fbm(N, { basePeriod: 4, octaves: 4, seed: 9 })).toEqual(field);
        expectTileable((x, y) => field[y * N + x], N);
    });

    it("computes periodic Worley distances with F1 ≤ F2", () => {
        const N = 32;
        const { f1, f2 } = worley(N, { period: 4, seed: 3 });
        for (let i = 0; i < f1.length; i += 1) {
            expect(f1[i]).toBeLessThanOrEqual(f2[i]);
            expect(f1[i]).toBeLessThan(1.5);
        }
        expectTileable((x, y) => f1[y * N + x], N);
        expect(raggedSpot(0, 1, 0.4, 0.6)).toBe(1);
        expect(raggedSpot(0.5, 0, 0.4, 0.6)).toBe(0);
    });

    it("lays out panels covering the whole tile", () => {
        const N = 64;
        const layout = panelLayout(N, { cols: 2, rows: 2, splitChance: 1, seed: 4 });
        expect(layout.rects).toHaveLength(8);
        let area = 0;
        for (const rect of layout.rects) {
            area += (rect.x1 - rect.x0) * (rect.y1 - rect.y0);
        }
        expect(area).toBe(N * N);
        expect(Math.min(...layout.sdf)).toBe(0.5);
        expect(layout.sdf[0]).toBe(0.5);
        expect(layout.sdf[N * N - 1]).toBe(0.5);
        const studs = rivets(N, layout.rects, { spacingPx: 8, radiusPx: 2, insetPx: 4, height: 0.4 });
        expect(studs.points.length).toBeGreaterThan(0);
        expect(Math.max(...studs.field)).toBeLessThanOrEqual(0.4);
    });

    it("blurs periodically without changing the mean", () => {
        const N = 32;
        const field = fbm(N, { basePeriod: 8, octaves: 2, seed: 2 });
        const blurred = blur(field, N, 3);
        const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
        expect(mean(blurred)).toBeCloseTo(mean(field), 5);
        expect(Math.max(...blurred) - Math.min(...blurred)).toBeLessThan(1);
        const { cavity, convexity } = cavityConvexity(field, N, 2, 3);
        for (let i = 0; i < field.length; i += 1) {
            expect(cavity[i] * convexity[i]).toBe(0);
        }
    });

    it("derives OpenGL convention normals from height", () => {
        const N = 16;
        const flat = normalFromHeight(new Float32Array(N * N), N, 1);
        expect(Math.abs(flat[0])).toBe(0);
        expect(Math.abs(flat[1])).toBe(0);
        expect(flat[2]).toBe(1);
        const rampU = new Float32Array(N * N);
        const rampV = new Float32Array(N * N);
        for (let y = 0; y < N; y += 1) {
            for (let x = 0; x < N; x += 1) {
                rampU[y * N + x] = Math.sin((2 * Math.PI * x) / N);
                rampV[y * N + x] = Math.sin((2 * Math.PI * y) / N);
            }
        }
        const nu = normalFromHeight(rampU, N, 4);
        const nv = normalFromHeight(rampV, N, 4);
        // At x = 0 / y = 0 the height rises with u / v: the normal tilts back.
        expect(nu[0]).toBeLessThan(0);
        expect(Math.abs(nu[1])).toBeLessThan(1e-6);
        expect(nv[1]).toBeLessThan(0);
        expect(Math.abs(nv[0])).toBeLessThan(1e-6);
    });
});
