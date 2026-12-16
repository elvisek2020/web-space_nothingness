// [C] Projectile hits against creature hit spheres (doc 03, 11): segment–sphere tests,
// armour arcs and weak points. Pure math, no three.js.

/**
 * First parameter t ∈ [0, 1] at which the segment A→B touches the sphere (c, r), or −1.
 * A segment starting inside the sphere hits at t = 0.
 */
export function segmentSphereT(ax, ay, az, bx, by, bz, cx, cy, cz, r) {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const mx = ax - cx;
    const my = ay - cy;
    const mz = az - cz;
    const c = mx * mx + my * my + mz * mz - r * r;
    if (c <= 0) return 0;
    const a = dx * dx + dy * dy + dz * dz;
    if (a < 1e-12) return -1;
    const b = mx * dx + my * dy + mz * dz;
    if (b > 0) return -1; // moving away
    const disc = b * b - a * c;
    if (disc < 0) return -1;
    const t = (-b - Math.sqrt(disc)) / a;
    return t >= 0 && t <= 1 ? t : -1;
}

/**
 * Damage multiplier of a hit (doc 03, 11): weak point by sphere name, then the armour
 * arc by the angle between the shot's origin side (−dir) and the creature heading.
 * @param {object} definition ENEMY_TYPES[type] (armor?, weakPoints?)
 * @param {string} sphere hit sphere name
 * @param {number} heading creature heading (headingTowards convention)
 * @param {number} dirX projectile travel direction x
 * @param {number} dirZ projectile travel direction z
 * @returns {{ mult: number, weak: boolean, front: boolean }}
 */
export function hitMultiplier(definition, sphere, heading, dirX, dirZ, out = { mult: 1, weak: false, front: false }) {
    let mult = 1;
    out.weak = false;
    out.front = false;
    const weakPoints = definition.weakPoints;
    if (weakPoints) {
        for (let i = 0; i < weakPoints.length; i += 1) {
            if (weakPoints[i].sphere === sphere) {
                mult *= weakPoints[i].mult;
                out.weak = true;
                break;
            }
        }
    }
    const armor = definition.armor;
    if (armor && !out.weak) {
        // the shot comes from −dir; the creature looks along (sin h, cos h)
        const length = Math.sqrt(dirX * dirX + dirZ * dirZ);
        if (length > 1e-6) {
            const cos = -(dirX * Math.sin(heading) + dirZ * Math.cos(heading)) / length;
            const arc = Math.cos(((armor.frontArcDeg ?? 50) * Math.PI) / 180);
            if (cos >= arc) {
                mult *= armor.frontMult ?? 1;
                out.front = true;
            } else if (cos <= -arc) {
                mult *= armor.backMult ?? 1;
            }
        }
    }
    out.mult = mult;
    return out;
}
