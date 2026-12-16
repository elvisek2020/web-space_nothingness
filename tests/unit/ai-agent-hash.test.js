import { describe, expect, it } from "vitest";
import { AgentHash } from "../../app/static/js/ai/agent-hash.js";
import { mulberry32 } from "./ai-helpers.js";

function brute(xs, zs, x, z, radius, excludeId = -1) {
    const result = [];
    for (let id = 0; id < xs.length; id += 1) {
        if (id === excludeId) continue;
        if ((xs[id] - x) ** 2 + (zs[id] - z) ** 2 <= radius * radius) result.push(id);
    }
    return result;
}

describe("AgentHash", () => {
    it("radius queries equal brute force (negative coordinates, bucket collisions, exclusion)", () => {
        const rng = mulberry32(17);
        // Small table forces different cells into the same bucket.
        const hash = new AgentHash({ tableSize: 16, capacity: 4 });
        for (let round = 0; round < 20; round += 1) {
            const count = 10 + Math.floor(rng() * 90);
            const xs = Array.from({ length: count }, () => -80 + rng() * 160);
            const zs = Array.from({ length: count }, () => -80 + rng() * 160);
            hash.rebuild(xs, zs, count);
            const out = [];
            for (let query = 0; query < 50; query += 1) {
                const x = -90 + rng() * 180;
                const z = -90 + rng() * 180;
                const radius = rng() * 30;
                const exclude = Math.floor(rng() * count);
                const found = hash.query(x, z, radius, out, exclude);
                expect(out.slice(0, found).sort((a, b) => a - b)).toEqual(brute(xs, zs, x, z, radius, exclude));
            }
        }
        expect(hash.capacity).toBeGreaterThanOrEqual(99);
    });

    it("huge radii fall back to a linear scan with the same result", () => {
        const xs = [0, 500, -500, 30];
        const zs = [0, 500, 20, -700];
        const hash = new AgentHash().rebuild(xs, zs);
        const out = [];
        const found = hash.query(0, 0, 2000, out);
        expect(out.slice(0, found).sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    });

    it("stops when a typed output array is full and supports manual inserts", () => {
        const hash = new AgentHash();
        hash.begin();
        for (let id = 0; id < 10; id += 1) hash.insert(id * 2, id * 0.1, 0);
        const out = new Int32Array(4);
        expect(hash.query(0, 0, 5, out)).toBe(4);
        const all = [];
        const found = hash.query(0, 0, 5, all);
        expect(all.slice(0, found).sort((a, b) => a - b)).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
        hash.begin();
        expect(hash.query(0, 0, 5, all)).toBe(0);
    });
});
