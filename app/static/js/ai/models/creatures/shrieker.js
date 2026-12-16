// [C] Shrieker (doc 03, 10.2): a sessile alarm polyp grown out of the floor by a wall. A
// fleshy base pad (0.5 m) with six root veins clawing into the deck, a 0.75 m stalk over
// four bones bending in an S, a 0.3 m head bulb with a folded collar of eight rays that
// opens into a 1.2 m fan before it shrieks (inflater on the collar bone), and a crimson
// throat that glows (glow slot). No legs: it only turns its stalk and head.
import { boxUv, chainWeights, chitinPaint, frill, paint, PAINT_CHROMA, place, ringedTube, solidPaint } from "../geometry-kit.js";
import { addBlob, addCarapace, addGlowDots, addLimb, addSpike, normalize, SHADE, uvScale } from "./common.js";

export function shriekerModel({ seed = 121, tint = [1, 1, 1] } = {}) {
    // tint: optional pattern tint; the type hue is corrected once per template (VIS-3, catalog.js)
    return (b, { elite }) => {
        const P = (x, y, z) => b.p(x, y, z);
        const s = b.s;
        b.tint = tint;
        const root = b.bone("root", -1, [0, 0, 0]);
        const body = b.bone("body", root, P(0, 0.16, 0));
        b.body = body;
        const stalkPoints = [[0.3, 0.02], [0.5, 0.1], [0.72, 0.16], [0.9, 0.26]];
        const stalk = [];
        stalkPoints.forEach(([y, z], i) => stalk.push(b.bone(`stalk${i}`, i === 0 ? body : stalk[i - 1], P(0, y, z))));
        const head = b.bone("head", stalk[3], P(0, 1.02, 0.4));
        b.head = head;
        b.neck.push(stalk[2], stalk[3]);
        const collar = b.bone("collar", head, P(0, 1.03, 0.36));

        // base pad: a low fleshy dome with a wrinkled rim
        addCarapace(b, body, {
            length: 0.56 * s, width: 0.56 * s, height: 0.22 * s, top: 0.9, ridge: 0, radial: 16, rings: 10, taperFront: 0.6, taperBack: 0.6,
        }, { at: P(0, 0.11, 0), seed, noise: 0.03, paintOptions: { base: [0.55, 0.42, 0.42], belly: [0.3, 0.2, 0.2], bellyEdge: -0.6, mottle: 0.3 } });
        // six root veins clawing into the deck
        for (let i = 0; i < 6; i += 1) {
            const angle = (i / 6) * Math.PI * 2 + 0.3;
            const bend = (i & 1 ? 1 : -1) * 0.35;
            const a = P(Math.sin(angle) * 0.2, 0.07, Math.cos(angle) * 0.2);
            const m = P(Math.sin(angle + bend * 0.5) * 0.4, 0.05, Math.cos(angle + bend * 0.5) * 0.4);
            const c = P(Math.sin(angle + bend) * 0.62, 0.012, Math.cos(angle + bend) * 0.62);
            addLimb(b, "shell", body, a, m, { r0: 0.05 * s, r1: 0.028 * s, bulge: 0.1, bulgeAt: 0.3, radial: 6, rings: 3, base: 0.42, tip: 0.35, joint: 0.5 });
            addLimb(b, "shell", body, m, c, { r0: 0.028 * s, r1: 0.008 * s, bulge: 0, radial: 5, rings: 2, base: 0.38, tip: 0.2, joint: 0.5 });
        }

        // stalk: one ringed tube over the four stalk bones (smooth skinning)
        const length = 0.95 * s;
        const tube = ringedTube({ length, radiusFn: (t) => (0.085 - 0.03 * t + 0.02 * Math.sin(t * Math.PI)) * s, ringEvery: 0.06 * s, radial: b.seg(10, 5), segments: b.seg(18, 6), ringAmount: 0.12 });
        // ringedTube runs along +Z from the origin: tilt it up with a slight forward lean
        place(tube, { rotation: [-1.32, 0, 0], at: P(0, 0.12, 0) });
        const tubePosition = tube.attributes.position;
        for (let i = 0; i < tubePosition.count; i += 1) {
            const y = tubePosition.getY(i) / s;
            // S-bend: forward with height, a little back in the middle
            tubePosition.setZ(i, tubePosition.getZ(i) + (0.28 * (y / 1.0) ** 1.6 - 0.05 * Math.sin(y * Math.PI)) * s);
        }
        tube.computeVertexNormals();
        paint(tube, chitinPaint({ seed: seed + 1, size: s, base: [0.5 * SHADE * tint[0], 0.45 * SHADE * tint[1], 0.45 * SHADE * tint[2]], belly: [0.85 * SHADE * tint[0], 0.7 * SHADE * tint[1], 0.65 * SHADE * tint[2]], grooveEvery: 0.06 * s, grooveWidth: 0.18, mottle: 0.25 }));
        boxUv(tube, uvScale(b));
        b.add("shell", tube, stalk[0], chainWeights([
            { bone: body, at: 0.12 * s }, { bone: stalk[0], at: 0.3 * s }, { bone: stalk[1], at: 0.5 * s }, { bone: stalk[2], at: 0.72 * s }, { bone: stalk[3], at: 0.92 * s },
        ], 1));

        // head bulb, a dark mouth ring and the glowing throat
        addCarapace(b, head, {
            length: 0.3 * s, width: 0.28 * s, height: 0.26 * s, top: 0.55, ridge: 0.01 * s, radial: 14, rings: 10, taperFront: 0.5, taperBack: 0.7,
        }, { at: P(0, 1.03, 0.42), seed: seed + 2, paintOptions: { base: [0.6, 0.48, 0.46], belly: [0.35, 0.25, 0.25], bellyEdge: -0.1, mottle: 0.25 } });
        addBlob(b, "shell", head, P(0, 1.03, 0.565), [0.08 * s, 0.08 * s, 0.035 * s], { color: [0.12, 0.06, 0.07] });
        addBlob(b, "glow", head, P(0, 1.03, 0.555), [0.055 * s, 0.055 * s, 0.04 * s], { radial: 10, rings: 6 });
        // sensory pits around the mouth
        const pits = [];
        for (let i = 0; i < 6; i += 1) {
            const a = (i / 6) * Math.PI * 2;
            pits.push(P(Math.sin(a) * 0.11, 1.03 + Math.cos(a) * 0.1, 0.53));
        }
        addGlowDots(b, head, pits, 0.012 * s, { tiny: true });

        // collar: eight rays with a membrane, folded flat around the head (rest 0.5 m)
        const fan = frill({ rays: 8, length: 0.24 * s, spread: Math.PI * 2 * (7 / 8), radius: 0.012 * s, radial: b.seg(4, 3), membrane: 0.6 });
        // frill spreads in the YZ plane around +Y; a quarter turn about Y makes the rays radiate in XY (facing +Z)
        place(fan, { rotation: [0, Math.PI / 2, 0], at: P(0, 1.03, 0.36) });
        paint(fan, solidPaint(0.55 * SHADE * tint[0], 0.42 * SHADE * tint[1], 0.45 * SHADE * tint[2], PAINT_CHROMA));
        boxUv(fan, uvScale(b));
        b.add("shell", fan, collar);
        if (elite || b.detail > 0.9) {
            for (let i = 0; i < 8; i += 1) {
                const a = (i / 8) * Math.PI * 2;
                addSpike(b, "shell", collar, P(Math.sin(a) * 0.2, 1.03 + Math.cos(a) * 0.2, 0.37), normalize([Math.sin(a), Math.cos(a), -0.3]), (elite ? 0.09 : 0.05) * s, 0.012 * s, { shade: 0.5, tip: 0.2, radial: 4, tiny: true });
            }
        }

        // rig data: the collar opens with the charge (× 2.4 → 1.2 m fan), the head breathes
        b.inflaters.push({ bone: collar, scale: 2.4 });
        b.breathers.push({ bone: head, amp: 1.6 }, { bone: body, amp: 1.2, phase: 0.4 });
        b.pose(stalk[1], [-0.35, 0, 0], [0.25, 0, 0]);
        b.pose(stalk[2], [-0.25, 0, 0], [0.2, 0, 0]);
        b.pose(head, [-0.25, 0, 0], [0.15, 0, 0]);
        b.sphere("head", head, P(0, 1.03, 0.42), 0.2 * s);
        b.sphere("stalk", stalk[1], P(0, 0.6, 0.12), 0.16 * s);
        b.sphere("base", body, P(0, 0.14, 0), 0.3 * s);
        b.gait = null;
        b.lunge = 0.08 * s;
        b.deathCurl = 0.2;
    };
}
