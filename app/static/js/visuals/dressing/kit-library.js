// [D] Kit geometry of the station dressing (04 §8.2). Pure: no three, no DOM.
// Every plan item of kit-placer.js becomes a few boxes, cylinders, tori and
// tubes written straight into MeshData buffers per material key (no per-part
// BufferGeometry, no mergeGeometries); room-batcher.js turns the buffers into
// one geometry per render group and material.
//
// Wall parts are built in their run's frame: `along` on the run axis, `depth`
// from the wall plane into the room, y up. All station walls are axis aligned,
// so boxes stay axis aligned and need no rotation; only louvres are oriented.
//
// Material keys: stream B's "trim", "hazard", "pipe", "grate", "wall|lower|mid|upper",
// "fixture:<rgb hex>" (merged into B's meshes where the group has them; the emissive
// AUTO_* keys take a colour the group already has) and D's "rubber", "pipeGas",
// "pipeWater", "pipeFire", "pipeAir", "label". Few keys per group keep the draw calls low.
import { FACE } from "./mesh-data.js";

export const LED_GREEN = 0x5dff8a;
export const SCREEN_BLUE = 0x5fc8ff;
/**
 * Emissive keys resolved per render group by room-batcher.js: the colour of an emissive
 * mesh the group already has (no extra draw call), else the default colour.
 */
export const AUTO_LED = "fixture:auto";
export const AUTO_SCREEN = "fixture:auto-screen";
export const AUTO_DEFAULTS = Object.freeze({ [AUTO_LED]: LED_GREEN, [AUTO_SCREEN]: SCREEN_BLUE });

/** Fixture material key of an emissive colour (same format as world/build/dressing.js). */
export function fixtureKey(color) {
    return `fixture:${(color >>> 0).toString(16).padStart(6, "0")}`;
}

const LOUVRE_TILT = (35 * Math.PI) / 180;

/** Coordinate on the perpendicular axis of a run at `depth` into the room. */
function across(run, depth) {
    return run.plane + run.normal * depth;
}

/** World point [x, y, z] of run coordinates. */
export function runWorld(run, along, y, depth) {
    const c = across(run, depth);
    return run.axis === "x" ? [along, y, c] : [c, y, along];
}

/** Unit vectors of a run frame: along, into the room (normal), up. */
function runAxes(run) {
    const along = run.axis === "x" ? [1, 0, 0] : [0, 0, 1];
    const normal = run.axis === "x" ? [0, 0, run.normal] : [run.normal, 0, 0];
    return { along, normal, up: [0, 1, 0] };
}

/** Face bit of a run box that looks at the wall (hidden: never emitted). */
function wallFace(run) {
    if (run.axis === "x") return run.normal > 0 ? FACE.NZ : FACE.PZ;
    return run.normal > 0 ? FACE.NX : FACE.PX;
}

/** Face bits of the two run-end faces (along the run) and the top/bottom. */
const TOP = FACE.PY;
const BOTTOM = FACE.NY;

/** Axis-aligned box in run coordinates; the face against the wall is dropped when d0 ≈ 0. */
export function runBox(md, run, a0, a1, y0, y1, d0, d1, faces = FACE.ALL) {
    const c0 = across(run, d0);
    const c1 = across(run, d1);
    let mask = faces;
    if (d0 <= 0.001) mask &= ~wallFace(run);
    if (run.axis === "x") md.box(a0, a1, y0, y1, Math.min(c0, c1), Math.max(c0, c1), mask);
    else md.box(Math.min(c0, c1), Math.max(c0, c1), y0, y1, a0, a1, mask);
}

/** Cylinder parallel to the wall at height y and depth d. */
function runCylinder(md, run, a0, a1, y, d, r, segments, caps = 0) {
    const c = across(run, d);
    if (run.axis === "x") md.cylinder("x", a0, a1, y, c, r, segments, caps);
    else md.cylinder("z", a0, a1, c, y, r, segments, caps);
}

/** Cylinder perpendicular to the wall at (along, y) from depth d0 to d1. */
function runStem(md, run, along, y, d0, d1, r, segments, caps = 0) {
    const c0 = across(run, d0);
    const c1 = across(run, d1);
    if (run.axis === "x") md.cylinder("z", c0, c1, along, y, r, segments, caps);
    else md.cylinder("x", c0, c1, y, along, r, segments, caps);
}

/** Vertical cylinder at (along, depth) from y0 to y1. */
function runPost(md, run, along, d, y0, y1, r, segments, caps = 0) {
    const [x, , z] = runWorld(run, along, 0, d);
    md.cylinder("y", y0, y1, x, z, r, segments, caps);
}

/** Ring (torus) parallel to the wall at depth d around (along, y). */
function runRing(md, run, along, y, d, R, r, radial, tubular) {
    const c = across(run, d);
    if (run.axis === "x") md.torus("z", c, along, y, R, r, radial, tubular);
    else md.torus("x", c, y, along, R, r, radial, tubular);
}

/** Viewer's right along the run (labels read left to right): ±1 on the run axis. */
export function rightSign(run) {
    return run.axis === "x" ? run.normal : -run.normal;
}

/** Flat quad on the wall at depth d facing into the room, UV [u0, v0, u1, v1] left-bottom → right-top. */
function runQuad(md, run, a0, a1, y0, y1, d, uv = null) {
    const n = runAxes(run).normal;
    const right = rightSign(run);
    const left = right > 0 ? a0 : a1;
    const rightEdge = right > 0 ? a1 : a0;
    const p0 = runWorld(run, left, y0, d);
    const p1 = runWorld(run, rightEdge, y0, d);
    const p2 = runWorld(run, rightEdge, y1, d);
    const p3 = runWorld(run, left, y1, d);
    const coords = uv ? [uv[0], uv[1], uv[2], uv[1], uv[2], uv[3], uv[0], uv[3]] : null;
    md.quad(p0, p1, p2, p3, n[0], n[1], n[2], coords);
}

/** Plate with a bevelled front (back against the wall): front inset by `bevel`. */
function bevelPlate(md, run, a0, a1, y0, y1, depth, bevel) {
    const { normal } = runAxes(run);
    const right = rightSign(run);
    const L = right > 0 ? a0 : a1;
    const Rr = right > 0 ? a1 : a0;
    const s = right; // sign of "right" in along coordinates
    const fl = L + s * bevel;
    const fr = Rr - s * bevel;
    const fb = y0 + bevel;
    const ft = y1 - bevel;
    const w = (a, y, d) => runWorld(run, a, y, d);
    md.quad(w(fl, fb, depth), w(fr, fb, depth), w(fr, ft, depth), w(fl, ft, depth), normal[0], normal[1], normal[2]);
    const slope = (nx, ny, nz) => {
        const len = Math.hypot(nx, ny, nz) || 1;
        return [nx / len, ny / len, nz / len];
    };
    const up = slope(normal[0] * bevel, depth, normal[2] * bevel);
    const down = slope(normal[0] * bevel, -depth, normal[2] * bevel);
    const along = run.axis === "x" ? [1, 0, 0] : [0, 0, 1];
    const toRight = slope(normal[0] * bevel + along[0] * s * depth, 0, normal[2] * bevel + along[2] * s * depth);
    const toLeft = slope(normal[0] * bevel - along[0] * s * depth, 0, normal[2] * bevel - along[2] * s * depth);
    md.quad(w(L, y1, 0), w(Rr, y1, 0), w(fr, ft, depth), w(fl, ft, depth), up[0], up[1], up[2]);
    md.quad(w(L, y0, 0), w(fl, fb, depth), w(fr, fb, depth), w(Rr, y0, 0), down[0], down[1], down[2]);
    md.quad(w(Rr, y0, 0), w(fr, fb, depth), w(fr, ft, depth), w(Rr, y1, 0), toRight[0], toRight[1], toRight[2]);
    md.quad(w(L, y0, 0), w(L, y1, 0), w(fl, ft, depth), w(fl, fb, depth), toLeft[0], toLeft[1], toLeft[2]);
}

/**
 * @typedef {object} KitWriter
 * @property {(key: string) => import("./mesh-data.js").MeshData} get  buffers of a material in the item's group
 * @property {(x: number, y: number, z: number) => void} instance       starts a bake instance (centre) for the next parts
 * @property {{ uv: (key: string) => number[]|null }|null} atlas        label atlas (null: no labels)
 * @property {{ segments: number, cableSides: number }} detail
 */

function centreOf(run, a, y, d) {
    return runWorld(run, a, y, d);
}

/** Pilaster: I-section column with a hazard-painted foot (04 §8.2 frameRib in big rooms). */
function buildPilaster(w, item, run) {
    const trim = w.get("trim");
    const { a0, a1, y0, y1, d1 } = item;
    const mid = (a0 + a1) / 2;
    const top = y1 >= run.ceilingY - 0.02 ? ~TOP : FACE.ALL;
    const faces = top & ~BOTTOM;
    runBox(trim, run, a0, a1, y0, y1, 0, 0.03, faces);
    runBox(trim, run, mid - 0.055, mid + 0.055, y0, y1, 0.03, d1 - 0.03, faces);
    runBox(trim, run, a0 + 0.02, a1 - 0.02, y0, y1, d1 - 0.03, d1, faces);
    if (item.hazard) {
        runBox(w.get("hazard"), run, a0 + 0.015, a1 - 0.015, y0, y0 + item.hazard, d1 - 0.035, d1 + 0.004, ~BOTTOM);
    }
}

/** Frame of an open passage: post with hazard foot, or lintel beam with a hazard edge. */
function buildPortalFrame(w, item, run) {
    const trim = w.get("trim");
    const hazard = w.get("hazard");
    const { a0, a1, y0, y1, d1 } = item;
    if (item.part === "lintel") {
        const faces = y1 >= run.ceilingY - 0.02 ? ~TOP : FACE.ALL;
        runBox(trim, run, a0, a1, y0, y1, 0, d1, faces);
        runBox(hazard, run, a0 + 0.01, a1 - 0.01, y0 - 0.004, y0 + 0.07, d1 - 0.02, d1 + 0.004, FACE.ALL & ~TOP);
        return;
    }
    const faces = (y1 >= run.ceilingY - 0.02 ? ~TOP : FACE.ALL) & ~BOTTOM;
    runBox(trim, run, a0, a1, y0, y1, 0, d1, faces);
    runBox(hazard, run, a0 - 0.004, a1 + 0.004, y0, y0 + (item.hazard ?? 0.45), 0, d1 + 0.004, ~BOTTOM);
}

/** Horizontal pipe with flanges, wall brackets, optional valve and label. */
function buildPipe(w, item, run, detail) {
    const { a0, a1, y, d, r } = item;
    const seg = detail.segments;
    const paint = w.get(item.material ?? "pipe");
    const steel = w.get("pipe");
    const trim = w.get("trim");
    // Ends turn into the wall with a collar on the wall, inset so the collar stays in [a0, a1].
    const inset = r + 0.045;
    const start = a0 + inset;
    const stop = a1 - inset;
    // Bake instances every ~3 m along the pipe (visibility from the chunk centre).
    const chunk = 3;
    for (let s = start - r; s < stop + r - 1e-6; s += chunk) {
        const e = Math.min(stop + r, s + chunk);
        const [cx, cy, cz] = centreOf(run, (s + e) / 2, y, d);
        w.instance(cx, cy, cz);
        runCylinder(paint, run, s, e, y, d, r, seg, 0);
    }
    for (const end of [start, stop]) {
        const [cx, cy, cz] = centreOf(run, end, y, d / 2);
        w.instance(cx, cy, cz);
        runStem(paint, run, end, y, 0, d, r, seg, 0);
        runStem(steel, run, end, y, 0, 0.03, r + 0.04, seg, 2);
        runCylinder(steel, run, end - r - 0.004, end + r + 0.004, y, d, r + 0.012, seg, 3);
    }
    for (const t of item.flanges ?? []) {
        const [cx, cy, cz] = centreOf(run, t, y, d);
        w.instance(cx, cy, cz);
        runCylinder(steel, run, t - 0.035, t + 0.035, y, d, r + 0.022, seg, 3);
    }
    for (const t of item.brackets ?? []) {
        const [cx, cy, cz] = centreOf(run, t, y, d / 2);
        w.instance(cx, cy, cz);
        runBox(trim, run, t - 0.06, t + 0.06, y - 0.08, y + 0.08, 0, 0.015);
        runBox(trim, run, t - 0.022, t + 0.022, y - 0.025, y + 0.025, 0.015, Math.max(0.02, d - r));
        runCylinder(steel, run, t - 0.018, t + 0.018, y, d, r + 0.007, seg, 0);
    }
    if (item.valve !== null && item.valve !== undefined) {
        const t = item.valve;
        const wheelDepth = item.wheelDepth ?? Math.min(0.286, d + r + 0.05);
        const [cx, cy, cz] = centreOf(run, t, y, d);
        w.instance(cx, cy, cz);
        runCylinder(steel, run, t - 0.06, t + 0.06, y, d, r + 0.03, seg, 3);
        runStem(steel, run, t, y, d + r, wheelDepth, 0.014, 6, 0);
        const wheel = paint;
        runRing(wheel, run, t, y, wheelDepth, 0.11, 0.012, 5, detail.segments >= 12 ? 16 : 10);
        runBox(wheel, run, t - 0.11, t + 0.11, y - 0.008, y + 0.008, wheelDepth - 0.008, wheelDepth + 0.008);
        runBox(wheel, run, t - 0.008, t + 0.008, y - 0.11, y + 0.11, wheelDepth - 0.008, wheelDepth + 0.008);
    }
    if (item.label && w.atlas) {
        const uv = w.atlas.uv(item.label.key);
        if (uv) {
            const t = item.label.at;
            const [cx, cy, cz] = centreOf(run, t, y, d);
            w.instance(cx, cy, cz);
            runQuad(w.get("label"), run, t - 0.2, t + 0.2, y - Math.min(0.05, r * 0.8), y + Math.min(0.05, r * 0.8), d + r + 0.004, uv);
        }
    }
}

/** Vertical drop from a wall pipe to the floor with a floor collar. */
function buildPipeDrop(w, item, run, detail) {
    const { at, yTop, d, r } = item;
    const seg = detail.segments;
    const paint = w.get(item.material ?? "pipe");
    const steel = w.get("pipe");
    const [cx, , cz] = centreOf(run, at, 0, d);
    w.instance(cx, yTop / 2, cz);
    runPost(paint, run, at, d, 0, yTop, r, seg, 0);
    runPost(steel, run, at, d, 0, 0.05, r + 0.035, seg, 2);
    runPost(steel, run, at, d, yTop - r - 0.09, yTop - r - 0.03, r + 0.02, seg, 3);
}

/** Bundle of three sagging cables between two wall hooks. */
function buildCableSag(w, item, run, detail) {
    const { yTop, sag, d } = item;
    const a0 = item.from ?? item.a0;
    const a1 = item.to ?? item.a1;
    const rubber = w.get("rubber");
    const trim = w.get("trim");
    const [cx, cy, cz] = centreOf(run, (a0 + a1) / 2, yTop - sag / 2, d + 0.05);
    w.instance(cx, cy, cz);
    const side = run.axis === "x" ? [0, 0, 1] : [1, 0, 0];
    const steps = 10;
    for (let k = 0; k < (item.count ?? 3); k += 1) {
        const depth = d + k * 0.045;
        const s = sag * (1 + 0.18 * k);
        const top = yTop - k * 0.012;
        const points = [];
        for (let i = 0; i <= steps; i += 1) {
            const t = i / steps;
            const [x, yy, z] = runWorld(run, a0 + (a1 - a0) * t, top - s * 4 * t * (1 - t), depth);
            points.push(x, yy, z);
        }
        rubber.tube(points, item.r ?? 0.018, detail.cableSides, side);
    }
    for (const t of [a0, a1]) {
        runBox(trim, run, t - 0.035, t + 0.035, yTop - 0.03, yTop + 0.05, 0, d + 0.12);
    }
}

/** Wall vent: frame, dark back and tilted louvres. */
function buildWallVent(w, item, run) {
    const { a0, a1, y0, y1, d1 } = item;
    const trim = w.get("trim");
    const t = 0.04;
    const [cx, cy, cz] = centreOf(run, (a0 + a1) / 2, (y0 + y1) / 2, d1 / 2);
    w.instance(cx, cy, cz);
    runBox(trim, run, a0, a0 + t, y0, y1, 0, d1);
    runBox(trim, run, a1 - t, a1, y0, y1, 0, d1);
    runBox(trim, run, a0 + t, a1 - t, y1 - t, y1, 0, d1);
    runBox(trim, run, a0 + t, a1 - t, y0, y0 + t, 0, d1);
    runQuad(w.get("wall|lower"), run, a0 + t, a1 - t, y0 + t, y1 - t, 0.004);
    const { along, normal } = runAxes(run);
    // Chord descends outwards; thickness = along × chord.
    const chord = [normal[0] * Math.cos(LOUVRE_TILT), -Math.sin(LOUVRE_TILT), normal[2] * Math.cos(LOUVRE_TILT)];
    const thick = [
        along[1] * chord[2] - along[2] * chord[1],
        along[2] * chord[0] - along[0] * chord[2],
        along[0] * chord[1] - along[1] * chord[0],
    ];
    const count = 7;
    const inner = y1 - y0 - 2 * t;
    for (let k = 0; k < count; k += 1) {
        const y = y0 + t + ((k + 0.5) / count) * inner;
        const c = runWorld(run, (a0 + a1) / 2, y, d1 * 0.5);
        trim.orientedBox(c, along, thick, chord, (a1 - a0) / 2 - t, 0.004, 0.026);
    }
}

/** Bevelled wall panel in the mid band. */
function buildPanelInset(w, item, run) {
    const { a0, a1, y0, y1, d1 } = item;
    const [cx, cy, cz] = centreOf(run, (a0 + a1) / 2, (y0 + y1) / 2, d1);
    w.instance(cx, cy, cz);
    bevelPlate(w.get("wall|upper"), run, a0, a1, y0, y1, d1, 0.025);
}

/** Electrical box with a door, handle, status LED, conduit and warning label. */
function buildElecBox(w, item, run, detail) {
    const { a0, a1, y0, y1 } = item;
    // item.d1 = box front + handle (kit-placer: elecBox depth + 0.03).
    const front = item.d1 - 0.03;
    const mid = (a0 + a1) / 2;
    const [cx, cy, cz] = centreOf(run, mid, (y0 + y1) / 2, front / 2);
    w.instance(cx, cy, cz);
    runBox(w.get("trim"), run, a0, a1, y0, y1, 0, front - 0.012);
    // Door: a bevelled plate from the wall plane; only its last 12 mm stand out of the box.
    bevelPlate(w.get("wall|mid"), run, a0 + 0.025, a1 - 0.025, y0 + 0.025, y1 - 0.025, front, 0.006);
    const right = rightSign(run);
    const handle = right > 0 ? a1 - 0.07 : a0 + 0.07;
    runBox(w.get("trim"), run, handle - 0.012, handle + 0.012, (y0 + y1) / 2 - 0.08, (y0 + y1) / 2 + 0.08, front, front + 0.025);
    runBox(w.get(AUTO_LED), run, handle - 0.012, handle + 0.012, y1 - 0.08, y1 - 0.056, front, front + 0.008);
    if (item.conduitTop) {
        runPost(w.get("pipe"), run, mid, 0.05, y1, item.conduitTop, 0.022, Math.max(6, detail.segments - 4), 0);
        runBox(w.get("trim"), run, mid - 0.04, mid + 0.04, y1, y1 + 0.05, 0, 0.09);
    }
    if (item.label && w.atlas) {
        const uv = w.atlas.uv(item.label);
        if (uv) runQuad(w.get("label"), run, mid - 0.12, mid + 0.12, y1 - 0.2, y1 - 0.08, front + 0.002, uv);
    }
}

/** Wall terminal: housing, emissive screen and a keyboard ledge on two brackets. */
function buildWallTerminal(w, item, run) {
    const { a0, a1, y0, y1 } = item;
    const [cx, cy, cz] = centreOf(run, (a0 + a1) / 2, (y0 + y1) / 2, 0.1);
    w.instance(cx, cy, cz);
    // item.y0 is the foot of the ledge brackets (kit-placer: ledge 0.12 m above it).
    const base = y0 + 0.12;
    const ledgeTop = base + 0.04;
    runBox(w.get("trim"), run, a0 + 0.04, a1 - 0.04, ledgeTop + 0.08, y1, 0, 0.1);
    runQuad(w.get(AUTO_SCREEN), run, a0 + 0.1, a1 - 0.1, ledgeTop + 0.16, y1 - 0.06, 0.103);
    runBox(w.get("trim"), run, a0, a1, base, ledgeTop, 0, 0.28);
    for (const t of [a0 + 0.1, a1 - 0.1]) runBox(w.get("trim"), run, t - 0.015, t + 0.015, y0, base, 0, 0.2);
}

/** Corner duct along the wall under the ceiling with sheet-metal bands. */
function buildCeilingDuct(w, item, run) {
    const { a0, a1, y0, y1 } = item;
    const depth = item.depth ?? 0.28;
    const sheet = w.get("pipe");
    const faces = y1 >= run.ceilingY - 0.02 ? ~TOP : FACE.ALL;
    const startFace = run.axis === "x" ? FACE.NX : FACE.NZ;
    const endFace = run.axis === "x" ? FACE.PX : FACE.PZ;
    for (let s = a0; s < a1 - 1e-6; s += 3) {
        const e = Math.min(a1, s + 3);
        const [cx, cy, cz] = centreOf(run, (s + e) / 2, (y0 + y1) / 2, depth / 2);
        w.instance(cx, cy, cz);
        // Chunks of one duct: only the outer ends are closed.
        let mask = faces;
        if (s > a0 + 1e-6) mask &= ~startFace;
        if (e < a1 - 1e-6) mask &= ~endFace;
        runBox(sheet, run, s, e, y0, y1, 0, depth, mask);
    }
    for (const t of item.bands ?? []) {
        const [cx, cy, cz] = centreOf(run, t, (y0 + y1) / 2, depth / 2);
        w.instance(cx, cy, cz);
        runBox(sheet, run, t - 0.03, t + 0.03, y0 - 0.015, y1, 0, depth + 0.015, faces);
    }
}

/** Painted label (stencil, warning plate) on the wall. */
function buildLabel(w, item, run) {
    if (!w.atlas) return;
    const uv = w.atlas.uv(item.label);
    if (!uv) return;
    const { a0, a1, y0, y1 } = item;
    const [cx, cy, cz] = centreOf(run, (a0 + a1) / 2, (y0 + y1) / 2, 0.05);
    w.instance(cx, cy, cz);
    runQuad(w.get("label"), run, a0, a1, y0, y1, item.offset ?? 0.002, uv);
}

/** Floor hatch: frame, dark pit plate and see-through grating (visual only). */
function buildFloorHatch(w, item) {
    const { x0, x1, z0, z1 } = item;
    const trim = w.get("trim");
    w.instance((x0 + x1) / 2, 0.05, (z0 + z1) / 2);
    const t = 0.06;
    const h = 0.02;
    trim.box(x0, x1, 0, h, z0, z0 + t, ~BOTTOM);
    trim.box(x0, x1, 0, h, z1 - t, z1, ~BOTTOM);
    trim.box(x0, x0 + t, 0, h, z0 + t, z1 - t, ~BOTTOM);
    trim.box(x1 - t, x1, 0, h, z0 + t, z1 - t, ~BOTTOM);
    w.get("wall|lower").quad([x0 + t, 0.003, z0 + t], [x1 - t, 0.003, z0 + t], [x1 - t, 0.003, z1 - t], [x0 + t, 0.003, z1 - t], 0, 1, 0);
    w.get("grate").quad([x0 + t, 0.013, z0 + t], [x1 - t, 0.013, z0 + t], [x1 - t, 0.013, z1 - t], [x0 + t, 0.013, z1 - t], 0, 1, 0);
}

/** Dark skirt from the floor down to the sub-floor of a grated zone (closes the pit at the walls). */
function buildGratePit(w, item, run) {
    const [cx, , cz] = centreOf(run, (item.a0 + item.a1) / 2, 0, 0.3);
    w.instance(cx, -0.15, cz);
    runQuad(w.get("wall|lower"), run, item.a0, item.a1, item.y0, item.y1, 0);
}

const BUILDERS = Object.freeze({
    gratePit: buildGratePit,
    pilaster: buildPilaster,
    portalFrame: buildPortalFrame,
    pipe: buildPipe,
    pipeDrop: buildPipeDrop,
    cableSag: buildCableSag,
    wallVent: buildWallVent,
    panelInset: buildPanelInset,
    elecBox: buildElecBox,
    wallTerminal: buildWallTerminal,
    ceilingDuct: buildCeilingDuct,
    label: buildLabel,
    floorHatch: buildFloorHatch,
});

/** Detail level of a quality: cylinder segments and cable sides. */
export function kitDetail(quality) {
    return quality === "low" ? Object.freeze({ segments: 8, cableSides: 4 }) : Object.freeze({ segments: 12, cableSides: 5 });
}

/**
 * Writes one plan item.
 * @param {KitWriter} writer
 * @param {object} item  kit-placer item
 * @param {import("./wall-runs.js").WallRun|null} run  the item's run (null for floor parts)
 * @returns {boolean} false for unknown keys
 */
export function buildKitItem(writer, item, run) {
    const build = BUILDERS[item.key];
    if (!build) return false;
    if (item.run >= 0 && !run) return false;
    build(writer, item, run, writer.detail ?? kitDetail("high"));
    return true;
}
