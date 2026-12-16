// [D] Canvas art of the station dressing (04 §3.1 textures/canvas-art.js): one
// label atlas per session with warning plates, pipe labels and sector stencils.
// Main thread only (Canvas 2D); without a DOM (Node, workers) there is no atlas
// and the dressing simply skips its labels.
//
// Texts are Czech (players read them); keys are the label keys of kit-placer.js.

const ATLAS_WIDTH = 1024;
const PAD = 6;

const YELLOW = "#d9a91c";
const BLACK = "#15161a";

/** Label entries: key → { w, h } in pixels (aspect = world size of the label quad). */
export const LABEL_SIZES = Object.freeze({
    hv: Object.freeze({ w: 256, h: 128 }),
    door: Object.freeze({ w: 384, h: 132 }),
    gas: Object.freeze({ w: 384, h: 96 }),
    water: Object.freeze({ w: 384, h: 96 }),
    fire: Object.freeze({ w: 384, h: 96 }),
    air: Object.freeze({ w: 384, h: 96 }),
    ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`sector${i + 1}`, Object.freeze({ w: 512, h: 130 })])),
});

const PIPE_LABELS = Object.freeze({
    gas: { text: "PLYN", bg: "#d4a326", fg: BLACK },
    water: { text: "VODA", bg: "#2f6e9e", fg: "#f2f4f5" },
    fire: { text: "HASICÍ VODA", bg: "#a3221e", fg: "#f6f1ec" },
    air: { text: "VZDUCH", bg: "#3d7a4a", fg: "#f2f4f5" },
});

/** Packs the entries row by row; returns placements and the atlas height (power of two). */
export function packLabels(sizes = LABEL_SIZES, width = ATLAS_WIDTH) {
    const placements = {};
    let x = PAD;
    let y = PAD;
    let row = 0;
    for (const [key, size] of Object.entries(sizes)) {
        if (x + size.w + PAD > width) {
            x = PAD;
            y += row + PAD;
            row = 0;
        }
        placements[key] = { x, y, w: size.w, h: size.h };
        x += size.w + PAD;
        row = Math.max(row, size.h);
    }
    let height = 1;
    while (height < y + row + PAD) height *= 2;
    return { placements, width, height };
}

function fitText(context, text, maxWidth, size, weight = "bold") {
    let px = size;
    do {
        context.font = `${weight} ${px}px "DejaVu Sans", "Segoe UI", Arial, sans-serif`;
        if (context.measureText(text).width <= maxWidth) break;
        px -= 2;
    } while (px > 10);
    return px;
}

function hazardBorder(context, x, y, w, h, band) {
    context.save();
    context.beginPath();
    context.rect(x, y, w, h);
    context.clip();
    context.fillStyle = YELLOW;
    context.fillRect(x, y, w, h);
    context.fillStyle = BLACK;
    for (let s = -h; s < w + h; s += band * 2) {
        context.beginPath();
        context.moveTo(x + s, y + h);
        context.lineTo(x + s + band, y + h);
        context.lineTo(x + s + band + h, y);
        context.lineTo(x + s + h, y);
        context.closePath();
        context.fill();
    }
    context.restore();
}

/** Small surface wear: scuffs and a darker edge, deterministic per key. */
function wear(context, p, seed) {
    let state = seed >>> 0;
    const random = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
    context.save();
    for (let i = 0; i < 14; i += 1) {
        context.fillStyle = `rgba(20, 18, 16, ${(0.05 + random() * 0.12).toFixed(3)})`;
        const w = 6 + random() * 40;
        context.fillRect(p.x + random() * (p.w - w), p.y + random() * p.h, w, 1 + random() * 3);
    }
    const edge = context.createLinearGradient(p.x, p.y, p.x, p.y + p.h);
    edge.addColorStop(0, "rgba(0,0,0,0.18)");
    edge.addColorStop(0.15, "rgba(0,0,0,0)");
    edge.addColorStop(0.85, "rgba(0,0,0,0)");
    edge.addColorStop(1, "rgba(0,0,0,0.25)");
    context.fillStyle = edge;
    context.fillRect(p.x, p.y, p.w, p.h);
    context.restore();
}

function drawHighVoltage(context, p) {
    context.fillStyle = YELLOW;
    context.fillRect(p.x, p.y, p.w, p.h);
    context.strokeStyle = BLACK;
    context.lineWidth = 6;
    context.strokeRect(p.x + 5, p.y + 5, p.w - 10, p.h - 10);
    // Warning triangle with a bolt.
    const cx = p.x + 52;
    const cy = p.y + p.h / 2 + 4;
    context.fillStyle = BLACK;
    context.beginPath();
    context.moveTo(cx, cy - 40);
    context.lineTo(cx + 38, cy + 28);
    context.lineTo(cx - 38, cy + 28);
    context.closePath();
    context.fill();
    context.fillStyle = YELLOW;
    context.beginPath();
    context.moveTo(cx + 4, cy - 22);
    context.lineTo(cx - 10, cy + 4);
    context.lineTo(cx, cy + 4);
    context.lineTo(cx - 6, cy + 22);
    context.lineTo(cx + 12, cy - 4);
    context.lineTo(cx + 2, cy - 4);
    context.closePath();
    context.fill();
    context.fillStyle = BLACK;
    context.textBaseline = "middle";
    context.textAlign = "left";
    fitText(context, "VYSOKÉ", p.w - 110, 34);
    context.fillText("VYSOKÉ", p.x + 98, p.y + p.h / 2 - 20);
    fitText(context, "NAPĚTÍ", p.w - 110, 34);
    context.fillText("NAPĚTÍ", p.x + 98, p.y + p.h / 2 + 20);
}

function drawDoorWarning(context, p) {
    hazardBorder(context, p.x, p.y, p.w, p.h, 18);
    context.fillStyle = "#e9e6dc";
    context.fillRect(p.x + 14, p.y + 14, p.w - 28, p.h - 28);
    context.fillStyle = BLACK;
    context.textAlign = "center";
    context.textBaseline = "middle";
    fitText(context, "POZOR", p.w - 50, 38);
    context.fillText("POZOR", p.x + p.w / 2, p.y + p.h / 2 - 20);
    fitText(context, "AUTOMATICKÉ DVEŘE", p.w - 50, 28);
    context.fillText("AUTOMATICKÉ DVEŘE", p.x + p.w / 2, p.y + p.h / 2 + 20);
}

function drawPipeLabel(context, p, spec) {
    context.fillStyle = spec.bg;
    context.fillRect(p.x, p.y, p.w, p.h);
    context.fillStyle = spec.fg;
    context.textBaseline = "middle";
    context.textAlign = "left";
    fitText(context, spec.text, p.w - 120, 52);
    context.fillText(spec.text, p.x + 22, p.y + p.h / 2 + 2);
    // Flow arrow.
    const ax = p.x + p.w - 30;
    const ay = p.y + p.h / 2;
    context.beginPath();
    context.moveTo(ax, ay);
    context.lineTo(ax - 34, ay - 26);
    context.lineTo(ax - 34, ay - 10);
    context.lineTo(ax - 78, ay - 10);
    context.lineTo(ax - 78, ay + 10);
    context.lineTo(ax - 34, ay + 10);
    context.lineTo(ax - 34, ay + 26);
    context.closePath();
    context.fill();
}

function drawSectorStencil(context, p, number, name) {
    context.fillStyle = "#2a2f33";
    context.fillRect(p.x, p.y, p.w, p.h);
    context.fillStyle = "#e1a73a";
    context.fillRect(p.x, p.y, 14, p.h);
    context.fillStyle = "#e7e3d6";
    context.textBaseline = "middle";
    context.textAlign = "left";
    fitText(context, `SEKTOR ${number}`, p.w - 60, 62);
    context.fillText(`SEKTOR ${number}`, p.x + 36, p.y + 46);
    if (name) {
        context.fillStyle = "#b9b5aa";
        fitText(context, name.toUpperCase(), p.w - 60, 30, "600");
        context.fillText(name.toUpperCase(), p.x + 36, p.y + 98);
    }
}

/**
 * Draws the label atlas.
 * @param {Document|null} doc  document (null → no atlas)
 * @param {{ sectorNames?: string[] }} [options]
 * @returns {{ canvas: HTMLCanvasElement, uv: (key: string) => number[]|null, keys: string[] }|null}
 */
export function createLabelAtlas(doc, options = {}) {
    if (!doc?.createElement) return null;
    const { placements, width, height } = packLabels();
    const canvas = doc.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext?.("2d");
    if (!context) return null;
    context.fillStyle = "#808080";
    context.fillRect(0, 0, width, height);
    let seed = 0x1ab5;
    for (const [key, p] of Object.entries(placements)) {
        seed += 977;
        if (key === "hv") drawHighVoltage(context, p);
        else if (key === "door") drawDoorWarning(context, p);
        else if (PIPE_LABELS[key]) drawPipeLabel(context, p, PIPE_LABELS[key]);
        else if (key.startsWith("sector")) {
            const number = Number(key.slice(6));
            drawSectorStencil(context, p, number, options.sectorNames?.[number - 1] ?? "");
        }
        wear(context, p, seed);
    }
    const uvs = new Map();
    for (const [key, p] of Object.entries(placements)) {
        // CanvasTexture.flipY: canvas row 0 is v = 1. Half a texel inside the entry.
        uvs.set(key, Object.freeze([
            (p.x + 0.5) / width,
            1 - (p.y + p.h - 0.5) / height,
            (p.x + p.w - 0.5) / width,
            1 - (p.y + 0.5) / height,
        ]));
    }
    return {
        canvas,
        keys: [...uvs.keys()],
        uv: (key) => uvs.get(key) ?? null,
    };
}
