// [D] Growable mesh buffers of the station dressing (04 §8.2, §8.4). Pure: no
// three, no DOM. Primitives write positions, normals, metric UVs (uv-box.js)
// and an index buffer straight into typed arrays; room-batcher.js turns the
// arrays into one BufferGeometry per (render group × material).
//
// Every vertex also carries the index of the kit instance it belongs to
// (beginInstance), so the bake (D7) can take the visibility of a whole part
// from the instance centre (04 §6.2: "viditelnost dressingu na instanci").
import { boxUV } from "../shell/uv-box.js";

const EPS = 1e-9;
const TAU = Math.PI * 2;

function grow(array, size) {
    const next = new array.constructor(size);
    next.set(array);
    return next;
}

/** Face bits of box() and orientedBox(). */
export const FACE = Object.freeze({ PX: 1, NX: 2, PY: 4, NY: 8, PZ: 16, NZ: 32, ALL: 63 });

/** Unit vector of an axis name. */
function axisVector(axis) {
    if (axis === "x") return [1, 0, 0];
    if (axis === "y") return [0, 1, 0];
    return [0, 0, 1];
}

/**
 * Point on an axis-aligned line: coordinate `t` along `axis`, the two other
 * coordinates c1, c2 in the order (y, z) for x, (x, z) for y and (x, y) for z.
 */
function axisPoint(axis, t, c1, c2, out) {
    if (axis === "x") {
        out[0] = t;
        out[1] = c1;
        out[2] = c2;
    } else if (axis === "y") {
        out[0] = c1;
        out[1] = t;
        out[2] = c2;
    } else {
        out[0] = c1;
        out[1] = c2;
        out[2] = t;
    }
    return out;
}

/** Two unit vectors spanning the plane perpendicular to `axis` (right-handed with it). */
function planeBasis(axis) {
    if (axis === "x") return [[0, 1, 0], [0, 0, 1]];
    if (axis === "y") return [[0, 0, 1], [1, 0, 0]];
    return [[1, 0, 0], [0, 1, 0]];
}

const _uv = new Float32Array(2);
const _p = [0, 0, 0];

export class MeshData {
    /** @param {number} [vertices] initial vertex capacity */
    constructor(vertices = 256) {
        const v = Math.max(16, vertices | 0);
        this.positions = new Float32Array(v * 3);
        this.normals = new Float32Array(v * 3);
        this.uvs = new Float32Array(v * 2);
        this.instance = new Int32Array(v);
        this.indices = new Uint32Array(v * 2);
        this.centers = new Float32Array(48);
        this.vertexCount = 0;
        this.indexCount = 0;
        this.instanceCount = 0;
        this.current = -1;
    }

    get empty() {
        return this.indexCount === 0;
    }

    get triangleCount() {
        return this.indexCount / 3;
    }

    _ensure(vertices, indices) {
        const needV = this.vertexCount + vertices;
        if (needV > this.instance.length) {
            const size = Math.max(needV, this.instance.length * 2);
            this.positions = grow(this.positions, size * 3);
            this.normals = grow(this.normals, size * 3);
            this.uvs = grow(this.uvs, size * 2);
            this.instance = grow(this.instance, size);
        }
        const needI = this.indexCount + indices;
        if (needI > this.indices.length) this.indices = grow(this.indices, Math.max(needI, this.indices.length * 2));
    }

    /**
     * Starts a kit instance: following vertices belong to it (bake visibility from its centre).
     * @returns {number} instance index (local to this MeshData)
     */
    beginInstance(x, y, z) {
        const index = this.instanceCount;
        if ((index + 1) * 3 > this.centers.length) this.centers = grow(this.centers, this.centers.length * 2);
        this.centers[index * 3] = x;
        this.centers[index * 3 + 1] = y;
        this.centers[index * 3 + 2] = z;
        this.instanceCount = index + 1;
        this.current = index;
        return index;
    }

    endInstance() {
        this.current = -1;
    }

    /** Appends one vertex; returns its index. */
    vertex(x, y, z, nx, ny, nz, u, v) {
        const i = this.vertexCount;
        const p = i * 3;
        this.positions[p] = x;
        this.positions[p + 1] = y;
        this.positions[p + 2] = z;
        this.normals[p] = nx;
        this.normals[p + 1] = ny;
        this.normals[p + 2] = nz;
        this.uvs[i * 2] = u;
        this.uvs[i * 2 + 1] = v;
        this.instance[i] = this.current;
        this.vertexCount = i + 1;
        return i;
    }

    triangle(a, b, c) {
        const k = this.indexCount;
        this.indices[k] = a;
        this.indices[k + 1] = b;
        this.indices[k + 2] = c;
        this.indexCount = k + 3;
    }

    /**
     * Planar quad p0 → p1 → p2 → p3 with the flat normal n (front face along n,
     * whatever the order of the points). UVs: metric box projection unless `uv`
     * = [u0, v0, u1, v1, u2, v2, u3, v3] is given.
     */
    quad(p0, p1, p2, p3, nx, ny, nz, uv = null) {
        this._ensure(4, 6);
        const points = [p0, p1, p2, p3];
        const first = this.vertexCount;
        for (let k = 0; k < 4; k += 1) {
            const p = points[k];
            if (uv) {
                this.vertex(p[0], p[1], p[2], nx, ny, nz, uv[k * 2], uv[k * 2 + 1]);
            } else {
                boxUV(nx, ny, nz, p[0], p[1], p[2], _uv);
                this.vertex(p[0], p[1], p[2], nx, ny, nz, _uv[0], _uv[1]);
            }
        }
        const ux = p1[0] - p0[0];
        const uy = p1[1] - p0[1];
        const uz = p1[2] - p0[2];
        const vx = p2[0] - p0[0];
        const vy = p2[1] - p0[1];
        const vz = p2[2] - p0[2];
        const front = (uy * vz - uz * vy) * nx + (uz * vx - ux * vz) * ny + (ux * vy - uy * vx) * nz >= 0;
        if (front) {
            this.triangle(first, first + 1, first + 2);
            this.triangle(first, first + 2, first + 3);
        } else {
            this.triangle(first, first + 2, first + 1);
            this.triangle(first, first + 3, first + 2);
        }
    }

    /** Axis-aligned box; `faces` = FACE bits of the faces to emit. */
    box(x0, x1, y0, y1, z0, z1, faces = FACE.ALL) {
        if (x1 - x0 < EPS || y1 - y0 < EPS || z1 - z0 < EPS) return;
        if (faces & FACE.PX) this.quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], 1, 0, 0);
        if (faces & FACE.NX) this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], -1, 0, 0);
        if (faces & FACE.PY) this.quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], 0, 1, 0);
        if (faces & FACE.NY) this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], 0, -1, 0);
        if (faces & FACE.PZ) this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], 0, 0, 1);
        if (faces & FACE.NZ) this.quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], 0, 0, -1);
    }

    /**
     * Box with orthonormal axes u, v, w (arrays) around centre c and half sizes hu, hv, hw.
     * Face bits: PX/NX = ±u, PY/NY = ±v, PZ/NZ = ±w.
     */
    orientedBox(c, u, v, w, hu, hv, hw, faces = FACE.ALL) {
        const corner = (su, sv, sw) => [
            c[0] + u[0] * hu * su + v[0] * hv * sv + w[0] * hw * sw,
            c[1] + u[1] * hu * su + v[1] * hv * sv + w[1] * hw * sw,
            c[2] + u[2] * hu * su + v[2] * hv * sv + w[2] * hw * sw,
        ];
        const face = (bit, n, a, b, d, e) => {
            if (faces & bit) this.quad(a, b, d, e, n[0], n[1], n[2]);
        };
        const neg = (a) => [-a[0], -a[1], -a[2]];
        face(FACE.PX, u, corner(1, -1, -1), corner(1, 1, -1), corner(1, 1, 1), corner(1, -1, 1));
        face(FACE.NX, neg(u), corner(-1, -1, -1), corner(-1, -1, 1), corner(-1, 1, 1), corner(-1, 1, -1));
        face(FACE.PY, v, corner(-1, 1, -1), corner(-1, 1, 1), corner(1, 1, 1), corner(1, 1, -1));
        face(FACE.NY, neg(v), corner(-1, -1, -1), corner(1, -1, -1), corner(1, -1, 1), corner(-1, -1, 1));
        face(FACE.PZ, w, corner(-1, -1, 1), corner(1, -1, 1), corner(1, 1, 1), corner(-1, 1, 1));
        face(FACE.NZ, neg(w), corner(-1, -1, -1), corner(-1, 1, -1), corner(1, 1, -1), corner(1, -1, -1));
    }

    /**
     * Cylinder along an axis from t = a to t = b around (c1, c2) (see axisPoint),
     * smooth radial normals, u = arc length, v = coordinate along the axis.
     * caps: 1 = disc at a, 2 = disc at b.
     */
    cylinder(axis, a, b, c1, c2, radius, segments = 12, caps = 0) {
        if (Math.abs(b - a) < EPS || radius <= 0) return;
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const [e1, e2] = planeBasis(axis);
        const n = Math.max(3, segments | 0);
        this._ensure((n + 1) * 2, n * 6);
        const first = this.vertexCount;
        const base = axisPoint(axis, 0, c1, c2, [0, 0, 0]);
        const dir = axisVector(axis);
        for (let i = 0; i <= n; i += 1) {
            const angle = (i / n) * TAU;
            const cos = Math.cos(angle);
            const sin = Math.sin(angle);
            const nx = e1[0] * cos + e2[0] * sin;
            const ny = e1[1] * cos + e2[1] * sin;
            const nz = e1[2] * cos + e2[2] * sin;
            const u = angle * radius;
            for (const t of [lo, hi]) {
                this.vertex(
                    base[0] + dir[0] * t + nx * radius,
                    base[1] + dir[1] * t + ny * radius,
                    base[2] + dir[2] * t + nz * radius,
                    nx, ny, nz, u, t,
                );
            }
        }
        for (let i = 0; i < n; i += 1) {
            const p = first + i * 2;
            // (lo_i, hi_i, hi_i+1) is counter-clockwise seen from outside for e1 × e2 = axis.
            this.triangle(p, p + 2, p + 3);
            this.triangle(p, p + 3, p + 1);
        }
        if (caps & 1) this.disc(axis, lo, c1, c2, radius, n, -1);
        if (caps & 2) this.disc(axis, hi, c1, c2, radius, n, 1);
    }

    /** Flat disc perpendicular to `axis` at t, facing `sign` along the axis. */
    disc(axis, t, c1, c2, radius, segments = 12, sign = 1) {
        const [e1, e2] = planeBasis(axis);
        const dir = axisVector(axis);
        const centre = axisPoint(axis, t, c1, c2, [0, 0, 0]);
        const n = Math.max(3, segments | 0);
        this._ensure(n + 1, n * 3);
        const nx = dir[0] * sign;
        const ny = dir[1] * sign;
        const nz = dir[2] * sign;
        boxUV(nx, ny, nz, centre[0], centre[1], centre[2], _uv);
        const mid = this.vertex(centre[0], centre[1], centre[2], nx, ny, nz, _uv[0], _uv[1]);
        const first = this.vertexCount;
        for (let i = 0; i < n; i += 1) {
            const angle = (i / n) * TAU;
            const x = centre[0] + (e1[0] * Math.cos(angle) + e2[0] * Math.sin(angle)) * radius;
            const y = centre[1] + (e1[1] * Math.cos(angle) + e2[1] * Math.sin(angle)) * radius;
            const z = centre[2] + (e1[2] * Math.cos(angle) + e2[2] * Math.sin(angle)) * radius;
            boxUV(nx, ny, nz, x, y, z, _uv);
            this.vertex(x, y, z, nx, ny, nz, _uv[0], _uv[1]);
        }
        for (let i = 0; i < n; i += 1) {
            const a = first + i;
            const b = first + ((i + 1) % n);
            if (sign > 0) this.triangle(mid, a, b);
            else this.triangle(mid, b, a);
        }
    }

    /**
     * Torus segment around `axis` at coordinate `at`, centre (c1, c2): ring radius R,
     * tube radius r, from angle `start` over `arc` (radians, in the plane basis of the axis).
     */
    torus(axis, at, c1, c2, R, r, radial = 8, tubular = 16, arc = TAU, start = 0) {
        const [e1, e2] = planeBasis(axis);
        const A = axisVector(axis);
        const centre = axisPoint(axis, at, c1, c2, [0, 0, 0]);
        const nr = Math.max(3, radial | 0);
        const nt = Math.max(2, tubular | 0);
        this._ensure((nr + 1) * (nt + 1), nr * nt * 6);
        const first = this.vertexCount;
        for (let j = 0; j <= nt; j += 1) {
            const theta = start + (j / nt) * arc;
            const ex = e1[0] * Math.cos(theta) + e2[0] * Math.sin(theta);
            const ey = e1[1] * Math.cos(theta) + e2[1] * Math.sin(theta);
            const ez = e1[2] * Math.cos(theta) + e2[2] * Math.sin(theta);
            for (let i = 0; i <= nr; i += 1) {
                const phi = (i / nr) * TAU;
                const cp = Math.cos(phi);
                const sp = Math.sin(phi);
                const nx = ex * cp + A[0] * sp;
                const ny = ey * cp + A[1] * sp;
                const nz = ez * cp + A[2] * sp;
                this.vertex(
                    centre[0] + ex * R + nx * r,
                    centre[1] + ey * R + ny * r,
                    centre[2] + ez * R + nz * r,
                    nx, ny, nz, phi * r, theta * R,
                );
            }
        }
        for (let j = 0; j < nt; j += 1) {
            for (let i = 0; i < nr; i += 1) {
                const a = first + j * (nr + 1) + i;
                const b = a + nr + 1;
                // Outward for e1 × e2 = axis (checked on the outer equator).
                this.triangle(a, b + 1, a + 1);
                this.triangle(a, b, b + 1);
            }
        }
    }

    /**
     * Tube along a polyline (flat array x, y, z, …) with radius r. `side` is a unit
     * vector perpendicular to the curve's plane (e.g. the wall normal for a cable that
     * hangs parallel to the wall); the ring frame is (side × tangent, side).
     */
    tube(points, radius, segments = 6, side = [0, 0, 1]) {
        const count = Math.floor(points.length / 3);
        if (count < 2) return;
        const n = Math.max(3, segments | 0);
        this._ensure(count * (n + 1), (count - 1) * n * 6);
        const first = this.vertexCount;
        let length = 0;
        for (let k = 0; k < count; k += 1) {
            const prev = Math.max(0, k - 1);
            const next = Math.min(count - 1, k + 1);
            let tx = points[next * 3] - points[prev * 3];
            let ty = points[next * 3 + 1] - points[prev * 3 + 1];
            let tz = points[next * 3 + 2] - points[prev * 3 + 2];
            const tl = Math.hypot(tx, ty, tz) || 1;
            tx /= tl;
            ty /= tl;
            tz /= tl;
            // N = side × T (in the curve's plane), B = side.
            let nx = side[1] * tz - side[2] * ty;
            let ny = side[2] * tx - side[0] * tz;
            let nz = side[0] * ty - side[1] * tx;
            const nl = Math.hypot(nx, ny, nz) || 1;
            nx /= nl;
            ny /= nl;
            nz /= nl;
            if (k > 0) {
                length += Math.hypot(
                    points[k * 3] - points[(k - 1) * 3],
                    points[k * 3 + 1] - points[(k - 1) * 3 + 1],
                    points[k * 3 + 2] - points[(k - 1) * 3 + 2],
                );
            }
            for (let i = 0; i <= n; i += 1) {
                const phi = (i / n) * TAU;
                const cp = Math.cos(phi);
                const sp = Math.sin(phi);
                const rx = nx * cp + side[0] * sp;
                const ry = ny * cp + side[1] * sp;
                const rz = nz * cp + side[2] * sp;
                this.vertex(
                    points[k * 3] + rx * radius,
                    points[k * 3 + 1] + ry * radius,
                    points[k * 3 + 2] + rz * radius,
                    rx, ry, rz, phi * radius, length,
                );
            }
        }
        for (let k = 0; k < count - 1; k += 1) {
            for (let i = 0; i < n; i += 1) {
                const a = first + k * (n + 1) + i;
                const b = a + n + 1;
                // Ring order runs N → side; seen from outside the faces are (a, b, b+1) for side × T = N.
                this.triangle(a, a + 1, b + 1);
                this.triangle(a, b + 1, b);
            }
        }
    }

    /**
     * Appends `source` transformed by m = [r00, r01, r02, tx, r10, r11, r12, ty, r20, r21, r22, tz]
     * (orthonormal rotation rows + translation). Vertices join the current instance.
     */
    append(source, m) {
        this._ensure(source.vertexCount, source.indexCount);
        const offset = this.vertexCount;
        const sp = source.positions;
        const sn = source.normals;
        for (let i = 0; i < source.vertexCount; i += 1) {
            const x = sp[i * 3];
            const y = sp[i * 3 + 1];
            const z = sp[i * 3 + 2];
            const nx = sn[i * 3];
            const ny = sn[i * 3 + 1];
            const nz = sn[i * 3 + 2];
            this.vertex(
                m[0] * x + m[1] * y + m[2] * z + m[3],
                m[4] * x + m[5] * y + m[6] * z + m[7],
                m[8] * x + m[9] * y + m[10] * z + m[11],
                m[0] * nx + m[1] * ny + m[2] * nz,
                m[4] * nx + m[5] * ny + m[6] * nz,
                m[8] * nx + m[9] * ny + m[10] * nz,
                source.uvs[i * 2],
                source.uvs[i * 2 + 1],
            );
        }
        for (let k = 0; k < source.indexCount; k += 1) {
            this.indices[this.indexCount + k] = source.indices[k] + offset;
        }
        this.indexCount += source.indexCount;
    }

    /**
     * Appends another MeshData as is (same coordinates), keeping its kit instances
     * (their centres are appended and the vertex indices shifted).
     */
    concat(other) {
        this._ensure(other.vertexCount, other.indexCount);
        const offset = this.vertexCount;
        const instanceOffset = this.instanceCount;
        this.positions.set(other.positions.subarray(0, other.vertexCount * 3), offset * 3);
        this.normals.set(other.normals.subarray(0, other.vertexCount * 3), offset * 3);
        this.uvs.set(other.uvs.subarray(0, other.vertexCount * 2), offset * 2);
        for (let i = 0; i < other.vertexCount; i += 1) {
            const instance = other.instance[i];
            this.instance[offset + i] = instance >= 0 ? instance + instanceOffset : -1;
        }
        for (let k = 0; k < other.indexCount; k += 1) this.indices[this.indexCount + k] = other.indices[k] + offset;
        this.indexCount += other.indexCount;
        this.vertexCount += other.vertexCount;
        for (let j = 0; j < other.instanceCount; j += 1) {
            this.beginInstance(other.centers[j * 3], other.centers[j * 3 + 1], other.centers[j * 3 + 2]);
        }
        this.current = -1;
    }

    /** Trimmed copies of the buffers (for BufferGeometry and the tests). */
    toArrays() {
        return {
            position: this.positions.slice(0, this.vertexCount * 3),
            normal: this.normals.slice(0, this.vertexCount * 3),
            uv: this.uvs.slice(0, this.vertexCount * 2),
            index: this.indices.slice(0, this.indexCount),
            instance: this.instance.slice(0, this.vertexCount),
            centers: this.centers.slice(0, this.instanceCount * 3),
        };
    }
}

/** Point helper for callers that build polylines (exported for the kit library). */
export function linePoint(axis, t, c1, c2) {
    return axisPoint(axis, t, c1, c2, _p).slice();
}
