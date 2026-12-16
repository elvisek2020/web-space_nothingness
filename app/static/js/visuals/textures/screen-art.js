// [D] Procedural console screen content (VIS-9): rows of "text", a bar graph, a line
// graph, a header and scanlines on a near-black panel. Pure: no `three`, no DOM, so it
// runs in Node (Vitest) and anywhere the texture library runs. Greyscale RGBA in sRGB;
// the screen materials tint it with their emissive colour (cool or warm).
import { mulberry32 } from "./noise.js";

/** World size of one tile of the screen art in metres (UVs of the world are metric). */
export const SCREEN_ART_TILE_M = 0.6;

/**
 * @param {number} [size=256] power of two
 * @param {number} [seed=0x5c2ee7]
 * @returns {Uint8Array} RGBA, size × size
 */
export function generateScreenArt(size = 256, seed = 0x5c2ee7) {
    const n = Math.max(32, size | 0);
    const random = mulberry32(seed >>> 0);
    const value = new Float32Array(n * n).fill(0.025);
    const fill = (x0, y0, x1, y1, v) => {
        const ax = Math.max(0, Math.floor(x0));
        const ay = Math.max(0, Math.floor(y0));
        const bx = Math.min(n, Math.ceil(x1));
        const by = Math.min(n, Math.ceil(y1));
        for (let y = ay; y < by; y += 1) {
            for (let x = ax; x < bx; x += 1) {
                const i = y * n + x;
                if (v > value[i]) value[i] = v;
            }
        }
    };
    const s = n / 256;
    // Header bar and frame.
    fill(8 * s, n - 22 * s, n - 8 * s, n - 12 * s, 0.55);
    fill(8 * s, 8 * s, n - 8 * s, 9.5 * s, 0.3);
    fill(8 * s, n - 9.5 * s, n - 8 * s, n - 8 * s, 0.3);
    // Text rows on the left half (row 0 = bottom of the screen, rows read top-down).
    const rowHeight = 9 * s;
    for (let row = 0; row < 15; row += 1) {
        const y = n - 34 * s - row * rowHeight;
        let x = 14 * s;
        const end = n * 0.52;
        while (x < end) {
            const word = (6 + random() * 26) * s;
            if (x + word > end) break;
            const v = row === 0 || random() < 0.12 ? 0.95 : 0.6 + random() * 0.15;
            fill(x, y, x + word, y + 4 * s, v);
            x += word + (4 + random() * 4) * s;
        }
    }
    // Bar graph (bottom right).
    const bars = 9;
    const gx0 = n * 0.58;
    const gx1 = n - 14 * s;
    const barWidth = (gx1 - gx0) / bars;
    for (let b = 0; b < bars; b += 1) {
        const h = (14 + random() * 70) * s;
        fill(gx0 + b * barWidth + 2 * s, 16 * s, gx0 + (b + 1) * barWidth - 2 * s, 16 * s + h, 0.7);
    }
    // Line graph (top right) with a grid.
    const ly0 = n * 0.55;
    const ly1 = n - 30 * s;
    for (let k = 0; k <= 4; k += 1) fill(gx0, ly0 + ((ly1 - ly0) * k) / 4, gx1, ly0 + ((ly1 - ly0) * k) / 4 + 1, 0.18);
    let previous = ly0 + (ly1 - ly0) * 0.5;
    for (let x = Math.floor(gx0); x < gx1; x += 1) {
        const next = Math.min(ly1, Math.max(ly0, previous + (random() - 0.5) * 6 * s));
        fill(x, Math.min(previous, next) - 1, x + 1, Math.max(previous, next) + 1, 0.9);
        previous = next;
    }
    const out = new Uint8Array(n * n * 4);
    for (let y = 0; y < n; y += 1) {
        // Scanlines every 2 px (at 256²) and a soft falloff towards the edges.
        const scan = Math.floor(y / Math.max(1, Math.round(2 * s))) % 2 ? 0.72 : 1;
        const fy = Math.min(y, n - 1 - y) / n;
        for (let x = 0; x < n; x += 1) {
            const fx = Math.min(x, n - 1 - x) / n;
            const edge = Math.min(1, 0.75 + 4 * Math.min(fx, fy));
            const v = Math.min(1, value[y * n + x] * scan * edge);
            const byte = Math.round(Math.pow(v, 1 / 2.2) * 255);
            const i = (y * n + x) * 4;
            out[i] = byte;
            out[i + 1] = byte;
            out[i + 2] = byte;
            out[i + 3] = 255;
        }
    }
    return out;
}
