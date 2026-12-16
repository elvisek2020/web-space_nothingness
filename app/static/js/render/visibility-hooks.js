// [A] A5: room visibility hooks for the rest of the game (01 §4.5, §6.2), on top of the
// portal visibility of stream B (world/visibility.js, system "visibility" 1240, which also
// calls ctx.lights.setRoomFilter(activeRooms) itself). Installed as ctx.visibility by
// render/install.js.
//
//   - AI LOD input (03 §13.5, 01 §6.2 point 2): isRoomActive(roomIndex) = the room is visible
//     or a neighbour of the camera's room; isRoomIdActive(id), isPointActive(x, z).
//   - track(object) / untrack(object) (01 §4.5): dynamic roots are hidden while their room
//     is not visible. The levelSystems factory "roomCulling" (order 1260, realFrameOnly,
//     after B's visibility 1240 and before the render) applies it. INT's sector objects
//     (pickups, barrels, survivors, turret, escape module) track themselves (F2). Only roots
//     hidden by these hooks are shown again, and game logic must not read `visible` of a
//     tracked root (01 §4.5 rule; INT disposes, never hides).
//   - setDetail(meshes, world) (PERF-2): detail meshes of the static station (stream D's
//     dressing: cables, labels, small pipes, hazard stripes) are hidden in rooms DETAIL_LOD.depth
//     or more portals from the camera (world.visibility.depthOf, stream B) or farther than
//     DETAIL_LOD.distance metres. Through an open door chain the far rooms cost a draw call
//     per material and room group; the details there cover a few pixels. No LOD without
//     depthOf().
//   - refresh(): the visibility system plus culling for the current camera right now
//     (test API renderFrames, which renders outside the game loop).
//   - showAll() → restore (prewarm upload frame: every tracked root drawn once).
//
// Pure with respect to three.js (no imports): Node unit tests drive it with plain objects.
// No allocation per frame: the tracked roots are a reused array of reused records; the
// room of each root is looked up again at most every RESCAN_SECONDS.

/** System order: after B's visibility (1240) and the minimap (1250), before the render. */
export const ROOM_CULLING_ORDER = 1260;

/** Seconds between room lookups of the tracked roots (01 §4.5: "jednou za 0,1 s"). */
export const RESCAN_SECONDS = 0.1;

/**
 * Detail LOD of the static dressing (PERF-2): hidden from `depth` portals on (rooms seen
 * through three or more doorways) or when the mesh is farther than `distance` metres.
 */
export const DETAIL_LOD = Object.freeze({ depth: 3, distance: 25 });

/**
 * Room index (into world.rooms) at a world point through walkGrid.roomIndex (index + 1,
 * 0 = no room), −1 outside every room, in a door passage or without a grid. O(1).
 * @param {object|null} world WorldData (walkGrid)
 */
export function roomIndexAt(world, x, z) {
    const grid = world?.walkGrid;
    const rooms = grid?.roomIndex;
    if (!rooms || !(grid.cellSize > 0)) return -1;
    const col = Math.floor((x - grid.originX) / grid.cellSize);
    const row = Math.floor((z - grid.originZ) / grid.cellSize);
    if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return -1;
    return rooms[row * grid.cols + col] - 1;
}

function worldPositionOf(object, out) {
    // Direct scene children (every sector object) carry their world position; nested
    // roots use the matrix of the last render.
    const parent = object.parent;
    if (parent && !parent.isScene && object.matrixWorld?.elements) {
        out.x = object.matrixWorld.elements[12];
        out.z = object.matrixWorld.elements[14];
    } else {
        out.x = object.position?.x ?? 0;
        out.z = object.position?.z ?? 0;
    }
    return out;
}

/**
 * @param {object} ctx GameContext (reads ctx.level, ctx.loop, ctx.player, ctx.timer lazily)
 */
export function createVisibilityHooks(ctx) {
    /** Explicitly tracked roots (track/untrack). */
    const explicit = [];
    /**
     * Records of the roots culled this sector, reused: { object, room, hidden, seen }.
     * `records.length` never shrinks; `count` is the live part.
     */
    const records = [];
    let count = 0;
    let scanId = 0;
    let rescanIn = 0;
    let suspended = 0;
    let hiddenCount = 0;
    let level = null;
    let visibilitySystem = null;
    let systemsRef = null;
    const point = { x: 0, z: 0 };
    /** Detail meshes (setDetail): { mesh, rooms: Int32Array, x, z, radius, hidden }. */
    let details = [];
    let detailHidden = 0;
    /** The list given to the last setDetail() (identity of the owner's registration). */
    let detailSource = null;

    const visibilityOf = () => ctx.level?.world?.visibility ?? null;

    function showDetail(record) {
        if (record.hidden) {
            record.hidden = false;
            detailHidden -= 1;
            record.mesh.visible = true;
        }
    }

    /** Hides detail meshes of far rooms (PERF-2); everything shows without depthOf() or culling. */
    function applyDetail(visibility, culling) {
        if (details.length === 0) return;
        const lod = culling && typeof visibility.depthOf === "function";
        const cameraPosition = ctx.camera?.position ?? null;
        const cx = cameraPosition?.x ?? 0;
        const cz = cameraPosition?.z ?? 0;
        for (let index = 0; index < details.length; index += 1) {
            const record = details[index];
            let far = false;
            if (lod) {
                // Nearest visible room of the mesh's group (a zone group may hold several rooms).
                let nearest = -1;
                const rooms = record.rooms;
                for (let k = 0; k < rooms.length; k += 1) {
                    const depth = visibility.depthOf(rooms[k]);
                    if (depth >= 0 && (nearest < 0 || depth < nearest)) nearest = depth;
                }
                if (nearest >= DETAIL_LOD.depth) {
                    far = true;
                } else if (cameraPosition) {
                    const dx = record.x - cx;
                    const dz = record.z - cz;
                    const reach = DETAIL_LOD.distance + record.radius;
                    far = dx * dx + dz * dz > reach * reach;
                }
            }
            if (!far) {
                showDetail(record);
            } else if (!record.hidden) {
                record.hidden = true;
                detailHidden += 1;
                record.mesh.visible = false;
            }
        }
    }

    function recordOf(object) {
        for (let index = 0; index < count; index += 1) {
            if (records[index].object === object) return records[index];
        }
        let record = records[count];
        if (!record) {
            record = { object: null, room: -1, hidden: false, seen: 0 };
            records[count] = record;
        }
        record.object = object;
        record.room = -1;
        record.hidden = false;
        record.seen = 0;
        count += 1;
        return record;
    }

    function show(record) {
        if (record.hidden) {
            record.hidden = false;
            hiddenCount -= 1;
            if (record.object) record.object.visible = true;
        }
    }

    function visit(object) {
        if (!object || object.isLight) return;
        const record = recordOf(object);
        record.seen = scanId;
        const world = ctx.level?.world ?? null;
        worldPositionOf(object, point);
        const room = roomIndexAt(world, point.x, point.z);
        // In a door passage (or off the grid) the root keeps its last known room.
        if (room >= 0) record.room = room;
    }

    /** Looks up the room of every tracked root and drops roots that left the scene. */
    function rescan() {
        scanId += 1;
        for (let index = 0; index < explicit.length; index += 1) {
            const object = explicit[index];
            if (object.parent) visit(object);
        }
        // Compact: records not seen in this scan (removed, collected, exploded) are released.
        let write = 0;
        for (let index = 0; index < count; index += 1) {
            const record = records[index];
            if (record.seen !== scanId || !record.object?.parent) {
                show(record);
                record.object = null;
                continue;
            }
            if (write !== index) {
                records[index] = records[write];
                records[write] = record;
            }
            write += 1;
        }
        count = write;
    }

    /** Hides or shows every tracked root by the visibility of its room (no allocation). */
    function apply() {
        const visibility = visibilityOf();
        const culling = suspended === 0 && Boolean(visibility?.enabled);
        for (let index = 0; index < count; index += 1) {
            const record = records[index];
            const visible = !culling || record.room < 0 || visibility.isRoomVisible(record.room);
            if (visible) {
                show(record);
            } else if (!record.hidden) {
                record.hidden = true;
                hiddenCount += 1;
                record.object.visible = false;
            }
        }
        applyDetail(visibility, culling);
    }

    /** Shows every root hidden by the hooks and forgets the sector's records. */
    function releaseAll() {
        for (let index = 0; index < count; index += 1) {
            show(records[index]);
            records[index].object = null;
        }
        count = 0;
        hiddenCount = 0;
        rescanIn = 0;
    }

    /** Drops explicit roots that are no longer in the scene graph. */
    function pruneDetached() {
        let write = 0;
        for (let index = 0; index < explicit.length; index += 1) {
            const object = explicit[index];
            if (object?.parent) explicit[write++] = object;
        }
        explicit.length = write;
    }

    function findVisibilitySystem() {
        const systems = ctx.loop?.systems ?? null;
        if (systems !== systemsRef) {
            systemsRef = systems;
            visibilitySystem = null;
            if (Array.isArray(systems)) {
                for (let index = 0; index < systems.length; index += 1) {
                    if (systems[index]?.id === "visibility") {
                        visibilitySystem = systems[index];
                        break;
                    }
                }
            }
        }
        return visibilitySystem;
    }

    const hooks = {
        /** Room visibility of the current sector is on (false: no portal visibility, prewarm showAll). */
        get enabled() {
            return Boolean(visibilityOf()?.enabled);
        },
        /** Reused Set of visible room ids (B), or null without room visibility. */
        get visibleRooms() {
            const visibility = visibilityOf();
            return visibility?.enabled ? visibility.visibleRooms ?? null : null;
        },
        /** Reused Set: visible rooms ∪ neighbours of the camera's room (B), or null = every room. */
        get activeRooms() {
            const visibility = visibilityOf();
            return visibility?.enabled ? visibility.activeRooms ?? null : null;
        },

        /**
         * AI LOD input (01 §6.2): the room (index into world.rooms = AiNav room index) is
         * visible or a neighbour of the camera's room. True without room visibility, before
         * its first update and for unknown rooms (−1), so callers never under-simulate.
         * @param {number} roomIndex
         */
        isRoomActive(roomIndex) {
            const visibility = visibilityOf();
            if (!visibility?.enabled || !(roomIndex >= 0)) return true;
            const portal = visibility.portal;
            if (portal?.activeFlags && portal.currentRoomIndex >= 0) {
                return roomIndex >= portal.activeFlags.length || portal.activeFlags[roomIndex] === 1;
            }
            return visibility.isRoomVisible?.(roomIndex) ?? true;
        },
        /** Room visible this frame (true without room visibility or for unknown rooms). */
        isRoomVisible(roomIndex) {
            const visibility = visibilityOf();
            if (!visibility?.enabled || !(roomIndex >= 0)) return true;
            return visibility.isRoomVisible?.(roomIndex) ?? true;
        },
        /** isRoomActive by room id (string lookup; prefer the index in hot paths). */
        isRoomIdActive(roomId) {
            const active = hooks.activeRooms;
            if (!active || active.size === 0 || roomId === null || roomId === undefined) return true;
            return active.has(roomId);
        },
        /** Room index at a world point (walkGrid, O(1)); −1 in door passages and outside rooms. */
        roomIndexAt(x, z) {
            return roomIndexAt(ctx.level?.world ?? null, x, z);
        },
        /** isRoomActive of the room at (x, z); points outside rooms count as active. */
        isPointActive(x, z) {
            return hooks.isRoomActive(roomIndexAt(ctx.level?.world ?? null, x, z));
        },
        /** isRoomVisible of the room at (x, z); points outside rooms count as visible. */
        isPointVisible(x, z) {
            return hooks.isRoomVisible(roomIndexAt(ctx.level?.world ?? null, x, z));
        },

        /**
         * Culls a dynamic root by its room from the next frame on (01 §4.5). Call after the
         * sector is built; the sector's end forgets every tracked root.
         * @param {object} object THREE.Object3D
         */
        track(object) {
            if (!object || explicit.includes(object)) return;
            explicit.push(object);
            rescanIn = 0;
        },
        /** Stops culling a root and shows it again if the hooks hid it. */
        untrack(object) {
            const index = explicit.indexOf(object);
            if (index >= 0) explicit.splice(index, 1);
            for (let k = 0; k < count; k += 1) {
                if (records[k].object === object) show(records[k]);
            }
            rescanIn = 0;
        },

        /**
         * Detail meshes of the sector for the LOD (PERF-2), replacing the previous list; the
         * meshes hidden so far are shown again. Meshes are static (matrixWorld final) and carry
         * userData.roomIds or userData.roomId. Null or an empty list switches the LOD off.
         * @param {object[]|null} meshes THREE.Mesh[] with geometry
         * @param {object|null} [world] WorldData (rooms); defaults to ctx.level.world
         */
        setDetail(meshes, world = ctx.level?.world ?? null) {
            for (let index = 0; index < details.length; index += 1) showDetail(details[index]);
            details = [];
            detailHidden = 0;
            detailSource = Array.isArray(meshes) ? meshes : null;
            if (!Array.isArray(meshes) || meshes.length === 0) return;
            const indexById = new Map();
            (world?.rooms ?? []).forEach((room, index) => {
                if (room?.id !== undefined && !indexById.has(room.id)) indexById.set(room.id, index);
            });
            for (const mesh of meshes) {
                if (!mesh) continue;
                const ids = mesh.userData?.roomIds ?? (mesh.userData?.roomId != null ? [mesh.userData.roomId] : []);
                const rooms = [];
                for (const id of ids) {
                    const index = indexById.get(id);
                    if (index !== undefined) rooms.push(index);
                }
                const geometry = mesh.geometry ?? null;
                if (geometry && !geometry.boundingSphere) geometry.computeBoundingSphere?.();
                const sphere = geometry?.boundingSphere ?? null;
                const e = mesh.matrixWorld?.elements ?? null;
                const sx = sphere?.center?.x ?? 0;
                const sy = sphere?.center?.y ?? 0;
                const sz = sphere?.center?.z ?? 0;
                details.push({
                    mesh,
                    rooms: Int32Array.from(rooms),
                    x: e ? e[0] * sx + e[4] * sy + e[8] * sz + e[12] : sx,
                    z: e ? e[2] * sx + e[6] * sy + e[10] * sz + e[14] : sz,
                    radius: Number.isFinite(sphere?.radius) ? sphere.radius : 0,
                    hidden: false,
                });
            }
        },

        /** The array registered by the last setDetail() (owners clear only their own list). */
        get detailSource() {
            return detailSource;
        },

        /**
         * Per-frame culling (system "roomCulling"): rooms of the roots every RESCAN_SECONDS,
         * visibility every frame.
         * @param {number} dt seconds
         * @param {boolean} [force] look up every room now
         */
        update(dt = 0, force = false) {
            if (ctx.level !== level) {
                // New sector: roots of the old one left the scene (disposed); roots the new
                // sector tracked while it was being built stay.
                releaseAll();
                pruneDetached();
                level = ctx.level ?? null;
            }
            rescanIn -= dt;
            if (force || rescanIn <= 0) {
                rescanIn = RESCAN_SECONDS;
                rescan();
            }
            apply();
        },

        /**
         * Runs the sector's visibility system (B) and the culling for the current camera
         * right away: the test API renders frames outside the game loop (renderFrames).
         * @returns {boolean} true when a visibility system ran
         */
        refresh() {
            const system = findVisibilitySystem();
            const loop = ctx.loop;
            if (system && loop?.frameContext && typeof system.update === "function") {
                const frame = loop.frameContext;
                frame.level = ctx.level ?? null;
                frame.player = ctx.player ?? null;
                ctx.camera?.updateMatrixWorld?.();
                system.update(0, ctx.timer?.getElapsed?.() ?? 0, frame);
            }
            hooks.update(0, true);
            return Boolean(system);
        },

        /**
         * Shows every tracked root until the returned restore() (prewarm upload frame).
         * @returns {() => void}
         */
        showAll() {
            suspended += 1;
            apply();
            let restored = false;
            return () => {
                if (restored) return;
                restored = true;
                suspended = Math.max(0, suspended - 1);
                apply();
            };
        },

        /**
         * End of the sector (system dispose): shows the roots the hooks hid and forgets the
         * records. Explicit roots that are still in the scene stay tracked.
         */
        endSector() {
            releaseAll();
            pruneDetached();
            hooks.setDetail(null);
            level = null;
        },

        stats() {
            const visibility = visibilityOf();
            const portal = visibility?.portal ?? null;
            return {
                enabled: Boolean(visibility?.enabled),
                tracked: count,
                explicit: explicit.length,
                hidden: hiddenCount,
                details: details.length,
                detailHidden,
                visibleRooms: visibility?.enabled ? (visibility.visibleRooms?.size ?? 0) : (ctx.level?.world?.rooms?.length ?? 0),
                activeRooms: visibility?.enabled ? (visibility.activeRooms?.size ?? 0) : (ctx.level?.world?.rooms?.length ?? 0),
                totalRooms: ctx.level?.world?.rooms?.length ?? 0,
                currentRoomIndex: portal?.currentRoomIndex ?? -1,
            };
        },
    };
    return hooks;
}

/**
 * levelSystems factory "roomCulling" (realFrameOnly): culls the tracked roots by the
 * visibility B computed this frame. No system without room visibility.
 * @param {ReturnType<typeof createVisibilityHooks>} hooks
 */
export function createRoomCullingFactory(hooks) {
    return {
        id: "roomCulling",
        order: ROOM_CULLING_ORDER,
        create(ctx, level) {
            if (!level?.world?.visibility) return null;
            return {
                id: "roomCulling",
                order: ROOM_CULLING_ORDER,
                realFrameOnly: true,
                update(dt) {
                    hooks.update(dt);
                },
                dispose() {
                    hooks.endSector();
                },
            };
        },
    };
}
