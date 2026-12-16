// [D] Camera effects of the v7 look (04 §11.1, D10): head bob, trauma shake, FOV kick
// and view punch. The core lives in springs.js (pure). apply(camera) / restore(camera)
// wrap only the render of the v7 scene pass (StationScenePass.cameraFX), so game
// logic, audio, ray casts and the flashlight see the clean camera.
//
// apply() does not touch position, quaternion or rotation: it multiplies the offset
// into camera.matrixWorld and holds it (matrixWorldAutoUpdate = false) while the pass
// renders; children (the viewmodel camera and weapon) follow it. restore() recomputes
// matrixWorld from the untouched transform and puts the FOV back, so the camera is
// bit-for-bit what it was. Settings: settings.cameraShake (0..1) scales shake, punch
// and FOV kick; settings.headBob === false disables the bob. Off in test mode.
import * as THREE from "three";
import { CAMERA_FX } from "../../config/visuals.js";
import { Spring, addTrauma, approach, bobOffsets, decayTrauma, noise1D } from "./springs.js";

const DEG = Math.PI / 180;
const _offset = new THREE.Matrix4();
const _euler = new THREE.Euler(0, 0, 0, "YXZ");
const _bob = { x: 0, y: 0, roll: 0 };

export class CameraFX {
    /**
     * @param {{ settings?: () => object|null, enabled?: boolean, config?: object }} [options]
     *   settings: live game settings (cameraShake, headBob)
     */
    constructor(options = {}) {
        this.config = options.config ?? CAMERA_FX;
        this.settings = options.settings ?? (() => null);
        this.enabled = options.enabled !== false;
        this.trauma = 0;
        this.time = 0;
        this.bobPhase = 0;
        this.bobAmplitude = 0;
        this.fov = new Spring(this.config.fovKick.returnRate, 0);
        // Punch recovers with ω such that it settles in ≈ recover × 4 s.
        this.punch = new Spring(4 / Math.max(0.02, this.config.punch.recover), 0);
        this._lastX = NaN;
        this._lastZ = NaN;
        this._savedFov = 0;
        this._applied = false;
        this.stats = { applies: 0, shots: 0, damage: 0, explosions: 0 };
        // Offsets of the current frame (radians / metres / degrees of FOV).
        this.current = { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, fov: 0 };
    }

    _shakeScale() {
        const value = this.settings()?.cameraShake;
        return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
    }

    _bobEnabled() {
        return this.settings()?.headBob !== false;
    }

    /** Adds trauma (0..1; shake = trauma² × maxima). */
    addTrauma(amount) {
        if (!this.enabled) return this.trauma;
        this.trauma = addTrauma(this.trauma, amount);
        return this.trauma;
    }

    /** FOV kick by kind ("damage" | "explosion" | "shotgun"), scaled by `scale` (0..1). */
    kickFov(kind, scale = 1) {
        if (!this.enabled) return;
        const config = this.config.fovKick;
        const degrees = kind === "damage" ? config.damageDeg : kind === "explosion" ? config.explosionDeg : kind === "shotgun" ? config.shotgunDeg : 0;
        this.fov.kick(degrees * scale);
    }

    /** Player shot (player:shot): view punch, shotgun FOV kick. */
    onShot(weapon) {
        if (!this.enabled) return;
        this.stats.shots += 1;
        const punch = this.config.punch;
        this.punch.kick((weapon === "shotgun" ? punch.shotgunDeg : weapon === "flamethrower" ? punch.pulseDeg * 0.3 : punch.pulseDeg) * DEG);
        if (weapon === "shotgun") this.kickFov("shotgun");
    }

    /** Player damage (player:damaged): trauma min(0.6, 0.12 + amount/60) and a FOV kick. */
    onDamage(amount) {
        if (!this.enabled || !(amount > 0)) return;
        this.stats.damage += 1;
        const trauma = this.config.trauma;
        this.addTrauma(Math.min(trauma.hitMax, trauma.hitBase + amount * trauma.hitPerHp));
        this.kickFov("damage", Math.min(1, amount / 30));
    }

    /** Explosion at distance d (04 §10.5): trauma 0.9 · (1 − d/14)², FOV kick. */
    onExplosion(distance) {
        if (!this.enabled) return;
        this.stats.explosions += 1;
        const falloff = Math.max(0, 1 - distance / 14);
        this.addTrauma(0.9 * falloff * falloff);
        this.kickFov("explosion", falloff);
    }

    /** Landing of a heavy creature (C's enemy:landed): 0.35 · (1 − d/10). */
    onLanded(distance) {
        const trauma = this.config.trauma;
        this.addTrauma(trauma.landed * Math.max(0, 1 - distance / trauma.landedRange));
    }

    /**
     * Per frame (before rendering): bob phase from the walked distance, trauma decay,
     * springs. `x`, `z` = camera position (the speed is its derivative when `speed` is
     * not given: C #7 player.velocity does not exist yet).
     * @param {number} dt
     * @param {{ x: number, z: number, speed?: number }} motion
     */
    update(dt, motion) {
        if (!(dt > 0)) return;
        const config = this.config;
        this.time += dt;
        let distance = 0;
        if (motion && Number.isFinite(motion.x) && Number.isFinite(this._lastX)) {
            distance = Math.hypot(motion.x - this._lastX, motion.z - this._lastZ);
            if (distance > 2) distance = 0; // teleport (new sector, respawn)
        }
        if (motion) {
            this._lastX = motion.x;
            this._lastZ = motion.z;
        }
        const speed = Number.isFinite(motion?.speed) ? motion.speed : distance / dt;
        this.bobPhase += (distance / config.bob.stepLength) * Math.PI;
        const target = speed > 0.3 ? Math.min(1, speed / (config.bob.maxSpeed * 0.6)) : 0;
        this.bobAmplitude = approach(this.bobAmplitude, target, config.bob.fadeRate, dt);
        this.trauma = decayTrauma(this.trauma, config.shake.decay, dt);
        this.fov.step(dt);
        this.punch.step(dt);
    }

    /** Offsets of this frame into `this.current` (no allocation). */
    _compute() {
        const config = this.config;
        const scale = this._shakeScale();
        const shake = this.trauma * this.trauma * scale;
        const t = this.time * config.shake.frequency;
        const current = this.current;
        current.yaw = config.shake.yawDeg * DEG * shake * noise1D(1, t);
        current.pitch = config.shake.pitchDeg * DEG * shake * noise1D(2, t) + this.punch.value * scale;
        current.roll = config.shake.rollDeg * DEG * shake * noise1D(3, t);
        current.x = config.shake.offset * shake * noise1D(4, t);
        current.y = config.shake.offset * shake * noise1D(5, t);
        current.z = 0;
        if (this._bobEnabled()) {
            bobOffsets(this.bobPhase, this.bobAmplitude, config.bob, _bob);
            current.x += _bob.x;
            current.y += _bob.y;
            current.roll += _bob.roll;
        }
        current.fov = this.fov.value * scale;
        return current;
    }

    /** True when the frame has any offset (apply would change the camera). */
    get active() {
        const c = this._compute();
        return Math.abs(c.x) + Math.abs(c.y) + Math.abs(c.pitch) + Math.abs(c.yaw) + Math.abs(c.roll) + Math.abs(c.fov) > 1e-7;
    }

    /** Applies this frame's offsets to the camera's world matrix and FOV (see header). */
    apply(camera) {
        if (!this.enabled || !camera || this._applied) return false;
        const c = this._compute();
        if (Math.abs(c.x) + Math.abs(c.y) + Math.abs(c.pitch) + Math.abs(c.yaw) + Math.abs(c.roll) + Math.abs(c.fov) <= 1e-7) return false;
        camera.updateMatrixWorld();
        _euler.set(c.pitch, c.yaw, c.roll, "YXZ");
        _offset.makeRotationFromEuler(_euler);
        _offset.setPosition(c.x, c.y, c.z);
        camera.matrixWorld.multiply(_offset);
        camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
        camera.matrixWorldAutoUpdate = false;
        this._savedFov = camera.fov;
        if (c.fov !== 0 && camera.isPerspectiveCamera) {
            camera.fov = this._savedFov + c.fov;
            camera.updateProjectionMatrix();
        }
        // Children (viewmodel camera, weapon) follow the shaken matrix.
        for (let index = 0; index < camera.children.length; index += 1) camera.children[index].updateMatrixWorld(true);
        this._applied = true;
        this.stats.applies += 1;
        return true;
    }

    /** Puts the camera back exactly (transform untouched, FOV restored). */
    restore(camera) {
        if (!this._applied || !camera) return false;
        this._applied = false;
        camera.matrixWorldAutoUpdate = true;
        if (camera.fov !== this._savedFov && camera.isPerspectiveCamera) {
            camera.fov = this._savedFov;
            camera.updateProjectionMatrix();
        }
        camera.updateMatrixWorld(true);
        return true;
    }

    reset() {
        this.trauma = 0;
        this.bobAmplitude = 0;
        this.fov.reset(0);
        this.punch.reset(0);
        this._lastX = NaN;
        this._lastZ = NaN;
    }

    getStats() {
        return { enabled: this.enabled, trauma: this.trauma, bob: this.bobAmplitude, fov: this.fov.value, punch: this.punch.value, ...this.stats };
    }
}
