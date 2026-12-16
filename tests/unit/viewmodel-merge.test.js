// [A] A5 (01 §5 draw calls): the weapon viewmodel is merged into one mesh per material and the
// ammo indicators are two draw ranges over one geometry (3–4 draw calls instead of 11–13).
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { WEAPONS } from "../../app/static/js/config.js";
import { mergeParts, Player, setAmmoIndicators } from "../../app/static/js/player.js";

function buildModel(type) {
    const dark = new THREE.MeshStandardMaterial({ color: 0x111a1f });
    // _buildWeaponModel does not read `this` (it is built once per type in _createWeapon).
    return { model: Player.prototype._buildWeaponModel.call({}, type, dark), dark };
}

function drawCalls(model) {
    let calls = 0;
    model.traverseVisible((object) => {
        if (!object.isMesh) return;
        const range = object.geometry.drawRange;
        const indexCount = object.geometry.index.count;
        const end = Math.min(indexCount, range.start + range.count);
        if (end - range.start > 0) calls += 1;
    });
    return calls;
}

function triangles(model) {
    let count = 0;
    model.traverse((object) => {
        if (object.isMesh && object.userData !== null && !object.name.endsWith("ammo-unlit")) {
            count += object.geometry.index.count / 3;
        }
    });
    return count;
}

describe("weapon viewmodel (A5 merge)", () => {
    it("merges each weapon into a body, an accent and two indicator meshes", () => {
        for (const type of Object.keys(WEAPONS)) {
            const { model, dark } = buildModel(type);
            const meshes = model.children.filter((child) => child.isMesh);
            expect(meshes.map((mesh) => mesh.name)).toEqual([
                `weapon-${type}-body`,
                `weapon-${type}-accent`,
                `weapon-${type}-ammo-lit`,
                `weapon-${type}-ammo-unlit`,
            ]);
            expect(meshes[0].material).toBe(dark);
            expect(meshes[1].material).toBe(model.userData.indicatorOn);
            expect(meshes[2].material).toBe(model.userData.indicatorOn);
            expect(meshes[3].material).toBe(model.userData.indicatorOff);
            // The two indicator meshes share the buffers (one upload), not the draw range.
            expect(meshes[3].geometry).not.toBe(meshes[2].geometry);
            expect(meshes[3].geometry.index).toBe(meshes[2].geometry.index);
            expect(meshes[3].geometry.attributes.position).toBe(meshes[2].geometry.attributes.position);
            for (const mesh of meshes) {
                expect(Object.keys(mesh.geometry.attributes).sort()).toEqual(["normal", "position", "uv"]);
                expect(mesh.geometry.boundingSphere).not.toBeNull();
            }
            // Full magazine: body, accent and the lit indicators only.
            expect(drawCalls(model)).toBe(3);
        }
    });

    it("keeps the geometry of the old part meshes (same triangle count and extent)", () => {
        const { model } = buildModel("shotgun");
        // body 2×2×3 box (64 tris) + 2 rails (24) + 2 barrels (2 × 48) + 2 coils (2 × 192)
        // + sight (12) + grip (12) + 4 indicators (48) = 640 triangles.
        expect(triangles(model)).toBe(64 + 24 + 96 + 384 + 12 + 12 + 48);
        const box = new THREE.Box3().setFromObject(model);
        // Body 0.3 × 0.22 × 0.95 at z −0.3, barrels reach z = −0.88 − 0.36 = −1.24 (muzzle).
        expect(box.min.z).toBeCloseTo(-1.24, 2);
        expect(box.max.z).toBeCloseTo(0.175, 2);
        expect(box.max.x).toBeCloseTo(0.3 * 0.52 + 0.0175, 3);
    });

    it("shows the lit share of the indicators through draw ranges", () => {
        const { model } = buildModel("pulse");
        const { indicatorLit, indicatorUnlit, indicatorStride } = model.userData;
        expect(indicatorStride).toBe(36);
        setAmmoIndicators(model, 4);
        expect(indicatorLit.visible).toBe(true);
        expect(indicatorUnlit.visible).toBe(false);
        expect(indicatorLit.geometry.drawRange).toMatchObject({ start: 0, count: 144 });

        setAmmoIndicators(model, 1);
        expect(indicatorLit.geometry.drawRange).toMatchObject({ start: 0, count: 36 });
        expect(indicatorUnlit.geometry.drawRange).toMatchObject({ start: 36, count: 108 });
        expect(indicatorLit.visible && indicatorUnlit.visible).toBe(true);
        expect(drawCalls(model)).toBe(4);

        setAmmoIndicators(model, 0);
        expect(indicatorLit.visible).toBe(false);
        expect(indicatorUnlit.geometry.drawRange).toMatchObject({ start: 0, count: 144 });
        expect(drawCalls(model)).toBe(3);

        setAmmoIndicators(model, 9); // clamped
        expect(indicatorLit.geometry.drawRange.count).toBe(144);
        // Materials never change on the meshes (program keys stay, 01 §4.1 rule 4).
        expect(indicatorLit.material).toBe(model.userData.indicatorOn);
        expect(indicatorUnlit.material).toBe(model.userData.indicatorOff);
    });

    it("mergeParts rejects parts with different attributes and disposes the inputs", () => {
        const a = new THREE.BoxGeometry(1, 1, 1);
        const b = new THREE.BoxGeometry(1, 1, 1);
        let disposed = 0;
        a.addEventListener("dispose", () => { disposed += 1; });
        b.addEventListener("dispose", () => { disposed += 1; });
        const merged = mergeParts([a, b]);
        expect(merged.index.count).toBe(72);
        expect(disposed).toBe(2);
        const plain = new THREE.BoxGeometry(1, 1, 1);
        plain.deleteAttribute("uv");
        expect(() => mergeParts([new THREE.BoxGeometry(1, 1, 1), plain])).toThrow();
    });
});
