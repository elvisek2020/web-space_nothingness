// [C] Spitter family (doc 03, 10.1 and 10.3): a squat hexapod artillery creature with
// a huge translucent acid abdomen (0.9 m) held in chitin bands, a two-bone neck, a
// throat sac that swells (× 1.6) and glows while it charges a spit. The mutant boss
// (× 1.8) carries two more acid sacs on its back.
import * as THREE from "three";
import { GAIT_DEFS } from "../../behavior-defaults.js";
import { boxUv, finalize, paint, PAINT_CHROMA, place, solidPaint } from "../geometry-kit.js";
import { addBlob, addCarapace, addGlowDots, addLeg, addLimb, addSpike, alternatingPhase, normalize, SHADE, uvScale } from "./common.js";

function scaledGait(def, s) {
    return { ...def, strideLen: def.strideLen * s, stepHeight: def.stepHeight * s, maxReach: def.maxReach * s };
}

/** Width of a sac band along the body (× its thickness): flat straps, not wires (VIS-3). */
const BAND_FLAT = 1.7;

/** Chitin band (torus) around the Z axis with an elliptical cross-section. */
function addBand(b, bone, at, rx, ry, tube, tint, yaw = 0) {
    const geometry = finalize(new THREE.TorusGeometry(1, tube / rx, b.seg(5, 3), b.seg(22, 10)));
    place(geometry, { scale: [rx, ry, rx * BAND_FLAT] });
    place(geometry, { at, rotation: [0, yaw, 0] });
    paint(geometry, solidPaint(0.32 * SHADE * tint[0], 0.32 * SHADE * tint[1], 0.32 * SHADE * tint[2], PAINT_CHROMA));
    boxUv(geometry, uvScale(b));
    b.add("shell", geometry, bone);
}

export function spitterModel({ sideSacs = false, seed = 51, tint = [1, 1, 1] } = {}) {
    // tint: optional pattern tint; the type hue is corrected once per template (VIS-3, catalog.js)
    return (b, { elite }) => {
        const P = (x, y, z) => b.p(x, y, z);
        const s = b.s;
        b.tint = tint;
        b.extraKind = "sac";
        const root = b.bone("root", -1, [0, 0, 0]);
        const body = b.bone("body", root, P(0, 0.5, 0.05));
        b.body = body;
        const thorax = b.bone("thorax", body, P(0, 0.52, 0.15));
        const neck1 = b.bone("neck1", body, P(0, 0.6, 0.4));
        const neck2 = b.bone("neck2", neck1, P(0, 0.72, 0.55));
        const head = b.bone("head", neck2, P(0, 0.78, 0.66));
        b.head = head;
        b.neck.push(neck1, neck2);
        const throat = b.bone("throat", neck1, P(0, 0.57, 0.58));
        const jawL = b.bone("jawL", head, P(0.05, 0.72, 0.84));
        const jawR = b.bone("jawR", head, P(-0.05, 0.72, 0.84));
        const abdomen = b.bone("abdomen", body, P(0, 0.62, -0.18));

        // squat thorax
        addCarapace(b, thorax, {
            length: 0.64 * s, width: 0.68 * s, height: 0.38 * s, top: 0.62, ridge: 0.04 * s, plates: 3, radial: 14, rings: 12, taperFront: 0.45, taperBack: 0.3,
        }, { at: P(0, 0.52, 0.15), seed, paintOptions: { base: [0.55, 0.55, 0.52], belly: [0.85, 0.8, 0.7] } });
        // neck segments
        addLimb(b, "shell", neck1, P(0, 0.56, 0.36), P(0, 0.7, 0.55), { r0: 0.14 * s, r1: 0.12 * s, bulge: 0.15, radial: 9, rings: 3, base: 0.5, tip: 0.45, joint: 0.5 });
        addLimb(b, "shell", neck2, P(0, 0.7, 0.55), P(0, 0.79, 0.68), { r0: 0.12 * s, r1: 0.1 * s, bulge: 0.1, radial: 9, rings: 2, base: 0.48, tip: 0.42, joint: 0.5 });
        // blunt head pointing down-forward, dark mouth
        addCarapace(b, head, {
            length: 0.32 * s, width: 0.3 * s, height: 0.24 * s, top: 0.55, ridge: 0.02 * s, radial: 12, rings: 9, taperFront: 0.7, taperBack: 0.3,
        }, { at: P(0, 0.79, 0.74), rotation: [0.35, 0, 0], seed: seed + 1, paintOptions: { base: [0.48, 0.48, 0.45], belly: [0.1, 0.08, 0.08], bellyEdge: -0.1 } });
        addGlowDots(b, head, [P(0.07, 0.86, 0.8), P(-0.07, 0.86, 0.8), P(0.11, 0.83, 0.74), P(-0.11, 0.83, 0.74)], 0.02 * s);
        // mouth hooks (move like mandibles)
        for (const [bone, side] of [[jawL, 1], [jawR, -1]]) {
            addSpike(b, "shell", bone, P(side * 0.05, 0.72, 0.84), normalize([side * 0.2, -0.6, 0.6]), 0.1 * s, 0.022 * s, { bendDir: [-side, 0, 0], bend: 0.03 * s, shade: 0.3, tip: 0.1 });
        }
        // throat sac: swells and glows when charging
        addBlob(b, "extra", throat, P(0, 0.56, 0.6), [0.12 * s, 0.1 * s, 0.13 * s], { radial: 10, rings: 7 });

        // the acid abdomen: translucent glowing sac in chitin bands, a dorsal plate on top
        addBlob(b, "extra", abdomen, P(0, 0.66, -0.5), [0.42 * s, 0.38 * s, 0.5 * s], { radial: 18, rings: 12 });
        // VIS-3: five flat straps cover about half of the sac, the acid shows in the slits between them
        [-0.14, -0.32, -0.5, -0.68, -0.86].forEach((z) => {
            const t = (z * 1 + 0.5) / 0.5; // −1..1 along the sac
            const k = Math.sqrt(Math.max(0.05, 1 - t * t));
            addBand(b, abdomen, P(0, 0.66, z), 0.43 * k * s, 0.39 * k * s, 0.032 * s, tint);
        });
        addCarapace(b, abdomen, {
            length: 0.5 * s, width: 0.46 * s, height: 0.14 * s, top: 0.9, ridge: 0.02 * s, plates: 2, radial: 12, rings: 8, taperFront: 0.3, taperBack: 0.5,
        }, { at: P(0, 0.95, -0.36), rotation: [-0.12, 0, 0], seed: seed + 2, paintOptions: { base: [0.5, 0.5, 0.48], belly: [0.4, 0.38, 0.35] } });
        if (sideSacs) {
            for (const side of [1, -1]) {
                addBlob(b, "extra", thorax, P(side * 0.36, 0.72, 0.0), [0.2 * s, 0.18 * s, 0.24 * s], { radial: 12, rings: 8 });
                addBand(b, thorax, P(side * 0.36, 0.72, 0.0), 0.21 * s, 0.19 * s, 0.022 * s, tint);
                // VIS-3: a second strap across the first one cages the side sac
                addBand(b, thorax, P(side * 0.36, 0.72, 0.0), 0.25 * s, 0.19 * s, 0.022 * s, tint, Math.PI / 2);
            }
        }

        // six stocky legs
        const pairZ = [0.34, 0.17, 0.0];
        const footZ = [0.62, 0.18, -0.28];
        const footX = [0.66, 0.74, 0.68];
        for (let i = 0; i < 3; i += 1) {
            for (const side of [1, -1]) {
                addLeg(b, {
                    name: `leg${i}${side > 0 ? "L" : "R"}`,
                    parent: body,
                    side,
                    coxaFrom: P(side * 0.22, 0.46, pairZ[i]),
                    hip: P(side * 0.31, 0.44, pairZ[i]),
                    foot: P(side * footX[i], 0, footZ[i]),
                    L1: 0.38 * s,
                    L2: 0.46 * s,
                    pole: [side * 0.8, 1, 0],
                    femurR: [0.075 * s, 0.056 * s],
                    tibiaR: [0.05 * s, 0.014 * s],
                    phase: alternatingPhase(i, side),
                    group: alternatingPhase(i, side) > 0 ? 1 : 0,
                    radial: 7,
                    spines: 1,
                });
            }
        }
        if (elite) {
            [0.3, 0.12, -0.04].forEach((z) => {
                for (const side of [1, -1]) addSpike(b, "shell", thorax, P(side * 0.16, 0.84, z), normalize([side * 0.5, 1, -0.3]), 0.1 * s, 0.024 * s, { bendDir: [0, 0, -1], bend: 0.03 * s });
            });
        }

        b.mandibles.push({ bone: jawL, side: 1, open: 0.35 }, { bone: jawR, side: -1, open: 0.35 });
        b.inflaters.push({ bone: throat, scale: 1.6 });
        b.breathers.push({ bone: thorax, amp: 0.7 }, { bone: abdomen, amp: 1.8, phase: 0.3 });
        b.chain([abdomen], { k: 50, wave: 0.03, gain: 0.35 });
        b.pose(neck1, [-0.35, 0, 0], [0.25, 0, 0]);
        b.pose(head, [-0.25, 0, 0], [0.3, 0, 0]);
        b.sphere("body", thorax, P(0, 0.52, 0.15), 0.38 * s);
        b.sphere("head", head, P(0, 0.8, 0.74), 0.17 * s);
        b.sphere("sac", abdomen, P(0, 0.66, -0.5), 0.46 * s);
        if (sideSacs) {
            b.sphere("sacL", thorax, P(0.36, 0.72, 0.0), 0.22 * s);
            b.sphere("sacR", thorax, P(-0.36, 0.72, 0.0), 0.22 * s);
        }
        b.gait = scaledGait(GAIT_DEFS.spitter, s);
        b.lunge = 0.08 * s;
        b.deathCurl = 0.35;
    };
}
