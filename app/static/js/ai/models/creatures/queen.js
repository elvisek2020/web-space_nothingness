// [C] Swarm queen (doc 03, 10.3): a custom rig, upright 3.2 m. A six-legged lower
// body, an upright ribbed torso with two raptorial arms, a compact armoured head with
// mandibles (deliberately no long smooth crested skull), a crown of twelve sensory
// stalks with glowing tips, and a long trailing abdomen (six bones, smooth skinning):
// dorsal chitin plates over a pale segmented core with bioluminescent rings between them.
import * as THREE from "three";
import { boxUv, chainWeights, chitinPaint, finalize, paint, place, ringedTube, solidPaint } from "../geometry-kit.js";
import { addCarapace, addGlowDots, addLeg, addLimb, addSpike, alternatingPhase, normalize, SHADE, uvScale } from "./common.js";

const QUEEN_GAIT = Object.freeze({ strideLen: 1.7, strideScale: 0.3, swingFrac: 0.4, stepHeight: 0.32, maxReach: 1.1 });

export function queenModel({ seed = 61, tint = [1, 1, 1] } = {}) {
    // tint: optional pattern tint; the type hue is corrected once per template (VIS-3, catalog.js)
    return (b, { elite }) => {
        const P = (x, y, z) => b.p(x, y, z);
        const s = b.s;
        b.tint = tint;
        const root = b.bone("root", -1, [0, 0, 0]);
        const body = b.bone("body", root, P(0, 1.35, 0));
        b.body = body;
        const torso = b.bone("torso", body, P(0, 1.72, 0.25));
        const chest = b.bone("chest", torso, P(0, 2.32, 0.48));
        const neck = b.bone("neck", chest, P(0, 2.62, 0.6));
        const head = b.bone("head", neck, P(0, 2.86, 0.72));
        b.head = head;
        b.neck.push(neck);
        const crown = b.bone("crown", head, P(0, 3.0, 0.62));
        const mandibleL = b.bone("mandibleL", head, P(0.12, 2.76, 1.0));
        const mandibleR = b.bone("mandibleR", head, P(-0.12, 2.76, 1.0));
        const arms = [];
        for (const side of [1, -1]) {
            const upper = b.bone(`arm${side > 0 ? "L" : "R"}1`, chest, P(side * 0.42, 2.38, 0.56));
            const fore = b.bone(`arm${side > 0 ? "L" : "R"}2`, upper, P(side * 0.66, 1.98, 0.9));
            arms.push({ side, upper, fore });
        }
        const abdomenPoints = [[1.32, -0.62], [1.18, -1.08], [1.0, -1.52], [0.8, -1.95], [0.6, -2.35], [0.45, -2.72]];
        const abdomen = [];
        abdomenPoints.forEach(([y, z], i) => abdomen.push(b.bone(`abdomen${i}`, i === 0 ? body : abdomen[i - 1], P(0, y, z))));

        // lower body
        addCarapace(b, body, {
            length: 1.15 * s, width: 1.25 * s, height: 0.62 * s, top: 0.58, ridge: 0.04 * s, plates: 3, radial: 16, rings: 12, taperFront: 0.35, taperBack: 0.35,
        }, { at: P(0, 1.35, 0.0), seed, paintOptions: { base: [0.5, 0.5, 0.5], belly: [0.3, 0.28, 0.26] } });
        // upright ribbed torso
        addCarapace(b, torso, {
            length: 0.95 * s, width: 0.78 * s, height: 0.6 * s, top: 0.5, ridge: 0.05 * s, plates: 5, radial: 16, rings: 15, taperFront: 0.3, taperBack: 0.3,
        }, { at: P(0, 1.95, 0.36), rotation: [-1.15, 0, 0], seed: seed + 1, paintOptions: { base: [0.55, 0.55, 0.55], belly: [0.85, 0.8, 0.7], axis: 1 } });
        // shoulders
        addCarapace(b, chest, {
            length: 0.55 * s, width: 1.0 * s, height: 0.42 * s, top: 0.6, ridge: 0.03 * s, radial: 16, rings: 9, taperFront: 0.5, taperBack: 0.5,
        }, { at: P(0, 2.38, 0.48), seed: seed + 2, paintOptions: { base: [0.6, 0.6, 0.58], belly: [0.35, 0.33, 0.3] } });
        addLimb(b, "shell", neck, P(0, 2.5, 0.55), P(0, 2.84, 0.72), { r0: 0.17 * s, r1: 0.13 * s, bulge: 0.12, radial: 10, rings: 3, base: 0.45, tip: 0.4, joint: 0.5 });
        // compact armoured head
        addCarapace(b, head, {
            length: 0.6 * s, width: 0.48 * s, height: 0.36 * s, top: 0.6, ridge: 0.03 * s, plates: 2, radial: 14, rings: 10, taperFront: 0.7, taperBack: 0.25,
        }, { at: P(0, 2.9, 0.86), rotation: [0.35, 0, 0], seed: seed + 3, paintOptions: { base: [0.5, 0.5, 0.48], belly: [0.12, 0.1, 0.1], bellyEdge: -0.15 } });
        addGlowDots(b, head, [P(0.1, 2.98, 1.08), P(-0.1, 2.98, 1.08), P(0.17, 2.94, 1.0), P(-0.17, 2.94, 1.0), P(0.2, 2.88, 0.92), P(-0.2, 2.88, 0.92)], 0.035 * s);
        for (const [bone, side] of [[mandibleL, 1], [mandibleR, -1]]) {
            addSpike(b, "shell", bone, P(side * 0.12, 2.76, 1.0), normalize([side * 0.3, -0.35, 1]), 0.38 * s, 0.05 * s, { bendDir: [-side, 0, 0], bend: 0.14 * s, shade: 0.35, tip: 0.1 });
        }
        // crown: twelve sensory stalks fanning around the back of the head, glowing tips
        const stalks = 12;
        const tips = [];
        for (let i = 0; i < stalks; i += 1) {
            const a = -1.45 + (2.9 * i) / (stalks - 1);
            const dir = normalize([Math.sin(a), Math.cos(a) * 0.9 + 0.25, -0.55]);
            const base = P(Math.sin(a) * 0.16, 3.0 + Math.cos(a) * 0.08, 0.62);
            const length = (0.5 + 0.12 * Math.cos(a)) * s;
            addSpike(b, "shell", crown, base, dir, length, 0.028 * s, { bendDir: [0, 0, -1], bend: 0.12 * s, shade: 0.45, tip: 0.3, radial: 4 });
            tips.push([base[0] + dir[0] * length, base[1] + dir[1] * length - 0.05 * s, base[2] + dir[2] * length - 0.1 * s]);
        }
        addGlowDots(b, crown, tips, 0.035 * s);
        // raptorial arms
        arms.forEach(({ side, upper, fore }) => {
            const shoulder = P(side * 0.42, 2.38, 0.56);
            const elbow = P(side * 0.66, 1.98, 0.9);
            addLimb(b, "shell", upper, shoulder, elbow, { r0: 0.1 * s, r1: 0.075 * s, bulge: 0.25, radial: 8, rings: 3, base: 0.5, tip: 0.42 });
            addLimb(b, "shell", fore, elbow, P(side * 0.62, 2.22, 1.25), { r0: 0.075 * s, r1: 0.055 * s, bulge: 0.15, radial: 8, rings: 3, base: 0.45, tip: 0.35 });
            addSpike(b, "shell", fore, P(side * 0.62, 2.22, 1.25), normalize([-side * 0.1, -0.8, 0.6]), 0.62 * s, 0.05 * s, { bendDir: [0, 0, -1], bend: 0.18 * s, shade: 0.3, tip: 0.1 });
        });

        // trailing abdomen: pale core (smooth over six bones), dorsal plates, glowing rings
        const coreLength = 2.35 * s;
        const core = ringedTube({ length: coreLength, radiusFn: (t) => (0.5 - 0.3 * t) * s, ringEvery: 0.38 * s, radial: b.seg(14, 6), segments: b.seg(26, 8), ringAmount: 0.06 });
        place(core, { rotation: [-0.42, Math.PI, 0], at: P(0, 1.32, -0.5) });
        paint(core, chitinPaint({ seed: seed + 5, size: s, base: [0.85 * SHADE * tint[0], 0.8 * SHADE * tint[1], 0.75 * SHADE * tint[2]], belly: [1.3 * SHADE * tint[0], 1.2 * SHADE * tint[1], 1.1 * SHADE * tint[2]], grooveEvery: 0.38 * s, grooveWidth: 0.08 }));
        boxUv(core, uvScale(b));
        b.add("shell", core, abdomen[0], chainWeights(abdomen.map((bone, i) => ({ bone, at: abdomenPoints[i][1] * s }))));
        abdomenPoints.forEach(([y, z], i) => {
            const t = i / (abdomenPoints.length - 1);
            const r = (0.5 - 0.3 * t) * s;
            addCarapace(b, abdomen[i], {
                length: 0.5 * s * (1 - 0.25 * t), width: r * 2.25, height: r * 1.05, top: 0.85, ridge: 0.03 * s, radial: 12, rings: 6, taperFront: 0.4, taperBack: 0.4,
            }, { at: [0, y * s + r * 0.42, z * s], rotation: [-0.42, 0, 0], seed: seed + 10 + i, paintOptions: { base: [0.5, 0.5, 0.48], belly: [0.5, 0.48, 0.45] } });
            // bioluminescent ring under the plate edge
            if (i > 0 && b.detail >= 0.5) {
                const ring = finalize(new THREE.TorusGeometry(r * 0.98, 0.03 * s, b.seg(4, 3), b.seg(18, 8)));
                place(ring, { rotation: [-0.42, 0, 0], at: [0, y * s, z * s + 0.22 * s] });
                paint(ring, solidPaint(1, 1, 1));
                boxUv(ring, uvScale(b));
                b.add("glow", ring, abdomen[i]);
            }
        });

        // six long legs
        const pairZ = [0.36, 0.06, -0.26];
        const footZ = [1.45, 0.25, -1.05];
        const footX = [1.85, 2.15, 1.9];
        for (let i = 0; i < 3; i += 1) {
            for (const side of [1, -1]) {
                addLeg(b, {
                    name: `leg${i}${side > 0 ? "L" : "R"}`,
                    parent: body,
                    side,
                    coxaFrom: P(side * 0.4, 1.32, pairZ[i]),
                    hip: P(side * 0.56, 1.3, pairZ[i]),
                    foot: P(side * footX[i], 0, footZ[i]),
                    L1: 1.3 * s,
                    L2: 1.55 * s,
                    pole: [side * 0.6, 1, 0],
                    femurR: [0.11 * s, 0.08 * s],
                    tibiaR: [0.08 * s, 0.018 * s],
                    phase: alternatingPhase(i, side),
                    group: alternatingPhase(i, side) > 0 ? 1 : 0,
                    radial: 8,
                    spines: 3,
                });
            }
        }
        if (elite) {
            [1.6, 1.85, 2.1].forEach((y) => {
                for (const side of [1, -1]) addSpike(b, "shell", torso, P(side * 0.3, y, 0.2), normalize([side, 0.4, -0.8]), 0.25 * s, 0.04 * s, { bendDir: [0, 1, 0], bend: 0.05 * s });
            });
        }

        b.chain(abdomen, { k: 20, wave: 0.12, gain: 0.6, droop: 0.01 });
        b.mandibles.push({ bone: mandibleL, side: 1, open: 0.35 }, { bone: mandibleR, side: -1, open: 0.35 });
        b.fans.push({ bone: crown, axis: "x", rest: 0.25, open: -0.2 });
        b.breathers.push({ bone: torso, amp: 0.5 }, { bone: abdomen[1], amp: 1.6, phase: 0.3 });
        arms.forEach(({ side, upper, fore }) => {
            b.pose(upper, [-0.8, 0, side * 0.3], [0.6, 0, 0]);
            b.pose(fore, [-0.6, 0, 0], [0.8, 0, 0]);
        });
        b.pose(torso, [-0.12, 0, 0], [0.15, 0, 0]);
        b.sphere("body", body, P(0, 1.35, 0.0), 0.72 * s);
        b.sphere("chest", chest, P(0, 2.28, 0.46), 0.55 * s);
        b.sphere("head", head, P(0, 2.92, 0.86), 0.36 * s);
        b.sphere("abdomen", abdomen[2], P(0, 1.05, -1.5), 0.62 * s);
        b.sphere("tail", abdomen[4], P(0, 0.62, -2.35), 0.42 * s);
        b.gait = { ...QUEEN_GAIT, strideLen: QUEEN_GAIT.strideLen * s, stepHeight: QUEEN_GAIT.stepHeight * s, maxReach: QUEEN_GAIT.maxReach * s };
        b.lunge = 0.25 * s;
        b.deathCurl = 0.5;
    };
}
