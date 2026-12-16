import { describe, expect, it } from "vitest";
import { NOISE_KINDS, NoiseBus } from "../../app/static/js/core/noise-bus.js";
import { NOISE, WEAPONS } from "../../app/static/js/config.js";

function collect(bus, since) {
    const seen = [];
    const cursor = bus.forEachSince(since, (sample) => seen.push({ ...sample }));
    return { seen, cursor };
}

describe("NoiseBus", () => {
    it("stamps samples with seq, time and defaults", () => {
        const bus = new NoiseBus();
        expect(bus.capacity).toBe(64);
        expect(bus.lastSeq).toBe(0);
        bus.time = 12.5;
        const seq = bus.emit("gunshot", 1, -2, 14, 0.6, "player");
        expect(seq).toBe(1);
        expect(bus.emit("explosion", 3, 4, 32)).toBe(2);
        const { seen, cursor } = collect(bus, 0);
        expect(cursor).toBe(2);
        expect(seen).toEqual([
            { seq: 1, kind: "gunshot", x: 1, z: -2, radius: 14, loudness: 0.6, source: "player", time: 12.5 },
            { seq: 2, kind: "explosion", x: 3, z: 4, radius: 32, loudness: 1, source: "world", time: 12.5 },
        ]);
    });

    it("returns only samples newer than the cursor, oldest first", () => {
        const bus = new NoiseBus(8);
        bus.emit("footstep", 0, 0, 4.5);
        const first = collect(bus, 0);
        bus.emit("impact", 1, 0, 6);
        bus.emit("turret", 2, 0, 16);
        const second = collect(bus, first.cursor);
        expect(second.seen.map((sample) => sample.kind)).toEqual(["impact", "turret"]);
        expect(collect(bus, second.cursor).seen).toEqual([]);
    });

    it("skips samples overwritten after the ring wraps", () => {
        const bus = new NoiseBus(4);
        for (let index = 1; index <= 10; index += 1) bus.emit("gunshot", index, 0, 14);
        const { seen, cursor } = collect(bus, 0);
        expect(cursor).toBe(10);
        expect(seen.map((sample) => sample.seq)).toEqual([7, 8, 9, 10]);
        expect(seen.map((sample) => sample.x)).toEqual([7, 8, 9, 10]);
        expect(collect(bus, 8).seen.map((sample) => sample.seq)).toEqual([9, 10]);
    });

    it("reuses its sample objects instead of allocating", () => {
        const bus = new NoiseBus(2);
        const refs = [];
        bus.emit("door", 0, 0, 8);
        bus.emit("door", 0, 0, 8);
        bus.forEachSince(0, (sample) => refs.push(sample));
        bus.emit("alarm", 5, 5, 40);
        bus.emit("alarm", 6, 6, 40);
        const later = [];
        bus.forEachSince(2, (sample) => later.push(sample));
        expect(later).toHaveLength(2);
        expect(new Set([...refs, ...later]).size).toBe(2);
        expect(refs.map((sample) => sample.kind)).toEqual(["alarm", "alarm"]);
    });

    it("clear drops buffered samples but keeps cursors valid", () => {
        const bus = new NoiseBus();
        bus.emit("gunshot", 0, 0, 14);
        bus.emit("gunshot", 0, 0, 14);
        const cursor = bus.lastSeq;
        bus.clear();
        expect(collect(bus, 0).seen).toEqual([]);
        expect(bus.lastSeq).toBe(cursor);
        bus.emit("creature", 1, 1, 18);
        const after = collect(bus, cursor);
        expect(after.seen.map((sample) => sample.kind)).toEqual(["creature"]);
        expect(after.seen[0].seq).toBe(cursor + 1);
    });

    it("rejects invalid capacities", () => {
        expect(() => new NoiseBus(0)).toThrow(RangeError);
        expect(() => new NoiseBus(2.5)).toThrow(RangeError);
    });
});

describe("noise table (05 §4.3)", () => {
    it("lists every noise kind and the documented radii", () => {
        expect(NOISE_KINDS).toEqual(["gunshot", "footstep", "explosion", "impact", "turret", "alarm", "door", "creature"]);
        expect(WEAPONS.pulse.soundRadius).toBe(14);
        expect(WEAPONS.shotgun.soundRadius).toBe(28);
        expect(WEAPONS.flamethrower.soundRadius).toBe(10);
        expect(NOISE).toMatchObject({
            footstepRadius: 4.5,
            impactRadius: 6,
            explosionRadius: 32,
            turretRadius: 16,
            airlockRadius: 40,
            selfDestructRadius: 999,
            doorRadius: 8,
            creatureRadius: 18,
        });
        expect(NOISE.gunshotLoudness).toEqual({ pulse: 0.6, shotgun: 1.0, flamethrower: 0.4 });
    });
});
