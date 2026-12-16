// Emissive lenses of the light fixtures (04 §5.5): one InstancedMesh per lens
// shape and sector (plane and 24-segment disk), a single shared MeshBasicMaterial
// (fog off, tone mapped, instance colours in linear HDR), so every lens of the
// station is at most two draw calls and one program.
//
//   colour = linear(anchor.color) × lensRadiance(intensity, area) × flicker × powerScale
//   dead anchors keep a dark grey lens; values above 1 feed the bloom (D6).
//
// Only flickering lenses are rewritten every frame (flickerFactor with the same
// t and phase as the light pool, so lens and light blink in sync); room power
// changes rewrite all lenses once. instanceColor.needsUpdate is set at most once
// per frame and mesh. No allocations in update().
import * as THREE from "three";
import { flickerFactor } from "./flicker.js";
import { LAYERS } from "./layers.js";
import { hexToLinearRGB, lensRadiance } from "./photometry.js";

/** Lens size in metres per fixture (04 §5.5). `cross` = two crossed vertical planes. */
export const LENS_SHAPES = Object.freeze({
    strip: Object.freeze({ width: 1.3, height: 0.16, disk: false, cross: false }),
    highbay: Object.freeze({ width: 0.6, height: 0.6, disk: true, cross: false }),
    bulkhead: Object.freeze({ width: 0.18, height: 0.26, disk: false, cross: false }),
    beacon: Object.freeze({ width: 0.14, height: 0.14, disk: false, cross: true }),
    // Placeholder screen until the terminals of the dressing (D8) carry their own.
    console: Object.freeze({ width: 0.42, height: 0.26, disk: false, cross: false }),
    core: Object.freeze({ width: 1.2, height: 1.2, disk: true, cross: false }),
});

/** Linear grey of an unlit (dead or switched off) lens. */
export const DEAD_LENS = 0.012;
/** Ceiling lenses sit this far below the ceiling surface. */
export const LENS_CEILING_GAP = 0.03;
/** Wall lenses stand this far off their anchor, towards the room. */
export const LENS_WALL_OFFSET = 0.02;

const CEILING_FIXTURES = new Set(["strip", "highbay", "core"]);

export function lensShape(fixture) {
    return LENS_SHAPES[fixture] ?? LENS_SHAPES.bulkhead;
}

/** Emitting area of one lens in m² (a crossed beacon counts one plane). */
export function lensArea(fixture) {
    const shape = lensShape(fixture);
    return shape.disk ? Math.PI * (shape.width / 2) ** 2 : shape.width * shape.height;
}

let shared = null;

/**
 * Session-wide lens geometry and material (sharedVisual: disposeObject3D skips
 * them and the program stays alive between sectors).
 */
export function lensResources() {
    if (!shared) {
        const material = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            fog: false,
            toneMapped: true,
            side: THREE.DoubleSide,
        });
        material.name = "v7-fixture-lens";
        material.userData.sharedVisual = true;
        const plane = new THREE.PlaneGeometry(1, 1);
        plane.name = "v7-lens-plane";
        plane.userData.sharedVisual = true;
        const disk = new THREE.CircleGeometry(0.5, 24);
        disk.name = "v7-lens-disk";
        disk.userData.sharedVisual = true;
        shared = { material, plane, disk };
    }
    return shared;
}

function roomById(rooms) {
    const map = new Map();
    for (const room of rooms ?? []) {
        if (room && !map.has(room.id)) map.set(room.id, room);
    }
    return map;
}

function createInstanced(geometry, material, count, name) {
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.name = name;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    const colors = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3);
    colors.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = colors;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.layers.set(LAYERS.WORLD);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    return mesh;
}

const _position = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _matrix = new THREE.Matrix4();
const _quaternion = new THREE.Quaternion();
const _yaw = new THREE.Quaternion();
const _pitch = new THREE.Quaternion();
const _axisX = new THREE.Vector3(1, 0, 0);
const _axisY = new THREE.Vector3(0, 1, 0);
const _linear = { r: 0, g: 0, b: 0 };

export class FixtureLenses {
    /**
     * @param {object[]} anchors enriched anchors (fixture, direction, color, intensity, flicker, phase, dead, powerScale)
     * @param {object[]} rooms WorldData.rooms (ceilingY, bounds)
     * @param {{ material?: THREE.Material, plane?: THREE.BufferGeometry, disk?: THREE.BufferGeometry }} [options]
     */
    constructor(anchors, rooms, options = {}) {
        const resources = lensResources();
        const material = options.material ?? resources.material;
        this.anchors = Array.isArray(anchors) ? anchors : [];
        this.group = new THREE.Group();
        this.group.name = "fixture-lenses";
        const rooms_ = roomById(rooms);

        // Placements: one per lens instance (beacons have two).
        const placements = [];
        this.anchors.forEach((anchor, anchorIndex) => {
            const fixture = anchor.fixture ?? "bulkhead";
            const shape = lensShape(fixture);
            const room = rooms_.get(anchor.roomId) ?? null;
            const count = shape.cross ? 2 : 1;
            for (let k = 0; k < count; k += 1) placements.push({ anchorIndex, fixture, shape, room, k });
        });
        const planeCount = placements.filter((p) => !p.shape.disk).length;
        const diskCount = placements.length - planeCount;
        this.planeMesh = planeCount > 0
            ? createInstanced(options.plane ?? resources.plane, material, planeCount, "fixture-lenses-plane")
            : null;
        this.diskMesh = diskCount > 0
            ? createInstanced(options.disk ?? resources.disk, material, diskCount, "fixture-lenses-disk")
            : null;
        if (this.planeMesh) this.group.add(this.planeMesh);
        if (this.diskMesh) this.group.add(this.diskMesh);

        const instances = placements.length;
        this.instanceCount = instances;
        this._mesh = new Uint8Array(instances); // 0 plane, 1 disk
        this._index = new Int32Array(instances);
        this._anchor = new Int32Array(instances);
        this._base = new Float32Array(instances * 3);
        const animated = [];
        let planeIndex = 0;
        let diskIndex = 0;
        placements.forEach((placement, i) => {
            const anchor = this.anchors[placement.anchorIndex];
            const disk = placement.shape.disk;
            this._mesh[i] = disk ? 1 : 0;
            this._index[i] = disk ? diskIndex++ : planeIndex++;
            this._anchor[i] = placement.anchorIndex;
            this._placeInstance(i, anchor, placement);
            const radiance = lensRadiance(anchor.intensity ?? 0, lensArea(placement.fixture));
            hexToLinearRGB(anchor.color ?? 0xffffff, _linear);
            this._base[i * 3] = _linear.r * radiance;
            this._base[i * 3 + 1] = _linear.g * radiance;
            this._base[i * 3 + 2] = _linear.b * radiance;
            if (!anchor.dead && anchor.flicker && anchor.flicker !== "none") animated.push(i);
        });
        this._animated = Int32Array.from(animated);
        this.animatedCount = animated.length;
        if (this.planeMesh) this.planeMesh.instanceMatrix.needsUpdate = true;
        if (this.diskMesh) this.diskMesh.instanceMatrix.needsUpdate = true;
        this.refreshAll(0);
    }

    _placeInstance(i, anchor, { fixture, shape, room, k }) {
        const direction = anchor.direction ?? null;
        if (CEILING_FIXTURES.has(fixture) && anchor.kind !== "wall" && anchor.kind !== "console") {
            // Facing down, flush under the ceiling; strips run along the longer room axis.
            const ceilingY = Number.isFinite(room?.ceilingY) ? room.ceilingY : (anchor.y ?? 0) + 0.22;
            const y = anchor.kind === "spot" ? anchor.y : ceilingY - LENS_CEILING_GAP;
            _position.set(anchor.x, y, anchor.z);
            const bounds = room?.bounds;
            const alongZ = bounds ? bounds.maxZ - bounds.minZ > bounds.maxX - bounds.minX : false;
            _yaw.setFromAxisAngle(_axisY, alongZ ? Math.PI / 2 : 0);
            _pitch.setFromAxisAngle(_axisX, Math.PI / 2); // plane normal +Z → −Y
            _quaternion.copy(_yaw).multiply(_pitch);
        } else if (shape.cross) {
            // Beacon: two crossed vertical planes, visible from every side.
            _position.set(anchor.x, anchor.y, anchor.z);
            _quaternion.setFromAxisAngle(_axisY, k === 0 ? 0 : Math.PI / 2);
        } else {
            // Wall fixture or console: vertical, facing into the room.
            let nx = direction?.x ?? 0;
            let nz = direction?.z ?? 1;
            const length = Math.hypot(nx, nz);
            if (length > 1e-6) {
                nx /= length;
                nz /= length;
            } else {
                nx = 0;
                nz = 1;
            }
            _position.set(anchor.x + nx * LENS_WALL_OFFSET, anchor.y, anchor.z + nz * LENS_WALL_OFFSET);
            _quaternion.setFromAxisAngle(_axisY, Math.atan2(nx, nz));
        }
        _scale.set(shape.width, shape.height, 1);
        _matrix.compose(_position, _quaternion, _scale);
        this._meshOf(i).setMatrixAt(this._index[i], _matrix);
    }

    _meshOf(i) {
        return this._mesh[i] === 1 ? this.diskMesh : this.planeMesh;
    }

    _write(i, t) {
        const anchor = this.anchors[this._anchor[i]];
        const array = this._meshOf(i).instanceColor.array;
        const offset = this._index[i] * 3;
        if (!anchor || anchor.dead) {
            array[offset] = DEAD_LENS;
            array[offset + 1] = DEAD_LENS;
            array[offset + 2] = DEAD_LENS;
            return;
        }
        const flicker = anchor.flicker && anchor.flicker !== "none"
            ? flickerFactor(anchor.flicker, t, anchor.phase ?? 0)
            : 1;
        const factor = flicker * (anchor.powerScale ?? 1);
        const base = i * 3;
        array[offset] = Math.max(DEAD_LENS, this._base[base] * factor);
        array[offset + 1] = Math.max(DEAD_LENS, this._base[base + 1] * factor);
        array[offset + 2] = Math.max(DEAD_LENS, this._base[base + 2] * factor);
    }

    /** Rewrites every lens (initial state, room power changes). */
    refreshAll(t) {
        for (let i = 0; i < this.instanceCount; i += 1) this._write(i, t);
        if (this.planeMesh) this.planeMesh.instanceColor.needsUpdate = true;
        if (this.diskMesh) this.diskMesh.instanceColor.needsUpdate = true;
    }

    /** Per-frame update of the flickering lenses (same t as the light pool). */
    update(t) {
        const count = this.animatedCount;
        if (count === 0) return;
        let plane = false;
        let disk = false;
        for (let k = 0; k < count; k += 1) {
            const i = this._animated[k];
            this._write(i, t);
            if (this._mesh[i] === 1) disk = true;
            else plane = true;
        }
        if (plane) this.planeMesh.instanceColor.needsUpdate = true;
        if (disk) this.diskMesh.instanceColor.needsUpdate = true;
    }

    /** Current linear colour of lens instance `i` (tests and diagnostics). */
    colorOf(i, out = { r: 0, g: 0, b: 0 }) {
        const array = this._meshOf(i).instanceColor.array;
        const offset = this._index[i] * 3;
        out.r = array[offset];
        out.g = array[offset + 1];
        out.b = array[offset + 2];
        return out;
    }

    /** Index of the first lens instance of anchor `anchorIndex` (−1 when it has none). */
    instanceOfAnchor(anchorIndex) {
        for (let i = 0; i < this.instanceCount; i += 1) {
            if (this._anchor[i] === anchorIndex) return i;
        }
        return -1;
    }

    /** Removes the lenses; shared geometry and material stay for the session. */
    dispose() {
        this.group.removeFromParent();
        this.planeMesh?.dispose();
        this.diskMesh?.dispose();
    }
}

/**
 * Prewarm specimen (04 §16.2): a lens InstancedMesh with two instances, so the
 * lens program is compiled on the loading screen.
 */
export function createLensWarmupSpecimen() {
    const { material, plane } = lensResources();
    const mesh = createInstanced(plane, material, 2, "warmup-fixture-lenses");
    mesh.matrixAutoUpdate = true;
    for (let i = 0; i < 2; i += 1) {
        _matrix.makeTranslation(i * 0.3, 0, 0);
        mesh.setMatrixAt(i, _matrix);
        mesh.instanceColor.setXYZ(i, 2, 2, 2);
    }
    return mesh;
}
