// [C] Ram (doc 03, 10.2): a heavy quadruped whose frontal shield grew out of assimilated
// hull plates. Wedge-shaped "bulldozer": columnar front legs, short hind legs, withers
// 1.5 m, length 2.6 m, width 1.6 m; the head sits low under a wide riveted metal shield
// (extra slot, `plate` material: metal 0.8, roughness 0.45) and the soft back carries
// glowing veins (glow slot, the weak point `hump`).
import * as THREE from "three";
import { GAIT_DEFS } from "../../behavior-defaults.js";
import { boxUv, finalize, limbBetween, limbPaint, paint, place, solidPaint } from "../geometry-kit.js";
import { addBlob, addCarapace, addGlowDots, addLeg, addLimb, addSpike, normalize, shellTint, uvScale } from "./common.js";

function scaledGait(def, s) {
    return { ...def, strideLen: def.strideLen * s, stepHeight: def.stepHeight * s, maxReach: def.maxReach * s };
}

/** Hump profile: a massive shoulder, a dip, a lower rump (t: 0 back → 1 front). */
function hullProfile(t) {
    const shoulder = Math.exp(-(((t - 0.68) / 0.3) ** 2));
    const rump = 0.8 * Math.exp(-(((t - 0.2) / 0.22) ** 2));
    const ends = Math.sin(Math.min(1, t * 3.5) * Math.PI / 2) ** 0.5 * Math.sin(Math.min(1, (1 - t) * 3.5) * Math.PI / 2) ** 0.5;
    return Math.max(0.08, Math.max(shoulder, rump, 0.62) * ends);
}

export function ramModel({ seed = 141, tint = [1, 1, 1] } = {}) {
    // tint: optional pattern tint; the type hue is corrected once per template (VIS-3, catalog.js)
    return (b, { elite }) => {
        const P = (x, y, z) => b.p(x, y, z);
        const s = b.s;
        b.tint = tint;
        const root = b.bone("root", -1, [0, 0, 0]);
        const body = b.bone("body", root, P(0, 1.05, -0.05));
        b.body = body;
        const chest = b.bone("chest", body, P(0, 1.1, 0.55));
        const neck = b.bone("neck", chest, P(0, 0.95, 0.95));
        const head = b.bone("head", neck, P(0, 0.72, 1.22));
        b.head = head;
        b.neck.push(neck);
        const pelvis = b.bone("pelvis", body, P(0, 1.0, -0.7));

        // hull: massive shoulders, a lower rump; pale belly
        addCarapace(b, body, {
            length: 2.05 * s, width: 1.42 * s, height: 1.02 * s, top: 0.62, ridge: 0.04 * s, plates: 6, radial: 16, rings: 20, profile: hullProfile,
        }, { at: P(0, 1.02, -0.05), seed, noise: 0.025, paintOptions: { base: [0.5, 0.48, 0.46], belly: [0.72, 0.66, 0.6], bellyEdge: -0.35, mottle: 0.28 } });
        // glowing veins over the soft back (weak point)
        const veins = [];
        for (let i = 0; i < 5; i += 1) {
            const z0 = 0.2 - i * 0.22;
            for (const side of [1, -1]) {
                const a = P(side * 0.06, 1.52 - i * 0.03, z0);
                const c = P(side * 0.42, 1.36 - i * 0.04, z0 - 0.16);
                veins.push([a, c]);
            }
        }
        veins.forEach(([a, c]) => {
            const vein = limbBetween(a, c, { r0: 0.022 * s, r1: 0.01 * s, bulge: 0.15, radial: b.seg(5, 3), rings: b.seg(3, 1) });
            paint(vein, solidPaint(1, 1, 1));
            boxUv(vein, uvScale(b));
            b.add("glow", vein, body);
        });
        addGlowDots(b, body, [P(0, 1.55, 0.15), P(0, 1.53, -0.15), P(0, 1.5, -0.45)], 0.035 * s, { squash: 0.5 });

        // neck and a low, heavy head with small dark eyes and tusks
        addLimb(b, "shell", chest, P(0, 1.08, 0.62), P(0, 0.86, 1.08), { r0: 0.36 * s, r1: 0.28 * s, bulge: 0.12, radial: 10, rings: 3, base: 0.5, tip: 0.42, joint: 0.5 });
        addCarapace(b, head, {
            length: 0.55 * s, width: 0.48 * s, height: 0.36 * s, top: 0.55, ridge: 0.02 * s, radial: 12, rings: 9, taperFront: 0.8, taperBack: 0.4,
        }, { at: P(0, 0.7, 1.3), rotation: [0.2, 0, 0], seed: seed + 1, paintOptions: { base: [0.45, 0.42, 0.4], belly: [0.2, 0.17, 0.16], bellyEdge: -0.2 } });
        addGlowDots(b, head, [P(0.15, 0.78, 1.42), P(-0.15, 0.78, 1.42)], 0.022 * s);
        for (const side of [1, -1]) {
            addSpike(b, "shell", head, P(side * 0.16, 0.6, 1.45), normalize([side * 0.4, 0.15, 1]), 0.24 * s, 0.05 * s, { bendDir: [-side, 1, 0], bend: 0.06 * s, shade: 0.9, tip: 0.75 });
        }

        // the shield: a plough-shaped wedge of assimilated hull plates over the head, riveted
        b.extraKind = "plate";
        const plates = [
            // [width, height, at, rotation [x, y, z], bone]
            [0.62, 0.56, P(0, 0.9, 1.46), [-0.42, 0, 0.04], neck],
            [0.56, 0.5, P(0.43, 0.84, 1.3), [-0.34, 0.62, -0.06], neck],
            [0.56, 0.5, P(-0.43, 0.84, 1.3), [-0.34, -0.62, 0.07], neck],
            [0.86, 0.34, P(0, 1.28, 1.16), [-0.95, 0, -0.03], neck],
            [0.42, 0.26, P(0.02, 0.58, 1.52), [-0.12, 0, 0.05], head],
        ];
        plates.forEach(([w, h, at, rotation, bone], i) => {
            const plate = finalize(new THREE.BoxGeometry(w * s, h * s, 0.05 * s, 2, 2, 1));
            // a slight dent across each plate (beaten hull metal)
            const position = plate.attributes.position;
            for (let k = 0; k < position.count; k += 1) {
                const u = position.getX(k) / (w * s * 0.5);
                position.setZ(k, position.getZ(k) - 0.035 * s * (1 - u * u));
            }
            plate.computeVertexNormals();
            place(plate, { at, rotation });
            paint(plate, solidPaint(i % 2 ? 0.82 : 1, i % 2 ? 0.8 : 0.97, i % 2 ? 0.78 : 0.95));
            boxUv(plate, 1 / s);
            b.add("extra", plate, bone);
        });
        if (b.detail > 0.5) {
            [[0.22, 1.12, 1.4], [-0.22, 1.12, 1.4], [0.24, 0.68, 1.53], [-0.24, 0.68, 1.53], [0.62, 1.02, 1.12], [-0.62, 1.02, 1.12], [0.62, 0.66, 1.22], [-0.62, 0.66, 1.22]].forEach(([x, y, z]) => {
                addBlob(b, "extra", neck, P(x, y, z), [0.028 * s, 0.028 * s, 0.028 * s], { radial: 5, rings: 3 });
            });
        }
        // flesh grown over the plate edges (organic seam)
        for (const side of [1, -1]) {
            addLimb(b, "shell", neck, P(side * 0.66, 1.08, 1.05), P(side * 0.45, 0.62, 1.12), { r0: 0.06 * s, r1: 0.03 * s, bulge: 0.3, radial: 6, rings: 3, base: 0.55, tip: 0.5, joint: 0.6 });
        }

        // legs: columnar front pair (elbows back), short hind pair
        const legs = [
            { name: "legFL", side: 1, hip: P(0.48, 1.0, 0.62), foot: P(0.6, 0, 0.78), pole: [0.1, 0, -1], phase: 0, L1: 0.56, L2: 0.56, r: [0.2, 0.15], t: [0.16, 0.13] },
            { name: "legFR", side: -1, hip: P(-0.48, 1.0, 0.62), foot: P(-0.6, 0, 0.78), pole: [-0.1, 0, -1], phase: 0.5, L1: 0.56, L2: 0.56, r: [0.2, 0.15], t: [0.16, 0.13] },
            { name: "legHL", side: 1, hip: P(0.46, 0.92, -0.72), foot: P(0.56, 0, -0.62), pole: [0.1, 0, 1], phase: 0.5, L1: 0.5, L2: 0.52, r: [0.19, 0.14], t: [0.14, 0.11] },
            { name: "legHR", side: -1, hip: P(-0.46, 0.92, -0.72), foot: P(-0.56, 0, -0.62), pole: [-0.1, 0, 1], phase: 0, L1: 0.5, L2: 0.52, r: [0.19, 0.14], t: [0.14, 0.11] },
        ];
        legs.forEach((leg) => {
            const { femur, tibia } = addLeg(b, {
                name: leg.name,
                parent: leg.name.startsWith("legH") ? pelvis : body,
                side: leg.side,
                hip: leg.hip,
                foot: leg.foot,
                L1: leg.L1 * s,
                L2: leg.L2 * s,
                pole: leg.pole,
                femurR: [leg.r[0] * s, leg.r[1] * s],
                tibiaR: [leg.t[0] * s, leg.t[1] * s],
                femurBulge: 0.3,
                phase: leg.phase,
                group: leg.phase > 0 ? 1 : 0,
                radial: 8,
            });
            // hoof-like foot pad of hard chitin
            const pad = limbBetween([leg.foot[0], leg.foot[1] + 0.14 * s, leg.foot[2]], [leg.foot[0], leg.foot[1], leg.foot[2] + 0.04 * s], { r0: leg.t[1] * 1.25 * s, r1: leg.t[1] * 1.5 * s, bulge: 0, radial: b.seg(8, 4), rings: 1 });
            paint(pad, limbPaint([0, 0.14, 0], [0, 0, 0], { base: 0.25, tip: 0.18, joint: 0.3, size: s, tint: shellTint(b, "shell") }));
            boxUv(pad, uvScale(b));
            b.add("shell", pad, tibia);
            void femur;
        });
        // short stub tail
        addSpike(b, "shell", pelvis, P(0, 1.0, -1.05), normalize([0, -0.4, -1]), 0.3 * s, 0.1 * s, { bendDir: [0, -1, 0], bend: 0.05 * s, shade: 0.5, tip: 0.35 });
        if (elite) {
            [0.35, 0.05, -0.25, -0.55].forEach((z) => addSpike(b, "shell", body, P(0, 1.56, z), normalize([0, 1, -0.4]), 0.18 * s, 0.05 * s, { bendDir: [0, 0, -1], bend: 0.04 * s, shade: 0.7 }));
        }

        // rig data: the head drops for the charge windup, butts up in the strike
        b.breathers.push({ bone: chest, amp: 0.6 }, { bone: pelvis, amp: 0.4, phase: 0.5 });
        b.pose(neck, [0.35, 0, 0], [-0.25, 0, 0]);
        b.pose(head, [0.25, 0, 0], [-0.2, 0, 0]);
        b.pose(chest, [0.08, 0, 0], [-0.05, 0, 0]);
        b.sphere("shield", neck, P(0, 0.95, 1.22), 0.62 * s);
        b.sphere("body", body, P(0, 1.05, 0.1), 0.72 * s);
        b.sphere("hump", body, P(0, 1.42, -0.35), 0.5 * s);
        b.gait = scaledGait(GAIT_DEFS.ram, s);
        b.lunge = 0.25 * s;
        b.deathCurl = 0.45;
    };
}
