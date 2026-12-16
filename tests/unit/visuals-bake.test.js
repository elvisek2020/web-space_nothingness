// [D] Baked bounce light (04 §6, §20.1): the vertex formula (local term behind a
// wall, wrap and window, room bounce, zero fixtures → ambientFloor, determinism),
// bakeField2D, the worker protocol, the bake client (worker, main-thread fallback,
// cancel) and the v7 lighting rig with the bake.
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { DEFAULT_LIGHT_BUDGETS, FixedLightPool, countSceneLights } from "../../app/static/js/render/light-pool.js";
import { bakeRoomIndex, createLightingV7 } from "../../app/static/js/render/lighting-rig-v7.js";
import {
    BAKE_DEFAULTS,
    bakeField2D,
    bakeVertices,
    bakeVerticesInto,
    createBakeContext,
    FIXTURE_STRIDE,
    IrradianceField,
    lumaOf,
    packFixtures,
    roomBounceTable,
    windowFalloff,
    wrapLight,
} from "../../app/static/js/visuals/bake/bake-core.js";
import {
    BakeClient,
    fillConstantIrradiance,
    hasBakedMaterial,
    readWorldVertices,
} from "../../app/static/js/visuals/bake/bake-client.js";
import { applyBakedPatch, BAKED_ATTRIBUTE } from "../../app/static/js/visuals/bake/baked-material.js";
import { createBakeWorkerState, handleBakeMessage } from "../../app/static/js/visuals/bake/bake-worker.js";
import { buildWorldV7 } from "../../app/static/js/world/level-builder.js";

const FLOOR = 0.02;

/** Walk grid 0.5 m: room 0 at x 0–5, a 1 m wall at x 5–6, room 1 at x 6–12; z 0–4. */
function twoRoomGrid({ wall = true } = {}) {
    const cols = 24;
    const rows = 8;
    const cells = new Uint8Array(cols * rows);
    const roomIndex = new Uint16Array(cols * rows);
    for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
            const k = row * cols + col;
            if (wall && (col === 10 || col === 11)) continue;
            cells[k] = 1;
            roomIndex[k] = col < 10 ? 1 : col >= 12 ? 2 : 0;
        }
    }
    return { cellSize: 0.5, originX: 0, originZ: 0, cols, rows, cells, roomIndex };
}

/** One packed white downlight in room 0 (intensity 10, range 8 → reach 12). */
function oneFixture(extra = {}) {
    return packFixtures([{
        id: "f0", x: 2.75, y: 2.8, z: 2, roomId: "room-0", bake: true, dead: false, intensity: 10,
        powerScale: 1, range: 8, distribution: 1, direction: { x: 0, y: -1, z: 0 }, color: 0xffffff, ...extra,
    }], (id) => (id === "room-0" ? 0 : id === "room-1" ? 1 : -1));
}

function context({ wall = true, fixtures = oneFixture().fixtures, rooms = new Float32Array(6) } = {}) {
    return createBakeContext({ grid: twoRoomGrid({ wall }), fixtures, rooms, ambientFloor: FLOOR });
}

/** Bakes single vertices: [x, y, z, nx, ny, nz] each → RGB per vertex (bakePoints) or red only (bakeReds). */
function bakePoints(ctx, points, extra = {}) {
    const positions = new Float32Array(points.length * 3);
    const normals = new Float32Array(points.length * 3);
    points.forEach((p, i) => {
        positions.set(p.slice(0, 3), i * 3);
        normals.set(p.slice(3, 6), i * 3);
    });
    return bakeVertices({ context: ctx, positions, normals, ...extra }).irradiance;
}

function bakeReds(ctx, points, extra = {}) {
    const rgb = bakePoints(ctx, points, extra);
    return points.map((_, i) => rgb[i * 3]);
}

function bakedMaterial() {
    return applyBakedPatch(new THREE.MeshStandardMaterial(), {});
}

/** Floor (normal up) of [x0, x1] × [z0, z1] in world space, `segments` per axis. */
function floorMesh(x0, x1, z0, z1, segments = 4, material = bakedMaterial()) {
    const geometry = new THREE.PlaneGeometry(x1 - x0, z1 - z0, segments, segments);
    geometry.rotateX(-Math.PI / 2);
    geometry.translate((x0 + x1) / 2, 0, (z0 + z1) / 2);
    return new THREE.Mesh(geometry, material);
}

describe("bake formula helpers", () => {
    it("wrap and window follow 04 §6.2", () => {
        expect(wrapLight(1)).toBeCloseTo(1, 12);
        expect(wrapLight(-0.6)).toBe(0);
        expect(wrapLight(-1)).toBe(0);
        expect(wrapLight(0)).toBeCloseTo(0.6 / 1.6, 12);
        expect(windowFalloff(0, 12)).toBe(1);
        expect(windowFalloff(12, 12)).toBe(0);
        expect(windowFalloff(15, 12)).toBe(0); // 0 beyond the reach
        expect(windowFalloff(6, 12)).toBeCloseTo((1 - 0.5 ** 4) ** 2, 12);
        let previous = 1;
        for (let d = 0.5; d <= 12; d += 0.5) {
            const value = windowFalloff(d, 12);
            expect(value).toBeLessThanOrEqual(previous);
            previous = value;
        }
    });

    it("packs only the shining bake fixtures with linear colours and room indices", () => {
        const anchors = [
            { id: "a", x: 1, y: 3, z: 2, roomId: "r1", bake: true, dead: false, intensity: 4, powerScale: 0.5, range: 6, distribution: 0, direction: { x: 0, y: -2, z: 0 }, color: 0xff8000 },
            { id: "b", x: 1, y: 3, z: 2, roomId: "r1", bake: false, dead: false, intensity: 4, range: 6, color: 0xffffff },
            { id: "c", x: 1, y: 3, z: 2, roomId: "r1", bake: true, dead: true, intensity: 4, range: 6, color: 0xffffff },
            { id: "d", x: 1, y: 3, z: 2, roomId: "r1", bake: true, dead: false, intensity: 0, range: 6, color: 0xffffff },
        ];
        const { fixtures, ids, count } = packFixtures(anchors, (id) => (id === "r1" ? 7 : -1));
        expect(count).toBe(1);
        expect(ids).toEqual(["a"]);
        expect(fixtures).toHaveLength(FIXTURE_STRIDE);
        expect([...fixtures.slice(0, 6)]).toEqual([1, 3, 2, 0, -1, 0]); // direction normalised
        expect(fixtures[6]).toBeCloseTo(1, 6);
        expect(fixtures[7]).toBeCloseTo(new THREE.Color(0xff8000).g, 6); // linear (THREE.Color converts)
        expect(fixtures[8]).toBe(0);
        expect(fixtures[9]).toBe(2); // intensity × powerScale
        expect([fixtures[10], fixtures[11], fixtures[12]]).toEqual([6, 0, 7]);
    });

    it("builds the room table by Room.index with capped average and weighted colour", () => {
        const rooms = [{ id: "x", index: 1 }, { id: "y", index: 0 }];
        const anchors = [
            { roomId: "x", intensity: 3, color: 0xff0000 },
            { roomId: "x", intensity: 1, color: 0x0000ff },
            { roomId: "x", intensity: 5, color: 0x00ff00, dead: true },
            { roomId: "y", intensity: 2, color: 0xffffff, powerScale: 0 },
        ];
        const table = roomBounceTable(rooms, anchors, [0.5, 2]);
        expect(table).toHaveLength(6);
        // Room "x" (index 1): avg 0.5, colour 3/4 red + 1/4 blue.
        expect([...table.slice(3, 6)].map((v) => +v.toFixed(6))).toEqual([0.375, 0, 0.125]);
        // Room "y" (index 0): avg capped at 1.2, no shining anchor → white.
        expect([...table.slice(0, 3)].map((v) => +v.toFixed(6))).toEqual([1.2, 1.2, 1.2]);
    });
});

describe("bakeVertices", () => {
    it("matches the formula for a floor vertex under a fixture", () => {
        const ctx = context();
        const [r, g, b] = bakePoints(ctx, [[2.75, 0, 2, 0, 1, 0]]);
        const d = 2.8;
        const expected = FLOOR + (0.18 * 10 * 1 * 1 * windowFalloff(d, 12)) / (d * d + 1);
        expect(r).toBeCloseTo(expected, 5);
        expect(g).toBeCloseTo(expected, 5);
        expect(b).toBeCloseTo(expected, 5);
    });

    it("gives a vertex behind a wall no local term", () => {
        const point = [8.25, 0, 2, 0, 1, 0];
        const [walled] = bakeReds(context({ wall: true }), [point]);
        const [open] = bakeReds(context({ wall: false }), [point]);
        expect(walled).toBeCloseTo(FLOOR, 7);
        // d = 6.17 m: 0.18 · 10 · D 0.454 · wrap 0.66 · win 0.865 / (d² + 1) ≈ 0.0119
        expect(open).toBeCloseTo(FLOOR + 0.0119, 3);
    });

    it("applies distribution, wrap and reach", () => {
        const ctx = context({ wall: false });
        const [ceiling, wallFront, wallBack, far] = bakeReds(ctx, [
            [3.5, 3.0, 2, 0, -1, 0], //   ceiling beside the downlight: D = 0
            [0, 1.5, 2, 1, 0, 0], //      wall facing the fixture
            [0, 1.5, 2, -1, 0, 0], //     back of the wall: wrap 0
            [11.99, 0, 2, 0, 1, 0], //   9.6 m away, inside the reach of 12 m
        ]);
        expect(ceiling).toBeCloseTo(FLOOR, 7);
        expect(wallFront).toBeGreaterThan(FLOOR + 0.01);
        expect(wallBack).toBeCloseTo(FLOOR, 7);
        expect(far).toBeGreaterThan(FLOOR);
        const tight = createBakeContext({
            grid: twoRoomGrid({ wall: false }), fixtures: oneFixture({ range: 4 }).fixtures, rooms: new Float32Array(6), ambientFloor: FLOOR,
        });
        const [outOfReach] = bakeReds(tight, [[11.99, 0, 2, 0, 1, 0]]);
        expect(outOfReach).toBe(Math.fround(FLOOR)); // 0 beyond 1.5 × range
    });

    it("adds the room bounce by the room the surface faces", () => {
        const rooms = new Float32Array([0, 0, 0, 0.5, 0.25, 0.1]);
        const ctx = context({ fixtures: new Float32Array(0), rooms });
        const [floorR, , , ceilingR, ceilingG, ceilingB] = bakePoints(ctx, [
            [8, 0, 2, 0, 1, 0],
            [8, 3, 2, 0, -1, 0],
        ]);
        expect(floorR).toBeCloseTo(FLOOR + 0.22 * 0.7 * 0.5, 6);
        expect(ceilingR).toBeCloseTo(FLOOR + 0.22 * 1.0 * 0.5, 6);
        expect(ceilingG).toBeCloseTo(FLOOR + 0.22 * 0.25, 6);
        expect(ceilingB).toBeCloseTo(FLOOR + 0.22 * 0.1, 6);
        // Wall face of room 1 at x = 6 (normal +X) starts in room 1; the room-0 side gets nothing.
        const [wall1, wall0] = bakeReds(ctx, [[6, 1.5, 2, 1, 0, 0], [5, 1.5, 2, -1, 0, 0]]);
        expect(wall1).toBeCloseTo(FLOOR + 0.22 * 0.7 * 0.5, 6);
        expect(wall0).toBeCloseTo(FLOOR, 7);
        // A start cell without a room (the wall) uses the job's fallback room.
        const inWall = bakePoints(ctx, [[5.5, 1.5, 2, 0, 1, 0]], { fallbackRoom: 1 });
        expect(inWall[0]).toBeCloseTo(FLOOR + 0.22 * 0.7 * 0.5, 6);
    });

    it("gives ambientFloor without fixtures and room light", () => {
        const ctx = context({ fixtures: new Float32Array(0) });
        const result = bakePoints(ctx, [[1, 0, 1, 0, 1, 0], [9, 2, 3, 1, 0, 0], [3, 3, 1, 0, -1, 0]]);
        for (const value of result) expect(value).toBeCloseTo(FLOOR, 7);
    });

    it("takes the visibility of dressing from the instance centre", () => {
        const ctx = context();
        const positions = new Float32Array([8.25, 0.5, 2]);
        const normals = new Float32Array([0, 1, 0]);
        const own = bakeVertices({ context: ctx, positions, normals }).irradiance[0];
        const shared = bakeVertices({
            context: ctx, positions, normals, instanceOf: new Int32Array([0]), instanceCenters: new Float32Array([4.5, 0.5, 2]),
        }).irradiance[0];
        expect(own).toBeCloseTo(FLOOR, 7);
        expect(shared).toBeGreaterThan(FLOOR + 0.01);
    });

    it("is deterministic and independent of batching and order", () => {
        const fixtures = packFixtures([
            { id: "a", x: 2.75, y: 2.8, z: 2, roomId: "room-0", bake: true, intensity: 10, range: 8, distribution: 1, direction: { x: 0, y: -1, z: 0 }, color: 0xffd8a0 },
            { id: "b", x: 9, y: 2.8, z: 1, roomId: "room-1", bake: true, intensity: 6, range: 6, distribution: 0.6, direction: { x: -0.8, y: -0.6, z: 0 }, color: 0xa0c0ff },
        ], (id) => (id === "room-0" ? 0 : 1)).fixtures;
        const rooms = new Float32Array([0.3, 0.3, 0.3, 0.2, 0.2, 0.25]);
        const count = 600;
        const positions = new Float32Array(count * 3);
        const normals = new Float32Array(count * 3);
        let seed = 12345;
        const random = () => {
            seed = (seed * 1103515245 + 12345) >>> 0;
            return seed / 4294967296;
        };
        for (let i = 0; i < count; i += 1) {
            positions.set([random() * 12, random() * 3.2, random() * 4], i * 3);
            const n = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]][Math.floor(random() * 6)];
            normals.set(n, i * 3);
        }
        const make = () => createBakeContext({ grid: twoRoomGrid(), fixtures, rooms, ambientFloor: FLOOR });
        const whole = bakeVertices({ context: make(), positions, normals }).irradiance;
        const again = bakeVertices({ context: make(), positions, normals }).irradiance;
        expect(again).toEqual(whole);
        const reversed = new Float32Array(count * 3);
        const ctx = make();
        for (let start = count - 64; start > -64; start -= 64) {
            bakeVerticesInto(ctx, { positions, normals }, reversed, Math.max(0, start), start + 64);
        }
        expect(reversed).toEqual(whole);
        expect(Math.min(...whole)).toBeGreaterThanOrEqual(FLOOR);
    });
});

describe("bakeField2D and its sampler", () => {
    it("bakes 1 m cells at 1.2 m, −1 without floor, darker behind the wall", () => {
        const rooms = new Float32Array([0.4, 0.4, 0.4, 0.1, 0.1, 0.1]);
        const ctx = context({ rooms });
        const field = bakeField2D(ctx);
        expect([field.cols, field.rows, field.cell, field.originX, field.originZ]).toEqual([12, 4, 1, 0, 0]);
        expect(field.rgb).toHaveLength(12 * 4 * 3);
        const at = (col, row) => field.luma[row * field.cols + col];
        expect(at(5, 1)).toBe(-1); // the 1 m wall column
        const lit = at(2, 2);
        const behind = at(8, 2);
        expect(lit).toBeGreaterThan(behind);
        // Behind the wall only the room term: ambientFloor + 0.22 · 0.775 · avgE.
        expect(behind).toBeCloseTo(FLOOR + 0.22 * 0.775 * 0.1, 6);
        expect(lumaOf(field.rgb[(2 * 12 + 2) * 3], field.rgb[(2 * 12 + 2) * 3 + 1], field.rgb[(2 * 12 + 2) * 3 + 2])).toBeCloseTo(lit, 6);
        // Under the fixture: local term with the sphere-mean wrap 0.4.
        const d = Math.hypot(2.5 - 2.75, 2.8 - 1.2, 2.5 - 2);
        const expected = FLOOR + (0.18 * 0.4 * 10 * windowFalloff(d, 12) * (1.6 / d)) / (d * d + 1) + 0.22 * 0.775 * 0.4;
        expect(lit).toBeCloseTo(expected, 5);
    });

    it("samples bilinearly over valid cells only", () => {
        const sampler = new IrradianceField({
            cols: 2, rows: 2, originX: 0, originZ: 0, cell: 1,
            rgb: new Float32Array(12), luma: new Float32Array([0.2, 0.4, 0.6, -1]),
        });
        expect(sampler.validCells).toBe(3);
        expect(sampler.mean).toBeCloseTo(0.4, 6);
        expect(sampler.sample(0.5, 0.5)).toBeCloseTo(0.2, 6);
        expect(sampler.sample(1, 0.5)).toBeCloseTo(0.3, 6);
        // Next to the invalid cell the weights renormalise over the valid ones.
        expect(sampler.sample(1.5, 1.5)).toBe(-1);
        expect(sampler.sample(1.4, 1.4)).toBeGreaterThan(0.2);
        expect(sampler.sample(-5, -5)).toBe(-1);
    });
});

describe("bake worker protocol", () => {
    it("answers sector, field and bake messages and drops cancelled sectors", () => {
        const state = createBakeWorkerState();
        const grid = twoRoomGrid();
        const sector = { type: "sector", sector: 4, grid, fixtures: oneFixture().fixtures, rooms: new Float32Array(6), ambientFloor: FLOOR };
        expect(handleBakeMessage(state, sector).message).toEqual({ type: "sector", sector: 4, ok: true });
        const field = handleBakeMessage(state, { type: "field", sector: 4, id: -1 });
        expect(field.message.field.cols).toBe(12);
        expect(field.transfer).toHaveLength(2);
        const positions = new Float32Array([2.75, 0, 2]);
        const normals = new Float32Array([0, 1, 0]);
        const answer = handleBakeMessage(state, { type: "bake", sector: 4, id: 0, positions, normals });
        expect(answer.message.type).toBe("bake");
        expect(answer.transfer[0]).toBe(answer.message.irradiance.buffer);
        const direct = bakeVertices({ grid, fixtures: oneFixture().fixtures, rooms: new Float32Array(6), ambientFloor: FLOOR, positions, normals });
        expect(answer.message.irradiance).toEqual(direct.irradiance);
        expect(handleBakeMessage(state, { type: "bake", sector: 5, id: 1, positions, normals }).message.type).toBe("error");
        expect(handleBakeMessage(state, { type: "drop", sector: 4 })).toBeNull();
        expect(handleBakeMessage(state, { type: "bake", sector: 4, id: 2, positions, normals })).toBeNull();
    });
});

/** Fake module worker running the real handler asynchronously (structured clone of the data). */
class FakeWorker {
    constructor({ fail = false, silent = false, hangAfterSector = false } = {}) {
        this.state = createBakeWorkerState();
        this.fail = fail;
        this.silent = silent;
        this.hangAfterSector = hangAfterSector;
        this.messages = 0;
        this.terminated = false;
        this.onmessage = null;
        this.onerror = null;
    }

    postMessage(data) {
        this.messages += 1;
        const copy = structuredClone(data);
        setTimeout(() => {
            if (this.terminated || this.silent) return;
            if (this.fail) {
                this.onerror?.({ message: "boom", preventDefault() {} });
                return;
            }
            // CORR-9: acknowledges the sector, then never answers again.
            if (this.hangAfterSector && copy.type !== "sector") return;
            const answer = handleBakeMessage(this.state, copy);
            if (answer) this.onmessage?.({ data: structuredClone(answer.message) });
        }, 0);
    }

    terminate() {
        this.terminated = true;
    }
}

function clientInput(meshes, extra = {}) {
    return {
        walkGrid: twoRoomGrid(),
        fixtures: oneFixture().fixtures,
        rooms: new Float32Array([0.3, 0.3, 0.3, 0.1, 0.1, 0.1]),
        ambientFloor: FLOOR,
        entries: meshes.map((mesh, i) => ({ mesh, room: i % 2 })),
        ...extra,
    };
}

function attributeOf(mesh) {
    return mesh.geometry.attributes[BAKED_ATTRIBUTE];
}

describe("bake client", () => {
    it("bakes on the main thread in batches without a worker", async () => {
        const meshes = [floorMesh(0, 5, 0, 4), floorMesh(6, 12, 0, 4)];
        let yields = 0;
        const client = new BakeClient({ workerFactory: null, batchVertices: 10, yieldToMain: async () => { yields += 1; } });
        let field = null;
        let progress = 0;
        const task = client.bakeSector(clientInput(meshes, { onField: (value) => { field = value; }, onProgress: (ratio) => { progress = ratio; } }));
        const stats = await task.done;
        expect(stats.mode).toBe("main");
        expect(stats.worker).toBe(false);
        expect(stats.vertices).toBe(50);
        expect(stats.meshes).toBe(2);
        expect(yields).toBeGreaterThanOrEqual(5); // 25 vertices per mesh in batches of 10
        expect(progress).toBe(1);
        expect(field.cols).toBe(12);
        expect(stats.fieldCells).toBe(44); // 12 × 4 cells without the 1 m wall column
        expect(meshes[0].geometry.userData.baked).toBe(true);
        const lit = attributeOf(meshes[0]).array;
        const dark = attributeOf(meshes[1]).array;
        expect(Math.max(...lit)).toBeGreaterThan(Math.max(...dark));
        expect(client.getStats().mainThreadBakes).toBe(1);
    });

    it("bakes in the worker with the same result and reuses the attribute arrays", async () => {
        const reference = [floorMesh(0, 5, 0, 4), floorMesh(6, 12, 0, 4)];
        await new BakeClient({ workerFactory: null, yieldToMain: async () => {} }).bakeSector(clientInput(reference)).done;
        const meshes = [floorMesh(0, 5, 0, 4), floorMesh(6, 12, 0, 4)];
        fillConstantIrradiance(meshes, () => 0.05, () => 0.05);
        const arrays = meshes.map((mesh) => attributeOf(mesh).array);
        const versions = meshes.map((mesh) => attributeOf(mesh).version);
        const workers = [];
        const client = new BakeClient({ workerFactory: () => { const w = new FakeWorker(); workers.push(w); return w; } });
        const stats = await client.bakeSector(clientInput(meshes)).done;
        expect(stats.mode).toBe("worker");
        expect(stats.worker).toBe(true);
        expect(stats.jobs).toBe(2);
        meshes.forEach((mesh, i) => {
            expect(attributeOf(mesh).array).toBe(arrays[i]);
            expect(attributeOf(mesh).version).toBeGreaterThan(versions[i]);
            expect(attributeOf(mesh).array).toEqual(attributeOf(reference[i]).array);
        });
        // The worker stays for the next sector.
        await client.bakeSector(clientInput([floorMesh(0, 5, 0, 4)])).done;
        expect(workers).toHaveLength(1);
        expect(client.getStats()).toMatchObject({ workerBakes: 2, worker: true, workerBroken: false });
        client.dispose();
        expect(workers[0].terminated).toBe(true);
    });

    it("falls back to the main thread when the worker fails or stays silent", async () => {
        for (const options of [{ fail: true }, { silent: true }]) {
            const meshes = [floorMesh(0, 5, 0, 4)];
            const client = new BakeClient({ workerFactory: () => new FakeWorker(options), startTimeoutMs: 30, yieldToMain: async () => {} });
            const warn = console.warn;
            console.warn = () => {};
            try {
                const stats = await client.bakeSector(clientInput(meshes)).done;
                expect(stats.mode).toBe("main");
            } finally {
                console.warn = warn;
            }
            expect(client.getStats().workerBroken).toBe(true);
            expect(Math.max(...attributeOf(meshes[0]).array)).toBeGreaterThan(FLOOR);
        }
    });

    // CORR-9: a worker that acknowledges the sector and then stays silent must not leave the
    // task (and lighting.ready, the loading screen) pending forever.
    it("fails over to the main thread when the worker stalls after acknowledging the sector", async () => {
        const meshes = [floorMesh(0, 5, 0, 4), floorMesh(6, 12, 0, 4)];
        const workers = [];
        const client = new BakeClient({
            workerFactory: () => { const w = new FakeWorker({ hangAfterSector: true }); workers.push(w); return w; },
            startTimeoutMs: 1000,
            watchdogMinMs: 40,
            watchdogPerJobMs: 5,
            yieldToMain: async () => {},
        });
        const warn = console.warn;
        const warnings = [];
        console.warn = (...args) => warnings.push(args.join(" "));
        let stats;
        try {
            stats = await client.bakeSector(clientInput(meshes)).done;
        } finally {
            console.warn = warn;
        }
        expect(stats.mode).toBe("main");
        expect(stats.vertices).toBe(50);
        expect(client.getStats().workerBroken).toBe(true);
        expect(warnings.some((text) => /stalled/.test(text))).toBe(true);
        expect(Math.max(...attributeOf(meshes[0]).array)).toBeGreaterThan(FLOOR);
    });

    it("bakes dressing entries with the visibility of their instance centres (worker and main thread)", async () => {
        // Three patches in room 1 behind the wall; one job (same room), so the second
        // dressing entry's instance index must be shifted past the first entry's.
        const centresLit = new Float32Array([4.5, 0.5, 2]); // room 0, sees the fixture
        const centresDark = new Float32Array([8.5, 0.5, 2, 9.5, 0.5, 2]); // room 1, behind the wall
        const make = () => {
            const lit = floorMesh(8, 9, 1, 2, 1);
            const plain = floorMesh(8, 9, 1, 2, 1);
            const dark = floorMesh(8, 9, 1, 2, 1);
            return {
                meshes: [lit, plain, dark],
                entries: [
                    { mesh: lit, room: 1, instanceOf: new Int32Array(4).fill(0), instanceCenters: centresLit },
                    { mesh: plain, room: 1 },
                    { mesh: dark, room: 1, instanceOf: new Int32Array([0, 1, 0, -1]), instanceCenters: centresDark },
                ],
            };
        };
        const reference = (mesh, extra = {}) => {
            const ctx = createBakeContext({ grid: twoRoomGrid(), fixtures: oneFixture().fixtures, rooms: new Float32Array([0.3, 0.3, 0.3, 0.1, 0.1, 0.1]), ambientFloor: FLOOR });
            return bakeVertices({ context: ctx, positions: mesh.geometry.attributes.position.array, normals: mesh.geometry.attributes.normal.array, fallbackRoom: 1, ...extra }).irradiance;
        };
        for (const workerFactory of [null, () => new FakeWorker()]) {
            const { meshes, entries } = make();
            const client = new BakeClient({ workerFactory, yieldToMain: async () => {} });
            const stats = await client.bakeSector({ ...clientInput([]), entries }).done;
            expect(stats.mode).toBe(workerFactory ? "worker" : "main");
            expect(stats.jobs).toBe(1);
            const [lit, plain, dark] = meshes.map((mesh) => attributeOf(mesh).array);
            expect(lit).toEqual(reference(meshes[0], { instanceOf: new Int32Array(4).fill(0), instanceCenters: centresLit }));
            expect(dark).toEqual(reference(meshes[2], { instanceOf: new Int32Array([0, 1, 0, -1]), instanceCenters: centresDark }));
            expect(plain).toEqual(reference(meshes[1]));
            expect(Math.min(...lit)).toBeGreaterThan(Math.max(...plain)); // the instance centre sees the fixture
            expect(dark).toEqual(plain); // centres behind the wall: same as per vertex
            client.dispose();
        }
    });

    it("prestarts the worker once and drops a worker that fails while idle", async () => {
        const workers = [];
        const client = new BakeClient({ workerFactory: () => { const w = new FakeWorker(); workers.push(w); return w; } });
        expect(client.prestart()).toBe(true);
        expect(client.prestart()).toBe(true);
        expect(workers).toHaveLength(1);
        expect((await client.bakeSector(clientInput([floorMesh(0, 5, 0, 4)])).done).mode).toBe("worker");
        expect(workers).toHaveLength(1);
        client.dispose();
        expect(client.prestart()).toBe(false);

        const broken = new BakeClient({ workerFactory: () => new FakeWorker(), startTimeoutMs: 60_000, yieldToMain: async () => {} });
        expect(broken.prestart()).toBe(true);
        const warn = console.warn;
        console.warn = () => {};
        try {
            broken.worker.onerror({ message: "module failed", preventDefault() {} });
        } finally {
            console.warn = warn;
        }
        expect(broken.getStats()).toMatchObject({ worker: false, workerBroken: true, workerError: "module failed" });
        // The next bake goes to the main thread at once (no start timeout).
        const stats = await broken.bakeSector(clientInput([floorMesh(0, 5, 0, 4)])).done;
        expect(stats.mode).toBe("main");
    });

    it("writes nothing after cancel", async () => {
        const meshes = [floorMesh(0, 5, 0, 4)];
        const client = new BakeClient({ workerFactory: () => new FakeWorker() });
        const task = client.bakeSector(clientInput(meshes));
        task.cancel();
        const stats = await task.done;
        expect(stats.cancelled).toBe(true);
        expect(attributeOf(meshes[0])).toBeUndefined();
        expect(client.getStats().active).toBe(0);
    });

    it("reads transformed meshes in world space", () => {
        const geometry = new THREE.PlaneGeometry(2, 2, 1, 1); // local normal +Z
        const mesh = new THREE.Mesh(geometry, bakedMaterial());
        mesh.position.set(3, 1, 2);
        mesh.rotation.x = -Math.PI / 2; // normal +Y in world space
        mesh.scale.set(2, 1, 1);
        const positions = new Float32Array(12);
        const normals = new Float32Array(12);
        expect(readWorldVertices(mesh, positions, normals)).toBe(4);
        for (let i = 0; i < 4; i += 1) {
            expect(normals[i * 3]).toBeCloseTo(0, 6);
            expect(normals[i * 3 + 1]).toBeCloseTo(1, 6);
            expect(positions[i * 3 + 1]).toBeCloseTo(1, 6);
        }
        expect(Math.max(positions[0], positions[3], positions[6], positions[9])).toBeCloseTo(5, 6); // 3 + 2 · 1
        expect(hasBakedMaterial(mesh)).toBe(true);
        expect(hasBakedMaterial(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial()))).toBe(false);
    });

    it("fills the constant room bounce per vertex and the fallback for instanced meshes", () => {
        const grid = twoRoomGrid();
        const valueAt = (x, z) => {
            const col = Math.floor(x / 0.5);
            const row = Math.floor(z / 0.5);
            if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return -1;
            const room = grid.roomIndex[row * grid.cols + col] - 1;
            return room === 0 ? 0.3 : room === 1 ? 0.1 : -1;
        };
        const mesh = floorMesh(0, 12, 0, 4, 12);
        const instanced = new THREE.InstancedMesh(new THREE.BoxGeometry(), bakedMaterial(), 2);
        const result = fillConstantIrradiance([mesh, instanced], valueAt, () => 0.2);
        expect(result.meshes).toBe(2);
        const array = attributeOf(mesh).array;
        const position = mesh.geometry.attributes.position.array;
        for (let i = 0; i < position.length / 3; i += 1) {
            const x = position[i * 3];
            const z = position[i * 3 + 2];
            const expected = z >= 4 || x >= 12 ? 0.2 : x < 5 ? 0.3 : x >= 6 ? 0.1 : 0.2;
            expect(array[i * 3]).toBeCloseTo(expected, 6);
        }
        expect(attributeOf(instanced).array.every((v) => Math.abs(v - 0.2) < 1e-6)).toBe(true);
        // Without force existing values stay.
        fillConstantIrradiance([mesh], () => 0.9, () => 0.9);
        expect(attributeOf(mesh).array).toBe(array);
    });
});

// --- v7 lighting rig with the bake --------------------------------------------------

function rect(minX, maxX, minZ, maxZ) {
    return { minX, maxX, minZ, maxZ };
}

function room(index, bounds, extra = {}) {
    return {
        id: `room-${index}`, index, kind: "storage", label: `M ${index}`, rects: [bounds], bounds,
        center: { x: (bounds.minX + bounds.maxX) / 2, z: (bounds.minZ + bounds.maxZ) / 2 },
        anchor: { x: (bounds.minX + bounds.maxX) / 2, z: (bounds.minZ + bounds.maxZ) / 2 },
        floorY: 0, ceilingY: 3.2, doors: [], tags: [], lightProfile: "normal", ...extra,
    };
}

function rigWorld() {
    const rooms = [room(0, rect(0, 5, 0, 4)), room(1, rect(6, 12, 0, 4))];
    const anchor = (id, roomId, x, z) => ({
        id, x, y: 2.9, z, roomId, kind: "ceiling", color: 0xffffff, intensity: 3, range: 10, decay: 2,
        flicker: "none", castShadow: false, fixtureId: null,
    });
    const meshA = floorMesh(0, 5, 0, 4);
    meshA.userData = { roomId: "room-0", bake: true, surface: "floor" };
    const meshB = floorMesh(6, 12, 0, 4);
    meshB.userData = { roomId: "room-1", bake: true, surface: "floor" };
    const lens = floorMesh(2, 3, 1, 2, 1);
    lens.userData = { roomId: "room-0", bake: false, surface: "fixture" };
    return {
        generator: "v7",
        seed: 3,
        rooms,
        doors: [{ id: "door-0", a: "room-0", b: "room-1" }],
        lightAnchors: [anchor("a0", "room-0", 2.5, 2), anchor("a1", "room-0", 1, 1), anchor("b0", "room-1", 9, 2)],
        walkGrid: twoRoomGrid(),
        playerStart: { x: 2.5, y: 1.6, z: 2 },
        staticMeshes: [meshA, meshB, lens],
        ceilingY: 3.2,
    };
}

function rigCtx() {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 180);
    camera.position.set(2.5, 1.6, 2);
    scene.add(camera);
    return { scene, camera, lights: new FixedLightPool(scene, DEFAULT_LIGHT_BUDGETS.high), renderer: null, flags: { test: true } };
}

describe("v7 lighting rig with the bake", () => {
    it("fills the room bounce at once in test mode and bakes on request", async () => {
        const world = rigWorld();
        const ctx = rigCtx();
        const lightsBefore = countSceneLights(ctx.scene, {});
        const bakeClient = new BakeClient({ workerFactory: null, yieldToMain: async () => {} });
        const rig = createLightingV7(ctx, world, { number: 1 }, { quality: "high", test: true, bakeClient });
        await rig.ready;
        expect(rig.getStats().bake).toMatchObject({ mode: "constant", constantMeshes: 3, baked: false, ms: 0 });
        const [meshA, meshB, lens] = world.staticMeshes;
        expect(attributeOf(meshA).array[0]).toBeCloseTo(rig.field.field[0], 6);
        expect(attributeOf(meshB).array[0]).toBeCloseTo(rig.field.field[1], 6);
        expect(rig.field.field[0]).toBeGreaterThan(rig.field.field[1]); // two anchors against one
        const constantA = attributeOf(meshA).array.slice();
        const analytic = rig.sampleIrradiance(2.5, 2);

        const stats = await rig.rebake();
        expect(stats.mode).toBe("main");
        const bake = rig.getStats().bake;
        expect(bake).toMatchObject({ mode: "baked", baked: true, meshes: 2, fixtures: 3 });
        expect(bake.ms).toBeGreaterThan(0);
        expect(bake.fieldCells).toBe(44);
        expect(attributeOf(meshA).array).not.toEqual(constantA);
        expect(attributeOf(lens).array.every((v) => Math.abs(v - rig.field.field[0]) < 1e-6)).toBe(true); // bake: false keeps the constant
        expect(rig.bakedField).toBeInstanceOf(IrradianceField);
        const baked = rig.sampleIrradiance(2.5, 2);
        expect(baked).not.toBeCloseTo(analytic, 4);
        // Room power scales the baked field down to the ambient floor (04 §5.9 for dynamic objects).
        rig.setRoomPower("room-0", 0);
        expect(rig.sampleIrradiance(2.5, 2)).toBeCloseTo(rig.theme.ambientFloor, 6);
        // Light set unchanged by the bake.
        expect(countSceneLights(ctx.scene, {})).toEqual(lightsBefore);
        rig.dispose();
    });

    it("bakes by itself in production and resolves ready afterwards", async () => {
        const world = rigWorld();
        const ctx = { ...rigCtx(), flags: { test: false } };
        const bakeClient = new BakeClient({ workerFactory: () => new FakeWorker() });
        const rig = createLightingV7(ctx, world, { number: 1 }, { quality: "low", test: false, bakeClient });
        expect(rig.getStats().bake.mode).toBe("pending");
        await rig.ready;
        expect(rig.getStats().bake).toMatchObject({ mode: "baked", worker: true, baked: true });
        rig.dispose();
        bakeClient.dispose();
    });

    it("cancels a running bake when the sector is disposed", async () => {
        const world = rigWorld();
        const ctx = { ...rigCtx(), flags: { test: false } };
        const bakeClient = new BakeClient({ workerFactory: () => new FakeWorker() });
        const rig = createLightingV7(ctx, world, { number: 1 }, { quality: "high", test: false, bakeClient });
        const constant = attributeOf(world.staticMeshes[0]).array.slice();
        rig.dispose();
        await rig.ready;
        expect(attributeOf(world.staticMeshes[0]).array).toEqual(constant);
        expect(bakeClient.getStats().active).toBe(0);
    });

    it("passes the instance table of merged dressing to the bake", async () => {
        const world = rigWorld();
        // Two identical patches in room 1; the dressing one takes its visibility (and its
        // room) from an instance centre in room 0 behind the wall.
        const plain = floorMesh(8, 9, 1, 2, 1);
        plain.userData = { roomId: "room-1", bake: true, surface: "prop" };
        const dressing = floorMesh(8, 9, 1, 2, 1);
        dressing.userData = {
            roomId: "room-1", bake: true, surface: "prop",
            bakeInstances: { instanceOf: new Int32Array(4).fill(0), centers: new Float32Array([4.5, 0.5, 2]) },
        };
        world.staticMeshes.push(plain, dressing);
        const bakeClient = new BakeClient({ workerFactory: null, yieldToMain: async () => {} });
        const rig = createLightingV7(rigCtx(), world, { number: 1 }, { quality: "high", test: true, bakeClient });
        const stats = await rig.rebake();
        expect(stats.meshes).toBe(4);
        const own = attributeOf(plain).array;
        const shared = attributeOf(dressing).array;
        expect(own.every(Number.isFinite) && shared.every(Number.isFinite)).toBe(true);
        expect(shared).not.toEqual(own);
        // From the instance centre only the distant room-0 fixtures are visible, not room 1's own one
        // right above the patch: the light varies less over the patch.
        expect(Math.max(...shared) - Math.min(...shared)).toBeLessThan(Math.max(...own) - Math.min(...own));
        rig.dispose();
    });

    it("maps door meshes to the room on side a", () => {
        const map = bakeRoomIndex(rigWorld());
        expect(map.get("room-1")).toBe(1);
        expect(map.get("door-0")).toBe(0);
    });

    it("bakes sector 9 of the v7 station within the budget", async () => {
        const config = LEVEL_CONFIGS[8];
        const shared = new Map();
        const materialFactory = (key) => {
            if (!shared.has(key)) shared.set(key, bakedMaterial());
            return shared.get(key);
        };
        const world = buildWorldV7({ flags: { test: true }, scene: null, noise: null }, config, 424242, { quality: "high", materialFactory });
        const ctx = { ...rigCtx(), flags: { test: false } };
        const bakeClient = new BakeClient({ workerFactory: null, yieldToMain: async () => {} });
        const rig = createLightingV7(ctx, world, config, { quality: "high", test: false, bakeClient });
        await rig.ready;
        const bake = rig.getStats().bake;
        expect(bake.mode).toBe("baked");
        expect(bake.vertices).toBeGreaterThan(100000);
        expect(bake.fixtures).toBeGreaterThan(10);
        // 04 §19 D7: ≤ 0.6 s on S9 (browser worker); Node on one thread, generous for a loaded machine.
        expect(bake.cpuMs).toBeLessThan(1500);
        let lit = 0;
        let total = 0;
        for (const mesh of world.staticMeshes) {
            if (mesh.userData.bake === false) continue;
            const array = attributeOf(mesh).array;
            for (let i = 0; i < array.length; i += 3) {
                total += 1;
                if (array[i] > rig.theme.ambientFloor + 0.05) lit += 1;
                expect(Number.isFinite(array[i])).toBe(true);
            }
        }
        expect(lit).toBeGreaterThan(total * 0.05);
        rig.dispose();
        world.runtime.dispose();
    });
});

describe("bake constants", () => {
    it("keep the 04 §6.2 values", () => {
        expect(BAKE_DEFAULTS).toMatchObject({ localGain: 0.18, roomGain: 0.22, wrap: 0.6, reachScale: 1.5, normalOffset: 0.3, averageCap: 1.2, hashCell: 8, fieldCell: 1, fieldHeight: 1.2, batchVertices: 4000 });
    });
});
