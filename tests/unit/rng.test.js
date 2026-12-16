import { describe, expect, it } from "vitest";
import { createRng, hashSeed, seededRandom } from "../../app/static/js/core/rng.js";

describe("core/rng seededRandom (legacy)", () => {
    it("keeps the pre-F0 Park–Miller stream bit for bit", () => {
        const random = seededRandom(424242);
        expect([random(), random(), random()]).toEqual([
            0.32027454704071817, 0.8543174330650991, 0.5130986650596361,
        ]);
    });
});

describe("core/rng createRng", () => {
    it("is deterministic with a pinned golden stream (daily missions)", () => {
        const rng = createRng(424242);
        expect([rng.uint32(), rng.uint32(), rng.uint32()]).toEqual([552796648, 1014971992, 789266110]);
        const a = createRng(7);
        const b = createRng(7);
        expect(Array.from({ length: 50 }, () => a.float())).toEqual(Array.from({ length: 50 }, () => b.float()));
    });

    it("draws floats in [0, 1) and inclusive integers covering the whole range", () => {
        const rng = createRng(1);
        const counts = new Array(6).fill(0);
        for (let index = 0; index < 6000; index += 1) {
            const value = rng.float();
            expect(value).toBeGreaterThanOrEqual(0);
            expect(value).toBeLessThan(1);
            counts[rng.int(0, 5)] += 1;
        }
        counts.forEach((count) => expect(count).toBeGreaterThan(800));
        expect(rng.int(3, 3)).toBe(3);
        expect(() => rng.int(2, 1)).toThrow(RangeError);
        expect(() => rng.int(0.5, 2)).toThrow(RangeError);
        const value = rng.range(-2, 2);
        expect(value).toBeGreaterThanOrEqual(-2);
        expect(value).toBeLessThan(2);
    });

    it("chance, pick, shuffle and weighted behave", () => {
        const rng = createRng(99);
        expect(rng.chance(0)).toBe(false);
        expect(rng.chance(1)).toBe(true);
        expect(rng.pick([])).toBeUndefined();
        expect(["a", "b", "c"]).toContain(rng.pick(["a", "b", "c"]));
        const items = [1, 2, 3, 4, 5, 6, 7, 8];
        const shuffled = rng.shuffle([...items]);
        expect([...shuffled].sort((x, y) => x - y)).toEqual(items);
        expect(rng.weighted([{ id: "x", weight: 0 }, { id: "y", weight: 2 }]).id).toBe("y");
        expect(rng.weighted([{ weight: 0 }, { weight: -1 }])).toBeUndefined();
        expect(rng.weighted(["a", "b"], (item) => (item === "b" ? 1 : 0))).toBe("b");
    });

    it("forks depend only on the seed and the label, not on draws", () => {
        const fresh = createRng(5);
        const used = createRng(5);
        for (let index = 0; index < 10; index += 1) used.uint32();
        const a = fresh.fork("rooms");
        const b = used.fork("rooms");
        expect([a.uint32(), a.uint32()]).toEqual([b.uint32(), b.uint32()]);
        expect(createRng(5).fork("rooms").uint32()).not.toBe(createRng(5).fork("doors").uint32());
        expect(createRng(5).fork("rooms").uint32()).not.toBe(createRng(5).uint32());
    });

    it("methods work detached (usable as a Math.random replacement)", () => {
        const { next, int } = createRng(3);
        expect(typeof next()).toBe("number");
        expect(int(1, 1)).toBe(1);
        expect(Object.isFrozen(createRng(3))).toBe(true);
    });

    it("accepts string seeds and rejects invalid ones", () => {
        expect(createRng("2026-12-15").uint32()).toBe(createRng("2026-12-15").uint32());
        expect(() => createRng(Number.NaN)).toThrow(TypeError);
        expect(() => createRng(undefined)).toThrow(TypeError);
    });
});

describe("core/rng hashSeed", () => {
    it("derives stable, distinct uint32 seeds", () => {
        expect(hashSeed(424242, 1)).toBe(2001196272);
        expect(hashSeed(424242, "lattice")).toBe(639386929);
        const seeds = new Set([0, 1, 2, 3, 4, 5].map((attempt) => hashSeed(424242, attempt)));
        expect(seeds.size).toBe(6);
        expect(hashSeed(424242, 1)).not.toBe(424242);
        for (const seed of seeds) {
            expect(Number.isInteger(seed)).toBe(true);
            expect(seed).toBeGreaterThanOrEqual(0);
            expect(seed).toBeLessThan(2 ** 32);
        }
    });
});
