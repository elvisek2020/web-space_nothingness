// Procedural PBR texture sets (04 §7.4). Pure: no `three`, no DOM, relative
// imports only; runs in Node (Vitest) and in the module texture worker.
//
// generateRecipe(name, { size, ormSize, seed, includeHeight })
//   → { name, size, ormSize, seed, albedo, normal, orm, height? }
//   albedo  Uint8ClampedArray RGBA, sRGB (alpha = mask where the recipe has one)
//   normal  Uint8ClampedArray RGBA, tangent space, OpenGL convention (+Y = +v)
//   orm     Uint8ClampedArray RGBA at ormSize, glTF packing R = AO, G = roughness, B = metalness
//   height  Float32Array (only with includeHeight, for tests and debugging)
//
// Pixel dimensions in the recipe tables are for N = 1024 and scale linearly
// (`s = N / 1024`). Row 0 is v = 0 (DataTexture.flipY = false). Every set is
// deterministic for its seed; the default seed is hash(name) ^ 0x51ED.

import { fbm, hashString, mulberry32, subSeed, worley } from "./noise.js";
import {
    bevel,
    cavityConvexity,
    clamp01,
    downsample,
    encodeAlbedo,
    encodeNormal,
    encodeOrm,
    hexToRgb,
    mix,
    normalFromHeight,
    raggedSpot,
    panelLayout,
    rivets,
    scratches,
    smoothstep,
    stampDome,
    wrapIndex,
} from "./fields.js";

export const RECIPE_SEED_SALT = 0x51ed;

// All 13 sets planned in 04 §7.4; RECIPES contains the implemented ones.
export const PLANNED_RECIPES = Object.freeze([
    "hullPanel", "floorPlate", "ceilingPanel", "darkMetal", "hazardPaint", "bareMetal", "rubber",
    "grate", "crate", "barrelPaint", "organic", "resin", "glassDirt",
]);

// Sets visible right after spawning, generated first and at LOOK.textureSize.
export const PRIMARY_RECIPES = Object.freeze(["hullPanel", "floorPlate", "ceilingPanel", "darkMetal"]);

// Sets capped at 512² regardless of the profile.
const SIZE_CAP_512 = new Set(["organic", "rubber", "glassDirt"]);

export function recipeSeed(name) {
    return (hashString(name) ^ RECIPE_SEED_SALT) >>> 0;
}

// Texture sizes of a set for a LOOK profile ({ textureSize,
// textureSizeSecondary, ormScale }).
export function recipeSizes(name, profile) {
    let size = PRIMARY_RECIPES.includes(name) ? profile.textureSize : profile.textureSizeSecondary;
    if (SIZE_CAP_512.has(name)) {
        size = Math.min(size, 512);
    }
    const ormSize = Math.max(1, Math.round(size * (profile.ormScale ?? 1)));
    return { size, ormSize };
}

function channels(N) {
    const count = N * N;
    return {
        r: new Float32Array(count),
        g: new Float32Array(count),
        b: new Float32Array(count),
        rough: new Float32Array(count),
        metal: new Float32Array(count),
        ao: new Float32Array(count),
    };
}

function setColor(out, i, r, g, b) {
    out.r[i] = clamp01(r);
    out.g[i] = clamp01(g);
    out.b[i] = clamp01(b);
}

// --- hullPanel (2 m) -------------------------------------------------------

function stampLabel(labelMask, N, rect, s, random) {
    const width = Math.round(96 * s);
    const height = Math.round(40 * s);
    const inset = Math.round(28 * s);
    const room = rect.x1 - rect.x0 - 2 * inset - width;
    if (width < 4 || height < 3 || room < 0 || rect.y1 - rect.y0 < 2 * inset + height) {
        return;
    }
    const x0 = rect.x0 + inset + Math.floor(random() * (room + 1));
    const y0 = rect.y1 - inset - height;
    const lines = [0.25, 0.5, 0.75].map((at) => ({
        y: y0 + Math.round(at * height),
        length: Math.round(width * (0.45 + 0.4 * random())),
    }));
    const thickness = Math.max(1, Math.round(0.11 * height));
    const margin = Math.max(1, Math.round(0.1 * width));
    for (let y = y0; y < y0 + height; y += 1) {
        for (let x = x0; x < x0 + width; x += 1) {
            let value = 1;
            for (const line of lines) {
                if (y >= line.y - thickness / 2 && y < line.y + thickness / 2
                    && x >= x0 + margin && x < x0 + margin + line.length) {
                    value = 2;
                }
            }
            labelMask[wrapIndex(y, N) * N + wrapIndex(x, N)] = value;
        }
    }
}

function stampStreak(field, N, cx, cy, length, halfWidth) {
    const w = Math.max(0.5, halfWidth);
    const reach = Math.ceil(w);
    const steps = Math.max(1, Math.ceil(length));
    for (let k = 0; k < steps; k += 1) {
        const t = k / steps;
        const py = wrapIndex(Math.floor(cy - k), N);
        const fade = (1 - t) * (0.75 + 0.25 * Math.sin(k * 0.7));
        for (let dx = -reach; dx <= reach; dx += 1) {
            const q = dx / w;
            const value = fade * Math.max(0, 1 - q * q);
            const index = py * N + wrapIndex(Math.floor(cx + dx), N);
            if (value > field[index]) {
                field[index] = value;
            }
        }
    }
}

function buildHullPanel({ N, s, seed }) {
    const random = mulberry32(subSeed(seed, "random"));
    const layout = panelLayout(N, { cols: 2, rows: 1, splitChance: 0.3, seed: subSeed(seed, "layout") });
    const seamHalf = 1.5 * s;
    const bevelWidth = 6 * s;
    const height = bevel(layout.sdf, bevelWidth, seamHalf);
    const studs = rivets(N, layout.rects, {
        spacingPx: 48 * s,
        radiusPx: 4 * s,
        insetPx: seamHalf + bevelWidth + 8 * s,
        height: 0.4,
    });
    const scratch = scratches(N, {
        count: 40, minLength: 30 * s, maxLength: 120 * s, widthPx: Math.max(0.35, 1.2 * s), seed: subSeed(seed, "scratches"),
    });
    const micro = fbm(N, { basePeriod: 64, octaves: 2, seed: subSeed(seed, "micro") });
    const fbm32 = fbm(N, { basePeriod: 32, octaves: 4, seed: subSeed(seed, "wear") });
    const fbm4 = fbm(N, { basePeriod: 4, octaves: 4, seed: subSeed(seed, "dirt") });
    const fbmRough = fbm(N, { basePeriod: 8, octaves: 4, seed: subSeed(seed, "rough") });

    const tones = layout.rects.map(() => 1 + 0.04 * (2 * random() - 1));
    const labelMask = new Uint8Array(N * N);
    for (const rect of layout.rects) {
        if (random() < 0.2) {
            stampLabel(labelMask, N, rect, s, random);
        }
    }
    const streak = new Float32Array(N * N);
    for (const point of studs.points) {
        if (random() < 0.35) {
            stampStreak(streak, N, point.x, point.y - 4 * s, (40 + 120 * random()) * s, (1.5 + 1.5 * random()) * s);
        }
    }
    // VIS-12: grime runs from the upper panel seams down the paint (row index grows with the
    // wall height, stampStreak runs towards row 0 = down) and broad water stains, so the wall
    // reads as worn industrial paint instead of clean tiles.
    const drip = new Float32Array(N * N);
    for (const rect of layout.rects) {
        const runs = 2 + Math.floor(random() * 4);
        const panelHeight = rect.y1 - rect.y0;
        for (let k = 0; k < runs; k += 1) {
            const x = rect.x0 + (rect.x1 - rect.x0) * (0.08 + 0.84 * random());
            stampStreak(drip, N, x, rect.y1 - (seamHalf + bevelWidth), panelHeight * (0.25 + 0.6 * random()), (2 + 5 * random()) * s);
        }
    }
    const stains = fbm(N, { basePeriod: 2, octaves: 3, seed: subSeed(seed, "stains") });

    for (let i = 0; i < height.length; i += 1) {
        height[i] += studs.field[i] - 0.15 * scratch[i] + (micro[i] - 0.5) * 0.03 + (labelMask[i] ? 0.03 : 0);
    }
    const { cavity, convexity } = cavityConvexity(height, N, 4 * s, 2.5, 3);

    const out = channels(N);
    // VIS-12: a slightly darker, less green grey than 0x8c918a (read as bathroom tiles).
    const paint = hexToRgb(0x84877f);
    const bare = hexToRgb(0x9a9c9e);
    const labelBase = hexToRgb(0xc9c6b8);
    const labelInk = hexToRgb(0x2b2b2b);
    for (let i = 0; i < height.length; i += 1) {
        const tone = tones[layout.panelId[i]];
        const label = labelMask[i];
        const wear = label ? 0 : smoothstep(0.55, 0.75, convexity[i] * 0.6 + fbm32[i] * 0.6);
        const metal = wear > 0.5;
        // Round 2: the broad stains moved to the surface shader (world space, baked-material.js
        // uTintStain.y): baked into the 2 m tile they repeated as the same dark blotch on every panel.
        const grime = cavity[i] * 0.7 + fbm4[i] * 0.3;
        const stain = smoothstep(0.52, 0.78, stains[i]);
        const shade = (1 - 0.55 * grime) * (1 - 0.25 * streak[i]) * (1 - 0.32 * drip[i]) * (1 - 0.04 * stain);
        let r;
        let g;
        let b;
        if (label === 1) {
            [r, g, b] = labelBase;
        } else if (label === 2) {
            [r, g, b] = labelInk;
        } else {
            r = mix(paint[0] * tone, bare[0], wear);
            g = mix(paint[1] * tone, bare[1], wear);
            b = mix(paint[2] * tone, bare[2], wear);
        }
        setColor(out, i, r * shade, g * shade, b * shade);
        if (metal) {
            out.rough[i] = clamp01(0.32 + 0.1 * grime);
        } else if (label) {
            out.rough[i] = 0.45;
        } else {
            out.rough[i] = clamp01(0.55 + 0.08 * (2 * fbmRough[i] - 1) + 0.15 * grime + 0.12 * drip[i] + 0.08 * stain);
        }
        out.metal[i] = metal ? 1 : 0;
        out.ao[i] = 1 - 0.6 * cavity[i];
    }
    return { height, ...out, normalStrength: 3 };
}

// --- floorPlate (2 m) ------------------------------------------------------

function teardropCells(N) {
    // 36 cells per tile at 1024 (pitch ≈ 28 px); even count keeps the
    // alternating orientation periodic, pitch stays ≥ 6 px.
    const target = 2 * Math.round(N / 56);
    const limit = 2 * Math.floor(N / 12);
    return Math.max(2, Math.min(target, limit));
}

function buildFloorPlate({ N, s, seed }) {
    const random = mulberry32(subSeed(seed, "random"));
    const layout = panelLayout(N, { cols: 2, rows: 2, splitChance: 0, seed: subSeed(seed, "layout") });
    const seamHalf = 2 * s;
    const bevelWidth = 4 * s;
    const height = bevel(layout.sdf, bevelWidth, seamHalf);

    // Recessed screws in the plate corners; teardrops stay clear of them.
    const screwRadius = 7 * s;
    const screwInset = 16 * s;
    const screwKeepOut = new Float32Array(N * N);
    const screws = new Float32Array(N * N);
    const slots = [];
    for (const rect of layout.rects) {
        for (const [x, y] of [
            [rect.x0 + screwInset, rect.y0 + screwInset],
            [rect.x1 - screwInset, rect.y0 + screwInset],
            [rect.x0 + screwInset, rect.y1 - screwInset],
            [rect.x1 - screwInset, rect.y1 - screwInset],
        ]) {
            stampDome(screws, N, x, y, screwRadius, 1);
            stampDome(screwKeepOut, N, x, y, screwRadius + 6 * s, 1);
            slots.push({ x, y, angle: random() * Math.PI });
        }
    }

    const cells = teardropCells(N);
    const pitch = N / cells;
    const a = pitch * (9 / 28);
    const bHalf = pitch * (2.5 / 28);
    const inner0 = seamHalf + bevelWidth;
    const tear = new Float32Array(N * N);
    const c45 = Math.SQRT1_2;
    for (let y = 0; y < N; y += 1) {
        const cy = Math.min(cells - 1, Math.floor((y + 0.5) / pitch));
        const ly = y + 0.5 - (cy + 0.5) * pitch;
        for (let x = 0; x < N; x += 1) {
            const cx = Math.min(cells - 1, Math.floor((x + 0.5) / pitch));
            const lx = x + 0.5 - (cx + 0.5) * pitch;
            const sign = (cx + cy) & 1 ? -1 : 1;
            const u = (lx + sign * ly) * c45;
            const v = (ly - sign * lx) * c45;
            const bb = Math.max(0.35, bHalf * (0.8 + 0.2 * (u / a)));
            const q = (u / a) * (u / a) + (v / bb) * (v / bb);
            if (q < 1) {
                const i = y * N + x;
                const t = 1 - q;
                const fade = smoothstep(inner0, inner0 + 2 * s + 1, layout.sdf[i]) * (1 - clamp01(screwKeepOut[i] * 4));
                tear[i] = t * (2 - t) * fade;
            }
        }
    }
    for (const slot of slots) {
        const dx = Math.cos(slot.angle);
        const dy = Math.sin(slot.angle);
        const length = screwRadius * 0.75;
        const steps = Math.max(2, Math.ceil(length * 4));
        for (let k = -steps; k <= steps; k += 1) {
            const t = (k / steps) * length;
            const index = wrapIndex(Math.floor(slot.y + dy * t), N) * N + wrapIndex(Math.floor(slot.x + dx * t), N);
            screws[index] = Math.max(screws[index], 1.5);
        }
    }
    for (let i = 0; i < height.length; i += 1) {
        height[i] += 0.5 * tear[i] - 0.3 * screws[i];
    }
    const { cavity } = cavityConvexity(height, N, 3 * s, 2.5, 3);

    const fine = fbm(N, { basePeriod: 32, octaves: 4, seed: subSeed(seed, "fine") });
    const walk = fbm(N, { basePeriod: 2, octaves: 2, seed: subSeed(seed, "walk") });
    const low = fbm(N, { basePeriod: 2, octaves: 3, seed: subSeed(seed, "rust-low") });
    // VIS-12: period 10 on the 2 m tile made a regular orange "leopard" pattern; 4 cells give
    // larger, rarer blotches (gate 0.6 below), closer to dirty steel than orange paint.
    const cellsNoise = worley(N, { period: 4, seed: subSeed(seed, "rust-cells") });
    const detail = fbm(N, { basePeriod: 64, octaves: 3, seed: subSeed(seed, "rust-detail") });
    const grimeNoise = fbm(N, { basePeriod: 4, octaves: 4, seed: subSeed(seed, "grime") });

    const out = channels(N);
    const steel = hexToRgb(0x6e7072);
    const grime = hexToRgb(0x3a342c);
    const rustColor = hexToRgb(0x4a3b30);
    for (let i = 0; i < height.length; i += 1) {
        const polish = smoothstep(0.45, 0.7, walk[i]) * smoothstep(0.45, 0.9, tear[i]);
        // Worley proximity mixed with high frequency noise gives ragged rust
        // blotches (no round dots), gated by low frequency noise, plus rust
        // creeping out of the grooves.
        const spot = raggedSpot(cellsNoise.f1[i], detail[i], 0.4, 0.59);
        const rustAmount = spot * smoothstep(0.6, 0.8, low[i])
            + cavity[i] * 0.5 * smoothstep(0.6, 0.8, low[i]) * (0.4 + detail[i]);
        // Full rust (roughness) everywhere it grows; only its core changes the colour.
        const rust = smoothstep(0.35, 0.65, rustAmount);
        const rustTint = 0.7 * smoothstep(0.5, 0.8, rustAmount);
        const tone = (0.94 + 0.08 * fine[i]) * (1 + 0.12 * polish);
        const dirt = 0.5 * cavity[i] + 0.18 * smoothstep(0.45, 0.85, grimeNoise[i]);
        const rustTone = 0.7 + 0.45 * detail[i];
        const r = mix(mix(steel[0] * tone, grime[0], dirt), rustColor[0] * rustTone, rustTint);
        const g = mix(mix(steel[1] * tone, grime[1], dirt), rustColor[1] * rustTone, rustTint);
        const b = mix(mix(steel[2] * tone, grime[2], dirt), rustColor[2] * rustTone, rustTint);
        setColor(out, i, r, g, b);
        let rough = 0.48 - 0.2 * polish;
        rough = mix(rough, 0.85, cavity[i]);
        rough = mix(rough, 0.85, rust);
        out.rough[i] = clamp01(rough);
        out.metal[i] = rustTint > 0.45 ? 0.3 : 1;
        out.ao[i] = 1 - 0.7 * cavity[i];
    }
    return { height, ...out, normalStrength: 3 };
}

// --- ceilingPanel (2 m) ----------------------------------------------------

function buildCeilingPanel({ N, s, seed }) {
    const random = mulberry32(subSeed(seed, "random"));
    const layout = panelLayout(N, { cols: 2, rows: 4, splitChance: 0, seed: subSeed(seed, "layout") });
    const seamHalf = 1.5 * s;
    const bevelWidth = 4 * s;
    const height = bevel(layout.sdf, bevelWidth, seamHalf);
    const holes = new Float32Array(N * N);
    const pitch = 10 * s;
    const radius = 2.5 * s;
    const border = 24 * s;
    for (const rect of layout.rects) {
        const ix0 = rect.x0 + border;
        const ix1 = rect.x1 - border;
        const iy0 = rect.y0 + border;
        const iy1 = rect.y1 - border;
        if (ix1 <= ix0 || iy1 <= iy0) {
            continue;
        }
        if (pitch < 2) {
            // Holes below the pixel pitch: average coverage instead of aliasing.
            const coverage = Math.min(1, (Math.PI * radius * radius) / (pitch * pitch));
            for (let y = Math.ceil(iy0 - 0.5); y < iy1 - 0.5; y += 1) {
                for (let x = Math.ceil(ix0 - 0.5); x < ix1 - 0.5; x += 1) {
                    holes[y * N + x] = coverage;
                }
            }
            continue;
        }
        const nx = Math.floor((ix1 - ix0) / pitch) + 1;
        const ny = Math.floor((iy1 - iy0) / pitch) + 1;
        const ox = ix0 + (ix1 - ix0 - (nx - 1) * pitch) / 2;
        const oy = iy0 + (iy1 - iy0 - (ny - 1) * pitch) / 2;
        const reach = Math.ceil(radius + 1);
        for (let j = 0; j < ny; j += 1) {
            const cy = oy + j * pitch;
            for (let i = 0; i < nx; i += 1) {
                const cx = ox + i * pitch;
                for (let y = Math.floor(cy) - reach; y <= Math.floor(cy) + reach; y += 1) {
                    for (let x = Math.floor(cx) - reach; x <= Math.floor(cx) + reach; x += 1) {
                        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
                        const value = clamp01(radius + 0.5 - d);
                        const index = wrapIndex(y, N) * N + wrapIndex(x, N);
                        if (value > holes[index]) {
                            holes[index] = value;
                        }
                    }
                }
            }
        }
    }
    const fine = fbm(N, { basePeriod: 16, octaves: 3, seed: subSeed(seed, "fine") });
    const tones = layout.rects.map(() => 1 + 0.03 * (2 * random() - 1));
    for (let i = 0; i < height.length; i += 1) {
        height[i] += -0.6 * holes[i] + (fine[i] - 0.5) * 0.02;
    }
    const { cavity } = cavityConvexity(height, N, 3 * s, 2.5, 3);
    const out = channels(N);
    const base = hexToRgb(0x4a4e50);
    for (let i = 0; i < height.length; i += 1) {
        const shade = tones[layout.panelId[i]] * (0.95 + 0.1 * fine[i]) * (1 - 0.85 * holes[i]) * (1 - 0.3 * cavity[i]);
        setColor(out, i, base[0] * shade, base[1] * shade, base[2] * shade);
        out.rough[i] = clamp01(0.7 + 0.06 * (2 * fine[i] - 1));
        out.metal[i] = 0;
        out.ao[i] = 1 - 0.5 * cavity[i];
    }
    return { height, ...out, normalStrength: 2.5 };
}

// --- darkMetal (1 m) -------------------------------------------------------

function buildDarkMetal({ N, s, seed }) {
    const fine = fbm(N, { basePeriod: 16, octaves: 5, seed: subSeed(seed, "fine") });
    const chipNoise = fbm(N, { basePeriod: 8, octaves: 4, seed: subSeed(seed, "chips") });
    // Round 2 (realism review): few, larger, darker chips. Period 12 with a low threshold and
    // bright bare metal (0x7f8386, metal 1, roughness 0.35) on the 0x3b3f42 paint read as white
    // confetti or glitter up close and under the flashlight.
    const cells = worley(N, { period: 5, seed: subSeed(seed, "cells") });
    const detail = fbm(N, { basePeriod: 64, octaves: 3, seed: subSeed(seed, "chip-detail") });
    const scratch = scratches(N, {
        count: 12, minLength: 30 * s, maxLength: 120 * s, widthPx: Math.max(0.35, 1.2 * s), seed: subSeed(seed, "scratches"),
    });
    const chip = new Float32Array(N * N);
    const height = new Float32Array(N * N);
    for (let i = 0; i < height.length; i += 1) {
        const threshold = mix(0.86, 0.72, smoothstep(0.45, 0.85, chipNoise[i]));
        const c = raggedSpot(cells.f1[i], detail[i], 0.45, threshold);
        chip[i] = Math.max(c, smoothstep(0.6, 0.8, scratch[i]));
        height[i] = 0.05 * fine[i] - 0.1 * chip[i] - 0.05 * scratch[i];
    }
    const { cavity } = cavityConvexity(height, N, 3 * s, 3, 3);
    const out = channels(N);
    const base = hexToRgb(0x3b3f42);
    const chipColor = hexToRgb(0x55595c);
    for (let i = 0; i < height.length; i += 1) {
        const tone = 0.94 + 0.12 * fine[i];
        const shade = 1 - 0.35 * cavity[i];
        const r = mix(base[0] * tone, chipColor[0], chip[i]) * shade;
        const g = mix(base[1] * tone, chipColor[1], chip[i]) * shade;
        const b = mix(base[2] * tone, chipColor[2], chip[i]) * shade;
        setColor(out, i, r, g, b);
        const bare = chip[i] > 0.5;
        out.rough[i] = bare ? 0.5 : clamp01(0.5 + 0.06 * (2 * fine[i] - 1));
        out.metal[i] = bare ? 0.85 : 0.2;
        out.ao[i] = 1 - 0.4 * cavity[i];
    }
    return { height, ...out, normalStrength: 2 };
}

// --- hazardPaint (1 m) -----------------------------------------------------

function buildHazardPaint({ N, s, seed }) {
    const pairs = 4; // 4 stripe pairs per tile → stripes ≈ 8.8 cm wide at 45°
    const period = N / pairs;
    const wearNoise = fbm(N, { basePeriod: 8, octaves: 5, seed: subSeed(seed, "wear") });
    const low = fbm(N, { basePeriod: 4, octaves: 3, seed: subSeed(seed, "dirt") });
    const cells = worley(N, { period: 16, seed: subSeed(seed, "cells") });
    const detail = fbm(N, { basePeriod: 64, octaves: 3, seed: subSeed(seed, "chip-detail") });
    const scratch = scratches(N, {
        count: 30, minLength: 30 * s, maxLength: 120 * s, widthPx: Math.max(0.35, 1.2 * s), seed: subSeed(seed, "scratches"),
    });
    const chip = new Float32Array(N * N);
    const height = new Float32Array(N * N);
    for (let i = 0; i < height.length; i += 1) {
        const threshold = mix(0.68, 0.5, smoothstep(0.35, 0.75, wearNoise[i]));
        const c = raggedSpot(cells.f1[i], detail[i], 0.5, threshold);
        chip[i] = Math.max(c, smoothstep(0.8, 0.86, wearNoise[i]), smoothstep(0.5, 0.7, scratch[i]));
        height[i] = 0.1 * (1 - chip[i]) + 0.02 * wearNoise[i];
    }
    const { cavity } = cavityConvexity(height, N, 2 * s, 3, 3);
    const out = channels(N);
    const yellow = hexToRgb(0xc9a227);
    const black = hexToRgb(0x1b1b1b);
    const bare = hexToRgb(0x8a8d90);
    const perpendicular = period / Math.SQRT2;
    for (let y = 0; y < N; y += 1) {
        for (let x = 0; x < N; x += 1) {
            const i = y * N + x;
            const frac = ((x + y + 1) % period) / period;
            let c = Math.abs(frac - 0.25);
            if (c > 0.5) {
                c = 1 - c;
            }
            const stripe = clamp01((0.25 - c) * perpendicular + 0.5);
            const dirt = cavity[i] * 0.6 + low[i] * 0.4;
            const shade = 1 - 0.45 * dirt;
            const r = mix(mix(black[0], yellow[0], stripe), bare[0], chip[i]) * shade;
            const g = mix(mix(black[1], yellow[1], stripe), bare[1], chip[i]) * shade;
            const b = mix(mix(black[2], yellow[2], stripe), bare[2], chip[i]) * shade;
            setColor(out, i, r, g, b);
            const metal = chip[i] > 0.5;
            out.rough[i] = metal ? 0.35 : clamp01(0.6 + 0.05 * (2 * wearNoise[i] - 1));
            out.metal[i] = metal ? 1 : 0;
            out.ao[i] = 1 - 0.4 * cavity[i];
        }
    }
    return { height, ...out, normalStrength: 2 };
}

// --- helpers of the secondary sets ---------------------------------------

// Periodic value noise on a periodX × periodY lattice (anisotropic, e.g. brushed metal).
function stretchedNoise(N, periodX, periodY, seed) {
    const random = mulberry32(seed);
    const lattice = new Float32Array(periodX * periodY);
    for (let i = 0; i < lattice.length; i += 1) {
        lattice[i] = random();
    }
    const field = new Float32Array(N * N);
    for (let y = 0; y < N; y += 1) {
        const v = ((y + 0.5) / N) * periodY;
        const y0 = Math.floor(v);
        const ty = smoothstep(0, 1, v - y0);
        const r0 = wrapIndex(y0, periodY) * periodX;
        const r1 = wrapIndex(y0 + 1, periodY) * periodX;
        for (let x = 0; x < N; x += 1) {
            const u = ((x + 0.5) / N) * periodX;
            const x0 = Math.floor(u);
            const tx = smoothstep(0, 1, u - x0);
            const a = wrapIndex(x0, periodX);
            const b = wrapIndex(x0 + 1, periodX);
            const top = mix(lattice[r0 + a], lattice[r0 + b], tx);
            const bottom = mix(lattice[r1 + a], lattice[r1 + b], tx);
            field[y * N + x] = mix(top, bottom, ty);
        }
    }
    return field;
}

// Pixel coverage of periodic bars (1D box filter): bars `width` px wide every
// `pitch` px, centred on multiples of `pitch`.
function barCoverage(x, pitch, width) {
    if (pitch < 2) {
        return Math.min(1, width / pitch);
    }
    const half = width / 2;
    let covered = 0;
    const first = Math.floor((x - half) / pitch);
    const last = Math.floor((x + 1 + half) / pitch);
    for (let k = first; k <= last; k += 1) {
        const c = k * pitch;
        covered += Math.max(0, Math.min(x + 1, c + half) - Math.max(x, c - half));
    }
    return Math.min(1, covered);
}

// Rounded bar profile (0..1) at the pixel centre, falling back to coverage for sub-pixel bars.
function barProfile(x, pitch, width) {
    if (width < 1.5 || pitch < 2) {
        return barCoverage(x, pitch, width);
    }
    const centre = x + 0.5;
    const d = Math.abs(centre - Math.round(centre / pitch) * pitch);
    const q = d / (width / 2);
    return q >= 1 ? 0 : Math.sqrt(1 - q * q);
}

// --- bareMetal (1 m) -------------------------------------------------------

function buildBareMetal({ N, seed }) {
    const brushA = stretchedNoise(N, 4, 64, subSeed(seed, "brush-a"));
    const brushB = stretchedNoise(N, 8, 128, subSeed(seed, "brush-b"));
    const smudge = fbm(N, { basePeriod: 4, octaves: 4, seed: subSeed(seed, "smudge") });
    const height = new Float32Array(N * N);
    const out = channels(N);
    const base = hexToRgb(0xa4a7aa);
    for (let i = 0; i < height.length; i += 1) {
        const brush = 0.6 * brushA[i] + 0.4 * brushB[i];
        height[i] = 0.02 * brush;
        const smear = smoothstep(0.55, 0.85, smudge[i]);
        const shade = (0.94 + 0.12 * brush) * (1 - 0.15 * smear);
        setColor(out, i, base[0] * shade, base[1] * shade, base[2] * shade);
        out.rough[i] = clamp01(0.32 + 0.1 * (2 * brush - 1) + 0.12 * smear);
        out.metal[i] = 1;
        out.ao[i] = 1;
    }
    return { height, ...out, normalStrength: 1 };
}

// --- rubber (0.5 m) --------------------------------------------------------

function buildRubber({ N, s, seed }) {
    const micro = fbm(N, { basePeriod: 32, octaves: 3, seed: subSeed(seed, "micro") });
    const wear = fbm(N, { basePeriod: 4, octaves: 3, seed: subSeed(seed, "wear") });
    const height = new Float32Array(N * N);
    for (let i = 0; i < height.length; i += 1) {
        height[i] = 0.05 * micro[i];
    }
    const { cavity } = cavityConvexity(height, N, 2 * s, 4, 4);
    const out = channels(N);
    const base = hexToRgb(0x1e1f20);
    for (let i = 0; i < height.length; i += 1) {
        const shade = (0.96 + 0.08 * micro[i]) * (1 + 0.15 * smoothstep(0.6, 0.9, wear[i]));
        setColor(out, i, base[0] * shade, base[1] * shade, base[2] * shade);
        out.rough[i] = clamp01(0.82 + 0.04 * (2 * micro[i] - 1) - 0.08 * smoothstep(0.6, 0.9, wear[i]));
        out.metal[i] = 0;
        out.ao[i] = 1 - 0.2 * cavity[i];
    }
    return { height, ...out, normalStrength: 1.5 };
}

// --- grate (1 m) -----------------------------------------------------------

function buildGrate({ N, s, seed }) {
    const pitch = N / Math.max(1, Math.round(N / (32 * s))); // 32 bars per tile
    const crossPitch = N / Math.max(1, Math.round(N / (128 * s))); // 8 cross bars per tile
    const barWidth = 6 * s;
    const crossWidth = 8 * s;
    const dirt = fbm(N, { basePeriod: 4, octaves: 4, seed: subSeed(seed, "dirt") });
    const rust = fbm(N, { basePeriod: 16, octaves: 3, seed: subSeed(seed, "rust") });
    const height = new Float32Array(N * N);
    const alpha = new Float32Array(N * N);
    for (let y = 0; y < N; y += 1) {
        const crossCover = barCoverage(y, crossPitch, crossWidth);
        const crossHeight = 0.8 * barProfile(y, crossPitch, crossWidth);
        for (let x = 0; x < N; x += 1) {
            const i = y * N + x;
            const cover = Math.max(barCoverage(x, pitch, barWidth), crossCover);
            alpha[i] = cover;
            height[i] = Math.max(barProfile(x, pitch, barWidth), crossHeight) + 0.02 * dirt[i];
        }
    }
    const { cavity } = cavityConvexity(height, N, 3 * s, 2, 2);
    const out = channels(N);
    const zinc = hexToRgb(0x8b8f91);
    const grime = hexToRgb(0x4a4438);
    for (let i = 0; i < height.length; i += 1) {
        const g = clamp01(cavity[i] * 0.6 + smoothstep(0.5, 0.9, dirt[i]) * 0.5);
        const tone = 0.92 + 0.16 * rust[i];
        setColor(out, i, mix(zinc[0] * tone, grime[0], g), mix(zinc[1] * tone, grime[1], g), mix(zinc[2] * tone, grime[2], g));
        out.rough[i] = clamp01(0.5 + 0.2 * g);
        out.metal[i] = 1;
        out.ao[i] = 1 - 0.5 * cavity[i];
    }
    return { height, ...out, alpha, normalStrength: 2 };
}

// --- crate (1 m) -----------------------------------------------------------

function buildCrate({ N, s, seed }) {
    const waves = Math.max(1, Math.round(N / (64 * s))); // 16 corrugations per tile
    const rim = 40 * s;
    const dirt = fbm(N, { basePeriod: 4, octaves: 4, seed: subSeed(seed, "dirt") });
    const fine = fbm(N, { basePeriod: 32, octaves: 3, seed: subSeed(seed, "fine") });
    const scratch = scratches(N, {
        count: 20, minLength: 30 * s, maxLength: 140 * s, widthPx: Math.max(0.35, 1.2 * s), seed: subSeed(seed, "scratches"),
    });
    const height = new Float32Array(N * N);
    for (let y = 0; y < N; y += 1) {
        const edgeY = Math.min(y + 0.5, N - y - 0.5);
        for (let x = 0; x < N; x += 1) {
            const i = y * N + x;
            const edgeX = Math.min(x + 0.5, N - x - 0.5);
            const border = 1 - smoothstep(rim * 0.6, rim, Math.min(edgeX, edgeY));
            const wave = 0.5 + 0.5 * Math.sin((2 * Math.PI * waves * (x + 0.5)) / N);
            height[i] = mix(0.35 * wave, 0.6, border) - 0.08 * scratch[i] + 0.02 * fine[i];
        }
    }
    const { cavity } = cavityConvexity(height, N, 4 * s, 2, 2);
    const out = channels(N);
    const base = hexToRgb(0xb8b8b8);
    for (let i = 0; i < height.length; i += 1) {
        const grime = clamp01(cavity[i] * 0.7 + dirt[i] * 0.3);
        const shade = (0.95 + 0.1 * fine[i]) * (1 - 0.45 * grime) * (1 + 0.12 * scratch[i]);
        setColor(out, i, base[0] * shade, base[1] * shade, base[2] * shade);
        out.rough[i] = clamp01(0.55 + 0.05 * (2 * fine[i] - 1) + 0.1 * grime);
        out.metal[i] = 0;
        out.ao[i] = 1 - 0.4 * cavity[i];
    }
    return { height, ...out, normalStrength: 2 };
}

// --- barrelPaint (1 m) -----------------------------------------------------

function buildBarrelPaint({ N, s, seed }) {
    const dents = worley(N, { period: 5, seed: subSeed(seed, "dents") });
    const wearNoise = fbm(N, { basePeriod: 8, octaves: 5, seed: subSeed(seed, "wear") });
    const cells = worley(N, { period: 14, seed: subSeed(seed, "cells") });
    const detail = fbm(N, { basePeriod: 64, octaves: 3, seed: subSeed(seed, "chip-detail") });
    const dirt = fbm(N, { basePeriod: 4, octaves: 3, seed: subSeed(seed, "dirt") });
    const ribHalf = 14 * s;
    const ribs = [N / 3, (2 * N) / 3];
    const height = new Float32Array(N * N);
    for (let y = 0; y < N; y += 1) {
        let rib = 0;
        for (const centre of ribs) {
            const q = Math.abs(y + 0.5 - centre) / Math.max(1, ribHalf);
            rib = Math.max(rib, q < 1 ? 0.5 + 0.5 * Math.cos(Math.PI * q) : 0);
        }
        for (let x = 0; x < N; x += 1) {
            const i = y * N + x;
            const dent = 1 - smoothstep(0, 0.45, dents.f1[i]);
            height[i] = 0.5 * rib - 0.12 * dent * dent + 0.02 * wearNoise[i];
        }
    }
    const { cavity, convexity } = cavityConvexity(height, N, 4 * s, 3, 3);
    const out = channels(N);
    const paint = hexToRgb(0x8e1a22);
    const bare = hexToRgb(0x8a8d90);
    for (let i = 0; i < height.length; i += 1) {
        const threshold = mix(0.74, 0.58, smoothstep(0.4, 0.8, wearNoise[i]));
        const chip = Math.max(raggedSpot(cells.f1[i], detail[i], 0.45, threshold), smoothstep(0.55, 0.8, convexity[i] * 0.7 + wearNoise[i] * 0.4));
        const shade = 1 - 0.4 * clamp01(cavity[i] * 0.6 + dirt[i] * 0.4);
        setColor(out, i, mix(paint[0], bare[0], chip) * shade, mix(paint[1], bare[1], chip) * shade, mix(paint[2], bare[2], chip) * shade);
        const metal = chip > 0.5;
        out.rough[i] = metal ? 0.35 : clamp01(0.45 + 0.05 * (2 * wearNoise[i] - 1));
        out.metal[i] = metal ? 1 : 0;
        out.ao[i] = 1 - 0.4 * cavity[i];
    }
    return { height, ...out, normalStrength: 2.5 };
}

// --- organic (1 m) + organicGlands (emissive) ------------------------------

function buildOrganic({ N, s, seed }) {
    const ribsPerTile = Math.max(1, Math.round(N / (24 * s)));
    const warp = fbm(N, { basePeriod: 4, octaves: 3, seed: subSeed(seed, "warp") });
    const swell = fbm(N, { basePeriod: 8, octaves: 4, seed: subSeed(seed, "swell") });
    const cracks = worley(N, { period: 6, seed: subSeed(seed, "cracks") });
    const pores = worley(N, { period: 40, seed: subSeed(seed, "pores") });
    const glandCells = worley(N, { period: 7, seed: subSeed(seed, "glands") });
    const patches = fbm(N, { basePeriod: 3, octaves: 3, seed: subSeed(seed, "dry-patches") });
    const height = new Float32Array(N * N);
    const glands = new Float32Array(N * N);
    for (let y = 0; y < N; y += 1) {
        for (let x = 0; x < N; x += 1) {
            const i = y * N + x;
            const phase = (2 * Math.PI * ribsPerTile * (y + 0.5)) / N + 2 * Math.PI * 1.5 * (warp[i] - 0.5);
            const rib = (0.5 + 0.5 * Math.cos(phase)) * (0.6 + 0.4 * swell[i]);
            const crack = 1 - smoothstep(0.02, 0.07, cracks.f2[i] - cracks.f1[i]);
            const pore = 1 - smoothstep(0.05, 0.12, pores.f1[i]);
            height[i] = 0.4 * rib + 0.4 * swell[i] - 0.45 * crack - 0.1 * pore;
            // Sparse glands: one cell in three, soft round spots.
            if (glandCells.id[i] % 3 === 0) {
                glands[i] = 1 - smoothstep(0.03, 0.09, glandCells.f1[i]);
            }
        }
    }
    const { cavity, convexity } = cavityConvexity(height, N, 3 * s, 3, 3);
    const out = channels(N);
    for (let i = 0; i < height.length; i += 1) {
        // Grey luminance: the creature's vertex colours and material colour tint it.
        const lum = clamp01((0.62 + 0.18 * convexity[i] + 0.06 * swell[i]) * (1 - 0.55 * cavity[i]));
        setColor(out, i, lum, lum, lum);
        // Round 2: wet ridges (0.3) against matte cavities and dry patches (up to 0.95). The
        // old 0.35–0.6 under a creature's roughness 0.28 gave one even gloss (vinyl look).
        const dry = smoothstep(0.5, 0.68, patches[i]);
        out.rough[i] = clamp01(mix(0.3, 0.72, smoothstep(0.05, 0.5, cavity[i])) + 0.3 * dry + 0.05 * (2 * swell[i] - 1));
        out.metal[i] = 0;
        out.ao[i] = 1 - 0.6 * cavity[i];
    }
    return { height, ...out, emissive: glands, normalStrength: 3 };
}

// --- resin (1 m) -----------------------------------------------------------

function buildResin({ N, s, seed }) {
    const warp = fbm(N, { basePeriod: 4, octaves: 4, seed: subSeed(seed, "warp") });
    const veinA = fbm(N, { basePeriod: 4, octaves: 5, seed: subSeed(seed, "vein-a") });
    const veinB = fbm(N, { basePeriod: 8, octaves: 4, seed: subSeed(seed, "vein-b") });
    const height = new Float32Array(N * N);
    const vein = new Float32Array(N * N);
    for (let i = 0; i < height.length; i += 1) {
        const ridged = 1 - Math.abs(2 * mix(veinA[i], veinB[i], warp[i]) - 1);
        vein[i] = smoothstep(0.86, 0.97, ridged);
        height[i] = 0.3 * warp[i] + 0.25 * vein[i];
    }
    const { cavity } = cavityConvexity(height, N, 3 * s, 3, 3);
    const out = channels(N);
    const base = hexToRgb(0x2a2520);
    const veinColor = hexToRgb(0x4a3b2c);
    for (let i = 0; i < height.length; i += 1) {
        const shade = (0.9 + 0.2 * warp[i]) * (1 - 0.3 * cavity[i]);
        setColor(out, i, mix(base[0], veinColor[0], vein[i]) * shade, mix(base[1], veinColor[1], vein[i]) * shade, mix(base[2], veinColor[2], vein[i]) * shade);
        out.rough[i] = clamp01(0.25 + 0.08 * (2 * warp[i] - 1) + 0.1 * cavity[i]);
        out.metal[i] = 0;
        out.ao[i] = 1 - 0.5 * cavity[i];
    }
    return { height, ...out, normalStrength: 2 };
}

// --- glassDirt (1 m) -------------------------------------------------------

function buildGlassDirt({ N, seed }) {
    const smudge = fbm(N, { basePeriod: 3, octaves: 5, seed: subSeed(seed, "smudge") });
    const drops = worley(N, { period: 18, seed: subSeed(seed, "drops") });
    const streaks = stretchedNoise(N, 24, 3, subSeed(seed, "streaks"));
    const height = new Float32Array(N * N);
    const out = channels(N);
    for (let i = 0; i < height.length; i += 1) {
        const drop = 1 - smoothstep(0.08, 0.2, drops.f1[i]);
        const dirt = clamp01(smoothstep(0.45, 0.85, smudge[i]) * 0.8 + 0.3 * smoothstep(0.6, 0.9, streaks[i]));
        height[i] = 0.1 * drop * drop + 0.01 * smudge[i];
        const lum = 1 - 0.18 * dirt;
        setColor(out, i, lum, lum, lum);
        out.rough[i] = clamp01(0.05 + 0.35 * dirt);
        out.metal[i] = 0;
        out.ao[i] = 1;
    }
    return { height, ...out, normalStrength: 1 };
}

// tile: metres per texture repeat; metalLevels: metalness values the recipe
// produces (used by tests; anything else appears only on mask edges);
// placeholder: flat values the TextureLibrary shows until the set is generated.
// emissiveScale: the set has an emissive mask (alpha-free grey RGBA) at size × scale.
function recipe(tile, metalLevels, build, placeholder, { emissiveScale = 0 } = {}) {
    return Object.freeze({
        tile,
        metalLevels: Object.freeze(metalLevels),
        build,
        placeholder: Object.freeze(placeholder),
        emissiveScale,
    });
}

export const RECIPES = Object.freeze({
    hullPanel: recipe(2, [0, 1], buildHullPanel, { albedo: 0x858a83, roughness: 0.6, metalness: 0 }),
    floorPlate: recipe(2, [1, 0.2], buildFloorPlate, { albedo: 0x5f6163, roughness: 0.52, metalness: 1 }),
    ceilingPanel: recipe(2, [0], buildCeilingPanel, { albedo: 0x3f4345, roughness: 0.7, metalness: 0 }),
    darkMetal: recipe(1, [0.2, 1], buildDarkMetal, { albedo: 0x383c3f, roughness: 0.5, metalness: 0.2 }),
    hazardPaint: recipe(1, [0, 1], buildHazardPaint, { albedo: 0x6a5822, roughness: 0.6, metalness: 0 }),
    bareMetal: recipe(1, [1], buildBareMetal, { albedo: 0xa0a3a6, roughness: 0.35, metalness: 1 }),
    rubber: recipe(0.5, [0], buildRubber, { albedo: 0x1e1f20, roughness: 0.82, metalness: 0 }),
    grate: recipe(1, [1], buildGrate, { albedo: 0x7d8082, roughness: 0.55, metalness: 1 }),
    crate: recipe(1, [0], buildCrate, { albedo: 0xa3a3a3, roughness: 0.58, metalness: 0 }),
    barrelPaint: recipe(1, [0, 1], buildBarrelPaint, { albedo: 0x83252b, roughness: 0.45, metalness: 0 }),
    organic: recipe(1, [0], buildOrganic, { albedo: 0x8c8c8c, roughness: 0.45, metalness: 0 }, { emissiveScale: 0.5 }),
    resin: recipe(1, [0], buildResin, { albedo: 0x2c2722, roughness: 0.28, metalness: 0 }),
    glassDirt: recipe(1, [0], buildGlassDirt, { albedo: 0xf2f2f2, roughness: 0.12, metalness: 0 }),
});

export const RECIPE_NAMES = Object.freeze(Object.keys(RECIPES));

export function generateRecipe(name, { size, ormSize = size, seed = recipeSeed(name), includeHeight = false } = {}) {
    const recipe = RECIPES[name];
    if (!recipe) {
        throw new Error(`Unknown texture recipe: ${name}`);
    }
    const N = Math.round(size);
    if (!(N >= 8)) {
        throw new Error(`Texture size must be at least 8, got ${size}`);
    }
    const M = Math.round(ormSize);
    if (!(M >= 1) || N % M !== 0) {
        throw new Error(`ORM size ${ormSize} must divide texture size ${N}`);
    }
    const layers = recipe.build({ N, s: N / 1024, seed: seed >>> 0 });
    const normals = normalFromHeight(layers.height, N, layers.normalStrength * (N / 1024));
    const result = {
        name,
        size: N,
        ormSize: M,
        seed: seed >>> 0,
        albedo: encodeAlbedo(layers.r, layers.g, layers.b, layers.alpha ?? null),
        normal: encodeNormal(normals),
        orm: encodeOrm(downsample(layers.ao, N, M), downsample(layers.rough, N, M), downsample(layers.metal, N, M)),
    };
    if (recipe.emissiveScale && layers.emissive) {
        const E = emissiveSizeFor(N, recipe.emissiveScale);
        const mask = downsample(layers.emissive, N, E);
        result.emissive = encodeAlbedo(mask, mask, mask);
        result.emissiveSize = E;
    }
    if (includeHeight) {
        result.height = layers.height;
    }
    return result;
}

/** Size of a set's emissive mask (organicGlands: half resolution, 04 §7.4). */
export function emissiveSizeFor(size, scale = 0.5) {
    return Math.max(1, Math.round(size * scale));
}
