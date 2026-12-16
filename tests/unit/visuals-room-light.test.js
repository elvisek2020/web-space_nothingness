// [D] Room light model and ambient tracking (04 §5.7–§5.9): analytic room
// irradiance, bounce field, room power ramps, AmbientTracker.
import { describe, expect, it } from "vitest";
import { AmbientTracker, AMBIENT_DEFAULTS } from "../../app/static/js/visuals/ambient-tracker.js";
import { BAKE_DEFAULTS } from "../../app/static/js/visuals/bake/bake-core.js";
import {
    diskAverageIrradiance,
    MEAN_FLICKER,
    ROOM_LIGHT_DEFAULTS,
    RoomLightField,
    roomArea,
    roomAverageIrradiance,
} from "../../app/static/js/visuals/room-light.js";

function rect(minX, maxX, minZ, maxZ) {
    return { minX, maxX, minZ, maxZ };
}

function room(index, bounds, extra = {}) {
    return {
        id: `room-${index}`,
        index,
        kind: "storage",
        rects: [bounds],
        bounds,
        center: { x: (bounds.minX + bounds.maxX) / 2, z: (bounds.minZ + bounds.maxZ) / 2 },
        floorY: 0,
        ceilingY: 3.2,
        lightProfile: "normal",
        tags: [],
        ...extra,
    };
}

function walkGridFor(rooms, cols, rows) {
    const roomIndex = new Uint16Array(cols * rows);
    for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
            const x = (col + 0.5) * 0.5;
            const z = (row + 0.5) * 0.5;
            const hit = rooms.find((r) => x >= r.bounds.minX && x < r.bounds.maxX && z >= r.bounds.minZ && z < r.bounds.maxZ);
            if (hit) roomIndex[row * cols + col] = hit.index + 1;
        }
    }
    return { cellSize: 0.5, originX: 0, originZ: 0, cols, rows, cells: new Uint8Array(cols * rows).fill(1), roomIndex };
}

function anchor(id, roomId, x, z, extra = {}) {
    return {
        id, roomId, x, y: 2.98, z, kind: "ceiling", intensity: 8, range: 12, decay: 2,
        flicker: "none", powerScale: 1, dead: false, ...extra,
    };
}

function fixture() {
    const rooms = [room(0, rect(0, 10, 0, 8)), room(1, rect(10, 20, 3, 5), { kind: "corridor" }), room(2, rect(20, 30, 0, 8))];
    const anchors = [
        anchor("a0", "room-0", 3, 3),
        anchor("a1", "room-0", 7, 5),
        anchor("a2", "room-1", 15, 4, { intensity: 4 }),
        anchor("a3", "room-2", 25, 4, { dead: true, intensity: 0 }),
        anchor("lost", "room-9", 50, 50),
    ];
    const world = { rooms, walkGrid: walkGridFor(rooms, 60, 16) };
    return { rooms, anchors, world };
}

describe("room irradiance", () => {
    it("averages a point light over a floor disk like a numeric integration", () => {
        const I = 10;
        const h = 3;
        const R = 5;
        let sum = 0;
        const steps = 4000;
        for (let i = 0; i < steps; i += 1) {
            const r = ((i + 0.5) / steps) * R;
            sum += ((I * h) / (r * r + h * h) ** 1.5) * 2 * Math.PI * r * (R / steps);
        }
        expect(diskAverageIrradiance(I, h, R)).toBeCloseTo(sum / (Math.PI * R * R), 5);
        expect(diskAverageIrradiance(I, h, 0)).toBeCloseTo(I / 9, 10);
        expect(diskAverageIrradiance(0, h, R)).toBe(0);
    });

    it("has sensible mean flicker factors", () => {
        expect(MEAN_FLICKER.none).toBe(1);
        expect(MEAN_FLICKER.pulse).toBeGreaterThan(0.45);
        expect(MEAN_FLICKER.pulse).toBeLessThan(0.6);
        expect(MEAN_FLICKER.alarm).toBeGreaterThan(0.1);
        expect(MEAN_FLICKER.alarm).toBeLessThan(0.45);
        expect(MEAN_FLICKER.faulty).toBeGreaterThan(0.8);
        expect(MEAN_FLICKER.faulty).toBeLessThan(1);
    });

    it("ignores dead anchors and scales with power and flicker", () => {
        const { rooms, anchors } = fixture();
        const base = roomAverageIrradiance(rooms[0], anchors, [0, 1]);
        expect(base).toBeGreaterThan(0);
        expect(roomArea(rooms[0])).toBe(80);
        expect(roomAverageIrradiance(rooms[2], anchors, [3])).toBe(0);
        const dimmed = anchors.map((a) => ({ ...a, powerScale: 0.5 }));
        expect(roomAverageIrradiance(rooms[0], dimmed, [0, 1])).toBeCloseTo(base / 2, 10);
        const pulsing = anchors.map((a) => ({ ...a, flicker: "pulse" }));
        expect(roomAverageIrradiance(rooms[0], pulsing, [0, 1])).toBeCloseTo(base * MEAN_FLICKER.pulse, 10);
    });
});

describe("RoomLightField", () => {
    it("finds rooms on the walk grid and returns the bounce field", () => {
        const { anchors, world } = fixture();
        const field = new RoomLightField(world, anchors, { ambientFloor: 0.02 });
        expect(field.roomIndexAt(5, 4)).toBe(0);
        expect(field.roomIndexAt(15, 4)).toBe(1);
        expect(field.roomIndexAt(15, 1)).toBe(-1);
        expect(field.roomIndexAt(-3, 1)).toBe(-1);
        expect(field.sample(5, 4)).toBeCloseTo(0.02 + 0.22 * field.average[0], 6);
        expect(field.sample(5, 4)).toBeGreaterThan(field.sample(25, 4));
        expect(field.sample(25, 4)).toBeCloseTo(0.02, 6); // dead room: floor only
        expect(field.sample(15, 1)).toBe(0.02);
        expect(field.sampleOrMissing(15, 1)).toBe(-1);
        expect(field.getRoomLight("room-0")).toBe(1);
        expect(field.getRoomLight("room-2")).toBe(0);
        expect(field.getRoomLight("missing")).toBe(0);
    });

    // VIS-6: the flood lamps of a boss arena average above the bake's cap of the room term;
    // the constant bounce field stays under the same cap.
    it("caps the room average in the bounce field like the bake", () => {
        const arena = room(0, rect(0, 28, 0, 26), { kind: "boss", ceilingY: 12 });
        const lamps = [[2, 2], [26, 2], [2, 24], [26, 24]].map(([x, z], i) => anchor(`bay-${i}`, "room-0", x, z, { kind: "spot", y: 11.5, intensity: 300, range: 45 }));
        const field = new RoomLightField({ rooms: [arena], walkGrid: walkGridFor([arena], 56, 52) }, lamps, { ambientFloor: 0.012 });
        expect(field.average[0]).toBeGreaterThan(ROOM_LIGHT_DEFAULTS.averageCap);
        expect(field.field[0]).toBeCloseTo(0.012 + ROOM_LIGHT_DEFAULTS.bounce * ROOM_LIGHT_DEFAULTS.averageCap, 6);
        expect(ROOM_LIGHT_DEFAULTS.averageCap).toBe(BAKE_DEFAULTS.averageCap);
    });

    it("ramps room power linearly and flags changed rooms", () => {
        const { anchors, world } = fixture();
        const field = new RoomLightField(world, anchors, { ambientFloor: 0.02 });
        const lit = field.field[0];
        expect(field.setRoomPower("room-0", 0, 1)).toBe(true);
        expect(field.setRoomPower("nope", 0, 1)).toBe(false);
        expect(field.update(0.5)).toBe(1);
        expect(field.changed[0]).toBe(1);
        expect(anchors[0].powerScale).toBeCloseTo(0.5, 6);
        expect(field.getRoomLight("room-0")).toBeCloseTo(0.5, 6);
        expect(field.field[0]).toBeLessThan(lit);
        field.clearChanged();
        expect(field.update(0.6)).toBe(1);
        expect(anchors[1].powerScale).toBe(0);
        expect(field.rampingCount).toBe(0);
        field.clearChanged();
        expect(field.update(0.5)).toBe(0);
        // Instant switch back on.
        field.setRoomPower("room-0", 1, 0);
        expect(field.changedCount).toBe(1);
        expect(anchors[0].powerScale).toBe(1);
        expect(field.field[0]).toBeCloseTo(lit, 6);
        // Other rooms are untouched.
        expect(anchors[2].powerScale).toBe(1);
    });

    it("reports an area-weighted mean field", () => {
        const { anchors, world } = fixture();
        const field = new RoomLightField(world, anchors, { ambientFloor: 0.02 });
        const mean = field.meanField();
        expect(mean).toBeGreaterThan(0.02);
        expect(mean).toBeLessThan(field.field[0]);
    });
});

describe("AmbientTracker", () => {
    it("samples 4 times per second and smooths towards the field", () => {
        const tracker = new AmbientTracker(() => 0.5, { ambientFloor: 0.02 });
        expect(tracker.value).toBe(0.02);
        expect(tracker.update(0.016, 0, 0)).toBe(true);
        expect(tracker.target).toBeCloseTo(0.5 * AMBIENT_DEFAULTS.ambientScale + 0.02, 10);
        let samples = 0;
        for (let i = 0; i < 60; i += 1) if (tracker.update(1 / 60, 0, 0)) samples += 1;
        expect(samples).toBeGreaterThanOrEqual(3);
        expect(samples).toBeLessThanOrEqual(4);
        // rate 2/s: after ~1 s ≈ 86 % of the way.
        const progress = (tracker.value - 0.02) / (tracker.target - 0.02);
        expect(progress).toBeGreaterThan(0.8);
        expect(progress).toBeLessThan(0.92);
        expect(tracker.reset(0, 0)).toBeCloseTo(tracker.target, 10);
    });

    it("skips samples outside rooms and keeps the camera field", () => {
        // Lit room for x < 2, nothing beyond.
        const tracker = new AmbientTracker((x) => (x < 2 ? 0.4 : -1), { ambientFloor: 0.01 });
        tracker.reset(0, 0);
        expect(tracker.fieldAtCamera).toBe(0.4);
        expect(tracker.samples).toBeGreaterThan(1);
        expect(tracker.samples).toBeLessThan(13);
        expect(tracker.target).toBeCloseTo(0.4 * 0.6 + 0.01, 10);
        tracker.reset(10, 0);
        expect(tracker.fieldAtCamera).toBe(0.01);
        expect(tracker.samples).toBe(0);
        expect(tracker.target).toBeCloseTo(0.01, 10);
    });

    it("clamps the environment intensity", () => {
        const dark = new AmbientTracker(() => 0, { ambientFloor: 0.001 });
        dark.reset(0, 0);
        expect(dark.environmentIntensity).toBe(AMBIENT_DEFAULTS.envMin);
        const bright = new AmbientTracker(() => 5, { ambientFloor: 0.02 });
        bright.reset(0, 0);
        expect(bright.environmentIntensity).toBe(AMBIENT_DEFAULTS.envMax);
        const mid = new AmbientTracker(() => 0.06, { ambientFloor: 0.02 });
        mid.reset(0, 0);
        expect(mid.environmentIntensity).toBeCloseTo((0.06 * 0.6 + 0.02) * AMBIENT_DEFAULTS.envScale, 10);
    });

    it("rejects a missing sampler", () => {
        expect(() => new AmbientTracker(null)).toThrow(TypeError);
    });
});
