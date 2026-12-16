// [C] Ceiling stalker family (doc 03, 10.1 and 10.3): an eight-legged ambusher with
// high leg arches (thigh 0.8, shin 0.9 m), a flat 1.1 m body and a dorsal fan of
// sensory growths that lies back at rest and rises when it charges. On the ceiling the
// whole model is mirrored by the legacy cycle (surfaceRoot.rotation.z = π); the rig
// plants the feet on the ceiling plane. The mother (× 1.8) carries a pale egg sac.
import { GAIT_DEFS } from "../../behavior-defaults.js";
import { boxUv, frill, paint, PAINT_CHROMA, place, solidPaint } from "../geometry-kit.js";
import { addBlob, addCarapace, addGlowDots, addLeg, addLimb, addSpike, normalize, SHADE, uvScale } from "./common.js";

function scaledGait(def, s) {
    return { ...def, strideLen: def.strideLen * s, stepHeight: def.stepHeight * s, maxReach: def.maxReach * s };
}

export function stalkerModel({ eggSac = false, seed = 21, tint = [1, 1, 1] } = {}) {
    // tint: optional pattern tint; the type hue is corrected once per template (VIS-3, catalog.js)
    return (b, { elite }) => {
        const P = (x, y, z) => b.p(x, y, z);
        const s = b.s;
        b.tint = tint;
        const root = b.bone("root", -1, [0, 0, 0]);
        const body = b.bone("body", root, P(0, 0.72, 0.05));
        b.body = body;
        const head = b.bone("head", body, P(0, 0.72, 0.36));
        b.head = head;
        const palpL = b.bone("palpL", head, P(0.07, 0.67, 0.5));
        const palpR = b.bone("palpR", head, P(-0.07, 0.67, 0.5));
        const abdomen = b.bone("abdomen", body, P(0, 0.74, -0.16));
        const fan = b.bone("fan", body, P(0, 0.82, -0.08));

        // cephalothorax: wide and flat, two plates
        addCarapace(b, body, {
            length: 0.56 * s, width: 0.62 * s, height: 0.2 * s, top: 0.62, ridge: 0.02 * s, plates: 2, radial: 14, rings: 10, taperFront: 0.45, taperBack: 0.4,
        }, { at: P(0, 0.72, 0.1), seed, paintOptions: { base: [0.58, 0.6, 0.6], belly: [0.25, 0.24, 0.24], bellyEdge: -0.3 } });
        // head with an eye cluster
        addCarapace(b, head, {
            length: 0.26 * s, width: 0.3 * s, height: 0.15 * s, top: 0.58, radial: 12, rings: 8, taperFront: 0.9, taperBack: 0.3,
        }, { at: P(0, 0.73, 0.42), rotation: [0.15, 0, 0], seed: seed + 1, paintOptions: { base: [0.45, 0.46, 0.46], belly: [0.12, 0.11, 0.11] } });
        addGlowDots(b, head, [P(0.05, 0.78, 0.53), P(-0.05, 0.78, 0.53)], 0.03 * s);
        addGlowDots(b, head, [P(0.1, 0.77, 0.48), P(-0.1, 0.77, 0.48)], 0.021 * s);
        addGlowDots(b, head, [P(0.04, 0.815, 0.45), P(-0.04, 0.815, 0.45), P(0.085, 0.805, 0.41), P(-0.085, 0.805, 0.41)], 0.015 * s, { tiny: true });
        // pedipalps with hooks
        for (const [bone, side] of [[palpL, 1], [palpR, -1]]) {
            addLimb(b, "shell", bone, P(side * 0.07, 0.67, 0.5), P(side * 0.11, 0.6, 0.64), { r0: 0.03 * s, r1: 0.022 * s, radial: 5, rings: 2, base: 0.4, tip: 0.3 });
            addSpike(b, "shell", bone, P(side * 0.11, 0.6, 0.64), normalize([-side * 0.3, -0.5, 1]), 0.11 * s, 0.02 * s, { bendDir: [0, -1, 0], bend: 0.03 * s, tiny: true });
        }
        // abdomen: four plates, tapering back
        addCarapace(b, abdomen, {
            length: 0.64 * s, width: 0.56 * s, height: 0.32 * s, top: 0.62, ridge: 0.018 * s, plates: 4, radial: 14, rings: 12, taperFront: 0.25, taperBack: 0.75,
        }, { at: P(0, 0.76, -0.42), seed: seed + 2, paintOptions: { base: [0.55, 0.57, 0.56], belly: [0.9, 0.88, 0.8] } });
        addGlowDots(b, abdomen, [P(0.2, 0.86, -0.3), P(-0.2, 0.86, -0.3), P(0.16, 0.88, -0.52), P(-0.16, 0.88, -0.52)], 0.018 * s, { tiny: true, squash: 0.6 });

        // dorsal fan of sensory growths with glowing tips (on its own bone: lies back, rises)
        if (b.detail >= 0.5) {
            const rays = 7;
            const fanGeometry = frill({ rays, length: 0.42 * s, spread: 1.5, radius: 0.012 * s, radial: b.seg(5, 3), membrane: 0.55 });
            place(fanGeometry, { at: P(0, 0.8, -0.08) });
            paint(fanGeometry, solidPaint(0.4 * SHADE * tint[0], 0.4 * SHADE * tint[1], 0.42 * SHADE * tint[2], PAINT_CHROMA));
            boxUv(fanGeometry, uvScale(b));
            b.add("shell", fanGeometry, fan);
            const tips = [];
            for (let i = 0; i < rays; i += 1) {
                const a = -0.75 + (1.5 * i) / (rays - 1);
                tips.push([0, 0.8 * s + Math.cos(a) * 0.42 * s, -0.08 * s + Math.sin(a) * 0.42 * s]);
            }
            addGlowDots(b, fan, tips, 0.02 * s);
        } else {
            addSpike(b, "shell", fan, P(0, 0.8, -0.08), [0, 1, 0], 0.4 * s, 0.05 * s);
        }

        // mother: a pale, veined egg sac on the abdomen
        if (eggSac) {
            addBlob(b, "shell", abdomen, P(0, 0.86, -0.78), [0.3 * s, 0.26 * s, 0.38 * s], { radial: 14, rings: 10, color: [1.1, 1.05, 0.95] });
            const veins = [];
            for (let i = 0; i < 8; i += 1) {
                const a = (i / 8) * Math.PI * 2;
                veins.push(P(Math.cos(a) * 0.27, 0.86 + Math.sin(a) * 0.22, -0.78 - 0.1 * Math.sin(a * 2)));
            }
            addGlowDots(b, abdomen, veins, 0.03 * s, { squash: 0.5 });
        }

        // eight legs with high arches
        const pairZ = [0.26, 0.12, -0.02, -0.16];
        const footZ = [0.85, 0.32, -0.22, -0.78];
        const footX = [1.0, 1.18, 1.16, 0.98];
        for (let i = 0; i < 4; i += 1) {
            for (const side of [1, -1]) {
                const phase = ((side > 0 ? 0 : 0.5) + i * 0.25) % 1;
                addLeg(b, {
                    name: `leg${i}${side > 0 ? "L" : "R"}`,
                    parent: body,
                    side,
                    coxaFrom: P(side * 0.18, 0.71, pairZ[i]),
                    hip: P(side * 0.27, 0.7, pairZ[i]),
                    foot: P(side * footX[i], 0, footZ[i]),
                    L1: 0.8 * s,
                    L2: 0.9 * s,
                    pole: [side * 0.55, 1, 0],
                    femurR: [0.045 * s, 0.034 * s],
                    tibiaR: [0.034 * s, 0.007 * s],
                    phase,
                    group: Math.round(phase * 4) % 4,
                    spines: 2,
                });
            }
        }
        if (elite) {
            [0.2, 0.02, -0.3, -0.5].forEach((z, i) => {
                const y = i < 2 ? 0.82 : 0.9;
                addSpike(b, "shell", i < 2 ? body : abdomen, P(0.12, y, z), normalize([0.6, 1, -0.4]), 0.12 * s, 0.022 * s, { bendDir: [0, 0, -1], bend: 0.03 * s });
                addSpike(b, "shell", i < 2 ? body : abdomen, P(-0.12, y, z), normalize([-0.6, 1, -0.4]), 0.12 * s, 0.022 * s, { bendDir: [0, 0, -1], bend: 0.03 * s });
            });
        }

        b.chain([abdomen], { k: 60, wave: 0.05, gain: 0.5 });
        b.mandibles.push({ bone: palpL, side: 1, open: 0.3 }, { bone: palpR, side: -1, open: 0.3 });
        b.fans.push({ bone: fan, axis: "x", rest: -1.0, open: 0.05 });
        b.breathers.push({ bone: abdomen, amp: 1.4, phase: 0.3 });
        b.pose(head, [-0.3, 0, 0], [0.35, 0, 0]);
        b.sphere("body", body, P(0, 0.72, 0.08), 0.36 * s);
        b.sphere("head", head, P(0, 0.74, 0.43), 0.18 * s);
        b.sphere("abdomen", abdomen, P(0, 0.77, -0.42), 0.34 * s);
        if (eggSac) b.sphere("sac", abdomen, P(0, 0.86, -0.78), 0.32 * s);
        b.gait = scaledGait(GAIT_DEFS.stalker, s);
        b.lunge = 0.16 * s;
    };
}
