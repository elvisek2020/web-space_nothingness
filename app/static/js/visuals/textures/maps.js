// Small procedural maps of the TextureLibrary v2 (04 §5.6, §6.4, §7.2): the
// flashlight cookie, the macro noise of the baked surface patch, the radial
// sprites and flat placeholder fills.
//
// Pure: no `three`, no DOM, relative imports only (Vitest and module workers).
// Every generator is deterministic for its seed. Row 0 is v = 0
// (DataTexture.flipY = false).

import { fbm } from "./noise.js";
import { clamp01, smoothstep } from "./fields.js";

export const COOKIE_SEED = 0xc00c1e;
export const MACRO_NOISE_SEED = 0x3ac80;
export const MACRO_NOISE_SIZE = 256;

// Radial profile of the flashlight reflector (04 §5.6): [radius, value] control
// points, smoothly interpolated. r = 1 is the cone edge; 0 beyond it.
// Round 2 (realism critic): a hot core with a wide spill (cone half angle 38°, r = tan θ /
// tan 38°): 1.0 to ≈ 4.5°, 0.75 at 8°, 0.4 at 13°, 0.17 at 19°, a 5–8 % spill out to 32°.
// The nearly flat profile (1.0 → 0.5 at r 0.8) burnt out to a disk with a hard rim.
export const COOKIE_PROFILE = Object.freeze([
    Object.freeze([0.1, 1.0]),
    Object.freeze([0.18, 0.75]),
    Object.freeze([0.3, 0.4]),
    Object.freeze([0.45, 0.17]),
    Object.freeze([0.62, 0.085]),
    Object.freeze([0.8, 0.05]),
    Object.freeze([1.0, 0.0]),
]);

// Faint concentric rings (±1.5 %): [radius, half width, amplitude]. VIS-5: the old dark
// ring 0.72 at r 0.5 followed by a bright reflector ring 0.95 at r 0.62 drew a hard circle
// in the spot on near walls; the profile now falls off monotonically.
const COOKIE_RINGS = Object.freeze([
    Object.freeze([0.07, 0.015, 0.015]),
    Object.freeze([0.24, 0.02, -0.015]),
    Object.freeze([0.56, 0.02, 0.015]),
]);

/** Radial reflector profile of the cookie at normalised radius r (0 = centre, 1 = cone edge). */
export function cookieProfile(r) {
    if (!(r < 1)) return 0;
    const points = COOKIE_PROFILE;
    for (let i = 1; i < points.length; i += 1) {
        const [r1, v1] = points[i];
        if (r <= r1) {
            const [r0, v0] = points[i - 1];
            const t = smoothstep(r0, r1, r);
            return v0 + (v1 - v0) * t;
        }
    }
    return 0;
}

/** Packs one RGBA pixel into the platform's Uint32 order (endianness agnostic). */
function packRgba(r, g, b, a) {
    const pixel = new Uint8ClampedArray([r, g, b, a]);
    return new Uint32Array(pixel.buffer)[0];
}

/**
 * Flat RGBA fill (placeholders before the worker delivers a set).
 * @returns {Uint8ClampedArray} size² × 4
 */
export function fillRgba(size, r, g, b, a = 255) {
    const data = new Uint8ClampedArray(size * size * 4);
    new Uint32Array(data.buffer).fill(packRgba(r, g, b, a));
    return data;
}

/** sRGB transfer of a linear value (the cookie stores sRGB bytes: fine steps in the dim spill). */
function encodeSrgb(value) {
    return value < 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
}

/**
 * Flashlight cookie (04 §5.6): grey RGBA, sRGB encoded (SRGBColorSpace: the 5–8 % spill
 * would band with linear bytes). Profile COOKIE_PROFILE (hot core, wide spill), monotonic
 * (VIS-5: no hard reflector ring), FBM smudges ±6 %, 3 faint rings ±1.5 %.
 * @param {number} [size=256]
 * @param {number} [seed=COOKIE_SEED]
 * @returns {Uint8ClampedArray} size² × 4
 */
export function generateCookie(size = 256, seed = COOKIE_SEED) {
    const N = Math.round(size);
    const smudge = fbm(N, { basePeriod: 4, octaves: 4, seed });
    const data = new Uint8ClampedArray(N * N * 4);
    const half = N / 2;
    for (let y = 0; y < N; y += 1) {
        for (let x = 0; x < N; x += 1) {
            const dx = (x + 0.5 - half) / half;
            const dy = (y + 0.5 - half) / half;
            const r = Math.sqrt(dx * dx + dy * dy);
            let value = cookieProfile(r);
            if (value > 0) {
                let rings = 0;
                for (const [radius, width, amplitude] of COOKIE_RINGS) {
                    const d = (r - radius) / width;
                    rings += amplitude * Math.exp(-d * d);
                }
                const i = y * N + x;
                value *= (1 + 0.06 * (2 * smudge[i] - 1)) * (1 + rings);
            }
            const byte = Math.round(clamp01(encodeSrgb(clamp01(value))) * 255);
            const o = (y * N + x) * 4;
            data[o] = byte;
            data[o + 1] = byte;
            data[o + 2] = byte;
            data[o + 3] = 255;
        }
    }
    return data;
}

/**
 * Tileable macro noise (04 §6.4): one channel (R8), period ≈ 22 m when sampled
 * at world xz × 0.045. Values span the full 0..255 range.
 * @param {number} [size=256]
 * @param {number} [seed=MACRO_NOISE_SEED]
 * @returns {Uint8Array} size²
 */
export function generateMacroNoise(size = MACRO_NOISE_SIZE, seed = MACRO_NOISE_SEED) {
    const N = Math.round(size);
    const field = fbm(N, { basePeriod: 4, octaves: 5, gain: 0.55, seed });
    const data = new Uint8Array(N * N);
    for (let i = 0; i < data.length; i += 1) {
        data[i] = Math.round(clamp01(field[i]) * 255);
    }
    return data;
}

// Radial sprites, equivalent to the legacy canvas gradients (textures.js):
// [offset, r, g, b, alpha] stops in sRGB, straight alpha.
export const RADIAL_SPRITES = Object.freeze({
    glow: Object.freeze([
        Object.freeze([0, 255, 255, 255, 1]),
        Object.freeze([0.2, 255, 255, 255, 0.85]),
        Object.freeze([1, 255, 255, 255, 0]),
    ]),
    smoke: Object.freeze([
        Object.freeze([0, 190, 205, 210, 0.55]),
        Object.freeze([0.45, 100, 115, 120, 0.28]),
        Object.freeze([1, 30, 35, 38, 0]),
    ]),
});

/**
 * Radial sprite (sRGB RGBA, straight alpha), 0 outside the circle.
 * @param {"glow"|"smoke"} kind
 * @param {number} [size=128]
 * @returns {Uint8ClampedArray} size² × 4
 */
export function generateRadialSprite(kind = "glow", size = 128) {
    const stops = RADIAL_SPRITES[kind] ?? RADIAL_SPRITES.glow;
    const N = Math.round(size);
    const data = new Uint8ClampedArray(N * N * 4);
    const half = N / 2;
    for (let y = 0; y < N; y += 1) {
        for (let x = 0; x < N; x += 1) {
            const dx = (x + 0.5 - half) / half;
            const dy = (y + 0.5 - half) / half;
            const t = Math.min(1, Math.sqrt(dx * dx + dy * dy));
            let k = 1;
            while (k < stops.length - 1 && t > stops[k][0]) k += 1;
            const a = stops[k - 1];
            const b = stops[k];
            const f = b[0] > a[0] ? clamp01((t - a[0]) / (b[0] - a[0])) : 0;
            const o = (y * N + x) * 4;
            data[o] = a[1] + (b[1] - a[1]) * f;
            data[o + 1] = a[2] + (b[2] - a[2]) * f;
            data[o + 2] = a[3] + (b[3] - a[3]) * f;
            data[o + 3] = (a[4] + (b[4] - a[4]) * f) * 255;
        }
    }
    return data;
}
