// [D] Metric UV box projection of the dressing (04 §7.5, §20.1; visuals/shell/uv-box.js, used by
// visuals/dressing/mesh-data.js): cells ≤ cell, one UV unit per metre, cuts at 1.1 and 2.6 m,
// band tags. The room shell helper of R-B1 was never used by stream B's world
// and was deleted after F2 (DEAD-1).
import { describe, expect, it } from "vitest";
import { BAND_CUTS, bandOf, boxUV, splitRange, wallRows } from "../../app/static/js/visuals/shell/uv-box.js";

const EPS = 1e-6;

function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

describe("uv-box", () => {
    it("splits ranges into pieces no longer than the cell and at the band cuts", () => {
        const points = splitRange(0, 4.8, 1, BAND_CUTS);
        expect(points[0]).toBe(0);
        expect(points.at(-1)).toBe(4.8);
        for (let i = 1; i < points.length; i += 1) expect(points[i] - points[i - 1]).toBeLessThanOrEqual(1 + EPS);
        expect(points).toContain(1.1);
        expect(points).toContain(2.6);
        expect(splitRange(0, 2, 2)).toEqual([0, 2]);
        expect(splitRange(0, 0, 1)).toEqual([0, 0]);
    });

    it("cuts wall rows at 1.1 and 2.6 m with band names", () => {
        const rows = wallRows(0, 6.5, 1);
        expect(rows[0].y0).toBe(0);
        expect(rows.at(-1).y1).toBe(6.5);
        for (const row of rows) {
            expect(row.y1 - row.y0).toBeLessThanOrEqual(1 + EPS);
            expect(row.band).toBe(bandOf(row.y0, row.y1));
            if (row.band === "lower") expect(row.y1).toBeLessThanOrEqual(1.1 + EPS);
            if (row.band === "mid") expect(row.y0 >= 1.1 - EPS && row.y1 <= 2.6 + EPS).toBe(true);
            if (row.band === "upper") expect(row.y0).toBeGreaterThanOrEqual(2.6 - EPS);
        }
        expect(rows.map((row) => row.band)).toContain("mid");
    });

    it("projects UVs in metres with u growing to the viewer's right", () => {
        const out = [0, 0];
        // Viewer looks against the normal: right = −normal × up.
        for (const n of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) {
            const right = cross([-n[0], -n[1], -n[2]], [0, 1, 0]);
            boxUV(n[0], n[1], n[2], 2, 1, 3, out);
            const [u0, v0] = out;
            boxUV(n[0], n[1], n[2], 2 + right[0] * 0.5, 1.25, 3 + right[2] * 0.5, out);
            expect(out[0] - u0).toBeCloseTo(0.5, 10);
            expect(out[1] - v0).toBeCloseTo(0.25, 10);
        }
        boxUV(0, 1, 0, 2, 0, 3, out);
        expect([out[0], out[1]]).toEqual([2, 3]);
        boxUV(0, -1, 0, -1.5, 4, 0.25, out);
        expect([out[0], out[1]]).toEqual([-1.5, 0.25]);
    });
});
