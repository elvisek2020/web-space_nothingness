// Photometric content of light anchors (04 §5.3). Pure: no `three`, no DOM.
//
// enrichAnchors(anchors, rooms, theme, rng) → EnrichedAnchor[]
//   anchors  WorldData.lightAnchors from B (never mutated, output is new objects
//            in the same order, one output per input anchor)
//   rooms    WorldData.rooms
//   theme    sector LightingTheme (themeForLevel); per room it is resolved
//            with themeForRoom (room overrides, lightProfile, tags)
//   rng      createRng(world.seed ^ 0x0D15EA5E).fork("lights") from core/rng.js;
//            only `rng.float()` is used (a plain function returning [0, 1) works too)
//
// EnrichedAnchor = LightAnchor + { priority, powerScale, phase, dead, bake,
//   distribution, direction, fixture } with y/color/intensity/range/flicker
//   replaced by D content. Colours are sRGB hex (LightAnchor contract),
//   intensities three.js units (candela × LIGHT_UNITS.candelaScale).

import { anchorPhase } from "./flicker.js";
import { ANCHOR_LIGHTING } from "../config/visuals.js";
import { candelaToThree, kelvinToHex, mountIntensity, rangeFor } from "./photometry.js";
import { themeForRoom } from "./themes.js";

export const MAIN_ANCHOR_KINDS = Object.freeze(["ceiling", "wall", "spot"]);
export const ENRICHED_ANCHOR_SEED = 0x0d15ea5e;

/**
 * High bay spots (VIS-6). A high bay lights its floor at least like a ceiling fixture of the
 * same height (`mountShare` × floorE · h²). Pool lights are omnidirectional and three's
 * distance window fades them out towards `range`, so the reach follows the mount height
 * (2.5 h + 4) and, in large rooms, the room diagonal (never above `maxRange`).
 */
export const HIGH_BAY = Object.freeze({
    mountShare: 0.8,
    maxRange: 48,
});

/**
 * Large rooms lit by a few high bay spots (VIS-6): the boss arenas have 576–812 m² and four
 * spots 9–12 m up in the corners, 22–28 m apart, plus wall beacons every ~6.5 m. With the
 * per-fixture photometry of a normal room (floorE · h²) the floor between the lamps got
 * E ≈ 0.03 and the pool gave its slots to the nearest wall beacons (2.4 units, 6 m), so the
 * arenas rendered black (mean 0.2–5 / 255). Above `area` m² the spots ("high fixtures")
 * therefore
 *   - carry the light of the whole room: at least `spotAreaGain` × floorE × area / fixtures,
 *   - reach across it (range ≥ `rangeDiagonal` × the room diagonal, ≤ HIGH_BAY.maxRange),
 *   - get `floodPriority` in the pool (one level = 3 m closer, render/light-pool.js) and the
 *     wall beacons `beaconPriority` (negative = further), so all high fixtures of the room
 *     hold slots and the nearest beacons take what is left. Same anchors: the light count
 *     does not change.
 */
export const LARGE_ROOM = Object.freeze({
    area: 150,
    spotAreaGain: 2.0,
    rangeDiagonal: 1.25,
    floodPriority: 6,
    beaconPriority: -4,
});

/**
 * Emergency profile of large rooms (VIS-6). The main fixture nearest to the centre keeps its
 * white light at `keepPower` × the emergency lamp intensity with a faulty flicker; the other
 * main fixtures run on emergency power: the theme's emergency colour mixed `whiteMix` towards
 * the main colour (pure amber or red carries 0.2–0.4 of the luminance of white), steady
 * (flicker "none", so the bake adds their bounce light), at
 *   high fixtures:  min(floodE × area / main fixtures, maxFloorE × h²)   (three.js units)
 *   low ceilings:   emergencyFloorE × h²
 * and never below `minCandela`. Every emergency anchor of the room stays lit and keeps its
 * pulse.
 */
export const LARGE_EMERGENCY = Object.freeze({
    largeArea: LARGE_ROOM.area,
    keepPower: 0.8,
    // Round 2: at least this share of the main fixtures keeps its white light (dimmed to
    // keepPower); the first of them (nearest to the centre) flickers. Emergency-coloured lamps
    // are the accent, not the only light (the arenas were one red / amber wash, R/B 2.7–8).
    keepShare: 0.45,
    minCandela: 60,
    floodE: 1.1,
    maxFloorE: 2.4,
    emergencyFloorE: 0.35,
    // Emergency-coloured lamps: share of the lamp intensity and mix towards the main white.
    emergencyPower: 0.4,
    whiteMix: 0.7,
    flicker: "none",
});

/** Hash share of an anchor in [0, 1), independent of anchorPhase (accent lottery). */
function accentShare(id) {
    return (anchorPhase(`${id}#accent`) * 7919) % 1;
}

const MAIN_KINDS = new Set(MAIN_ANCHOR_KINDS);
const DOWN = Object.freeze({ x: 0, y: -1, z: 0 });
const INTERNAL_EDGE_PROBE = 0.25;
const RECT_TOLERANCE = 0.35;

function floatSource(rng) {
    if (typeof rng === "function") {
        return rng;
    }
    if (rng && typeof rng.float === "function") {
        return () => rng.float();
    }
    throw new TypeError("enrichAnchors: rng must be a function or expose float()");
}

function roomRects(room) {
    if (Array.isArray(room?.rects) && room.rects.length > 0) {
        return room.rects;
    }
    return room?.bounds ? [room.bounds] : [];
}

function insideRect(rect, x, z, tolerance) {
    return x >= rect.minX - tolerance && x <= rect.maxX + tolerance
        && z >= rect.minZ - tolerance && z <= rect.maxZ + tolerance;
}

function rectDistance(rect, x, z) {
    const dx = Math.max(rect.minX - x, 0, x - rect.maxX);
    const dz = Math.max(rect.minZ - z, 0, z - rect.maxZ);
    return Math.hypot(dx, dz);
}

// Horizontal normal of the room wall nearest to (x, z), pointing into the
// room. Edges shared with another rect of the same room are not walls.
// Returns null when the room has no geometry.
export function inwardWallNormal(room, x, z) {
    const rects = roomRects(room);
    if (rects.length === 0) {
        return null;
    }
    let rect = rects.find((candidate) => insideRect(candidate, x, z, RECT_TOLERANCE));
    if (!rect) {
        let best = Infinity;
        for (const candidate of rects) {
            const d = rectDistance(candidate, x, z);
            if (d < best) {
                best = d;
                rect = candidate;
            }
        }
    }
    const edges = [
        { d: Math.abs(x - rect.minX), nx: 1, nz: 0, px: rect.minX - INTERNAL_EDGE_PROBE, pz: z },
        { d: Math.abs(rect.maxX - x), nx: -1, nz: 0, px: rect.maxX + INTERNAL_EDGE_PROBE, pz: z },
        { d: Math.abs(z - rect.minZ), nx: 0, nz: 1, px: x, pz: rect.minZ - INTERNAL_EDGE_PROBE },
        { d: Math.abs(rect.maxZ - z), nx: 0, nz: -1, px: x, pz: rect.maxZ + INTERNAL_EDGE_PROBE },
    ];
    let chosen = null;
    let fallback = null;
    for (const edge of edges) {
        if (!fallback || edge.d < fallback.d) {
            fallback = edge;
        }
        const internal = rects.some((other) => other !== rect && insideRect(other, edge.px, edge.pz, 0));
        if (!internal && (!chosen || edge.d < chosen.d)) {
            chosen = edge;
        }
    }
    const edge = chosen ?? fallback;
    return { x: edge.nx, z: edge.nz };
}

function roomCenter(room) {
    if (room?.center) {
        return room.center;
    }
    if (room?.bounds) {
        return { x: (room.bounds.minX + room.bounds.maxX) / 2, z: (room.bounds.minZ + room.bounds.maxZ) / 2 };
    }
    return null;
}

/** sRGB hex colour a mixed `t` towards b (per channel). */
export function mixHex(a, b, t) {
    const k = Math.min(1, Math.max(0, t));
    const channel = (shift) => Math.round(((a >> shift) & 255) * (1 - k) + ((b >> shift) & 255) * k);
    return (channel(16) << 16) | (channel(8) << 8) | channel(0);
}

/** Diagonal of the room's bounding rectangle in metres (0 without geometry). */
function roomDiagonal(room) {
    const b = room?.bounds ?? roomRects(room)[0];
    return b ? Math.hypot(b.maxX - b.minX, b.maxZ - b.minZ) : 0;
}

/** Floor area of a room in m² (Room.area, else its rectangles). */
function roomArea(room) {
    if (Number.isFinite(room?.area) && room.area > 0) return room.area;
    let area = 0;
    for (const rect of roomRects(room)) area += Math.max(0, rect.maxX - rect.minX) * Math.max(0, rect.maxZ - rect.minZ);
    return area;
}

function emergencyContent(target, roomTheme) {
    target.kind = "emergency";
    target.color = roomTheme.emergency.color;
    target.intensity = candelaToThree(roomTheme.emergency.cd);
    target.range = ANCHOR_LIGHTING.emergency.range;
    target.flicker = roomTheme.emergency.flicker;
    target.priority = 0;
    target.distribution = ANCHOR_LIGHTING.emergency.distribution;
    target.direction = { ...DOWN };
    target.fixture = "beacon";
    target.dead = false;
    return target;
}

function coreContent(target) {
    const core = ANCHOR_LIGHTING.core;
    target.color = core.color;
    target.intensity = candelaToThree(core.candela);
    target.range = core.range;
    target.flicker = "none";
    target.priority = core.priority;
    target.distribution = 0; // omnidirectional glow of the reactor core
    target.direction = { ...DOWN };
    target.fixture = "core";
    target.dead = false;
    return target;
}

// Content of one anchor by kind, before the per room lottery.
function baseContent(anchor, room, roomTheme) {
    const out = {
        ...anchor,
        decay: 2,
        flicker: "none",
        priority: 0,
        powerScale: 1,
        phase: anchorPhase(anchor.id),
        dead: false,
        bake: true,
        distribution: 1,
        direction: { ...DOWN },
        fixture: "bulkhead",
    };
    const floorY = Number.isFinite(room?.floorY) ? room.floorY : 0;
    const whiteK = roomTheme.whiteK;
    const mainColor = roomTheme.mainColor ?? kelvinToHex(roomTheme.mainK, whiteK);
    switch (anchor.kind) {
        case "ceiling": {
            const inset = ANCHOR_LIGHTING.ceilingInset;
            const ceilingY = Number.isFinite(room?.ceilingY) ? room.ceilingY : anchor.y + inset;
            out.y = ceilingY - inset;
            const mountHeight = Math.max(0.5, out.y - floorY);
            out.intensity = mountIntensity(roomTheme.floorE, mountHeight);
            out.range = rangeFor(mountHeight);
            out.color = mainColor;
            out.distribution = ANCHOR_LIGHTING.ceiling.distribution;
            out.fixture = ceilingY - floorY > ANCHOR_LIGHTING.highbayAbove ? "highbay" : "strip";
            break;
        }
        case "emergency":
            emergencyContent(out, roomTheme);
            break;
        case "console": {
            const rule = ANCHOR_LIGHTING.console;
            out.intensity = candelaToThree(rule.candela);
            out.range = rule.range;
            out.color = rule.color;
            out.distribution = rule.distribution;
            out.fixture = "console";
            const normal = inwardWallNormal(room, anchor.x, anchor.z);
            if (normal) {
                out.direction = { x: normal.x, y: 0, z: normal.z };
            }
            break;
        }
        case "spot": {
            const rule = ANCHOR_LIGHTING.spot;
            // VIS-6: a high bay lights its floor like a ceiling fixture of the same height
            // (floorE · h² · mountShare); the fixed 600 cd left 9–10 m arenas at E ≈ 0.27.
            const mountHeight = Math.max(0.5, anchor.y - floorY);
            out.intensity = Math.max(candelaToThree(rule.candela), mountIntensity(roomTheme.floorE, mountHeight) * HIGH_BAY.mountShare);
            // Range ≥ 2.5 h + 4: three's distance window cut a 12 m high bay to ≈ 14 % at the
            // floor 11 m aside with the capped 18 m of rangeFor().
            out.range = Math.max(rule.range, Math.min(HIGH_BAY.maxRange, 2.5 * mountHeight + 4));
            out.color = mainColor;
            out.priority = rule.priority;
            out.distribution = rule.distribution;
            out.fixture = "highbay";
            break;
        }
        case "wall":
        default: {
            const rule = ANCHOR_LIGHTING.wall;
            out.intensity = candelaToThree(roomTheme.wallCd ?? rule.candela);
            out.range = rule.range;
            out.color = kelvinToHex(rule.kelvin, whiteK);
            out.distribution = rule.distribution;
            out.fixture = "bulkhead";
            const normal = inwardWallNormal(room, anchor.x, anchor.z);
            if (normal) {
                const tilt = (rule.tiltDeg * Math.PI) / 180;
                const c = Math.cos(tilt);
                out.direction = { x: normal.x * c, y: -Math.sin(tilt), z: normal.z * c };
            }
            break;
        }
    }
    return out;
}

function stochasticRound(value, random) {
    const base = Math.floor(value);
    return base + (random() < value - base ? 1 : 0);
}

function shuffled(items, random) {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        const tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
    }
    return out;
}

function pick(items, random) {
    return items[Math.min(items.length - 1, Math.floor(random() * items.length))];
}

function closestTo(items, center) {
    let best = null;
    let bestDistance = Infinity;
    for (const item of items) {
        const d = (item.x - center.x) ** 2 + (item.z - center.z) ** 2;
        if (d < bestDistance) {
            bestDistance = d;
            best = item;
        }
    }
    return best;
}

function isLighting(anchor) {
    return !anchor.dead && anchor.kind !== "console" && anchor.intensity > 0;
}

function enrichRoom(group, room, sectorTheme, random) {
    const roomTheme = themeForRoom(sectorTheme, room);
    const list = group.map((anchor) => baseContent(anchor, room, roomTheme));

    // Reactor core: the anchor nearest to the room centre, excluded from
    // every other rule.
    let core = null;
    const center = roomCenter(room);
    if (room?.kind === "reactor" && center) {
        const candidates = list.filter((a) => a.kind !== "console" && a.kind !== "emergency");
        core = closestTo(candidates.length > 0 ? candidates : list, center);
        if (core) {
            coreContent(core);
        }
    }

    const main = list.filter((a) => a !== core && MAIN_KINDS.has(a.kind));
    const profile = roomTheme.profile;
    const floorY = Number.isFinite(room?.floorY) ? room.floorY : 0;
    const area = roomArea(room);
    const large = area > LARGE_ROOM.area;
    const isHigh = (a) => a.kind === "spot";
    const floodRange = (own) => Math.max(own ?? 0, Math.min(HIGH_BAY.maxRange, LARGE_ROOM.rangeDiagonal * roomDiagonal(room)));
    // VIS-6: the few high fixtures of a large room carry its light and hold the pool slots.
    const high = large ? main.filter(isHigh) : [];
    if (high.length > 0) {
        const flood = LARGE_ROOM.spotAreaGain * roomTheme.floorE * area / high.length;
        for (const anchor of high) {
            anchor.intensity = Math.max(anchor.intensity, flood);
            anchor.range = floodRange(anchor.range);
            anchor.priority = Math.max(anchor.priority ?? 0, LARGE_ROOM.floodPriority);
        }
        for (const anchor of list) {
            if (anchor !== core && anchor.kind === "emergency") anchor.priority = LARGE_ROOM.beaconPriority;
        }
    }

    if (profile === "emergency" && large && main.length > 0) {
        // VIS-6: a large room on emergency power stays readable.
        const origin = center ?? { x: main[0].x, z: main[0].z };
        const candidates = high.length ? high : main;
        const keep = closestTo(candidates, origin);
        // Round 2: keepShare of the main fixtures stay white (dimmed); farthest-first after
        // the central one, so the white lamps spread over the room instead of clustering.
        const keepCount = Math.max(1, Math.round(LARGE_EMERGENCY.keepShare * candidates.length));
        const byDistance = candidates.filter((a) => a !== keep)
            .sort((a, b) => ((b.x - origin.x) ** 2 + (b.z - origin.z) ** 2) - ((a.x - origin.x) ** 2 + (a.z - origin.z) ** 2) || String(a.id).localeCompare(String(b.id)));
        const white = new Set([keep]);
        for (let i = 0; white.size < keepCount && i < byDistance.length; i += 2) white.add(byDistance[i]);
        for (let i = 1; white.size < keepCount && i < byDistance.length; i += 2) white.add(byDistance[i]);
        const mainColor = roomTheme.mainColor ?? kelvinToHex(roomTheme.mainK, roomTheme.whiteK);
        const floor = candelaToThree(Math.max(LARGE_EMERGENCY.minCandela, roomTheme.emergency.cd));
        const lampIntensity = (anchor) => {
            const h = Math.max(0.5, anchor.y - floorY);
            const power = isHigh(anchor)
                ? Math.min(LARGE_EMERGENCY.floodE * area / main.length, mountIntensity(LARGE_EMERGENCY.maxFloorE, h))
                : mountIntensity(LARGE_EMERGENCY.emergencyFloorE, h);
            return Math.max(floor, power);
        };
        for (const anchor of main) {
            if (white.has(anchor)) {
                anchor.intensity = lampIntensity(anchor) * LARGE_EMERGENCY.keepPower;
                anchor.flicker = anchor === keep ? "faulty" : "none";
                anchor.dead = false;
            } else {
                const { range, priority, fixture } = anchor;
                const intensity = Math.max(floor, lampIntensity(anchor) * LARGE_EMERGENCY.emergencyPower);
                emergencyContent(anchor, roomTheme);
                anchor.color = mixHex(roomTheme.emergency.color, mainColor, LARGE_EMERGENCY.whiteMix);
                anchor.intensity = intensity;
                // The fixture keeps its housing, its reach (the 6 m beacon range ends in the air
                // below a 9–12 m ceiling) and its pool priority over the wall beacons.
                anchor.fixture = fixture;
                anchor.range = Math.max(anchor.range, range ?? 0);
                anchor.priority = Math.max(priority ?? 0, ANCHOR_LIGHTING.spot.priority);
                anchor.flicker = LARGE_EMERGENCY.flicker;
            }
        }
    } else if (profile === "dark" || profile === "emergency") {
        for (const anchor of main) {
            anchor.dead = true;
        }
        let emergency = list.filter((a) => a !== core && a.kind === "emergency");
        if (emergency.length === 0 && main.length > 0) {
            const converted = pick(main, random);
            emergencyContent(converted, roomTheme);
            emergency = [converted];
        }
        if (profile === "dark" && emergency.length > 1) {
            const keep = pick(emergency, random);
            for (const anchor of emergency) {
                anchor.dead = anchor !== keep;
            }
        }
    } else {
        const count = main.length;
        const deadRatio = Math.min(1, Math.max(0, roomTheme.deadRatio));
        const faultyRatio = Math.min(1, Math.max(0, roomTheme.faultyRatio));
        const deadCount = Math.min(count, stochasticRound(deadRatio * count, random));
        const faultyCount = Math.min(count - deadCount, stochasticRound(faultyRatio * count, random));
        const order = shuffled(main, random);
        for (let i = 0; i < order.length; i += 1) {
            if (i < deadCount) {
                order[i].dead = true;
            } else if (i < deadCount + faultyCount) {
                order[i].flicker = "faulty";
            }
        }
        // Safety net: a room never ends up without any light.
        if (!list.some(isLighting) && order.length > 0) {
            const revived = order.find((a) => a.dead) ?? order[0];
            revived.dead = false;
        }
        // Round 2: a second colour temperature. A hash share of the working ceiling fixtures
        // burns at accentK (no rng draw: the dead / faulty lottery of every room stays as it was).
        const accentRatio = roomTheme.mainColor ? 0 : Math.min(1, Math.max(0, roomTheme.accentRatio ?? 0));
        if (accentRatio > 0 && Number.isFinite(roomTheme.accentK) && roomTheme.accentK !== roomTheme.mainK) {
            const accentColor = kelvinToHex(roomTheme.accentK, roomTheme.whiteK);
            for (const anchor of main) {
                if (anchor.dead || anchor.kind === "wall") continue;
                if (accentShare(anchor.id) < accentRatio) {
                    anchor.color = accentColor;
                    anchor.accent = true;
                }
            }
        }
    }

    if (roomTheme.growLight && roomTheme.growLight.ratio > 0) {
        const ceilings = list.filter((a) => a !== core && a.kind === "ceiling" && !a.dead);
        const growCount = Math.round(roomTheme.growLight.ratio * ceilings.length);
        const order = shuffled(ceilings, random);
        for (let i = 0; i < growCount; i += 1) {
            order[i].color = roomTheme.growLight.color;
        }
    }

    if (room?.kind === "boss" && center) {
        const alive = main.filter((a) => !a.dead && (a.kind === "ceiling" || a.kind === "spot"));
        const central = closestTo(alive, center);
        if (central) {
            central.priority = Math.max(central.priority ?? 0, 2);
        }
    }

    for (const anchor of list) {
        if (anchor.dead) {
            anchor.intensity = 0;
            anchor.flicker = "none";
        }
        anchor.bake = anchor.flicker === "none" && !anchor.dead;
    }
    return list;
}

export function enrichAnchors(anchors, rooms, theme, rng) {
    if (!Array.isArray(anchors) || anchors.length === 0) {
        return [];
    }
    if (!theme) {
        throw new TypeError("enrichAnchors: theme is required");
    }
    const random = floatSource(rng);
    const roomList = Array.isArray(rooms) ? rooms : [];
    const roomById = new Map();
    for (const room of roomList) {
        if (room && !roomById.has(room.id)) {
            roomById.set(room.id, room);
        }
    }

    const groups = new Map();
    anchors.forEach((anchor, index) => {
        const key = anchor.roomId ?? null;
        if (!groups.has(key)) {
            groups.set(key, []);
        }
        groups.get(key).push(index);
    });

    const order = [];
    for (const room of roomById.values()) {
        if (groups.has(room.id)) {
            order.push(room.id);
        }
    }
    for (const key of groups.keys()) {
        if (!roomById.has(key)) {
            order.push(key);
        }
    }

    const out = new Array(anchors.length);
    for (const key of order) {
        const indices = groups.get(key);
        const enriched = enrichRoom(indices.map((i) => anchors[i]), roomById.get(key) ?? null, theme, random);
        indices.forEach((anchorIndex, i) => {
            out[anchorIndex] = enriched[i];
        });
    }
    return out;
}
