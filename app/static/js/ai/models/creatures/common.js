// [C] Shared building blocks of the creature models (doc 03, 13.1 and 13.3): legs
// with IK bones, chitin shells with paint and organic noise, glow dots, spikes.
// All coordinates are model space (metres, +Z forward, ground y = 0), already scaled
// (use b.p(x, y, z) for the unscaled design numbers).
import { solveTwoBone } from "../../procedural-anim.js";
import {
    boxUv,
    carapace,
    chitinPaint,
    curveAlong,
    ellipsoid,
    limbBetween,
    limbPaint,
    noiseDisplace,
    PAINT_CHROMA,
    paint,
    place,
    solidPaint,
    spike,
    topAt,
} from "../geometry-kit.js";

/** Overall albedo of the chitin pattern (vertex colours × SHADE): dark, wet, natural. */
export const SHADE = 0.6;

/** Pattern tint of the builder × SHADE (shell parts only; glow and extra parts stay white). */
export function shellTint(b, slot) {
    return slot === "shell" ? [b.tint[0] * SHADE, b.tint[1] * SHADE, b.tint[2] * SHADE] : [1, 1, 1];
}

/** UV density: about 2 organic tiles per metre of a crawler, scaled with the model. */
export function uvScale(b) {
    return 1.6 / b.s;
}

/** Knee point of a two-bone leg from hip to target with bone lengths L1, L2 and a pole. */
export function solveKnee(hip, target, L1, L2, pole) {
    const result = solveTwoBone(
        { x: hip[0], y: hip[1], z: hip[2] },
        { x: target[0], y: target[1], z: target[2] },
        L1,
        L2,
        { x: pole[0], y: pole[1], z: pole[2] },
    );
    return [result.knee.x, result.knee.y, result.knee.z];
}

/**
 * Chitin shell part: carapace geometry placed at `at` (rotation [x, y, z]), noise,
 * paint and metric UVs, added to the shell slot on `bone`.
 */
export function addCarapace(b, bone, options, { at, rotation = [0, 0, 0], paintOptions = {}, noise = 0.016, seed = 1, slot = "shell" }) {
    const geometry = carapace({ ...options, radial: b.seg(options.radial ?? 14, 6), rings: b.seg(options.rings ?? 12, 4) });
    place(geometry, { at, rotation });
    if (noise > 0 && b.detail > 0.5) noiseDisplace(geometry, noise * b.s, seed, 9 / b.s);
    const tint = shellTint(b, slot);
    const base = paintOptions.base ?? [0.62, 0.62, 0.6];
    const belly = paintOptions.belly ?? [0.95, 0.9, 0.78];
    // dark seams between the plates (carapace along +Z, small pitch only)
    const plates = options.plates | 0;
    const seams = plates > 0 ? { grooveEvery: options.length / plates, grooveOffset: at[2] - options.length / 2, grooveWidth: 0.1 } : {};
    // VIS-3: the ends of a body segment (where it meets the next one) are dark joints
    const ends = { endFrom: at[2] - options.length / 2, endTo: at[2] + options.length / 2 };
    paint(geometry, chitinPaint({
        seed,
        size: b.s,
        ...ends,
        ...seams,
        ...paintOptions,
        base: [base[0] * tint[0], base[1] * tint[1], base[2] * tint[2]],
        belly: [belly[0] * tint[0], belly[1] * tint[1], belly[2] * tint[2]],
    }));
    boxUv(geometry, uvScale(b));
    const part = b.add(slot, geometry, bone);
    // VIS-3: a small backward thorn on the trailing edge of every plate (LOD 0 only): a
    // serrated back instead of a smooth dome
    if (plates > 1 && slot === "shell" && b.detail > 0.9 && options.thorns !== false && Math.abs(rotation[0]) < 0.5 && !rotation[1] && !rotation[2]) {
        const thorn = THORN.length * options.width;
        for (let i = 1; i < plates; i += 1) {
            const z = at[2] - options.length / 2 + (options.length * i) / plates;
            const y = topAt(geometry, 0, z, options.length / (plates * 3), NaN);
            if (!Number.isFinite(y)) continue;
            addSpike(b, "shell", bone, [0, y - thorn * 0.15, z], normalize([0, 0.75, -0.66]), thorn, thorn * THORN.radius, { bendDir: [0, 0, -1], bend: thorn * 0.25, shade: 0.5, tip: 0.16, radial: 4 });
        }
    }
    return part;
}

/** Plate thorns (VIS-3): length as a share of the carapace width, base radius as a share of the length. */
export const THORN = Object.freeze({ length: 0.085, radius: 0.3 });

/** Ellipsoid part (glands, sacs, eyes) with a flat paint. */
export function addBlob(b, slot, bone, at, radii, { radial = 10, rings = 7, color = [1, 1, 1], rotation = [0, 0, 0], paintFn = null } = {}) {
    const geometry = ellipsoid({ rx: radii[0], ry: radii[1], rz: radii[2], radial: b.seg(radial, 4), rings: b.seg(rings, 3) });
    place(geometry, { at, rotation });
    const tint = shellTint(b, slot);
    paint(geometry, paintFn ?? solidPaint(color[0] * tint[0], color[1] * tint[1], color[2] * tint[2], slot === "shell" ? PAINT_CHROMA : 1));
    boxUv(geometry, uvScale(b));
    return b.add(slot, geometry, bone);
}

/** A row of small glow dots (eyes, spiracles, sensory pits). */
export function addGlowDots(b, bone, points, radius, { radial = 5, rings = 3, squash = 1, tiny = false } = {}) {
    if (tiny && b.detail < 0.5) return;
    points.forEach((at) => addBlob(b, "glow", bone, at, [radius, radius * squash, radius], { radial, rings }));
}

/**
 * Spike from `base` along `dir` (unit-ish array) with a bend towards `bendDir`
 * (claws, mandibles, horns, dorsal spines).
 */
export function addSpike(b, slot, bone, base, dir, length, radius, { bendDir = null, bend = 0, shade = 0.4, tip = 0.12, radial = 6, tiny = false } = {}) {
    if (tiny && b.detail < 0.5) return null;
    const geometry = spike({ length, radius, radial: b.seg(radial, 3), rings: b.detail > 0.5 ? 3 : 1 });
    const end = [base[0] + dir[0] * length, base[1] + dir[1] * length, base[2] + dir[2] * length];
    // spike() points along +Y from the origin; align it like a limb from base to end
    const tipLength = Math.hypot(end[0] - base[0], end[1] - base[1], end[2] - base[2]);
    const scaled = tipLength / length;
    if (Math.abs(scaled - 1) > 1e-6) geometry.scale(1, scaled, 1);
    alignPart(geometry, base, end);
    if (bendDir && bend) curveAlong(geometry, base, dir, length, bendDir, bend);
    paint(geometry, limbPaint(base, end, { base: shade, tip, joint: 1, size: b.s, tint: shellTint(b, slot) }));
    boxUv(geometry, uvScale(b));
    return b.add(slot, geometry, bone);
}

function alignPart(geometry, from, to) {
    const dx = to[0] - from[0];
    const dy = to[1] - from[1];
    const dz = to[2] - from[2];
    const length = Math.hypot(dx, dy, dz) || 1;
    // rotation taking +Y to (dx, dy, dz): yaw about Y then pitch about X (no roll)
    const yaw = Math.atan2(dx, dz);
    const pitch = Math.acos(Math.max(-1, Math.min(1, dy / length)));
    place(geometry, { rotation: [pitch, 0, 0] });
    place(geometry, { rotation: [0, yaw, 0], at: from });
}

/** Tapered limb part from a to c with paint (base tone → dark tip, dark joints). */
export function addLimb(b, slot, bone, a, c, { r0, r1, bulge = 0.15, bulgeAt = 0.3, radial = 6, rings = 4, base = 0.55, tip = 0.22, joint = 0.4, tint, tiny = false, flutes = 0, fluteDepth = 0.12, collar = 0 } = {}) {
    if (tiny && b.detail < 0.5) return null;
    // flutes only where the cross-section has the vertices for them (LOD 0/1)
    const radialSegments = b.seg(radial, 3);
    const keels = flutes > 0 && radialSegments >= 2 * flutes ? flutes : 0;
    const geometry = limbBetween(a, c, { r0, r1, bulge, bulgeAt, radial: radialSegments, rings: b.seg(rings, 1), flutes: keels, fluteDepth, collar: b.detail > 0.5 ? collar : 0 });
    paint(geometry, limbPaint(a, c, { base, tip, joint, size: b.s, tint: tint ?? shellTint(b, slot) }));
    boxUv(geometry, uvScale(b));
    return b.add(slot, geometry, bone);
}

/**
 * IK leg with bones and geometry (doc 03, 13.3 LegDef). The knee comes from the IK
 * solve of the bind pose with the requested lengths, so bind = rest pose exactly.
 * options: { name, parent, side, hip, foot, L1, L2, pole, femurR [r0, r1], tibiaR [r0, r1],
 *            coxaFrom?, meta?: { L3, angleDeg, r }, group, phase, spines?, claw? }
 */
export function addLeg(b, options) {
    const { name, parent, side, hip, foot, L1, L2, pole, femurR, tibiaR, group = 0, phase = 0 } = options;
    let ankle = null;
    if (options.meta) {
        // metatarsus from the ankle down to the toe at angleDeg to the ground, toe ahead
        const angle = (options.meta.angleDeg * Math.PI) / 180;
        const back = options.meta.back ?? 1;
        ankle = [foot[0], foot[1] + Math.sin(angle) * options.meta.L3, foot[2] - back * Math.cos(angle) * options.meta.L3];
    }
    const target = ankle ?? foot;
    const knee = solveKnee(hip, target, L1, L2, pole);
    const femur = b.bone(`${name}Femur`, parent, hip);
    const tibia = b.bone(`${name}Tibia`, femur, knee);
    const meta = ankle ? b.bone(`${name}Meta`, tibia, ankle) : null;
    const radial = options.radial ?? 6;
    if (options.coxaFrom) {
        addLimb(b, "shell", parent, options.coxaFrom, hip, { r0: femurR[0] * 1.25, r1: femurR[0] * 1.1, bulge: 0.05, base: 0.45, tip: 0.4, joint: 0.5, radial: 5, rings: 1, tiny: true });
    }
    // VIS-3: keeled, segmented legs (three flutes, a rim over the knee) instead of smooth tubes
    addLimb(b, "shell", femur, hip, knee, { r0: femurR[0], r1: femurR[1], bulge: options.femurBulge ?? 0.25, bulgeAt: 0.35, base: 0.58, tip: 0.42, joint: 0.35, radial: radial + 1, rings: 4, flutes: 3, fluteDepth: 0.14, collar: 0.14 });
    if (b.detail >= 0.5) addBlob(b, "shell", tibia, knee, [femurR[1] * 1.05, femurR[1] * 1.05, femurR[1] * 1.05], { radial: 6, rings: 4, color: [0.16, 0.15, 0.15] });
    const shinEnd = ankle ?? foot;
    addLimb(b, "shell", tibia, knee, shinEnd, { r0: tibiaR[0], r1: tibiaR[1], bulge: 0.08, bulgeAt: 0.2, base: 0.45, tip: ankle ? 0.3 : 0.1, joint: 0.45, radial, rings: 3, flutes: 3, fluteDepth: 0.11, collar: ankle ? 0.1 : 0 });
    if (ankle) {
        if (b.detail >= 0.5) addBlob(b, "shell", meta, ankle, [tibiaR[1] * 1.1, tibiaR[1] * 1.1, tibiaR[1] * 1.1], { radial: 6, rings: 4, color: [0.15, 0.14, 0.14] });
        addLimb(b, "shell", meta, ankle, foot, { r0: options.meta.r[0], r1: options.meta.r[1], bulge: 0.05, base: 0.32, tip: 0.1, joint: 0.5, radial, rings: 2 });
    }
    // tibial spines (silhouette detail, LOD 0 only)
    if (options.spines && b.detail > 0.9) {
        const from = knee;
        const to = shinEnd;
        for (let i = 1; i <= options.spines; i += 1) {
            const t = 0.25 + (0.5 * i) / (options.spines + 1);
            const at = [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t];
            const dir = [side * 0.35, 0.25, -0.9];
            const length = tibiaR[0] * 2.4;
            addSpike(b, "shell", tibia, at, normalize(dir), length, tibiaR[0] * 0.35, { shade: 0.4, tip: 0.15, radial: 4, tiny: true });
        }
    }
    b.leg({ femur, tibia, meta, hip, knee, ankle, foot, pole, group, phase, side });
    return { femur, tibia, meta, knee, ankle };
}

export function normalize(v) {
    const length = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / length, v[1] / length, v[2] / length];
}

/** Tripod/tetrapod phase: alternate sides and pairs (L1 R2 L3 … = 0, R1 L2 R3 … = 0.5). */
export function alternatingPhase(pairIndex, side) {
    return (pairIndex % 2 === 0) === (side > 0) ? 0 : 0.5;
}
