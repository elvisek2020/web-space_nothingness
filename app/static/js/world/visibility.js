// [B] Room visibility of the v7 station (02 §12.7, 01 §4.5): system "visibility",
// order 1240, realFrameOnly. Portal traversal is the pure PortalVisibility of
// render/room-visibility.js (stream A); this module owns the scene side: zone
// groups, door groups, the backdrop that follows the camera, and the data other
// streams read (world.visibility: isRoomVisible, visibleRooms, activeRooms).
//
// Deep door passages (1–3 m) use the face nearest to the camera as the portal
// plane (camera inside a passage → plane at the camera: "in a doorway both zones").
// The near face is the true window into the passage, so the test stays
// conservative: it may draw too much, never too little. Closed doors (visual
// openness ≤ 0.02) stop the traversal.
//
// Render groups (B6): zoneGroups[i] is the render group of zone i; the corridor and
// junction zones of one render cluster share a group, which is shown when any of its
// zones is visible. Door passages are part of the zone meshes on their sides.
import { multiplyMat4, PortalVisibility } from "../render/room-visibility.js";

/**
 * maxDepth 10 (was 14, PERF-2): portal chains past 10 doors only add zones deep in the fog;
 * the distance limit `far` (world/install.js#visibilityFar, from the FogExp2 density) ends
 * the long straight views. fogMargin and defaultFar mirror world/install.js.
 */
export const VISIBILITY_RULES = Object.freeze({
    maxDepth: 10,
    maxPortalTests: 128,
    doorwayDistance: 0.6,
    fogMargin: 8,
    defaultFar: 100,
});

/**
 * @param {object} world WorldData v7 (rooms, doors)
 * @param {{ zoneGroups: THREE.Object3D[], isDoorOpen?: (index: number) => boolean,
 *           backdrop?: THREE.Object3D|null, alwaysVisibleMeshes?: number }} options
 *   zoneGroups[i] = render group of zone i (shared by the zones of a render cluster)
 */
export function createRoomVisibility(world, { zoneGroups, isDoorOpen = () => true, backdrop = null, alwaysVisibleMeshes = 0 }) {
    const doors = world.doors;
    const doorIndex = new Map(doors.map((door, index) => [door.id, index]));
    // Mutable portal records: x/z of deep doors move to the face nearest the camera.
    const portals = doors.map((door) => {
        const rect = door.rect ?? { minX: door.x, maxX: door.x, minZ: door.z, maxZ: door.z };
        return {
            id: door.id,
            a: door.a,
            b: door.b,
            x: door.x,
            z: door.z,
            width: door.width + 0.1,
            axis: door.axis,
            height: door.height,
            lo: door.axis === "x" ? rect.minZ : rect.minX,
            hi: door.axis === "x" ? rect.maxZ : rect.maxX,
            open: door.kind === "open",
        };
    });
    const portal = new PortalVisibility(
        {
            rooms: world.rooms,
            doors: portals,
            generator: world.generator,
            isDoorOpen: (id) => {
                const index = doorIndex.get(id);
                return index === undefined || portals[index].open || isDoorOpen(index);
            },
        },
        {
            maxDepth: VISIBILITY_RULES.maxDepth,
            maxPortalTests: VISIBILITY_RULES.maxPortalTests,
            doorwayDistance: VISIBILITY_RULES.doorwayDistance,
        },
    );
    const roomCount = world.rooms.length;
    // Render groups as flat arrays (apply() runs every frame without closures).
    const groups = [];
    const groupOf = new Int32Array(roomCount).fill(-1);
    for (let index = 0; index < roomCount; index += 1) {
        const group = zoneGroups[index];
        if (!group) continue;
        let k = groups.indexOf(group);
        if (k < 0) {
            k = groups.length;
            groups.push(group);
        }
        groupOf[index] = k;
    }
    const groupMeshes = Int32Array.from(groups, (group) => countMeshes(group));
    const groupFlags = new Uint8Array(groups.length);
    const applied = new Int8Array(groups.length).fill(-1);
    const viewProj = new Float64Array(16);
    // R6 (PERF-2): portal depth of every zone, filled by apply() without allocation.
    const depth = new Int16Array(roomCount).fill(-1);
    const depthQueue = new Int16Array(Math.max(1, roomCount));
    let frames = 0;
    let drawCallsEstimate = 0;
    let enabled = portal.enabled;

    const portalOpen = (index) => portals[index].open || isDoorOpen(index);

    /**
     * Breadth-first over the visible zones through open doors from the camera zone:
     * 0 = camera zone, n = doors from it, −1 = not visible. Visible zones the walk does
     * not reach (no open visible chain) get maxDepth. Culling off: every zone 0.
     */
    function computeDepths() {
        if (!enabled) {
            depth.fill(0);
            return;
        }
        const flags = portal.visibleFlags;
        depth.fill(-1);
        const start = portal.currentRoomIndex;
        if (start >= 0 && start < roomCount && flags[start] === 1) {
            let head = 0;
            let tail = 0;
            depth[start] = 0;
            depthQueue[tail] = start;
            tail += 1;
            const { adjStart, adjDoors, doorA, doorB } = portal;
            while (head < tail) {
                const room = depthQueue[head];
                head += 1;
                const next = depth[room] + 1;
                for (let k = adjStart[room]; k < adjStart[room + 1]; k += 1) {
                    const door = adjDoors[k];
                    const other = doorA[door] === room ? doorB[door] : doorA[door];
                    if (other < 0 || depth[other] >= 0 || flags[other] !== 1 || !portalOpen(door)) continue;
                    depth[other] = next;
                    depthQueue[tail] = other;
                    tail += 1;
                }
            }
        }
        for (let index = 0; index < roomCount; index += 1) {
            if (flags[index] === 1 && depth[index] < 0) depth[index] = VISIBILITY_RULES.maxDepth;
        }
    }

    function apply() {
        computeDepths();
        const flags = portal.visibleFlags;
        groupFlags.fill(enabled ? 0 : 1);
        if (enabled) {
            for (let index = 0; index < roomCount; index += 1) {
                if (flags[index] === 1 && groupOf[index] >= 0) groupFlags[groupOf[index]] = 1;
            }
        }
        let calls = alwaysVisibleMeshes;
        for (let k = 0; k < groups.length; k += 1) {
            const value = groupFlags[k];
            if (value) calls += groupMeshes[k];
            if (applied[k] === value) continue;
            applied[k] = value;
            groups[k].visible = value === 1;
        }
        drawCallsEstimate = calls;
    }

    /**
     * Recomputes visibility for `camera` (three.js PerspectiveCamera).
     * @param {object} camera
     * @param {object} collision WorldCollision (roomAt)
     * @param {number} [far] fog far + margin
     */
    function update(camera, collision, far = VISIBILITY_RULES.defaultFar) {
        if (!camera) return;
        camera.updateMatrixWorld();
        const cx = camera.position.x;
        const cz = camera.position.z;
        if (backdrop) backdrop.position.set(cx, camera.position.y, cz);
        if (!enabled) {
            if (frames === 0) apply();
            frames += 1;
            return;
        }
        // Math.max/min, not a ternary: a branch between doubles costs a heap number per door
        // and frame in V8's mid tier (PERF-4).
        for (let index = 0; index < portals.length; index += 1) {
            const p = portals[index];
            if (p.axis === "x") p.z = Math.max(p.lo, Math.min(cz, p.hi));
            else p.x = Math.max(p.lo, Math.min(cx, p.hi));
        }
        multiplyMat4(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, viewProj);
        const room = collision?.roomAt?.(cx, cz) ?? null;
        portal.update(viewProj, cx, cz, room, far);
        apply();
        frames += 1;
    }

    function setEnabled(value) {
        enabled = Boolean(value) && portal.enabled;
        apply();
    }

    /**
     * Shows every zone and door group (prewarm upload frame, debug views) until the
     * returned restore function is called (01 §4.3 c, render/prewarm.js#disableCulling).
     * @returns {() => void}
     */
    function showAll() {
        const was = enabled;
        enabled = false;
        apply();
        let restored = false;
        return () => {
            if (restored) return;
            restored = true;
            enabled = was && portal.enabled;
            apply();
        };
    }

    return {
        portal,
        update,
        setEnabled,
        showAll,
        /** false: every zone stays visible (no valid portals or switched off). */
        get enabled() {
            return enabled;
        },
        /** Zone index visible this frame (true before the first update). */
        isRoomVisible(index) {
            return !enabled || frames === 0 || portal.visibleFlags[index] === 1;
        },
        /**
         * R6 (PERF-2): portals between the camera zone and zone `roomIndex` this frame:
         * −1 = not visible, 0 = the camera zone, n = n doors away (visible zones without an open
         * chain: maxDepth). Before the first update and with culling off every zone is 0.
         * @param {number} roomIndex
         * @returns {number}
         */
        depthOf(roomIndex) {
            if (frames === 0) return roomIndex >= 0 && roomIndex < roomCount ? 0 : -1;
            return roomIndex >= 0 && roomIndex < roomCount ? depth[roomIndex] : -1;
        },
        /** Reused Set of visible room ids (rebuilt only on change). */
        get visibleRooms() {
            return portal.visibleRooms;
        },
        /** Reused Set: visible rooms ∪ neighbours of the camera room (LightPool.setRoomFilter). */
        get activeRooms() {
            return portal.activeRooms;
        },
        stats() {
            let visible = 0;
            for (let index = 0; index < roomCount; index += 1) if (!enabled || portal.visibleFlags[index] === 1) visible += 1;
            let shownGroups = 0;
            for (let k = 0; k < groups.length; k += 1) if (groups[k].visible) shownGroups += 1;
            return {
                enabled,
                visibleRooms: visible,
                totalRooms: roomCount,
                visibleGroups: shownGroups,
                totalGroups: groups.length,
                currentRoomIndex: portal.currentRoomIndex,
                portalTests: portal.portalTests,
                drawCallsEstimate,
                frames,
            };
        },
    };
}

function countMeshes(root) {
    let count = 0;
    root?.traverse?.((object) => {
        if (object.isMesh || object.isPoints || object.isSprite) count += 1;
    });
    return count;
}
