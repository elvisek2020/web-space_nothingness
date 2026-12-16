// [D] D10 camera effects (04 §11.1, §20.1).
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { CameraFX } from "../../app/static/js/visuals/view/camera-fx.js";
import { SessionBridge } from "../../app/static/js/visuals/view/session-bridge.js";
import { EventBus, EVENTS } from "../../app/static/js/core/events.js";
import { FX_EVENTS } from "../../app/static/js/visuals/fx/impact-fx.js";

function camera() {
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(75, 1.6, 0.05, 180);
    cam.rotation.order = "YXZ";
    cam.position.set(1.234567, 1.6, -7.654321);
    cam.rotation.set(-0.123, 2.345, 0, "YXZ");
    const child = new THREE.Object3D();
    child.position.set(0.2, -0.2, -0.4);
    cam.add(child);
    scene.add(cam);
    scene.updateMatrixWorld(true);
    return { scene, cam, child };
}

function snapshot(cam, child) {
    return {
        position: cam.position.toArray(),
        quaternion: cam.quaternion.toArray(),
        rotation: [cam.rotation.x, cam.rotation.y, cam.rotation.z, cam.rotation.order],
        fov: cam.fov,
        matrixWorld: [...cam.matrixWorld.elements],
        inverse: [...cam.matrixWorldInverse.elements],
        projection: [...cam.projectionMatrix.elements],
        child: [...child.matrixWorld.elements],
    };
}

function walk(fx, seconds, speed = 7.2) {
    const motion = { x: 0, z: 0 };
    for (let t = 0; t < seconds; t += 1 / 60) {
        motion.x += speed / 60;
        fx.update(1 / 60, motion);
    }
}

describe("visuals-camera-fx", () => {
    it("apply + restore puts the camera back bit for bit", () => {
        const { cam, child } = camera();
        const settings = { cameraShake: 1, headBob: true };
        const fx = new CameraFX({ settings: () => settings });
        walk(fx, 1);
        fx.addTrauma(0.8);
        fx.onShot("shotgun");
        fx.update(1 / 60, { x: 7.2, z: 0 });
        const before = snapshot(cam, child);
        expect(fx.apply(cam)).toBe(true);
        const applied = snapshot(cam, child);
        expect(applied.matrixWorld).not.toEqual(before.matrixWorld);
        expect(applied.fov).not.toBe(before.fov);
        expect(applied.child).not.toEqual(before.child); // the viewmodel follows the shake
        expect(applied.position).toEqual(before.position); // transform itself untouched
        expect(fx.restore(cam)).toBe(true);
        expect(snapshot(cam, child)).toEqual(before);
        expect(cam.matrixWorldAutoUpdate).toBe(true);
        expect(fx.restore(cam)).toBe(false);
    });

    it("cameraShake = 0 removes shake, punch and FOV kick; headBob = false removes the bob", () => {
        const { cam } = camera();
        const settings = { cameraShake: 0, headBob: false };
        const fx = new CameraFX({ settings: () => settings });
        walk(fx, 1);
        fx.addTrauma(1);
        fx.onShot("shotgun");
        fx.onDamage(40);
        expect(fx.active).toBe(false);
        expect(fx.apply(cam)).toBe(false);
        settings.headBob = true;
        expect(fx.active).toBe(true);
        const current = fx._compute();
        expect(Math.abs(current.pitch)).toBe(0);
        expect(Math.abs(current.yaw)).toBe(0);
        expect(Math.abs(current.fov)).toBe(0);
        expect(Math.abs(current.y) + Math.abs(current.x)).toBeGreaterThan(0);
    });

    it("trauma decays at 1.25/s; damage, explosions and shots feed it", () => {
        const fx = new CameraFX();
        fx.onDamage(30); // 0.12 + 30/60 = 0.62 → capped 0.6
        expect(fx.trauma).toBeCloseTo(0.6);
        fx.update(0.4, null);
        expect(fx.trauma).toBeCloseTo(0.1);
        fx.onExplosion(7); // 0.9 · 0.5² = 0.225
        expect(fx.trauma).toBeCloseTo(0.325);
        expect(fx.fov.value).toBeGreaterThan(0);
        fx.onExplosion(20);
        expect(fx.trauma).toBeCloseTo(0.325);
        const punch = fx.punch.value;
        fx.onShot("shotgun");
        expect(fx.punch.value - punch).toBeCloseTo(2.2 * Math.PI / 180);
        for (let i = 0; i < 120; i += 1) fx.update(1 / 60, null);
        expect(Math.abs(fx.punch.value)).toBeLessThan(1e-3);
        expect(Math.abs(fx.fov.value)).toBeLessThan(0.05);
        expect(fx.trauma).toBe(0);
    });

    it("is off when disabled (test mode)", () => {
        const { cam } = camera();
        const fx = new CameraFX({ enabled: false });
        fx.addTrauma(1);
        fx.onShot("shotgun");
        walk(fx, 1);
        expect(fx.trauma).toBe(0);
        expect(fx.apply(cam)).toBe(false);
    });

    it("the session bridge turns observed shots and damage into camera effects until the bus events exist", () => {
        const { cam, scene } = camera();
        const bus = new EventBus({ rethrow: true });
        const player = { camera: cam, lastShot: 0, hp: 100, activeWeapon: "shotgun", yaw: 0, pitch: 0 };
        const ctx = { bus, camera: cam, scene, player, level: {}, visuals: {} };
        const fx = new CameraFX();
        const bridge = new SessionBridge(ctx, { cameraFX: fx });
        bridge.update(1 / 60, { player });
        player.lastShot = 1;
        player.hp = 70;
        bridge.update(1 / 60, { player });
        expect(fx.stats.shots).toBe(1);
        expect(fx.stats.damage).toBe(1);
        // Real events switch the observation off (no double effects after F2).
        bus.emit(EVENTS.playerShot, { weapon: "pulse", pellets: 1 });
        bus.emit(FX_EVENTS.playerDamaged, { amount: 5 });
        expect(fx.stats.shots).toBe(2);
        expect(fx.stats.damage).toBe(2);
        player.lastShot = 2;
        player.hp = 50;
        bridge.update(1 / 60, { player });
        expect(fx.stats.shots).toBe(2);
        expect(fx.stats.damage).toBe(2);
        expect(bridge.getStats()).toMatchObject({ shotEvents: true, damageEvents: true, viewmodel: false });
        expect(bridge.setViewmodel(true)).toBe(false); // no viewmodel
        bridge.dispose();
    });
});
