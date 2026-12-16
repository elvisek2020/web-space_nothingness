// [D] Metric box projection and wall bands of the station surfaces (04 §7.5,
// R-B1). Pure: no three, no DOM, only plain numbers, so the shell builder, the
// dressing kit (visuals/dressing/*) and the unit tests share one definition.
//
// UV convention (the same as world/build/geometry-writer.js of stream B):
//   walls   u = coordinate along the wall that grows to the viewer's right, v = y
//           normal +x → u = −z, normal −x → u = z, normal +z → u = x, normal −z → u = −x
//   floors and ceilings (normal ±y) u = x, v = z
// One UV unit is one metre (the v7 surface materials repeat 1 / tile per metre).

/** Height cuts of the wall bands (04 §7.5): lower 0–1.1, mid 1.1–2.6, upper 2.6+. */
export const BAND_CUTS = Object.freeze([1.1, 2.6]);
export const BANDS = Object.freeze(["lower", "mid", "upper"]);

const EPS = 1e-6;

/** Band of a wall row by its middle height. */
export function bandOf(y0, y1 = y0) {
    const mid = (y0 + y1) / 2;
    if (mid < BAND_CUTS[0]) return "lower";
    if (mid < BAND_CUTS[1]) return "mid";
    return "upper";
}

/**
 * Cut points of [a, b] into pieces no longer than `cell` that also cut at every
 * value of `cuts` inside the range. Returns the sorted points including a and b.
 * @param {number} a
 * @param {number} b
 * @param {number} cell
 * @param {readonly number[]} [cuts]
 * @returns {number[]}
 */
export function splitRange(a, b, cell, cuts = []) {
    if (!(b - a > EPS)) return [a, b];
    const marks = [a];
    for (const cut of cuts) if (cut > a + EPS && cut < b - EPS) marks.push(cut);
    marks.push(b);
    marks.sort((p, q) => p - q);
    const out = [marks[0]];
    for (let i = 1; i < marks.length; i += 1) {
        const lo = marks[i - 1];
        const hi = marks[i];
        const pieces = Math.max(1, Math.ceil((hi - lo) / cell - EPS));
        for (let k = 1; k <= pieces; k += 1) out.push(k === pieces ? hi : lo + ((hi - lo) * k) / pieces);
    }
    return out;
}

/**
 * Wall rows of [y0, y1]: cut at the band heights and into rows ≤ cell.
 * @returns {Array<{ y0: number, y1: number, band: "lower"|"mid"|"upper" }>}
 */
export function wallRows(y0, y1, cell) {
    const points = splitRange(y0, y1, cell, BAND_CUTS);
    const rows = [];
    for (let i = 1; i < points.length; i += 1) {
        if (points[i] - points[i - 1] < EPS) continue;
        rows.push({ y0: points[i - 1], y1: points[i], band: bandOf(points[i - 1], points[i]) });
    }
    return rows;
}

/** Dominant axis of a normal: 0 = x, 1 = y, 2 = z. */
export function dominantAxis(nx, ny, nz) {
    const ax = Math.abs(nx);
    const ay = Math.abs(ny);
    const az = Math.abs(nz);
    if (ay >= ax && ay >= az) return 1;
    return ax >= az ? 0 : 2;
}

/**
 * Metric UV of a point on a face with normal (nx, ny, nz), written to out[offset], out[offset + 1].
 * @param {number} nx
 * @param {number} ny
 * @param {number} nz
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {Float32Array|number[]} out
 * @param {number} [offset]
 */
export function boxUV(nx, ny, nz, x, y, z, out, offset = 0) {
    const axis = dominantAxis(nx, ny, nz);
    if (axis === 1) {
        out[offset] = x;
        out[offset + 1] = z;
    } else if (axis === 0) {
        out[offset] = nx > 0 ? -z : z;
        out[offset + 1] = y;
    } else {
        out[offset] = nz > 0 ? x : -x;
        out[offset + 1] = y;
    }
    return out;
}
