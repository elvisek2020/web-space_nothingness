// [D] Room palette (realism review, round 2): visuals/shell/room-tint.js builds one tint grid
// per sector; the baked surface shader (visuals/bake/baked-material.js) multiplies the albedo
// of walls, floors and ceilings by it through two uniforms shared by every surface material.
import * as THREE from "three";
import { afterEach, describe, expect, it } from "vitest";
import {
    applyBakedPatch,
    getRoomTintTexture,
    patchBakedShader,
    ROOM_TINT_SIZE,
    setRoomTint,
} from "../../app/static/js/visuals/bake/baked-material.js";
import { buildRoomTintGrid, ROOM_PALETTE, ROOM_TINT_GRID, roomTintOf, SECTOR_PALETTE } from "../../app/static/js/visuals/shell/room-tint.js";

const room = (id, kind, type, minX, maxX, minZ, maxZ) => ({ id, kind, type, bounds: { minX, maxX, minZ, maxZ } });

describe("room tint grid", () => {
    afterEach(() => setRoomTint(null));

    it("tints rooms by type and sector, corridors stay neutral", () => {
        expect(ROOM_TINT_GRID).toBe(ROOM_TINT_SIZE);
        expect(SECTOR_PALETTE).toHaveLength(9);
        expect(roomTintOf({ kind: "corridor", type: "mainCorridor" }, 1)).toEqual([1, 1, 1]);
        const medbay = roomTintOf({ kind: "medbay", type: "medbay" }, 1);
        const storage = roomTintOf({ kind: "storage", type: "storage" }, 1);
        const control = roomTintOf({ kind: "command", type: "control" }, 1);
        // Light and cool, dark grey-green, blue-grey: three clearly different schemes.
        expect(medbay[2]).toBeGreaterThan(1);
        expect(storage[1]).toBeGreaterThan(storage[0]);
        expect(storage[1]).toBeLessThan(0.9);
        expect(control[2]).toBeGreaterThan(control[0] * 1.2);
        // Unknown types fall back to the room kind, unknown kinds to neutral.
        expect(roomTintOf({ kind: "command", type: "bridge" }, 1)).toEqual(ROOM_PALETTE.command);
        expect(roomTintOf({ kind: "mystery" }, 1)).toEqual([1, 1, 1]);
        // The sector shifts the palette (reactor warmer than the dock), wrapping after 9.
        expect(roomTintOf({ kind: "storage", type: "storage" }, 9)[2]).toBeLessThan(storage[2]);
        expect(roomTintOf({ kind: "storage", type: "storage" }, 10)).toEqual(storage);
        for (const tint of Object.values(ROOM_PALETTE)) for (const channel of tint) expect(channel).toBeLessThan(2);
    });

    it("rasterises the rooms into the grid and maps world xz to uv", () => {
        const rooms = [
            room("a", "storage", "storage", 0, 10, 0, 8),
            room("b", "command", "control", 11, 21, 0, 8),
            room("c", "corridor", "corridor", 0, 21, 9, 12),
        ];
        expect(buildRoomTintGrid([], 1)).toBeNull();
        const grid = buildRoomTintGrid(rooms, 1);
        expect(grid.size).toBe(ROOM_TINT_SIZE);
        expect(grid.data).toHaveLength(ROOM_TINT_SIZE * ROOM_TINT_SIZE * 4);
        const at = (x, z) => {
            const u = x * grid.scale + grid.offsetX;
            const v = z * grid.scale + grid.offsetZ;
            expect(u).toBeGreaterThan(0);
            expect(u).toBeLessThan(1);
            const px = Math.min(grid.size - 1, Math.floor(u * grid.size));
            const pz = Math.min(grid.size - 1, Math.floor(v * grid.size));
            const o = (pz * grid.size + px) * 4;
            return [grid.data[o] / 127.5, grid.data[o + 1] / 127.5, grid.data[o + 2] / 127.5];
        };
        const storage = roomTintOf(rooms[0], 1);
        const control = roomTintOf(rooms[1], 1);
        at(5, 4).forEach((value, i) => expect(value).toBeCloseTo(storage[i], 1));
        at(16, 4).forEach((value, i) => expect(value).toBeCloseTo(control[i], 1));
        at(10, 10.5).forEach((value) => expect(value).toBeCloseTo(1, 1));
        // Dilation: the first texels of the wall thickness take the room's tint, so linear
        // filtering does not bleed neutral grey into the room's edge.
        const wall = at(10.12, 4);
        expect(Math.abs(wall[0] - 1)).toBeGreaterThan(0.1);
        at(10.5, 4).forEach((value) => expect(value).toBeCloseTo(1, 1)); // the middle of a 1 m wall stays neutral
        // Far outside every room: neutral.
        expect(grid.data[0]).toBe(128);
        expect(buildRoomTintGrid(rooms, 1)).toEqual(grid); // deterministic
    });

    it("shares the tint texture and rectangle between all baked materials and resets to neutral", () => {
        const a = applyBakedPatch(new THREE.MeshStandardMaterial(), { roomTint: 1, stain: 0.3 });
        const b = applyBakedPatch(new THREE.MeshStandardMaterial(), {});
        const ua = a.userData.bakedUniforms;
        const ub = b.userData.bakedUniforms;
        expect(ua.uRoomTint).toBe(ub.uRoomTint);
        expect(ua.uRoomTintRect).toBe(ub.uRoomTintRect);
        expect(ua.uRoomTint.value).toBe(getRoomTintTexture());
        expect(ua.uTintStain.value.toArray()).toEqual([1, 0.3]);
        expect(ub.uTintStain.value.toArray()).toEqual([0, 0]);
        const texture = getRoomTintTexture();
        expect(texture.image.width).toBe(ROOM_TINT_SIZE);
        expect(texture.colorSpace).toBe(THREE.NoColorSpace);
        const version = texture.version;
        const grid = buildRoomTintGrid([room("a", "storage", "storage", 0, 10, 0, 8)], 1);
        setRoomTint(grid);
        expect(texture.version).toBeGreaterThan(version);
        expect(ua.uRoomTintRect.value.x).toBeCloseTo(grid.scale, 10);
        expect(ua.uRoomTintRect.value.z).toBeCloseTo(grid.offsetX, 10);
        expect(Array.from(texture.image.data).some((value) => value !== 128)).toBe(true);
        setRoomTint(null);
        expect(Array.from(texture.image.data).every((value) => value === 128)).toBe(true);
        expect(ua.uRoomTintRect.value.toArray()).toEqual([0, 0, 0.5, 0.5]);
    });

    it("patches the shader once: room tint lookup along the surface normal and world-space stains", () => {
        const shader = {
            uniforms: {},
            vertexShader: "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}",
            fragmentShader: "#include <common>\nvoid main() {\n#include <map_fragment>\n#include <roughnessmap_fragment>\n#include <lights_fragment_maps>\n}",
        };
        const uniforms = applyBakedPatch(new THREE.MeshStandardMaterial(), { roomTint: 0.5 }).userData.bakedUniforms;
        patchBakedShader(shader, uniforms);
        expect(shader.uniforms.uRoomTint).toBe(uniforms.uRoomTint);
        expect(shader.vertexShader).toContain("vOrionTintUv");
        expect(shader.vertexShader).toContain("uRoomTintRect");
        expect(shader.fragmentShader).toContain("texture2D( uRoomTint, vOrionTintUv )");
        expect(shader.fragmentShader).toContain("uTintStain.y");
    });
});
