// [A] render/projectile-renderer.js (01 §4.6, A3): instanced projectiles without lights.
import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { RENDER_BUDGET } from "../../app/static/js/config/render-budget.js";
import { FLAME_LOOK, ProjectileRenderer, TRACER_LOOK } from "../../app/static/js/render/projectile-renderer.js";

function record(x, z, vx, vz, { weapon = "pulse", radius = 0.14, travelled = 10, dead = false } = {}) {
    return {
        mesh: { position: new THREE.Vector3(x, 1.5, z), material: { color: new THREE.Color(1, 0, 0) }, visible: true },
        velocity: new THREE.Vector3(vx, 0, vz),
        radius,
        travelled,
        weapon,
        dead,
    };
}

function setup(options = {}) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 180);
    scene.add(camera);
    const renderer = new ProjectileRenderer(scene, { capacity: 8, ...options });
    renderer.setLook("pulse", { color: 0x19cfc4, glowSize: 0.48 });
    renderer.setLook("flamethrower", { color: 0xff5125, glowSize: 0.72, coreScale: 0.7 });
    return { scene, camera, renderer };
}

function instancePosition(mesh, index) {
    const matrix = new THREE.Matrix4();
    mesh.getMatrixAt(index, matrix);
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    matrix.decompose(position, quaternion, scale);
    return { position, quaternion, scale };
}

describe("ProjectileRenderer tracers (realism review, round 2)", () => {
    function tracerSetup() {
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 180);
        scene.add(camera);
        camera.updateMatrixWorld(true);
        const renderer = new ProjectileRenderer(scene, { capacity: 8 });
        renderer.setLook("pulse", { color: 0x55fff1, glowSize: 0.18, coreRadius: 0.015, minStreak: 1.8, streakSeconds: 0.05, coreIntensity: 9, tracer: true });
        return { camera, renderer };
    }

    it("draws a thin HDR streak whose width does not follow the collision radius", () => {
        const { camera, renderer } = tracerSetup();
        // Collision radius 0.14 m (the old look drew a 28 cm ball), 20 m down range.
        renderer.sync([record(0, -20, 0, -42, { radius: 0.14, travelled: 20 })], camera);
        expect(renderer.cores.count).toBe(1);
        const core = instancePosition(renderer.cores, 0);
        expect(core.scale.x).toBeCloseTo(0.03, 6); // 2 × coreRadius
        expect(core.scale.y).toBeCloseTo(0.03, 6);
        expect(core.scale.z).toBeGreaterThanOrEqual(1.8); // at least minStreak long
        expect(core.scale.z).toBeLessThanOrEqual(42 * 0.05 + 0.031);
        const color = new THREE.Color();
        renderer.cores.getColorAt(0, color);
        expect(Math.max(color.r, color.g, color.b)).toBeGreaterThan(6); // above the bloom threshold
        const glow = instancePosition(renderer.glows, 0);
        expect(glow.scale.x).toBeCloseTo(0.18, 6);
        // Far beyond the convergence distance the head sits on the real path.
        expect(glow.position.x).toBeCloseTo(0, 6);
        expect(glow.position.z).toBeCloseTo(-20, 6);
    });

    it("hides the bolt in the barrel and lets the streak leave the muzzle", () => {
        const { camera, renderer } = tracerSetup();
        // Not out of the barrel yet: nothing is drawn (no disc in front of the muzzle).
        renderer.sync([record(0, -0.9, 0, -42, { travelled: TRACER_LOOK.hideBefore * 0.5 })], camera);
        expect(renderer.cores.count).toBe(0);
        expect(renderer.cores.visible).toBe(false);
        // One metre out: the head is offset towards the muzzle (right of and below the path).
        renderer.sync([record(0, -1.8, 0, -42, { travelled: 1 })], camera);
        expect(renderer.cores.count).toBe(1);
        const glow = instancePosition(renderer.glows, 0);
        expect(glow.position.x).toBeGreaterThan(0.05);
        expect(glow.position.x).toBeLessThanOrEqual(TRACER_LOOK.muzzle[0]);
        expect(glow.position.y).toBeLessThan(1.5);
        const core = instancePosition(renderer.cores, 0);
        // The streak is no longer than the visible part of the flight.
        expect(core.scale.z).toBeLessThanOrEqual(1 - TRACER_LOOK.hideBefore + 0.1);
        // Looks without the tracer flag keep the plain streak on the path.
        renderer.setLook("plain", { color: 0xffffff, glowSize: 0.3 });
        renderer.sync([record(0, -1.8, 0, -42, { weapon: "plain", travelled: 1 })], camera);
        expect(instancePosition(renderer.glows, 0).position.x).toBeCloseTo(0, 9);
    });
});

describe("ProjectileRenderer", () => {
    it("keeps two instanced meshes in the scene for the session, no lights", () => {
        const { scene, renderer } = setup();
        expect(renderer.group.parent).toBe(scene);
        expect(renderer.cores.isInstancedMesh).toBe(true);
        expect(renderer.glows.isInstancedMesh).toBe(true);
        expect(renderer.cores.instanceColor).not.toBeNull();
        expect(renderer.glows.instanceColor).not.toBeNull();
        expect(renderer.cores.frustumCulled).toBe(false);
        expect(renderer.glows.material.depthWrite).toBe(false);
        expect(renderer.glows.material.blending).toBe(THREE.AdditiveBlending);
        let lights = 0;
        scene.traverse((object) => {
            if (object.isLight) lights += 1;
        });
        expect(lights).toBe(0);
        expect(RENDER_BUDGET.projectiles.capacity).toBeGreaterThanOrEqual(112); // 32 + 48 + 32 (01 §4.6)
    });

    it("draws live projectiles as instances and hides the meshes when none flies", () => {
        const { scene, camera, renderer } = setup();
        const add = vi.spyOn(scene, "add");
        const remove = vi.spyOn(scene, "remove");
        expect(renderer.cores.visible).toBe(false);
        const projectiles = [record(0, 0, 0, -40), record(1, 0, 0, -40, { dead: true }), record(2, 0, 30, 0)];
        renderer.sync(projectiles, camera);
        expect(renderer.count).toBe(2);
        expect(renderer.cores.count).toBe(2);
        expect(renderer.glows.count).toBe(2);
        expect(renderer.cores.visible).toBe(true);
        expect(renderer.glows.visible).toBe(true);
        renderer.sync([], camera);
        expect(renderer.cores.count).toBe(0);
        expect(renderer.cores.visible).toBe(false);
        renderer.sync(projectiles, camera);
        renderer.clear();
        expect(renderer.glows.visible).toBe(false);
        expect(add).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });

    it("stretches the core along the velocity with the head at the projectile", () => {
        const { camera, renderer } = setup();
        renderer.sync([record(0, 0, 0, -40, { radius: 0.14, travelled: 50 })], camera);
        const { position, quaternion, scale } = instancePosition(renderer.cores, 0);
        const streak = 40 * renderer.streakSeconds; // 1.2 m
        expect(scale.x).toBeCloseTo(0.28);
        expect(scale.y).toBeCloseTo(0.28);
        expect(scale.z).toBeCloseTo(streak);
        // local +Z points along the velocity (−Z world)
        const axis = new THREE.Vector3(0, 0, 1).applyQuaternion(quaternion);
        expect(axis.z).toBeCloseTo(-1);
        // centre trails behind the head by (streak − diameter) / 2
        expect(position.z).toBeCloseTo((streak - 0.28) / 2);
        expect(position.y).toBeCloseTo(1.5);
        // the glow faces the camera at the head
        const glow = instancePosition(renderer.glows, 0);
        expect(glow.position.z).toBeCloseTo(0);
        expect(glow.scale.x).toBeCloseTo(0.48);
        expect(glow.quaternion.angleTo(camera.quaternion)).toBeCloseTo(0);
    });

    it("never draws a streak longer than the path flown (no tail behind the muzzle)", () => {
        const { camera, renderer } = setup();
        renderer.sync([record(0, 0, 0, -40, { travelled: 0 })], camera);
        expect(instancePosition(renderer.cores, 0).scale.z).toBeCloseTo(0.28);
        renderer.sync([record(0, 0, 0, -40, { travelled: 0.3 })], camera);
        expect(instancePosition(renderer.cores, 0).scale.z).toBeCloseTo(0.58);
        // a slow projectile stays a sphere (diameter ≥ speed × streakSeconds)
        renderer.sync([record(0, 0, 0, -1, { weapon: "flamethrower", radius: 0.26 })], camera);
        const flame = instancePosition(renderer.cores, 0).scale;
        expect(flame.x).toBeCloseTo(0.26 * 2 * 0.7);
        expect(flame.z).toBeCloseTo(flame.x);
    });

    it("coreScale 0 draws the glow only (flamethrower)", () => {
        const { camera, renderer } = setup();
        renderer.setLook("flame", { color: 0xff5125, glowSize: 0.95, coreScale: 0 });
        renderer.sync([record(0, 0, 0, -17, { weapon: "flame", radius: 0.26, travelled: 0 })], camera);
        // A degenerate matrix (three's decompose reports unit scale for it, so read the columns).
        const matrix = new THREE.Matrix4();
        renderer.cores.getMatrixAt(0, matrix);
        const x = new THREE.Vector3().setFromMatrixColumn(matrix, 0);
        const y = new THREE.Vector3().setFromMatrixColumn(matrix, 1);
        expect(x.length()).toBe(0);
        expect(y.length()).toBe(0);
        // VIS-7: a fresh flame (travelled 0) is a small tongue (no screen motion: no stretch).
        const glow = instancePosition(renderer.glows, 0).scale;
        expect(glow.y).toBeCloseTo(FLAME_LOOK.size[0], 5);
        expect(glow.x).toBeCloseTo(FLAME_LOOK.size[0], 5);
    });

    // VIS-7: the stream leaves the nozzle (camera-space offset) and converges onto the
    // projectile's path within FLAME_LOOK.converge metres.
    it("draws fresh flame tongues at the nozzle and converges them onto their path (VIS-7)", () => {
        const { camera, renderer } = setup();
        renderer.setLook("flame", { color: 0xff5125, glowSize: 0.95, coreScale: 0, glowOpacity: 1 });
        camera.updateMatrixWorld();
        const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
        const drawn = (travelled) => {
            const source = record(0, 1, 0, -17, { weapon: "flame", radius: 0.07, travelled });
            renderer.sync([source], camera);
            const position = instancePosition(renderer.glows, 0).position.clone();
            return position.sub(source.mesh?.position ?? source.position ?? new THREE.Vector3());
        };
        const fresh = drawn(0);
        expect(fresh.dot(right)).toBeCloseTo(FLAME_LOOK.muzzle[0], 4);
        expect(fresh.dot(up)).toBeCloseTo(FLAME_LOOK.muzzle[1], 4);
        const half = drawn(FLAME_LOOK.converge / 2);
        expect(half.dot(right)).toBeCloseTo(FLAME_LOOK.muzzle[0] * 0.25, 4);
        expect(drawn(FLAME_LOOK.converge).length()).toBeCloseTo(0, 5);
        expect(drawn(FLAME_LOOK.converge * 3).length()).toBeCloseTo(0, 5);
    });

    // VIS-7: flame tongues grow and cool along the stream and feed the smoke hook.
    it("grows, cools and stretches flame tongues and reports them for smoke (VIS-7)", () => {
        const calls = [];
        const { camera, renderer } = setup({ onFlame: (...args) => calls.push(args) });
        renderer.setLook("flame", { color: 0xff5125, glowSize: 0.95, coreScale: 0, glowOpacity: 1 });
        const read = (travelled) => {
            renderer.sync([record(0, 1, 0, -17, { weapon: "flame", radius: 0.07, travelled })], camera);
            const color = new THREE.Color();
            renderer.glows.getColorAt(0, color);
            return { scale: instancePosition(renderer.glows, 0).scale.clone(), color };
        };
        const start = read(0);
        const middle = read(FLAME_LOOK.length / 2);
        const end = read(FLAME_LOOK.length * 2);
        expect(start.scale.y).toBeCloseTo(FLAME_LOOK.size[0], 5);
        expect(end.scale.y).toBeCloseTo(FLAME_LOOK.size[1], 5);
        expect(middle.scale.y).toBeGreaterThan(start.scale.y);
        expect(middle.scale.y).toBeLessThan(end.scale.y);
        // Moving straight away from the camera: no screen motion, no stretch.
        expect(end.scale.x).toBeCloseTo(end.scale.y, 5);
        // Orange-yellow → orange → dark red (FX.flame.colors × the tongue brightness).
        expect(start.color.g / start.color.r).toBeGreaterThan(middle.color.g / middle.color.r);
        expect(middle.color.g / middle.color.r).toBeLessThan(0.4);
        expect(middle.color.g / middle.color.r).toBeGreaterThan(end.color.g / end.color.r);
        expect(end.color.r).toBeLessThan(0.4);
        expect(start.color.r).toBeCloseTo(FLAME_LOOK.colors[0][0] * FLAME_LOOK.tongue, 5);
        expect(calls).toHaveLength(3);
        expect(calls[0][6]).toBe(0);
        expect(calls[2][6]).toBe(1);
        // The hook gets the drawn size of the tongue (the fire puffs scale with it).
        expect(calls[0][7]).toBeCloseTo(FLAME_LOOK.size[0], 5);
        expect(calls[2][7]).toBeCloseTo(FLAME_LOOK.size[1], 5);
        // Sideways motion stretches the tongue along x of the quad.
        renderer.sync([record(0, -3, 17, 0, { weapon: "flame", radius: 0.07, travelled: 0 })], camera);
        const sideways = instancePosition(renderer.glows, 0).scale;
        expect(sideways.x / sideways.y).toBeCloseTo(FLAME_LOOK.stretch, 3);
    });

    it("writes HDR core colours and the glow opacity into instanceColor", () => {
        const { camera, renderer } = setup({ coreIntensity: 4, glowOpacity: 0.5 });
        renderer.setLook("test", { color: 0xcccccc });
        renderer.sync([record(0, 0, 0, -10, { weapon: "test" })], camera);
        const base = new THREE.Color(0xcccccc); // linear 0.6
        const core = new THREE.Color();
        renderer.cores.getColorAt(0, core);
        expect(core.r).toBeCloseTo(base.r * 4);
        expect(core.r).toBeGreaterThan(1);
        const glow = new THREE.Color();
        renderer.glows.getColorAt(0, glow);
        expect(glow.r).toBeCloseTo(base.r * 0.5);
    });

    it("drops projectiles beyond the capacity and unknown looks", () => {
        const { camera, renderer } = setup();
        const many = Array.from({ length: 11 }, (_, index) => record(index, 0, 0, -40));
        many.push(record(0, 0, 0, -40, { weapon: "unknown" }));
        renderer.sync(many, camera);
        expect(renderer.count).toBe(8);
        expect(renderer.dropped).toBe(3);
    });

    it("draws no glow instance in override-material passes (legacy SSAO normals)", () => {
        const { scene, camera, renderer } = setup();
        renderer.sync([record(0, 0, 0, -40)], camera);
        const { glows } = renderer;
        scene.overrideMaterial = new THREE.MeshNormalMaterial();
        glows.onBeforeRender({}, scene, camera, glows.geometry, scene.overrideMaterial, null);
        expect(glows.count).toBe(0);
        glows.onAfterRender({}, scene, camera, glows.geometry, scene.overrideMaterial, null);
        expect(glows.count).toBe(1);
        scene.overrideMaterial = null;
        glows.onBeforeRender({}, scene, camera, glows.geometry, glows.material, null);
        expect(glows.count).toBe(1);
        glows.onAfterRender({}, scene, camera, glows.geometry, glows.material, null);
    });

    it("prewarm specimen shares geometry and materials and has instanceColor (01 §4.1 rule 6)", () => {
        const { renderer } = setup();
        const specimen = renderer.createWarmupSpecimen();
        const meshes = specimen.children;
        expect(meshes).toHaveLength(2);
        expect(meshes[0].geometry).toBe(renderer.coreGeometry);
        expect(meshes[0].material).toBe(renderer.coreMaterial);
        expect(meshes[1].material).toBe(renderer.glowMaterial);
        meshes.forEach((mesh) => {
            expect(mesh.isInstancedMesh).toBe(true);
            expect(mesh.count).toBeGreaterThanOrEqual(1);
            expect(mesh.instanceColor).not.toBeNull();
        });
    });

    it("dispose removes the group and frees what it created", () => {
        const { scene, renderer } = setup();
        const dispose = vi.spyOn(renderer.coreMaterial, "dispose");
        renderer.dispose();
        expect(renderer.group.parent).toBeNull();
        expect(scene.children.includes(renderer.group)).toBe(false);
        expect(dispose).toHaveBeenCalled();
    });
});
