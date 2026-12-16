// [D] Placement rules of the station dressing (04 §8.3). Pure: no three, no DOM,
// no Math.random; the only randomness is the forked rng passed in
// (createRng(world.seed ^ 0x0D15EA5E).fork("kit")), so the plan is deterministic
// per world seed and never touches the game's RNG stream.
//
// Stream B's builder already dresses the station with corridor ribs, ceiling
// beams, cable trays and pipes, kick plates, light housings, hall trusses,
// machine-room pipes, door frames, windows and signs (world/build/*). The kit
// adds the detail layer on top and keeps out of B's parts: every B part is a
// keep-out box on the wall runs (rules mirrored from world/build/dressing.js,
// see B_DRESSING), props are keep-outs from the collision boxes, signs and
// windows from the world data and the glass panes.
//
// Invariants (tests/unit/visuals-kit.test.js):
//   - no wall part closer than 0.6 m to a door opening along the wall, except
//     the portal frames that frame open passages;
//   - no wall part deeper than 0.30 m from the wall plane;
//   - deterministic for the seed; the density (LOOK.kitDensity) scales the counts.

/** Kit parts that stand on walls (run footprint) and the ones on the floor. */
export const KIT_KEYS = Object.freeze([
    "gratePit", "portalFrame", "ceilingDuct", "pilaster", "pipe", "pipeDrop", "cableSag",
    "elecBox", "wallTerminal", "panelInset", "wallVent", "label", "floorHatch",
]);

/**
 * Kit parts exempt from the door clearance: frames of open passages, and the pit skirts
 * under grated floors (below the floor along the whole wall, door passages included).
 */
export const OPENING_EXEMPT = Object.freeze(new Set(["portalFrame", "gratePit"]));

/** Depth of the dark sub-floor under B's grated corridor and shaft floors (world/build/structure.js). */
export const GRATE_PIT_DEPTH = 0.35;

export const KIT_RULES = Object.freeze({
    openingClearance: 0.6,
    maxDepth: 0.3,
    minRun: 0.4,
    pilasterSpacing: 6,
    pilasterWidth: 0.36,
    pilasterDepth: 0.14,
    pilasterHazard: 0.45,
    portalPost: 0.28,
    portalDepth: 0.12,
    portalLintel: 0.28,
    pipeFlangeSpacing: 3,
    pipeBracketSpacing: 1.5,
    pipeMinLength: 1.5,
    ductHeight: 0.36,
    ductDepth: 0.28,
    ductBandSpacing: 2,
    cableSpan: 4,
    cableSag: 0.18,
    cableRadius: 0.018,
    ventSize: Object.freeze([0.6, 0.4]),
    ventSpacing: 10,
    panelSlot: 2,
    elecBox: Object.freeze([0.45, 0.6, 0.16]),
    terminal: Object.freeze([0.7, 0.5, 0.12]),
    hatchSize: 1.0,
});

/** Mirrors of stream B's dressing (world/build/dressing.js) used as keep-outs. */
export const B_DRESSING = Object.freeze({
    ribSpacing: 4,
    ribWidth: 0.26,
    ribDepth: 0.14,
    beamDrop: 0.32,
    trayDrop: 0.8,
    kickTop: 0.23,
    corridorPipes: Object.freeze([{ drop: 0.62, offset: 0.32, radius: 0.1 }, { drop: 0.88, offset: 0.22, radius: 0.065 }]),
    machinePipeRooms: Object.freeze(new Set(["engineering", "maintenance"])),
    hallCeiling: 6.5,
    trussSpacing: 4,
    liftHalfWidth: 1.9,
    liftHeight: 3.4,
});

/** Pipe services and the dressing material key of each (render/materials-v7.js surface kinds). */
export const PIPE_MATERIALS = Object.freeze({
    plain: "pipe",
    gas: "pipeGas",
    water: "pipeWater",
    fire: "pipeFire",
    air: "pipeAir",
});

const ROOM_SERVICES = Object.freeze({
    storage: ["water", "fire", "plain"],
    hangar: ["gas", "fire", "plain"],
    docking: ["gas", "fire", "plain"],
    escapeBay: ["gas", "fire"],
    arena: ["fire", "gas", "plain"],
    server: ["air", "plain"],
    control: ["air", "water", "plain"],
    lab: ["water", "air", "plain"],
    medbay: ["air", "water"],
    cryo: ["air", "water"],
    quarters: ["water", "plain"],
    mess: ["water", "plain"],
    greenhouse: ["water", "air"],
    liftLobby: ["plain", "water"],
    airlock: ["air", "gas"],
});
const CORRIDOR_SERVICES = Object.freeze(["water", "gas", "fire", "air"]);

const BIG_TYPES = Object.freeze(new Set(["hangar", "docking", "arena", "escapeBay", "storage", "engineering"]));
const SERVICE_TYPES = Object.freeze(new Set(["storage", "engineering", "maintenance", "server", "hangar", "docking", "escapeBay", "arena"]));
const TERMINAL_TYPES = Object.freeze(new Set(["lab", "medbay", "control", "cryo", "server", "liftLobby", "airlock", "mess", "maintenance", "storage"]));
const HATCH_TYPES = Object.freeze(new Set(["storage", "hangar", "docking", "engineering", "maintenance", "server", "escapeBay", "arena"]));
const DUCT_TYPES = Object.freeze(new Set(["storage", "engineering", "server", "maintenance", "hangar", "docking", "escapeBay"]));
const PANEL_TYPES = Object.freeze(new Set(["lab", "medbay", "control", "cryo", "quarters", "mess", "liftLobby", "airlock", "greenhouse", "observation", "server"]));

const EPS = 1e-6;
/** Tube radius of a valve hand wheel and radial overhang of the pipe flanges (kit-library.js). */
const VALVE_TUBE = 0.014;
const FLANGE = 0.022;
/**
 * Pipe centre offset minus the radius: in front of B's corridor ribs and D's pilasters
 * (0.14 m deep, flanges clear their face), else close to the wall.
 */
const PIPE_CLEARANCE = Object.freeze({ ribs: 0.172, wall: 0.05 });

function overlaps(a0, a1, b0, b1, gap = 0) {
    return a1 > b0 - gap + EPS && a0 < b1 + gap - EPS;
}

function roomType(room) {
    return room.type ?? room.kind ?? "room";
}

function roomZone(room) {
    if (room.zone) return room.zone;
    if (room.kind === "corridor") return "corridor";
    if (room.kind === "junction") return "junction";
    return "room";
}

/** Rib positions of B's corridor dressing along the long axis of a corridor rect. */
export function corridorRibs(room) {
    const b = room.bounds;
    const alongX = b.maxX - b.minX >= b.maxZ - b.minZ;
    const len = alongX ? b.maxX - b.minX : b.maxZ - b.minZ;
    const count = Math.max(1, Math.floor(len / B_DRESSING.ribSpacing));
    const start = (len - (count - 1) * B_DRESSING.ribSpacing) / 2;
    const origin = alongX ? b.minX : b.minZ;
    const ribs = [];
    for (let i = 0; i < count; i += 1) ribs.push(origin + start + i * B_DRESSING.ribSpacing);
    return { alongX, ribs, sideA: alongX ? "north" : "west", sideB: alongX ? "south" : "east" };
}

function hallTrusses(room) {
    const b = room.bounds;
    const W = b.maxX - b.minX;
    const D = b.maxZ - b.minZ;
    const acrossX = W <= D; // beams span the short side (B: dressHall)
    const len = acrossX ? D : W;
    const count = Math.max(1, Math.floor(len / B_DRESSING.trussSpacing));
    const start = (len - (count - 1) * B_DRESSING.trussSpacing) / 2;
    const origin = acrossX ? b.minZ : b.minX;
    const positions = [];
    for (let i = 0; i < count; i += 1) positions.push(origin + start + i * B_DRESSING.trussSpacing);
    // Long walls are the ones the beams end on: their run axis is the beams' position axis.
    return { axis: acrossX ? "z" : "x", positions };
}

/**
 * Per-run keep-out boxes in run coordinates (along a0..a1, height y0..y1, depth d0..d1).
 * `soft` boxes (kick plates) only block parts that do not stand on the floor.
 */
class RunSpace {
    constructor(run) {
        this.run = run;
        this.boxes = [];
    }

    add(a0, a1, y0, y1, d0, d1, soft = false, tag = "") {
        this.boxes.push({ a0, a1, y0, y1, d0, d1, soft, tag });
    }

    /** First blocking box of a candidate (null = free). */
    blocker(a0, a1, y0, y1, d0, d1, { floorStanding = false, gap = 0.05, ignoreOpenings = false } = {}) {
        const run = this.run;
        if (a0 < run.a + 0.05 - EPS || a1 > run.b - 0.05 + EPS) return { tag: "run" };
        if (y0 < run.floorY - EPS || y1 > run.ceilingY + EPS) return { tag: "height" };
        if (d1 > KIT_RULES.maxDepth + EPS) return { tag: "depth" };
        if (!ignoreOpenings) {
            for (const opening of run.openings) {
                if (overlaps(a0, a1, opening.a - KIT_RULES.openingClearance, opening.b + KIT_RULES.openingClearance)) return { tag: "opening" };
            }
        }
        for (const box of this.boxes) {
            if (box.soft && floorStanding) continue;
            if (ignoreOpenings && box.tag === "portal") continue;
            if (overlaps(a0, a1, box.a0, box.a1, gap) && overlaps(y0, y1, box.y0, box.y1, gap) && overlaps(d0, d1, box.d0, box.d1, 0.01)) return box;
        }
        return null;
    }

    /** Lowest bottom of the hard boxes over [a0, a1] × depth above `above` (ceiling without one). */
    ceilingOver(a0, a1, d0, d1, above) {
        let top = this.run.ceilingY;
        for (const box of this.boxes) {
            if (box.soft || box.y0 < above) continue;
            if (overlaps(a0, a1, box.a0, box.a1, 0.02) && overlaps(d0, d1, box.d0, box.d1, 0.01)) top = Math.min(top, box.y0);
        }
        return top;
    }
}

/** Along / depth coordinates of a world point on a run. */
function toRun(run, x, z) {
    const along = run.axis === "x" ? x : z;
    const across = run.axis === "x" ? z : x;
    return { along, depth: (across - run.plane) * run.normal };
}

/** Run space of every run: openings plus the keep-outs of B's parts, props, signs and windows. */
function buildSpaces(input, runs, roomsByIndex) {
    const { colliders = [], signs = [], windows = [], anchors = [], vents = [], start = null, startRoomId = null } = input;
    const props = colliders.filter((c) => c && c.type !== "wall" && Number.isFinite(c.minX));
    const spaces = runs.map((run) => new RunSpace(run));
    for (const space of spaces) {
        const run = space.run;
        const room = roomsByIndex.get(run.roomIndex);
        const zone = room ? roomZone(room) : "room";
        const type = room ? roomType(room) : "room";
        const ceiling = run.ceilingY;
        // Kick plate and accent strip of every zone (soft: pilasters and drops may stand on them).
        space.add(run.a, run.b, 0, B_DRESSING.kickTop, 0, 0.05, true, "kick");
        if (zone === "corridor") {
            const ribs = corridorRibs(room);
            const longSide = run.side === ribs.sideA || run.side === ribs.sideB;
            if (longSide) {
                for (const t of ribs.ribs) {
                    space.add(t - B_DRESSING.ribWidth / 2, t + B_DRESSING.ribWidth / 2, 0, ceiling, 0, B_DRESSING.ribDepth, false, "rib");
                }
            }
            // Ceiling beams end on the long walls over the full depth of the zone.
            if (longSide) {
                for (const t of ribs.ribs) space.add(t - 0.16, t + 0.16, ceiling - B_DRESSING.beamDrop, ceiling, 0, 3, false, "beam");
            }
            if (run.side === ribs.sideA) space.add(run.a, run.b, ceiling - B_DRESSING.trayDrop - 0.1, ceiling, 0, 0.5, false, "tray");
            if (run.side === ribs.sideB) {
                const lowest = B_DRESSING.corridorPipes[1];
                space.add(run.a, run.b, ceiling - lowest.drop - lowest.radius - 0.05, ceiling, 0, 0.45, false, "bpipes");
            }
        }
        if (zone === "room" && B_DRESSING.machinePipeRooms.has(type)) {
            const y = Math.min(ceiling - 0.6, 4.2);
            space.add(run.a, run.b, y - 0.4 - 0.12, y + 0.17, 0, 0.45, false, "bpipes");
        }
        if (zone === "room" && ceiling >= B_DRESSING.hallCeiling) {
            const trusses = hallTrusses(room);
            if (trusses.axis === run.axis) {
                for (const t of trusses.positions) space.add(t - 0.2, t + 0.2, ceiling - 0.6, ceiling, 0, 3, false, "truss");
            }
        }
        // Props: collision boxes in front of the wall.
        for (const c of props) {
            const p0 = toRun(run, c.minX, c.minZ);
            const p1 = toRun(run, c.maxX, c.maxZ);
            const a0 = Math.min(p0.along, p1.along);
            const a1 = Math.max(p0.along, p1.along);
            const d0 = Math.min(p0.depth, p1.depth);
            const d1 = Math.max(p0.depth, p1.depth);
            if (d1 < -0.05 || d0 > 0.6 || a1 < run.a || a0 > run.b) continue;
            space.add(a0 - 0.05, a1 + 0.05, 0, (c.top ?? ceiling) + 0.05, Math.max(0, d0), d1, false, "prop");
        }
        // B's signs (zone signs over doors, hazard plates, direction boards).
        for (const sign of signs) {
            const p = toRun(run, sign.x, sign.z);
            if (Math.abs(p.depth) > 0.35 || p.along < run.a - 1 || p.along > run.b + 1) continue;
            space.add(p.along - 1.15, p.along + 1.15, sign.y - 0.4, sign.y + 0.4, 0, 0.2, false, "sign");
        }
        // Windows (glass panes behind the wall plane): keep the whole depth free.
        for (const w of windows) {
            if (w.perp !== (run.axis === "x" ? "z" : "x")) continue;
            if (Math.abs(w.plane - run.plane) > 0.75) continue;
            space.add(w.lo - 0.3, w.hi + 0.3, w.y0 - 0.3, w.y1 + 0.3, 0, 3, false, "window");
        }
        // Light housings and ceiling vent grates near the wall.
        for (const anchor of anchors) {
            if (anchor.roomId !== run.roomId) continue;
            const p = toRun(run, anchor.x, anchor.z);
            if (p.depth < -0.1 || p.depth > 1.0) continue;
            const half = anchor.kind === "ceiling" ? 0.95 : 0.4;
            const y0 = anchor.kind === "ceiling" ? ceiling - 0.3 : (anchor.y ?? ceiling) - 0.3;
            space.add(p.along - half, p.along + half, y0, Math.min(ceiling, (anchor.y ?? ceiling) + 0.3), 0, 3, false, "fixture");
        }
        for (const vent of vents) {
            if (vent.roomId !== run.roomId) continue;
            const p = toRun(run, vent.x, vent.z);
            if (p.depth < -0.1 || p.depth > 1.1) continue;
            space.add(p.along - 0.75, p.along + 0.75, ceiling - 0.2, ceiling, 0, 3, false, "grate");
        }
        // Decorative lift door of the start room (behind the player start, B: dressLift).
        if (start && room && room.id === startRoomId) {
            const fx = -Math.round(Math.sin(start.yaw));
            const fz = -Math.round(Math.cos(start.yaw));
            const back = fz !== 0
                ? (run.axis === "x" && run.normal === (fz < 0 ? -1 : 1))
                : (run.axis === "z" && run.normal === (fx < 0 ? -1 : 1));
            if (back) {
                const s = run.axis === "x" ? start.x : start.z;
                space.add(s - B_DRESSING.liftHalfWidth, s + B_DRESSING.liftHalfWidth, 0, B_DRESSING.liftHeight, 0, 3, false, "lift");
            }
        }
    }
    return spaces;
}

/**
 * Glass panes of stream B's windows from the glass geometry (positions, 4 vertices
 * per quad): perp = axis of the pane normal, plane, lo/hi along the wall, y0/y1.
 * @param {Float32Array|number[]} positions
 * @returns {Array<{ perp: "x"|"z", plane: number, lo: number, hi: number, y0: number, y1: number }>}
 */
export function windowsFromQuads(positions) {
    const panes = [];
    for (let v = 0; v + 12 <= positions.length; v += 12) {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (let k = 0; k < 4; k += 1) {
            const x = positions[v + k * 3];
            const y = positions[v + k * 3 + 1];
            const z = positions[v + k * 3 + 2];
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minY = Math.min(minY, y);
            maxY = Math.max(maxY, y);
            minZ = Math.min(minZ, z);
            maxZ = Math.max(maxZ, z);
        }
        if (maxY - minY < 0.05) continue;
        if (maxX - minX < 1e-3) panes.push({ perp: "x", plane: minX, lo: minZ, hi: maxZ, y0: minY, y1: maxY });
        else if (maxZ - minZ < 1e-3) panes.push({ perp: "z", plane: minZ, lo: minX, hi: maxX, y0: minY, y1: maxY });
    }
    return panes;
}

/**
 * Builds the dressing plan of a station.
 * @param {object} input
 * @param {object[]} input.rooms       WorldData rooms
 * @param {string|null} [input.startRoomId] start room (B's decorative lift door behind the start)
 * @param {import("./wall-runs.js").WallRun[]} input.runs
 * @param {object[]} [input.doors]
 * @param {object[]} [input.anchors]   LightAnchor[]
 * @param {object[]} [input.colliders] WorldCollision colliders (props: type ≠ "wall")
 * @param {object[]} [input.signs]     WorldData signs
 * @param {object[]} [input.windows]   windowsFromQuads()
 * @param {object[]} [input.vents]     ceiling vent grates { x, z, roomId }
 * @param {object} [input.walkGrid]
 * @param {{ x: number, z: number, yaw: number }|null} [input.start]
 * @param {number} [input.sector]
 * @param {{ float: () => number }} input.rng  forked rng ("kit")
 * @param {number} [input.density]   LOOK.kitDensity (0 = no dressing)
 * @param {{ labels?: boolean }} [input.options]
 * @returns {{ items: object[], stats: { items: number, byKey: Record<string, number>, rooms: number } }}
 */
export function placeKit(input) {
    const items = [];
    const byKey = Object.fromEntries(KIT_KEYS.map((key) => [key, 0]));
    const density = Math.max(0, Math.min(1, Number(input.density) || 0));
    const rng = input.rng;
    const runs = input.runs ?? [];
    const rooms = input.rooms ?? [];
    if (!runs.length) return { items, stats: { items: 0, byKey, rooms: 0 } };
    // Pit skirts under B's grated floors (always, also at density 0): the sub-floor of a
    // grated zone ends at its rectangle, so a grazing view through the grating near a wall
    // looked under the wall into the void (the far-plane space backdrop showed through).
    const roomOf = new Map(rooms.map((room) => [room.index, room]));
    for (const run of runs) {
        const room = roomOf.get(run.roomIndex);
        const zone = room ? roomZone(room) : "room";
        if (zone !== "corridor" && zone !== "shaft") continue;
        items.push({
            key: "gratePit", roomIndex: run.roomIndex, roomId: run.roomId, run: run.index,
            a0: run.a, a1: run.b, y0: run.floorY - GRATE_PIT_DEPTH - 0.02, y1: run.floorY, d0: 0, d1: 0,
        });
        byKey.gratePit += 1;
    }
    if (!(density > 0) || !rng) return { items, stats: { items: items.length, byKey, rooms: rooms.length } };
    const labels = input.options?.labels !== false;
    const sector = Math.max(1, Math.min(9, Math.round(input.sector ?? 1)));
    const roomsByIndex = new Map(rooms.map((room) => [room.index, room]));
    const doorsById = new Map((input.doors ?? []).map((door) => [door.id, door]));
    const spaces = buildSpaces(input, runs, roomsByIndex);
    const runsByRoom = new Map();
    for (const space of spaces) {
        const list = runsByRoom.get(space.run.roomIndex) ?? [];
        list.push(space);
        runsByRoom.set(space.run.roomIndex, list);
    }

    const float = () => rng.float();
    const roll = (p) => float() < p * density;
    const pick = (list) => list[Math.min(list.length - 1, Math.floor(float() * list.length))];
    const corridorService = CORRIDOR_SERVICES[(sector - 1) % CORRIDOR_SERVICES.length];

    function push(item, space = null) {
        items.push(item);
        byKey[item.key] += 1;
        if (space && item.run >= 0) {
            space.add(item.a0, item.a1, item.y0, item.y1, item.d0 ?? 0, item.d1, false, item.key === "portalFrame" ? "portal" : item.key);
        }
        return item;
    }

    function wallItem(key, space, room, a0, a1, y0, y1, d0, d1, extra = {}) {
        return {
            key,
            roomIndex: room.index,
            roomId: room.id,
            run: space.run.index,
            a0,
            a1,
            y0,
            y1,
            d0,
            d1,
            ...extra,
        };
    }

    /** Tries `a` and small shifts left and right; returns the free centre or null. */
    function findSlot(space, centre, half, y0, y1, d0, d1, options = {}) {
        const shifts = options.shifts ?? [0, 0.3, -0.3, 0.6, -0.6];
        for (const shift of shifts) {
            const c = centre + shift;
            if (!space.blocker(c - half, c + half, y0, y1, d0, d1, options)) return c;
        }
        return null;
    }

    /** Free sub-spans of [a, b] at height [y0, y1] × depth [d0, d1] (hard boxes and openings cut them). */
    function freeSpans(space, a, b, y0, y1, d0, d1) {
        const cuts = [];
        for (const opening of space.run.openings) cuts.push([opening.a - KIT_RULES.openingClearance, opening.b + KIT_RULES.openingClearance]);
        for (const box of space.boxes) {
            if (box.soft) continue;
            if (overlaps(y0, y1, box.y0, box.y1, 0.04) && overlaps(d0, d1, box.d0, box.d1, 0.01)) cuts.push([box.a0 - 0.05, box.a1 + 0.05]);
        }
        cuts.sort((p, q) => p[0] - q[0]);
        const spans = [];
        let cursor = Math.max(a, space.run.a + 0.05);
        const end = Math.min(b, space.run.b - 0.05);
        for (const [c0, c1] of cuts) {
            if (c1 <= cursor) continue;
            if (c0 >= end) break;
            if (c0 > cursor + EPS) spans.push([cursor, Math.min(c0, end)]);
            cursor = Math.max(cursor, c1);
        }
        if (end > cursor + EPS) spans.push([cursor, end]);
        return spans;
    }

    // --- 1. Portal frames around open passages (B frames only animated doors) -------------
    for (const space of spaces) {
        const run = space.run;
        const room = roomsByIndex.get(run.roomIndex);
        if (!room || roomZone(room) === "shaft") continue;
        for (const opening of run.openings) {
            const door = opening.doorId ? doorsById.get(opening.doorId) : null;
            if (!door || door.kind !== "open") continue;
            const post = KIT_RULES.portalPost;
            const top = opening.top;
            const lintel = top < run.ceilingY - 0.3
                ? { a0: Math.max(run.a, opening.a - post), a1: Math.min(run.b, opening.b + post), y0: top, y1: Math.min(run.ceilingY, top + KIT_RULES.portalLintel) }
                : null;
            const postTop = lintel ? lintel.y1 : run.ceilingY;
            const sides = [];
            for (const [a0, a1] of [[opening.a - post, opening.a], [opening.b, opening.b + post]]) {
                const blocked = a0 < run.a - EPS || a1 > run.b + EPS
                    || run.openings.some((o) => o !== opening && overlaps(a0, a1, o.a, o.b));
                if (!blocked) sides.push([a0, a1]);
            }
            if (!sides.length && !lintel) continue;
            for (const [a0, a1] of sides) {
                push(wallItem("portalFrame", space, room, a0, a1, 0, postTop, 0, KIT_RULES.portalDepth, {
                    part: "post",
                    opening: { a: opening.a, b: opening.b },
                    hazard: KIT_RULES.pilasterHazard,
                }), space);
            }
            if (lintel) {
                push(wallItem("portalFrame", space, room, lintel.a0, lintel.a1, lintel.y0, lintel.y1, 0, KIT_RULES.portalDepth, {
                    part: "lintel",
                    opening: { a: opening.a, b: opening.b },
                }), space);
            }
        }
    }

    // --- per room ------------------------------------------------------------------------
    for (const room of rooms) {
        const zone = roomZone(room);
        if (zone === "shaft") continue;
        const type = roomType(room);
        const roomSpaces = (runsByRoom.get(room.index) ?? []).filter((space) => space.run.b - space.run.a >= KIT_RULES.minRun);
        if (!roomSpaces.length) continue;
        const ceiling = room.ceilingY;
        const area = (room.bounds.maxX - room.bounds.minX) * (room.bounds.maxZ - room.bounds.minZ);
        const byLength = roomSpaces.slice().sort((p, q) => (q.run.b - q.run.a) - (p.run.b - p.run.a) || p.run.index - q.run.index);
        // One paint per room (and plain steel): few materials per render group.
        const palette = ROOM_SERVICES[type] ?? ["plain", "water"];
        const paint = palette[Math.min(palette.length - 1, Math.floor(float() * palette.length))];
        const services = paint === "plain" ? ["plain"] : [paint, paint, "plain"];

        if (zone === "corridor") {
            dressCorridor(room, roomSpaces);
        } else if (zone === "junction") {
            for (const space of roomSpaces) {
                if (roll(0.35)) placeElecBox(room, space, (space.run.a + space.run.b) / 2);
            }
        } else {
            dressRoom(room, type, roomSpaces, byLength, ceiling, area, services);
        }
    }

    function dressCorridor(room, roomSpaces) {
        const ribs = corridorRibs(room);
        const ceiling = room.ceilingY;
        const service = corridorService;
        for (const space of roomSpaces) {
            const run = space.run;
            const longSide = run.side === ribs.sideA || run.side === ribs.sideB;
            if (!longSide) {
                if (run.b - run.a >= 1.4 && roll(0.3)) placeVent(room, space, (run.a + run.b) / 2, 0.45);
                continue;
            }
            // Bays between B's ribs (and the run ends).
            const marks = [run.a, ...ribs.ribs.filter((t) => t > run.a + 0.3 && t < run.b - 0.3), run.b];
            const bays = [];
            for (let i = 1; i < marks.length; i += 1) {
                const a = marks[i - 1] + (i > 1 ? B_DRESSING.ribWidth / 2 : 0);
                const b = marks[i] - (i < marks.length - 1 ? B_DRESSING.ribWidth / 2 : 0);
                if (b - a > 1.2) bays.push([a, b]);
            }
            if (run.side === ribs.sideA) {
                // Cables hang under B's tray between the ribs.
                const yTop = ceiling - B_DRESSING.trayDrop - 0.22;
                for (const [a, b] of bays) {
                    if (roll(0.6)) placeCable(room, space, a + 0.15, b - 0.15, yTop, 0.16);
                }
            } else if (roll(0.75)) {
                // A painted pipe in front of the ribs, below B's zone signs over the doors
                // (y = door height + 0.35) and B's own pipes under the ceiling.
                const r = 0.05;
                const y = Math.min(2.9, ceiling - 1.75);
                placePipeRun(room, space, run.a, run.b, y, PIPE_CLEARANCE.ribs + r, r, service, { valveChance: 0.2, dropChance: 0.1, labelChance: 0.5 });
            }
            for (const [a, b] of bays) {
                const centre = (a + b) / 2;
                const choice = float();
                if (choice < 0.32 * density) placePanel(room, space, a + 0.25, b - 0.25);
                else if (choice < 0.55 * density) placeElecBox(room, space, centre);
                else if (choice < 0.72 * density) placeVent(room, space, centre, 0.45);
            }
        }
        // Sector stencil on a long wall of main corridors.
        if (labels && room.type === "mainCorridor" && roll(0.4)) {
            const space = roomSpaces.find((s) => s.run.side === ribs.sideB) ?? roomSpaces[0];
            placeLabel(room, space, (space.run.a + space.run.b) / 2, 2.35, 1.5, 0.38, `sector${sector}`, 0.002);
        }
    }

    function dressRoom(room, type, roomSpaces, byLength, ceiling, area, services) {
        const big = BIG_TYPES.has(type) || area >= 100 || ceiling >= B_DRESSING.hallCeiling;
        const hall = ceiling >= B_DRESSING.hallCeiling;
        // 2. Corner duct along the longest wall (service rooms).
        if (DUCT_TYPES.has(type) && ceiling >= 4.6 && roll(0.55)) {
            const space = byLength[0];
            const y1 = hall ? ceiling - 0.66 : ceiling;
            const y0 = y1 - KIT_RULES.ductHeight;
            for (const [a, b] of freeSpans(space, space.run.a, space.run.b, y0 - 0.015, y1, 0, KIT_RULES.ductDepth + 0.015)) {
                if (b - a < 2) continue;
                const bands = [];
                for (let t = a + 1; t < b - 0.5; t += KIT_RULES.ductBandSpacing) bands.push(t);
                push(wallItem("ceilingDuct", space, room, a, b, y0, y1, 0, KIT_RULES.ductDepth + 0.015, { bands, depth: KIT_RULES.ductDepth }), space);
            }
        }
        // 3. Pilasters in big rooms (every 6 m, shifted away from openings and props).
        if (big) {
            for (const space of roomSpaces) {
                const run = space.run;
                const len = run.b - run.a;
                if (len < 7) continue;
                const count = Math.floor((len - 1) / KIT_RULES.pilasterSpacing);
                const first = run.a + (len - (count - 1) * KIT_RULES.pilasterSpacing) / 2;
                const half = KIT_RULES.pilasterWidth / 2;
                for (let i = 0; i < count; i += 1) {
                    if (!roll(1)) continue;
                    const t = first + i * KIT_RULES.pilasterSpacing;
                    const top = space.ceilingOver(t - half, t + half, 0, KIT_RULES.pilasterDepth, 2.6);
                    if (top < 3) continue;
                    const c = findSlot(space, t, half, 0, top - 0.02, 0, KIT_RULES.pilasterDepth, {
                        floorStanding: true,
                        shifts: [0, 0.4, -0.4, 0.8, -0.8, 1.2, -1.2],
                    });
                    if (c === null) continue;
                    push(wallItem("pilaster", space, room, c - half, c + half, 0, top - 0.02, 0, KIT_RULES.pilasterDepth, {
                        hazard: KIT_RULES.pilasterHazard,
                    }), space);
                }
            }
        }
        // 4. Pipes high on the walls (not in machine rooms, B pipes them).
        if (ceiling >= 4.6 && !B_DRESSING.machinePipeRooms.has(type) && type !== "observation") {
            const walls = byLength.slice(0, big ? 2 : 1);
            for (const space of walls) {
                if (!roll(0.7)) continue;
                const count = big ? 1 + Math.floor(float() * 3) : 1 + (float() < 0.35 ? 1 : 0);
                const base = Math.min(ceiling - 0.6, 3.4 + float() * 0.8);
                // In front of the pilasters of this wall (flanges clear their face), else close to the wall.
                const ribbed = items.some((item) => item.key === "pilaster" && item.run === space.run.index);
                const clearance = ribbed ? PIPE_CLEARANCE.ribs : PIPE_CLEARANCE.wall;
                for (let k = 0; k < count; k += 1) {
                    const r = pick(ribbed ? [0.045, 0.05] : big ? [0.05, 0.06, 0.07] : [0.045, 0.055]);
                    const d = clearance + r;
                    const y = base - k * 0.3;
                    if (y - r < 2.7) break;
                    placePipeRun(room, space, space.run.a, space.run.b, y, d, r, pick(services), {
                        valveChance: 0.15,
                        dropChance: k === count - 1 ? 0.15 : 0,
                        labelChance: 0.6,
                    });
                }
            }
        }
        // 5. Cable runs in service rooms.
        if (SERVICE_TYPES.has(type) && roll(0.5)) {
            const space = byLength[Math.min(1, byLength.length - 1)];
            const yTop = Math.min(ceiling - 1.3, 4.0);
            const run = space.run;
            for (let a = run.a + 0.4; a + 2.5 <= run.b - 0.4; a += KIT_RULES.cableSpan) {
                placeCable(room, space, a, Math.min(a + KIT_RULES.cableSpan - 0.3, run.b - 0.4), yTop, 0.12);
            }
        }
        // 6. Electrical boxes.
        const boxes = SERVICE_TYPES.has(type) ? 2 : 1;
        for (let k = 0; k < boxes; k += 1) {
            if (!roll(k === 0 ? 0.75 : 0.5)) continue;
            const space = byLength[Math.floor(float() * byLength.length)];
            const run = space.run;
            placeElecBox(room, space, run.a + 0.6 + float() * Math.max(0, run.b - run.a - 1.2));
        }
        // 7. Wall terminals.
        if (TERMINAL_TYPES.has(type)) {
            const count = 1 + (roll(0.45) ? 1 : 0);
            for (let k = 0; k < count; k += 1) {
                if (!roll(0.8)) continue;
                const space = byLength[Math.floor(float() * byLength.length)];
                const run = space.run;
                placeTerminal(room, space, run.a + 0.7 + float() * Math.max(0, run.b - run.a - 1.4));
            }
        }
        // 8. Panels in the mid band and vents.
        for (const space of roomSpaces) {
            const run = space.run;
            if (PANEL_TYPES.has(type)) {
                for (let a = run.a + 0.4; a + KIT_RULES.panelSlot <= run.b - 0.4; a += KIT_RULES.panelSlot) {
                    if (roll(0.18)) placePanel(room, space, a + 0.2, a + KIT_RULES.panelSlot - 0.2);
                }
            }
            const vents = Math.max(1, Math.round((run.b - run.a) / KIT_RULES.ventSpacing));
            for (let k = 0; k < vents; k += 1) {
                if (!roll(0.4)) continue;
                const t = run.a + ((k + 0.5) / vents) * (run.b - run.a);
                placeVent(room, space, t, float() < 0.7 ? 0.45 : Math.min(ceiling - 0.8, 3.2));
            }
        }
        // 9. Sector stencil and door warnings.
        if (labels && big && roll(0.5)) {
            const space = byLength[0];
            placeLabel(room, space, (space.run.a + space.run.b) / 2, Math.min(3.3, ceiling - 1.2), 1.5, 0.38, `sector${sector}`, 0.002);
        }
        if (labels) {
            for (const space of roomSpaces) {
                for (const opening of space.run.openings) {
                    const door = opening.doorId ? doorsById.get(opening.doorId) : null;
                    if (!door || door.kind === "open" || !roll(0.45)) continue;
                    const right = float() < 0.5;
                    const c = right ? opening.b + 0.95 : opening.a - 0.95;
                    placeLabel(room, space, c, 1.55, 0.44, 0.15, "door", 0.002);
                }
            }
        }
        // 10. Floor hatches.
        if (HATCH_TYPES.has(type) && input.walkGrid) {
            const count = roll(0.6) ? 1 + (roll(0.4) ? 1 : 0) : 0;
            for (let k = 0; k < count; k += 1) placeHatch(room);
        }
    }

    // --- part placers ---------------------------------------------------------------------

    function placePipeRun(room, space, a, b, y, d, r, service, chances) {
        const y0 = y - r - FLANGE;
        const y1 = y + r + FLANGE;
        const d0 = Math.max(0, d - r - FLANGE);
        const d1 = d + r + FLANGE;
        if (d1 > KIT_RULES.maxDepth + EPS) return 0;
        let placed = 0;
        for (const [s0, s1] of freeSpans(space, a, b, y0, y1, d0, d1)) {
            if (s1 - s0 < KIT_RULES.pipeMinLength) continue;
            const flanges = [];
            for (let t = s0 + KIT_RULES.pipeFlangeSpacing / 2; t < s1 - 0.4; t += KIT_RULES.pipeFlangeSpacing) flanges.push(t);
            const brackets = [];
            for (let t = s0 + 0.35; t < s1 - 0.2; t += KIT_RULES.pipeBracketSpacing) {
                if (!space.blocker(t - 0.04, t + 0.04, y - 0.06, y + 0.06, 0, d - r)) brackets.push(t);
            }
            // Hand wheel in front of the pipe where the 0.30 m depth allows it.
            const wheelDepth = d + r + 0.05;
            let valve = roll(chances.valveChance ?? 0) ? s0 + 0.5 + float() * (s1 - s0 - 1) : null;
            if (valve !== null && (wheelDepth + VALVE_TUBE > KIT_RULES.maxDepth + EPS
                || space.blocker(valve - 0.13, valve + 0.13, y - 0.125, y + 0.125, d + r, wheelDepth + VALVE_TUBE))) valve = null;
            if (valve !== null) space.add(valve - 0.13, valve + 0.13, y - 0.125, y + 0.125, d, wheelDepth + VALVE_TUBE, false, "valve");
            const item = push(wallItem("pipe", space, room, s0, s1, y0, y1, d0, valve !== null ? Math.max(d1, wheelDepth + VALVE_TUBE) : d1, {
                y,
                d,
                r,
                service,
                flanges,
                brackets,
                valve,
                wheelDepth: valve !== null ? wheelDepth : null,
                material: PIPE_MATERIALS[service] ?? "pipe",
            }), space);
            placed += 1;
            // Pipe label in the middle of a painted segment.
            if (labels && service !== "plain" && s1 - s0 > 2.5 && roll(chances.labelChance ?? 0)) {
                let mid = (s0 + s1) / 2;
                for (const f of flanges) if (Math.abs(f - mid) < 0.35) mid = f + 0.45;
                item.label = { at: mid, key: service };
            }
            // A vertical drop to the floor.
            if (roll(chances.dropChance ?? 0) && s1 - s0 > 2) {
                const at = s0 + 0.6 + float() * (s1 - s0 - 1.2);
                const half = r + 0.04;
                // Checked below the pipe's own box (the drop joins it from underneath).
                const dropD0 = Math.max(0, d - r - 0.035);
                const dropD1 = d + r + 0.035;
                if (!space.blocker(at - half, at + half, 0, y - r - 0.1, dropD0, dropD1, { floorStanding: true })) {
                    push(wallItem("pipeDrop", space, room, at - half, at + half, 0, y, dropD0, dropD1, {
                        at, yTop: y, d, r, service, material: PIPE_MATERIALS[service] ?? "pipe",
                    }), space);
                }
            }
        }
        return placed;
    }

    function placeCable(room, space, a, b, yTop, d) {
        if (b - a < 1.2) return null;
        const sag = KIT_RULES.cableSag * Math.min(1, (b - a) / KIT_RULES.cableSpan) + 0.04;
        const y0 = yTop - sag - 0.06;
        const y1 = yTop + 0.06;
        const d1 = d + 0.12;
        if (space.blocker(a - 0.04, b + 0.04, y0, y1, 0, d1)) return null;
        // Footprint includes the wall hooks (±0.035 m around the cable ends from / to).
        return push(wallItem("cableSag", space, room, a - 0.04, b + 0.04, y0, y1, 0, d1, {
            from: a, to: b, yTop, sag, d, count: 3, r: KIT_RULES.cableRadius,
        }), space);
    }

    function placeElecBox(room, space, centre) {
        const [w, h, box] = KIT_RULES.elecBox;
        const depth = box + 0.03; // with the door handle
        const y0 = 1.25;
        const y1 = y0 + h;
        const c = findSlot(space, centre, w / 2, y0, y1, 0, depth);
        if (c === null) return null;
        // Conduit up to the next part or the ceiling.
        const conduitTop = Math.min(space.ceilingOver(c - 0.05, c + 0.05, 0, 0.1, y1 + 0.05), space.run.ceilingY);
        const conduit = conduitTop - y1 > 0.3 && !space.blocker(c - 0.04, c + 0.04, y1, conduitTop - 0.01, 0, 0.1) ? conduitTop : null;
        const item = push(wallItem("elecBox", space, room, c - w / 2, c + w / 2, y0, y1, 0, depth, {
            conduitTop: conduit,
            label: labels && float() < 0.7 ? "hv" : null,
        }), space);
        if (conduit) space.add(c - 0.04, c + 0.04, y1, conduit, 0, 0.1, false, "conduit");
        return item;
    }

    function placeTerminal(room, space, centre) {
        const [w, h] = KIT_RULES.terminal;
        const y0 = 1.2;
        const y1 = y0 + h;
        const c = findSlot(space, centre, w / 2 + 0.04, y0 - 0.12, y1, 0, 0.28);
        if (c === null) return null;
        return push(wallItem("wallTerminal", space, room, c - w / 2 - 0.04, c + w / 2 + 0.04, y0 - 0.12, y1, 0, 0.28, {}), space);
    }

    function placePanel(room, space, a, b) {
        const width = Math.min(1.2, b - a);
        if (width < 0.7) return null;
        const c = findSlot(space, (a + b) / 2, width / 2, 1.2, 2.5, 0, 0.04, { shifts: [0, 0.2, -0.2] });
        if (c === null) return null;
        return push(wallItem("panelInset", space, room, c - width / 2, c + width / 2, 1.2, 2.5, 0, 0.04, {}), space);
    }

    function placeVent(room, space, centre, yMid) {
        const [w, h] = KIT_RULES.ventSize;
        const y0 = Math.max(0.25, yMid - h / 2);
        const c = findSlot(space, centre, w / 2, y0, y0 + h, 0, 0.07);
        if (c === null) return null;
        return push(wallItem("wallVent", space, room, c - w / 2, c + w / 2, y0, y0 + h, 0, 0.07, {}), space);
    }

    function placeLabel(room, space, centre, yMid, width, height, key, offset) {
        if (!space) return null;
        const c = findSlot(space, centre, width / 2, yMid - height / 2, yMid + height / 2, 0, offset + 0.01, { shifts: [0, 0.5, -0.5, 1, -1] });
        if (c === null) return null;
        return push(wallItem("label", space, room, c - width / 2, c + width / 2, yMid - height / 2, yMid + height / 2, 0, offset + 0.01, {
            label: key,
            offset,
        }), space);
    }

    function placeHatch(room) {
        const grid = input.walkGrid;
        const size = KIT_RULES.hatchSize;
        const b = room.bounds;
        const margin = 1.5;
        if (b.maxX - b.minX < 2 * margin + size || b.maxZ - b.minZ < 2 * margin + size) return null;
        for (let attempt = 0; attempt < 8; attempt += 1) {
            const x0 = Math.round((b.minX + margin + float() * (b.maxX - b.minX - 2 * margin - size)) * 2) / 2;
            const z0 = Math.round((b.minZ + margin + float() * (b.maxZ - b.minZ - 2 * margin - size)) * 2) / 2;
            if (!floorFree(grid, room, x0 - 0.25, x0 + size + 0.25, z0 - 0.25, z0 + size + 0.25)) continue;
            if (items.some((item) => item.key === "floorHatch" && overlaps(x0, x0 + size, item.x0, item.x1, 0.5) && overlaps(z0, z0 + size, item.z0, item.z1, 0.5))) continue;
            const nearDoor = (input.doors ?? []).some((door) => Math.hypot(door.x - (x0 + size / 2), door.z - (z0 + size / 2)) < 2);
            if (nearDoor) continue;
            return push({ key: "floorHatch", roomIndex: room.index, roomId: room.id, run: -1, x0, x1: x0 + size, z0, z1: z0 + size, y0: 0, y1: 0.03 });
        }
        return null;
    }

    return { items, stats: { items: items.length, byKey, rooms: rooms.length } };
}

/** All walk cells under [x0, x1] × [z0, z1] are free floor (1) of `room`. */
function floorFree(grid, room, x0, x1, z0, z1) {
    const cs = grid.cellSize;
    const c0 = Math.floor((x0 - grid.originX) / cs + EPS);
    const c1 = Math.ceil((x1 - grid.originX) / cs - EPS);
    const r0 = Math.floor((z0 - grid.originZ) / cs + EPS);
    const r1 = Math.ceil((z1 - grid.originZ) / cs - EPS);
    if (c0 < 0 || r0 < 0 || c1 > grid.cols || r1 > grid.rows) return false;
    for (let r = r0; r < r1; r += 1) {
        for (let c = c0; c < c1; c += 1) {
            const k = r * grid.cols + c;
            if (grid.cells[k] !== 1) return false;
            if (grid.roomIndex && grid.roomIndex[k] !== room.index + 1) return false;
        }
    }
    return true;
}
