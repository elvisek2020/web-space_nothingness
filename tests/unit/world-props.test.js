// [B] Prop recipes after the realism review (VIS-9, R4): plants are low-poly leaf blades in
// the material "foliage" (no emission), displays use "screen" / "screenWarm", cryo hoods
// "cryoGlass"; fixture:* stays for small light sources only. Deterministic, inside the prop.
import { describe, expect, it } from "vitest";
import { WriterSet } from "../../app/static/js/world/build/geometry-writer.js";
import { buildProps, PROP_KEYS } from "../../app/static/js/world/build/props.js";
import { createSectorMaterials } from "../../app/static/js/world/level-builder.js";
import { worldFor } from "./world-helpers.js";

const LEAF = "fixture:3e9b4f";
const SCREEN = "fixture:5fc8ff";
const SCREEN_WARM = "fixture:ffc27a";
const CRYO = "fixture:8ff3ff";

const prop = (index, kind, fields = {}) => ({
    index, roomIndex: 0, kind, variant: 0, x: 4, z: -2, rot: 0, w: 3, d: 1, h: 0.9, collide: true, blocksSight: false, ...fields,
});

/** Writes `props` into one zone and returns its WriterSet. */
function write(props) {
    const set = new WriterSet();
    buildProps({ rooms: [{ ceilingY: 6 }], interior: { props } }, [set]);
    return set;
}

function boundsOf(writer) {
    const p = writer.positions;
    const out = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity };
    for (let i = 0; i < writer.vertexCount * 3; i += 3) {
        out.minX = Math.min(out.minX, p[i]);
        out.maxX = Math.max(out.maxX, p[i]);
        out.minY = Math.min(out.minY, p[i + 1]);
        out.maxY = Math.max(out.maxY, p[i + 1]);
        out.minZ = Math.min(out.minZ, p[i + 2]);
        out.maxZ = Math.max(out.maxZ, p[i + 2]);
    }
    return out;
}

describe("prop materials (VIS-9, R4)", () => {
    it("planters and grow towers grow foliage blades, never glowing leaf boxes", () => {
        for (const [kind, fields] of [["planter", { w: 3.2, d: 0.9, h: 0.9 }], ["planter", { rot: 1, w: 0.8, d: 2.4 }], ["growTower", { w: 1.2, d: 1.2, h: 3 }]]) {
            const set = write([prop(3, kind, fields)]);
            const keys = set.entries().map(([key]) => key);
            expect(keys, kind).toContain(PROP_KEYS.foliage);
            expect(keys, kind).not.toContain(LEAF);
            const foliage = set.get(PROP_KEYS.foliage);
            // Irregular blades: many faces with non-axis normals.
            expect(foliage.triangleCount).toBeGreaterThan(40);
            const n = foliage.normals;
            let slanted = 0;
            for (let i = 0; i < foliage.vertexCount * 3; i += 3) {
                if (Math.abs(n[i]) > 0.05 && Math.abs(n[i]) < 0.95 && Math.abs(n[i + 1]) > 0.02) slanted += 1;
            }
            expect(slanted / foliage.vertexCount).toBeGreaterThan(0.5);
            // Inside the prop's footprint (its collider) and on top of the soil.
            const b = boundsOf(foliage);
            const p = prop(3, kind, fields);
            expect(b.minX).toBeGreaterThanOrEqual(p.x - p.w / 2 - 1e-6);
            expect(b.maxX).toBeLessThanOrEqual(p.x + p.w / 2 + 1e-6);
            expect(b.minZ).toBeGreaterThanOrEqual(p.z - p.d / 2 - 1e-6);
            expect(b.maxZ).toBeLessThanOrEqual(p.z + p.d / 2 + 1e-6);
            expect(b.minY).toBeGreaterThan(0.2);
        }
    });

    it("foliage is deterministic per prop index and differs between props", () => {
        const a = write([prop(7, "planter")]).get(PROP_KEYS.foliage);
        const b = write([prop(7, "planter")]).get(PROP_KEYS.foliage);
        const c = write([prop(8, "planter")]).get(PROP_KEYS.foliage);
        expect(Array.from(a.positions.subarray(0, a.vertexCount * 3))).toEqual(Array.from(b.positions.subarray(0, b.vertexCount * 3)));
        expect(Array.from(a.positions.subarray(0, a.vertexCount * 3))).not.toEqual(Array.from(c.positions.subarray(0, c.vertexCount * 3)));
    });

    it("displays use screen / screenWarm, cryo hoods cryoGlass; LEDs and beacons stay fixtures", () => {
        const props = [
            prop(0, "console", { w: 2, d: 0.9, h: 1.3 }),
            prop(1, "console", { w: 2, d: 0.9, h: 1.3 }),
            prop(2, "console", { w: 2, d: 0.9, h: 1.3 }),
            prop(3, "machine", { w: 2, d: 1.2, h: 2.2 }),
            prop(4, "machine", { variant: 2, w: 1, d: 0.8, h: 2.2 }),
            prop(5, "wallScreen", { w: 2.4, d: 0.2, h: 1.2, collide: false }),
            prop(6, "vendingMachine", { w: 1, d: 0.8, h: 2 }),
            prop(7, "bench", { w: 3, d: 0.8, h: 1 }),
            prop(8, "table", { w: 2, d: 0.9, h: 0.9 }),
            prop(9, "cryoPod", { w: 1, d: 2.2, h: 1.4 }),
            prop(10, "terminal", { w: 1.2, d: 0.8, h: 1.4 }),
        ];
        // Enough console indexes for both screen colours (hash01 < 0.7 cold, else warm).
        for (let i = 11; i < 31; i += 1) props.push(prop(i, "console", { w: 2, d: 0.9, h: 1.3 }));
        const keys = write(props).entries().map(([key]) => key);
        expect(keys).toEqual(expect.arrayContaining([PROP_KEYS.screen, PROP_KEYS.screenWarm, PROP_KEYS.cryoGlass]));
        expect(keys).not.toContain(SCREEN_WARM);
        expect(keys).not.toContain(LEAF);
        // The only cold-blue fixture left is the beacon stick above the objective terminal.
        const withoutTerminal = write(props.filter((p) => p.kind !== "terminal")).entries().map(([key]) => key);
        expect(withoutTerminal).not.toContain(SCREEN);
        // The cryo pod keeps a small status LED, not a glowing slab.
        const cryo = write([prop(9, "cryoPod", { w: 1, d: 2.2, h: 1.4 })]);
        const led = boundsOf(cryo.get(CRYO));
        expect((led.maxX - led.minX) * (led.maxZ - led.minZ)).toBeLessThan(0.05);
    });

    it("the cryo hood is an arch inside the pod's box, in every rotation", () => {
        for (const rot of [0, 1, 2, 3]) {
            const turned = rot === 1 || rot === 3;
            const pod = prop(3, "cryoPod", { rot, w: turned ? 1 : 2.2, d: turned ? 2.2 : 1, h: 1.1 });
            const set = write([pod]); // positions are float32: 1e-5 tolerance
            const hood = set.get(PROP_KEYS.cryoGlass);
            const b = boundsOf(hood);
            // Arch: more than two heights (a box has two), top below the pod's height.
            const heights = new Set();
            for (let i = 0; i < hood.vertexCount; i += 1) heights.add(Math.round(hood.positions[i * 3 + 1] * 1000));
            expect(heights.size, `rot ${rot}`).toBeGreaterThan(4);
            expect(b.minY, `rot ${rot}`).toBeGreaterThanOrEqual(0.62 - 1e-5);
            expect(b.maxY, `rot ${rot}`).toBeLessThanOrEqual(pod.h + 1e-5);
            // Along the pod's long side, within its footprint (the collider).
            for (const [key] of set.entries()) {
                const k = boundsOf(set.get(key));
                expect(k.minX, `${key} rot ${rot}`).toBeGreaterThanOrEqual(pod.x - pod.w / 2 - 1e-5);
                expect(k.maxX, `${key} rot ${rot}`).toBeLessThanOrEqual(pod.x + pod.w / 2 + 1e-5);
                expect(k.minZ, `${key} rot ${rot}`).toBeGreaterThanOrEqual(pod.z - pod.d / 2 - 1e-5);
                expect(k.maxZ, `${key} rot ${rot}`).toBeLessThanOrEqual(pod.z + pod.d / 2 + 1e-5);
                expect(k.maxY, `${key} rot ${rot}`).toBeLessThanOrEqual(pod.h + 1e-5);
            }
            const span = turned ? b.maxZ - b.minZ : b.maxX - b.minX;
            expect(span, `rot ${rot}`).toBeGreaterThan(1.7);
        }
    });

    it("the sector materials send the new keys to stream D's surfaceMaterial", () => {
        const calls = [];
        const materials = createSectorMaterials({ v7Look: true, factory: (key) => { calls.push(key); return { key }; } });
        for (const key of Object.values(PROP_KEYS)) expect(materials.get(key)).toEqual({ key });
        expect(calls).toEqual(Object.values(PROP_KEYS));
    });

    it("S4 (greenhouse) and S8 build without leaf or screen fixtures", async () => {
        for (const sector of [4, 8]) {
            const { plan } = await worldFor(sector, 424242 + sector - 1);
            const sets = plan.rooms.map(() => new WriterSet());
            buildProps(plan, sets);
            const keys = new Set(sets.flatMap((set) => set.entries().map(([key]) => key)));
            expect(keys.has(LEAF), `S${sector}`).toBe(false);
            expect(keys.has(SCREEN_WARM), `S${sector}`).toBe(false);
            if (sector === 4) expect(keys.has(PROP_KEYS.foliage)).toBe(true);
            expect(keys.has(PROP_KEYS.screen), `S${sector}`).toBe(true);
        }
    });
});
