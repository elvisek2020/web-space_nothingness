// [D] Procedural atlases of the effects (04 §10.1, §10.2): 4 × 4 tiles each.
// Pure (no `three`, no DOM, relative imports only): the main thread wraps the
// returned RGBA bytes in DataTextures; Vitest checks layout and determinism.
//
// Particle atlas (04 §10.1): RGB = shading of the sprite (white = colour as given),
// A = coverage. Tiles: 0–3 smoke puffs, 4 spark (streak along v), 5–6 flash stars,
// 7 ember, 8 droplet, 9 fragment, 10 ring, 11–12 flame, 13 steam, 14 dust, 15 disc.
//
// Multiply decal atlas (04 §10.2): RGB = factor the surface is multiplied by
// (white = unchanged; tiles fade to white at their border). Lit decal atlas:
// sRGB-free linear albedo + alpha; its emissive mask marks the acid tiles.
import { mulberry32, subSeed } from "../textures/noise.js";

export const ATLAS_TILES = 4;

export const PARTICLE_TILES = Object.freeze({
    smoke0: 0, smoke1: 1, smoke2: 2, smoke3: 3,
    spark: 4, star4: 5, star6: 6, ember: 7,
    droplet: 8, fragment: 9, ring: 10, flame0: 11,
    flame1: 12, steam: 13, dust: 14, disc: 15,
});

// Decal kinds (04 §10.2): atlas, tiles (variants), size range in metres.
export const DECAL_KINDS = Object.freeze({
    pulseScorch: Object.freeze({ atlas: "multiply", tiles: Object.freeze([0, 1]), size: Object.freeze([0.14, 0.14]) }),
    bulletHole: Object.freeze({ atlas: "multiply", tiles: Object.freeze([2, 3]), size: Object.freeze([0.06, 0.06]) }),
    soot: Object.freeze({ atlas: "multiply", tiles: Object.freeze([4, 5]), size: Object.freeze([0.4, 0.6]) }),
    blastMark: Object.freeze({ atlas: "multiply", tiles: Object.freeze([6]), size: Object.freeze([2.4, 2.4]) }),
    rust: Object.freeze({ atlas: "multiply", tiles: Object.freeze([7, 8]), size: Object.freeze([0.5, 2.0]) }),
    grime: Object.freeze({ atlas: "multiply", tiles: Object.freeze([9, 10, 11]), size: Object.freeze([0.5, 2.0]) }),
    scuff: Object.freeze({ atlas: "multiply", tiles: Object.freeze([12, 13]), size: Object.freeze([0.4, 1.2]) }),
    acid: Object.freeze({ atlas: "lit", tiles: Object.freeze([0, 1, 2]), size: Object.freeze([0.4, 0.9]) }),
    oil: Object.freeze({ atlas: "lit", tiles: Object.freeze([3, 4, 5]), size: Object.freeze([0.8, 1.6]) }),
    puddle: Object.freeze({ atlas: "lit", tiles: Object.freeze([6, 7, 8]), size: Object.freeze([1.0, 2.2]) }),
    blood: Object.freeze({ atlas: "lit", tiles: Object.freeze([9, 10, 11]), size: Object.freeze([0.4, 1.0]) }),
});

export const DECAL_KIND_NAMES = Object.freeze(Object.keys(DECAL_KINDS));

const ATLAS_SEED = 0x0f1a7a5;

/** UV offset (lower-left corner, 0..1) of tile `index` in a 4 × 4 atlas; row 0 = v 0. */
export function tileOffset(index, out = [0, 0]) {
    const tile = ((Math.floor(index) % 16) + 16) % 16;
    out[0] = (tile % ATLAS_TILES) / ATLAS_TILES;
    out[1] = Math.floor(tile / ATLAS_TILES) / ATLAS_TILES;
    return out;
}

function clamp01(value) {
    return value < 0 ? 0 : value > 1 ? 1 : value;
}

function smoothstep(edge0, edge1, value) {
    const t = clamp01((value - edge0) / (edge1 - edge0));
    return t * t * (3 - 2 * t);
}

/** Small tileable value-noise field (period cells over the tile), for organic edges. */
function noiseField(size, period, seed) {
    const random = mulberry32(seed);
    const lattice = new Float32Array(period * period);
    for (let i = 0; i < lattice.length; i += 1) lattice[i] = random();
    const field = new Float32Array(size * size);
    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            const u = (x / size) * period;
            const v = (y / size) * period;
            const x0 = Math.floor(u);
            const y0 = Math.floor(v);
            const tx = u - x0;
            const ty = v - y0;
            const sx = tx * tx * (3 - 2 * tx);
            const sy = ty * ty * (3 - 2 * ty);
            const i00 = (y0 % period) * period + (x0 % period);
            const i10 = (y0 % period) * period + ((x0 + 1) % period);
            const i01 = ((y0 + 1) % period) * period + (x0 % period);
            const i11 = ((y0 + 1) % period) * period + ((x0 + 1) % period);
            const a = lattice[i00] + (lattice[i10] - lattice[i00]) * sx;
            const b = lattice[i01] + (lattice[i11] - lattice[i01]) * sx;
            field[y * size + x] = a + (b - a) * sy;
        }
    }
    return field;
}

/** Sum of noise octaves normalised to 0..1. */
function fractal(size, seed, periods) {
    const out = new Float32Array(size * size);
    let amplitude = 1;
    let total = 0;
    periods.forEach((period, octave) => {
        const field = noiseField(size, period, subSeed(seed, `o${octave}`));
        for (let i = 0; i < out.length; i += 1) out[i] += field[i] * amplitude;
        total += amplitude;
        amplitude *= 0.5;
    });
    for (let i = 0; i < out.length; i += 1) out[i] /= total;
    return out;
}

/**
 * Writes tile `index` of a 4 × 4 atlas of `size` pixels with `shader(u, v, out)`,
 * u, v ∈ [−1, 1] centred in the tile (v up), out = [r, g, b, a] in 0..1.
 */
function paintTile(data, size, index, shader) {
    const tileSize = size / ATLAS_TILES;
    const [ou, ov] = tileOffset(index);
    const x0 = Math.round(ou * size);
    const y0 = Math.round(ov * size);
    const rgba = [0, 0, 0, 0];
    for (let ty = 0; ty < tileSize; ty += 1) {
        for (let tx = 0; tx < tileSize; tx += 1) {
            const u = ((tx + 0.5) / tileSize) * 2 - 1;
            const v = ((ty + 0.5) / tileSize) * 2 - 1;
            rgba[0] = 1;
            rgba[1] = 1;
            rgba[2] = 1;
            rgba[3] = 0;
            shader(u, v, rgba, tx, ty);
            const offset = ((y0 + ty) * size + (x0 + tx)) * 4;
            data[offset] = Math.round(clamp01(rgba[0]) * 255);
            data[offset + 1] = Math.round(clamp01(rgba[1]) * 255);
            data[offset + 2] = Math.round(clamp01(rgba[2]) * 255);
            data[offset + 3] = Math.round(clamp01(rgba[3]) * 255);
        }
    }
}

function validSize(size) {
    const value = Math.max(32, Math.floor(Number(size) || 0));
    return value - (value % (ATLAS_TILES * 2));
}

/**
 * Particle atlas (04 §10.1), `size` × `size` RGBA (512 in production, smaller in tests).
 * @returns {{ size: number, tiles: number, data: Uint8Array }}
 */
export function generateParticleAtlas(size = 512, seed = ATLAS_SEED) {
    const n = validSize(size);
    const tileSize = n / ATLAS_TILES;
    const data = new Uint8Array(n * n * 4);
    // Smoke puffs: soft blobs with a lumpy noise border and a lighter top.
    for (let variant = 0; variant < 4; variant += 1) {
        const noise = fractal(tileSize, subSeed(seed, `smoke${variant}`), [3, 6, 12]);
        paintTile(data, n, PARTICLE_TILES.smoke0 + variant, (u, v, out, tx, ty) => {
            const r = Math.hypot(u, v);
            const lump = noise[ty * tileSize + tx];
            const edge = 0.62 + lump * 0.38;
            const density = smoothstep(edge, edge * 0.35, r) * (0.55 + lump * 0.45);
            const shade = 0.72 + 0.28 * clamp01(v * 0.5 + 0.5) - (1 - lump) * 0.12;
            out[0] = shade;
            out[1] = shade;
            out[2] = shade;
            out[3] = density;
        });
    }
    // Spark: thin streak along v (the stretched billboard maps v to the velocity).
    paintTile(data, n, PARTICLE_TILES.spark, (u, v, out) => {
        const core = Math.exp(-(u * u) / 0.012 - (v * v) / 0.5);
        out[3] = clamp01(core * 1.4);
    });
    // Flash stars (4 and 6 points).
    [[PARTICLE_TILES.star4, 4], [PARTICLE_TILES.star6, 6]].forEach(([tile, points]) => {
        paintTile(data, n, tile, (u, v, out) => {
            const r = Math.hypot(u, v);
            const angle = Math.atan2(v, u);
            const spikes = Math.pow(Math.abs(Math.cos(angle * points * 0.5)), 24);
            const rays = spikes * Math.exp(-r * 3.2);
            const core = Math.exp(-r * r * 22);
            out[3] = clamp01(core + rays * 0.9 + Math.exp(-r * 5) * 0.25);
        });
    });
    // Ember: hot dot with a halo.
    paintTile(data, n, PARTICLE_TILES.ember, (u, v, out) => {
        const r = Math.hypot(u, v);
        out[3] = clamp01(Math.exp(-r * r * 40) + Math.exp(-r * 4) * 0.35);
    });
    // Droplet: round with a highlight (lit by the shader).
    paintTile(data, n, PARTICLE_TILES.droplet, (u, v, out) => {
        const r = Math.hypot(u, v * 0.85 + 0.05);
        const highlight = Math.exp(-((u + 0.3) ** 2 + (v - 0.3) ** 2) * 18);
        const shade = 0.7 + highlight * 0.3;
        out[0] = shade;
        out[1] = shade;
        out[2] = shade;
        out[3] = smoothstep(0.75, 0.6, r);
    });
    // Fragment: irregular chunk of chitin (lit, opaque-ish).
    const chunk = fractal(tileSize, subSeed(seed, "fragment"), [4, 8]);
    paintTile(data, n, PARTICLE_TILES.fragment, (u, v, out, tx, ty) => {
        const angle = Math.atan2(v, u);
        const radius = 0.55 + 0.2 * Math.sin(angle * 3 + 1.3) + 0.1 * Math.sin(angle * 7);
        const r = Math.hypot(u, v);
        const shade = 0.55 + chunk[ty * tileSize + tx] * 0.45 + clamp01(v) * 0.15;
        out[0] = shade;
        out[1] = shade;
        out[2] = shade;
        out[3] = smoothstep(radius, radius - 0.08, r);
    });
    // Ring.
    paintTile(data, n, PARTICLE_TILES.ring, (u, v, out) => {
        const r = Math.hypot(u, v);
        out[3] = clamp01(Math.exp(-((r - 0.72) ** 2) / 0.006));
    });
    // Flames: teardrops with noisy tongues (bright core).
    for (let variant = 0; variant < 2; variant += 1) {
        const noise = fractal(tileSize, subSeed(seed, `flame${variant}`), [4, 8, 16]);
        paintTile(data, n, PARTICLE_TILES.flame0 + variant, (u, v, out, tx, ty) => {
            const lump = noise[ty * tileSize + tx];
            const width = 0.55 * clamp01(1 - (v + 1) * 0.42) + 0.05;
            const shape = smoothstep(width + 0.12, width * 0.4, Math.abs(u) + (lump - 0.5) * 0.35);
            const vertical = smoothstep(-0.95, -0.6, v) * smoothstep(1.0, 0.2, v + (lump - 0.5) * 0.5);
            const coverage = shape * vertical;
            out[0] = 1;
            out[1] = 0.75 + coverage * 0.25;
            out[2] = 0.55 + coverage * 0.45;
            out[3] = clamp01(coverage * (0.75 + lump * 0.5));
        });
    }
    // Steam: wispy, thin coverage.
    const wisps = fractal(tileSize, subSeed(seed, "steam"), [2, 5, 10, 20]);
    paintTile(data, n, PARTICLE_TILES.steam, (u, v, out, tx, ty) => {
        const r = Math.hypot(u, v);
        const w = wisps[ty * tileSize + tx];
        out[3] = clamp01(smoothstep(1.0, 0.2, r) * smoothstep(0.3, 0.8, w) * 0.85);
    });
    // Dust mote and disc.
    paintTile(data, n, PARTICLE_TILES.dust, (u, v, out) => {
        out[3] = clamp01(Math.exp(-(u * u + v * v) * 6));
    });
    paintTile(data, n, PARTICLE_TILES.disc, (u, v, out) => {
        out[3] = smoothstep(0.85, 0.7, Math.hypot(u, v));
    });
    return { size: n, tiles: ATLAS_TILES, data };
}

/**
 * Multiply decal atlas (04 §10.2): RGB = multiply factor, white border.
 * @returns {{ size: number, tiles: number, data: Uint8Array }}
 */
export function generateDecalMultiplyAtlas(size = 512, seed = ATLAS_SEED) {
    const n = validSize(size);
    const tileSize = n / ATLAS_TILES;
    const data = new Uint8Array(n * n * 4);
    const paintFactor = (tile, factorOf) => paintTile(data, n, tile, (u, v, out, tx, ty) => {
        const factor = clamp01(factorOf(u, v, tx, ty));
        out[0] = factor;
        out[1] = factor;
        out[2] = factor;
        out[3] = 1;
    });
    // Pulse scorch: dark core, burnt halo with radial streaks.
    for (let variant = 0; variant < 2; variant += 1) {
        const noise = fractal(tileSize, subSeed(seed, `scorch${variant}`), [4, 8, 16]);
        paintFactor(variant, (u, v, tx, ty) => {
            const r = Math.hypot(u, v);
            const angle = Math.atan2(v, u);
            const streaks = 0.5 + 0.5 * Math.sin(angle * (9 + variant * 4) + noise[ty * tileSize + tx] * 4);
            const burn = smoothstep(0.95, 0.15, r + (noise[ty * tileSize + tx] - 0.5) * 0.3) * (0.55 + streaks * 0.2);
            const core = smoothstep(0.32, 0.05, r);
            return 1 - burn * 0.75 - core * 0.2;
        });
    }
    // Bullet holes: dark pit with a lighter rim.
    for (let variant = 0; variant < 2; variant += 1) {
        paintFactor(2 + variant, (u, v) => {
            const r = Math.hypot(u, v * (1 + variant * 0.15));
            const pit = smoothstep(0.42, 0.3, r);
            const ring = Math.exp(-((r - 0.5) ** 2) / 0.01) * 0.25;
            const halo = smoothstep(0.95, 0.45, r) * 0.25;
            return 1 - pit * 0.85 - halo + ring * 0.15;
        });
    }
    // Soot: soft irregular dark cloud.
    for (let variant = 0; variant < 2; variant += 1) {
        const noise = fractal(tileSize, subSeed(seed, `soot${variant}`), [3, 6, 12, 24]);
        paintFactor(4 + variant, (u, v, tx, ty) => {
            const r = Math.hypot(u, v);
            const amount = smoothstep(1.0, 0.1, r + (noise[ty * tileSize + tx] - 0.5) * 0.6);
            return 1 - amount * 0.7;
        });
    }
    // Blast mark: large starburst of soot.
    const blast = fractal(tileSize, subSeed(seed, "blast"), [4, 8, 16, 32]);
    paintFactor(6, (u, v, tx, ty) => {
        const r = Math.hypot(u, v);
        const angle = Math.atan2(v, u);
        const rays = 0.5 + 0.5 * Math.sin(angle * 13 + blast[ty * tileSize + tx] * 6);
        const reach = 0.55 + rays * 0.4 + (blast[ty * tileSize + tx] - 0.5) * 0.25;
        const amount = smoothstep(reach, reach * 0.3, r);
        return 1 - amount * 0.82;
    });
    // Rust streaks (run downwards), grime blotches, scuffs.
    for (let variant = 0; variant < 2; variant += 1) {
        const noise = fractal(tileSize, subSeed(seed, `rust${variant}`), [2, 6, 18]);
        paintTile(data, n, 7 + variant, (u, v, out, tx, ty) => {
            const lump = noise[ty * tileSize + tx];
            const column = smoothstep(0.6, 0.0, Math.abs(u + (lump - 0.5) * 0.6));
            const run = smoothstep(1.0, -0.6, -v) * column * smoothstep(0.35, 0.7, lump + 0.25);
            const border = smoothstep(1.0, 0.75, Math.max(Math.abs(u), Math.abs(v)));
            const amount = run * border * 0.55;
            out[0] = 1 - amount * 0.45;
            out[1] = 1 - amount * 0.7;
            out[2] = 1 - amount * 0.9;
            out[3] = 1;
        });
    }
    for (let variant = 0; variant < 3; variant += 1) {
        const noise = fractal(tileSize, subSeed(seed, `grime${variant}`), [3, 7, 15]);
        paintFactor(9 + variant, (u, v, tx, ty) => {
            const r = Math.hypot(u, v);
            const lump = noise[ty * tileSize + tx];
            const amount = smoothstep(1.0, 0.3, r) * smoothstep(0.35, 0.75, lump);
            return 1 - amount * 0.45;
        });
    }
    for (let variant = 0; variant < 2; variant += 1) {
        const random = mulberry32(subSeed(seed, `scuff${variant}`));
        const strokes = Array.from({ length: 9 }, () => ({
            y: random() * 1.4 - 0.7,
            slope: (random() - 0.5) * 0.4,
            width: 0.01 + random() * 0.03,
            length: 0.4 + random() * 0.5,
        }));
        paintFactor(12 + variant, (u, v) => {
            let amount = 0;
            for (const stroke of strokes) {
                const d = Math.abs(v - stroke.y - u * stroke.slope);
                amount = Math.max(amount, Math.exp(-(d * d) / (stroke.width * stroke.width)) * smoothstep(stroke.length, 0, Math.abs(u)));
            }
            return 1 - amount * 0.35;
        });
    }
    // Contact shadows (decals.js ContactShadows): 14 = soft rounded box (dark inside 70 % of
    // the quad, fading to nothing at its edge), 15 = round blob under creatures.
    paintFactor(14, (u, v) => {
        const qx = Math.max(Math.abs(u) - 0.7, 0);
        const qy = Math.max(Math.abs(v) - 0.7, 0);
        const r = Math.min(1, Math.hypot(qx, qy) / 0.3);
        return 1 - 0.55 * (1 - smoothstep(0, 1, r));
    });
    paintFactor(15, (u, v) => 1 - 0.5 * smoothstep(1.0, 0.15, Math.hypot(u, v)));
    return { size: n, tiles: ATLAS_TILES, data };
}

/**
 * Lit decal atlases (04 §10.2): albedo + alpha and an emissive mask (acid glows).
 * @returns {{ size: number, tiles: number, albedo: Uint8Array, emissive: Uint8Array }}
 */
export function generateDecalLitAtlas(size = 512, seed = ATLAS_SEED) {
    const n = validSize(size);
    const tileSize = n / ATLAS_TILES;
    const albedo = new Uint8Array(n * n * 4);
    const emissive = new Uint8Array(n * n * 4);
    const paintPair = (tile, shader) => {
        paintTile(albedo, n, tile, (u, v, out, tx, ty) => shader(u, v, out, tx, ty, false));
        paintTile(emissive, n, tile, (u, v, out, tx, ty) => shader(u, v, out, tx, ty, true));
    };
    const splat = (tile, name, color, glow, alphaScale = 1) => {
        const noise = fractal(tileSize, subSeed(seed, name), [3, 6, 12, 24]);
        const random = mulberry32(subSeed(seed, `${name}-drops`));
        const drops = Array.from({ length: 7 }, () => ({
            x: random() * 1.4 - 0.7, y: random() * 1.4 - 0.7, r: 0.05 + random() * 0.12,
        }));
        paintPair(tile, (u, v, out, tx, ty, isEmissive) => {
            const lump = noise[ty * tileSize + tx];
            const r = Math.hypot(u, v);
            let cover = smoothstep(0.78, 0.55, r + (lump - 0.5) * 0.45);
            for (const drop of drops) {
                cover = Math.max(cover, smoothstep(drop.r, drop.r * 0.6, Math.hypot(u - drop.x, v - drop.y)));
            }
            if (isEmissive) {
                const value = glow * cover * (0.4 + lump * 0.6);
                out[0] = value;
                out[1] = value;
                out[2] = value;
                out[3] = 1;
                return;
            }
            const shade = 0.6 + lump * 0.6;
            out[0] = color[0] * shade;
            out[1] = color[1] * shade;
            out[2] = color[2] * shade;
            out[3] = cover * alphaScale;
        });
    };
    // Round 2: dark wet olive with a faint glow (was [0.045, 0.085, 0.01] at full glow: a flat
    // lime puddle); the low roughness of the decal material carries the wet look.
    [0, 1, 2].forEach((tile) => splat(tile, `acid${tile}`, [0.02, 0.035, 0.008], 0.3, 0.8));
    [3, 4, 5].forEach((tile) => splat(tile, `oil${tile}`, [0.02, 0.02, 0.025], 0, 0.9));
    [6, 7, 8].forEach((tile) => splat(tile, `puddle${tile}`, [0.05, 0.06, 0.065], 0, 0.55));
    [9, 10, 11].forEach((tile) => splat(tile, `blood${tile}`, [0.07, 0.11, 0.018], 0.05, 0.8));
    [12, 13, 14, 15].forEach((tile) => paintPair(tile, (u, v, out, tx, ty, isEmissive) => {
        out[0] = 0;
        out[1] = 0;
        out[2] = 0;
        out[3] = isEmissive ? 1 : 0;
    }));
    return { size: n, tiles: ATLAS_TILES, albedo, emissive };
}
