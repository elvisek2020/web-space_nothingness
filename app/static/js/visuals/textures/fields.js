// Building blocks of texture recipes (04 §7.3): panel layouts, bevels,
// rivets, scratches, periodic blur, cavity/convexity, normals and encoders.
//
// Pure: no `three`, no DOM, relative imports only. Fields are Float32Array
// N × N, row major (row index grows with v, OpenGL convention), periodic.

import { mulberry32 } from "./noise.js";

export function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function smoothstep(edge0, edge1, x) {
    const t = clamp01((x - edge0) / (edge1 - edge0));
    return t * t * (3 - 2 * t);
}

export function mix(a, b, t) {
    return a + (b - a) * t;
}

export function wrapIndex(i, n) {
    const r = i % n;
    return r < 0 ? r + n : r;
}

// sRGB hex → [r, g, b] in 0..1 (sRGB, not linearised: albedo maps are sRGB).
export function hexToRgb(hex) {
    return [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
}

// Irregular spot mask (chips, rust): Worley proximity (1 at a feature point,
// 0 at `radius` cell units) mixed half and half with detail noise, so spot
// edges are ragged instead of circular. Higher threshold = fewer spots.
export function raggedSpot(f1, detail, radius, threshold, softness = 0.03) {
    const proximity = 1 - smoothstep(0, radius, f1);
    return smoothstep(threshold - softness, threshold + softness, proximity * 0.5 + detail * 0.5);
}

// Rectangular panels covering the tile. Base grid cols × rows, each cell is
// split in half along its longer side with probability `splitChance`.
// Returns rects in pixels (x1/y1 exclusive), `sdf` = distance of the pixel
// centre to the nearest panel edge (px) and `panelId` (index into rects).
export function panelLayout(N, { cols = 1, rows = 1, splitChance = 0, seed = 1 } = {}) {
    const random = mulberry32(seed);
    const xs = [];
    const ys = [];
    for (let i = 0; i <= cols; i += 1) {
        xs.push(Math.round((i * N) / cols));
    }
    for (let j = 0; j <= rows; j += 1) {
        ys.push(Math.round((j * N) / rows));
    }
    const rects = [];
    for (let j = 0; j < rows; j += 1) {
        for (let i = 0; i < cols; i += 1) {
            const x0 = xs[i];
            const x1 = xs[i + 1];
            const y0 = ys[j];
            const y1 = ys[j + 1];
            const split = random() < splitChance;
            if (split && y1 - y0 >= x1 - x0 && y1 - y0 >= 2) {
                const ym = Math.round((y0 + y1) / 2);
                rects.push({ x0, y0, x1, y1: ym }, { x0, y0: ym, x1, y1 });
            } else if (split && x1 - x0 >= 2) {
                const xm = Math.round((x0 + x1) / 2);
                rects.push({ x0, y0, x1: xm, y1 }, { x0: xm, y0, x1, y1 });
            } else {
                rects.push({ x0, y0, x1, y1 });
            }
        }
    }
    rects.forEach((rect, id) => {
        rect.id = id;
    });
    const sdf = new Float32Array(N * N);
    const panelId = new Uint16Array(N * N);
    for (const rect of rects) {
        for (let y = rect.y0; y < rect.y1; y += 1) {
            const cy = y + 0.5;
            const dy = Math.min(cy - rect.y0, rect.y1 - cy);
            const row = y * N;
            for (let x = rect.x0; x < rect.x1; x += 1) {
                const cx = x + 0.5;
                const dx = Math.min(cx - rect.x0, rect.x1 - cx);
                sdf[row + x] = dx < dy ? dx : dy;
                panelId[row + x] = rect.id;
            }
        }
    }
    return { rects, sdf, panelId };
}

// Height profile of a panel edge: 0 inside the seam (sdf ≤ offset), rising
// with smoothstep to 1 over `widthPx`.
export function bevel(sdf, widthPx, offsetPx = 0) {
    const out = new Float32Array(sdf.length);
    const width = Math.max(1e-3, widthPx);
    for (let i = 0; i < sdf.length; i += 1) {
        out[i] = smoothstep(0, width, sdf[i] - offsetPx);
    }
    return out;
}

// Stamps a dome of `height` and `radius` at (cx, cy) into `field` (max
// blend, periodic). Profile: height · (1 − (d/r)²).
export function stampDome(field, N, cx, cy, radius, height) {
    const r = Math.max(radius, 0.35);
    const reach = Math.ceil(r + 1);
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    for (let dy = -reach; dy <= reach; dy += 1) {
        const py = y0 + dy;
        const ddy = py + 0.5 - cy;
        const row = wrapIndex(py, N) * N;
        for (let dx = -reach; dx <= reach; dx += 1) {
            const px = x0 + dx;
            const ddx = px + 0.5 - cx;
            const q = (ddx * ddx + ddy * ddy) / (r * r);
            if (q < 1) {
                const index = row + wrapIndex(px, N);
                const h = height * (1 - q) * Math.min(1, radius / 0.35);
                if (h > field[index]) {
                    field[index] = h;
                }
            }
        }
    }
}

// Rivets along the edges of every rect, `insetPx` from the edge and roughly
// `spacingPx` apart (corners included). Returns the dome field and the
// rivet centres (px).
export function rivets(N, rects, { spacingPx = 48, radiusPx = 4, insetPx = 12, height = 1 } = {}) {
    const field = new Float32Array(N * N);
    const points = [];
    for (const rect of rects) {
        const left = rect.x0 + insetPx;
        const right = rect.x1 - insetPx;
        const bottom = rect.y0 + insetPx;
        const top = rect.y1 - insetPx;
        if (right <= left || top <= bottom) {
            continue;
        }
        const nx = Math.max(1, Math.round((right - left) / spacingPx));
        const ny = Math.max(1, Math.round((top - bottom) / spacingPx));
        for (let i = 0; i <= nx; i += 1) {
            const x = left + ((right - left) * i) / nx;
            points.push({ x, y: bottom }, { x, y: top });
        }
        for (let j = 1; j < ny; j += 1) {
            const y = bottom + ((top - bottom) * j) / ny;
            points.push({ x: left, y }, { x: right, y });
        }
    }
    for (const point of points) {
        stampDome(field, N, point.x, point.y, radiusPx, height);
    }
    return { field, points };
}

// Thin scratches as a 0..1 mask (periodic). Lengths and width in px.
export function scratches(N, { count = 20, minLength = 30, maxLength = 120, widthPx = 1, seed = 1 } = {}) {
    const random = mulberry32(seed);
    const mask = new Float32Array(N * N);
    const strength = Math.min(1, widthPx);
    for (let s = 0; s < count; s += 1) {
        const x = random() * N;
        const y = random() * N;
        const angle = random() * Math.PI * 2;
        const length = minLength + random() * (maxLength - minLength);
        const depth = 0.6 + 0.4 * random();
        const dx = Math.cos(angle);
        const dy = Math.sin(angle);
        const steps = Math.max(2, Math.ceil(length * 2));
        for (let k = 0; k <= steps; k += 1) {
            const t = k / steps;
            const taper = Math.sin(Math.PI * t);
            const value = depth * taper * strength;
            const px = wrapIndex(Math.floor(x + dx * length * t), N);
            const py = wrapIndex(Math.floor(y + dy * length * t), N);
            const index = py * N + px;
            if (value > mask[index]) {
                mask[index] = value;
            }
        }
    }
    return mask;
}

function boxBlurRows(src, dst, N, r) {
    const inv = 1 / (2 * r + 1);
    for (let y = 0; y < N; y += 1) {
        const row = y * N;
        let sum = 0;
        for (let k = -r; k <= r; k += 1) {
            sum += src[row + wrapIndex(k, N)];
        }
        for (let x = 0; x < N; x += 1) {
            dst[row + x] = sum * inv;
            sum += src[row + wrapIndex(x + r + 1, N)] - src[row + wrapIndex(x - r, N)];
        }
    }
}

function boxBlurCols(src, dst, N, r) {
    const inv = 1 / (2 * r + 1);
    const sums = new Float64Array(N);
    for (let k = -r; k <= r; k += 1) {
        const row = wrapIndex(k, N) * N;
        for (let x = 0; x < N; x += 1) {
            sums[x] += src[row + x];
        }
    }
    for (let y = 0; y < N; y += 1) {
        const out = y * N;
        const add = wrapIndex(y + r + 1, N) * N;
        const remove = wrapIndex(y - r, N) * N;
        for (let x = 0; x < N; x += 1) {
            dst[out + x] = sums[x] * inv;
            sums[x] += src[add + x] - src[remove + x];
        }
    }
}

// Periodic blur: `passes` × separable box blur (3 passes ≈ Gaussian).
export function blur(field, N, radiusPx, passes = 3) {
    const r = Math.round(radiusPx);
    const out = Float32Array.from(field);
    if (r < 1) {
        return out;
    }
    const tmp = new Float32Array(field.length);
    for (let p = 0; p < passes; p += 1) {
        boxBlurRows(out, tmp, N, r);
        boxBlurCols(tmp, out, N, r);
    }
    return out;
}

// clamp((blur(h) − h)·k) and clamp((h − blur(h))·k) from a single blur.
export function cavityConvexity(height, N, radiusPx, cavityK, convexityK = cavityK) {
    const blurred = blur(height, N, Math.max(1, radiusPx));
    const cavity = new Float32Array(height.length);
    const convexity = new Float32Array(height.length);
    for (let i = 0; i < height.length; i += 1) {
        const d = blurred[i] - height[i];
        cavity[i] = clamp01(d * cavityK);
        convexity[i] = clamp01(-d * convexityK);
    }
    return { cavity, convexity };
}

export function cavity(height, N, radiusPx, k) {
    return cavityConvexity(height, N, radiusPx, k, k).cavity;
}

export function convexity(height, N, radiusPx, k) {
    return cavityConvexity(height, N, radiusPx, k, k).convexity;
}

// Periodic Sobel normals: n = normalize(−dh/du·s, −dh/dv·s, 1), dv = row+1 −
// row−1 (rows grow with v, OpenGL convention, normalScale.y > 0). Returns a
// Float32Array of N × N × 3 unit vectors.
export function normalFromHeight(height, N, strength = 1) {
    const out = new Float32Array(N * N * 3);
    const k = strength / 8;
    for (let y = 0; y < N; y += 1) {
        const rm = wrapIndex(y - 1, N) * N;
        const r0 = y * N;
        const rp = wrapIndex(y + 1, N) * N;
        for (let x = 0; x < N; x += 1) {
            const xm = x === 0 ? N - 1 : x - 1;
            const xp = x === N - 1 ? 0 : x + 1;
            const du = height[rm + xp] + 2 * height[r0 + xp] + height[rp + xp]
                - height[rm + xm] - 2 * height[r0 + xm] - height[rp + xm];
            const dv = height[rp + xm] + 2 * height[rp + x] + height[rp + xp]
                - height[rm + xm] - 2 * height[rm + x] - height[rm + xp];
            const nx = -du * k;
            const ny = -dv * k;
            const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
            const o = (r0 + x) * 3;
            out[o] = nx * inv;
            out[o + 1] = ny * inv;
            out[o + 2] = inv;
        }
    }
    return out;
}

// Box filter downsample from N to M (N must be a multiple of M).
export function downsample(field, N, M) {
    if (M === N) {
        return field;
    }
    const factor = N / M;
    if (!Number.isInteger(factor) || factor < 1) {
        throw new Error(`downsample: ${N} is not a multiple of ${M}`);
    }
    const out = new Float32Array(M * M);
    const inv = 1 / (factor * factor);
    for (let y = 0; y < M; y += 1) {
        for (let x = 0; x < M; x += 1) {
            let sum = 0;
            for (let j = 0; j < factor; j += 1) {
                const row = (y * factor + j) * N + x * factor;
                for (let i = 0; i < factor; i += 1) {
                    sum += field[row + i];
                }
            }
            out[y * M + x] = sum * inv;
        }
    }
    return out;
}

// sRGB albedo channels (0..1) → RGBA bytes. Alpha defaults to 1.
export function encodeAlbedo(r, g, b, a = null) {
    const out = new Uint8ClampedArray(r.length * 4);
    for (let i = 0, o = 0; i < r.length; i += 1, o += 4) {
        out[o] = r[i] * 255;
        out[o + 1] = g[i] * 255;
        out[o + 2] = b[i] * 255;
        out[o + 3] = a ? a[i] * 255 : 255;
    }
    return out;
}

// Unit normals (N × N × 3) → RGBA bytes, c = (n · 0.5 + 0.5) · 255.
export function encodeNormal(normals) {
    const count = normals.length / 3;
    const out = new Uint8ClampedArray(count * 4);
    for (let i = 0, o = 0; i < count; i += 1, o += 4) {
        out[o] = (normals[i * 3] * 0.5 + 0.5) * 255;
        out[o + 1] = (normals[i * 3 + 1] * 0.5 + 0.5) * 255;
        out[o + 2] = (normals[i * 3 + 2] * 0.5 + 0.5) * 255;
        out[o + 3] = 255;
    }
    return out;
}

// glTF ORM packing: R = ambient occlusion, G = roughness, B = metalness.
export function encodeOrm(ao, roughness, metalness) {
    const out = new Uint8ClampedArray(ao.length * 4);
    for (let i = 0, o = 0; i < ao.length; i += 1, o += 4) {
        out[o] = ao[i] * 255;
        out[o + 1] = roughness[i] * 255;
        out[o + 2] = metalness[i] * 255;
        out[o + 3] = 255;
    }
    return out;
}
