// [B] Signs of the v7 station (02 §10.9, §12.1): one canvas atlas per sector
// (CanvasTexture, disposed with the sector) and textured plates written into the
// zone WriterSets under the material key "sign".
//
// Door signs (style "zone" / "hazard") hang above the corridor side of a room door;
// junction signs (deck letter + up to 3 direction boards) hang from the ceiling and
// face the approach from the start. The boards are [current objective, airlock, lift]
// (02 §10.9): the objective board is written once and switches between the terminal,
// arena and escape cells of the atlas at run time by rewriting its four UVs
// (createDirectionBoards, driven by the objective flow, B4); no extra mesh, no rebuild.
// Without a DOM (Node tests) no atlas is made and no sign is built.

export const SIGN_CELL = Object.freeze({ width: 512, height: 64 });
const ATLAS_WIDTH = 1024;
const MAX_CELLS = 160;
const PLATE_HEIGHT = 0.36;
const PLATE_WIDTH = PLATE_HEIGHT * (SIGN_CELL.width / SIGN_CELL.height); // 2.88 m
const DECK_SIZE = 0.62;
const MAX_DIRECTION_BOARDS = 3;
/** Direction targets that share the junction's first board, in the order of the objective flow. */
export const OBJECTIVE_SIGN_TARGETS = Object.freeze(["terminal", "arena", "escape"]);

const SIDE_NORMAL = Object.freeze({
    north: [0, -1],
    south: [0, 1],
    west: [-1, 0],
    east: [1, 0],
});

const STYLE = Object.freeze({
    zone: { background: "#1b2226", text: "#e8f1f2", bar: "#39d6b0" },
    hazard: { background: "#d9a521", text: "#151515", bar: null, stripes: true },
    deck: { background: "#14191c", text: "#ffffff", bar: "#f0c341" },
    direction: { background: "#1f5c3e", text: "#f2fff6", bar: null },
});

function createCanvas(width, height) {
    if (typeof document === "undefined" || !document.createElement) return null;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

function drawArrow(context, x, y, size, direction) {
    context.save();
    context.translate(x, y);
    const angle = direction === "left" ? Math.PI : direction === "ahead" ? -Math.PI / 2 : 0;
    context.rotate(angle);
    context.beginPath();
    context.moveTo(-size * 0.5, -size * 0.18);
    context.lineTo(size * 0.1, -size * 0.18);
    context.lineTo(size * 0.1, -size * 0.42);
    context.lineTo(size * 0.55, 0);
    context.lineTo(size * 0.1, size * 0.42);
    context.lineTo(size * 0.1, size * 0.18);
    context.lineTo(-size * 0.5, size * 0.18);
    context.closePath();
    context.fill();
    context.restore();
}

function drawCell(context, cx, cy, sign) {
    const { width: w, height: h } = SIGN_CELL;
    const style = STYLE[sign.style] ?? STYLE.zone;
    context.save();
    context.translate(cx, cy);
    context.fillStyle = style.background;
    context.fillRect(0, 0, w, h);
    if (style.stripes) {
        context.fillStyle = "#151515";
        for (let x = -h; x < w; x += 36) {
            context.beginPath();
            context.moveTo(x, h);
            context.lineTo(x + 14, h);
            context.lineTo(x + 14 + h * 0.4, h * 0.6);
            context.lineTo(x + h * 0.4, h * 0.6);
            context.closePath();
            context.fill();
        }
        context.fillStyle = style.background;
        context.fillRect(0, 4, w, h * 0.56);
    }
    if (style.bar) {
        context.fillStyle = style.bar;
        context.fillRect(0, 0, 10, h);
    }
    context.strokeStyle = "rgba(255,255,255,0.18)";
    context.lineWidth = 2;
    context.strokeRect(1, 1, w - 2, h - 2);
    context.fillStyle = style.text;
    context.textBaseline = "middle";
    let textX = style.bar ? 24 : 18;
    if (sign.arrow) {
        drawArrow(context, 38, h / 2, 46, sign.arrow);
        textX = 76;
    }
    const big = sign.style === "deck";
    context.font = `bold ${big ? 44 : 30}px "Segoe UI", "Helvetica Neue", Arial, sans-serif`;
    context.textAlign = big ? "center" : "left";
    let text = sign.text;
    const limit = w - textX - 14;
    while (!big && text.length > 4 && context.measureText(text).width > limit) text = `${text.slice(0, -2)}…`;
    context.fillText(text, big ? w / 2 : textX, sign.style === "hazard" ? h * 0.32 : h / 2 + 1);
    context.restore();
}

/** Plate in world space, centred at (x, y, z), facing the horizontal normal (nx, nz). */
function plate(writer, x, y, z, nx, nz, width, height, uv) {
    const hw = width / 2;
    const hh = height / 2;
    // Right of a viewer looking along −n: cross(up, n) = (nz, 0, −nx).
    const rx = nz;
    const rz = -nx;
    const [u0, v0, u1, v1] = uv;
    writer.quad(
        [x - rx * hw, y - hh, z - rz * hw],
        [x + rx * hw, y - hh, z + rz * hw],
        [x + rx * hw, y + hh, z + rz * hw],
        [x - rx * hw, y + hh, z - rz * hw],
        [nx, 0, nz],
        [u0, v0, u1, v0, u1, v1, u0, v1],
    );
}

/**
 * Junction direction boards (02 §10.9): [current objective, airlock, lift], at most three.
 * The objective board starts with the first objective target of the flow (terminal, else
 * arena); the other objective targets of that junction only need atlas cells.
 * @returns {{ signs: object[], variants: object[], boards: Map<object, { board: number, objective: Map<string, object>|null }> }}
 */
function selectSigns(all) {
    const signs = [];
    const junctions = new Map();
    for (const sign of all) {
        if (sign.style !== "direction") {
            signs.push(sign);
            continue;
        }
        let entry = junctions.get(sign.roomIndex);
        if (!entry) {
            entry = { objective: new Map(), rest: [] };
            junctions.set(sign.roomIndex, entry);
        }
        if (OBJECTIVE_SIGN_TARGETS.includes(sign.target)) entry.objective.set(sign.target, sign);
        else entry.rest.push(sign);
    }
    const boards = new Map();
    const variants = [];
    junctions.forEach((entry) => {
        const first = OBJECTIVE_SIGN_TARGETS.map((target) => entry.objective.get(target)).find(Boolean) ?? null;
        const list = first ? [first, ...entry.rest] : entry.rest;
        list.slice(0, MAX_DIRECTION_BOARDS).forEach((sign, board) => {
            signs.push(sign);
            boards.set(sign, { board, objective: sign === first ? entry.objective : null });
        });
        entry.objective.forEach((sign) => {
            if (sign !== first) variants.push(sign);
        });
    });
    return { signs, variants, boards };
}

/**
 * Builds the sign atlas and the sign plates.
 * @param {object} plan StationPlan (interior.signs)
 * @param {Array<import("./geometry-writer.js").WriterSet>} sets one per zone
 * @param {{ createTexture?: (canvas: HTMLCanvasElement) => object }} options
 * @returns {{ texture: object|null, signs: number, boards: Array<{ roomIndex: number, vertex: number,
 *   target: string, uvs: Map<string, number[]> }> }} boards: the junctions' objective boards
 *   (first vertex in the zone's "sign" geometry, [u0, v0, u1, v1] per objective target)
 */
export function buildSignage(plan, sets, options = {}) {
    const all = plan.interior?.signs ?? [];
    if (!all.length || typeof options.createTexture !== "function") return { texture: null, signs: 0, boards: [] };
    const { signs, variants, boards: boardOf } = selectSigns(all);
    const keyOf = (sign) => `${sign.style}|${sign.arrow ?? ""}|${sign.text}`;
    const cells = new Map();
    for (const sign of [...signs, ...variants]) {
        const key = keyOf(sign);
        if (!cells.has(key) && cells.size < MAX_CELLS) cells.set(key, { index: cells.size, sign });
    }
    const columns = Math.floor(ATLAS_WIDTH / SIGN_CELL.width);
    const rows = Math.max(1, Math.ceil(cells.size / columns));
    const height = rows * SIGN_CELL.height;
    const canvas = createCanvas(ATLAS_WIDTH, height);
    const context = canvas?.getContext?.("2d");
    if (!context) return { texture: null, signs: 0, boards: [] };
    context.fillStyle = "#000000";
    context.fillRect(0, 0, ATLAS_WIDTH, height);
    cells.forEach(({ index, sign }) => {
        drawCell(context, (index % columns) * SIGN_CELL.width, Math.floor(index / columns) * SIGN_CELL.height, sign);
    });
    const texture = options.createTexture(canvas);
    /** [u0, v0, u1, v1] of a sign's atlas cell (canvas row 0 is the top; CanvasTexture flips Y). */
    const uvOf = (sign) => {
        const cell = cells.get(keyOf(sign));
        if (!cell) return null;
        const col = cell.index % columns;
        const row = Math.floor(cell.index / columns);
        return [
            (col * SIGN_CELL.width) / ATLAS_WIDTH,
            1 - ((row + 1) * SIGN_CELL.height) / height,
            ((col + 1) * SIGN_CELL.width) / ATLAS_WIDTH,
            1 - (row * SIGN_CELL.height) / height,
        ];
    };
    const objectiveBoards = [];
    let built = 0;
    for (const sign of signs) {
        const uv = uvOf(sign);
        const set = sets[sign.roomIndex];
        if (!uv || !set) continue;
        const [u0, v0, u1, v1] = uv;
        const writer = set.get("sign");
        const backing = set.get("trim");
        const [nx, nz] = SIDE_NORMAL[sign.facing] ?? [0, 1];
        if (sign.style === "deck") {
            // Hanging board with the deck letter (centre of the cell, same aspect as the plate).
            const halfU = (SIGN_CELL.height * 1.6) / ATLAS_WIDTH / 2;
            const um = (u0 + u1) / 2;
            plate(writer, sign.x + nx * 0.06, sign.y, sign.z + nz * 0.06, nx, nz, DECK_SIZE * 1.6, DECK_SIZE, [um - halfU, v0, um + halfU, v1]);
            backing.boxAt(sign.x, sign.y, sign.z, Math.abs(nz) * 0.55 + 0.05, DECK_SIZE / 2 + 0.04, Math.abs(nx) * 0.55 + 0.05);
        } else if (sign.style === "direction") {
            const meta = boardOf.get(sign);
            const board = meta?.board ?? 0;
            const y = sign.y - board * (PLATE_HEIGHT + 0.08);
            if (meta?.objective) {
                const uvs = new Map();
                meta.objective.forEach((variant, target) => {
                    const cell = uvOf(variant);
                    if (cell) uvs.set(target, cell);
                });
                objectiveBoards.push({ roomIndex: sign.roomIndex, vertex: writer.vertexCount, target: sign.target, uvs });
            }
            plate(writer, sign.x + nx * 0.06, y, sign.z + nz * 0.06, nx, nz, PLATE_WIDTH * 0.8, PLATE_HEIGHT * 0.8, [u0, v0, u1, v1]);
            backing.boxAt(sign.x, y, sign.z, Math.abs(nz) * PLATE_WIDTH * 0.42 + 0.04, PLATE_HEIGHT * 0.42, Math.abs(nx) * PLATE_WIDTH * 0.42 + 0.04);
            const ceiling = plan.rooms[sign.roomIndex]?.ceilingY ?? y + 0.5;
            if (!board && ceiling > y + 0.2) backing.boxAt(sign.x, (y + ceiling) / 2, sign.z, 0.03, (ceiling - y) / 2, 0.03);
        } else {
            plate(writer, sign.x + nx * 0.08, sign.y, sign.z + nz * 0.08, nx, nz, Math.min(PLATE_WIDTH, 2.6), PLATE_HEIGHT * Math.min(1, 2.6 / PLATE_WIDTH), [u0, v0, u1, v1]);
        }
        built += 1;
    }
    return { texture, signs: built, boards: objectiveBoards };
}

/**
 * Run-time switch of the junctions' objective boards (02 §10.9: "aktualizuje se při změně
 * cíle"): rewrites the four UVs of every objective board to the cell of the target.
 * @param {Array<{ roomIndex: number, vertex: number, target: string, uvs: Map<string, number[]> }>} boards buildSignage().boards
 * @param {(roomIndex: number) => { array: Float32Array, needsUpdate: boolean } | null} uvAttributeOf the zone's "sign" uv attribute
 * @returns {{ readonly target: string|null, readonly count: number, setTarget(target: string|null): number }}
 */
export function createDirectionBoards(boards, uvAttributeOf) {
    const live = [];
    for (const board of boards ?? []) {
        const attribute = uvAttributeOf(board.roomIndex);
        if (attribute?.array && (board.vertex + 4) * 2 <= attribute.array.length) live.push({ ...board, attribute });
    }
    let target = live[0]?.target ?? null;
    return {
        get target() {
            return target;
        },
        get count() {
            return live.length;
        },
        /** Shows `target` (terminal | arena | escape) on every objective board; returns the boards changed. */
        setTarget(next) {
            if (!next || next === target) return 0;
            let changed = 0;
            for (let index = 0; index < live.length; index += 1) {
                const board = live[index];
                const uv = board.uvs.get(next);
                if (!uv) continue;
                const [u0, v0, u1, v1] = uv;
                const array = board.attribute.array;
                const k = board.vertex * 2;
                array[k] = u0;
                array[k + 1] = v0;
                array[k + 2] = u1;
                array[k + 3] = v0;
                array[k + 4] = u1;
                array[k + 5] = v1;
                array[k + 6] = u0;
                array[k + 7] = v1;
                board.attribute.needsUpdate = true;
                changed += 1;
            }
            if (changed) target = next;
            return changed;
        },
    };
}
