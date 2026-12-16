// [B] Prop recipes of the v7 station (02 §12.4). Every PropPlan of the generator
// (interior.props) becomes a few boxes and prisms written straight into the
// zone's WriterSet by material key, so the props of one zone are merged per
// material without mergeGeometries. Shapes stay inside the prop's AABB
// (w × d × h, which is also its collider); colliding props never leave it.
//
// Local frame of a prop: x across (width W), z deep (depth D), front at z = −D/2;
// rot k turns the front to [north, west, south, east][k] (yaw = k·π/2).
// Material keys: "crate", "console", "panel", "trim", "pipe", "glass", "hazard",
// "grate", "door", "foliage" (leaves, no emission), "screen" / "screenWarm" (cold and warm
// displays), "cryoGlass" (cryo pod hoods), "rubber" (planter substrate) and
// "fixture:<rgb hex>" for small light sources only (LEDs, beacons, lenses, the reactor).
// The named keys go to stream D's surfaceMaterial (SURFACE_SPECS, R4/VIS-9); without a spec
// D draws them as trim.
import { fixtureKey } from "./dressing.js";

export const PROP_KEYS = Object.freeze({
    foliage: "foliage",
    screen: "screen",
    screenWarm: "screenWarm",
    cryoGlass: "cryoGlass",
});

/** Substrate of the planters: stream D's matte black "rubber" surface (dark and rough under the grow lights). */
const SOIL_KEY = "rubber";
const SCREEN = 0x5fc8ff; // terminal beacon stick only (the displays use PROP_KEYS.screen)
const LED_BLUE = 0x3f7dff;
const LED_GREEN = 0x5dff8a;
const GROW = 0xff4fd8;
const SAMPLE = 0x7dff9a;
const CRYO = 0x8ff3ff;
const REACTOR = 0xff4030;
const BEACON = 0xffb347;

/** Deterministic 0..1 from a prop index and a salt (no Math.random). */
function hash01(index, salt) {
    let h = (Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(salt + 7, 0x85ebca6b)) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
    h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
    return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

/**
 * One leaning, tapered four-sided leaf blade: base square of half-size `b` centred on
 * (x0, y0, z0), top square of half-size `t` centred on (x1, y1, z1), both turned by `angle`.
 * Four side quads with outward flat normals (no caps: the top is a sliver, the base sits
 * in the soil). UVs in metres (u along the base edge, v = height).
 */
function leafBlade(writer, x0, z0, y0, x1, z1, y1, b, t, angle) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    // Corners of a square of half-size h around (x, z) in the blade's frame.
    const cornerX = (x, h, i) => x + ((i === 0 || i === 3 ? -h : h) * c - (i < 2 ? -h : h) * s);
    const cornerZ = (z, h, i) => z + ((i === 0 || i === 3 ? -h : h) * s + (i < 2 ? -h : h) * c);
    const mx = (x0 + x1) / 2;
    const my = (y0 + y1) / 2;
    const mz = (z0 + z1) / 2;
    const side = 2 * b;
    for (let i = 0; i < 4; i += 1) {
        const j = (i + 1) % 4;
        const p0 = [cornerX(x0, b, i), y0, cornerZ(z0, b, i)];
        const p1 = [cornerX(x0, b, j), y0, cornerZ(z0, b, j)];
        const p2 = [cornerX(x1, t, j), y1, cornerZ(z1, t, j)];
        const p3 = [cornerX(x1, t, i), y1, cornerZ(z1, t, i)];
        // Flat normal (p1 − p0) × (p3 − p0), flipped to point away from the blade's axis.
        const ux = p1[0] - p0[0];
        const uy = p1[1] - p0[1];
        const uz = p1[2] - p0[2];
        const vx = p3[0] - p0[0];
        const vy = p3[1] - p0[1];
        const vz = p3[2] - p0[2];
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        let nz = ux * vy - uy * vx;
        const fx = (p0[0] + p1[0] + p2[0] + p3[0]) / 4 - mx;
        const fy = (p0[1] + p1[1] + p2[1] + p3[1]) / 4 - my;
        const fz = (p0[2] + p1[2] + p2[2] + p3[2]) / 4 - mz;
        if (nx * fx + ny * fy + nz * fz < 0) {
            nx = -nx;
            ny = -ny;
            nz = -nz;
        }
        const len = Math.hypot(nx, ny, nz) || 1;
        writer.quad(p0, p1, p2, p3, [nx / len, ny / len, nz / len], [0, y0, side, y0, side, y1, 0, y1]);
    }
}

function clamp(value, lo, hi) {
    return value < lo ? lo : value > hi ? hi : value;
}

/** Writer facade that maps local prop coordinates to world boxes. */
class PropFrame {
    constructor(set, prop) {
        this.set = set;
        this.p = prop;
        const turned = prop.rot === 1 || prop.rot === 3;
        this.W = turned ? prop.d : prop.w;
        this.D = turned ? prop.w : prop.d;
        this.H = prop.h;
    }

    /** Local (x, z) → world (x, z) for quarter turns (exact, no trigonometry). */
    point(lx, lz) {
        const { x, z, rot } = this.p;
        switch (rot) {
            case 1: return [x + lz, z - lx];
            case 2: return [x - lx, z - lz];
            case 3: return [x - lz, z + lx];
            default: return [x + lx, z + lz];
        }
    }

    /** Local box [x0, x1] × [y0, y1] × [z0, z1] in material `key`. */
    box(key, x0, x1, y0, y1, z0, z1, faces) {
        const [ax, az] = this.point(x0, z0);
        const [bx, bz] = this.point(x1, z1);
        this.set.get(key).box(Math.min(ax, bx), Math.max(ax, bx), y0, y1, Math.min(az, bz), Math.max(az, bz), faces);
    }

    /** Vertical prism at local (lx, lz). */
    prism(key, lx, lz, radius, y0, y1, sides = 8, caps = true) {
        const [x, z] = this.point(lx, lz);
        this.set.get(key).prism(x, z, radius, y0, y1, sides, caps);
    }

    /**
     * Arched cover along the local x axis from x0 to x1 at local z: the upper half of a
     * horizontal cylinder of `radius` whose axis lies at height y.
     */
    arch(key, x0, x1, lz, y, radius, sides = 8) {
        const [ax, az] = this.point(x0, lz);
        const [bx, bz] = this.point(x1, lz);
        const writer = this.set.get(key);
        if (this.p.rot === 1 || this.p.rot === 3) writer.pipe("z", Math.min(az, bz), Math.max(az, bz), ax, y, radius, sides, Math.PI);
        else writer.pipe("x", Math.min(ax, bx), Math.max(ax, bx), az, y, radius, sides, Math.PI);
    }

    /**
     * Low-poly plant at local (lx, lz) on height y (VIS-9): `blades` leaning, tapered
     * four-sided blades fanned around the stem, each with its own lean, height and width
     * from hash01(index, salt + k). Deterministic; stays within ±(spread + 0.5·width) of
     * the stem and below y + height.
     */
    tuft(lx, lz, y, height, spread, width, blades, index, salt) {
        const writer = this.set.get(PROP_KEYS.foliage);
        const [cx, cz] = this.point(lx, lz);
        const turn = hash01(index, salt) * Math.PI * 2;
        const minX = this.p.x - this.p.w / 2;
        const maxX = this.p.x + this.p.w / 2;
        const minZ = this.p.z - this.p.d / 2;
        const maxZ = this.p.z + this.p.d / 2;
        for (let k = 0; k < blades; k += 1) {
            const r1 = hash01(index, salt + 11 * k + 1);
            const r2 = hash01(index, salt + 11 * k + 2);
            const r3 = hash01(index, salt + 11 * k + 3);
            const angle = turn + (k / blades) * Math.PI * 2 + (r1 - 0.5) * 0.9;
            const lean = spread * (0.45 + 0.55 * r2);
            const h = height * (0.55 + 0.45 * r3);
            const half = width * (0.35 + 0.3 * r1) * 0.5;
            const ox = Math.cos(angle);
            const oz = Math.sin(angle);
            // Base square around the stem (slightly offset outwards), tip pushed out by `lean`,
            // both kept inside the prop's footprint (its collider).
            const bx = clamp(cx + ox * half * 0.6, minX + half, maxX - half);
            const bz = clamp(cz + oz * half * 0.6, minZ + half, maxZ - half);
            const tx = clamp(bx + ox * lean, minX + half, maxX - half);
            const tz = clamp(bz + oz * lean, minZ + half, maxZ - half);
            leafBlade(writer, bx, bz, y, tx, tz, y + h, half, half * 0.18, angle);
        }
    }

    /** Pipe along the prop (local z) at local x and height y (the mirror of pipeX). */
    pipeZ(key, z0, z1, lx, y, radius, sides = 6, arc = Math.PI * 2) {
        const [ax, az] = this.point(lx, z0);
        const [bx, bz] = this.point(lx, z1);
        if (Math.abs(az - bz) > Math.abs(ax - bx)) this.set.get(key).pipe("z", Math.min(az, bz), Math.max(az, bz), ax, y, radius, sides, arc);
        else this.set.get(key).pipe("x", Math.min(ax, bx), Math.max(ax, bx), az, y, radius, sides, arc);
    }

    /** Arched cover along the local z axis (upper half of a horizontal cylinder). */
    archZ(key, z0, z1, lx, y, radius, sides = 8) {
        this.pipeZ(key, z0, z1, lx, y, radius, sides, Math.PI);
    }

    /** Pipe across the prop (local x) at local z and height y. */
    pipeX(key, x0, x1, lz, y, radius) {
        const [ax, az] = this.point(x0, lz);
        const [bx, bz] = this.point(x1, lz);
        if (Math.abs(ax - bx) > Math.abs(az - bz)) this.set.get(key).pipe("x", Math.min(ax, bx), Math.max(ax, bx), az, y, radius);
        else this.set.get(key).pipe("z", Math.min(az, bz), Math.max(az, bz), ax, y, radius);
    }
}

// --- recipes ---------------------------------------------------------------------

/** Second crate paint (rust orange): stream D's "crateAlt" surface, same program as "crate". */
const CRATE_ALT = "crateAlt";

/**
 * One cargo case inside [x0, x1] × [y0, y1] × [z0, z1] (round 2 of the realism review: the
 * bare light grey cubes read as placeholders). Painted body set back behind four dark
 * corner profiles, skids, an overhanging lid with a seam, and on some cases a hazard band
 * or a pale label plate. `salt` picks the paint and the marking deterministically.
 */
function cargoCase(f, x0, x1, y0, y1, z0, z1, index, salt) {
    const w = x1 - x0;
    const d = z1 - z0;
    const h = y1 - y0;
    const inset = Math.min(0.035, w * 0.04, d * 0.04);
    const post = Math.min(0.07, w * 0.09, d * 0.09);
    const lid = Math.min(0.09, h * 0.12);
    const skid = Math.min(0.06, h * 0.08);
    const key = hash01(index, salt) < 0.36 ? CRATE_ALT : "crate";
    f.box(key, x0 + inset, x1 - inset, y0 + skid, y1 - lid - 0.012, z0 + inset, z1 - inset, 63);
    f.box(key, x0, x1, y1 - lid, y1, z0, z1, 63);
    for (const sx of [0, 1]) {
        for (const sz of [0, 1]) {
            const px = sx ? x1 - post : x0;
            const pz = sz ? z1 - post : z0;
            f.box("trim", px, px + post, y0, y1 - lid, pz, pz + post);
        }
    }
    f.box("trim", x0 + w * 0.12, x0 + w * 0.3, y0, y0 + skid, z0 + inset, z1 - inset);
    f.box("trim", x1 - w * 0.3, x1 - w * 0.12, y0, y0 + skid, z0 + inset, z1 - inset);
    const mark = hash01(index, salt + 5);
    if (mark < 0.3 && h > 0.5) {
        // Hazard band around the body.
        const by = y0 + skid + (h - lid - skid) * 0.52;
        f.box("hazard", x0 + inset - 0.006, x1 - inset + 0.006, by, by + Math.min(0.14, h * 0.16), z0 + inset - 0.006, z1 - inset + 0.006);
    } else if (mark < 0.75 && h > 0.45) {
        // Pale label plates on two sides.
        const ly = y0 + skid + (h - lid - skid) * 0.5;
        const lh = Math.min(0.2, h * 0.22);
        const lw = Math.min(0.32, w * 0.3);
        f.box("panel", x0 + post + 0.05, x0 + post + 0.05 + lw, ly, ly + lh, z0 + inset - 0.006, z0 + inset);
        f.box("panel", x1 - inset, x1 - inset + 0.006, ly, ly + lh, z0 + post + 0.05, z0 + post + 0.05 + Math.min(0.32, d * 0.3));
    }
}

function crate(f, index = 0) {
    const { W, D, H } = f;
    cargoCase(f, -W / 2, W / 2, 0, H, -D / 2, D / 2, index, 21);
}

function crateStack(f, index) {
    const { W, D, H } = f;
    const lower = H / 2;
    cargoCase(f, -W / 2, W / 2, 0, lower, -D / 2, D / 2, index, 31);
    const shrink = 0.06 + hash01(index, 1) * 0.08;
    const dx = (hash01(index, 2) - 0.5) * 0.1;
    cargoCase(f, -W / 2 + shrink + dx, W / 2 - shrink + dx, lower, H - 0.05, -D / 2 + shrink, D / 2 - shrink, index, 41);
}

function rack(f, index) {
    const { W, D, H } = f;
    const post = 0.09;
    for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
            const x = sx * (W / 2 - post / 2);
            const z = sz * (D / 2 - post / 2);
            f.box("trim", x - post / 2, x + post / 2, 0, H, z - post / 2, z + post / 2);
        }
    }
    const levels = Math.max(2, Math.round(H / 1.05));
    for (let i = 0; i < levels; i += 1) {
        const y = 0.12 + (i * (H - 0.3)) / Math.max(1, levels - 1);
        f.box("trim", -W / 2, W / 2, y - 0.04, y, -D / 2 + 0.02, D / 2 - 0.02);
        if (i === levels - 1) continue;
        // Cargo on the shelf (2–3 boxes of varied size).
        let x = -W / 2 + 0.12;
        for (let k = 0; k < 3 && x < W / 2 - 0.4; k += 1) {
            const size = 0.45 + hash01(index, i * 7 + k) * 0.35;
            const height = Math.min(0.85, 0.35 + hash01(index, i * 11 + k) * 0.5);
            if (hash01(index, i * 13 + k) < 0.82) {
                const depth = Math.min(D - 0.12, size);
                const paint = hash01(index, i * 17 + k);
                f.box(paint < 0.4 ? CRATE_ALT : paint < 0.8 ? "crate" : "panel", x, Math.min(W / 2 - 0.08, x + size), y, y + height, -depth / 2, depth / 2, 63);
                f.box("trim", x - 0.005, Math.min(W / 2 - 0.075, x + size + 0.005), y + height * 0.72, y + height * 0.78, -depth / 2 - 0.005, depth / 2 + 0.005);
            }
            x += size + 0.1;
        }
    }
}

function loader(f) {
    const { W, D, H } = f;
    f.box("hazard", -W / 2, W / 2, 0.2, 1.0, -D / 2 + 0.6, D / 2);
    f.box("console", -W / 2 + 0.1, W / 2 - 0.1, 1.0, H, 0.1, D / 2);
    f.box("glass", -W / 2 + 0.15, W / 2 - 0.15, 1.25, H - 0.15, 0.05, 0.1);
    f.box("trim", -W / 2 + 0.15, -W / 2 + 0.35, 0.05, 0.12, -D / 2, -D / 2 + 0.7);
    f.box("trim", W / 2 - 0.35, W / 2 - 0.15, 0.05, 0.12, -D / 2, -D / 2 + 0.7);
    f.box("trim", -W / 2 + 0.1, W / 2 - 0.1, 0.1, 1.9, -D / 2 + 0.55, -D / 2 + 0.68);
    for (const sx of [-1, 1]) f.prism("console", sx * (W / 2 - 0.25), D / 2 - 0.4, 0.22, 0, 0.4, 8);
}

function machine(f, index) {
    const { W, D, H } = f;
    f.box("console", -W / 2, W / 2, 0, H * 0.78, -D / 2 + 0.05, D / 2);
    f.box("trim", -W / 2, W / 2, 0, 0.12, -D / 2, D / 2);
    // Front panel with a screen and indicator row.
    f.box("panel", -W / 2 + 0.15, W / 2 - 0.15, 0.6, H * 0.7, -D / 2, -D / 2 + 0.05);
    f.box(PROP_KEYS.screen, -W / 4, W / 4, 1.15, 1.6, -D / 2 - 0.01, -D / 2);
    f.box(fixtureKey(hash01(index, 3) < 0.5 ? LED_GREEN : BEACON), -W / 2 + 0.25, -W / 2 + 0.55, 0.85, 0.92, -D / 2 - 0.01, -D / 2);
    // Top unit: tank and pipes.
    f.prism("pipe", -W / 4, 0, Math.min(W, D) * 0.22, H * 0.78, H - 0.05, 10);
    f.box("console", 0.05, W / 2 - 0.1, H * 0.78, H - 0.25, -D / 4, D / 4);
    f.pipeX("pipe", -W / 2, W / 2, D / 2 - 0.2, H * 0.84, 0.08);
}

function sampleTank(f) {
    const { W, H } = f;
    const r = W / 2;
    f.prism("trim", 0, 0, r, 0, 0.3, 10);
    f.prism(fixtureKey(SAMPLE), 0, 0, r * 0.62, 0.3, H - 0.32, 10, false);
    f.prism("glass", 0, 0, r * 0.86, 0.3, H - 0.3, 12, false);
    f.prism("trim", 0, 0, r, H - 0.3, H, 10);
}

function controlColumn(f) {
    const { W, D, H } = f;
    f.box("console", -W / 2, W / 2, 0, H, -D / 2, D / 2);
    f.box(PROP_KEYS.screen, -W / 2 + 0.1, W / 2 - 0.1, 1.1, 1.7, -D / 2 - 0.01, -D / 2);
    f.box(fixtureKey(LED_GREEN), -W / 2 + 0.1, W / 2 - 0.1, H - 0.2, H - 0.14, -D / 2 - 0.01, -D / 2);
}

function telescope(f) {
    const { W, H } = f;
    f.prism("trim", 0, 0, W * 0.45, 0, 0.25, 8);
    f.prism("console", 0, 0, 0.12, 0.25, H * 0.65, 8);
    f.box("pipe", -0.2, 0.2, H * 0.62, H * 0.62 + 0.4, -W / 2 + 0.05, W / 2 - 0.05);
    f.box("glass", -0.16, 0.16, H * 0.64, H * 0.64 + 0.32, -W / 2 + 0.02, -W / 2 + 0.05);
}

function brokenTank(f) {
    const { W, H } = f;
    const r = W / 2 - 0.2;
    f.prism("trim", 0, 0, r + 0.15, 0, 0.5, 12);
    f.prism("trim", 0, 0, r + 0.15, H - 0.4, H, 12);
    // Shattered glass: only part of the perimeter stands.
    const sides = 12;
    const step = (Math.PI * 2) / sides;
    for (let i = 0; i < sides; i += 1) {
        if (i % 4 === 1 || i === 6) continue;
        const a0 = i * step;
        const a1 = a0 + step;
        const top = H - 0.4 - (i % 3) * 0.9;
        const [x0, z0] = f.point(Math.cos(a0) * r, Math.sin(a0) * r);
        const [x1, z1] = f.point(Math.cos(a1) * r, Math.sin(a1) * r);
        const nx = (x0 + x1) / 2 - f.p.x;
        const nz = (z0 + z1) / 2 - f.p.z;
        const len = Math.hypot(nx, nz) || 1;
        f.set.get("glass").quad([x0, 0.5, z0], [x1, 0.5, z1], [x1, top, z1], [x0, top, z0], [nx / len, 0, nz / len], [0, 0.5, 1, 0.5, 1, top, 0, top]);
    }
    f.set.get(fixtureKey(SAMPLE)).flat(f.p.x - r * 0.6, f.p.x + r * 0.6, f.p.z - r * 0.6, f.p.z + r * 0.6, 0.52, 1);
    for (let i = 0; i < 4; i += 1) {
        const a = (i + 0.5) * (Math.PI / 2);
        f.prism("pipe", Math.cos(a) * (r + 0.05), Math.sin(a) * (r + 0.05), 0.12, 0.5, H - 0.4, 6, false);
    }
}

function pipeCluster(f) {
    const { W, D, H } = f;
    const r = Math.min(W, D) * 0.18;
    f.prism("pipe", -W / 4, -D / 4, r, 0, H, 8, false);
    f.prism("pipe", W / 4, -D / 6, r * 0.8, 0, H, 8, false);
    f.prism("pipe", 0, D / 4, r * 1.1, 0, H, 8, false);
    for (const y of [0.4, H * 0.5, H - 0.6]) f.box("trim", -W / 2, W / 2, y, y + 0.12, -D / 2, D / 2);
}

function consoleDesk(f, index) {
    const { W, D, H } = f;
    f.box("console", -W / 2, W / 2, 0, 0.72, -D / 2 + 0.12, D / 2);
    f.box("trim", -W / 2, W / 2, 0, 0.1, -D / 2 + 0.1, D / 2);
    f.box("panel", -W / 2, W / 2, 0.72, 0.78, -D / 2, D / 2);
    f.box("console", -W / 2 + 0.05, W / 2 - 0.05, 0.78, H, D / 2 - 0.3, D / 2);
    f.box(hash01(index, 4) < 0.7 ? PROP_KEYS.screen : PROP_KEYS.screenWarm, -W / 2 + 0.12, W / 2 - 0.12, 0.84, H - 0.06, D / 2 - 0.31, D / 2 - 0.3);
    f.box(fixtureKey(LED_GREEN), -W / 2 + 0.2, -W / 2 + 0.5, 0.781, 0.79, -D / 2 + 0.1, -D / 2 + 0.25);
}

function terminal(f) {
    const { W, D, H } = f;
    f.box("console", -W / 2 + 0.1, W / 2 - 0.1, 0, 0.9, -D / 2 + 0.1, D / 2);
    f.box("hazard", -W / 2, W / 2, 0, 0.08, -D / 2, D / 2);
    f.box("console", -W / 2, W / 2, 0.9, H, -D / 2 + 0.1, D / 2);
    f.box(PROP_KEYS.screen, -W / 2 + 0.08, W / 2 - 0.08, 0.95, H - 0.05, -D / 2 + 0.09, -D / 2 + 0.1);
    // Beacon stick above the objective terminal: a light source, stays a fixture.
    f.box(fixtureKey(SCREEN), -0.05, 0.05, H, H + 0.6, -0.05, 0.05);
}

function table(f, index) {
    const { W, D, H } = f;
    const variant = f.p.variant;
    f.box("panel", -W / 2, W / 2, H - 0.05, H, -D / 2, D / 2, 63);
    if (variant === 2) {
        for (const sx of [-1, 1]) f.box("trim", sx * W / 4 - 0.08, sx * W / 4 + 0.08, 0, H - 0.05, -0.08, 0.08);
        f.box("trim", -W / 2 + 0.2, W / 2 - 0.2, 0, 0.05, -D / 2 + 0.2, D / 2 - 0.2);
        return;
    }
    for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
            const x = sx * (W / 2 - 0.06);
            const z = sz * (D / 2 - 0.06);
            f.box("trim", x - 0.04, x + 0.04, 0, H - 0.05, z - 0.04, z + 0.04);
        }
    }
    if (variant === 0) {
        // Lab bench: shelf below, instruments on top.
        f.box("panel", -W / 2 + 0.05, W / 2 - 0.05, 0.2, 0.24, -D / 2 + 0.05, D / 2 - 0.05);
        f.box("console", -W / 2 + 0.15, -W / 2 + 0.65, H, H + 0.35, -0.2, 0.25);
        f.box(PROP_KEYS.screen, -W / 2 + 0.2, -W / 2 + 0.6, H + 0.12, H + 0.3, -0.21, -0.2);
        if (hash01(index, 5) < 0.6) f.prism("glass", W / 4, 0, 0.12, H, H + 0.3, 8);
    }
}

function cabinet(f) {
    const { W, D, H } = f;
    if (f.p.variant === 1) {
        // Fume hood.
        f.box("panel", -W / 2, W / 2, 0, 0.9, -D / 2, D / 2);
        f.box("console", -W / 2, W / 2, 0.9, 0.95, -D / 2, D / 2);
        f.box("glass", -W / 2 + 0.05, W / 2 - 0.05, 0.95, H - 0.5, -D / 2, -D / 2 + 0.04);
        f.box("console", -W / 2, W / 2, 0.95, H - 0.5, D / 2 - 0.1, D / 2);
        f.box("console", -W / 2, W / 2, H - 0.5, H, -D / 2, D / 2);
        f.box(fixtureKey(LED_GREEN), -W / 2 + 0.1, -W / 2 + 0.3, H - 0.35, H - 0.28, -D / 2 - 0.01, -D / 2);
        return;
    }
    f.box("panel", -W / 2, W / 2, 0, H, -D / 2 + 0.02, D / 2);
    f.box("trim", -0.01, 0.01, 0.1, H - 0.1, -D / 2, -D / 2 + 0.02);
    f.box("trim", -W / 2 + 0.05, W / 2 - 0.05, H - 0.15, H - 0.12, -D / 2, -D / 2 + 0.02);
}

function bed(f, index) {
    const { W, D } = f;
    // Head at the back (z = +D/2).
    f.box("trim", -W / 2, W / 2, 0.18, 0.4, -D / 2, D / 2);
    for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) f.box("trim", sx * (W / 2 - 0.05) - 0.03, sx * (W / 2 - 0.05) + 0.03, 0, 0.18, sz * (D / 2 - 0.08) - 0.03, sz * (D / 2 - 0.08) + 0.03);
    }
    f.box("panel", -W / 2 + 0.04, W / 2 - 0.04, 0.4, 0.58, -D / 2 + 0.04, D / 2 - 0.04);
    f.box("panel", -W / 2 + 0.12, W / 2 - 0.12, 0.58, 0.68, D / 2 - 0.5, D / 2 - 0.1);
    f.box("console", -W / 2, W / 2, 0.18, 0.75, D / 2 - 0.06, D / 2);
    if (hash01(index, 6) < 0.35) f.box(fixtureKey(LED_GREEN), -0.15, 0.15, 0.62, 0.7, D / 2 - 0.07, D / 2 - 0.06);
}

function cryoPod(f) {
    const { W, D, H } = f;
    const rim = 0.62;
    // Arched hood over the bed (VIS-9: was a flat glowing slab, then a flat box): a half cylinder
    // between the head unit and a foot plate, with two hoops. Stays inside the prop's box.
    const radius = Math.max(0.1, Math.min(D / 2 - 0.06, H - 0.04 - rim));
    const head = -W / 2 + 0.25;
    const foot = W / 2 - 0.06;
    f.box("console", -W / 2, W / 2, 0, 0.55, -D / 2, D / 2);
    f.box("trim", -W / 2, W / 2, 0.55, rim, -D / 2, D / 2);
    // Padded bed inside the pod and a small status LED on the head unit.
    f.box("panel", -W / 2 + 0.3, W / 2 - 0.15, rim, 0.7, -D / 2 + 0.14, D / 2 - 0.14);
    f.arch(PROP_KEYS.cryoGlass, head, foot, 0, rim, radius, 10);
    for (const t of [0.34, 0.68]) {
        const x = head + (foot - head) * t;
        f.arch("trim", x - 0.03, x + 0.03, 0, rim, radius + 0.015, 10);
    }
    f.box("trim", foot, W / 2, rim, rim + radius * 0.92, -radius, radius);
    f.box("console", -W / 2, head, 0.55, H, -D / 2, D / 2);
    f.box(fixtureKey(CRYO), head, head + 0.02, H - 0.2, H - 0.14, -0.12, 0.12);
}

function bunk(f) {
    const { W, D, H } = f;
    for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
            const x = sx * (W / 2 - 0.04);
            const z = sz * (D / 2 - 0.04);
            f.box("trim", x - 0.04, x + 0.04, 0, H, z - 0.04, z + 0.04);
        }
    }
    for (const y of [0.35, 1.3]) {
        f.box("trim", -W / 2, W / 2, y, y + 0.08, -D / 2, D / 2);
        f.box("panel", -W / 2 + 0.05, W / 2 - 0.05, y + 0.08, y + 0.22, -D / 2 + 0.05, D / 2 - 0.05);
    }
    f.box("trim", -W / 2, W / 2, H - 0.06, H, D / 2 - 0.06, D / 2);
}

function locker(f) {
    const { W, D, H } = f;
    f.box("panel", -W / 2, W / 2, 0.05, H, -D / 2 + 0.02, D / 2);
    f.box("trim", -W / 2, W / 2, 0, 0.05, -D / 2, D / 2);
    for (let i = 0; i < 4; i += 1) f.box("trim", -W / 2 + 0.12, W / 2 - 0.12, H - 0.3 - i * 0.06, H - 0.28 - i * 0.06, -D / 2, -D / 2 + 0.02);
}

function seatBench(f) {
    const { W, D, H } = f;
    f.box("panel", -W / 2, W / 2, H - 0.08, H, -D / 2, D / 2);
    for (const sx of [-1, 1]) f.box("trim", sx * (W / 2 - 0.2) - 0.05, sx * (W / 2 - 0.2) + 0.05, 0, H - 0.08, -D / 2 + 0.05, D / 2 - 0.05);
}

function bench(f, index) {
    const { W, D, H } = f;
    if (f.p.variant === 2) {
        // Conveyor.
        for (const sx of [-1, 1]) f.box("trim", -W / 2, W / 2, 0.3, H, sx * (D / 2 - 0.05) - 0.05, sx * (D / 2 - 0.05) + 0.05);
        f.box("console", -W / 2, W / 2, H - 0.12, H - 0.04, -D / 2 + 0.1, D / 2 - 0.1);
        for (let x = -W / 2 + 0.6; x < W / 2; x += 1.2) f.box("trim", x - 0.05, x + 0.05, 0, 0.3, -D / 2 + 0.05, D / 2 - 0.05);
        for (let x = -W / 2 + 0.5; x < W / 2 - 0.6; x += 1.6) {
            if (hash01(index, Math.round(x * 10)) < 0.5) f.box("crate", x, x + 0.7, H - 0.04, H + 0.5, -0.3, 0.3, 63);
        }
        return;
    }
    // Serving counter.
    f.box("console", -W / 2, W / 2, 0, H - 0.06, -D / 2 + 0.1, D / 2);
    f.box("panel", -W / 2, W / 2, H - 0.06, H, -D / 2, D / 2);
    f.box("trim", -W / 2, W / 2, 0, 0.12, -D / 2 + 0.06, -D / 2 + 0.1);
    f.box(PROP_KEYS.screenWarm, -W / 2 + 0.3, W / 2 - 0.3, H - 0.3, H - 0.2, -D / 2 + 0.09, -D / 2 + 0.1);
}

function vending(f) {
    const { W, D, H } = f;
    f.box("console", -W / 2, W / 2, 0, H, -D / 2 + 0.04, D / 2);
    f.box(PROP_KEYS.screenWarm, -W / 2 + 0.1, W / 2 - 0.3, 0.8, H - 0.15, -D / 2 + 0.03, -D / 2 + 0.04);
    f.box("trim", W / 2 - 0.25, W / 2 - 0.08, 0.9, 1.3, -D / 2, -D / 2 + 0.04);
    f.box("trim", -W / 2 + 0.1, W / 2 - 0.1, 0.25, 0.45, -D / 2, -D / 2 + 0.04);
}

function serverRack(f, index) {
    const { W, D, H } = f;
    // Round 2 (realism review): the rack was one black box with six 3 cm strips. Frame of
    // dark posts, a recessed stack of drive units with status LEDs and seams, a perforated
    // front door over the lower half, vents on top and a cable bundle on the back.
    const front = -D / 2;
    const post = 0.05;
    f.box("console", -W / 2 + 0.02, W / 2 - 0.02, 0.06, H - 0.08, front + 0.09, D / 2 - 0.03);
    f.box("trim", -W / 2, W / 2, 0, 0.06, front, D / 2);
    f.box("trim", -W / 2, W / 2, H - 0.08, H, front, D / 2);
    for (const sx of [-1, 1]) {
        const x = sx * (W / 2 - post / 2);
        f.box("trim", x - post / 2, x + post / 2, 0.06, H - 0.08, front, front + 0.1);
        f.box("trim", x - post / 2, x + post / 2, 0.06, H - 0.08, D / 2 - 0.1, D / 2);
    }
    const units = 11;
    const pitch = (H - 0.3) / units;
    for (let i = 0; i < units; i += 1) {
        const y = 0.12 + i * pitch;
        // Unit face (slightly proud of the recess) with a seam above it.
        f.box("console", -W / 2 + post + 0.01, W / 2 - post - 0.01, y, y + pitch - 0.03, front + 0.06, front + 0.09);
        if (hash01(index, i + 40) < 0.8) {
            const color = hash01(index, i) < 0.14 ? BEACON : hash01(index, i + 20) < 0.5 ? LED_GREEN : LED_BLUE;
            const x = -W / 2 + post + 0.05;
            f.box(fixtureKey(color), x, x + 0.04 + hash01(index, i + 9) * 0.16, y + pitch * 0.35, y + pitch * 0.35 + 0.018, front + 0.052, front + 0.06);
        }
        // Drive handles on the right.
        f.box("pipe", W / 2 - post - 0.16, W / 2 - post - 0.05, y + pitch * 0.3, y + pitch * 0.5, front + 0.045, front + 0.06);
    }
    // Perforated door over the lower two thirds (alpha-tested grate), hinged on the left.
    f.box("grate", -W / 2 + post, W / 2 - post, 0.1, H * 0.36, front + 0.012, front + 0.02, 63);
    f.box("trim", -W / 2 + post, W / 2 - post, H * 0.36, H * 0.36 + 0.03, front + 0.005, front + 0.03);
    // Top vents and the cable bundle going up the back.
    f.box("grate", -W / 2 + 0.1, W / 2 - 0.1, H, H + 0.012, -D / 4, D / 4, 63);
    f.prism("rubber", -W / 4, D / 2 - 0.09, 0.05, H - 0.08, H + 0.5, 6, false);
    f.prism("rubber", W / 6, D / 2 - 0.09, 0.035, H - 0.08, H + 0.5, 6, false);
}

function wallScreen(f) {
    const { W, D, H } = f;
    const y0 = 1.1;
    const y1 = y0 + H;
    f.box("trim", -W / 2, W / 2, y0 - 0.08, y1 + 0.08, D / 2 - 0.1, D / 2);
    f.box(PROP_KEYS.screen, -W / 2 + 0.08, W / 2 - 0.08, y0, y1, D / 2 - 0.11, D / 2 - 0.1);
}

function planter(f, index) {
    const { W, D, H } = f;
    // Trough below the soil line, dark substrate inside the rims (VIS-9: no white top).
    f.box("panel", -W / 2, W / 2, 0, H - 0.18, -D / 2, D / 2);
    f.box("trim", -W / 2, W / 2, H - 0.18, H, -D / 2, -D / 2 + 0.06);
    f.box("trim", -W / 2, W / 2, H - 0.18, H, D / 2 - 0.06, D / 2);
    f.box("trim", -W / 2, -W / 2 + 0.06, H - 0.18, H, -D / 2 + 0.06, D / 2 - 0.06);
    f.box("trim", W / 2 - 0.06, W / 2, H - 0.18, H, -D / 2 + 0.06, D / 2 - 0.06);
    f.box(SOIL_KEY, -W / 2 + 0.06, W / 2 - 0.06, H - 0.18, H - 0.12, -D / 2 + 0.06, D / 2 - 0.06);
    // Two staggered rows of plants of varied size (VIS-9: no glowing boxes).
    const n = Math.max(2, Math.round(W / 0.45));
    const rows = D >= 0.7 ? 2 : 1;
    for (let r = 0; r < rows; r += 1) {
        const lz = rows === 1 ? 0 : (r === 0 ? -1 : 1) * D * 0.2;
        for (let i = 0; i < n; i += 1) {
            const k = r * 97 + i;
            const x = -W / 2 + (i + 0.5 + (r ? 0.5 : 0)) * (W / n);
            if (x > W / 2 - 0.15) continue;
            const height = 0.3 + hash01(index, k * 5 + 1) * 0.4;
            const spread = Math.min(0.2, D * 0.25) * (0.7 + 0.6 * hash01(index, k * 5 + 2));
            const blades = 4 + Math.floor(hash01(index, k * 5 + 3) * 3);
            f.tuft(x, lz, H - 0.12, height, spread, 0.16, blades, index, k * 37 + 5);
        }
    }
}

function growTower(f, index) {
    const { W, D, H } = f;
    f.box("trim", -0.12, 0.12, 0, H, -0.12, 0.12);
    for (let i = 0; i < 4; i += 1) {
        const y = 0.35 + i * 0.65;
        f.box("panel", -W / 2, W / 2, y, y + 0.08, -D / 2, D / 2);
        // A row of small seedlings per tray (≤ 0.42 m, under the next tray).
        const n = Math.max(2, Math.round(W / 0.32));
        for (let k = 0; k < n; k += 1) {
            const x = -W / 2 + (k + 0.5) * (W / n);
            const lz = (hash01(index, i * 31 + k) - 0.5) * D * 0.3;
            const height = 0.18 + hash01(index, i * 31 + k + 7) * 0.2;
            f.tuft(x, lz, y + 0.08, height, Math.min(0.12, D * 0.2), 0.1, 4, index, i * 131 + k * 17 + 3);
        }
    }
    f.box(fixtureKey(GROW), -W / 2, W / 2, H - 0.12, H - 0.06, -0.08, 0.08);
}

function suitRack(f) {
    const { W, D, H } = f;
    f.box("trim", -W / 2, W / 2, H - 0.08, H, D / 2 - 0.1, D / 2);
    f.box("trim", -W / 2, -W / 2 + 0.06, 0, H, D / 2 - 0.1, D / 2);
    f.box("trim", W / 2 - 0.06, W / 2, 0, H, D / 2 - 0.1, D / 2);
    for (const sx of [-1, 1]) {
        const x = sx * W / 4;
        f.box("hazard", x - 0.22, x + 0.22, 0.75, 1.55, -D / 2 + 0.1, D / 2 - 0.12);
        f.box("panel", x - 0.2, x + 0.2, 0.05, 0.75, -D / 2 + 0.15, D / 2 - 0.15);
        f.box("glass", x - 0.15, x + 0.15, 1.55, 1.85, -D / 2 + 0.1, D / 2 - 0.15, 63);
    }
}

function container(f, index, ceiling) {
    const { W, D } = f;
    const hanging = f.p.variant === 1;
    const y0 = hanging ? Math.max(3.4, Math.min(ceiling - 3.2, 5.5)) : 0;
    const H = f.p.variant === 1 ? 2.6 : f.H;
    const y1 = y0 + H;
    // Painted shipping container (round 2: was a light grey box with dark ribs that read as
    // a row of blank white panels): corrugated body set back in a dark frame, corner
    // castings, a door end with locking bars and a pale marking plate.
    const key = hash01(index, 3) < 0.5 ? CRATE_ALT : "crate";
    const frame = 0.1;
    f.box(key, -W / 2 + 0.03, W / 2 - 0.03, y0 + frame, y1 - frame, -D / 2 + 0.03, D / 2 - 0.03, 63);
    f.box("trim", -W / 2, W / 2, y0, y0 + frame, -D / 2, D / 2, 63);
    f.box("trim", -W / 2, W / 2, y1 - frame, y1, -D / 2, D / 2, 63);
    for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
            const x = sx * (W / 2 - frame / 2);
            const z = sz * (D / 2 - frame / 2);
            f.box("trim", x - frame / 2, x + frame / 2, y0, y1, z - frame / 2, z + frame / 2);
        }
    }
    const longX = W >= D;
    const long = longX ? W : D;
    const short = longX ? D : W;
    // Door end: two leaves with four locking bars; the other end stays plain.
    for (const k of [-1.5, -0.5, 0.5, 1.5]) {
        const t = k * short * 0.2;
        if (longX) f.box("pipe", -long / 2 - 0.02, -long / 2 + 0.03, y0 + 0.2, y1 - 0.2, t - 0.025, t + 0.025);
        else f.box("pipe", t - 0.025, t + 0.025, y0 + 0.2, y1 - 0.2, -long / 2 - 0.02, -long / 2 + 0.03);
    }
    // Marking plates on both long sides.
    const plateY = y0 + H * 0.58;
    for (const side of [-1, 1]) {
        const a = long * 0.18;
        if (longX) f.box("panel", a, a + 0.9, plateY, plateY + 0.45, side * (short / 2 - 0.03) - 0.008, side * (short / 2 - 0.03) + 0.008);
        else f.box("panel", side * (short / 2 - 0.03) - 0.008, side * (short / 2 - 0.03) + 0.008, plateY, plateY + 0.45, a, a + 0.9);
    }
    if (hanging) {
        for (const sx of [-1, 1]) {
            const lx = longX ? sx * W / 3 : 0;
            const lz = longX ? 0 : sx * D / 3;
            f.box("trim", lx - 0.03, lx + 0.03, y1, ceiling, lz - 0.03, lz + 0.03);
        }
    } else if (hash01(index, 8) < 0.5) {
        f.box("hazard", -W / 2 - 0.02, W / 2 + 0.02, 0, 0.3, -D / 2 - 0.02, D / 2 + 0.02);
    }
}

function toolRack(f, index) {
    const { W, D, H } = f;
    f.box("panel", -W / 2, W / 2, 0.4, H, D / 2 - 0.06, D / 2);
    f.box("trim", -W / 2, W / 2, 0, 0.9, -D / 2, D / 2);
    for (let i = 0; i < 5; i += 1) {
        const x = -W / 2 + 0.15 + i * (W - 0.3) / 4;
        const h = 0.25 + hash01(index, i) * 0.4;
        f.box(i % 2 ? "pipe" : "hazard", x - 0.04, x + 0.04, 1.2, 1.2 + h, D / 2 - 0.12, D / 2 - 0.06);
    }
}

function escapePod(f) {
    const { W, H } = f;
    const r = W / 2 - 0.05;
    f.prism("trim", 0, 0, r, 0, 0.25, 10);
    f.prism("panel", 0, 0, r * 0.92, 0.25, H - 0.35, 10);
    f.prism("hazard", 0, 0, r * 0.95, 0.9, 1.1, 10, false);
    f.prism("console", 0, 0, r * 0.7, H - 0.35, H, 10);
    f.box("glass", -0.3, 0.3, 1.4, 1.9, -r * 0.95, -r * 0.88);
    f.box(fixtureKey(LED_GREEN), -0.2, 0.2, H - 0.3, H - 0.24, -r * 0.92, -r * 0.88);
}

function pillar(f) {
    const { W, D, H } = f;
    f.box("console", -W / 2 + 0.1, W / 2 - 0.1, 0, H, -D / 2 + 0.1, D / 2 - 0.1);
    f.box("hazard", -W / 2, W / 2, 0, 0.9, -D / 2, D / 2);
    for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
            const x = sx * (W / 2 - 0.08);
            const z = sz * (D / 2 - 0.08);
            f.box("trim", x - 0.08, x + 0.08, 0.9, H, z - 0.08, z + 0.08);
        }
    }
}

function catwalk(f) {
    const { W, D, H } = f;
    f.box("grate", -W / 2, W / 2, H - 0.06, H, -D / 2, D / 2, 63);
    f.box("trim", -W / 2, W / 2, H - 0.2, H - 0.06, -D / 2, -D / 2 + 0.1);
    f.box("trim", -W / 2, W / 2, H - 0.2, H - 0.06, D / 2 - 0.1, D / 2);
    f.box("trim", -W / 2, W / 2, H + 1.0, H + 1.05, -D / 2, -D / 2 + 0.05);
    for (let x = -W / 2; x <= W / 2 + 1e-6; x += 1.6) f.box("trim", x - 0.03, x + 0.03, H, H + 1.05, -D / 2, -D / 2 + 0.05);
}

function shuttle(f, index) {
    const { W, D, H } = f;
    if (f.p.variant === 1) {
        f.box("panel", -W / 2, W / 2, H - 0.5, H - 0.25, -D / 2 + 0.4, D / 2 - 0.4, 63);
        f.box("console", -W / 2 + 0.4, W / 2 - 0.4, H - 0.56, H - 0.5, -D / 2 + 0.5, D / 2 - 0.5, 63);
        f.box("trim", -W / 2 + 0.4, W / 2 - 0.4, H - 0.47, H - 0.28, -D / 2 + 0.3, -D / 2 + 0.42, 63);
        f.box("hazard", -W / 2, -W / 2 + 0.4, H - 0.52, H - 0.23, -D / 2 + 0.4, D / 2 - 0.4, 63);
        f.box("hazard", W / 2 - 0.4, W / 2, H - 0.52, H - 0.23, -D / 2 + 0.4, D / 2 - 0.4, 63);
        for (const sx of [-1, 1]) f.box("trim", sx * W / 3 - 0.08, sx * W / 3 + 0.08, 0, H - 0.5, -0.08, 0.08);
        return;
    }
    if (f.p.variant === 2) {
        // Shuttle under repair with scaffolding.
        f.box("panel", -W / 3, W / 3, 0.8, H - 0.6, -D / 3, D / 3);
        f.box("console", -W / 3 - 0.3, W / 3 + 0.3, 0.8, 1.2, -D / 3 - 0.3, D / 3 + 0.3);
        f.box("glass", -W / 6, W / 6, H - 1.3, H - 0.7, -D / 3 - 0.05, -D / 3);
        for (const sx of [-1, 1]) {
            for (const sz of [-1, 1]) f.box("trim", sx * (W / 2 - 0.1) - 0.05, sx * (W / 2 - 0.1) + 0.05, 0, H, sz * (D / 2 - 0.1) - 0.05, sz * (D / 2 - 0.1) + 0.05);
        }
        f.box("grate", -W / 2, W / 2, 2.2, 2.26, -D / 2, -D / 2 + 0.8, 63);
        f.box("trim", -W / 2, W / 2, H - 0.1, H, -D / 2, D / 2 + 0, 63);
        f.prism("pipe", W / 4, D / 2 - 0.5, 0.35, 0.8, 1.6, 10);
        return;
    }
    // Shuttle body (long along local z; round 2 of the realism review: was a stack of white
    // boxes): dark heat-shield belly, a hull with a rounded roof, a tapered nose with a dark
    // tip and a cockpit canopy, a dorsal spine and fin, two engine nacelles with nozzles at
    // the stern, landing struts with feet and a marking stripe.
    const bodyTop = H - 0.5;
    const half = W / 2;
    const z0 = -D / 2 + 3; // nose joint
    const z1 = D / 2 - 1.4; // stern bulkhead
    const roofR = half - 0.15;
    const shoulder = bodyTop - roofR * 0.55;
    f.box("console", -half + 0.25, half - 0.25, 0.9, 1.08, z0 - 0.6, z1);
    f.box("panel", -half + 0.12, half - 0.12, 1.08, shoulder, z0, z1);
    f.archZ("panel", z0, z1, 0, shoulder, roofR, 10);
    f.box("trim", -0.22, 0.22, shoulder + roofR - 0.06, shoulder + roofR + 0.1, z0 + 0.8, z1 - 0.4);
    // Marking stripe and service hatches along the flanks.
    f.box("hazard", -half + 0.1, half - 0.1, 1.7, 1.92, z0 + 0.4, z1 - 2.2);
    for (const sx of [-1, 1]) {
        f.box("trim", sx * (half - 0.12) - 0.012, sx * (half - 0.12) + 0.012, 2.15, 3.0, -0.6, 0.5);
        f.box("door", sx * (half - 0.12) - 0.02, sx * (half - 0.12) + 0.02, 1.2, 2.1, 1.2, 2.3);
    }
    // Nose: three tapering sections, dark tip, canopy.
    f.box("panel", -half + 0.3, half - 0.3, 1.1, shoulder + roofR * 0.55, z0 - 1.0, z0);
    f.box("panel", -half + 0.55, half - 0.55, 1.2, shoulder + roofR * 0.2, z0 - 1.9, z0 - 1.0);
    f.box("console", -half + 0.85, half - 0.85, 1.35, shoulder - 0.25, z0 - 2.5, z0 - 1.9);
    f.box("glass", -half + 0.5, half - 0.5, shoulder + roofR * 0.1, shoulder + roofR * 0.62, z0 - 1.05, z0 - 0.2);
    f.box("trim", -half + 0.45, half - 0.45, shoulder + roofR * 0.62, shoulder + roofR * 0.7, z0 - 1.1, z0 - 0.15);
    // Stern: bulkhead, two nacelles with dark nozzles, fin.
    f.box("console", -half + 0.2, half - 0.2, 1.0, shoulder + roofR * 0.6, z1, z1 + 0.25);
    for (const sx of [-1, 1]) {
        const ex = sx * (half - 0.75);
        f.pipeZ("pipe", z1 - 2.4, z1 + 0.9, ex, 2.0, 0.62, 10);
        f.pipeZ("console", z1 + 0.9, z1 + 1.35, ex, 2.0, 0.5, 10);
        f.pipeZ("trim", z1 + 0.86, z1 + 0.94, ex, 2.0, 0.68, 10);
    }
    f.box("console", -0.08, 0.08, shoulder + roofR - 0.1, H, z1 - 2.6, z1 - 0.2);
    f.box("trim", -0.1, 0.1, H - 0.12, H, z1 - 2.7, z1 - 0.9);
    // Landing gear: nose strut and two main struts with feet.
    f.box("trim", -0.07, 0.07, 0.06, 0.95, z0 - 0.55, z0 - 0.41);
    f.prism("console", 0, z0 - 0.48, 0.2, 0, 0.08, 8);
    for (const sx of [-1, 1]) {
        const lx = sx * (half - 0.55);
        f.box("trim", lx - 0.08, lx + 0.08, 0.06, 0.95, D / 6 - 0.08, D / 6 + 0.08);
        f.box("pipe", lx - 0.035, lx + 0.035, 0.35, 1.0, D / 6 - 0.6, D / 6 - 0.53);
        f.prism("console", lx, D / 6, 0.26, 0, 0.08, 8);
    }
    f.box(fixtureKey(BEACON), -0.08, 0.08, H, H + 0.1, z1 - 1.9, z1 - 1.74);
    void index;
}

function reactorColumn(f) {
    const { W, D, H } = f;
    const r = Math.min(W, D) / 2 - 0.15;
    f.prism("trim", 0, 0, r + 0.1, 0, 0.6, 12);
    f.prism("pipe", 0, 0, r * 0.8, 0.6, H, 12, false);
    for (let y = 1.4; y < H - 0.5; y += 1.6) f.prism(fixtureKey(REACTOR), 0, 0, r * 0.84, y, y + 0.28, 12, false);
    f.prism("trim", 0, 0, r + 0.1, H - 0.5, H, 12, false);
    for (const sx of [-1, 1]) {
        f.prism("pipe", sx * (W / 2 - 0.4), 0, 0.3, 0, H, 8, false);
        for (let y = 1; y < H; y += 2.5) f.box("trim", Math.min(sx * r, sx * (W / 2 - 0.4)), Math.max(sx * r, sx * (W / 2 - 0.4)), y, y + 0.2, -0.15, 0.15);
    }
}

function railing(f) {
    const { W, D, H } = f;
    const pit = f.set.get(fixtureKey(REACTOR));
    const [ax, az] = f.point(-W / 2 + 0.3, -D / 2 + 0.3);
    const [bx, bz] = f.point(W / 2 - 0.3, D / 2 - 0.3);
    pit.flat(Math.min(ax, bx), Math.max(ax, bx), Math.min(az, bz), Math.max(az, bz), 0.012, 1);
    f.box("hazard", -W / 2, W / 2, 0, 0.02, -D / 2, -D / 2 + 0.25);
    f.box("hazard", -W / 2, W / 2, 0, 0.02, D / 2 - 0.25, D / 2);
    // Posts and two rails on all four sides.
    const rails = [
        [-W / 2, W / 2, -D / 2, -D / 2 + 0.06],
        [-W / 2, W / 2, D / 2 - 0.06, D / 2],
        [-W / 2, -W / 2 + 0.06, -D / 2, D / 2],
        [W / 2 - 0.06, W / 2, -D / 2, D / 2],
    ];
    for (const [x0, x1, z0, z1] of rails) {
        f.box("trim", x0, x1, H - 0.06, H, z0, z1);
        f.box("trim", x0, x1, H * 0.5 - 0.03, H * 0.5 + 0.03, z0, z1);
    }
    for (let x = -W / 2; x <= W / 2 + 1e-6; x += 1.5) {
        f.box("trim", x - 0.04, x + 0.04, 0, H, -D / 2, -D / 2 + 0.08);
        f.box("trim", x - 0.04, x + 0.04, 0, H, D / 2 - 0.08, D / 2);
    }
}

const MACHINES = [machine, sampleTank, controlColumn, telescope, brokenTank];

/**
 * Writes all props into the zone WriterSets.
 * @param {object} plan StationPlan (interior.props, rooms)
 * @param {Array<import("./geometry-writer.js").WriterSet>} sets one per zone
 * @returns {{ props: number }}
 */
export function buildProps(plan, sets) {
    let count = 0;
    for (const prop of plan.interior?.props ?? []) {
        const set = sets[prop.roomIndex];
        const zone = plan.rooms[prop.roomIndex];
        if (!set || !zone || !(prop.h > 0)) continue;
        const f = new PropFrame(set, prop);
        const index = prop.index ?? count;
        switch (prop.kind) {
            case "crate": crate(f, index); break;
            case "crateStack": crateStack(f, index); break;
            case "rack": rack(f, index); break;
            case "loader": loader(f); break;
            case "machine": (MACHINES[prop.variant] ?? machine)(f, index); break;
            case "pipeCluster": pipeCluster(f); break;
            case "console": consoleDesk(f, index); break;
            case "terminal": terminal(f); break;
            case "table": table(f, index); break;
            case "cabinet": cabinet(f); break;
            case "bed": bed(f, index); break;
            case "cryoPod": cryoPod(f); break;
            case "bunk": bunk(f); break;
            case "locker": locker(f); break;
            case "seatBench": seatBench(f); break;
            case "bench": bench(f, index); break;
            case "vendingMachine": vending(f); break;
            case "serverRack": serverRack(f, index); break;
            case "wallScreen": wallScreen(f); break;
            case "planter": planter(f, index); break;
            case "growTower": growTower(f, index); break;
            case "suitRack": suitRack(f); break;
            case "container": container(f, index, zone.ceilingY); break;
            case "toolRack": toolRack(f, index); break;
            case "escapePod": escapePod(f); break;
            case "pillar": pillar(f); break;
            case "catwalk": catwalk(f); break;
            case "shuttle": shuttle(f, index); break;
            case "reactorColumn": reactorColumn(f); break;
            case "railing": railing(f); break;
            default: f.box("console", -f.W / 2, f.W / 2, 0, f.H, -f.D / 2, f.D / 2); break;
        }
        count += 1;
    }
    return { props: count };
}
