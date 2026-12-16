// [D] Decals (04 §10.2): two InstancedMesh(PlaneGeometry(1, 1)) per session, one for
// multiply decals (scorch, holes, soot, blast, rust, grime, scuffs: dst × src, never
// lit, so they always sit on the lighting of the surface below) and one for lit
// decals (acid, oil, puddles, creature blood: MeshStandardMaterial). The atlas tile
// is an instance attribute (aUvOffset) read by a small patch (orion-decal-v1).
//
// Each mesh has a static region [0, staticCapacity) for decals placed with the
// sector (grime, rust, oil, puddles) and a dynamic ring after it (impacts) that
// overwrites its oldest decal. No allocation per decal; matrices are written in place.
import * as THREE from "three";
import { LAYERS } from "../layers.js";
import { DECAL_KINDS, tileOffset } from "./fx-atlas.js";
import { RingAllocator } from "./ring-allocator.js";

export const DECAL_PROGRAM_KEY = "orion-decal-v1";
export const DECAL_SURFACE_OFFSET = 0.01;

const UV_VERTEX = "#include <uv_vertex>";
const FOG_FRAGMENT = "#include <fog_fragment>";

/** Shader patch of both decal materials: tile offset per instance, multiply fog to white. */
export function patchDecalShader(shader, { multiply = false } = {}) {
    shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nattribute vec2 aUvOffset;")
        .replace(UV_VERTEX, `${UV_VERTEX}
#ifdef USE_MAP
    vMapUv = uv * 0.25 + aUvOffset;
#endif
#ifdef USE_EMISSIVEMAP
    vEmissiveMapUv = uv * 0.25 + aUvOffset;
#endif`);
    if (multiply && shader.fragmentShader.includes(FOG_FRAGMENT)) {
        // A multiply factor fades to "no change" (white) in the fog, not to the fog colour.
        shader.fragmentShader = shader.fragmentShader.replace(FOG_FRAGMENT, `#ifdef USE_FOG
    #ifdef FOG_EXP2
        float decalFog = 1.0 - exp(- fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
        float decalFog = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(1.0), decalFog);
#endif`);
    }
    return shader;
}

function patchMaterial(material, multiply) {
    material.onBeforeCompile = (shader) => patchDecalShader(shader, { multiply });
    const key = `${DECAL_PROGRAM_KEY}${multiply ? "-multiply" : "-lit"}`;
    material.customProgramCacheKey = () => key;
    material.userData.sharedVisual = true;
    return material;
}

/** Multiply decal material (04 §10.2): Basic + atlas, dst × src blending. */
export function createMultiplyDecalMaterial(atlas) {
    return patchMaterial(new THREE.MeshBasicMaterial({
        name: "orion-decal-multiply",
        map: atlas,
        transparent: true,
        blending: THREE.CustomBlending,
        blendEquation: THREE.AddEquation,
        blendSrc: THREE.DstColorFactor,
        blendDst: THREE.ZeroFactor,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
        toneMapped: false,
        fog: true,
    }), true);
}

/** Lit decal material (04 §10.2): Standard + albedo/alpha atlas, acid emission mask. */
export function createLitDecalMaterial(albedo, emissive) {
    return patchMaterial(new THREE.MeshStandardMaterial({
        name: "orion-decal-lit",
        map: albedo,
        emissiveMap: emissive,
        emissive: 0x6fbf3a,
        emissiveIntensity: 0.1,
        roughness: 0.1,
        metalness: 0,
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
    }), false);
}

const PLANE = new THREE.PlaneGeometry(1, 1);
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const _normal = new THREE.Vector3();
const _position = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _quaternion = new THREE.Quaternion();
const _spin = new THREE.Quaternion();
const _matrix = new THREE.Matrix4();
const ZERO_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);
const _offset = [0, 0];

function decalGeometry(capacity) {
    const geometry = new THREE.BufferGeometry();
    geometry.setIndex(PLANE.index);
    geometry.setAttribute("position", PLANE.attributes.position);
    geometry.setAttribute("normal", PLANE.attributes.normal);
    geometry.setAttribute("uv", PLANE.attributes.uv);
    const offsets = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 2), 2);
    offsets.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("aUvOffset", offsets);
    return geometry;
}

class DecalLayer {
    constructor(name, material, dynamicCapacity, staticCapacity, renderOrder) {
        this.dynamicCapacity = Math.max(1, Math.floor(dynamicCapacity));
        this.staticCapacity = Math.max(0, Math.floor(staticCapacity));
        const capacity = this.staticCapacity + this.dynamicCapacity;
        this.capacity = capacity;
        this.geometry = decalGeometry(capacity);
        this.mesh = new THREE.InstancedMesh(this.geometry, material, capacity);
        this.mesh.name = name;
        this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        for (let index = 0; index < capacity; index += 1) this.mesh.setMatrixAt(index, ZERO_MATRIX);
        this.mesh.count = 0;
        this.mesh.visible = false;
        this.mesh.frustumCulled = false;
        this.mesh.castShadow = false;
        this.mesh.receiveShadow = false;
        this.mesh.renderOrder = renderOrder;
        this.mesh.layers.set(LAYERS.VFX);
        this.ring = new RingAllocator(this.dynamicCapacity);
        this.staticCount = 0;
        this.highWater = 0; // highest dynamic slot used + 1
    }

    write(slot, matrix, tile) {
        this.mesh.setMatrixAt(slot, matrix);
        tileOffset(tile, _offset);
        const offsets = this.geometry.attributes.aUvOffset;
        offsets.array[slot * 2] = _offset[0];
        offsets.array[slot * 2 + 1] = _offset[1];
        offsets.needsUpdate = true;
        this.mesh.instanceMatrix.needsUpdate = true;
    }

    addDynamic(matrix, tile) {
        const index = this.ring.alloc();
        const slot = this.staticCapacity + index;
        this.write(slot, matrix, tile);
        if (index + 1 > this.highWater) this.highWater = index + 1;
        this._refreshCount();
        return slot;
    }

    addStatic(matrix, tile) {
        if (this.staticCount >= this.staticCapacity) return -1;
        const slot = this.staticCount;
        this.staticCount += 1;
        this.write(slot, matrix, tile);
        this._refreshCount();
        return slot;
    }

    _refreshCount() {
        this.mesh.count = this.highWater > 0 ? this.staticCapacity + this.highWater : this.staticCount;
        this.mesh.visible = this.mesh.count > 0;
    }

    clear(dynamicOnly) {
        const from = dynamicOnly ? this.staticCapacity : 0;
        for (let slot = from; slot < this.capacity; slot += 1) this.mesh.setMatrixAt(slot, ZERO_MATRIX);
        this.mesh.instanceMatrix.needsUpdate = true;
        this.ring.clear();
        this.highWater = 0;
        if (!dynamicOnly) this.staticCount = 0;
        this._refreshCount();
    }

    get live() {
        return this.staticCount + this.ring.count;
    }
}

/** Multiply atlas tiles of the contact shadows (fx-atlas.js generateDecalMultiplyAtlas). */
export const CONTACT_TILES = Object.freeze({ box: 14, blob: 15 });

/**
 * Contact shadows (round 2 of the realism review): one instanced layer of soft multiply
 * quads on the floor under the props (static region, written once per sector) and under the
 * creatures (dynamic region, rewritten every frame). The ceiling fixtures cast no shadows,
 * so without them every prop and creature looked pasted onto the floor. Same material,
 * geometry layout and program as the multiply decals: one draw call, no light, no
 * allocation after construction.
 */
export class ContactShadows {
    /**
     * @param {{ staticCapacity: number, dynamicCapacity: number, material: THREE.Material, lift?: number }} options
     */
    constructor(options) {
        this.staticCapacity = Math.max(0, Math.floor(options.staticCapacity ?? 0));
        this.dynamicCapacity = Math.max(0, Math.floor(options.dynamicCapacity ?? 0));
        this.capacity = Math.max(1, this.staticCapacity + this.dynamicCapacity);
        this.lift = options.lift ?? 0.012;
        this.geometry = decalGeometry(this.capacity);
        this.mesh = new THREE.InstancedMesh(this.geometry, options.material, this.capacity);
        this.mesh.name = "fx-contact-shadows";
        this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        for (let index = 0; index < this.capacity; index += 1) this.mesh.setMatrixAt(index, ZERO_MATRIX);
        this.mesh.count = 0;
        this.mesh.visible = false;
        this.mesh.frustumCulled = false;
        this.mesh.castShadow = false;
        this.mesh.receiveShadow = false;
        this.mesh.renderOrder = 19;
        this.mesh.layers.set(LAYERS.VFX);
        this.staticCount = 0;
        this.dynamicCount = 0;
        this._cursor = 0;
    }

    _write(slot, x, y, z, sizeX, sizeZ, tile) {
        // The quad lies on the floor: its normal (local +Z) turned up.
        _quaternion.setFromUnitVectors(Z_AXIS, _normal.set(0, 1, 0));
        _position.set(x, y + this.lift, z);
        _scale.set(sizeX, sizeZ, 1);
        _matrix.compose(_position, _quaternion, _scale);
        this.mesh.setMatrixAt(slot, _matrix);
        tileOffset(tile, _offset);
        const offsets = this.geometry.attributes.aUvOffset;
        offsets.array[slot * 2] = _offset[0];
        offsets.array[slot * 2 + 1] = _offset[1];
    }

    _refresh() {
        this.mesh.count = this.dynamicCount > 0 ? this.staticCapacity + this.dynamicCount : this.staticCount;
        this.mesh.visible = this.mesh.count > 0;
        this.mesh.instanceMatrix.needsUpdate = true;
    }

    /** Removes every shadow (sector end). */
    clear() {
        for (let slot = 0; slot < this.capacity; slot += 1) this.mesh.setMatrixAt(slot, ZERO_MATRIX);
        this.staticCount = 0;
        this.dynamicCount = 0;
        this._cursor = 0;
        this.geometry.attributes.aUvOffset.needsUpdate = true;
        this._refresh();
    }

    /**
     * Static shadow under a box footprint (world AABB centre and size in metres).
     * @returns {boolean} false when the static region is full
     */
    addBox(cx, cz, width, depth, floorY = 0) {
        if (this.staticCount >= this.staticCapacity) return false;
        const margin = Math.min(0.6, Math.max(0.25, 0.25 * Math.min(width, depth)));
        this._write(this.staticCount, cx, floorY, cz, width + 2 * margin, depth + 2 * margin, CONTACT_TILES.box);
        this.staticCount += 1;
        this.geometry.attributes.aUvOffset.needsUpdate = true;
        this._refresh();
        return true;
    }

    /** Starts the dynamic shadows of a frame. */
    beginDynamic() {
        this._cursor = 0;
    }

    /** One round shadow of this frame (ignored when the dynamic region is full). */
    pushBlob(x, z, diameter, floorY = 0) {
        if (this._cursor >= this.dynamicCapacity) return false;
        this._write(this.staticCapacity + this._cursor, x, floorY, z, diameter, diameter, CONTACT_TILES.blob);
        this._cursor += 1;
        return true;
    }

    /** Ends the frame: hides the slots that are no longer used and uploads when anything changed. */
    endDynamic() {
        const previous = this.dynamicCount;
        for (let index = this._cursor; index < previous; index += 1) {
            this.mesh.setMatrixAt(this.staticCapacity + index, ZERO_MATRIX);
        }
        this.dynamicCount = this._cursor;
        if (this._cursor > 0 || previous > 0) {
            this.geometry.attributes.aUvOffset.needsUpdate = true;
            this._refresh();
        }
    }

    getStats() {
        return { static: this.staticCount, dynamic: this.dynamicCount, capacity: { static: this.staticCapacity, dynamic: this.dynamicCapacity } };
    }

    dispose() {
        this.mesh.removeFromParent();
        this.geometry.dispose();
        this.mesh.dispose();
    }
}

/** Reusable decal spawn record (fill, pass to add(); never keep the reference). */
export function createDecalSpawn() {
    return { kind: "pulseScorch", x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, size: 0.14, rotation: 0, variant: 0, static: false };
}

export class DecalSystem {
    /**
     * @param {{ dynamicCapacity: number, staticCapacity: number, atlasMultiply: THREE.Texture|null,
     *           atlasLit: THREE.Texture|null, atlasLitEmissive?: THREE.Texture|null,
     *           multiplyMaterial?: THREE.Material, litMaterial?: THREE.Material,
     *           onActivate?: () => void }} options
     */
    constructor(options) {
        this.onActivate = options.onActivate ?? null;
        this.multiplyMaterial = options.multiplyMaterial ?? createMultiplyDecalMaterial(options.atlasMultiply ?? null);
        this.litMaterial = options.litMaterial ?? createLitDecalMaterial(options.atlasLit ?? null, options.atlasLitEmissive ?? null);
        this.multiply = new DecalLayer("fx-decals-multiply", this.multiplyMaterial, options.dynamicCapacity, options.staticCapacity, 20);
        this.lit = new DecalLayer("fx-decals-lit", this.litMaterial, options.dynamicCapacity, options.staticCapacity, 21);
        this.group = new THREE.Group();
        this.group.name = "fx-decals";
        this.group.add(this.multiply.mesh, this.lit.mesh);
        this.added = 0;
        this.skipped = 0;
    }

    /**
     * Adds a decal (04 §10.2): oriented to the normal, spun by `rotation` around it and
     * lifted DECAL_SURFACE_OFFSET along it. Dynamic decals overwrite the oldest one when
     * the ring is full; static ones fill their own region (−1 when it is full).
     * @param {{ kind: string, x: number, y: number, z: number, nx: number, ny: number, nz: number,
     *           size: number, rotation?: number, variant?: number, static?: boolean }} d
     * @returns {number} instance slot, -1 when skipped
     */
    add(d) {
        const kind = DECAL_KINDS[d.kind];
        if (!kind || !(d.size > 0)) {
            this.skipped += 1;
            return -1;
        }
        const layer = kind.atlas === "lit" ? this.lit : this.multiply;
        _normal.set(d.nx, d.ny, d.nz);
        if (_normal.lengthSq() < 1e-8) _normal.set(0, 1, 0);
        _normal.normalize();
        _quaternion.setFromUnitVectors(Z_AXIS, _normal);
        _spin.setFromAxisAngle(Z_AXIS, d.rotation ?? 0);
        _quaternion.multiply(_spin);
        _position.set(d.x, d.y, d.z).addScaledVector(_normal, DECAL_SURFACE_OFFSET);
        _scale.set(d.size, d.size, 1);
        _matrix.compose(_position, _quaternion, _scale);
        const tiles = kind.tiles;
        const variant = Math.abs(Math.floor(d.variant ?? 0)) % tiles.length;
        const wasVisible = layer.mesh.visible;
        const slot = d.static ? layer.addStatic(_matrix, tiles[variant]) : layer.addDynamic(_matrix, tiles[variant]);
        if (slot < 0) {
            this.skipped += 1;
            return -1;
        }
        this.added += 1;
        if (!wasVisible && layer.mesh.visible) this.onActivate?.();
        return slot;
    }

    /** Removes the dynamic decals (and with dynamicOnly false also the static ones). */
    clear(dynamicOnly = false) {
        this.multiply.clear(dynamicOnly);
        this.lit.clear(dynamicOnly);
    }

    /** Live decals (both layers, static and dynamic). */
    get count() {
        return this.multiply.live + this.lit.live;
    }

    /** Prewarm specimens (one instance per layer, same material and attributes). */
    createWarmupSpecimen() {
        const group = new THREE.Group();
        group.name = "fx-decal-specimens";
        [this.multiplyMaterial, this.litMaterial].forEach((material, index) => {
            const mesh = new THREE.InstancedMesh(decalGeometry(1), material, 1);
            mesh.setMatrixAt(0, _matrix.makeTranslation(index * 0.3, 0, 0));
            mesh.frustumCulled = false;
            mesh.layers.set(LAYERS.VFX);
            mesh.name = `fx-decal-specimen-${index ? "lit" : "multiply"}`;
            group.add(mesh);
        });
        return group;
    }

    getStats() {
        return {
            count: this.count,
            multiply: this.multiply.live,
            lit: this.lit.live,
            static: this.multiply.staticCount + this.lit.staticCount,
            evictions: this.multiply.ring.evictions + this.lit.ring.evictions,
            added: this.added,
            skipped: this.skipped,
            capacity: { dynamic: this.multiply.dynamicCapacity, static: this.multiply.staticCapacity },
        };
    }

    dispose() {
        this.group.removeFromParent();
        this.multiply.geometry.dispose();
        this.lit.geometry.dispose();
    }
}
