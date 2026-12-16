// [B] Doors at run time (02 §12.6): sliding leaves (InstancedMesh, one draw call per
// material for the whole sector), status lights, open/close by actors, collision
// state for sight and shots, the door noise and the worldHooks.doors API (03 §2.5-6).
//
// - openness 0..1 at openSpeed 2.8/s; opens while the player or a living enemy
//   (not in a vent) is within triggerRadius (blast doors 3.5 m), closes closeDelay
//   1.2 s after the last actor left. closed = openness < 0.6.
// - Unlocked doors never block movement. Closed doors block sight and shots
//   (collision.setDoorState); locked doors also get a dynamic collider.
// - Noise: ctx.noise.emit("door", x, z, 8, 0.3, "world") when a door starts opening.
// - Doors of kind "open" have no mesh and are always open.
import * as THREE from "three";
import { DOOR_STATE } from "./contract.js";

export const DOOR_RULES = Object.freeze({
    openSpeed: 2.8,
    closeDelay: 1.2,
    triggerRadius: 2.6,
    blastTriggerRadius: 3.5,
    hatchTriggerRadius: 2.2,
    closedBelow: 0.6,
    visibleAbove: 0.02,
    noiseRadius: 8,
    noiseLoudness: 0.3,
});

const LEAF_THICKNESS = 0.14;
const BLAST_THICKNESS = 0.3;
const LEAF_OVERLAP = 0.04;
const STATUS_COLORS = Object.freeze({
    closed: new THREE.Color(0x35ff7a),
    open: new THREE.Color(0x5fd8ff),
    locked: new THREE.Color(0xff2a2a),
});

const STATE_NAMES = ["open", "closed", "locked"];

function isAnimated(door) {
    return door.kind !== "open";
}

function triggerRadiusOf(door) {
    if (door.variant === "blast") return DOOR_RULES.blastTriggerRadius;
    if (door.variant === "hatch") return DOOR_RULES.hatchTriggerRadius;
    return DOOR_RULES.triggerRadius;
}

/** Unit box with UVs 0–1 per face (instanced leaves and status lights). */
function unitBox() {
    return new THREE.BoxGeometry(1, 1, 1);
}

/**
 * Door runtime of one sector.
 * @param {object} world WorldData v7 (doors, collision)
 * @param {{ materials: { door: THREE.Material, blast: THREE.Material, status: THREE.Material },
 *           noise?: object|null }} options
 */
export function createDoorRuntime(world, { materials, noise = null }) {
    const doors = world.doors;
    const count = doors.length;
    const animated = [];
    const openness = new Float32Array(count);
    const target = new Float32Array(count);
    const hold = new Float32Array(count);
    const requested = new Float32Array(count);
    const locked = new Uint8Array(count);
    const state = new Uint8Array(count); // DOOR_STATE
    const lockColliders = new Array(count).fill(null);
    const indexById = new Map();
    const listeners = new Set();
    const group = new THREE.Group();
    group.name = "station-doors";

    doors.forEach((door, index) => {
        indexById.set(door.id, index);
        if (isAnimated(door)) {
            animated.push(index);
            state[index] = DOOR_STATE.CLOSED;
        } else {
            openness[index] = 1;
            state[index] = DOOR_STATE.OPEN;
        }
    });

    // Leaves: two per sliding door, one per hatch; blast doors in their own mesh.
    const leaves = []; // { door, mesh: "door"|"blast", slot, part: -1 | 1 | 0 (hatch) }
    let doorSlots = 0;
    let blastSlots = 0;
    for (const index of animated) {
        const door = doors[index];
        const blast = door.variant === "blast";
        if (door.variant === "hatch") leaves.push({ door: index, mesh: "door", slot: doorSlots++, part: 0 });
        else {
            for (const part of [-1, 1]) {
                if (blast) leaves.push({ door: index, mesh: "blast", slot: blastSlots++, part });
                else leaves.push({ door: index, mesh: "door", slot: doorSlots++, part });
            }
        }
    }
    const geometry = unitBox();
    const doorMesh = doorSlots ? new THREE.InstancedMesh(geometry, materials.door, doorSlots) : null;
    const blastMesh = blastSlots ? new THREE.InstancedMesh(geometry, materials.blast, blastSlots) : null;
    const statusMesh = animated.length ? new THREE.InstancedMesh(geometry, materials.status, animated.length * 2) : null;
    // Own depth material of the instanced leaves (B6): three.js renders every other caster
    // with one shared MeshDepthMaterial and would switch its program to the instancing
    // variant and back in every shadow pass. Same program key as that variant: no new program.
    const leafDepth = doorMesh || blastMesh ? new THREE.MeshDepthMaterial() : null;
    [doorMesh, blastMesh, statusMesh].forEach((mesh, i) => {
        if (!mesh) return;
        mesh.name = ["door-leaves", "door-leaves-blast", "door-status"][i];
        mesh.frustumCulled = false;
        mesh.castShadow = i < 2;
        if (i < 2) mesh.customDepthMaterial = leafDepth;
        mesh.receiveShadow = i < 2;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.userData.surface = i < 2 ? "door" : "fixture";
        group.add(mesh);
    });

    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const leavesByDoor = new Map();
    leaves.forEach((leaf) => {
        if (!leavesByDoor.has(leaf.door)) leavesByDoor.set(leaf.door, []);
        leavesByDoor.get(leaf.door).push(leaf);
    });

    function writeLeaf(leaf) {
        const door = doors[leaf.door];
        const t = openness[leaf.door];
        const h = door.height;
        const thickness = door.variant === "blast" ? BLAST_THICKNESS : LEAF_THICKNESS;
        if (leaf.part === 0) {
            // Hatch: one leaf sliding up into the lintel.
            const w = door.width;
            const y = h / 2 + t * h * 0.98;
            if (door.axis === "x") {
                position.set(door.x, y, door.z);
                scale.set(w, h, thickness);
            } else {
                position.set(door.x, y, door.z);
                scale.set(thickness, h, w);
            }
        } else {
            const leafWidth = door.width / 2 + LEAF_OVERLAP;
            const closedCentre = (door.width / 4 - LEAF_OVERLAP / 2) * leaf.part;
            const shift = t * (door.width / 2 + 0.06) * leaf.part;
            if (door.axis === "x") {
                position.set(door.x + closedCentre + shift, h / 2, door.z);
                scale.set(leafWidth, h, thickness);
            } else {
                position.set(door.x, h / 2, door.z + closedCentre + shift);
                scale.set(thickness, h, leafWidth);
            }
        }
        matrix.compose(position, quaternion, scale);
        (leaf.mesh === "blast" ? blastMesh : doorMesh).setMatrixAt(leaf.slot, matrix);
    }

    function writeStatus(slot, index) {
        if (!statusMesh) return;
        const door = doors[index];
        const rect = door.rect ?? { minX: door.x, maxX: door.x, minZ: door.z, maxZ: door.z };
        const y = door.height + 0.12;
        const faces = door.axis === "x" ? [rect.minZ - 0.12, rect.maxZ + 0.12] : [rect.minX - 0.12, rect.maxX + 0.12];
        faces.forEach((face, k) => {
            if (door.axis === "x") {
                position.set(door.x, y, face);
                scale.set(0.5, 0.08, 0.04);
            } else {
                position.set(face, y, door.z);
                scale.set(0.04, 0.08, 0.5);
            }
            matrix.compose(position, quaternion, scale);
            statusMesh.setMatrixAt(slot * 2 + k, matrix);
        });
    }

    function colorStatus(slot, index) {
        if (!statusMesh) return;
        const name = locked[index] ? "locked" : openness[index] >= DOOR_RULES.closedBelow ? "open" : "closed";
        statusMesh.setColorAt(slot * 2, STATUS_COLORS[name]);
        statusMesh.setColorAt(slot * 2 + 1, STATUS_COLORS[name]);
    }

    const statusSlot = new Map();
    animated.forEach((index, slot) => {
        statusSlot.set(index, slot);
        writeStatus(slot, index);
        colorStatus(slot, index);
    });
    leaves.forEach(writeLeaf);
    if (doorMesh) doorMesh.instanceMatrix.needsUpdate = true;
    if (blastMesh) blastMesh.instanceMatrix.needsUpdate = true;
    if (statusMesh) {
        statusMesh.instanceMatrix.needsUpdate = true;
        if (statusMesh.instanceColor) statusMesh.instanceColor.needsUpdate = true;
    }

    // Initial collision state: animated doors start closed.
    for (const index of animated) world.collision?.setDoorState?.(index, DOOR_STATE.CLOSED);

    function notify(index) {
        const door = doors[index];
        const name = STATE_NAMES[state[index]];
        listeners.forEach((listener) => {
            try {
                listener(door.id, name);
            } catch (error) {
                console.error("[ORION-9] door listener failed", error);
            }
        });
    }

    function setState(index, next) {
        if (state[index] === next) return;
        state[index] = next;
        world.collision?.setDoorState?.(index, next);
        const slot = statusSlot.get(index);
        if (slot !== undefined) {
            colorStatus(slot, index);
            if (statusMesh?.instanceColor) statusMesh.instanceColor.needsUpdate = true;
        }
        notify(index);
    }

    function lockCollider(door) {
        const rect = door.rect ?? { minX: door.x, maxX: door.x, minZ: door.z, maxZ: door.z };
        const pad = 0.15;
        const minX = (door.axis === "x" ? rect.minX : Math.min(rect.minX, door.x - pad));
        const maxX = (door.axis === "x" ? rect.maxX : Math.max(rect.maxX, door.x + pad));
        const minZ = (door.axis === "z" ? rect.minZ : Math.min(rect.minZ, door.z - pad));
        const maxZ = (door.axis === "z" ? rect.maxZ : Math.max(rect.maxZ, door.z + pad));
        return {
            id: `door-lock-${door.index ?? door.id}`,
            type: "door-locked",
            yaw: 0,
            cx: (minX + maxX) / 2,
            cz: (minZ + maxZ) / 2,
            halfW: (maxX - minX) / 2,
            halfD: (maxZ - minZ) / 2,
            minX,
            maxX,
            minZ,
            maxZ,
            top: door.height,
            blocksSight: true,
        };
    }

    // Per-frame state in typed arrays (PERF-4): a double kept in a closure variable is boxed
    // into a new heap number on every write, a typed array slot is not.
    const clock = new Float64Array(2); // [0] = elapsed seconds, [1] = dt of the running update
    const trigger2 = Float32Array.from(doors, (door) => triggerRadiusOf(door) ** 2);
    const doorX = Float64Array.from(doors, (door) => door.x);
    const doorZ = Float64Array.from(doors, (door) => door.z);
    // Actors of the running update as [x, z] pairs: the player first, then the living enemies
    // outside the vents. The records are read once per update in collectActors; the door loop
    // (stepDoors) only touches typed arrays, so it keeps its own optimized code (and stays
    // allocation-free) when V8 throws the code that reads the enemy records back to a lower tier.
    let actors = new Float64Array(2 * 64);
    let anyMoved = false;

    /** @returns {number} number of actors written into `actors` */
    function collectActors(player, enemies) {
        const needed = 2 * ((enemies ? enemies.length : 0) + 1);
        if (needed > actors.length) actors = new Float64Array(needed * 2);
        let count = 0;
        if (player) {
            actors[0] = player.x;
            actors[1] = player.z;
            count = 1;
        }
        if (enemies) {
            for (let e = 0; e < enemies.length; e += 1) {
                const enemy = enemies[e];
                if (!enemy || enemy.dead || enemy.aiState === "vent") continue;
                const p = enemy.group?.position;
                if (!p) continue;
                actors[count * 2] = p.x;
                actors[count * 2 + 1] = p.z;
                count += 1;
            }
        }
        return count;
    }

    /**
     * Per-frame update (system "doors", order 160; also runs in tickGame).
     * @param {number} dt
     * @param {{ x: number, z: number }|null} player
     * @param {Array<object>|null} enemies EnemyRecord[] (group.position, dead, aiState)
     */
    function update(dt, player, enemies) {
        clock[1] = dt;
        stepDoors(collectActors(player, enemies));
    }

    /** The door loop of update over the first `actorCount` pairs in `actors` (typed arrays only). */
    function stepDoors(actorCount) {
        const dt = clock[1];
        clock[0] += dt;
        anyMoved = false;
        for (let k = 0; k < animated.length; k += 1) {
            const index = animated[k];
            if (locked[index]) {
                target[index] = 0;
            } else {
                const r2 = trigger2[index];
                const x = doorX[index];
                const z = doorZ[index];
                let near = false;
                for (let a = 0; a < actorCount; a += 1) {
                    const dx = actors[a * 2] - x;
                    const dz = actors[a * 2 + 1] - z;
                    if (dx * dx + dz * dz <= r2) {
                        near = true;
                        break;
                    }
                }
                if (near || requested[index] > clock[0]) {
                    hold[index] = DOOR_RULES.closeDelay;
                    target[index] = 1;
                } else if (hold[index] > 0) {
                    hold[index] -= dt;
                } else {
                    target[index] = 0;
                }
            }
            if (openness[index] === target[index]) continue;
            moveDoor(index);
        }
        if (anyMoved) {
            if (doorMesh) doorMesh.instanceMatrix.needsUpdate = true;
            if (blastMesh) blastMesh.instanceMatrix.needsUpdate = true;
        }
    }

    /** One step of a door whose openness differs from its target: noise, leaves, collision state. */
    function moveDoor(index) {
        const door = doors[index];
        const dt = clock[1];
        const current = openness[index];
        const goal = target[index];
        if (current === 0 && goal > 0) noise?.emit?.("door", door.x, door.z, DOOR_RULES.noiseRadius, DOOR_RULES.noiseLoudness, "world");
        const step = DOOR_RULES.openSpeed * dt;
        openness[index] = goal > current ? Math.min(goal, current + step) : Math.max(goal, current - step);
        const list = leavesByDoor.get(index);
        if (list) for (let l = 0; l < list.length; l += 1) writeLeaf(list[l]);
        anyMoved = true;
        if (!locked[index]) setState(index, openness[index] >= DOOR_RULES.closedBelow ? DOOR_STATE.OPEN : DOOR_STATE.CLOSED);
    }

    function resolve(door) {
        if (typeof door === "number") return door >= 0 && door < count ? door : -1;
        return indexById.get(door) ?? -1;
    }

    const hooks = Object.freeze({
        /** "open" | "closed" | "locked" (unknown id → null). */
        getState(doorId) {
            const index = resolve(doorId);
            return index < 0 ? null : STATE_NAMES[state[index]];
        },
        /** cb(doorId, state) on every state change; returns the unsubscribe function. */
        onChange(callback) {
            if (typeof callback !== "function") return () => {};
            listeners.add(callback);
            return () => listeners.delete(callback);
        },
        /** Opens an unlocked door as if an actor stood next to it (≈ closeDelay). */
        requestOpen(doorId) {
            const index = resolve(doorId);
            if (index < 0 || locked[index] || !isAnimated(doors[index])) return false;
            requested[index] = clock[0] + DOOR_RULES.closeDelay;
            return true;
        },
        /** Locks (closes, dynamic collider, red lights) or unlocks a door (B4 arena lock). */
        setLocked(doorId, value) {
            const index = resolve(doorId);
            if (index < 0 || !isAnimated(doors[index])) return false;
            const next = value ? 1 : 0;
            if (locked[index] === next) return true;
            locked[index] = next;
            const collision = world.collision;
            if (next) {
                lockColliders[index] = lockCollider(doors[index]);
                collision?.addDynamic?.(lockColliders[index]);
                setState(index, DOOR_STATE.LOCKED);
            } else {
                if (lockColliders[index]) collision?.removeDynamic?.(lockColliders[index]);
                lockColliders[index] = null;
                setState(index, openness[index] >= DOOR_RULES.closedBelow ? DOOR_STATE.OPEN : DOOR_STATE.CLOSED);
            }
            const slot = statusSlot.get(index);
            if (slot !== undefined) {
                colorStatus(slot, index);
                if (statusMesh?.instanceColor) statusMesh.instanceColor.needsUpdate = true;
            }
            return true;
        },
        isLocked(doorId) {
            const index = resolve(doorId);
            return index >= 0 && locked[index] === 1;
        },
        /** 0..1 (open doors 1). */
        getOpenness(doorId) {
            const index = resolve(doorId);
            return index < 0 ? 0 : openness[index];
        },
    });

    return {
        group,
        hooks,
        openness,
        indexById,
        animatedCount: animated.length,
        meshes: [doorMesh, blastMesh, statusMesh].filter(Boolean),
        update,
        /** Visually open enough to see through (room visibility). */
        isVisuallyOpen(index) {
            return openness[index] > DOOR_RULES.visibleAbove;
        },
        dispose() {
            listeners.clear();
            lockColliders.forEach((collider) => {
                if (collider) world.collision?.removeDynamic?.(collider);
            });
            geometry.dispose();
            leafDepth?.dispose();
            [doorMesh, blastMesh, statusMesh].forEach((mesh) => mesh?.dispose?.());
            group.removeFromParent();
        },
    };
}

/** worldHooks.vents (03 §2.5-6): grate effects arrive with stream D's particles; no-ops for now. */
export function createVentHooks() {
    return Object.freeze({
        rattle() {
            return false;
        },
        open() {
            return false;
        },
        close() {
            return false;
        },
    });
}
