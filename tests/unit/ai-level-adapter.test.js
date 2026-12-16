// [C] ai/level-adapter.js (doc 03, 2): WorldData v7 → AiNav, for the generated v7
// station (9 sectors) and for v7-shaped worlds (rooms, doors, nav with widths, tags).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NODE_KIND, NODE_TAG, SIZE_CLASS_WIDTH } from "../../app/static/js/ai/defaults.js";
import {
    ADAPTER,
    clearanceAt,
    distanceTransform,
    fromWorldData,
    navSizeClass,
    V7_NODE_KINDS,
    validateAiNav,
} from "../../app/static/js/ai/level-adapter.js";
import { installDomStub, removeDomStub, stationWorld } from "./ai-runtime-helpers.js";

/** Walk grid of `cols × rows` floor cells (0.5 m) with optional blocked rectangles (cell coordinates). */
function grid(cols, rows, blocked = [], originX = 0, originZ = 0) {
    const cells = new Uint8Array(cols * rows).fill(1);
    blocked.forEach(([c0, r0, c1, r1, value = 2]) => {
        for (let r = r0; r <= r1; r += 1) for (let c = c0; c <= c1; c += 1) cells[r * cols + c] = value;
    });
    return { cellSize: 0.5, originX, originZ, cols, rows, cells, roomIndex: new Uint16Array(cols * rows) };
}

/**
 * Two rooms (A: x 0–10, B: x 12–22, both z 0–10) joined by a 2 m door at x 11; a third
 * room C behind B joined by a 1.9 m door. walkGrid covers 0–34 × 0–10.
 */
function v7World({ withNarrowEdge = false } = {}) {
    const walk = grid(68, 20, [
        [20, 0, 23, 7], // wall between A and B, door at z 8–10 (rows 16–19 free)
        [44, 4, 47, 19], // wall between B and C, door at z 0–2
    ]);
    for (let r = 0; r < walk.rows; r += 1) {
        for (let c = 0; c < walk.cols; c += 1) {
            const x = c * 0.5;
            walk.roomIndex[r * walk.cols + c] = x < 11 ? 1 : x < 23 ? 2 : 3;
        }
    }
    const rect = (minX, maxX) => ({ minX, maxX, minZ: 0, maxZ: 10 });
    const rooms = [
        { id: "room-0", index: 0, kind: "start", label: "START", rects: [rect(0, 10)], bounds: rect(0, 10), center: { x: 5, z: 5 }, anchor: { x: 5, z: 5 }, floorY: 0, ceilingY: 4, doors: ["door-0"], tags: [], lightProfile: "normal" },
        { id: "room-1", index: 1, kind: "storage", label: "SKLAD", rects: [rect(12, 22)], bounds: rect(12, 22), center: { x: 17, z: 5 }, anchor: { x: 17, z: 5 }, floorY: 0, ceilingY: 4, doors: ["door-0", "door-1", "door-2"], tags: [], lightProfile: "dark" },
        { id: "room-2", index: 2, kind: "lab", label: "LABORATOŘ", rects: [rect(24, 34)], bounds: rect(24, 34), center: { x: 29, z: 5 }, anchor: { x: 29, z: 5 }, floorY: 0, ceilingY: 12, doors: ["door-1"], tags: [], lightProfile: "normal" },
    ];
    const doors = [
        { id: "door-0", a: "room-0", b: "room-1", x: 11, z: 9, width: 2, axis: "z", kind: "open" },
        { id: "door-1", a: "room-1", b: "room-2", x: 23, z: 1, width: 1.9, axis: "z", kind: "open" },
        { id: "door-2", a: "room-1", b: "room-1", x: 17, z: 10, width: 2, axis: "x", kind: "open" },
    ];
    const nodes = [
        { id: "n0", x: 5, z: 5, roomId: "room-0", kind: "start" },
        { id: "n1", x: 9, z: 9, roomId: "room-0", kind: "room" },
        { id: "d0", x: 11, z: 9, roomId: "room-0", kind: "door" },
        { id: "n2", x: 13, z: 9, roomId: "room-1", kind: "room" },
        { id: "n3", x: 17, z: 5, roomId: "room-1", kind: "waypoint" },
        { id: "n4", x: 20, z: 1, roomId: "room-1", kind: "room" },
        { id: "d1", x: 23, z: 1, roomId: "room-1", kind: "door" },
        { id: "n5", x: 26, z: 1, roomId: "room-2", kind: "room" },
        { id: "n6", x: 29, z: 5, roomId: "room-2", kind: "boss" },
    ];
    const edges = [
        { from: "n0", to: "n1", cost: 5.66 },
        { from: "n1", to: "d0", cost: 2 },
        { from: "d0", to: "n2", cost: 2, doorId: "door-0" },
        { from: "n2", to: "n3", cost: 5.66 },
        { from: "n3", to: "n4", cost: 5 },
        { from: "n4", to: "d1", cost: 3 },
        { from: "d1", to: "n5", cost: 3, doorId: "door-1" },
        { from: "n5", to: "n6", cost: 5 },
    ];
    if (withNarrowEdge) edges.push({ from: "n3", to: "n6", cost: 12, width: 0.5 });
    return {
        generator: "v7",
        seed: 1,
        rooms,
        doors,
        nav: { nodes, edges },
        patrolRoutes: [{ id: "patrol-0", roomIds: ["room-1", "room-2"], nodeIds: ["n3", "n4", "n5", "n6"], loop: true }],
        coverPoints: [{ x: 20.2, z: 2.2, nx: 1, nz: 0, roomId: "room-1" }],
        vents: [],
        ceilingAnchors: [],
        walkGrid: walk,
        startRoomId: "room-0",
        bossRoomId: "room-2",
        playerStart: { x: 5, y: 1.7, z: 5 },
        floorY: 0,
        ceilingY: 4,
    };
}

describe("distanceTransform", () => {
    it("gives the distance to the nearest obstacle edge (grid border counts as a wall)", () => {
        const walk = grid(20, 20, [[10, 0, 10, 19]]);
        const clearance = distanceTransform(walk);
        expect(clearance[5 * 20 + 10]).toBe(0); // the wall itself
        expect(clearance[5 * 20 + 9]).toBeCloseTo(0.25, 5); // next to the wall
        expect(clearance[5 * 20 + 7]).toBeCloseTo(1.25, 5);
        expect(clearance[10 * 20 + 0]).toBeCloseTo(0.25, 5); // next to the border
        expect(clearanceAt(walk, clearance, 3.25, 2.75)).toBeCloseTo(clearance[5 * 20 + 6], 6);
        expect(clearanceAt(walk, clearance, -1, 2)).toBe(0);
    });

    it("treats void (0) and blocked floor (2) as obstacles", () => {
        const walk = grid(10, 10, [[0, 0, 9, 4, 0], [0, 5, 9, 5, 2]]);
        const clearance = distanceTransform(walk);
        for (let c = 0; c < 10; c += 1) {
            expect(clearance[2 * 10 + c]).toBe(0);
            expect(clearance[5 * 10 + c]).toBe(0);
        }
        expect(clearance[6 * 10 + 5]).toBeCloseTo(0.25, 5);
    });
});

describe("fromWorldData on a v7-shaped world", () => {
    it("maps kinds, rooms, door widths and room links", () => {
        const nav = fromWorldData(v7World());
        const { graph } = nav;
        const id = (name) => nav.index.get(name);
        expect(nav.rooms.map((room) => room.id)).toEqual(["room-0", "room-1", "room-2"]);
        expect(graph.kind[id("n0")]).toBe(NODE_KIND.ROOM); // start → room
        expect(graph.kind[id("n6")]).toBe(NODE_KIND.ROOM); // boss → room
        expect(graph.kind[id("d0")]).toBe(NODE_KIND.DOOR);
        expect(graph.room[id("n5")]).toBe(2);
        // door edge width = Door.width, the edge carries the door index
        const k = [...Array(graph.off[id("d0") + 1] - graph.off[id("d0")]).keys()]
            .map((i) => graph.off[id("d0")] + i)
            .find((edge) => graph.to[edge] === id("n2"));
        expect(graph.width[k]).toBe(2);
        expect(graph.door[k]).toBe(0);
        expect(graph.hops(0, 1)).toBe(1);
        expect(graph.hops(0, 2)).toBe(2);
        expect(nav.startNode).toBe(id("n0"));
        expect(nav.bossRoom).toBe(2);
        expect(nav.rooms[1].baseLight).toBeCloseTo(0.2);
        expect(nav.patrolRoutes[0].nodes.length).toBe(4);
        expect(validateAiNav(nav)).toEqual([]);
    });

    it("computes non-door edge widths from the distance transform and drops edges under 0.8 m", () => {
        const nav = fromWorldData(v7World({ withNarrowEdge: true }));
        const { graph } = nav;
        expect(nav.stats.droppedEdges).toBe(1);
        expect(nav.warnings.some((warning) => warning.includes("dropped"))).toBe(true);
        // n2 → n3 is longer than subdivideAbove: its first piece leaves n2 towards a synthetic node.
        const a = nav.index.get("n2");
        const door = nav.index.get("d0");
        let width = 0;
        for (let k = graph.off[a]; k < graph.off[a + 1]; k += 1) if (graph.to[k] !== door) width = graph.width[k];
        // n2 stands 1 m from the grid edge: clearance 0.75 m → width 2 × 0.75 m.
        expect(width).toBeCloseTo(1.5, 5);
        expect(width).toBeGreaterThan(SIZE_CLASS_WIDTH[0]);
    });

    it("tags nodes: NO_SPAWN near the start, AMBUSH by doors, JUNCTION, DARK, CEILING_OK, COVER, NEST", () => {
        const nav = fromWorldData(v7World());
        const { graph } = nav;
        const tags = (name) => graph.tags[nav.index.get(name)];
        expect(tags("n0") & NODE_TAG.NO_SPAWN).toBeTruthy();
        expect(tags("n1") & NODE_TAG.NO_SPAWN).toBeTruthy(); // start room
        expect(tags("n2") & NODE_TAG.AMBUSH).toBeTruthy(); // 2 m from door-0
        expect(tags("n3") & NODE_TAG.JUNCTION).toBeTruthy(); // room-1 has 3 doors
        expect(tags("n3") & NODE_TAG.DARK).toBeTruthy();
        expect(tags("n5") & NODE_TAG.CEILING_OK).toBeFalsy(); // 12 m ceiling
        expect(tags("n3") & NODE_TAG.CEILING_OK).toBeTruthy();
        expect(tags("n4") & NODE_TAG.COVER).toBeTruthy();
        const nests = nav.rooms[1].nodeIds.filter((i) => graph.tags[i] & NODE_TAG.NEST);
        expect(nests.length).toBeLessThanOrEqual(1);
    });

    it("subdivides long edges so sound and listeners find a node close by", () => {
        const world = v7World();
        world.nav.edges.push({ from: "n0", to: "n6", cost: 24 });
        const nav = fromWorldData(world);
        expect(nav.stats.subdividedEdges).toBeGreaterThanOrEqual(1);
        expect(nav.graph.N).toBeGreaterThan(world.nav.nodes.length);
        for (let k = 0; k < nav.graph.M; k += 1) expect(nav.graph.len[k]).toBeLessThanOrEqual(ADAPTER.subdivideStep + 0.01 + 5.66);
        // the synthetic nodes know their room from walkGrid.roomIndex
        for (let v = world.nav.nodes.length; v < nav.graph.N; v += 1) expect(nav.graph.room[v]).toBeGreaterThanOrEqual(0);
    });

    it("builds 1500 nodes on a 400 × 400 grid within the time budget", () => {
        const side = 400;
        const walk = grid(side, side, [[100, 0, 101, 300]]);
        const nodes = [];
        const edges = [];
        const step = 5;
        const columns = 39;
        for (let i = 0; i < 1521; i += 1) {
            const x = 2 + (i % columns) * step;
            const z = 2 + Math.floor(i / columns) * step;
            nodes.push({ id: `n${i}`, x, z, roomId: "room-0", kind: "room" });
            if (i % columns) edges.push({ from: `n${i - 1}`, to: `n${i}`, cost: step });
            if (i >= columns) edges.push({ from: `n${i - columns}`, to: `n${i}`, cost: step });
        }
        const world = {
            generator: "v7",
            rooms: [{ id: "room-0", kind: "hall", rects: [{ minX: 0, maxX: 200, minZ: 0, maxZ: 200 }], center: { x: 100, z: 100 }, floorY: 0, ceilingY: 4, doors: [] }],
            doors: [],
            nav: { nodes, edges },
            walkGrid: walk,
            playerStart: { x: 2, z: 2 },
        };
        fromWorldData(world); // warm-up (JIT)
        const started = performance.now();
        const nav = fromWorldData(world);
        const ms = performance.now() - started;
        expect(nav.graph.N).toBeGreaterThanOrEqual(1500);
        expect(ms).toBeLessThan(60); // doc 03 §2: ≤ 15 ms; headroom for a loaded CI machine
    });
});

describe("fromWorldData on the v7 station (9 sectors)", () => {
    const navs = [];
    beforeAll(() => {
        installDomStub();
        for (let level = 1; level <= 9; level += 1) navs.push({ level, world: stationWorld(level) });
        navs.forEach((entry) => {
            entry.nav = fromWorldData(entry.world);
        });
    });
    afterAll(() => removeDomStub());

    it("maps the v7 node kinds (doc 03, 2.1) and keeps every room reachable", () => {
        navs.forEach(({ level, world, nav }) => {
            const { graph } = nav;
            expect(graph.N, `S${level}`).toBeGreaterThanOrEqual(world.nav.nodes.length);
            world.nav.nodes.forEach((node, i) => {
                const expected = NODE_KIND[(V7_NODE_KINDS[node.kind] ?? "room").toUpperCase()];
                expect(graph.kind[i], `S${level} ${node.id} ${node.kind}`).toBe(expected);
            });
            // every walking node reaches the whole station; duct nodes are reached only through vents
            let ducts = 0;
            for (let v = 0; v < graph.N; v += 1) if (graph.kind[v] === NODE_KIND.VENT) ducts += 1;
            expect(nav.classReach[0], `S${level}`).toBe(graph.N - ducts);
            expect(validateAiNav(nav), `S${level}`).toEqual([]);
            expect(nav.startNode).toBeGreaterThanOrEqual(0);
        });
    });

    it("caps the nav size class to what reaches the whole station", () => {
        navs.forEach(({ nav }) => {
            expect(navSizeClass(nav, 4)).toBe(nav.maxSizeClass);
            expect(nav.classReach.length).toBe(SIZE_CLASS_WIDTH.length);
            expect(navSizeClass(nav, 0)).toBe(0);
        });
    });

    it("rooms know their nodes and doors link adjacent rooms", () => {
        navs.forEach(({ level, nav }) => {
            const empty = nav.rooms.filter((room) => room.nodeIds.length === 0);
            expect(empty, `S${level}`).toEqual([]);
            expect(nav.doors.length).toBeGreaterThan(0);
            nav.doors.forEach((door) => expect(nav.graph.hops(door.a, door.b)).toBe(door.a === door.b ? 0 : 1));
        });
    });
});
