// [A] A5: render/visibility-hooks.js (01 §4.5, §6.2) over a real PortalVisibility (A0) wrapped
// like stream B's world/visibility.js: AI LOD input, room culling of tracked roots, refresh()
// for renderFrames, showAll() for the prewarm and the "roomCulling" level system.
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { SYSTEM_ORDER } from "../../app/static/js/game/loop.js";
import { multiplyMat4, PortalVisibility } from "../../app/static/js/render/room-visibility.js";
import {
    createRoomCullingFactory,
    createVisibilityHooks,
    DETAIL_LOD,
    RESCAN_SECONDS,
    ROOM_CULLING_ORDER,
    roomIndexAt,
} from "../../app/static/js/render/visibility-hooks.js";

// Three rooms in a row along +x (A | B | C), 10 m each, doors at x = 10 and x = 20,
// plus D north of A behind a closed wall (no door to A): every room is 10 × 10 m.
function station() {
    const room = (id, minX, minZ) => ({
        id,
        bounds: { minX, maxX: minX + 10, minZ, maxZ: minZ + 10 },
        floorY: 0,
        ceilingY: 4,
    });
    const rooms = [room("A", 0, 0), room("B", 10, 0), room("C", 20, 0), room("D", 0, -10), room("E", 30, 0)];
    const doors = [
        { id: "ab", a: "A", b: "B", x: 10, z: 5, width: 2, axis: "z" },
        { id: "bc", a: "B", b: "C", x: 20, z: 5, width: 2, axis: "z" },
        { id: "ce", a: "C", b: "E", x: 30, z: 5, width: 2, axis: "z" },
    ];
    // walkGrid with 1 m cells over x 0..40, z -10..10; roomIndex = index + 1.
    const cols = 40;
    const rows = 20;
    const roomIndex = new Uint16Array(cols * rows);
    for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
            const x = col + 0.5;
            const z = -10 + row + 0.5;
            const index = rooms.findIndex((r) => x >= r.bounds.minX && x < r.bounds.maxX && z >= r.bounds.minZ && z < r.bounds.maxZ);
            roomIndex[row * cols + col] = index + 1;
        }
    }
    // Door passages are not part of any room.
    roomIndex[(15) * cols + 10] = 0;
    const walkGrid = { cellSize: 1, originX: 0, originZ: -10, cols, rows, roomIndex };
    return { generator: "v7", rooms, doors, walkGrid };
}

/** World visibility shaped like world/visibility.js (B): enabled, portal, isRoomVisible, sets. */
function bVisibility(world) {
    const portal = new PortalVisibility({ rooms: world.rooms, doors: world.doors, generator: world.generator });
    const viewProj = new Float64Array(16);
    let frames = 0;
    let enabled = portal.enabled;
    return {
        portal,
        get enabled() {
            return enabled;
        },
        update(camera) {
            camera.updateMatrixWorld();
            multiplyMat4(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, viewProj);
            const index = roomIndexAt(world, camera.position.x, camera.position.z);
            portal.update(viewProj, camera.position.x, camera.position.z, index >= 0 ? world.rooms[index].id : null, 100);
            frames += 1;
        },
        isRoomVisible(index) {
            return !enabled || frames === 0 || portal.visibleFlags[index] === 1;
        },
        get visibleRooms() {
            return portal.visibleRooms;
        },
        get activeRooms() {
            return portal.activeRooms;
        },
        setEnabled(value) {
            enabled = Boolean(value) && portal.enabled;
        },
    };
}

function camera(x, z, yaw) {
    const cam = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
    cam.position.set(x, 1.7, z);
    cam.rotation.set(0, yaw, 0, "YXZ");
    cam.updateMatrixWorld();
    return cam;
}

// Looking along +x (yaw −π/2) from A towards the doors to B and C.
const EAST = -Math.PI / 2;
const WEST = Math.PI / 2;

function setup({ x = 5, z = 5, yaw = EAST } = {}) {
    const world = station();
    world.visibility = bVisibility(world);
    const scene = new THREE.Scene();
    const cam = camera(x, z, yaw);
    scene.add(cam);
    const visibilitySystem = {
        id: "visibility",
        order: SYSTEM_ORDER.visibility,
        realFrameOnly: true,
        calls: 0,
        update(dt, t, frame) {
            this.calls += 1;
            frame.level.world.visibility.update(frame.ctx.camera);
        },
    };
    const level = { world };
    const ctx = {
        scene,
        camera: cam,
        level,
        player: {},
        timer: { getElapsed: () => 1 },
        loop: { systems: [visibilitySystem], frameContext: { ctx: null, level: null, player: null } },
    };
    ctx.loop.frameContext.ctx = ctx;
    const hooks = createVisibilityHooks(ctx);
    return { ctx, hooks, world, scene, cam, level, visibilitySystem };
}

function prop(scene, x, z) {
    const group = new THREE.Group();
    group.position.set(x, 0.5, z);
    scene.add(group);
    return group;
}

describe("roomIndexAt", () => {
    it("reads walkGrid.roomIndex (index + 1) in O(1)", () => {
        const world = station();
        expect(roomIndexAt(world, 5, 5)).toBe(0);
        expect(roomIndexAt(world, 15, 5)).toBe(1);
        expect(roomIndexAt(world, 5, -5)).toBe(3);
        expect(roomIndexAt(world, 10.5, 5.5)).toBe(-1); // door passage
        expect(roomIndexAt(world, -1, 5)).toBe(-1);
        expect(roomIndexAt(world, 5, 50)).toBe(-1);
        expect(roomIndexAt(null, 5, 5)).toBe(-1);
        expect(roomIndexAt({}, 5, 5)).toBe(-1);
    });
});

describe("createVisibilityHooks", () => {
    it("treats every room as active and visible without room visibility", () => {
        const { hooks, ctx } = setup();
        ctx.level = { world: { rooms: [] } };
        expect(hooks.enabled).toBe(false);
        expect(hooks.activeRooms).toBeNull();
        expect(hooks.isRoomActive(3)).toBe(true);
        expect(hooks.isRoomVisible(3)).toBe(true);
        expect(hooks.isRoomIdActive("D")).toBe(true);
        expect(hooks.isPointActive(5, 5)).toBe(true);
        ctx.level = null;
        expect(hooks.isRoomActive(0)).toBe(true);
        expect(hooks.stats()).toMatchObject({ enabled: false, tracked: 0, hidden: 0, totalRooms: 0 });
    });

    it("refresh() runs B's visibility system and answers the AI LOD query (visible ∪ neighbours)", () => {
        const { hooks, visibilitySystem, ctx } = setup();
        // Before the first update everything counts as active (never under-simulate).
        expect(hooks.isRoomActive(2)).toBe(true);
        expect(hooks.refresh()).toBe(true);
        expect(visibilitySystem.calls).toBe(1);
        expect(ctx.loop.frameContext.level).toBe(ctx.level);
        expect(hooks.enabled).toBe(true);
        // From A looking east: A, B and C are visible through the doors, E is too far on
        // the same axis but the portals line up, D (no door) is not.
        expect(hooks.isRoomVisible(0)).toBe(true);
        expect(hooks.isRoomVisible(1)).toBe(true);
        expect(hooks.isRoomActive(1)).toBe(true);
        expect(hooks.isRoomActive(3)).toBe(false);
        expect(hooks.isRoomIdActive("D")).toBe(false);
        expect(hooks.isRoomIdActive("B")).toBe(true);
        expect(hooks.isPointActive(5, -5)).toBe(false);
        expect(hooks.isPointActive(15, 5)).toBe(true);
        expect(hooks.isRoomActive(-1)).toBe(true); // unknown room (door passage)
        expect(hooks.activeRooms.has("A")).toBe(true);
    });

    it("keeps the neighbours of the camera room active when they are behind the camera", () => {
        const { hooks } = setup({ x: 15, z: 5, yaw: EAST });
        hooks.refresh();
        // In B looking east: A is behind the camera, not visible, but a neighbour → active.
        expect(hooks.isRoomVisible(0)).toBe(false);
        expect(hooks.isRoomActive(0)).toBe(true);
        expect(hooks.isRoomVisible(2)).toBe(true);
    });

    it("hides tracked roots in rooms nobody sees and shows them again", () => {
        const { hooks, scene, cam } = setup({ x: 5, z: 5, yaw: WEST });
        const inA = prop(scene, 4, 4);
        const inC = prop(scene, 25, 5);
        hooks.track(inA);
        hooks.track(inC);
        hooks.track(inA); // twice = once
        hooks.refresh();
        // Looking west inside A (door to B behind the camera): C is not visible.
        expect(inA.visible).toBe(true);
        expect(inC.visible).toBe(false);
        expect(hooks.stats()).toMatchObject({ enabled: true, tracked: 2, explicit: 2, hidden: 1 });

        cam.rotation.set(0, EAST, 0, "YXZ");
        hooks.refresh();
        expect(inC.visible).toBe(true);
        expect(hooks.stats().hidden).toBe(0);

        // A root that moves into another room is looked up again (rescan every 0.1 s).
        cam.rotation.set(0, WEST, 0, "YXZ");
        hooks.refresh();
        inA.position.set(25, 0.5, 6);
        hooks.update(RESCAN_SECONDS / 2);
        expect(inA.visible).toBe(true); // room not looked up yet
        hooks.update(RESCAN_SECONDS);
        expect(inA.visible).toBe(false);
    });

    it("never shows a root it did not hide, and untrack() restores what it hid", () => {
        const { hooks, scene } = setup({ x: 5, z: 5, yaw: WEST });
        const hiddenByGame = prop(scene, 4, 4);
        hiddenByGame.visible = false;
        const culled = prop(scene, 25, 5);
        hooks.track(hiddenByGame);
        hooks.track(culled);
        hooks.refresh();
        expect(hiddenByGame.visible).toBe(false);
        expect(culled.visible).toBe(false);
        hooks.untrack(culled);
        expect(culled.visible).toBe(true);
        hooks.refresh();
        expect(culled.visible).toBe(true);
        expect(hooks.stats()).toMatchObject({ tracked: 1, explicit: 1, hidden: 0 });
    });

    it("keeps the last known room of a root standing in a door passage", () => {
        const { hooks, scene } = setup({ x: 5, z: 5, yaw: WEST });
        const root = prop(scene, 25, 5);
        hooks.track(root);
        hooks.refresh();
        expect(root.visible).toBe(false);
        root.position.set(10.5, 0.5, 5.5); // passage between A and B (no room)
        hooks.update(0, true);
        expect(root.visible).toBe(false); // still counted in C
        // A root never seen in a room stays visible.
        const passage = prop(scene, 10.5, 5.5);
        hooks.track(passage);
        hooks.update(0, true);
        expect(passage.visible).toBe(true);
    });

    it("drops roots that left the scene; INT's sector objects track themselves (F2)", () => {
        const { hooks, scene } = setup({ x: 5, z: 5, yaw: WEST });
        // What PickupManager, BarrelManager, SurvivorManager, TurretSystem and
        // SelfDestructSystem call with services.visibility (game/level-runtime.js).
        const pickup = prop(scene, 25, 4);
        const barrel = prop(scene, 26, 5);
        const survivor = prop(scene, 4, 4);
        const turret = prop(scene, 27, 5);
        const escape = prop(scene, 28, 5);
        [pickup, barrel, survivor, turret, escape].forEach((root) => hooks.track(root));
        const untracked = prop(scene, 25, 6);
        hooks.refresh();
        expect(pickup.visible).toBe(false);
        expect(untracked.visible).toBe(true); // never tracked: never hidden
        expect(barrel.visible).toBe(false);
        expect(survivor.visible).toBe(true);
        expect(turret.visible).toBe(false);
        expect(escape.visible).toBe(false);
        expect(hooks.stats()).toMatchObject({ tracked: 5, explicit: 5, hidden: 4 });

        // Collected pickup: untrack + dispose (shown again before it leaves the scene).
        hooks.untrack(pickup);
        scene.remove(pickup);
        expect(pickup.visible).toBe(true);
        // Exploded barrel: the game removes it without untrack; the record is released anyway.
        scene.remove(barrel);
        hooks.update(0, true);
        expect(hooks.stats()).toMatchObject({ tracked: 3, hidden: 2 });
        expect(barrel.visible).toBe(true);
    });

    it("showAll() reveals the culled roots until restore (prewarm upload frame)", () => {
        const { hooks, scene } = setup({ x: 5, z: 5, yaw: WEST });
        const culled = prop(scene, 25, 5);
        hooks.track(culled);
        hooks.refresh();
        expect(culled.visible).toBe(false);
        const restore = hooks.showAll();
        expect(culled.visible).toBe(true);
        hooks.update(0, true); // culling stays suspended
        expect(culled.visible).toBe(true);
        restore();
        restore(); // idempotent
        expect(culled.visible).toBe(false);
    });

    it("shows everything again when B switches its visibility off", () => {
        const { hooks, scene, world } = setup({ x: 5, z: 5, yaw: WEST });
        const culled = prop(scene, 25, 5);
        hooks.track(culled);
        hooks.refresh();
        expect(culled.visible).toBe(false);
        world.visibility.setEnabled(false);
        hooks.update(0);
        expect(culled.visible).toBe(true);
        expect(hooks.isRoomActive(3)).toBe(true);
    });

    it("forgets the old sector on a level change but keeps roots the new sector tracked", () => {
        const { hooks, scene, ctx } = setup({ x: 5, z: 5, yaw: WEST });
        const old = prop(scene, 25, 5);
        hooks.track(old);
        hooks.refresh();
        expect(old.visible).toBe(false);
        // Sector end: dispose of the system shows what the hooks hid.
        hooks.endSector();
        expect(old.visible).toBe(true);
        scene.remove(old);
        // New sector: built (and tracked) before the first culling update.
        const next = setup({ x: 5, z: 5, yaw: WEST });
        ctx.level = next.level;
        ctx.camera = next.cam;
        ctx.loop.systems = next.ctx.loop.systems;
        const fresh = prop(scene, 25, 5);
        hooks.track(fresh);
        hooks.refresh();
        expect(fresh.visible).toBe(false);
        expect(hooks.stats()).toMatchObject({ tracked: 1, explicit: 1 });
    });

    it("culls without allocating per frame once the roots are known", () => {
        const { hooks, scene } = setup({ x: 5, z: 5, yaw: WEST });
        for (let index = 0; index < 20; index += 1) hooks.track(prop(scene, 21 + (index % 8), 2 + (index % 5)));
        hooks.refresh();
        // Warm up, then many frames in a loop (allocation is a V8 detail; this guards
        // against accidental per-frame arrays: the records array never grows).
        for (let index = 0; index < 100; index += 1) hooks.update(1 / 60);
        expect(hooks.stats()).toMatchObject({ tracked: 20, hidden: 20 });
    });
});

// PERF-2: detail LOD of the static dressing by B's portal depth (world.visibility.depthOf)
// and by the distance from the camera.
describe("detail LOD (PERF-2)", () => {
    function detailMesh(scene, x, z, roomIds) {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        mesh.position.set(x, 1, z);
        mesh.userData = roomIds.length === 1 ? { roomId: roomIds[0], dressing: true } : { roomIds, dressing: true };
        scene.add(mesh);
        mesh.updateMatrixWorld(true);
        return mesh;
    }

    /** depthOf like world/visibility.js: doors between the camera room and a visible room, −1 hidden. */
    function withDepth(world, depths) {
        world.visibility.depthOf = (index) => (world.visibility.isRoomVisible(index) ? depths[index] ?? -1 : -1);
    }

    it("hides details three or more portals away and shows them again when the camera comes closer", () => {
        const { hooks, world, scene, cam } = setup();
        withDepth(world, [0, 1, 2, -1, 3]);
        const inA = detailMesh(scene, 5, 5, ["A"]);
        const inC = detailMesh(scene, 25, 5, ["C"]);
        const inE = detailMesh(scene, 35, 5, ["E"]);
        const list = [inA, inC, inE];
        hooks.setDetail(list, world);
        expect(hooks.detailSource).toBe(list);
        hooks.refresh();
        expect([inA.visible, inC.visible, inE.visible]).toEqual([true, true, false]);
        expect(hooks.stats()).toMatchObject({ details: 3, detailHidden: 1 });
        // From room C the room E is one door away.
        withDepth(world, [2, 1, 0, -1, 1]);
        cam.position.set(25, 1.7, 5);
        hooks.refresh();
        expect(inE.visible).toBe(true);
        expect(hooks.stats().detailHidden).toBe(0);
    });

    it("hides details farther than the LOD distance and takes the nearest room of a zone group", () => {
        const { hooks, world, scene } = setup();
        withDepth(world, [0, 1, 2, -1, 3]);
        // A zone group of C and E: the nearest visible room (C, two doors) decides the depth,
        // but 30 m from the camera at x = 5 is beyond the 25 m of the LOD (radius ≈ 0.87 m).
        const zone = detailMesh(scene, 35, 5, ["C", "E"]);
        const near = detailMesh(scene, 22, 5, ["C", "E"]);
        hooks.setDetail([zone, near], world);
        hooks.refresh();
        expect(Math.hypot(35 - 5, 0)).toBeGreaterThan(DETAIL_LOD.distance + 1);
        expect(zone.visible).toBe(false);
        expect(near.visible).toBe(true);
    });

    it("applies no LOD without depthOf, without room visibility and during showAll()", () => {
        const { hooks, world, scene } = setup();
        const far = detailMesh(scene, 35, 5, ["E"]);
        hooks.setDetail([far], world);
        hooks.refresh();
        expect(far.visible).toBe(true); // B has no depthOf(): no LOD at all
        withDepth(world, [0, 1, 2, -1, 3]);
        hooks.refresh();
        expect(far.visible).toBe(false);
        const restore = hooks.showAll();
        expect(far.visible).toBe(true); // prewarm upload frame draws everything
        restore();
        expect(far.visible).toBe(false);
        world.visibility.setEnabled(false);
        hooks.update(0, true);
        expect(far.visible).toBe(true);
    });

    it("shows what it hid when the list is replaced or the sector ends", () => {
        const { hooks, world, scene } = setup();
        withDepth(world, [0, 1, 2, -1, 3]);
        const first = detailMesh(scene, 35, 5, ["E"]);
        hooks.setDetail([first], world);
        hooks.refresh();
        expect(first.visible).toBe(false);
        const second = detailMesh(scene, 35, 6, ["E"]);
        hooks.setDetail([second], world);
        expect(first.visible).toBe(true);
        hooks.refresh();
        expect(second.visible).toBe(false);
        hooks.endSector();
        expect(second.visible).toBe(true);
        expect(hooks.stats()).toMatchObject({ details: 0, detailHidden: 0 });
        expect(hooks.detailSource).toBeNull();
    });

    it("does not allocate per frame", () => {
        const { hooks, world, scene } = setup();
        withDepth(world, [0, 1, 2, -1, 3]);
        hooks.setDetail([detailMesh(scene, 35, 5, ["E"]), detailMesh(scene, 5, 5, ["A"])], world);
        hooks.refresh();
        const before = hooks.stats().details;
        for (let frame = 0; frame < 120; frame += 1) hooks.update(1 / 60);
        expect(hooks.stats().details).toBe(before);
    });
});

describe("createRoomCullingFactory", () => {
    it("adds the realFrameOnly system after B's visibility, only with room visibility", () => {
        const { hooks, ctx, level, scene } = setup({ x: 5, z: 5, yaw: WEST });
        expect(ROOM_CULLING_ORDER).toBe(SYSTEM_ORDER.roomCulling);
        expect(ROOM_CULLING_ORDER).toBeGreaterThan(SYSTEM_ORDER.visibility);
        const factory = createRoomCullingFactory(hooks);
        expect(factory.create(ctx, { world: { rooms: [] } })).toBeNull();
        const system = factory.create(ctx, level);
        expect(system).toMatchObject({ id: "roomCulling", order: ROOM_CULLING_ORDER, realFrameOnly: true });
        const culled = prop(scene, 25, 5);
        hooks.track(culled);
        ctx.level.world.visibility.update(ctx.camera);
        system.update(1 / 60);
        expect(culled.visible).toBe(false);
        system.dispose();
        expect(culled.visible).toBe(true);
    });
});
