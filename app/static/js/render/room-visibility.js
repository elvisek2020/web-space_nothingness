/**
 * Pure portal functions for room visibility (01-vykon.md §4.5).
 *
 * Stream B owns the visibility system (world/visibility.js: room groups, tracked objects,
 * ctx.lights.setRoomFilter). This module only provides the maths and an allocation free
 * portal traversal over WorldData v7 rooms and doors. No three.js, no DOM.
 *
 * Conventions:
 *   - Matrices are 16-element column-major arrays (THREE.Matrix4.elements).
 *   - viewProj = camera.projectionMatrix × camera.matrixWorldInverse (see multiplyMat4).
 *   - Clip-space vertices are packed as [x, y, z, w] quadruples in a flat array.
 *   - Screen rectangles are NDC objects { minX, minY, maxX, maxY } within [-1, 1]².
 *   - Door.axis is the axis the opening lies along (05 §4.1): for "x" the corners are
 *     (x ± width/2, y, z) and the door plane is z = door.z; for "z" analogously.
 */

export const PORTAL_DEFAULTS = Object.freeze({
    maxDepth: 8,            // portals deep from the camera room
    doorHeight: 2.7,        // portal height above the floor, capped by the ceiling
    minW: 0.01,             // clip plane w = minW (Sutherland–Hodgman before the divide)
    doorwayDistance: 0.6,   // camera this close to a door plane (inside its width) keeps the parent rect
    maxVisitsPerRoom: 3,    // a room is entered through at most this many portals per frame
    maxPortalTests: 64,     // projected portals per frame
});

/** Maximum number of vertices after clipping a quad against one plane (8 is a safe bound). */
export const MAX_CLIPPED_VERTICES = 8;

/**
 * out = a × b for column-major 4×4 matrices (same as THREE.Matrix4.multiplyMatrices).
 * `out` may alias `a` or `b`.
 */
export function multiplyMat4(a, b, out) {
    const a11 = a[0], a12 = a[4], a13 = a[8], a14 = a[12];
    const a21 = a[1], a22 = a[5], a23 = a[9], a24 = a[13];
    const a31 = a[2], a32 = a[6], a33 = a[10], a34 = a[14];
    const a41 = a[3], a42 = a[7], a43 = a[11], a44 = a[15];
    const b11 = b[0], b12 = b[4], b13 = b[8], b14 = b[12];
    const b21 = b[1], b22 = b[5], b23 = b[9], b24 = b[13];
    const b31 = b[2], b32 = b[6], b33 = b[10], b34 = b[14];
    const b41 = b[3], b42 = b[7], b43 = b[11], b44 = b[15];
    out[0] = a11 * b11 + a12 * b21 + a13 * b31 + a14 * b41;
    out[4] = a11 * b12 + a12 * b22 + a13 * b32 + a14 * b42;
    out[8] = a11 * b13 + a12 * b23 + a13 * b33 + a14 * b43;
    out[12] = a11 * b14 + a12 * b24 + a13 * b34 + a14 * b44;
    out[1] = a21 * b11 + a22 * b21 + a23 * b31 + a24 * b41;
    out[5] = a21 * b12 + a22 * b22 + a23 * b32 + a24 * b42;
    out[9] = a21 * b13 + a22 * b23 + a23 * b33 + a24 * b43;
    out[13] = a21 * b14 + a22 * b24 + a23 * b34 + a24 * b44;
    out[2] = a31 * b11 + a32 * b21 + a33 * b31 + a34 * b41;
    out[6] = a31 * b12 + a32 * b22 + a33 * b32 + a34 * b42;
    out[10] = a31 * b13 + a32 * b23 + a33 * b33 + a34 * b43;
    out[14] = a31 * b14 + a32 * b24 + a33 * b34 + a34 * b44;
    out[3] = a41 * b11 + a42 * b21 + a43 * b31 + a44 * b41;
    out[7] = a41 * b12 + a42 * b22 + a43 * b32 + a44 * b42;
    out[11] = a41 * b13 + a42 * b23 + a43 * b33 + a44 * b43;
    out[15] = a41 * b14 + a42 * b24 + a43 * b34 + a44 * b44;
    return out;
}

/** Creates an NDC rectangle object. */
export function createRect(minX = -1, minY = -1, maxX = 1, maxY = 1) {
    return { minX, minY, maxX, maxY };
}

/** Copies rectangle `source` into `out`. */
export function copyRect(source, out) {
    out.minX = source.minX;
    out.minY = source.minY;
    out.maxX = source.maxX;
    out.maxY = source.maxY;
    return out;
}

/** True when the rectangle has no area. */
export function isRectEmpty(rect) {
    return !(rect.maxX > rect.minX && rect.maxY > rect.minY);
}

/**
 * out = a ∩ b. `out` may alias `a` or `b`.
 * @returns {boolean} true when the intersection has a positive area
 */
export function intersectRect(a, b, out) {
    const minX = a.minX > b.minX ? a.minX : b.minX;
    const minY = a.minY > b.minY ? a.minY : b.minY;
    const maxX = a.maxX < b.maxX ? a.maxX : b.maxX;
    const maxY = a.maxY < b.maxY ? a.maxY : b.maxY;
    out.minX = minX;
    out.minY = minY;
    out.maxX = maxX;
    out.maxY = maxY;
    return maxX > minX && maxY > minY;
}

/**
 * Writes the 4 world-space corners of a door opening as a polygon
 * (bottom-left, bottom-right, top-right, top-left) into out[0..11].
 * @param {{x:number, z:number, width:number, axis:"x"|"z"}} door
 * @returns {number} vertex count (4)
 */
export function portalCorners(door, bottomY, topY, out) {
    const half = (door.width ?? 0) / 2;
    if (door.axis === "z") {
        out[0] = door.x; out[1] = bottomY; out[2] = door.z - half;
        out[3] = door.x; out[4] = bottomY; out[5] = door.z + half;
        out[6] = door.x; out[7] = topY; out[8] = door.z + half;
        out[9] = door.x; out[10] = topY; out[11] = door.z - half;
    } else {
        out[0] = door.x - half; out[1] = bottomY; out[2] = door.z;
        out[3] = door.x + half; out[4] = bottomY; out[5] = door.z;
        out[6] = door.x + half; out[7] = topY; out[8] = door.z;
        out[9] = door.x - half; out[10] = topY; out[11] = door.z;
    }
    return 4;
}

/**
 * Transforms `count` xyz points by a column-major matrix into clip-space xyzw quadruples.
 * @returns {number} count
 */
export function transformPoints(m, points, count, out) {
    for (let index = 0; index < count; index += 1) {
        const x = points[index * 3];
        const y = points[index * 3 + 1];
        const z = points[index * 3 + 2];
        const o = index * 4;
        out[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
        out[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
        out[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
        out[o + 3] = m[3] * x + m[7] * y + m[11] * z + m[15];
    }
    return count;
}

/**
 * Sutherland–Hodgman clip of a convex clip-space polygon against the plane w = minW.
 * Keeps the part with w >= minW so the perspective divide is safe for corners behind
 * the camera. `input` and `output` must be different arrays.
 * @returns {number} vertex count of the clipped polygon (0 when fully behind)
 */
export function clipPolygonW(input, count, minW, output) {
    if (count <= 0) {
        return 0;
    }
    let written = 0;
    let prev = (count - 1) * 4;
    let prevInside = input[prev + 3] >= minW;
    for (let index = 0; index < count; index += 1) {
        const cur = index * 4;
        const curInside = input[cur + 3] >= minW;
        if (curInside !== prevInside && written < MAX_CLIPPED_VERTICES) {
            const pw = input[prev + 3];
            const t = (minW - pw) / (input[cur + 3] - pw);
            const o = written * 4;
            output[o] = input[prev] + (input[cur] - input[prev]) * t;
            output[o + 1] = input[prev + 1] + (input[cur + 1] - input[prev + 1]) * t;
            output[o + 2] = input[prev + 2] + (input[cur + 2] - input[prev + 2]) * t;
            output[o + 3] = minW;
            written += 1;
        }
        if (curInside && written < MAX_CLIPPED_VERTICES) {
            const o = written * 4;
            output[o] = input[cur];
            output[o + 1] = input[cur + 1];
            output[o + 2] = input[cur + 2];
            output[o + 3] = input[cur + 3];
            written += 1;
        }
        prev = cur;
        prevInside = curInside;
    }
    return written;
}

/**
 * Bounding NDC rectangle of a clipped polygon (all w > 0).
 * @returns {boolean} false when the polygon is empty
 */
export function polygonToNdcRect(clip, count, out) {
    if (count <= 0) {
        out.minX = 0; out.minY = 0; out.maxX = 0; out.maxY = 0;
        return false;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let index = 0; index < count; index += 1) {
        const o = index * 4;
        const w = clip[o + 3];
        const x = clip[o] / w;
        const y = clip[o + 1] / w;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
    }
    out.minX = minX;
    out.minY = minY;
    out.maxX = maxX;
    out.maxY = maxY;
    return maxX > minX && maxY > minY;
}

/** Scratch buffers for projectPortal (allocate once, reuse every frame). */
export function createPortalScratch() {
    return {
        corners: new Float64Array(12),
        clip: new Float64Array(16),
        clipped: new Float64Array(MAX_CLIPPED_VERTICES * 4),
    };
}

/**
 * Projects a door opening to an NDC rectangle (unclamped; intersect with the parent rect).
 * @param {ArrayLike<number>} viewProj column-major projection × view matrix
 * @param {{x:number, z:number, width:number, axis:"x"|"z"}} door
 * @param {number} bottomY floor of the opening
 * @param {number} topY top of the opening
 * @param {{minX:number, minY:number, maxX:number, maxY:number}} out
 * @param {ReturnType<typeof createPortalScratch>} scratch
 * @param {number} [minW]
 * @returns {boolean} true when any part of the opening is in front of the camera
 */
export function projectPortal(viewProj, door, bottomY, topY, out, scratch, minW = PORTAL_DEFAULTS.minW) {
    portalCorners(door, bottomY, topY, scratch.corners);
    transformPoints(viewProj, scratch.corners, 4, scratch.clip);
    const count = clipPolygonW(scratch.clip, 4, minW, scratch.clipped);
    return polygonToNdcRect(scratch.clipped, count, out);
}

/**
 * True when (x, z) is within `distance` of the door plane and inside its width.
 */
export function isInsideDoorway(x, z, door, distance = PORTAL_DEFAULTS.doorwayDistance) {
    const half = (door.width ?? 0) / 2;
    if (door.axis === "z") {
        return Math.abs(x - door.x) < distance && Math.abs(z - door.z) <= half;
    }
    return Math.abs(z - door.z) < distance && Math.abs(x - door.x) <= half;
}

/** Horizontal distance from (x, z) to an axis-aligned bounds box (0 inside). */
export function distanceToBounds(x, z, bounds) {
    const dx = x < bounds.minX ? bounds.minX - x : (x > bounds.maxX ? x - bounds.maxX : 0);
    const dz = z < bounds.minZ ? bounds.minZ - z : (z > bounds.maxZ ? z - bounds.maxZ : 0);
    return Math.sqrt(dx * dx + dz * dz);
}

/**
 * Portal traversal over WorldData v7 rooms and doors, allocation free per frame.
 *
 * Breadth first from the camera room; every queue entry carries the screen rectangle it is
 * seen through, so the rectangle narrows along a chain of doors. Closed doors, empty
 * intersections, depth > maxDepth and rooms farther than `far` end a branch. A room is
 * entered at most maxVisitsPerRoom times; at most maxPortalTests portals are projected.
 *
 * Disabled (everything visible) for a world without doors.
 */
export class PortalVisibility {
    /**
     * @param {{rooms: Array<{id:string, bounds:{minX:number,maxX:number,minZ:number,maxZ:number},
     *          floorY?:number, ceilingY?:number}>, doors: Array<{id:string, a:string, b:string,
     *          x:number, z:number, width:number, axis:"x"|"z", height?:number}>,
     *          generator?: string, isDoorOpen?: (doorId:string) => boolean}} input
     * @param {Partial<typeof PORTAL_DEFAULTS>} [options]
     */
    constructor(input, options = {}) {
        this.options = Object.freeze({ ...PORTAL_DEFAULTS, ...options });
        const rooms = Array.isArray(input?.rooms) ? input.rooms : [];
        const doors = Array.isArray(input?.doors) ? input.doors : [];
        this.rooms = rooms;
        this.doors = doors;
        this.isDoorOpen = typeof input?.isDoorOpen === "function" ? input.isDoorOpen : null;
        this.roomIndexById = new Map();
        rooms.forEach((room, index) => this.roomIndexById.set(room.id, index));

        const roomCount = rooms.length;
        const doorCount = doors.length;
        this.doorA = new Int32Array(doorCount);
        this.doorB = new Int32Array(doorCount);
        this.doorBottom = new Float64Array(doorCount);
        this.doorTop = new Float64Array(doorCount);
        const adjacency = rooms.map(() => []);
        let validDoors = 0;
        for (let index = 0; index < doorCount; index += 1) {
            const door = doors[index];
            const a = this.roomIndexById.get(door.a) ?? -1;
            const b = this.roomIndexById.get(door.b) ?? -1;
            this.doorA[index] = a;
            this.doorB[index] = b;
            if (a < 0 || b < 0 || a === b) {
                continue;
            }
            validDoors += 1;
            adjacency[a].push(index);
            adjacency[b].push(index);
            const roomA = rooms[a];
            const roomB = rooms[b];
            const bottom = Math.min(roomA.floorY ?? 0, roomB.floorY ?? 0);
            const ceiling = Math.min(
                roomA.ceilingY ?? Infinity,
                roomB.ceilingY ?? Infinity,
            );
            const height = Math.min(door.height ?? this.options.doorHeight, ceiling - bottom);
            this.doorBottom[index] = bottom;
            this.doorTop[index] = bottom + (height > 0 ? height : this.options.doorHeight);
        }
        // CSR adjacency: doors of room r are adjDoors[adjStart[r] .. adjStart[r + 1])
        this.adjStart = new Int32Array(roomCount + 1);
        for (let index = 0; index < roomCount; index += 1) {
            this.adjStart[index + 1] = this.adjStart[index] + adjacency[index].length;
        }
        this.adjDoors = new Int32Array(this.adjStart[roomCount]);
        for (let index = 0; index < roomCount; index += 1) {
            this.adjDoors.set(adjacency[index], this.adjStart[index]);
        }

        /** false → every room is always visible (no doors or no rooms) */
        this.enabled = validDoors > 0 && roomCount > 0;

        const capacity = this.options.maxPortalTests + 1;
        this._queueRoom = new Int32Array(capacity);
        this._queueFromDoor = new Int32Array(capacity);
        this._queueDepth = new Int32Array(capacity);
        this._queueRect = new Float64Array(capacity * 4);
        this._visits = new Uint8Array(roomCount);
        this._scratch = createPortalScratch();
        this._portalRect = createRect();
        this._parentRect = createRect();

        /** 1 when the room index is visible this frame */
        this.visibleFlags = new Uint8Array(roomCount);
        /** 1 when the room index is visible or a neighbour of the camera room */
        this.activeFlags = new Uint8Array(roomCount);
        this._prevVisible = new Uint8Array(roomCount);
        this._prevActive = new Uint8Array(roomCount);
        /** @type {Set<string>} reused; rebuilt only when the visible set changes */
        this.visibleRooms = new Set();
        /** @type {Set<string>} reused; visible ∪ neighbours of the camera room */
        this.activeRooms = new Set();
        this.currentRoomIndex = -1;
        this.visibleCount = 0;
        this.portalTests = 0;
        if (!this.enabled) {
            this._markAll();
        }
    }

    /** @returns {boolean} visibility of a room by index */
    isRoomVisible(roomIndex) {
        return this.visibleFlags[roomIndex] === 1;
    }

    /**
     * Recomputes visibility.
     * @param {ArrayLike<number>} viewProj column-major projection × view matrix
     * @param {number} camX camera world x
     * @param {number} camZ camera world z
     * @param {string|null} currentRoomId room under the camera (WorldCollision.roomAt);
     *   null keeps the last known room
     * @param {number} far camera far plane; rooms farther away are skipped
     * @returns {ReadonlySet<string>} visibleRooms
     */
    update(viewProj, camX, camZ, currentRoomId, far = Infinity) {
        if (!this.enabled) {
            return this.visibleRooms;
        }
        const resolved = currentRoomId === null || currentRoomId === undefined
            ? -1
            : (this.roomIndexById.get(currentRoomId) ?? -1);
        if (resolved >= 0) {
            this.currentRoomIndex = resolved;
        }
        const current = this.currentRoomIndex;
        if (current < 0) {
            this._markAll();
            return this.visibleRooms;
        }

        const visible = this.visibleFlags;
        const active = this.activeFlags;
        visible.fill(0);
        active.fill(0);
        this._visits.fill(0);
        this.portalTests = 0;

        const opts = this.options;
        const queueRect = this._queueRect;
        let head = 0;
        let tail = 0;
        this._queueRoom[tail] = current;
        this._queueFromDoor[tail] = -1;
        this._queueDepth[tail] = 0;
        queueRect[0] = -1; queueRect[1] = -1; queueRect[2] = 1; queueRect[3] = 1;
        tail += 1;
        visible[current] = 1;
        this._visits[current] = 1;

        const parent = this._parentRect;
        const portal = this._portalRect;
        while (head < tail) {
            const room = this._queueRoom[head];
            const fromDoor = this._queueFromDoor[head];
            const depth = this._queueDepth[head];
            const r = head * 4;
            parent.minX = queueRect[r];
            parent.minY = queueRect[r + 1];
            parent.maxX = queueRect[r + 2];
            parent.maxY = queueRect[r + 3];
            head += 1;
            if (depth >= opts.maxDepth) {
                continue;
            }
            for (let k = this.adjStart[room]; k < this.adjStart[room + 1]; k += 1) {
                const doorIndex = this.adjDoors[k];
                if (doorIndex === fromDoor) {
                    continue;
                }
                const neighbour = this.doorA[doorIndex] === room ? this.doorB[doorIndex] : this.doorA[doorIndex];
                if (this._visits[neighbour] >= opts.maxVisitsPerRoom) {
                    continue;
                }
                const door = this.doors[doorIndex];
                if (this.isDoorOpen && !this.isDoorOpen(door.id)) {
                    continue;
                }
                const neighbourRoom = this.rooms[neighbour];
                if (neighbourRoom.bounds && distanceToBounds(camX, camZ, neighbourRoom.bounds) > far) {
                    continue;
                }
                if (tail >= this._queueRoom.length) {
                    break;
                }
                if (isInsideDoorway(camX, camZ, door, opts.doorwayDistance)) {
                    copyRect(parent, portal);
                } else {
                    if (this.portalTests >= opts.maxPortalTests) {
                        continue;
                    }
                    this.portalTests += 1;
                    if (!projectPortal(viewProj, door, this.doorBottom[doorIndex], this.doorTop[doorIndex],
                        portal, this._scratch, opts.minW)) {
                        continue;
                    }
                    if (!intersectRect(portal, parent, portal)) {
                        continue;
                    }
                }
                visible[neighbour] = 1;
                this._visits[neighbour] += 1;
                const o = tail * 4;
                queueRect[o] = portal.minX;
                queueRect[o + 1] = portal.minY;
                queueRect[o + 2] = portal.maxX;
                queueRect[o + 3] = portal.maxY;
                this._queueRoom[tail] = neighbour;
                this._queueFromDoor[tail] = doorIndex;
                this._queueDepth[tail] = depth + 1;
                tail += 1;
            }
        }

        let count = 0;
        for (let index = 0; index < visible.length; index += 1) {
            if (visible[index]) {
                active[index] = 1;
                count += 1;
            }
        }
        for (let k = this.adjStart[current]; k < this.adjStart[current + 1]; k += 1) {
            const doorIndex = this.adjDoors[k];
            active[this.doorA[doorIndex]] = 1;
            active[this.doorB[doorIndex]] = 1;
        }
        this.visibleCount = count;
        this._syncSets();
        return this.visibleRooms;
    }

    _markAll() {
        this.visibleFlags.fill(1);
        this.activeFlags.fill(1);
        this.visibleCount = this.rooms.length;
        this._syncSets();
    }

    _syncSets() {
        if (!flagsEqual(this.visibleFlags, this._prevVisible)) {
            rebuildSet(this.visibleRooms, this.visibleFlags, this.rooms);
            this._prevVisible.set(this.visibleFlags);
        }
        if (!flagsEqual(this.activeFlags, this._prevActive)) {
            rebuildSet(this.activeRooms, this.activeFlags, this.rooms);
            this._prevActive.set(this.activeFlags);
        }
    }
}

function flagsEqual(a, b) {
    for (let index = 0; index < a.length; index += 1) {
        if (a[index] !== b[index]) {
            return false;
        }
    }
    return true;
}

function rebuildSet(set, flags, rooms) {
    set.clear();
    for (let index = 0; index < flags.length; index += 1) {
        if (flags[index]) {
            set.add(rooms[index].id);
        }
    }
}
