// [D] Session bridge of the v7 camera effects and viewmodel (D10) until F2.
//
// The final wiring (R-A6, R-INT2) is: player.js calls the viewmodel and emits
// "player:shot" / "player:weaponChanged", INT emits "player:damaged". Until then the
// bridge observes the player (lastShot, hp, activeWeapon, yaw, pitch, heat, ammo) once
// per frame. Each observation switches itself off for good as soon as the matching
// bus event is seen, so nothing fires twice after F2.
//
// The viewmodel itself is only shown in F1 through the test API
// (setViewmodelForTest): it hides the player's legacy weapon group and drives the
// procedural weapon from the player's state. No allocation per frame.
import { EVENTS } from "../../core/events.js";
import { FX_EVENTS } from "../fx/impact-fx.js";
import { createViewmodelInput } from "./viewmodel.js";
import { WEAPONS } from "../../config/weapons.js";

const BASE_LOOK_SENSITIVITY = 0.0022; // player.js: radians per mouse pixel at sensitivity 1

export class SessionBridge {
    /**
     * @param {object} ctx GameContext
     * @param {{ cameraFX: object|null, viewmodel: () => object|null }} options
     */
    constructor(ctx, { cameraFX = null, viewmodel = () => null } = {}) {
        this.ctx = ctx;
        this.cameraFX = cameraFX;
        this.getViewmodel = viewmodel;
        this.shotEvents = false;
        this.damageEvents = false;
        this.weaponEvents = false;
        this.viewmodelOn = false;
        this._lastShot = null;
        this._lastHp = NaN;
        this._lastLevel = null;
        this._lastYaw = NaN;
        this._lastPitch = NaN;
        this._lastX = NaN;
        this._lastZ = NaN;
        this._motion = { x: 0, z: 0 };
        this._input = createViewmodelInput();
        this._subscriptions = [];
        const bus = ctx.bus;
        if (bus?.on) {
            this._subscriptions.push(bus.on(EVENTS.playerShot, (e) => {
                this.shotEvents = true;
                this._shot(e?.weapon ?? ctx.player?.activeWeapon);
            }));
            this._subscriptions.push(bus.on(FX_EVENTS.playerDamaged, (e) => {
                this.damageEvents = true;
                this.cameraFX?.onDamage(e?.amount ?? 0);
            }));
            this._subscriptions.push(bus.on(FX_EVENTS.weaponChanged, (e) => {
                this.weaponEvents = true;
                if (this.viewmodelOn && e?.weapon) this.getViewmodel()?.setWeapon(e.weapon);
            }));
            this._subscriptions.push(bus.on(FX_EVENTS.enemyLanded, (e) => {
                const camera = ctx.camera;
                if (!camera || !e) return;
                this.cameraFX?.onLanded(Math.hypot(camera.position.x - e.x, camera.position.z - e.z));
            }));
        }
    }

    _shot(weapon) {
        this.cameraFX?.onShot(weapon);
        if (this.viewmodelOn) this.getViewmodel()?.onShot(weapon);
    }

    /**
     * Shows (true) or hides the procedural viewmodel in place of the player's legacy
     * weapon (test API, visual checks). @returns {boolean} the new state
     */
    setViewmodel(on) {
        const viewmodel = this.getViewmodel();
        const player = this.ctx.player;
        // F2 (R-A6): player.js drives the v7 viewmodel itself; the bridge only reports it.
        if (viewmodel && player?.viewmodel === viewmodel) {
            this.viewmodelOn = false;
            return true;
        }
        if (!viewmodel || !player?.weapon) {
            this.viewmodelOn = false;
            return false;
        }
        this.viewmodelOn = Boolean(on);
        if (this.viewmodelOn) {
            viewmodel.attach(this.ctx.camera, this.ctx.scene);
            viewmodel.setWeapon(player.activeWeapon ?? "pulse");
            player.weapon.visible = false;
        } else {
            viewmodel.detach();
            player.weapon.visible = true;
        }
        return this.viewmodelOn;
    }

    /** Per frame (the effects system, order 1150). */
    update(dt, frame) {
        const ctx = this.ctx;
        const player = frame?.player ?? ctx.player;
        if (!player) return;
        const camera = player.camera ?? ctx.camera;
        // Shots and damage by observation (until the bus events exist).
        if (!this.shotEvents) {
            if (this._lastShot !== null && player.lastShot !== this._lastShot) this._shot(player.activeWeapon);
            this._lastShot = player.lastShot;
        }
        const level = ctx.level ?? null;
        if (!this.damageEvents) {
            const hp = player.hp;
            if (level === this._lastLevel && Number.isFinite(this._lastHp) && hp < this._lastHp) {
                this.cameraFX?.onDamage(this._lastHp - hp);
            }
            this._lastHp = hp;
        }
        if (level !== this._lastLevel) {
            this._lastLevel = level;
            this.cameraFX?.reset();
            this._lastX = NaN;
        }
        if (camera) {
            this._motion.x = camera.position.x;
            this._motion.z = camera.position.z;
            this.cameraFX?.update(dt, this._motion);
        }
        if (!this.viewmodelOn) return;
        const viewmodel = this.getViewmodel();
        if (!viewmodel) return;
        if (!this.weaponEvents && player.activeWeapon && player.activeWeapon !== viewmodel.weaponType && viewmodel.pending !== player.activeWeapon) {
            viewmodel.setWeapon(player.activeWeapon);
        }
        const input = this._input;
        let speed = 0;
        if (camera && Number.isFinite(this._lastX) && dt > 0) {
            const distance = Math.hypot(camera.position.x - this._lastX, camera.position.z - this._lastZ);
            speed = distance < 2 ? distance / dt : 0;
        }
        if (camera) {
            this._lastX = camera.position.x;
            this._lastZ = camera.position.z;
        }
        const yaw = player.yaw ?? 0;
        const pitch = player.pitch ?? 0;
        const sensitivity = BASE_LOOK_SENSITIVITY * (player.settings?.sensitivity || 1);
        input.lookDX = Number.isFinite(this._lastYaw) ? -(yaw - this._lastYaw) / sensitivity : 0;
        input.lookDY = Number.isFinite(this._lastPitch) ? -(pitch - this._lastPitch) / sensitivity : 0;
        this._lastYaw = yaw;
        this._lastPitch = pitch;
        input.speed = speed;
        input.heat = player.heat ?? 0;
        const weapon = viewmodel.weaponType;
        const ammo = player.ammo?.[weapon];
        input.ammo = Number.isFinite(ammo) ? ammo : Infinity;
        const max = (WEAPONS[weapon]?.ammo ?? 0) * (player.ammoMultiplier || 1);
        input.ammoRatio = Number.isFinite(ammo) ? Math.max(0, Math.min(1, ammo / Math.max(1, max))) : 1;
        const flashlight = ctx.visuals?.flashlight;
        input.flashlightOn = flashlight ? flashlight.on !== false : true;
        input.floorY = ctx.level?.world?.floorY ?? 0;
        viewmodel.update(dt, input);
    }

    getStats() {
        return {
            shotEvents: this.shotEvents,
            damageEvents: this.damageEvents,
            weaponEvents: this.weaponEvents,
            viewmodel: this.viewmodelOn,
        };
    }

    dispose() {
        this._subscriptions.forEach((off) => off());
        this._subscriptions.length = 0;
        if (this.viewmodelOn) this.setViewmodel(false);
    }
}
