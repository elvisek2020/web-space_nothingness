// Periodic (tileable) noise for procedural textures (04 §7.3).
//
// Pure: no `three`, no DOM, relative imports only, so the module runs in Node
// (Vitest) and in module workers. All fields are Float32Array N × N in row
// major order (row = v, column = u) and wrap around at the tile edges.

// 32 bit integer PRNG. Returns a function producing floats in [0, 1).
export function mulberry32(seed) {
    let a = seed >>> 0;
    return function next() {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// FNV-1a 32 bit hash of a string (UTF-16 code units).
export function hashString(text) {
    let hash = 0x811c9dc5;
    const value = String(text);
    for (let i = 0; i < value.length; i += 1) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

// Derived seed for a named sub-stream, so that adding a layer to a recipe
// does not shift the random numbers of the other layers.
export function subSeed(seed, label) {
    return (hashString(label) ^ Math.imul(seed >>> 0, 0x9e3779b1)) >>> 0;
}

function wrap(i, n) {
    const r = i % n;
    return r < 0 ? r + n : r;
}

// Random lattice of `period` × `period` values in [0, 1).
export function createLattice(period, random) {
    const lattice = new Float32Array(period * period);
    for (let i = 0; i < lattice.length; i += 1) {
        lattice[i] = random();
    }
    return lattice;
}

// Periodic value noise with smoothstep interpolation. `x`, `y` are lattice
// coordinates; the lattice repeats every `period` cells.
export function valueNoise(lattice, period, x, y) {
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const tx = x - fx;
    const ty = y - fy;
    const sx = tx * tx * (3 - 2 * tx);
    const sy = ty * ty * (3 - 2 * ty);
    const x0 = wrap(fx, period);
    const x1 = x0 + 1 === period ? 0 : x0 + 1;
    const y0 = wrap(fy, period) * period;
    const y1 = (wrap(fy, period) + 1 === period ? 0 : wrap(fy, period) + 1) * period;
    const a = lattice[y0 + x0] + (lattice[y0 + x1] - lattice[y0 + x0]) * sx;
    const b = lattice[y1 + x0] + (lattice[y1 + x1] - lattice[y1 + x0]) * sx;
    return a + (b - a) * sy;
}

// Fills a resolution × resolution grid with value noise of the given period.
function noiseGrid(lattice, period, resolution) {
    const grid = new Float32Array(resolution * resolution);
    const i0 = new Int32Array(resolution);
    const i1 = new Int32Array(resolution);
    const s = new Float32Array(resolution);
    const scale = period / resolution;
    for (let k = 0; k < resolution; k += 1) {
        const p = k * scale;
        const f = Math.floor(p);
        const t = p - f;
        i0[k] = wrap(f, period);
        i1[k] = i0[k] + 1 === period ? 0 : i0[k] + 1;
        s[k] = t * t * (3 - 2 * t);
    }
    for (let y = 0; y < resolution; y += 1) {
        const row0 = i0[y] * period;
        const row1 = i1[y] * period;
        const sy = s[y];
        const out = y * resolution;
        for (let x = 0; x < resolution; x += 1) {
            const ax = i0[x];
            const bx = i1[x];
            const sx = s[x];
            const a = lattice[row0 + ax] + (lattice[row0 + bx] - lattice[row0 + ax]) * sx;
            const b = lattice[row1 + ax] + (lattice[row1 + bx] - lattice[row1 + ax]) * sx;
            grid[out + x] = a + (b - a) * sy;
        }
    }
    return grid;
}

// Periodic bilinear resampling of a square field from `srcN` to `dstN`;
// the result is accumulated as `dst += src × weight`.
export function accumulateResampled(src, srcN, dst, dstN, weight = 1) {
    if (srcN === dstN) {
        for (let i = 0; i < dst.length; i += 1) {
            dst[i] += src[i] * weight;
        }
        return dst;
    }
    const i0 = new Int32Array(dstN);
    const i1 = new Int32Array(dstN);
    const t = new Float32Array(dstN);
    const scale = srcN / dstN;
    for (let k = 0; k < dstN; k += 1) {
        const p = (k + 0.5) * scale - 0.5;
        const f = Math.floor(p);
        i0[k] = wrap(f, srcN);
        i1[k] = wrap(f + 1, srcN);
        t[k] = p - f;
    }
    for (let y = 0; y < dstN; y += 1) {
        const row0 = i0[y] * srcN;
        const row1 = i1[y] * srcN;
        const ty = t[y];
        const out = y * dstN;
        for (let x = 0; x < dstN; x += 1) {
            const ax = i0[x];
            const bx = i1[x];
            const tx = t[x];
            const a = src[row0 + ax] + (src[row0 + bx] - src[row0 + ax]) * tx;
            const b = src[row1 + ax] + (src[row1 + bx] - src[row1 + ax]) * tx;
            dst[out + x] += (a + (b - a) * ty) * weight;
        }
    }
    return dst;
}

export function resampleBilinear(src, srcN, dstN) {
    return accumulateResampled(src, srcN, new Float32Array(dstN * dstN), dstN, 1);
}

// Stretches a field linearly to [0, 1] in place.
export function normalizeRange(field) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < field.length; i += 1) {
        const v = field[i];
        if (v < min) {
            min = v;
        }
        if (v > max) {
            max = v;
        }
    }
    const span = max - min;
    if (!(span > 1e-12)) {
        field.fill(0.5);
        return field;
    }
    const inv = 1 / span;
    for (let i = 0; i < field.length; i += 1) {
        field[i] = (field[i] - min) * inv;
    }
    return field;
}

// Fractal value noise. Octave i has period basePeriod·2^i cells per tile and
// is computed at resolution min(N, period·8), then upsampled bilinearly
// (periodic). The result is stretched to [0, 1].
export function fbm(N, { basePeriod = 4, octaves = 4, gain = 0.5, seed = 1 } = {}) {
    const out = new Float32Array(N * N);
    const random = mulberry32(seed);
    let amplitude = 1;
    for (let i = 0; i < octaves; i += 1) {
        const period = Math.max(1, Math.round(basePeriod * 2 ** i));
        const resolution = Math.min(N, period * 8);
        const lattice = createLattice(period, random);
        const grid = noiseGrid(lattice, period, resolution);
        accumulateResampled(grid, resolution, out, N, amplitude);
        amplitude *= gain;
    }
    return normalizeRange(out);
}

// Periodic Worley (cellular) noise with one jittered feature point per cell.
// Returns F1 and F2 distances in cell units plus the id of the nearest cell.
export function worley(N, { period = 8, seed = 1, jitter = 1 } = {}) {
    const random = mulberry32(seed);
    const cells = period * period;
    const px = new Float32Array(cells);
    const py = new Float32Array(cells);
    for (let i = 0; i < cells; i += 1) {
        px[i] = 0.5 + (random() - 0.5) * jitter;
        py[i] = 0.5 + (random() - 0.5) * jitter;
    }
    const f1 = new Float32Array(N * N);
    const f2 = new Float32Array(N * N);
    const id = new Uint32Array(N * N);
    const scale = period / N;
    for (let y = 0; y < N; y += 1) {
        const v = (y + 0.5) * scale;
        const cy = Math.floor(v);
        const fv = v - cy;
        for (let x = 0; x < N; x += 1) {
            const u = (x + 0.5) * scale;
            const cx = Math.floor(u);
            const fu = u - cx;
            let d1 = Infinity;
            let d2 = Infinity;
            let best = 0;
            for (let dj = -1; dj <= 1; dj += 1) {
                const row = wrap(cy + dj, period) * period;
                for (let di = -1; di <= 1; di += 1) {
                    const cell = row + wrap(cx + di, period);
                    const dx = di + px[cell] - fu;
                    const dy = dj + py[cell] - fv;
                    const d = dx * dx + dy * dy;
                    if (d < d1) {
                        d2 = d1;
                        d1 = d;
                        best = cell;
                    } else if (d < d2) {
                        d2 = d;
                    }
                }
            }
            const index = y * N + x;
            f1[index] = Math.sqrt(d1);
            f2[index] = Math.sqrt(d2);
            id[index] = best;
        }
    }
    return { f1, f2, id };
}
