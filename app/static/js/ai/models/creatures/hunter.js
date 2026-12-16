// [C] Hunter family (doc 03, 10.1 and 10.3): a lean digitigrade quadruped (thigh 0.55,
// shin 0.6, metatarsus 0.35 m held at 35° to the floor), withers 1.15 m, length 2.4 m,
// a long three-bone neck, an eyeless head with a glowing sensory slit, a pair of
// raptorial scythes folded while walking and a 1.4 m whip tail. The shield bearer
// (praetorian, × 1.6) adds a riveted frontal hull plate and heavier scythes.
import * as THREE from "three";
import { GAIT_DEFS } from "../../behavior-defaults.js";
import { boxUv, chainWeights, chitinPaint, curveAlong, finalize, paint, place, ringedTube, smoothNormals, solidPaint } from "../geometry-kit.js";
import { addBlob, addCarapace, addGlowDots, addLeg, addLimb, addSpike, normalize, SHADE, uvScale } from "./common.js";

function scaledGait(def, s) {
    return { ...def, strideLen: def.strideLen * s, stepHeight: def.stepHeight * s, maxReach: def.maxReach * s };
}

/** Torso profile: narrow pelvis, waist, deep chest, tapering front (t: 0 back → 1 front). */
function torsoProfile(t) {
    const pelvis = 0.78 * Math.exp(-(((t - 0.16) / 0.16) ** 2));
    const chest = Math.exp(-(((t - 0.68) / 0.24) ** 2));
    const ends = Math.sin(Math.min(1, t * 3) * Math.PI / 2) ** 0.6 * Math.sin(Math.min(1, (1 - t) * 3.2) * Math.PI / 2) ** 0.7;
    return Math.max(0.05, Math.max(pelvis, chest, 0.55) * ends);
}

export function hunterModel({ shield = false, heavy = false, seed = 41, tint = [1, 1, 1] } = {}) {
    // tint: optional pattern tint; the type hue is corrected once per template (VIS-3, catalog.js)
    return (b, { elite }) => {
        const P = (x, y, z) => b.p(x, y, z);
        const s = b.s;
        b.tint = tint;
        const root = b.bone("root", -1, [0, 0, 0]);
        const body = b.bone("body", root, P(0, 1.0, 0));
        b.body = body;
        const chest = b.bone("chest", body, P(0, 1.02, 0.36));
        const neck1 = b.bone("neck1", chest, P(0, 1.12, 0.58));
        const neck2 = b.bone("neck2", neck1, P(0, 1.25, 0.76));
        const neck3 = b.bone("neck3", neck2, P(0, 1.36, 0.92));
        const head = b.bone("head", neck3, P(0, 1.42, 1.06));
        b.head = head;
        b.neck.push(neck1, neck2, neck3);
        const arms = [];
        for (const side of [1, -1]) {
            const shoulder = b.bone(`arm${side > 0 ? "L" : "R"}1`, chest, P(side * 0.17, 0.98, 0.58));
            const elbow = b.bone(`arm${side > 0 ? "L" : "R"}2`, shoulder, P(side * 0.21, 0.8, 0.78));
            arms.push({ side, shoulder, elbow });
        }
        const tailPoints = [[1.0, -0.56], [0.98, -0.8], [0.95, -1.04], [0.9, -1.27], [0.84, -1.5], [0.77, -1.72]];
        const tail = [];
        tailPoints.forEach(([y, z], i) => tail.push(b.bone(`tail${i}`, i === 0 ? body : tail[i - 1], P(0, y, z))));

        // torso: pelvis, waist, deep ribbed chest
        addCarapace(b, body, {
            length: 1.25 * s, width: 0.6 * s, height: 0.58 * s, top: 0.56, ridge: 0.05 * s, plates: 7, radial: 14, rings: 21, profile: torsoProfile,
        }, { at: P(0, 1.0, 0.04), seed, paintOptions: { base: [0.55, 0.55, 0.55], belly: [0.85, 0.8, 0.72], bellyEdge: -0.35 } });
        // dorsal ridge spines
        [0.4, 0.22, 0.04, -0.14, -0.32].forEach((z, i) => {
            addSpike(b, "shell", body, P(0, 1.27 - Math.abs(z - 0.1) * 0.08, z), normalize([0, 1, -0.6]), (0.09 - i * 0.008) * s, 0.025 * s, { bendDir: [0, 0, -1], bend: 0.025 * s, tiny: true });
        });
        // sensory pits along the flanks
        addGlowDots(b, body, [P(0.21, 1.05, 0.3), P(-0.21, 1.05, 0.3), P(0.2, 1.06, 0.12), P(-0.2, 1.06, 0.12), P(0.17, 1.04, -0.08), P(-0.17, 1.04, -0.08)], 0.016 * s, { tiny: true, squash: 0.7 });

        // neck: overlapping ringed segments on the three neck bones
        const neckPoints = [P(0, 1.06, 0.48), P(0, 1.12, 0.58), P(0, 1.25, 0.76), P(0, 1.36, 0.92), P(0, 1.42, 1.06)];
        const neckBones = [chest, neck1, neck2, neck3];
        for (let i = 0; i < 4; i += 1) {
            const r0 = (heavy ? 0.15 : 0.125) - i * 0.012;
            addLimb(b, "shell", neckBones[i], neckPoints[i], neckPoints[i + 1], { r0: r0 * s, r1: (r0 - 0.012) * s, bulge: 0.18, bulgeAt: 0.45, radial: 9, rings: 3, base: 0.52, tip: 0.42, joint: 0.45 });
        }

        // eyeless head: long skull pitched down, a dark lower jaw, two glowing sensory slits
        addCarapace(b, head, {
            length: 0.58 * s, width: 0.2 * s, height: 0.2 * s, top: 0.62, ridge: 0.025 * s, radial: 12, rings: 11, taperFront: 1.2, taperBack: 0.5,
        }, { at: P(0, 1.45, 1.3), rotation: [0.22, 0, 0], seed: seed + 1, paintOptions: { base: [0.5, 0.5, 0.5], belly: [0.18, 0.15, 0.15], bellyEdge: -0.15 } });
        addCarapace(b, head, {
            length: 0.44 * s, width: 0.14 * s, height: 0.07 * s, top: 0.4, radial: 10, rings: 7, taperFront: 0.9, taperBack: 0.4,
        }, { at: P(0, 1.35, 1.26), rotation: [0.3, 0, 0], seed: seed + 2, paintOptions: { base: [0.2, 0.18, 0.18], belly: [0.12, 0.1, 0.1] } });
        for (const side of [1, -1]) {
            addBlob(b, "glow", head, P(side * 0.085, 1.475, 1.3), [0.011 * s, 0.018 * s, 0.17 * s], { radial: 6, rings: 4, rotation: [0.22, side * 0.08, 0] });
        }
        // teeth along the jaw line
        if (b.detail > 0.9) {
            for (let i = 0; i < 5; i += 1) {
                for (const side of [1, -1]) {
                    const z = 1.42 - i * 0.07;
                    addSpike(b, "shell", head, P(side * 0.055, 1.38 + i * 0.015, z), normalize([side * 0.1, -1, 0.15]), 0.05 * s, 0.009 * s, { shade: 0.9, tip: 0.8, radial: 3 });
                }
            }
        }

        // raptorial scythes: upper arm + folded blade with serrations
        const bladeLength = (heavy ? 0.62 : 0.44) * s;
        arms.forEach(({ side, shoulder, elbow }) => {
            const sh = P(side * 0.17, 0.98, 0.58);
            const el = P(side * 0.21, 0.8, 0.78);
            addLimb(b, "shell", shoulder, sh, el, { r0: (heavy ? 0.07 : 0.05) * s, r1: (heavy ? 0.055 : 0.038) * s, bulge: 0.2, radial: 7, rings: 3, base: 0.5, tip: 0.4 });
            const dir = normalize([side * -0.02, 1, 0.22]);
            const blade = addSpike(b, "shell", elbow, el, dir, bladeLength, (heavy ? 0.06 : 0.042) * s, { bendDir: [0, 0, -1], bend: 0.13 * s, shade: 0.42, tip: 0.2, radial: 6 });
            if (blade) {
                // flatten the blade sideways around its own axis line
                const position = blade.attributes.position;
                for (let i = 0; i < position.count; i += 1) position.setX(i, el[0] + (position.getX(i) - el[0]) * 0.38);
                smoothNormals(blade);
            }
            if (b.detail > 0.9) {
                for (let k = 1; k <= 3; k += 1) {
                    const t = 0.25 * k;
                    addSpike(b, "shell", elbow, [el[0], el[1] + dir[1] * bladeLength * t, el[2] + dir[2] * bladeLength * t + 0.02 * s], normalize([0, 0.3, 1]), 0.05 * s, 0.01 * s, { shade: 0.3, tip: 0.15, radial: 3 });
                }
            }
        });

        // whip tail, smooth over six bones, drooping, with a barb
        const tailLength = 1.45 * s;
        const tailGeometry = ringedTube({ length: tailLength, radiusFn: (t) => (0.095 - 0.08 * t) * s, ringEvery: 0.1 * s, radial: b.seg(9, 4), segments: b.seg(22, 6), ringAmount: 0.1 });
        place(tailGeometry, { rotation: [0, Math.PI, 0], at: P(0, 1.0, -0.5) });
        curveAlong(tailGeometry, P(0, 1.0, -0.5), [0, 0, -1], tailLength, [0, -1, 0], 0.26 * s);
        paint(tailGeometry, chitinPaint({ seed: seed + 3, size: s, base: [0.5 * SHADE * tint[0], 0.5 * SHADE * tint[1], 0.5 * SHADE * tint[2]], belly: [0.75 * SHADE * tint[0], 0.7 * SHADE * tint[1], 0.62 * SHADE * tint[2]], grooveEvery: 0.1 * s, grooveOffset: -0.5 * s, grooveWidth: 0.12 }));
        boxUv(tailGeometry, uvScale(b));
        b.add("shell", tailGeometry, tail[0], chainWeights(tail.map((bone, i) => ({ bone, at: tailPoints[i][1] * s }))));
        addSpike(b, "shell", tail[5], P(0, 0.76, -1.88), normalize([0, 0.35, -1]), 0.16 * s, 0.03 * s, { bendDir: [0, 1, 0], bend: 0.05 * s, shade: 0.3 });

        // legs: front elbows back, hind stifles forward; metatarsus at 35°
        const legs = [
            { name: "legFL", side: 1, hip: P(0.2, 0.95, 0.42), foot: P(0.28, 0, 0.66), pole: [0.1, 0, -1], phase: 0 },
            { name: "legFR", side: -1, hip: P(-0.2, 0.95, 0.42), foot: P(-0.28, 0, 0.66), pole: [-0.1, 0, -1], phase: 0.5 },
            { name: "legHL", side: 1, hip: P(0.22, 1.0, -0.42), foot: P(0.3, 0, -0.22), pole: [0.1, 0, 1], phase: 0.5 },
            { name: "legHR", side: -1, hip: P(-0.22, 1.0, -0.42), foot: P(-0.3, 0, -0.22), pole: [-0.1, 0, 1], phase: 0 },
        ];
        legs.forEach((leg) => {
            addLeg(b, {
                ...leg,
                parent: body,
                L1: 0.55 * s,
                L2: 0.6 * s,
                femurR: [(heavy ? 0.12 : 0.095) * s, (heavy ? 0.085 : 0.062) * s],
                tibiaR: [(heavy ? 0.07 : 0.055) * s, (heavy ? 0.048 : 0.036) * s],
                meta: { L3: 0.35 * s, angleDeg: 35, r: [0.038 * s, 0.016 * s] },
                femurBulge: 0.35,
                group: leg.phase > 0 ? 1 : 0,
                radial: 7,
            });
        });

        // shield bearer: riveted frontal hull plate (plate material)
        if (shield) {
            b.extraKind = "plate";
            const plate = finalize(new THREE.SphereGeometry(1, b.seg(18, 8), b.seg(12, 5), Math.PI * 0.2, Math.PI * 0.6, Math.PI * 0.22, Math.PI * 0.56));
            // phi ∈ [0.2π, 0.8π] centres the patch on +Z (SphereGeometry: z = sin φ sin θ);
            // a shallow, broad hull plate, slightly tilted back
            place(plate, { scale: [0.6 * s, 0.5 * s, 0.16 * s] });
            place(plate, { at: P(0, 1.3, 0.72), rotation: [-0.2, 0, 0] });
            smoothNormals(plate);
            paint(plate, solidPaint(1, 1, 1));
            boxUv(plate, 1 / s);
            b.add("extra", plate, chest);
            if (b.detail > 0.5) {
                for (let i = 0; i < 7; i += 1) {
                    const a = -0.9 + (1.8 * i) / 6;
                    addBlob(b, "extra", chest, P(Math.sin(a) * 0.4, 1.5 - Math.abs(a) * 0.06, 0.72 + Math.cos(a) * 0.12), [0.022 * s, 0.022 * s, 0.022 * s], { radial: 5, rings: 3 });
                }
            }
        }
        if (elite) {
            [0.3, 0.12, -0.06, -0.24].forEach((z) => {
                for (const side of [1, -1]) addSpike(b, "shell", body, P(side * 0.14, 1.2, z), normalize([side * 0.8, 1, -0.4]), 0.1 * s, 0.02 * s, { bendDir: [0, 0, -1], bend: 0.03 * s });
            });
        }

        b.chain(tail, { k: 22, wave: 0.18, gain: 0.9, droop: 0.02 });
        b.breathers.push({ bone: chest, amp: 0.6 });
        arms.forEach(({ side, shoulder, elbow }) => {
            b.pose(shoulder, [-0.7, 0, side * 0.25], [0.55, 0, side * 0.05]);
            b.pose(elbow, [-0.5, 0, 0], [0.9, 0, 0]);
        });
        b.pose(tail[0], [-0.35, 0, 0], [0.1, 0, 0]);
        b.pose(head, [-0.15, 0, 0], [0.25, 0, 0]);
        b.sphere("chest", chest, P(0, 1.02, 0.3), 0.33 * s);
        b.sphere("body", body, P(0, 1.0, -0.28), 0.3 * s);
        b.sphere("head", head, P(0, 1.42, 1.22), 0.2 * s);
        if (shield) b.sphere("shield", chest, P(0, 1.25, 0.78), 0.45 * s);
        b.gait = scaledGait(GAIT_DEFS.hunter, s);
        b.lunge = 0.2 * s;
        b.deathCurl = 0.55;
    };
}
