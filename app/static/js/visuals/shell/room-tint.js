// [D] Room palette of a sector (round 2 of the realism review): every room type gets a
// colour scheme and every sector a slight shift of it, so a medbay, a storage room and a
// control room no longer share one grey. Pure: no `three`, no DOM.
//
// buildRoomTintGrid(rooms, sector) → { data, size, scale, offsetX, offsetZ }: an RGBA8 grid
// over the sector's floor plan, texel = tint / 2 (128 = neutral). The baked surface shader
// (visuals/bake/baked-material.js) multiplies the albedo of walls, floors and ceilings by it
// (strength per surface kind, render/materials-v7.js SURFACE_SPECS.roomTint).

export const ROOM_TINT_GRID = 256;

/** Linear albedo multipliers by Room.type, then Room.kind; corridors stay neutral. */
export const ROOM_PALETTE = Object.freeze({
    // by type
    medbay: [1.04, 1.09, 1.1],
    cryo: [0.86, 0.98, 1.08],
    lab: [1.1, 1.12, 1.1],
    storage: [0.74, 0.8, 0.7],
    maintenance: [0.98, 0.87, 0.7],
    engineering: [0.95, 0.84, 0.68],
    control: [0.7, 0.8, 0.96],
    server: [0.62, 0.7, 0.84],
    quarters: [1.04, 0.95, 0.8],
    docking: [0.84, 0.86, 0.9],
    hangar: [0.8, 0.8, 0.78],
    escapeBay: [0.96, 0.9, 0.7],
    airlock: [1.0, 0.92, 0.66],
    arena: [0.78, 0.76, 0.74],
    liftLobby: [0.94, 0.99, 1.02],
    greenhouse: [0.86, 1.0, 0.82],
    reactor: [0.9, 0.78, 0.7],
    cupola: [0.84, 0.9, 1.04],
    // by kind (fallback)
    service: [0.96, 0.85, 0.69],
    command: [0.7, 0.8, 0.96],
    boss: [0.78, 0.76, 0.74],
    start: [0.94, 0.99, 1.02],
    corridor: [1, 1, 1],
    junction: [1, 1, 1],
    shaft: [0.9, 0.88, 0.84],
});

/** Sector shift of the palette, index = sector number − 1 (wraps). */
export const SECTOR_PALETTE = Object.freeze([
    [1.0, 1.0, 1.0], // dock
    [0.92, 0.96, 1.02], // storage
    [1.04, 1.05, 1.05], // lab
    [0.95, 1.0, 0.92], // greenhouse
    [1.0, 0.96, 0.9], // service
    [0.92, 0.95, 1.03], // cupola
    [0.96, 0.95, 0.92], // hangar
    [0.9, 0.93, 1.0], // command
    [1.0, 0.95, 0.9], // reactor
]);

/** Palette tint of one room in a sector (linear multipliers, each clamped to 0–1.99). */
export function roomTintOf(room, sector = 1) {
    const base = ROOM_PALETTE[room?.type] ?? ROOM_PALETTE[room?.kind] ?? ROOM_PALETTE.corridor;
    const count = SECTOR_PALETTE.length;
    const shift = SECTOR_PALETTE[((((Math.round(Number(sector) || 1) - 1) % count) + count) % count)];
    return [
        Math.min(1.99, Math.max(0, base[0] * shift[0])),
        Math.min(1.99, Math.max(0, base[1] * shift[1])),
        Math.min(1.99, Math.max(0, base[2] * shift[2])),
    ];
}

function rectsOf(room) {
    if (Array.isArray(room?.rects) && room.rects.length) return room.rects;
    return room?.bounds ? [room.bounds] : [];
}

/**
 * Tint grid of a sector.
 * @param {Array<object>} rooms WorldData.rooms (bounds / rects, kind, type)
 * @param {number} sector 1–9
 * @param {{ size?: number, margin?: number }} [options]
 * @returns {{ data: Uint8Array, size: number, scale: number, offsetX: number, offsetZ: number }|null}
 *   uv = (x, z) × scale + (offsetX, offsetZ); null without rooms
 */
export function buildRoomTintGrid(rooms, sector = 1, { size = ROOM_TINT_GRID, margin = 2 } = {}) {
    const list = (rooms ?? []).filter((room) => rectsOf(room).length);
    if (!list.length) return null;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const room of list) {
        for (const rect of rectsOf(room)) {
            minX = Math.min(minX, rect.minX);
            maxX = Math.max(maxX, rect.maxX);
            minZ = Math.min(minZ, rect.minZ);
            maxZ = Math.max(maxZ, rect.maxZ);
        }
    }
    const extent = Math.max(maxX - minX, maxZ - minZ) + 2 * margin;
    const scale = 1 / extent;
    const originX = (minX + maxX) / 2 - extent / 2;
    const originZ = (minZ + maxZ) / 2 - extent / 2;
    const cell = extent / size;
    const data = new Uint8Array(size * size * 4).fill(128);
    const owned = new Uint8Array(size * size);
    for (const room of list) {
        const tint = roomTintOf(room, sector);
        const r = Math.round(tint[0] * 127.5);
        const g = Math.round(tint[1] * 127.5);
        const b = Math.round(tint[2] * 127.5);
        for (const rect of rectsOf(room)) {
            const x0 = Math.max(0, Math.floor((rect.minX - originX) / cell));
            const x1 = Math.min(size - 1, Math.ceil((rect.maxX - originX) / cell) - 1);
            const z0 = Math.max(0, Math.floor((rect.minZ - originZ) / cell));
            const z1 = Math.min(size - 1, Math.ceil((rect.maxZ - originZ) / cell) - 1);
            for (let z = z0; z <= z1; z += 1) {
                for (let x = x0; x <= x1; x += 1) {
                    // texel centre inside the rect
                    const cx = originX + (x + 0.5) * cell;
                    const cz = originZ + (z + 0.5) * cell;
                    if (cx < rect.minX || cx > rect.maxX || cz < rect.minZ || cz > rect.maxZ) continue;
                    const o = (z * size + x) * 4;
                    data[o] = r;
                    data[o + 1] = g;
                    data[o + 2] = b;
                    owned[z * size + x] = 1;
                }
            }
        }
    }
    // Two dilation passes: texels in the wall thickness take a neighbouring room's tint, so
    // linear filtering does not bleed neutral grey into the room edges.
    for (let pass = 0; pass < 2; pass += 1) {
        const grown = [];
        for (let z = 0; z < size; z += 1) {
            for (let x = 0; x < size; x += 1) {
                const index = z * size + x;
                if (owned[index]) continue;
                let from = -1;
                if (x > 0 && owned[index - 1]) from = index - 1;
                else if (x < size - 1 && owned[index + 1]) from = index + 1;
                else if (z > 0 && owned[index - size]) from = index - size;
                else if (z < size - 1 && owned[index + size]) from = index + size;
                if (from >= 0) grown.push(index, from);
            }
        }
        for (let k = 0; k < grown.length; k += 2) {
            const to = grown[k] * 4;
            const from = grown[k + 1] * 4;
            data[to] = data[from];
            data[to + 1] = data[from + 1];
            data[to + 2] = data[from + 2];
        }
        for (let k = 0; k < grown.length; k += 2) owned[grown[k]] = 1;
    }
    return { data, size, scale, offsetX: -originX * scale, offsetZ: -originZ * scale };
}
