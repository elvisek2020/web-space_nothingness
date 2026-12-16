// [C] Cable eel (doc 03, 10.2): a 3.6 m long, 0.22–0.3 m thick segmented hunter of the
// cable ducts. Flat arrow-shaped head (0.35 m) with a ring of eight turquoise heat pits
// (glow), a body ribbed every 0.12 m, dark blue-grey with copper bands (cable mimicry).
// No legs: the trunk is one ringed tube skinned smoothly over a chain of nine bones; the
// tail half undulates (spring chain with a wave) and the neck carries the head look.
import { boxUv, chainWeights, limitChroma, PAINT_CHROMA, paint, place, ringedTube } from "../geometry-kit.js";
import { addBlob, addCarapace, addGlowDots, addSpike, normalize, SHADE, uvScale } from "./common.js";

/** Copper bands and a darker back on the dark cable-grey trunk (vertex colours). */
function cablePaint({ tint, size, bandEvery, bandOffset }) {
    return (x, y, z, nx, ny, nz, out) => {
        const s = size;
        const along = (z - bandOffset) / bandEvery;
        const band = Math.abs(along - Math.round(along)) < 0.09 ? 1 : 0;
        const rib = 0.85 + 0.15 * Math.cos(((z / s) / 0.12) * Math.PI * 2);
        const back = ny > 0.2 ? 0.8 : ny < -0.4 ? 1.15 : 1;
        if (band) {
            // tarnished copper (VIS-3: a hint of copper, not a bright stripe)
            out.r = 0.95 * rib;
            out.g = 0.62 * rib;
            out.b = 0.42 * rib;
            limitChroma(out, 0.7);
        } else {
            out.r = 0.48 * tint[0] * SHADE * rib * back;
            out.g = 0.55 * tint[1] * SHADE * rib * back;
            out.b = 0.62 * tint[2] * SHADE * rib * back;
            limitChroma(out, PAINT_CHROMA);
        }
    };
}

export function eelModel({ seed = 131, tint = [1, 1, 1] } = {}) {
    // tint: optional pattern tint; the type hue is corrected once per template (VIS-3, catalog.js)
    return (b, { elite }) => {
        const P = (x, y, z) => b.p(x, y, z);
        const s = b.s;
        b.tint = tint;
        const root = b.bone("root", -1, [0, 0, 0]);
        const body = b.bone("body", root, P(0, 0.16, 0.2));
        b.body = body;
        // neck forwards (head look), tail backwards (undulating spring chain)
        const neck1 = b.bone("neck1", body, P(0, 0.17, 0.6));
        const neck2 = b.bone("neck2", neck1, P(0, 0.19, 1.0));
        const head = b.bone("head", neck2, P(0, 0.2, 1.38));
        b.head = head;
        b.neck.push(neck1, neck2);
        const tailZ = [-0.2, -0.6, -1.0, -1.4, -1.8];
        const tail = [];
        tailZ.forEach((z, i) => tail.push(b.bone(`tail${i}`, i === 0 ? body : tail[i - 1], P(0, 0.15 - i * 0.008, z))));

        // trunk: one ringed tube from the tail tip (−2.05) to the neck (1.3)
        const start = -2.05;
        const length = 3.35 * s;
        const trunk = ringedTube({
            length,
            radiusFn: (t) => (t < 0.12 ? 0.04 + 0.85 * t : 0.14 - 0.02 * Math.max(0, t - 0.7)) * s,
            ringEvery: 0.12 * s,
            radial: b.seg(10, 5),
            segments: b.seg(40, 10),
            ringAmount: 0.14,
        });
        place(trunk, { at: P(0, 0.15, start) });
        // flatten slightly (a cable bundle, wider than high)
        const position = trunk.attributes.position;
        for (let i = 0; i < position.count; i += 1) {
            const y = position.getY(i) - 0.15 * s;
            position.setY(i, 0.15 * s + y * 0.85);
        }
        trunk.computeVertexNormals();
        paint(trunk, cablePaint({ tint, size: s, bandEvery: 0.48 * s, bandOffset: 0.1 * s }));
        boxUv(trunk, uvScale(b));
        const stations = [
            { bone: tail[4], at: -1.8 * s }, { bone: tail[3], at: -1.4 * s }, { bone: tail[2], at: -1.0 * s }, { bone: tail[1], at: -0.6 * s },
            { bone: tail[0], at: -0.2 * s }, { bone: body, at: 0.2 * s }, { bone: neck1, at: 0.6 * s }, { bone: neck2, at: 1.0 * s }, { bone: head, at: 1.3 * s },
        ];
        b.add("shell", trunk, body, chainWeights(stations));

        // head: a flat arrow (0.35 m), a dark mouth slit, eight turquoise heat pits in a ring
        addCarapace(b, head, {
            length: 0.38 * s, width: 0.3 * s, height: 0.13 * s, top: 0.6, ridge: 0.012 * s, radial: 12, rings: 9, taperFront: 1.5, taperBack: 0.3,
        }, { at: P(0, 0.2, 1.46), seed, paintOptions: { base: [0.5, 0.55, 0.6], belly: [0.2, 0.18, 0.18], bellyEdge: -0.2, mottle: 0.2 } });
        addBlob(b, "shell", head, P(0, 0.17, 1.58), [0.09 * s, 0.015 * s, 0.05 * s], { color: [0.08, 0.05, 0.05] });
        const pits = [];
        for (let i = 0; i < 8; i += 1) {
            const a = -1.25 + (2.5 * i) / 7;
            pits.push(P(Math.sin(a) * 0.12, 0.24, 1.46 + Math.cos(a) * 0.14));
        }
        addGlowDots(b, head, pits, 0.017 * s, { squash: 0.6 });
        // cable-clip barbs on the neck, and elite spines along the back
        if (b.detail > 0.5) {
            for (const side of [1, -1]) addSpike(b, "shell", neck2, P(side * 0.1, 0.22, 1.12), normalize([side, 0.4, -0.6]), 0.07 * s, 0.015 * s, { shade: 0.35, tip: 0.2, radial: 4, tiny: true });
        }
        if (elite) {
            [0.1, -0.4, -0.9, -1.4].forEach((z, i) => addSpike(b, "shell", i === 0 ? body : tail[i], P(0, 0.29, z), normalize([0, 1, -0.5]), 0.08 * s, 0.018 * s, { shade: 0.6, tip: 0.2, radial: 4 }));
        }

        // rig data: lateral wave along the tail, the neck coils into an S in the windup
        b.chain(tail, { k: 22, wave: 0.35, period: 1.2, gain: 1, droop: 0, speedWave: true, lag: 1.1 });
        b.breathers.push({ bone: body, amp: 0.8 });
        b.pose(neck1, [0, 0.55, 0], [0.05, 0, 0]);
        b.pose(neck2, [0, -0.7, 0], [0.08, 0, 0]);
        b.pose(head, [-0.15, 0.25, 0], [0.12, 0, 0]);
        b.sphere("head", head, P(0, 0.2, 1.44), 0.2 * s);
        b.sphere("body", body, P(0, 0.16, 0.3), 0.22 * s);
        b.sphere("tail", tail[2], P(0, 0.14, -0.9), 0.2 * s);
        b.gait = null;
        b.lunge = 0.3 * s;
        b.deathCurl = 0.1;
    };
}
