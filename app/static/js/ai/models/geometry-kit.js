// [C] Procedural geometry kit for the creature models (doc 03, 13.1). Everything is
// built from primitives at runtime, nothing is downloaded. Every function returns an
// indexed THREE.BufferGeometry with `position`, `normal` and `uv`; paint() adds the
// `color` attribute (vertex colours) and mergeSkinned() the `skinIndex`/`skinWeight`
// pair. Deterministic: the only "randomness" is a coordinate hash with a seed.
import * as THREE from "three";

const TWO_PI = Math.PI * 2;

// ------------------------------------------------------------------ noise

/** Integer hash of a lattice point → [-1, 1] (deterministic, seedable). */
export function hashLattice(ix, iy, iz, seed = 0) {
    let h = Math.imul(ix | 0, 0x8da6b343) ^ Math.imul(iy | 0, 0xd8163841) ^ Math.imul(iz | 0, 0xcb1ab31f) ^ Math.imul(seed | 0, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
    h ^= h >>> 15;
    return ((h >>> 0) / 4294967295) * 2 - 1;
}

/** Hash of a point quantised to 0.1 mm (seam vertices of a lathe get the same value). */
export function hash3(x, y, z, seed = 0) {
    return hashLattice(Math.round(x * 1e4), Math.round(y * 1e4), Math.round(z * 1e4), seed);
}

function fade(t) {
    return t * t * (3 - 2 * t);
}

/** Smooth 3D value noise in [-1, 1] (trilinear with smoothstep weights). */
export function valueNoise3(x, y, z, seed = 0) {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const iz = Math.floor(z);
    const fx = fade(x - ix);
    const fy = fade(y - iy);
    const fz = fade(z - iz);
    let result = 0;
    for (let dz = 0; dz <= 1; dz += 1) {
        const wz = dz ? fz : 1 - fz;
        for (let dy = 0; dy <= 1; dy += 1) {
            const wy = dy ? fy : 1 - fy;
            for (let dx = 0; dx <= 1; dx += 1) {
                const wx = dx ? fx : 1 - fx;
                result += wx * wy * wz * hashLattice(ix + dx, iy + dy, iz + dz, seed);
            }
        }
    }
    return result;
}

/** Two octaves of value noise (organic mottling), [-1, 1]. */
export function fbm3(x, y, z, seed = 0) {
    return valueNoise3(x, y, z, seed) * 0.66 + valueNoise3(x * 2.13, y * 2.13, z * 2.13, seed + 17) * 0.34;
}

// ------------------------------------------------------------------ primitives

function profilePoints(samples) {
    return samples.map(([r, y]) => new THREE.Vector2(Math.max(0, r), y));
}

/** LatheGeometry around +Y with a cleaned attribute set. */
function lathe(samples, radial) {
    const geometry = new THREE.LatheGeometry(profilePoints(samples), Math.max(3, radial));
    return finalize(geometry);
}

/** Keeps position, normal, uv (drops anything else) and makes sure the geometry is indexed. */
export function finalize(geometry) {
    Object.keys(geometry.attributes).forEach((name) => {
        if (name !== "position" && name !== "normal" && name !== "uv") geometry.deleteAttribute(name);
    });
    if (!geometry.index) {
        const count = geometry.attributes.position.count;
        const index = new (count > 65535 ? Uint32Array : Uint16Array)(count);
        for (let i = 0; i < count; i += 1) index[i] = i;
        geometry.setIndex(new THREE.BufferAttribute(index, 1));
    }
    if (!geometry.attributes.normal) geometry.computeVertexNormals();
    if (!geometry.attributes.uv) {
        geometry.setAttribute("uv", new THREE.Float32BufferAttribute(new Float32Array(geometry.attributes.position.count * 2), 2));
    }
    geometry.clearGroups();
    return geometry;
}

/**
 * Muscled limb along +Y (pivot at the root): radius lerps r0 → r1 with a bulge
 * `bulge` (relative) around `bulgeAt` (0–1 of the length); both ends are capped.
 */
export function taperedLimb({ length, r0, r1, bulge = 0.15, bulgeAt = 0.3, radial = 8, rings = 6, flutes = 0, fluteDepth = 0.14, collar = 0 }) {
    const samples = [[0, 0], [r0 * 0.72, length * 0.015]];
    const count = Math.max(2, rings);
    for (let i = 0; i <= count; i += 1) {
        const t = 0.04 + (0.92 * i) / count;
        const base = r0 + (r1 - r0) * t;
        const g = Math.exp(-(((t - bulgeAt) / 0.24) ** 2));
        // collar: a flared rim just below the far joint (the segment overlaps the next one)
        const rim = collar > 0 ? collar * Math.exp(-(((t - 0.9) / 0.06) ** 2)) : 0;
        samples.push([base * (1 + bulge * g + rim), length * t]);
    }
    samples.push([r1 * 0.62, length * 0.985], [0, length]);
    const geometry = lathe(samples, radial);
    if (flutes > 0 && fluteDepth > 0) fluteLathe(geometry, flutes, fluteDepth);
    return geometry;
}

/**
 * Longitudinal ridges on a lathe around +Y (VIS-3: arthropod segments instead of smooth
 * capsules): the radius of every vertex scales by 1 + depth × cos(flutes × θ), so a
 * 6-sided limb with 3 flutes gets three sharp keels and three grooves. No extra vertices;
 * the seam duplicates (θ = 0 and 2π) move identically.
 */
export function fluteLathe(geometry, flutes, depth) {
    const position = geometry.attributes.position;
    for (let i = 0; i < position.count; i += 1) {
        const x = position.getX(i);
        const z = position.getZ(i);
        const r = Math.sqrt(x * x + z * z);
        if (r < 1e-9) continue;
        // the lathe's own angle (x = r sin φ, z = r cos φ): its vertex columns sit on the
        // crests and grooves when the radial count is a multiple of 2 × flutes
        const k = 1 + depth * Math.cos(flutes * Math.atan2(x, z));
        position.setX(i, x * k);
        position.setZ(i, z * k);
    }
    smoothNormals(geometry);
    return geometry;
}

/**
 * Chitin carapace around +Z (doc 03, 13.1): lathe of a radius profile along z from
 * −length/2 (back) to +length/2 (front). The upper half is flattened to `height × top`,
 * the belly to `height × (1 − top)`. Dorsal ridge: vertices with |x| < 0.15 w rise by
 * `ridge`. Plates: a stepped profile, each plate overhangs the next one by 16 %.
 * Keels (VIS-3): two lateral ridges along the back (at ±keelAngle from the top) raise the
 * shell by `keel` of its local radius, so a segment reads as an angular armour plate and
 * not as a smooth capsule; no extra vertices. keel = 0 keeps the plain lathe.
 * profile(t) (t 0 = back, 1 = front) overrides the default egg shape (0–1 of width/2).
 */
export function carapace({
    length,
    width,
    height,
    ridge = 0,
    plates = 0,
    radial = 14,
    rings = 12,
    top = 0.62,
    taperFront = 0.5,
    taperBack = 0.5,
    profile = null,
    keel = CARAPACE_KEEL.amount,
    keelAngle = CARAPACE_KEEL.angle,
    keelWidth = CARAPACE_KEEL.width,
}) {
    const half = width / 2;
    const shape = profile ?? ((t) => {
        // egg: blunt where the taper is small, pointed where it is large
        const front = Math.sin(Math.min(1, (1 - t) * 2) * Math.PI / 2) ** (0.35 + taperFront);
        const back = Math.sin(Math.min(1, t * 2) * Math.PI / 2) ** (0.35 + taperBack);
        return Math.min(front, back);
    });
    const samples = [];
    const plateCount = Math.max(0, plates | 0);
    const ringCount = Math.max(4, rings);
    if (plateCount > 0) {
        const per = Math.max(2, Math.round(ringCount / plateCount));
        for (let p = 0; p < plateCount; p += 1) {
            for (let k = 0; k <= per; k += 1) {
                const t = (p + k / per) / plateCount;
                const tc = Math.min(0.999, Math.max(0.001, t));
                const step = (1 - PLATE_OVERHANG) + PLATE_OVERHANG * (k / per);
                samples.push([half * shape(tc) * step, -length / 2 + length * t]);
            }
        }
    } else {
        for (let i = 0; i <= ringCount; i += 1) {
            const t = i / ringCount;
            samples.push([half * shape(Math.min(0.999, Math.max(0.001, t))), -length / 2 + length * t]);
        }
    }
    samples[0][0] = 0;
    samples[samples.length - 1][0] = 0;
    const geometry = lathe(samples, radial);
    geometry.rotateX(Math.PI / 2); // lathe axis +Y → +Z (back at −z)
    const position = geometry.attributes.position;
    const topScale = (height * top) / Math.max(1e-6, half);
    const bellyScale = (height * (1 - top)) / Math.max(1e-6, half);
    const ridgeHalf = 0.15 * width;
    for (let i = 0; i < position.count; i += 1) {
        const x = position.getX(i);
        let y = position.getY(i);
        const z = position.getZ(i);
        if (y > 0) {
            y *= topScale;
            if (ridge > 0 && Math.abs(x) < ridgeHalf) {
                const t = (z + length / 2) / length;
                y += ridge * (1 - Math.abs(x) / ridgeHalf) * shape(Math.min(0.999, Math.max(0.001, t)));
            }
        } else {
            y *= bellyScale;
        }
        if (keel > 0 && y > 0) {
            // angle from the dorsal line (0) to the flank (π/2), in the flattened cross-section
            const phi = Math.atan2(Math.abs(x), y);
            const d = (phi - keelAngle) / keelWidth;
            const bump = keel * Math.exp(-d * d);
            position.setX(i, x * (1 + bump));
            y *= 1 + bump;
        }
        position.setY(i, y);
    }
    smoothNormals(geometry);
    return geometry;
}

/** Overhang of a carapace plate over the next one (share of the local radius). */
export const PLATE_OVERHANG = 0.16;

/** Lateral keels of a carapace (VIS-3): height (share of the radius), angle from the top, width (rad). */
export const CARAPACE_KEEL = Object.freeze({ amount: 0.085, angle: 0.92, width: 0.2 });

/** Ellipsoid (sphere scaled to radii rx, ry, rz). */
export function ellipsoid({ rx, ry = rx, rz = rx, radial = 12, rings = 8 }) {
    const geometry = finalize(new THREE.SphereGeometry(1, Math.max(4, radial), Math.max(3, rings)));
    geometry.scale(rx, ry, rz);
    smoothNormals(geometry);
    return geometry;
}

/**
 * Spike along +Y (cone with a slightly convex profile). `curve` bends the tip
 * towards +Z (hooks, claws, mandibles): z += curve × (y / length)².
 */
export function spike({ length, radius, radial = 5, curve = 0, rings = 3 }) {
    const samples = [[0, 0], [radius, length * 0.02]];
    const count = Math.max(1, rings);
    for (let i = 1; i <= count; i += 1) {
        const t = i / (count + 1);
        samples.push([radius * (1 - t) ** 0.8, length * t]);
    }
    samples.push([0, length]);
    const geometry = lathe(samples, radial);
    if (curve) {
        const position = geometry.attributes.position;
        for (let i = 0; i < position.count; i += 1) {
            const t = position.getY(i) / length;
            position.setZ(i, position.getZ(i) + curve * t * t);
        }
        smoothNormals(geometry);
    }
    return geometry;
}

/**
 * Frill / fan (doc 03, 13.1): `rays` thin cones spread over `spread` radians in the
 * YZ plane around +Y, plus a membrane strip between neighbouring rays.
 */
export function frill({ rays, length, spread, radius = 0.015, radial = 4, membrane = 0.55 }) {
    const parts = [];
    const tips = [];
    for (let i = 0; i < rays; i += 1) {
        const a = rays === 1 ? 0 : -spread / 2 + (spread * i) / (rays - 1);
        const ray = spike({ length, radius, radial, rings: 2 });
        ray.rotateX(a);
        parts.push(ray);
        tips.push([0, Math.cos(a) * length * membrane, Math.sin(a) * length * membrane]);
    }
    if (membrane > 0 && rays > 1) {
        const positions = [];
        for (let i = 0; i + 1 < tips.length; i += 1) {
            const a = tips[i];
            const b = tips[i + 1];
            // two-sided triangle fan from the root
            positions.push(0, 0, 0, ...a, ...b, 0, 0, 0, ...b, ...a);
        }
        const web = new THREE.BufferGeometry();
        web.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
        web.computeVertexNormals();
        parts.push(finalize(web));
    }
    return mergePlain(parts);
}

/**
 * Ringed tube along +Z from 0 to length (eel body, queen abdomen): radius
 * radiusFn(t) × (1 + 0.08 × max(0, sin(2π z / ringEvery))), capped ends.
 */
export function ringedTube({ length, radiusFn, ringEvery = 0.2, radial = 10, segments = 24, ringAmount = 0.08 }) {
    const samples = [[0, 0]];
    const count = Math.max(4, segments);
    for (let i = 0; i <= count; i += 1) {
        const t = 0.01 + (0.98 * i) / count;
        const z = length * t;
        const ring = 1 + ringAmount * Math.max(0, Math.sin((TWO_PI * z) / Math.max(1e-3, ringEvery)));
        samples.push([radiusFn(t) * ring, z]);
    }
    samples.push([0, length]);
    const geometry = lathe(samples, radial);
    geometry.rotateX(Math.PI / 2);
    smoothNormals(geometry);
    return geometry;
}

// ------------------------------------------------------------------ modifiers

/**
 * Smooth vertex normals that ignore seams: face normals (area weighted) are summed
 * per position (quantised to 0.1 mm), so the duplicated seam and pole vertices of a
 * lathe share one normal and no hard line shows up after a deformation.
 */
export function smoothNormals(geometry) {
    const position = geometry.attributes.position;
    const count = position.count;
    const keyOf = new Int32Array(count);
    const groups = new Map();
    let groupCount = 0;
    for (let i = 0; i < count; i += 1) {
        const key = `${Math.round(position.getX(i) * 1e4)}|${Math.round(position.getY(i) * 1e4)}|${Math.round(position.getZ(i) * 1e4)}`;
        let group = groups.get(key);
        if (group === undefined) {
            group = groupCount;
            groupCount += 1;
            groups.set(key, group);
        }
        keyOf[i] = group;
    }
    const sums = new Float64Array(groupCount * 3);
    const index = geometry.index;
    const triangles = index ? index.count / 3 : count / 3;
    for (let t = 0; t < triangles; t += 1) {
        const a = index ? index.getX(3 * t) : 3 * t;
        const b = index ? index.getX(3 * t + 1) : 3 * t + 1;
        const c = index ? index.getX(3 * t + 2) : 3 * t + 2;
        const ax = position.getX(a);
        const ay = position.getY(a);
        const az = position.getZ(a);
        const e1x = position.getX(b) - ax;
        const e1y = position.getY(b) - ay;
        const e1z = position.getZ(b) - az;
        const e2x = position.getX(c) - ax;
        const e2y = position.getY(c) - ay;
        const e2z = position.getZ(c) - az;
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        for (const v of [a, b, c]) {
            const g = 3 * keyOf[v];
            sums[g] += nx;
            sums[g + 1] += ny;
            sums[g + 2] += nz;
        }
    }
    const normals = new Float32Array(count * 3);
    for (let i = 0; i < count; i += 1) {
        const g = 3 * keyOf[i];
        const length = Math.hypot(sums[g], sums[g + 1], sums[g + 2]) || 1;
        normals[3 * i] = sums[g] / length;
        normals[3 * i + 1] = sums[g + 1] / length;
        normals[3 * i + 2] = sums[g + 2] / length;
    }
    geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    return geometry;
}

/**
 * Organic irregularity (doc 03, 13.1): every vertex moves along its normal by
 * amplitude × noise(position × frequency). Seam duplicates move identically.
 */
export function noiseDisplace(geometry, amplitude, seed = 1, frequency = 7) {
    if (!(amplitude > 0)) return geometry;
    const position = geometry.attributes.position;
    const normal = geometry.attributes.normal;
    for (let i = 0; i < position.count; i += 1) {
        const x = position.getX(i);
        const y = position.getY(i);
        const z = position.getZ(i);
        const n = fbm3(x * frequency, y * frequency, z * frequency, seed) * amplitude;
        position.setXYZ(i, x + normal.getX(i) * n, y + normal.getY(i) * n, z + normal.getZ(i) * n);
    }
    smoothNormals(geometry);
    return geometry;
}

const _matrix = new THREE.Matrix4();
const _euler = new THREE.Euler();
const _quat = new THREE.Quaternion();
const _pos = new THREE.Vector3();
const _scale = new THREE.Vector3();

/**
 * Places a part: scale (number or [x, y, z]), then rotation [x, y, z] (XYZ Euler),
 * then translation `at`. Mirroring (a negative scale) flips the triangle winding back.
 */
export function place(geometry, { at = [0, 0, 0], rotation = [0, 0, 0], scale = 1 } = {}) {
    const sx = Array.isArray(scale) ? scale[0] : scale;
    const sy = Array.isArray(scale) ? scale[1] : scale;
    const sz = Array.isArray(scale) ? scale[2] : scale;
    _euler.set(rotation[0], rotation[1], rotation[2], "XYZ");
    _quat.setFromEuler(_euler);
    _matrix.compose(_pos.set(at[0], at[1], at[2]), _quat, _scale.set(sx, sy, sz));
    geometry.applyMatrix4(_matrix);
    if (sx * sy * sz < 0 && geometry.index) {
        const index = geometry.index;
        for (let i = 0; i < index.count; i += 3) {
            const b = index.getX(i + 1);
            index.setX(i + 1, index.getX(i + 2));
            index.setX(i + 2, b);
        }
        index.needsUpdate = true;
        smoothNormals(geometry);
    }
    return geometry;
}

/** Tapered limb from point a to point b (arrays), radius r0 at a and r1 at b. */
export function limbBetween(a, b, { r0, r1, bulge = 0.12, bulgeAt = 0.3, radial = 7, rings = 5, flutes = 0, fluteDepth = 0.14, collar = 0 }) {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const geometry = taperedLimb({ length, r0, r1, bulge, bulgeAt, radial, rings, flutes, fluteDepth, collar });
    alignBetween(geometry, a, b);
    return geometry;
}

const _color = { r: 1, g: 1, b: 1 };

/**
 * Vertex colours: fn(x, y, z, nx, ny, nz, out {r, g, b}) writes the colour of each
 * vertex (positions as they are now, e.g. after placing the part in body space).
 */
export function paint(geometry, fn) {
    const position = geometry.attributes.position;
    const normal = geometry.attributes.normal;
    const colors = new Float32Array(position.count * 3);
    for (let i = 0; i < position.count; i += 1) {
        _color.r = 1;
        _color.g = 1;
        _color.b = 1;
        fn(position.getX(i), position.getY(i), position.getZ(i), normal.getX(i), normal.getY(i), normal.getZ(i), _color);
        colors[3 * i] = _color.r;
        colors[3 * i + 1] = _color.g;
        colors[3 * i + 2] = _color.b;
    }
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    return geometry;
}

/**
 * Box-projected UVs in metres × scale (the organic textures tile per metre, doc 04
 * §12): the dominant normal axis picks the projection plane.
 */
export function boxUv(geometry, scale = 1) {
    const position = geometry.attributes.position;
    const normal = geometry.attributes.normal;
    const uv = new Float32Array(position.count * 2);
    for (let i = 0; i < position.count; i += 1) {
        const ax = Math.abs(normal.getX(i));
        const ay = Math.abs(normal.getY(i));
        const az = Math.abs(normal.getZ(i));
        let u;
        let v;
        if (ax >= ay && ax >= az) {
            u = position.getZ(i);
            v = position.getY(i);
        } else if (ay >= az) {
            u = position.getX(i);
            v = position.getZ(i);
        } else {
            u = position.getX(i);
            v = position.getY(i);
        }
        uv[2 * i] = u * scale;
        uv[2 * i + 1] = v * scale;
    }
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
    return geometry;
}

const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _dir = new THREE.Vector3();

/**
 * Rotates a +Y-aligned part to point from `from` to `to` (arrays or {x, y, z})
 * and moves its root to `from`. Returns the length of the segment.
 */
export function alignBetween(geometry, from, to) {
    const fx = from[0] ?? from.x;
    const fy = from[1] ?? from.y;
    const fz = from[2] ?? from.z;
    _dir.set((to[0] ?? to.x) - fx, (to[1] ?? to.y) - fy, (to[2] ?? to.z) - fz);
    const length = _dir.length();
    if (length > 1e-9) {
        _q.setFromUnitVectors(_up, _dir.multiplyScalar(1 / length));
        geometry.applyQuaternion(_q);
    }
    geometry.translate(fx, fy, fz);
    return length;
}

/** Rotates a +Y-aligned part to the direction `dir` (array) and moves it to `at`. */
export function alignTo(geometry, dir, at) {
    _dir.set(dir[0], dir[1], dir[2]).normalize();
    _q.setFromUnitVectors(_up, _dir);
    geometry.applyQuaternion(_q);
    geometry.translate(at[0], at[1], at[2]);
    return geometry;
}

export function vertexCount(geometry) {
    return geometry?.attributes?.position?.count ?? 0;
}

// ------------------------------------------------------------------ merging

/** Merges plain parts (position, normal, uv) into one indexed geometry. */
export function mergePlain(parts) {
    return mergeInternal(parts.map((geometry) => ({ geometry, bone: 0 })), false);
}

/**
 * Merges parts into one skinned geometry (doc 03, 13.1): rigid parts get
 * skinIndex = [bone, 0, 0, 0], skinWeight = [1, 0, 0, 0]; a part with
 * weightsFn(x, y, z, out) writes two bones and their weights (out = [i0, i1, w0, w1])
 * for smooth chains (tails, abdomen). Every part must have position, normal, uv;
 * `color` is taken when present (white otherwise).
 */
export function mergeSkinned(parts) {
    return mergeInternal(parts, true);
}

function mergeInternal(parts, skinned) {
    let vertices = 0;
    let indices = 0;
    parts.forEach(({ geometry }) => {
        vertices += geometry.attributes.position.count;
        indices += geometry.index ? geometry.index.count : geometry.attributes.position.count;
    });
    const position = new Float32Array(vertices * 3);
    const normal = new Float32Array(vertices * 3);
    const uv = new Float32Array(vertices * 2);
    const color = new Float32Array(vertices * 3);
    const skinIndex = skinned ? new Uint16Array(vertices * 4) : null;
    const skinWeight = skinned ? new Float32Array(vertices * 4) : null;
    const index = new (vertices > 65535 ? Uint32Array : Uint16Array)(indices);
    const weightOut = [0, 0, 1, 0];
    let vOffset = 0;
    let iOffset = 0;
    parts.forEach(({ geometry, bone = 0, weightsFn = null }) => {
        const p = geometry.attributes.position;
        const n = geometry.attributes.normal;
        const t = geometry.attributes.uv;
        const c = geometry.attributes.color;
        for (let i = 0; i < p.count; i += 1) {
            const v = vOffset + i;
            position[3 * v] = p.getX(i);
            position[3 * v + 1] = p.getY(i);
            position[3 * v + 2] = p.getZ(i);
            normal[3 * v] = n.getX(i);
            normal[3 * v + 1] = n.getY(i);
            normal[3 * v + 2] = n.getZ(i);
            uv[2 * v] = t ? t.getX(i) : 0;
            uv[2 * v + 1] = t ? t.getY(i) : 0;
            color[3 * v] = c ? c.getX(i) : 1;
            color[3 * v + 1] = c ? c.getY(i) : 1;
            color[3 * v + 2] = c ? c.getZ(i) : 1;
            if (skinned) {
                if (weightsFn) {
                    weightOut[0] = bone;
                    weightOut[1] = bone;
                    weightOut[2] = 1;
                    weightOut[3] = 0;
                    weightsFn(p.getX(i), p.getY(i), p.getZ(i), weightOut);
                    skinIndex[4 * v] = weightOut[0];
                    skinIndex[4 * v + 1] = weightOut[1];
                    skinWeight[4 * v] = weightOut[2];
                    skinWeight[4 * v + 1] = weightOut[3];
                } else {
                    skinIndex[4 * v] = bone;
                    skinWeight[4 * v] = 1;
                }
            }
        }
        if (geometry.index) {
            const source = geometry.index;
            for (let i = 0; i < source.count; i += 1) index[iOffset + i] = source.getX(i) + vOffset;
            iOffset += source.count;
        } else {
            for (let i = 0; i < p.count; i += 1) index[iOffset + i] = vOffset + i;
            iOffset += p.count;
        }
        vOffset += p.count;
    });
    const merged = new THREE.BufferGeometry();
    merged.setAttribute("position", new THREE.BufferAttribute(position, 3));
    merged.setAttribute("normal", new THREE.BufferAttribute(normal, 3));
    merged.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    // Painted parts keep their vertex colours (the shell materials have vertexColors on: a
    // geometry without the attribute would draw black, as the swarm mites did before VIS-3).
    if (skinned || parts.some(({ geometry }) => geometry.attributes.color)) {
        merged.setAttribute("color", new THREE.BufferAttribute(color, 3));
    }
    if (skinned) {
        merged.setAttribute("skinIndex", new THREE.BufferAttribute(skinIndex, 4));
        merged.setAttribute("skinWeight", new THREE.BufferAttribute(skinWeight, 4));
    }
    merged.setIndex(new THREE.BufferAttribute(index, 1));
    return merged;
}

// ------------------------------------------------------------------ shaping helpers

/**
 * Bends a part: every vertex moves along `bendDir` by amount × t², t = projection of
 * (p − origin) on `dir` divided by `length`, clamped to [0, 1] (claws, mandibles, horns).
 */
export function curveAlong(geometry, origin, dir, length, bendDir, amount) {
    const position = geometry.attributes.position;
    const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const bl = Math.hypot(bendDir[0], bendDir[1], bendDir[2]) || 1;
    for (let i = 0; i < position.count; i += 1) {
        const px = position.getX(i) - origin[0];
        const py = position.getY(i) - origin[1];
        const pz = position.getZ(i) - origin[2];
        let t = (px * dir[0] + py * dir[1] + pz * dir[2]) / dl / length;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const k = (amount * t * t) / bl;
        position.setXYZ(i, position.getX(i) + bendDir[0] * k, position.getY(i) + bendDir[1] * k, position.getZ(i) + bendDir[2] * k);
    }
    smoothNormals(geometry);
    return geometry;
}

/** Highest y of the vertices near the line (x, ·, z) (within `radius`), or `fallback`. */
export function topAt(geometry, x, z, radius = 0.03, fallback = 0) {
    const position = geometry.attributes.position;
    let best = -Infinity;
    for (let i = 0; i < position.count; i += 1) {
        if (Math.abs(position.getX(i) - x) > radius || Math.abs(position.getZ(i) - z) > radius) continue;
        const y = position.getY(i);
        if (y > best) best = y;
    }
    return Number.isFinite(best) ? best : fallback;
}

/**
 * Smooth skin weights along a chain of bones placed at increasing `coord` values on
 * `axis` (0 = x, 1 = y, 2 = z): each vertex blends linearly between the two nearest.
 * stations = [{ bone, at }] sorted by `at` ascending or descending.
 */
export function chainWeights(stations, axis = 2) {
    const sorted = stations.slice().sort((a, b) => a.at - b.at);
    return (x, y, z, out) => {
        const value = axis === 0 ? x : axis === 1 ? y : z;
        if (value <= sorted[0].at) {
            out[0] = sorted[0].bone;
            out[1] = sorted[0].bone;
            out[2] = 1;
            out[3] = 0;
            return;
        }
        for (let i = 0; i + 1 < sorted.length; i += 1) {
            const a = sorted[i];
            const b = sorted[i + 1];
            if (value <= b.at) {
                const t = (value - a.at) / Math.max(1e-6, b.at - a.at);
                out[0] = a.bone;
                out[1] = b.bone;
                out[2] = 1 - t;
                out[3] = t;
                return;
            }
        }
        const last = sorted[sorted.length - 1];
        out[0] = last.bone;
        out[1] = last.bone;
        out[2] = 1;
        out[3] = 0;
    };
}

// ------------------------------------------------------------------ paint recipes

function smooth01(t) {
    const u = t < 0 ? 0 : t > 1 ? 1 : t;
    return u * u * (3 - 2 * u);
}

/**
 * Chitin vertex colours (multipliers of the shell colour, doc 04 §12): mottled patches
 * with a faint hue shift (warmer / cooler), dark speckles, a darker back and a pale
 * belly (countershading), dark grooves between plates along `axis` with a lighter,
 * worn trailing edge on every plate, dark joints at the two ends of a segment
 * (endFrom, endTo along `axis`; VIS-3). The pattern keeps `chroma` of its own colour.
 */
export function chitinPaint({
    seed = 1,
    size = 1,
    base = [0.62, 0.62, 0.6],
    belly = [0.95, 0.9, 0.78],
    bellyEdge = -0.25,
    mottle = 0.25,
    freq = 6,
    axis = 2,
    grooveEvery = 0,
    grooveOffset = 0,
    grooveDark = 0.28,
    grooveWidth = 0.16,
    shine = 0,
    hue = 0.07,
    dorsal = 0.24,
    speckle = 0.4,
    edgeLight = 0.3,
    endFrom = NaN,
    endTo = NaN,
    endWidth = 0.14,
    endDark = 0.45,
    chroma = PAINT_CHROMA,
} = {}) {
    const endSpan = Math.abs(endTo - endFrom);
    return (x, y, z, nx, ny, nz, out) => {
        const f = freq / size;
        // fbm3 mostly stays within ±0.5: double it so `mottle` is the real contrast
        let k = 1 + 2 * mottle * fbm3(x * f, y * f, z * f, seed);
        const patch = fbm3(x * f * 0.45, y * f * 0.45, z * f * 0.45, seed + 101) * 2;
        let r = base[0];
        let g = base[1];
        let b = base[2];
        if (ny < bellyEdge) {
            const t = smooth01((bellyEdge - ny) / 0.45);
            r += (belly[0] - r) * t;
            g += (belly[1] - g) * t;
            b += (belly[2] - b) * t;
        }
        if (grooveEvery > 0) {
            const coord = (axis === 0 ? x : axis === 1 ? y : z) - grooveOffset;
            const c = coord / grooveEvery;
            const frac = c - Math.floor(c);
            const d = Math.min(frac, 1 - frac);
            if (d < grooveWidth) k *= grooveDark + (1 - grooveDark) * smooth01(d / grooveWidth);
            // trailing edge of the plate (towards the tail): thinner, worn, lighter chitin
            else if (frac > grooveWidth && frac < grooveWidth * 2.4) k *= 1 + edgeLight * Math.sin(Math.PI * (frac - grooveWidth) / (grooveWidth * 1.4));
        }
        if (speckle > 0) {
            const n = valueNoise3(x * f * 3.3, y * f * 3.3, z * f * 3.3, seed + 57);
            if (n > 0.42) k *= 1 - speckle * smooth01((n - 0.42) / 0.18);
        }
        if (ny > 0.2) k *= 1 - dorsal * smooth01((ny - 0.2) / 0.7) + shine * smooth01((ny - 0.4) / 0.6);
        // VIS-3: the joint between two body segments (the ends of this one along `axis`) is dark
        if (endSpan > 1e-6) {
            const coord = axis === 0 ? x : axis === 1 ? y : z;
            const along = (coord - Math.min(endFrom, endTo)) / endSpan;
            const edge = Math.min(along, 1 - along);
            if (edge < endWidth) k *= endDark + (1 - endDark) * smooth01(edge / endWidth);
        }
        const h = hue * patch;
        out.r = r * k * (1 + h);
        out.g = g * k * (1 + 0.35 * h);
        out.b = b * k * (1 - h);
        limitChroma(out, chroma);
    };
}

/**
 * Share of its own chroma the paint pattern keeps (VIS-3): plates, bellies and mottling
 * stay close to grey (structure, not colour). The hue of a type is handled once per
 * template by counterTint() on the whole shell.
 */
export const PAINT_CHROMA = 0.4;

/** Pulls a colour towards its luminance: keeps `amount` of its chroma (1 = unchanged). */
export function limitChroma(out, amount) {
    if (!(amount < 1)) return out;
    const keep = amount > 0 ? amount : 0;
    const luma = 0.2126 * out.r + 0.7152 * out.g + 0.0722 * out.b;
    out.r = luma + (out.r - luma) * keep;
    out.g = luma + (out.g - luma) * keep;
    out.b = luma + (out.b - luma) * keep;
    return out;
}

/** Average HSV saturation of a geometry's vertex colours (0 = grey); tests and tools. */
export function paintSaturation(geometry) {
    const color = geometry?.attributes?.color;
    if (!color || color.count === 0) return 0;
    let sum = 0;
    for (let i = 0; i < color.count; i += 1) {
        const r = color.getX(i);
        const g = color.getY(i);
        const b = color.getZ(i);
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        sum += max > 1e-6 ? (max - min) / max : 0;
    }
    return sum / color.count;
}

/**
 * Counter-tint tuning (VIS-3): strength of the hue correction, channel floor, luminance cap.
 * strength 0 since the shell material desaturates the type colour itself
 * (render/materials-v7.js CREATURE_LOOK.desaturate): the tint is then hue-neutral and only
 * caps the luminance. With the earlier 0.65 on that material the product overshot into the
 * complement of the type (a green crawler read magenta, saturation 0.6–0.8).
 */
export const COUNTER_TINT = Object.freeze({ strength: 0, floor: 0.02, lumaCap: 0.3 });

function srgbToLinear(byte) {
    const c = byte / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Shell tint of a creature type (VIS-3). The shared shell material carries the type colour
 * (stream D desaturates it and lerps it towards near-black chitin) and the vertex paint
 * multiplies it. This multiplier is `strength` of the complement of the type hue, per channel
 * (luma / channel)^strength, scaled so that colour × tint has the luminance of the colour
 * (at most lumaCap: bright types do not end up lighter than the dark ones). strength 0 is a
 * plain luminance scale (the hue and saturation are the material's), strength 1 would turn
 * the raw type colour grey. Raise the strength only together with a more saturated shell
 * material; tests/unit/enemy-rig.test.js checks the product on the real material colour.
 * @param {number} hex type colour (sRGB, ENEMY_TYPES[type].color)
 * @returns {[number, number, number]} linear RGB multiplier
 */
export function counterTint(hex, { strength = COUNTER_TINT.strength, floor = COUNTER_TINT.floor, lumaCap = COUNTER_TINT.lumaCap } = {}) {
    const r = srgbToLinear((hex >> 16) & 255);
    const g = srgbToLinear((hex >> 8) & 255);
    const b = srgbToLinear(hex & 255);
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (!(luma > 1e-6)) return [1, 1, 1];
    const mr = (luma / Math.max(r, floor)) ** strength;
    const mg = (luma / Math.max(g, floor)) ** strength;
    const mb = (luma / Math.max(b, floor)) ** strength;
    const k = Math.min(luma, lumaCap) / (0.2126 * r * mr + 0.7152 * g * mg + 0.0722 * b * mb);
    return [mr * k, mg * k, mb * k];
}

/** Multiplies the vertex colours of a geometry by a tint (in place). */
export function tintColors(geometry, tint) {
    const color = geometry?.attributes?.color;
    if (!color || !tint) return geometry;
    for (let i = 0; i < color.count; i += 1) {
        color.setXYZ(i, color.getX(i) * tint[0], color.getY(i) * tint[1], color.getZ(i) * tint[2]);
    }
    color.needsUpdate = true;
    return geometry;
}

/**
 * Limb vertex colours from a (root) to b (tip): body tone → dark tip, dark joint rings,
 * a lighter band just below each joint and mottling with a slight hue shift.
 */
export function limbPaint(a, b, {
    seed = 3,
    base = 0.55,
    tip = 0.18,
    joint = 0.3,
    jointWidth = 0.1,
    mottle = 0.2,
    size = 1,
    tint = [1, 1, 1],
    band = 0.25,
    hue = 0.05,
    jointDarken = LIMB_JOINT_DARKEN,
    under = 0.38,
    chroma = PAINT_CHROMA,
} = {}) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    const l2 = dx * dx + dy * dy + dz * dz || 1;
    // VIS-3: joints darker than before (the soft membrane between two segments)
    const jointFloor = joint * jointDarken;
    return (x, y, z, nx, ny, nz, out) => {
        let t = ((x - a[0]) * dx + (y - a[1]) * dy + (z - a[2]) * dz) / l2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        let k = base + (tip - base) * t ** 1.4;
        const edge = Math.min(t, 1 - t);
        if (edge < jointWidth) k *= jointFloor + (1 - jointFloor) * smooth01(edge / jointWidth);
        else if (t > jointWidth && t < jointWidth * 3) k *= 1 + band * Math.sin(Math.PI * (t - jointWidth) / (jointWidth * 2));
        // the inner / under side of a limb (facing the floor and the body) stays darker
        if (ny < 0) k *= 1 - under * smooth01(-ny / 0.8);
        k *= 1 + 2 * mottle * fbm3(x * 9 / size, y * 9 / size, z * 9 / size, seed);
        const h = hue * fbm3(x * 4 / size, y * 4 / size, z * 4 / size, seed + 29) * 2;
        out.r = k * tint[0] * (1 + h);
        out.g = k * tint[1] * (1 + 0.35 * h);
        out.b = k * tint[2] * (1 - h);
        limitChroma(out, chroma);
    };
}

/** Joint rings of the limb paint: the `joint` factor × this (VIS-3: darker membranes). */
export const LIMB_JOINT_DARKEN = 0.6;

/** Flat vertex colour (multiplier); chroma < 1 pulls it towards grey (limitChroma). */
export function solidPaint(r, g = r, b = r, chroma = 1) {
    const color = limitChroma({ r, g, b }, chroma);
    return (x, y, z, nx, ny, nz, out) => {
        out.r = color.r;
        out.g = color.g;
        out.b = color.b;
    };
}
