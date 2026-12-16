// [C] Crawler family (doc 03, 10.1 and 10.3): the low, wide hexapod pack predator and
// the alpha boss (× 2.2, eight legs, a dorsal crest of spines). Length 1.3 m, back
// 0.45 m; wedge head with six amber eyes, three overlapping thorax plates, a bulbous
// segmented abdomen with a pale belly and glowing spiracles, hooked mandibles, a tail stub.
import { GAIT_DEFS } from "../../behavior-defaults.js";
import { boxUv, chainWeights, chitinPaint, paint, place, ringedTube, topAt } from "../geometry-kit.js";
import { addCarapace, addGlowDots, addLeg, addLimb, addSpike, alternatingPhase, normalize, SHADE, uvScale } from "./common.js";

function scaledGait(def, s) {
    return { ...def, strideLen: def.strideLen * s, stepHeight: def.stepHeight * s, maxReach: def.maxReach * s };
}

/**
 * Crawler model factory. options: { legPairs = 3, crest = false, seed }.
 * Returns define(builder, { lod, elite }) for createRigTemplate().
 */
export function crawlerModel({ legPairs = 3, crest = false, seed = 11, tint = [1, 1, 1] } = {}) {
    // tint: optional pattern tint; the type hue is corrected once per template (VIS-3, catalog.js)
    return (b, { elite }) => {
        const P = (x, y, z) => b.p(x, y, z);
        const s = b.s;
        b.tint = tint;
        const root = b.bone("root", -1, [0, 0, 0]);
        const body = b.bone("body", root, P(0, 0.3, 0.02));
        b.body = body;
        const thorax = b.bone("thorax", body, P(0, 0.31, 0.1));
        const head = b.bone("head", body, P(0, 0.3, 0.33));
        b.head = head;
        const mandibleL = b.bone("mandibleL", head, P(0.07, 0.25, 0.56));
        const mandibleR = b.bone("mandibleR", head, P(-0.07, 0.25, 0.56));
        const abdomen = b.bone("abdomen", body, P(0, 0.31, -0.1));
        const tail1 = b.bone("tail1", abdomen, P(0, 0.28, -0.55));
        const tail2 = b.bone("tail2", tail1, P(0, 0.26, -0.63));
        const tail3 = b.bone("tail3", tail2, P(0, 0.24, -0.7));

        // --- thorax: three overlapping plates with a low ridge
        const thoraxShell = addCarapace(b, thorax, {
            length: 0.52 * s, width: 0.52 * s, height: 0.28 * s, top: 0.62, ridge: 0.025 * s, plates: 3, radial: 14, rings: 12, taperFront: 0.35, taperBack: 0.5,
        }, { at: P(0, 0.31, 0.1), seed, paintOptions: { base: [0.6, 0.6, 0.56], belly: [0.3, 0.27, 0.25], bellyEdge: -0.3 } });

        // --- head: a wedge, nose slightly down; dark mouth underneath
        addCarapace(b, head, {
            length: 0.33 * s, width: 0.33 * s, height: 0.18 * s, top: 0.58, ridge: 0.015 * s, radial: 12, rings: 9, taperFront: 1.4, taperBack: 0.2,
        }, { at: P(0, 0.295, 0.45), rotation: [0.12, 0, 0], seed: seed + 1, paintOptions: { base: [0.42, 0.42, 0.4], belly: [0.12, 0.1, 0.1], bellyEdge: -0.2, mottle: 0.15 } });
        // brow ridges over the eyes
        for (const side of [1, -1]) {
            addLimb(b, "shell", head, P(side * 0.05, 0.36, 0.5), P(side * 0.13, 0.335, 0.42), { r0: 0.018 * s, r1: 0.012 * s, bulge: 0.1, radial: 5, rings: 2, base: 0.75, tip: 0.6, joint: 0.8, tiny: true });
        }
        // six amber eyes, front pair largest
        addGlowDots(b, head, [P(0.05, 0.335, 0.555), P(-0.05, 0.335, 0.555)], 0.024 * s);
        addGlowDots(b, head, [P(0.092, 0.33, 0.51), P(-0.092, 0.33, 0.51)], 0.019 * s);
        addGlowDots(b, head, [P(0.118, 0.315, 0.455), P(-0.118, 0.315, 0.455)], 0.015 * s);
        // antennae (two segments)
        for (const side of [1, -1]) {
            addLimb(b, "shell", head, P(side * 0.045, 0.345, 0.55), P(side * 0.12, 0.45, 0.66), { r0: 0.011 * s, r1: 0.007 * s, bulge: 0, radial: 4, rings: 1, base: 0.5, tip: 0.4, joint: 0.6, tiny: true });
            addLimb(b, "shell", head, P(side * 0.12, 0.45, 0.66), P(side * 0.22, 0.47, 0.86), { r0: 0.007 * s, r1: 0.002 * s, bulge: 0, radial: 4, rings: 1, base: 0.4, tip: 0.2, joint: 0.6, tiny: true });
        }
        // hooked mandibles curving inwards
        for (const [bone, side] of [[mandibleL, 1], [mandibleR, -1]]) {
            const base = P(side * 0.07, 0.25, 0.555);
            addSpike(b, "shell", bone, base, normalize([side * 0.25, -0.15, 1]), 0.2 * s, 0.032 * s, { bendDir: [-side, 0, 0], bend: 0.09 * s, shade: 0.5, tip: 0.12 });
        }

        // --- abdomen: segmented, bulbous, pale belly, spiracles
        const abdomenShell = addCarapace(b, abdomen, {
            length: 0.66 * s, width: 0.6 * s, height: 0.36 * s, top: 0.55, ridge: 0.012 * s, plates: 5, radial: 14, rings: 15, taperFront: 0.2, taperBack: 0.85,
        }, { at: P(0, 0.31, -0.27), seed: seed + 2, paintOptions: { base: [0.55, 0.56, 0.5], belly: [1.05, 0.98, 0.8], bellyEdge: -0.15, mottle: 0.22 } });
        const spiracles = [];
        for (let i = 0; i < 3; i += 1) {
            const z = -0.14 - i * 0.11;
            const halfWidth = 0.29 * Math.sin(Math.min(1, ((z + 0.58) / 0.62) * 2) * Math.PI / 2) ** 0.7;
            spiracles.push(P(halfWidth * 0.97, 0.3, z), P(-halfWidth * 0.97, 0.3, z));
        }
        addGlowDots(b, abdomen, spiracles, 0.017 * s, { squash: 0.7, tiny: true });

        // --- tail stub, smooth over three bones
        const tail = ringedTube({ length: 0.22 * s, radiusFn: (t) => (0.075 - 0.06 * t) * s, ringEvery: 0.045 * s, radial: b.seg(8, 4), segments: b.seg(8, 3), ringAmount: 0.12 });
        place(tail, { rotation: [0.25, Math.PI, 0], at: P(0, 0.3, -0.52) });
        paint(tail, chitinPaint({ seed: seed + 3, size: s, mottle: 0.15, belly: [0.8 * SHADE * tint[0], 0.76 * SHADE * tint[1], 0.66 * SHADE * tint[2]], base: [0.45 * SHADE * tint[0], 0.45 * SHADE * tint[1], 0.42 * SHADE * tint[2]] }));
        boxUv(tail, uvScale(b));
        b.add("shell", tail, tail1, chainWeights([
            { bone: abdomen, at: -0.52 * s }, { bone: tail1, at: -0.57 * s }, { bone: tail2, at: -0.65 * s }, { bone: tail3, at: -0.72 * s },
        ]));

        // --- legs: coxa on the thorax side, femur up to a high knee, long tapering tibia
        const pairZ = legPairs === 4 ? [0.22, 0.11, 0.0, -0.1] : [0.2, 0.07, -0.06];
        const footZ = legPairs === 4 ? [0.34, 0.12, -0.1, -0.3] : [0.32, 0.08, -0.26];
        const footX = legPairs === 4 ? [0.56, 0.62, 0.6, 0.54] : [0.54, 0.6, 0.56];
        for (let i = 0; i < pairZ.length; i += 1) {
            for (const side of [1, -1]) {
                const za = pairZ[i];
                addLeg(b, {
                    name: `leg${i}${side > 0 ? "L" : "R"}`,
                    parent: body,
                    side,
                    coxaFrom: P(side * 0.14, 0.28, za),
                    hip: P(side * 0.23, 0.27, za),
                    foot: P(side * footX[i], 0, footZ[i]),
                    L1: 0.3 * s,
                    L2: 0.42 * s,
                    pole: [side * 0.9, 1, 0],
                    femurR: [0.058 * s, 0.044 * s],
                    tibiaR: [0.04 * s, 0.009 * s],
                    phase: alternatingPhase(i, side),
                    group: alternatingPhase(i, side) > 0 ? 1 : 0,
                    spines: 2,
                });
            }
        }

        // --- dorsal spines: elite and the alpha crest
        const spines = [];
        if (crest) {
            [0.24, 0.15, 0.06, -0.03, -0.13, -0.22, -0.31, -0.4].forEach((z, i) => spines.push({ z, length: (i < 3 ? 0.13 : 0.11) - i * 0.005, shell: z > -0.02 ? thoraxShell : abdomenShell, bone: z > -0.02 ? thorax : abdomen }));
        }
        if (elite) {
            [0.18, 0.04, -0.2, -0.34].forEach((z) => spines.push({ z, length: 0.09, shell: z > -0.02 ? thoraxShell : abdomenShell, bone: z > -0.02 ? thorax : abdomen, pair: true }));
        }
        spines.forEach((spine) => {
            const z = spine.z * s;
            const top = topAt(spine.shell, 0, z, 0.04 * s, 0.45 * s);
            const xs = spine.pair ? [0.07 * s, -0.07 * s] : [0];
            xs.forEach((x) => {
                const y = spine.pair ? topAt(spine.shell, x, z, 0.04 * s, top) : top;
                addSpike(b, "shell", spine.bone, [x, y - 0.01 * s, z], normalize([x * 2, 1, -0.55]), spine.length * s, 0.024 * s, { bendDir: [0, 0, -1], bend: 0.04 * s, shade: 0.65, tip: 0.2 });
            });
        });

        // --- rig data
        b.chain([abdomen], { k: 70, wave: 0, gain: 0.45 });
        b.chain([tail1, tail2, tail3], { k: 25, gain: 0.8, droop: 0.05 });
        b.mandibles.push({ bone: mandibleL, side: 1, open: 0.4 }, { bone: mandibleR, side: -1, open: 0.4 });
        b.breathers.push({ bone: thorax, amp: 0.8 }, { bone: abdomen, amp: 1.5, phase: 0.3 });
        b.pose(head, [-0.28, 0, 0], [0.32, 0, 0]);
        b.pose(tail1, [-0.35, 0, 0], [0.1, 0, 0]);
        b.sphere("body", thorax, P(0, 0.3, 0.1), 0.3 * s);
        b.sphere("head", head, P(0, 0.29, 0.46), 0.19 * s);
        b.sphere("abdomen", abdomen, P(0, 0.31, -0.28), 0.33 * s);
        b.gait = scaledGait(GAIT_DEFS.crawler, s);
        b.lunge = 0.14 * s;
    };
}
