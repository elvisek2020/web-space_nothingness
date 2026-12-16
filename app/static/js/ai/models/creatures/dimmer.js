// [C] Dimmer (doc 03, 10.2): a tall, thin light eater. A tripod on stilts (each leg
// 1.0 + 1.1 m) carries a small 0.5 m body at 2 m; in front hangs a five-bone stalk
// (0.9 m) with a pale violet lantern (0.25 m, glow slot, the weak point), two thin
// membrane fins at the sides. Careful wave gait: only one leg in the air at a time.
import { GAIT_DEFS } from "../../behavior-defaults.js";
import { boxUv, chainWeights, ellipsoid, paint, PAINT_CHROMA, place, ringedTube, solidPaint } from "../geometry-kit.js";
import { addBlob, addCarapace, addGlowDots, addLeg, addLimb, addSpike, normalize, SHADE, uvScale } from "./common.js";

export function dimmerModel({ seed = 151, tint = [1, 1, 1] } = {}) {
    // tint: optional pattern tint; the type hue is corrected once per template (VIS-3, catalog.js)
    return (b, { elite }) => {
        const P = (x, y, z) => b.p(x, y, z);
        const s = b.s;
        b.tint = tint;
        const root = b.bone("root", -1, [0, 0, 0]);
        const body = b.bone("body", root, P(0, 2.0, 0));
        b.body = body;
        const head = b.bone("head", body, P(0, 2.04, 0.3));
        b.head = head;
        const stalkPoints = [[2.12, 0.4], [2.18, 0.55], [2.1, 0.7], [1.92, 0.8], [1.72, 0.84]];
        const stalk = [];
        stalkPoints.forEach(([y, z], i) => stalk.push(b.bone(`stalk${i}`, i === 0 ? head : stalk[i - 1], P(0, y, z))));
        const lantern = b.bone("lantern", stalk[4], P(0, 1.6, 0.85));

        // body: a small ovoid, pale belly; a ruff of fine bristles
        addCarapace(b, body, {
            length: 0.5 * s, width: 0.36 * s, height: 0.3 * s, top: 0.55, ridge: 0.015 * s, plates: 3, radial: 14, rings: 10, taperFront: 0.5, taperBack: 0.6,
        }, { at: P(0, 2.0, 0.02), seed, paintOptions: { base: [0.55, 0.52, 0.6], belly: [0.9, 0.86, 0.92], bellyEdge: -0.3, mottle: 0.2 } });
        // small blind head with a ring of light-sensing dots
        addCarapace(b, head, {
            length: 0.2 * s, width: 0.16 * s, height: 0.13 * s, top: 0.55, radial: 10, rings: 7, taperFront: 1.0, taperBack: 0.3,
        }, { at: P(0, 2.03, 0.31), seed: seed + 1, paintOptions: { base: [0.45, 0.42, 0.5], belly: [0.25, 0.22, 0.28] } });
        addGlowDots(b, head, [P(0.05, 2.06, 0.4), P(-0.05, 2.06, 0.4), P(0.07, 2.04, 0.36), P(-0.07, 2.04, 0.36)], 0.011 * s, { tiny: true });
        // membrane fins: thin flattened sails on both sides
        for (const side of [1, -1]) {
            const fin = ellipsoid({ rx: 0.012 * s, ry: 0.22 * s, rz: 0.32 * s, radial: b.seg(8, 4), rings: b.seg(8, 4) });
            place(fin, { at: P(side * 0.22, 2.1, -0.06), rotation: [0.25, 0, side * -0.55] });
            paint(fin, solidPaint(0.75 * SHADE * tint[0], 0.7 * SHADE * tint[1], 0.85 * SHADE * tint[2], PAINT_CHROMA));
            boxUv(fin, uvScale(b));
            b.add("shell", fin, body);
            addLimb(b, "shell", body, P(side * 0.16, 2.05, 0.18), P(side * 0.36, 2.32, -0.3), { r0: 0.012 * s, r1: 0.005 * s, bulge: 0, radial: 4, rings: 2, base: 0.5, tip: 0.3, tiny: true });
        }

        // lantern stalk: a thin tube over the five stalk bones
        const length = 0.95 * s;
        const tube = ringedTube({ length, radiusFn: (t) => (0.03 - 0.012 * t) * s, ringEvery: 0.08 * s, radial: b.seg(7, 4), segments: b.seg(20, 6), ringAmount: 0.1 });
        // lay the +Z tube along the stalk curve: map tube z to the polyline of the stalk bones
        const curve = [[2.04, 0.3], ...stalkPoints, [1.6, 0.85]].map(([y, z]) => [y * s, z * s]);
        const lengths = [0];
        for (let i = 1; i < curve.length; i += 1) lengths.push(lengths[i - 1] + Math.hypot(curve[i][0] - curve[i - 1][0], curve[i][1] - curve[i - 1][1]));
        const total = lengths[lengths.length - 1];
        const position = tube.attributes.position;
        for (let i = 0; i < position.count; i += 1) {
            const d = (position.getZ(i) / length) * total;
            let k = 1;
            while (k < lengths.length - 1 && lengths[k] < d) k += 1;
            const t = (d - lengths[k - 1]) / Math.max(1e-6, lengths[k] - lengths[k - 1]);
            const y = curve[k - 1][0] + (curve[k][0] - curve[k - 1][0]) * t;
            const z = curve[k - 1][1] + (curve[k][1] - curve[k - 1][1]) * t;
            position.setY(i, y + position.getY(i));
            position.setZ(i, z);
        }
        tube.computeVertexNormals();
        paint(tube, solidPaint(0.5 * SHADE * tint[0], 0.47 * SHADE * tint[1], 0.55 * SHADE * tint[2], PAINT_CHROMA));
        boxUv(tube, uvScale(b));
        const stations = [{ bone: head, at: 0.3 * s }];
        stalkPoints.forEach(([, z], i) => stations.push({ bone: stalk[i], at: z * s }));
        stations.push({ bone: lantern, at: 0.86 * s });
        b.add("shell", tube, stalk[0], chainWeights(stations));

        // the lantern: a glowing bulb in a cage of four thin ribs
        addBlob(b, "glow", lantern, P(0, 1.56, 0.86), [0.11 * s, 0.13 * s, 0.11 * s], { radial: 12, rings: 8 });
        for (let i = 0; i < 4; i += 1) {
            const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
            addLimb(b, "shell", lantern, P(0, 1.69, 0.86), P(Math.sin(a) * 0.12, 1.5, 0.86 + Math.cos(a) * 0.12), { r0: 0.01 * s, r1: 0.006 * s, bulge: 0.2, radial: 4, rings: 2, base: 0.45, tip: 0.35, tiny: true });
        }

        // three stilt legs: two forward-out, one back; a wave gait (one leg in the air)
        const legs = [
            { name: "legFL", side: 1, angle: 0.95, phase: 0 },
            { name: "legFR", side: -1, angle: -0.95, phase: 1 / 3 },
            { name: "legB", side: 1, angle: Math.PI, phase: 2 / 3 },
        ];
        legs.forEach((leg, i) => {
            const hx = Math.sin(leg.angle) * 0.14;
            const hz = Math.cos(leg.angle) * 0.14;
            const fx = Math.sin(leg.angle) * 0.62;
            const fz = Math.cos(leg.angle) * 0.62;
            addLeg(b, {
                name: leg.name,
                parent: body,
                side: leg.side,
                hip: P(hx, 1.95, hz),
                foot: P(fx, 0, fz),
                L1: 1.0 * s,
                L2: 1.1 * s,
                pole: [Math.sin(leg.angle), 0.6, Math.cos(leg.angle)],
                femurR: [0.04 * s, 0.03 * s],
                tibiaR: [0.03 * s, 0.008 * s],
                femurBulge: 0.15,
                phase: leg.phase,
                group: i,
                radial: 6,
                spines: 2,
            });
        });
        if (elite) {
            [0.12, -0.05, -0.2].forEach((z) => addSpike(b, "shell", body, P(0, 2.16, z), normalize([0, 1, -0.3]), 0.12 * s, 0.022 * s, { shade: 0.7, tip: 0.3 }));
        }

        // rig data: the lantern stalk sways behind turns, the lantern pulses (feeding)
        b.chain(stalk.slice(1), { k: 14, wave: 0.06, period: 2.4, gain: 0.8, droop: 0 });
        b.breathers.push({ bone: lantern, amp: 3.5 }, { bone: body, amp: 0.6, phase: 0.3 });
        b.pose(stalk[0], [-0.45, 0, 0], [0.2, 0, 0]);
        b.pose(head, [-0.2, 0, 0], [0.1, 0, 0]);
        b.sphere("body", body, P(0, 2.0, 0.05), 0.34 * s);
        b.sphere("lantern", lantern, P(0, 1.56, 0.86), 0.17 * s);
        b.sphere("legs", body, P(0, 1.2, 0.05), 0.32 * s);
        b.gait = { ...GAIT_DEFS.dimmer, strideLen: GAIT_DEFS.dimmer.strideLen * s, stepHeight: GAIT_DEFS.dimmer.stepHeight * s, maxReach: GAIT_DEFS.dimmer.maxReach * s };
        b.lunge = 0.1 * s;
        b.deathCurl = 0.75;
    };
}
