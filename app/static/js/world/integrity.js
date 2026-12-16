// [B] Shell integrity of a v7 world (VIS-10): every stretch of a zone's outline that is
// not one of the zone's own doors must block both sight and movement. Pure: no three,
// no DOM; runs on WorldData (rooms, doors, collision) in Node tests and in the browser
// (test API, debug). The generator side of the same rule is validate.js#findOpenBoundaries
// (V17); this check goes through the real colliders and the walk grid instead.

/** Sampling defaults: step along the outline, probe depth inside and outside, mover radius. */
export const SHELL_CHECK = Object.freeze({
    step: 0.25,
    inside: 0.3,
    outside: 1.25,
    radius: 0.2,
    doorMargin: 0.1,
});

const SIDES = Object.freeze([
    { name: "north", nx: 0, nz: -1 },
    { name: "south", nx: 0, nz: 1 },
    { name: "west", nx: -1, nz: 0 },
    { name: "east", nx: 1, nz: 0 },
]);

/** Ranges [lo, hi] along a side line that the zone's own doors open (passage or zero-depth line). */
function doorRangesOnSide(room, side, doorsById, margin) {
    const b = room.bounds;
    const ranges = [];
    const along = side.nx === 0 ? "x" : "z";
    const line = side.nx === 1 ? b.maxX : side.nx === -1 ? b.minX : side.nz === 1 ? b.maxZ : b.minZ;
    for (const id of room.doors ?? []) {
        const r = doorsById.get(id)?.rect;
        if (!r) continue;
        const touches = along === "x" ? r.minZ <= line + 1e-6 && r.maxZ >= line - 1e-6 : r.minX <= line + 1e-6 && r.maxX >= line - 1e-6;
        if (!touches) continue;
        ranges.push(along === "x" ? [r.minX - margin, r.maxX + margin] : [r.minZ - margin, r.maxZ + margin]);
    }
    return { ranges, line, along };
}

/**
 * Samples every zone outline (02 §4.2 walls) outside the zone's own doors: the ray from
 * `inside` m within the zone to `outside` m beyond the outline must be blocked
 * (collision.hasLineOfSight, no probe), and a circle of `radius` pushed 1.6 m across the
 * outline (collision.moveCircle) must stay on the zone's side.
 * @param {object} world WorldData v7 (rooms with bounds and doors, doors with rect, collision)
 * @param {Partial<typeof SHELL_CHECK>} [options]
 * @returns {{ samples: number, leaks: { roomId: string, side: string, x: number, z: number, sight: boolean, walk: boolean }[] }}
 */
export function checkShellSealed(world, options = {}) {
    const o = { ...SHELL_CHECK, ...options };
    const collision = world?.collision;
    const leaks = [];
    let samples = 0;
    if (!collision?.hasLineOfSight || !collision.moveCircle) return { samples, leaks };
    const doorsById = new Map((world.doors ?? []).map((door) => [door.id, door]));
    const out = { x: 0, z: 0 };
    const probe = (id, side, along, line, t) => {
        samples += 1;
        const sx = along === "x" ? t : line;
        const sz = along === "x" ? line : t;
        const ax = sx - side.nx * o.inside;
        const az = sz - side.nz * o.inside;
        const bx = sx + side.nx * o.outside;
        const bz = sz + side.nz * o.outside;
        const sight = collision.hasLineOfSight(ax, az, bx, bz, 0);
        collision.moveCircle(ax, az, side.nx * 1.6, side.nz * 1.6, o.radius, out);
        const crossed = side.nx !== 0 ? (out.x - line) * side.nx > 1e-6 : (out.z - line) * side.nz > 1e-6;
        if (sight || crossed) {
            leaks.push({ roomId: id, side: side.name, x: Math.round(sx * 1000) / 1000, z: Math.round(sz * 1000) / 1000, sight, walk: crossed });
        }
    };
    for (const room of world.rooms ?? []) {
        const b = room.bounds;
        if (!b) continue;
        for (const side of SIDES) {
            const { ranges, line, along } = doorRangesOnSide(room, side, doorsById, o.doorMargin);
            const lo = along === "x" ? b.minX : b.minZ;
            const hi = along === "x" ? b.maxX : b.maxZ;
            for (let t = lo + o.step / 2; t < hi; t += o.step) {
                if (!ranges.some(([a, c]) => t >= a && t <= c)) probe(room.id, side, along, line, t);
            }
        }
    }
    // The long sides of deep door passages (1–3 m between a room and its corridor).
    for (const door of world.doors ?? []) {
        const r = door.rect;
        if (!r || r.maxX - r.minX < 1e-6 || r.maxZ - r.minZ < 1e-6) continue;
        const lateral = door.axis === "x" ? [SIDES[2], SIDES[3]] : [SIDES[0], SIDES[1]];
        for (const side of lateral) {
            const along = side.nx === 0 ? "x" : "z";
            const line = side.nx === 1 ? r.maxX : side.nx === -1 ? r.minX : side.nz === 1 ? r.maxZ : r.minZ;
            const lo = along === "x" ? r.minX : r.minZ;
            const hi = along === "x" ? r.maxX : r.maxZ;
            for (let t = lo + o.step / 2; t < hi; t += o.step) probe(door.id, side, along, line, t);
        }
    }
    return { samples, leaks };
}
