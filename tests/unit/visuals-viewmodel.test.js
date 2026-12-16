// [D] D10 procedural viewmodels (04 §11.2): three weapons, ≤ 4 draw calls each (A5),
// shared materials with fixed program keys, layer VIEWMODEL, switch and recoil animation.
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
    VIEWMODEL_BODY_KEY, VIEWMODEL_WEAPONS, createViewmodel, createViewmodelInput, patchBodyShader,
} from "../../app/static/js/visuals/view/viewmodel.js";
import { SessionBridge } from "../../app/static/js/visuals/view/session-bridge.js";
import { VIEWMODEL_PROGRAM_KEY } from "../../app/static/js/visuals/view/viewmodel-lighting.js";
import { LAYERS } from "../../app/static/js/visuals/layers.js";
import { EventBus } from "../../app/static/js/core/events.js";
import { POST, VIEWMODEL_FX } from "../../app/static/js/config/visuals.js";
import { DIRECT_VIEWMODEL } from "../../app/static/js/render/pipeline.js";

function setup() {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, 1.6, 0.05, 180);
    scene.add(camera);
    const flashMaterial = new THREE.ShaderMaterial();
    const ctx = { scene, camera, bus: new EventBus({ rethrow: true }), visuals: {} };
    const viewmodel = createViewmodel(ctx, { flashMaterial, random: () => 0.5 });
    return { ctx, scene, camera, viewmodel, flashMaterial };
}

function run(viewmodel, seconds, input = createViewmodelInput()) {
    for (let t = 0; t < seconds; t += 1 / 60) viewmodel.update(1 / 60, input);
}

describe("visuals-viewmodel", () => {
    it("builds the three weapons once, in layer VIEWMODEL, with ≤ 4 draw calls each", () => {
        const { viewmodel } = setup();
        expect(Object.keys(viewmodel.weapons)).toEqual([...VIEWMODEL_WEAPONS]);
        for (const type of VIEWMODEL_WEAPONS) {
            const { model, muzzle } = viewmodel.weapons[type];
            let meshes = 0;
            let triangles = 0;
            model.traverse((object) => {
                expect(object.layers.mask).toBe(1 << LAYERS.VIEWMODEL);
                if (!object.isMesh || object.name === "viewmodel-muzzle-flash") return;
                meshes += 1;
                triangles += (object.geometry.index?.count ?? object.geometry.attributes.position.count) / 3;
                expect(object.castShadow).toBe(false);
            });
            expect(meshes, type).toBeLessThanOrEqual(4);
            expect(triangles, type).toBeLessThan(20000);
            expect(muzzle.position.z).toBeLessThan(-0.4);
            // Parts stay within a weapon-sized box (no stray geometry).
            const bounds = new THREE.Box3().setFromObject(model);
            expect(bounds.min.z).toBeGreaterThan(-0.75);
            expect(bounds.max.z).toBeLessThan(0.42);
            expect(bounds.max.x - bounds.min.x).toBeLessThan(0.3);
        }
        expect(viewmodel.weapons.pulse.model.visible).toBe(true);
        expect(viewmodel.weapons.shotgun.model.visible).toBe(false);
    });

    // VIS-4: a less magnified, lower weapon seen from the side, with a slim rail instead of a
    // full-width ribbed top cover and a detail-mapped body (one program for all three weapons).
    it("frames the weapon like a rifle from the side with detail maps (VIS-4)", () => {
        expect(POST.viewmodel.fov).toBeGreaterThanOrEqual(60);
        expect(POST.viewmodel.fov).toBeLessThanOrEqual(64);
        expect(DIRECT_VIEWMODEL.fov).toBe(POST.viewmodel.fov);
        expect(VIEWMODEL_FX.position[1]).toBeLessThanOrEqual(-0.24);
        expect(Math.abs(VIEWMODEL_FX.rotation[1])).toBeLessThanOrEqual(0.06);
        const { viewmodel } = setup();
        const { body } = viewmodel.materials;
        expect(body.normalMap).toBeTruthy();
        expect(body.roughnessMap).toBeTruthy();
        const shader = { vertexShader: "", fragmentShader: `${THREE.ShaderLib.physical.fragmentShader}`, uniforms: {} };
        body.onBeforeCompile(shader, null);
        expect(shader.fragmentShader).toContain("vmDetail");
        // Every body mesh carries UVs for the detail maps.
        for (const type of VIEWMODEL_WEAPONS) {
            const mesh = viewmodel.weapons[type].body;
            expect(mesh.geometry.attributes.uv, type).toBeDefined();
            expect(mesh.material).toBe(body);
        }
        // The top of the pulse rifle above the receiver is a narrow rail and optic (≤ 0.05 m).
        const position = viewmodel.weapons.pulse.body.geometry.attributes.position;
        let topMin = Infinity;
        let topMax = -Infinity;
        for (let index = 0; index < position.count; index += 1) {
            if (position.getY(index) < 0.1) continue;
            topMin = Math.min(topMin, position.getX(index));
            topMax = Math.max(topMax, position.getX(index));
        }
        expect(topMax - topMin).toBeLessThanOrEqual(0.05);
        // A real detail set replaces the flat stand-ins.
        const detail = { normal: new THREE.Texture(), orm: new THREE.Texture() };
        const withDetail = createViewmodel(setup().ctx, { flashMaterial: new THREE.ShaderMaterial(), detail });
        expect(withDetail.materials.body.normalMap).toBe(detail.normal);
        expect(withDetail.materials.body.roughnessMap).toBe(detail.orm);
    });

    it("shares one material set with fixed program keys (the weapon ignores the flashlight spot)", () => {
        const { viewmodel } = setup();
        const { body, glow, screen } = viewmodel.materials;
        const used = new Set();
        for (const type of VIEWMODEL_WEAPONS) {
            viewmodel.weapons[type].model.traverse((object) => {
                if (object.isMesh && object.name !== "viewmodel-muzzle-flash") used.add(object.material);
            });
        }
        expect([...used].every((material) => [body, glow, screen].includes(material))).toBe(true);
        expect(body.customProgramCacheKey()).toBe(VIEWMODEL_BODY_KEY);
        expect(glow.customProgramCacheKey()).toBe(VIEWMODEL_PROGRAM_KEY);
        expect(body.vertexColors).toBe(true);
        expect([body, glow, screen].every((material) => material.userData.sharedVisual)).toBe(true);
        expect([body.fog, screen.fog]).toEqual([false, false]);
        // Body patch: metal and roughness from the vertex alpha class; spot loop compiled out.
        const shader = {
            vertexShader: "",
            fragmentShader: `${THREE.ShaderLib.physical.fragmentShader}`,
            uniforms: {},
        };
        body.onBeforeCompile(shader, null);
        expect(shader.fragmentShader).toContain("float vmClass = vColor.a;");
        expect(shader.fragmentShader).toContain("orion: the viewmodel ignores the flashlight spot");
        expect(patchBodyShader({ fragmentShader: "x" }).fragmentShader).toBe("x");
    });

    it("switches weapons in 0.25 s (lower, swap, raise) without new objects", () => {
        const { viewmodel } = setup();
        const children = viewmodel.recoil.children.length;
        expect(viewmodel.setWeapon("shotgun")).toBe(true);
        run(viewmodel, 0.06);
        expect(viewmodel.weaponType).toBe("pulse");
        expect(viewmodel.sway.position.y).toBeLessThan(-0.05); // lowering
        run(viewmodel, 0.1);
        expect(viewmodel.weaponType).toBe("shotgun");
        expect(viewmodel.muzzleAnchor.position.z).toBeCloseTo(viewmodel.weapons.shotgun.muzzle.position.z);
        expect(viewmodel.weapons.pulse.model.visible).toBe(false);
        expect(viewmodel.weapons.shotgun.model.visible).toBe(true);
        run(viewmodel, 0.2);
        expect(viewmodel.pending).toBe(null);
        expect(Math.abs(viewmodel.sway.position.y)).toBeLessThan(0.01);
        expect(viewmodel.recoil.children.length).toBe(children);
        expect(viewmodel.setWeapon("laser")).toBe(false);
    });

    it("recoils, pumps the shotgun and ejects a shell into the scene", () => {
        const { viewmodel, camera, scene } = setup();
        viewmodel.attach(camera, scene);
        expect(viewmodel.root.parent).toBe(camera);
        expect(viewmodel.shells.object.parent).toBe(scene);
        expect(camera.layers.isEnabled(LAYERS.VIEWMODEL)).toBe(true);
        viewmodel.onShot("pulse");
        expect(viewmodel.springs.back.value).toBeCloseTo(0.025);
        expect(viewmodel.flash.visible).toBe(true);
        expect(viewmodel.flash.layers.mask).toBe(1 << LAYERS.VIEWMODEL);
        run(viewmodel, 1);
        expect(Math.abs(viewmodel.springs.back.value)).toBeLessThan(1e-3);
        expect(viewmodel.flash.visible).toBe(false);
        viewmodel.setWeapon("shotgun");
        run(viewmodel, 0.3);
        const rest = viewmodel.weapons.shotgun.pump.position.z;
        viewmodel.onShot("shotgun");
        expect(viewmodel.springs.pitch.value).toBeCloseTo(8 * Math.PI / 180);
        run(viewmodel, 0.3);
        expect(viewmodel.weapons.shotgun.pump.position.z).toBeGreaterThan(rest);
        expect(viewmodel.shells.ejected).toBe(1);
        expect(viewmodel.shells.meshes[0].layers.mask).toBe(1 << LAYERS.VFX);
        expect(viewmodel.shells.meshes[0].material).toBe(viewmodel.materials.body);
        run(viewmodel, 0.3);
        expect(viewmodel.weapons.shotgun.pump.position.z).toBeCloseTo(rest);
        run(viewmodel, 2.2);
        expect(viewmodel.shells.count).toBe(0);
        const out = viewmodel.muzzleWorldPosition(new THREE.Vector3());
        expect(Number.isFinite(out.x)).toBe(true);
        viewmodel.detach();
        expect(viewmodel.root.parent).toBe(null);
    });

    // VIS-7: the flamethrower's flash quad is a flame at the nozzle that stays lit between shots.
    it("burns a nozzle flame while the flamethrower fires (VIS-7)", () => {
        const { viewmodel, camera, scene } = setup();
        viewmodel.attach(camera, scene);
        viewmodel.setWeapon("flamethrower");
        run(viewmodel, 0.3);
        const nozzle = VIEWMODEL_FX.nozzleFlame;
        viewmodel.onShot("flamethrower");
        const attributes = viewmodel.flash.geometry.attributes;
        expect(viewmodel.flash.parent).toBe(viewmodel.weapons.flamethrower.muzzle);
        expect([11, 12]).toContain(attributes.aParams.array[0]); // PARTICLE_TILES.flame0 / flame1
        expect(attributes.aPosSize.array[2]).toBeCloseTo(-nozzle.ahead, 6); // in front of the nozzle
        expect(attributes.aPosSize.array[3]).toBeGreaterThanOrEqual(nozzle.size[0]);
        expect(attributes.aPosSize.array[3]).toBeLessThanOrEqual(nozzle.size[1]);
        expect(attributes.aColor.array[1]).toBeLessThan(attributes.aColor.array[0]); // orange
        // A shot every 75 ms (4.5 frames at 60 fps, 7.5 at 100 Hz): the flame outlives the gap
        // on fast displays too (round 2: 14 frames, was 6).
        expect(nozzle.frames).toBeGreaterThanOrEqual(11);
        for (let frame = 0; frame < nozzle.frames - 1; frame += 1) run(viewmodel, 1 / 60);
        expect(viewmodel.flash.visible).toBe(true);
        for (let frame = 0; frame < 3; frame += 1) run(viewmodel, 1 / 60);
        expect(viewmodel.flash.visible).toBe(false);
        // The other weapons keep the two-frame star at the muzzle itself.
        viewmodel.onShot("pulse");
        expect(attributes.aParams.array[0]).toBe(5);
        expect(attributes.aPosSize.array[2]).toBe(0);
        run(viewmodel, 2 / 60);
        expect(viewmodel.flash.visible).toBe(false);
    });

    it("drives the heat fins and the pilot flame through the shared glow material", () => {
        const { viewmodel } = setup();
        const input = createViewmodelInput();
        input.heat = 1;
        viewmodel.update(1 / 60, input);
        expect(viewmodel.materials.glow.emissiveIntensity).toBeCloseTo(3);
        input.heat = 0.5;
        viewmodel.update(1 / 60, input);
        expect(viewmodel.materials.glow.emissiveIntensity).toBeCloseTo(0.75);
        viewmodel.setWeapon("flamethrower");
        run(viewmodel, 0.3, input);
        expect(viewmodel.materials.glow.emissive.b).toBeGreaterThan(viewmodel.materials.glow.emissive.r);
    });

    it("registers specimens in VIEWMODEL and WORLD with the same materials", () => {
        const { viewmodel } = setup();
        const group = viewmodel.createWarmupSpecimen();
        const layers = new Set();
        const materials = new Set();
        group.traverse((object) => {
            if (!object.isMesh) return;
            layers.add(object.layers.mask);
            materials.add(object.material);
        });
        expect(layers.has(1 << LAYERS.VIEWMODEL)).toBe(true);
        expect(layers.has(1 << LAYERS.WORLD)).toBe(true);
        expect(materials.has(viewmodel.materials.body)).toBe(true);
        expect(materials.has(viewmodel.materials.glow)).toBe(true);
        expect(materials.has(viewmodel.materials.screen)).toBe(true);
    });

    it("the session bridge shows it in place of the player's weapon and follows the player", () => {
        const { ctx, viewmodel, camera } = setup();
        const weapon = new THREE.Group();
        const player = { camera, weapon, activeWeapon: "pulse", lastShot: 0, hp: 100, heat: 0.4, yaw: 0, pitch: 0, ammo: { pulse: Infinity } };
        ctx.player = player;
        ctx.level = { world: { floorY: 0 } };
        const bridge = new SessionBridge(ctx, { cameraFX: null, viewmodel: () => viewmodel });
        expect(bridge.setViewmodel(true)).toBe(true);
        expect(weapon.visible).toBe(false);
        bridge.update(1 / 60, { player });
        player.lastShot = 3;
        player.yaw = 0.05;
        bridge.update(1 / 60, { player });
        expect(viewmodel.stats.shots).toBe(1);
        expect(viewmodel.springs.swayX.target).not.toBe(0);
        player.activeWeapon = "flamethrower";
        player.ammo.flamethrower = 50;
        for (let i = 0; i < 30; i += 1) bridge.update(1 / 60, { player });
        expect(viewmodel.weaponType).toBe("flamethrower");
        expect(bridge.setViewmodel(false)).toBe(false);
        expect(weapon.visible).toBe(true);
        expect(viewmodel.root.parent).toBe(null);
    });
});
