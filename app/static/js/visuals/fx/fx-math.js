// [D] Pure helpers of the effects (04 §10.2): hit normals on colliders, decal fit
// near wall ends, a token bucket for decal rate limits. No `three`, no DOM, no
// allocation (results go into caller-owned objects).
//
// Colliders are the shapes of world/collision-world.js (createCollider): AABB
// minX/maxX/minZ/maxZ, optional yaw with centre cx/cz and half extents halfW/halfD
// (same convention as player.js#circleHitsCollider).

function frame(collider) {
    const yaw = collider.yaw ?? 0;
    const cx = collider.cx ?? (collider.minX + collider.maxX) / 2;
    const cz = collider.cz ?? (collider.minZ + collider.maxZ) / 2;
    const explicit = collider.halfW != null && collider.halfD != null;
    const halfW = explicit ? collider.halfW : (collider.maxX - collider.minX) / 2;
    const halfD = explicit ? collider.halfD : (collider.maxZ - collider.minZ) / 2;
    return { yaw, cx, cz, halfW, halfD };
}

/**
 * Outward face normal of an (oriented) box collider at a point near or inside it (04 §10.2):
 * the axis with the smaller penetration (halfW − |lx| vs halfD − |lz|) wins, the sign
 * follows the side, the result is rotated back to world space.
 * @param {object} collider
 * @param {number} x
 * @param {number} z
 * @param {{ nx: number, nz: number, edge: number, px: number, pz: number }} [out]
 *   nx, nz = unit normal; edge = distance from the point to the nearer end of that face
 *   (along the face); px, pz = the point projected onto the face
 * @returns {{ nx: number, nz: number, edge: number, px: number, pz: number }}
 */
export function obbHitNormal(collider, x, z, out = { nx: 0, nz: 0, edge: 0, px: 0, pz: 0 }) {
    const { yaw, cx, cz, halfW, halfD } = frame(collider);
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const dx = x - cx;
    const dz = z - cz;
    const lx = dx * cos - dz * sin;
    const lz = dx * sin + dz * cos;
    const penX = halfW - Math.abs(lx);
    const penZ = halfD - Math.abs(lz);
    let nlx = 0;
    let nlz = 0;
    let fx = lx;
    let fz = lz;
    if (penX <= penZ) {
        nlx = lx < 0 ? -1 : 1;
        fx = nlx * halfW;
        fz = Math.max(-halfD, Math.min(halfD, lz));
        out.edge = Math.max(0, halfD - Math.abs(lz));
    } else {
        nlz = lz < 0 ? -1 : 1;
        fz = nlz * halfD;
        fx = Math.max(-halfW, Math.min(halfW, lx));
        out.edge = Math.max(0, halfW - Math.abs(lx));
    }
    // Inverse rotation (transpose).
    out.nx = nlx * cos + nlz * sin;
    out.nz = -nlx * sin + nlz * cos;
    out.px = cx + fx * cos + fz * sin;
    out.pz = cz - fx * sin + fz * cos;
    return out;
}

/**
 * Signed distance from (x, z) to the boundary of a collider (negative inside).
 * @returns {number}
 */
export function colliderDistance(collider, x, z) {
    const { yaw, cx, cz, halfW, halfD } = frame(collider);
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const dx = x - cx;
    const dz = z - cz;
    const lx = Math.abs(dx * cos - dz * sin) - halfW;
    const lz = Math.abs(dx * sin + dz * cos) - halfD;
    const outside = Math.hypot(Math.max(lx, 0), Math.max(lz, 0));
    return outside > 0 ? outside : Math.max(lx, lz);
}

/**
 * Collider of `list[0..count)` whose boundary is closest to (x, z), or null.
 * @param {object[]} list
 * @param {number} count
 */
export function nearestCollider(list, count, x, z, maxDistance = Infinity) {
    let best = null;
    let bestDistance = maxDistance;
    for (let index = 0; index < count; index += 1) {
        const collider = list[index];
        if (!collider) continue;
        const distance = Math.abs(colliderDistance(collider, x, z));
        if (distance < bestDistance) {
            bestDistance = distance;
            best = collider;
        }
    }
    return best;
}

/**
 * Decal size near the end of a face (04 §10.2): a centre closer than 0.6 × size to the
 * end shrinks the decal to edge / 0.6; below minShare × size it is dropped (0).
 * @param {number} size wanted size (m)
 * @param {number} edge distance of the centre to the face end (m)
 * @returns {number} size to use, 0 = skip
 */
export function fitDecalSize(size, edge, minShare = 0.35) {
    if (!(size > 0)) return 0;
    if (!Number.isFinite(edge) || edge >= size * 0.6) return size;
    const fitted = Math.max(0, edge) / 0.6;
    return fitted >= size * minShare ? fitted : 0;
}

/** Token bucket (LOOK.maxDecalsPerSecond): `rate` tokens per second, at most `burst`. */
export class TokenBucket {
    constructor(rate, burst = rate) {
        this.rate = Math.max(0, Number(rate) || 0);
        this.burst = Math.max(1, Number(burst) || 1);
        this.tokens = this.burst;
    }

    refill(dt) {
        if (dt > 0) this.tokens = Math.min(this.burst, this.tokens + dt * this.rate);
    }

    /** Takes one token. @returns {boolean} false when empty */
    take() {
        if (this.tokens < 1) return false;
        this.tokens -= 1;
        return true;
    }
}

/** Linear sRGB-free colour of a 0xRRGGBB number into out[0..2] (0..1, no conversion). */
export function hexToRgb01(hex, out, offset = 0) {
    const value = Number(hex) >>> 0;
    out[offset] = ((value >> 16) & 255) / 255;
    out[offset + 1] = ((value >> 8) & 255) / 255;
    out[offset + 2] = (value & 255) / 255;
    return out;
}
