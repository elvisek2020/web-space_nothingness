// [B] Geometry writer of the v7 station build (02 §12.2): growing typed arrays of
// positions, normals and UVs plus an index buffer, emitted as one BufferGeometry
// per (zone × material). No BoxGeometry, no mergeGeometries for the structure.
//
// UVs are in metres (04 §7.5, R-B1): walls u = coordinate along the wall that grows
// to the viewer's right, v = y; floors and ceilings u = x, v = z; boxes the same per
// face. The surface materials of stream D tile by metres (texture.repeat = 1 / tile).
import * as THREE from "three";

const EPS = 1e-9;

export class GeometryWriter {
    /** @param {number} [quads] initial capacity in quads */
    constructor(quads = 64) {
        this.positions = new Float32Array(quads * 12);
        this.normals = new Float32Array(quads * 12);
        this.uvs = new Float32Array(quads * 8);
        this.indices = new Uint32Array(quads * 6);
        this.vertexCount = 0;
        this.indexCount = 0;
    }

    get empty() {
        return this.indexCount === 0;
    }

    get triangleCount() {
        return this.indexCount / 3;
    }

    _ensure(vertices, indices) {
        const needV = (this.vertexCount + vertices) * 3;
        if (needV > this.positions.length) {
            const size = Math.max(needV, this.positions.length * 2);
            this.positions = grow(this.positions, size);
            this.normals = grow(this.normals, size);
            this.uvs = grow(this.uvs, (size / 3) * 2);
        }
        const needI = this.indexCount + indices;
        if (needI > this.indices.length) this.indices = grow(this.indices, Math.max(needI, this.indices.length * 2));
    }

    _vertex(x, y, z, nx, ny, nz, u, v) {
        const i = this.vertexCount;
        const p = i * 3;
        this.positions[p] = x;
        this.positions[p + 1] = y;
        this.positions[p + 2] = z;
        this.normals[p] = nx;
        this.normals[p + 1] = ny;
        this.normals[p + 2] = nz;
        const t = i * 2;
        this.uvs[t] = u;
        this.uvs[t + 1] = v;
        this.vertexCount = i + 1;
        return i;
    }

    /**
     * Quad p0 → p1 → p2 → p3 (any rotation, planar) with a flat normal n. The winding
     * is chosen so the front face points along n. uv = [u0, v0, u1, v1, u2, v2, u3, v3].
     */
    quad(p0, p1, p2, p3, n, uv) {
        this._ensure(4, 6);
        const a = this._vertex(p0[0], p0[1], p0[2], n[0], n[1], n[2], uv[0], uv[1]);
        const b = this._vertex(p1[0], p1[1], p1[2], n[0], n[1], n[2], uv[2], uv[3]);
        const c = this._vertex(p2[0], p2[1], p2[2], n[0], n[1], n[2], uv[4], uv[5]);
        const d = this._vertex(p3[0], p3[1], p3[2], n[0], n[1], n[2], uv[6], uv[7]);
        // Face normal of (p1 − p0) × (p2 − p0) against n.
        const ux = p1[0] - p0[0];
        const uy = p1[1] - p0[1];
        const uz = p1[2] - p0[2];
        const vx = p2[0] - p0[0];
        const vy = p2[1] - p0[1];
        const vz = p2[2] - p0[2];
        const cx = uy * vz - uz * vy;
        const cy = uz * vx - ux * vz;
        const cz = ux * vy - uy * vx;
        const front = cx * n[0] + cy * n[1] + cz * n[2] >= 0;
        const k = this.indexCount;
        if (front) {
            this.indices[k] = a;
            this.indices[k + 1] = b;
            this.indices[k + 2] = c;
            this.indices[k + 3] = a;
            this.indices[k + 4] = c;
            this.indices[k + 5] = d;
        } else {
            this.indices[k] = a;
            this.indices[k + 1] = c;
            this.indices[k + 2] = b;
            this.indices[k + 3] = a;
            this.indices[k + 4] = d;
            this.indices[k + 5] = c;
        }
        this.indexCount = k + 6;
    }

    /**
     * Vertical wall quad. axis "x": plane x = fixed spanning z ∈ [a, b]; axis "z":
     * plane z = fixed spanning x ∈ [a, b]. dir = ±1 is the normal direction along the axis.
     */
    wall(axis, fixed, a, b, y0, y1, dir) {
        if (b - a < EPS || y1 - y0 < EPS) return;
        // u grows to the viewer's right: normal +X → right −Z, −X → +Z, +Z → +X, −Z → −X.
        const rightSign = axis === "x" ? -dir : dir;
        const ua = rightSign * a;
        const ub = rightSign * b;
        if (axis === "x") {
            this.quad(
                [fixed, y0, a], [fixed, y0, b], [fixed, y1, b], [fixed, y1, a],
                [dir, 0, 0],
                [ua, y0, ub, y0, ub, y1, ua, y1],
            );
        } else {
            this.quad(
                [a, y0, fixed], [b, y0, fixed], [b, y1, fixed], [a, y1, fixed],
                [0, 0, dir],
                [ua, y0, ub, y0, ub, y1, ua, y1],
            );
        }
    }

    /** Horizontal quad at height y over [x0, x1] × [z0, z1]; dir +1 faces up (floor), −1 down (ceiling). */
    flat(x0, x1, z0, z1, y, dir) {
        if (x1 - x0 < EPS || z1 - z0 < EPS) return;
        this.quad(
            [x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1],
            [0, dir, 0],
            [x0, z0, x1, z0, x1, z1, x0, z1],
        );
    }

    /**
     * Axis-aligned box. faces: bit mask (BOX_FACES), default all but the bottom.
     * UVs in metres per face.
     */
    box(minX, maxX, minY, maxY, minZ, maxZ, faces = BOX_FACES.ALL & ~BOX_FACES.BOTTOM) {
        if (maxX - minX < EPS || maxY - minY < EPS || maxZ - minZ < EPS) return;
        if (faces & BOX_FACES.TOP) this.flat(minX, maxX, minZ, maxZ, maxY, 1);
        if (faces & BOX_FACES.BOTTOM) this.flat(minX, maxX, minZ, maxZ, minY, -1);
        if (faces & BOX_FACES.EAST) this.wall("x", maxX, minZ, maxZ, minY, maxY, 1);
        if (faces & BOX_FACES.WEST) this.wall("x", minX, minZ, maxZ, minY, maxY, -1);
        if (faces & BOX_FACES.SOUTH) this.wall("z", maxZ, minX, maxX, minY, maxY, 1);
        if (faces & BOX_FACES.NORTH) this.wall("z", minZ, minX, maxX, minY, maxY, -1);
    }

    /** Box from a centre and half extents. */
    boxAt(cx, cy, cz, hx, hy, hz, faces) {
        this.box(cx - hx, cx + hx, cy - hy, cy + hy, cz - hz, cz + hz, faces);
    }

    /** Vertical prism with `sides` sides (pipes, tanks, columns), with or without caps. */
    prism(cx, cz, radius, y0, y1, sides = 8, caps = true) {
        if (y1 - y0 < EPS || radius < EPS) return;
        const step = (Math.PI * 2) / sides;
        const perimeter = step * radius;
        for (let i = 0; i < sides; i += 1) {
            const a0 = i * step;
            const a1 = a0 + step;
            const x0 = cx + Math.cos(a0) * radius;
            const z0 = cz + Math.sin(a0) * radius;
            const x1 = cx + Math.cos(a1) * radius;
            const z1 = cz + Math.sin(a1) * radius;
            const am = a0 + step / 2;
            const n = [Math.cos(am), 0, Math.sin(am)];
            const u0 = i * perimeter;
            const u1 = u0 + perimeter;
            this.quad([x0, y0, z0], [x1, y0, z1], [x1, y1, z1], [x0, y1, z0], n, [u0, y0, u1, y0, u1, y1, u0, y1]);
        }
        if (!caps) return;
        for (let i = 0; i < sides; i += 1) {
            const a0 = i * step;
            const a1 = a0 + step;
            const x0 = cx + Math.cos(a0) * radius;
            const z0 = cz + Math.sin(a0) * radius;
            const x1 = cx + Math.cos(a1) * radius;
            const z1 = cz + Math.sin(a1) * radius;
            // Degenerate quads (triangle fan as quads with a repeated centre vertex).
            this.quad([cx, y1, cz], [x0, y1, z0], [x1, y1, z1], [cx, y1, cz], [0, 1, 0], [cx, cz, x0, z0, x1, z1, cx, cz]);
        }
    }

    /**
     * Horizontal prism along X or Z (pipes on walls and ceilings). `arc` < 2π draws only the
     * first `arc` radians from the horizontal: π = the upper half (canopies, arched covers).
     */
    pipe(axis, a, b, c0, y, radius, sides = 6, arc = Math.PI * 2) {
        if (b - a < EPS || radius < EPS) return;
        const step = arc / sides;
        const perimeter = step * radius;
        for (let i = 0; i < sides; i += 1) {
            const a0 = i * step;
            const a1 = a0 + step;
            const s0 = Math.cos(a0) * radius;
            const t0 = Math.sin(a0) * radius;
            const s1 = Math.cos(a1) * radius;
            const t1 = Math.sin(a1) * radius;
            const am = a0 + step / 2;
            const u0 = i * perimeter;
            const u1 = u0 + perimeter;
            if (axis === "x") {
                this.quad(
                    [a, y + t0, c0 + s0], [b, y + t0, c0 + s0], [b, y + t1, c0 + s1], [a, y + t1, c0 + s1],
                    [0, Math.sin(am), Math.cos(am)],
                    [a, u0, b, u0, b, u1, a, u1],
                );
            } else {
                this.quad(
                    [c0 + s0, y + t0, a], [c0 + s0, y + t0, b], [c0 + s1, y + t1, b], [c0 + s1, y + t1, a],
                    [Math.cos(am), Math.sin(am), 0],
                    [a, u0, b, u0, b, u1, a, u1],
                );
            }
        }
    }

    /** BufferGeometry with exactly the written data (copies; the writer may be reused). */
    toGeometry() {
        const geometry = new THREE.BufferGeometry();
        const v = this.vertexCount;
        geometry.setAttribute("position", new THREE.BufferAttribute(this.positions.slice(0, v * 3), 3));
        geometry.setAttribute("normal", new THREE.BufferAttribute(this.normals.slice(0, v * 3), 3));
        geometry.setAttribute("uv", new THREE.BufferAttribute(this.uvs.slice(0, v * 2), 2));
        const index = v < 65536
            ? new Uint16Array(this.indices.subarray(0, this.indexCount))
            : this.indices.slice(0, this.indexCount);
        geometry.setIndex(new THREE.BufferAttribute(index, 1));
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        return geometry;
    }
}

export const BOX_FACES = Object.freeze({
    TOP: 1,
    BOTTOM: 2,
    EAST: 4,
    WEST: 8,
    SOUTH: 16,
    NORTH: 32,
    ALL: 63,
});

function grow(array, size) {
    const next = new array.constructor(size);
    next.set(array);
    return next;
}

/** Writers keyed by material key (one map per zone or door group). */
export class WriterSet {
    constructor() {
        /** @type {Map<string, GeometryWriter>} */
        this.writers = new Map();
    }

    get(key) {
        let writer = this.writers.get(key);
        if (!writer) {
            writer = new GeometryWriter();
            this.writers.set(key, writer);
        }
        return writer;
    }

    /** [key, writer] pairs with geometry, in insertion order. */
    entries() {
        return [...this.writers.entries()].filter(([, writer]) => !writer.empty);
    }
}
