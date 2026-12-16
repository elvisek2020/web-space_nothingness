// [D] Flashlight (04 §5.6, 05 §3.4 providers.flashlight, §3.7): spot 0 of the
// light pool (A), mounted on the weapon, lagging a little behind the camera,
// with a cookie texture and (high/medium) a shadow. The `flashlight` key action
// (Q) arrives as ctx.bus "input:flashlight"; the state is announced with
// EVENTS.flashlightToggled and in #flashlight-indicator / #flashlight-value.
// Switching it on or off only changes the intensity: the number of lights in the
// scene never changes (E2E N9).
//
// Loaded only by render/visuals-install.js with a dynamic import(). One
// FlashlightController per session keeps the
// state across sectors (a new run starts switched on); providers.flashlight
// creates its per-sector LevelSystem (order 250, after the lighting rig).
import * as THREE from "three";
import { GAME_CONFIG } from "../config/core.js";
import { FLASHLIGHT, LIGHT_UNITS, visualProfile } from "../config/visuals.js";
import { EVENTS } from "../core/events.js";
import { SYSTEM_ORDER } from "../game/loop.js";
import { flickerFactor, patternDuration } from "../visuals/flicker.js";
import { candelaToThree, kelvinToHex } from "../visuals/photometry.js";
import { themeForLevel } from "../visuals/themes.js";

/** Shortened start-up flicker when switching on (04 §5.6). */
export const STARTUP_SECONDS = 0.25;
/** Distance of the spot target in front of the light (04 §5.6); the far end of the toe-in. */
export const TARGET_DISTANCE = FLASHLIGHT.converge?.max ?? 10;

/**
 * White point the flashlight colour is balanced to in a sector: the sector's white point,
 * followed only LIGHT_UNITS.flashlightAdaptation of the way (a slightly cool LED in a warm sector).
 */
export function flashlightWhiteK(levelConfig) {
    const base = LIGHT_UNITS.whiteBalanceK;
    if (levelConfig === null || levelConfig === undefined) return base;
    const sectorWhite = themeForLevel(levelConfig).whiteK ?? base;
    return Math.round(base + (sectorWhite - base) * (LIGHT_UNITS.flashlightAdaptation ?? 0));
}

const FORWARD = Object.freeze(new THREE.Vector3(0, 0, -1));
const STARTUP_DURATION = patternDuration("startup");

function indicatorElements() {
    if (typeof document === "undefined") return { indicator: null, value: null };
    return {
        indicator: document.getElementById("flashlight-indicator"),
        value: document.getElementById("flashlight-value"),
    };
}

export class FlashlightController {
    /**
     * @param {object} ctx GameContext (bus, lights, camera, rendering, renderer, level, run)
     * @param {{ cookie?: () => THREE.Texture|null, quality?: () => string, test?: () => boolean }} [options]
     */
    constructor(ctx, options = {}) {
        this.ctx = ctx;
        this.options = options;
        this.on = FLASHLIGHT.defaultOn;
        /** Fade level 0..1 (0.06 s ramps). */
        this.level = this.on ? 1 : 0;
        this.startupTime = STARTUP_SECONDS;
        this.spot = null;
        this.baseIntensity = candelaToThree(FLASHLIGHT.candela);
        this.shadowInterval = 0;
        this.castShadow = false;
        this.toggles = 0;
        this._configuredSpot = null;
        this._subscriptions = [];
        this._lag = new THREE.Quaternion();
        this._position = new THREE.Vector3();
        this._direction = new THREE.Vector3();
        this._offset = new THREE.Vector3(...FLASHLIGHT.offset);
        this._snap = true;
        this._payload = { on: this.on };
        this._frame = 0;
        /** Near-surface dimming (FLASHLIGHT.near): current factor, target and beam distance. */
        this.nearScale = 1;
        this._nearTarget = 1;
        this.nearDistance = Infinity;
        this._nearCountdown = 0;
        /** Weak exposure coupling (FLASHLIGHT.exposurePower, VIS-5). */
        this.exposureScale = 1;
        this._ray = { t: 1, x: 0, z: 0, nx: 0, nz: 0, colliderType: null };
        /** Distance to the first surface along the beam up to FLASHLIGHT.bounce.range (Infinity beyond). */
        this.surfaceDistance = Infinity;
        /**
         * REN-1: distance to the first surface that stays in front of the beam: like
         * surfaceDistance, but an unlocked door does not count (it opens for the player).
         */
        this.dimDistance = Infinity;
        /** Toe-in distance (m): where the cone axis meets the view axis. */
        this.convergeDistance = TARGET_DISTANCE;
        /** Bounce fill (hemisphere intensity, scene irradiance) and its target. */
        this.bounce = 0;
        this._bounceTarget = 0;
        this._aim = new THREE.Vector3();
        this._sky = new THREE.Color();
        this._ground = new THREE.Color();
    }

    /** True when the pool has a spot for the flashlight (FixedLightPool). */
    get available() {
        return Boolean(this.ctx.lights?.getSpot?.(0));
    }

    /** Subscribes to the key action once per session. */
    _subscribe() {
        if (this._subscriptions.length || !this.ctx.bus) return;
        this._subscriptions.push(this.ctx.bus.on(EVENTS.inputFlashlight, () => this.toggle()));
        if (EVENTS.runStarted) {
            this._subscriptions.push(this.ctx.bus.on(EVENTS.runStarted, () => this.setOn(FLASHLIGHT.defaultOn, { fade: false })));
        }
    }

    /**
     * Configures spot 0 once (angle, penumbra, range, decay, colour, cookie, shadow
     * parameters). Shadow map size and cookie are set before the first render, so
     * the program keys and the shadow map never change afterwards.
     */
    _configure(spot) {
        if (this._configuredSpot === spot) return;
        this._configuredSpot = spot;
        const quality = this.options.quality?.() ?? "high";
        const profile = visualProfile(quality, { visuals: "v7", test: Boolean(this.options.test?.()) });
        spot.angle = THREE.MathUtils.degToRad(FLASHLIGHT.angleDeg);
        spot.penumbra = FLASHLIGHT.penumbra;
        spot.distance = FLASHLIGHT.range;
        spot.decay = FLASHLIGHT.decay;
        spot.color.setHex(kelvinToHex(FLASHLIGHT.kelvin));
        spot.intensity = 0;
        const cookie = this.options.cookie?.() ?? null;
        if (cookie) spot.map = cookie;
        // castShadow belongs to the pool (A, set once at creation); D tunes the shadow.
        this.castShadow = Boolean(spot.castShadow);
        const shadow = spot.shadow;
        shadow.camera.near = FLASHLIGHT.shadow.near;
        shadow.camera.far = FLASHLIGHT.range;
        shadow.bias = FLASHLIGHT.shadow.bias;
        shadow.normalBias = FLASHLIGHT.shadow.normalBias;
        shadow.radius = quality === "high" ? FLASHLIGHT.shadow.radiusHigh : FLASHLIGHT.shadow.radiusMedium;
        shadow.autoUpdate = false;
        const size = profile.flashlightShadowSize ?? 0;
        if (this.castShadow && size > 0 && shadow.mapSize.x !== size) {
            shadow.mapSize.set(size, size);
            if (shadow.map) {
                shadow.map.dispose();
                shadow.map = null;
            }
        }
        shadow.camera.updateProjectionMatrix();
        this.shadowInterval = this.castShadow && size > 0 ? Math.max(1, profile.shadowUpdateInterval || 1) : 0;
    }

    /**
     * Configures spot 0 before the session warm-up (F2: the renderer is created at the
     * login, 01 §6.7): the cookie and the shadow map size are part of every lit program
     * from the first compile, so the sector prewarm does not compile a second variant.
     * @returns {boolean} false without a pool spot
     */
    prepare(ctx = this.ctx) {
        this.ctx = ctx;
        const spot = ctx.lights?.getSpot?.(0) ?? null;
        if (!spot) return false;
        this._configure(spot);
        return true;
    }

    /**
     * providers.flashlight(ctx): the LevelSystem of the current sector, or null when
     * the pool has no spot.
     */
    createSectorSystem(ctx = this.ctx) {
        this.ctx = ctx;
        const spot = ctx.lights?.getSpot?.(0) ?? null;
        if (!spot) {
            this.spot = null;
            this._renderIndicator(false);
            return null;
        }
        this._subscribe();
        this._configure(spot);
        this.spot = spot;
        // Colour against the sector's white point (partial adaptation; uniform only).
        const levelConfig = ctx.level?.config ?? (Number.isInteger(ctx.level?.index) ? ctx.level.index + 1 : null);
        spot.color.setHex(kelvinToHex(FLASHLIGHT.kelvin, flashlightWhiteK(levelConfig)));
        this.bounce = 0;
        this._bounceTarget = 0;
        this.convergeDistance = TARGET_DISTANCE;
        // A new run starts with the flashlight on; later sectors keep the state.
        const index = ctx.level?.index ?? ctx.run?.levelIndex ?? 0;
        if (index === 0) this.setOn(FLASHLIGHT.defaultOn, { fade: false, silent: true });
        this.level = this.on ? 1 : 0;
        this.startupTime = STARTUP_SECONDS;
        this._snap = true;
        this._snapConverge = true;
        this.updatePose(0);
        this._applyIntensity();
        this._renderIndicator(true);
        const controller = this;
        return {
            id: "flashlight",
            order: SYSTEM_ORDER.lighting,
            controller,
            update(dt, t, frame) {
                controller.update(dt, frame);
            },
            setOn(on) {
                return controller.setOn(on);
            },
            dispose() {
                // The state and the spot outlive the sector; nothing to release.
            },
        };
    }

    /** Toggles the flashlight (key action). */
    toggle() {
        return this.setOn(!this.on);
    }

    /**
     * Switches the flashlight on or off.
     * @param {boolean} on
     * @param {{ fade?: boolean, silent?: boolean }} [options] fade = 0.06 s ramp (+ start-up flicker
     *   when switching on); silent = no flashlightToggled event
     * @returns {boolean} the new state (false when no spot is available)
     */
    setOn(on, { fade = true, silent = false } = {}) {
        const next = Boolean(on);
        if (!this.available) {
            this.on = next;
            return false;
        }
        const changed = next !== this.on;
        this.on = next;
        if (!fade) this.level = next ? 1 : 0;
        if (changed && next && fade) this.startupTime = 0;
        if (!fade) this.startupTime = STARTUP_SECONDS;
        this._applyIntensity();
        this._renderIndicator(true);
        if (changed) {
            this.toggles += 1;
            if (!silent) {
                this._payload.on = next;
                this.ctx.bus?.emit(EVENTS.flashlightToggled, this._payload);
            }
        }
        return this.on;
    }

    /** Pose from the game camera (before camera effects): offset now, orientation lagged (04 §5.6). */
    updatePose(dt) {
        const spot = this.spot;
        const camera = this.ctx.camera;
        if (!spot || !camera) return;
        if (this._snap || !(dt > 0)) {
            if (this._snap) this._lag.copy(camera.quaternion);
            this._snap = false;
        } else {
            this._lag.slerp(camera.quaternion, 1 - Math.exp(-FLASHLIGHT.lagRate * dt));
        }
        this._position.copy(this._offset).applyQuaternion(camera.quaternion).add(camera.position);
        spot.position.copy(this._position);
        this._direction.copy(FORWARD).applyQuaternion(this._lag);
        // Toe-in: the cone axis meets the (lagged) view axis at the first surface along the
        // beam, so the hot spot sits on the crosshair instead of beside it on near walls.
        const converge = FLASHLIGHT.converge;
        if (converge) {
            const wanted = Math.min(converge.max, Math.max(converge.min, this.surfaceDistance));
            if (this._snapConverge || !(dt > 0)) this.convergeDistance = wanted;
            else this.convergeDistance += (wanted - this.convergeDistance) * (1 - Math.exp(-converge.rate * dt));
            this._snapConverge = false;
            this._aim.copy(camera.position).addScaledVector(this._direction, this.convergeDistance);
            spot.target.position.copy(this._aim);
        } else {
            spot.target.position.copy(this._position).addScaledVector(this._direction, TARGET_DISTANCE);
        }
    }

    /** Per-frame update: fade, start-up flicker, pose, shadow refresh. */
    update(dt, frame = null) {
        if (!this.spot) return;
        const step = dt > 0 ? dt : 0;
        const target = this.on ? 1 : 0;
        if (this.level !== target) {
            const delta = step / FLASHLIGHT.toggleFade;
            this.level = target > this.level ? Math.min(1, this.level + delta) : Math.max(0, this.level - delta);
        }
        if (this.startupTime < STARTUP_SECONDS) this.startupTime += step;
        this.updatePose(step);
        this._updateNear(step);
        this._applyIntensity();
        this._applyBounce(step);
        this._requestShadow(frame);
    }

    /**
     * Distance to the first surface along the beam (VIS-5): walls, closed doors and low props
     * from collision.raycastCircle (exact hit), else hasLineOfSight at FLASHLIGHT.near.steps
     * refined by bisection between the last free and the first blocked step; the floor from
     * the eye height. Infinity when nothing is nearer than near.range. No allocations.
     *
     * REN-1: also sets `dimDistance`, the distance the near-surface dimming works with. For a
     * door it is the leaf itself (leafDistance), not the collision state: the collision calls
     * a door closed below openness 0.6, whatever the beam really meets. The beam was dimmed
     * while it already shone through the gap of an opening door, and it went to full power
     * while the rising leaf of a hatch still stood in front of the lamp.
     */
    probeNearDistance() {
        const camera = this.ctx.camera;
        const world = this.ctx.level?.world ?? null;
        const collision = world?.collision ?? null;
        this.dimDistance = Infinity;
        if (!camera) return Infinity;
        const near = FLASHLIGHT.near;
        const dir = this._direction;
        const horizontal = Math.hypot(dir.x, dir.z);
        const hooks = near.doorLeaves === false ? null : world?.worldHooks?.doors ?? null;
        const leaves = typeof hooks?.getOpenness === "function" && Array.isArray(world?.doors);
        let floor = Infinity;
        let wall = Infinity;
        let doorHit = false;
        if (dir.y < -0.05) {
            const height = Math.max(0.2, GAME_CONFIG.player.height);
            floor = height / -dir.y;
        }
        if (horizontal > 0.05) {
            const x = camera.position.x;
            const z = camera.position.z;
            const ux = dir.x / horizontal;
            const uz = dir.z / horizontal;
            const steps = near.steps;
            const reach = Math.max(steps[steps.length - 1], FLASHLIGHT.bounce?.range ?? 0);
            const last = typeof collision?.raycastCircle === "function" ? reach : steps[steps.length - 1];
            if (typeof collision?.raycastCircle === "function") {
                // Low props (consoles, crates) count: the 24° cone lights their tops even when
                // the beam's centre passes over them.
                if (collision.raycastCircle(x, z, x + ux * last, z + uz * last, 0.05, this._ray)) {
                    const t = Number.isFinite(this._ray.t) ? Math.min(1, Math.max(0, this._ray.t)) : 1;
                    wall = (t * last) / horizontal;
                    doorHit = this._ray.colliderType === "door";
                }
            } else if (typeof collision?.hasLineOfSight === "function"
                && !collision.hasLineOfSight(x, z, x + ux * last, z + uz * last, 0.05)) {
                let free = 0;
                let blocked = last;
                for (let index = 0; index < steps.length; index += 1) {
                    const step = steps[index];
                    if (!collision.hasLineOfSight(x, z, x + ux * step, z + uz * step, 0.05)) {
                        blocked = step;
                        break;
                    }
                    free = step;
                }
                for (let k = 0; k < (near.bisect ?? 0); k += 1) {
                    const mid = (free + blocked) / 2;
                    if (collision.hasLineOfSight(x, z, x + ux * mid, z + uz * mid, 0.05)) free = mid;
                    else blocked = mid;
                }
                wall = blocked / horizontal;
            }
        }
        // With the leaves known the door hit of the collision is replaced by the leaf itself.
        const leaf = leaves ? this.leafDistance(world.doors, hooks, near.range) : Infinity;
        this.dimDistance = Math.min(floor, leaves && doorHit ? Infinity : wall, leaf);
        return Math.min(floor, wall);
    }

    /**
     * REN-1: distance along the beam to the leaf of a door that stands in it, Infinity when
     * the beam passes (through the gap of a sliding door, under the leaf of a hatch) or meets
     * no door within `reach`. The leaves are where world/doors.js#writeLeaf draws them:
     * sliding doors have two leaves of width / 2 + 0.04 m that move apart by
     * openness × (width / 2 + 0.06); a hatch has one leaf that rises by openness × 0.98 × height.
     * No allocations (≈ 50 doors, every near.probeFrames frames).
     * @param {Array<{id:string, x:number, z:number, width:number, height:number, axis:"x"|"z", kind?:string, variant?:string}>} doors
     * @param {{ getOpenness(id: string): number }} hooks worldHooks.doors
     * @param {number} reach
     * @returns {number}
     */
    leafDistance(doors, hooks, reach) {
        const camera = this.ctx.camera;
        const dir = this._direction;
        const ox = camera.position.x;
        const oy = camera.position.y;
        const oz = camera.position.z;
        let best = Infinity;
        for (let index = 0; index < doors.length; index += 1) {
            const door = doors[index];
            if (door.kind === "open") continue;
            const alongX = door.axis === "x"; // the opening lies along x, the leaves in the plane z = door.z
            const toPlane = alongX ? door.z - oz : door.x - ox;
            const speed = alongX ? dir.z : dir.x;
            if (Math.abs(speed) < 1e-4) continue;
            const t = toPlane / speed; // dir is a unit vector: metres along the beam
            if (!(t > 0) || t >= reach || t >= best) continue;
            const offset = alongX ? ox + dir.x * t - door.x : oz + dir.z * t - door.z;
            const half = (door.width ?? 0) / 2;
            if (Math.abs(offset) > half) continue; // beside the opening: the wall (collision ray)
            const height = door.height ?? 2.2;
            const y = oy + dir.y * t;
            if (y < 0 || y > height) continue; // floor or lintel: not the leaf
            const openness = hooks.getOpenness(door.id);
            if (door.variant === "hatch") {
                if (y < openness * height * 0.98) continue; // under the rising leaf
            } else if (Math.abs(offset) < openness * (half + 0.06) - 0.04) {
                continue; // through the gap between the leaves
            }
            best = t;
        }
        return best;
    }

    _updateNear(dt) {
        const near = FLASHLIGHT.near;
        if (this._nearCountdown <= 0 || !(dt > 0)) {
            this._nearCountdown = near.probeFrames;
            if (this.level > 0) {
                this.surfaceDistance = this.probeNearDistance();
            } else {
                this.surfaceDistance = Infinity;
                this.dimDistance = Infinity;
            }
            this.nearDistance = this.dimDistance < near.range ? this.dimDistance : Infinity;
            const ratio = this.nearDistance / near.range;
            this._nearTarget = ratio >= 1 ? 1 : Math.max(near.min, Math.pow(ratio, FLASHLIGHT.decay ?? 2));
            if (!(dt > 0)) this.nearScale = this._nearTarget;
        }
        this._nearCountdown -= 1;
        if (dt > 0 && this.nearScale !== this._nearTarget) {
            // REN-1: the beam recovers faster than it dims (near.rateUp): when the surface in
            // front goes away (a door opened, the player turned from a wall) the far side must
            // not stay underlit for a quarter of a second.
            const rate = this._nearTarget > this.nearScale ? (near.rateUp ?? near.rate) : near.rate;
            this.nearScale += (this._nearTarget - this.nearScale) * (1 - Math.exp(-rate * dt));
            if (Math.abs(this.nearScale - this._nearTarget) < 1e-3) this.nearScale = this._nearTarget;
        }
    }

    _startupFactor() {
        if (this.startupTime >= STARTUP_SECONDS) return 1;
        return flickerFactor("startup", (this.startupTime / STARTUP_SECONDS) * STARTUP_DURATION);
    }

    _applyIntensity() {
        if (!this.spot) return;
        const exposure = this.ctx.level?.lighting?.exposure;
        this.exposureScale = Number.isFinite(exposure) && exposure > 0
            ? Math.pow(1 / Math.max(0.5, exposure), FLASHLIGHT.exposurePower ?? 0)
            : 1;
        this.spot.intensity = this.baseIntensity * this.exposureScale * this.level * this.nearScale
            * (this.on ? this._startupFactor() : 1);
    }

    /**
     * Bounce fill (FLASHLIGHT.bounce): the pool's hemisphere light carries the light the lit
     * surface throws back. Uniforms only; no light is added or removed.
     */
    _applyBounce(dt) {
        const rule = FLASHLIGHT.bounce;
        const pool = this.ctx.lights;
        if (!rule || !this.spot || typeof pool?.setHemisphere !== "function") return;
        const distance = this.surfaceDistance;
        let target = 0;
        if (this.spot.intensity > 0 && Number.isFinite(distance)) {
            const d = Math.max(rule.minDistance, distance);
            target = Math.min(rule.max, (rule.gain * this.spot.intensity * rule.fluxSr * rule.albedo) / (Math.PI * d * d));
        }
        this._bounceTarget = target;
        if (dt > 0) this.bounce += (target - this.bounce) * (1 - Math.exp(-rule.rate * dt));
        else this.bounce = target;
        if (this.bounce < 1e-4 && target === 0) this.bounce = 0;
        this._sky.copy(this.spot.color);
        this._ground.copy(this.spot.color).multiplyScalar(rule.back);
        pool.setHemisphere(this._sky, this._ground, this.bounce);
        pool.setHemisphereDirection?.(this._direction.x, this._direction.y, this._direction.z);
    }

    _requestShadow(frame) {
        if (!this.shadowInterval || this.level <= 0) return;
        const renderer = this.ctx.renderer;
        if (!renderer?.shadowMap?.enabled) return;
        this._frame += 1;
        const index = Number.isFinite(frame?.frameIndex) ? frame.frameIndex : this._frame;
        if (index % this.shadowInterval !== 0) return;
        this.spot.shadow.needsUpdate = true;
        if (this.ctx.rendering?.markShadowsDirty) this.ctx.rendering.markShadowsDirty();
        else renderer.shadowMap.needsUpdate = true;
    }

    _renderIndicator(available) {
        const { indicator, value } = indicatorElements();
        if (indicator) {
            indicator.classList.toggle("hidden", !available);
            indicator.classList.toggle("is-on", available && this.on);
            indicator.classList.toggle("is-off", available && !this.on);
        }
        if (value) value.textContent = this.on ? "ZAP" : "VYP";
    }

    /** State for the test API (05 §3.8 getVisualProfile().flashlight). */
    state() {
        return {
            available: Boolean(this.spot) && this.available,
            on: this.on,
            castShadow: Boolean(this.spot?.castShadow),
            intensity: this.spot?.intensity ?? 0,
            nearScale: this.nearScale,
            surfaceDistance: Number.isFinite(this.surfaceDistance) ? this.surfaceDistance : null,
            dimDistance: Number.isFinite(this.dimDistance) ? this.dimDistance : null,
            bounce: this.bounce,
        };
    }

    /** Session end: unsubscribes and switches the spot off. */
    dispose() {
        this._subscriptions.splice(0).forEach((off) => off());
        if (this.spot) this.spot.intensity = 0;
        this.ctx.lights?.setHemisphere?.(null, null, 0);
        this.spot = null;
        this._renderIndicator(false);
    }
}

/** Session controller for ctx (visuals-install creates exactly one). */
export function createFlashlightController(ctx, options = {}) {
    return new FlashlightController(ctx, options);
}
