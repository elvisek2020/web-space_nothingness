// [A] Instanced projectiles (01 §4.6 ProjectileRenderer, A3). Every projectile of the
// player is two instances: an unlit core stretched along its velocity (a tracer with a
// motion-blur look) and a camera-facing additive glow. Two InstancedMesh objects stay in
// the scene for the whole session, so shooting creates no object, material, light or
// shader program: 2 draw calls for any number of projectiles, 0 while none flies.
// No lights (decision of the main agent): the HDR core colour and the glow carry the
// look, bloom does the rest. render/install.js loads this module with a dynamic import()
// and hands the factory to player.js.
//
// Hot path (sync/push/end): no allocation. Scratch objects live at module level. The
// instance buffers upload whole (≤ 10 KB a frame): three.js sorts update ranges with a
// new comparator closure per upload, a full bufferSubData allocates nothing.
import * as THREE from "three";
import { FX } from "../config/visuals.js";

export const PROJECTILE_RENDERER_DEFAULTS = Object.freeze({
    capacity: 128,
    // Streak length = speed × streakSeconds (01 §4.6: |v| · 0.03 s), never shorter than the
    // core's diameter nor longer than the path flown so far plus one diameter.
    streakSeconds: 0.03,
    // Core colour × coreIntensity (linear HDR > 1 feeds the bloom; tone mapping keeps it in range).
    coreIntensity: 4.2,
    glowOpacity: 0.82,
});

/**
 * VIS-7: flame tongues. Glow-only looks (coreScale 0, the flamethrower) grow from size[0] at
 * the muzzle to size[1] after `length` metres, stretch along their screen motion and cool
 * from yellow to orange to dark red, instead of piling 0.95 m additive quads into one
 * glowing ball. `onFlame` (render/install.js → Fx.flameTrail) adds the smoke.
 */
export const FLAME_LOOK = Object.freeze({
    length: FX.flame.length,
    size: FX.flame.size,
    stretch: FX.flame.stretch,
    colors: FX.flame.colors,
    // Camera-space offset of the nozzle (right, up) in metres and the distance over which a
    // tongue converges from it onto its real path: the projectiles start at the eye.
    muzzle: FX.flame.muzzle,
    converge: FX.flame.converge,
    // Brightness of the round tongue glow; the fire puffs of Fx.flameTrail carry the look.
    tongue: FX.flame.tongue,
});

/**
 * Tracer looks (round 2 of the realism review): the drawn core is a thin streak whose radius
 * does not follow the collision radius (the pulse rifle's 0.14 m collision sphere drew a
 * 28 cm white ball in front of the barrel). The streak leaves the viewmodel's muzzle
 * (camera-space offset `muzzle`, right / up in metres) and converges onto the projectile's
 * real path within `converge` metres; nothing is drawn before `hideBefore` metres of flight.
 */
export const TRACER_LOOK = Object.freeze({
    muzzle: FX.tracer?.muzzle ?? [0.14, -0.15],
    converge: FX.tracer?.converge ?? 6,
    hideBefore: FX.tracer?.hideBefore ?? 0.5,
});

const Z_AXIS = new THREE.Vector3(0, 0, 1);
const _cameraInverse = new THREE.Quaternion();
const _roll = new THREE.Quaternion();
const _local = new THREE.Vector3();
const _flameColor = new THREE.Color();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _center = new THREE.Vector3();
const _direction = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _orientation = new THREE.Quaternion();
const _cameraQuaternion = new THREE.Quaternion();
const _matrix = new THREE.Matrix4();
const _head = new THREE.Vector3();
const _tail = new THREE.Vector3();
const ZERO_SCALE_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);

function instanced(geometry, material, capacity, name) {
    const mesh = new THREE.InstancedMesh(geometry, material, capacity);
    mesh.name = name;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
}

/**
 * Hides the glow quads from override-material passes (a normal or depth pass renders the
 * scene with an override material, where an additive quad would write depth and darken a
 * rectangle around every projectile). Drawing 0 instances there costs nothing.
 */
function skipOverridePasses(mesh) {
    let saved = 0;
    mesh.onBeforeRender = (renderer, scene) => {
        saved = mesh.count;
        if (scene?.overrideMaterial) mesh.count = 0;
    };
    mesh.onAfterRender = () => {
        mesh.count = saved;
    };
}

export class ProjectileRenderer {
    /**
     * @param {THREE.Scene|THREE.Object3D|null} scene parent of the renderer's group
     * @param {object} [options]
     * @param {number} [options.capacity] instances per mesh (RENDER_BUDGET.projectiles.capacity)
     * @param {THREE.Texture|null} [options.glowTexture] radial glow (visual-utils textures.getRadialSprite("glow"))
     * @param {THREE.Material} [options.coreMaterial] stream D may supply its own (instancing + instanceColor)
     * @param {THREE.Material} [options.glowMaterial]
     * @param {number} [options.streakSeconds]
     * @param {number} [options.coreIntensity]
     * @param {number} [options.glowOpacity]
     * @param {(x: number, y: number, z: number, vx: number, vy: number, vz: number, t: number, size: number) => void} [options.onFlame]
     *   called for every flame tongue drawn with its drawn centre and size (VIS-7: Fx.flameTrail
     *   adds the fire puffs and the smoke)
     */
    constructor(scene, options = {}) {
        const config = { ...PROJECTILE_RENDERER_DEFAULTS, ...options };
        this.capacity = Math.max(1, Math.floor(config.capacity));
        this.streakSeconds = config.streakSeconds;
        this.coreIntensity = config.coreIntensity;
        this.glowOpacity = config.glowOpacity;
        /** @type {Record<string, { core: THREE.Color, glow: THREE.Color, glowSize: number, coreScale: number }>} */
        this.looks = Object.create(null);

        this.group = new THREE.Group();
        this.group.name = "projectile-renderer";
        // Unit sphere of diameter 1, stretched along +Z by the instance matrix.
        this.coreGeometry = new THREE.SphereGeometry(0.5, 16, 10);
        this.glowGeometry = new THREE.PlaneGeometry(1, 1);
        this._ownsCore = !options.coreMaterial;
        this._ownsGlow = !options.glowMaterial;
        this.coreMaterial = options.coreMaterial ?? new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: true });
        this.coreMaterial.name ||= "projectile-core";
        this.glowMaterial = options.glowMaterial ?? new THREE.MeshBasicMaterial({
            color: 0xffffff,
            map: options.glowTexture ?? null,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            toneMapped: false,
            fog: false,
        });
        this.glowMaterial.name ||= "projectile-glow";
        this.cores = instanced(this.coreGeometry, this.coreMaterial, this.capacity, "projectile-cores");
        this.glows = instanced(this.glowGeometry, this.glowMaterial, this.capacity, "projectile-glows");
        skipOverridePasses(this.glows);
        this.group.add(this.cores, this.glows);
        scene?.add(this.group);

        this.count = 0;
        /** Projectiles that did not fit this frame (capacity), for the debug overlay. */
        this.dropped = 0;
        this._camera = null;
        /** VIS-7: (x, y, z, vx, vy, vz, t, size) for every flame tongue drawn (fire puffs, smoke), or null. */
        this.onFlame = options.onFlame ?? null;
        this.flameLook = options.flameLook ?? FLAME_LOOK;
        this.tracerLook = options.tracerLook ?? TRACER_LOOK;
    }

    /**
     * Registers the look of a projectile kind (once, at session start).
     * @param {string} key e.g. the weapon type
     * @param {{ color: number|THREE.Color, glowSize?: number, coreScale?: number,
     *           coreRadius?: number, minStreak?: number, streakSeconds?: number, tracer?: boolean,
     *           coreIntensity?: number, glowOpacity?: number }} look
     *   coreRadius (m) = drawn radius independent of the collision radius; tracer = the streak
     *   leaves the muzzle and converges onto the path (TRACER_LOOK)
     */
    setLook(key, {
        color, glowSize = 0.48, coreScale = 1, coreRadius = null, minStreak = 0, streakSeconds = this.streakSeconds,
        tracer = false, coreIntensity = this.coreIntensity, glowOpacity = this.glowOpacity,
    }) {
        // coreScale 0 = glow only (the core instance gets a zero scale and draws no pixel).
        const base = new THREE.Color(color);
        this.looks[key] = {
            core: base.clone().multiplyScalar(coreIntensity),
            glow: base.clone().multiplyScalar(glowOpacity),
            glowSize,
            coreScale,
            coreRadius: Number.isFinite(coreRadius) && coreRadius > 0 ? coreRadius : null,
            minStreak,
            streakSeconds,
            tracer: Boolean(tracer),
            glowOpacity,
            flame: coreScale === 0,
        };
        return this.looks[key];
    }

    /** Starts a frame: the camera orients the glows. */
    begin(camera) {
        this.count = 0;
        this.dropped = 0;
        this._camera = camera ?? null;
        if (camera) camera.getWorldQuaternion(_cameraQuaternion);
        else _cameraQuaternion.identity();
        _cameraInverse.copy(_cameraQuaternion).invert();
        _right.set(1, 0, 0).applyQuaternion(_cameraQuaternion);
        _up.set(0, 1, 0).applyQuaternion(_cameraQuaternion);
    }

    /**
     * Adds one projectile to the frame.
     * @param {{x:number,y:number,z:number}} position head of the projectile
     * @param {{x:number,y:number,z:number}} velocity m/s
     * @param {number} radius core radius (m)
     * @param {number} travelled path flown so far (m); Infinity = full streak
     * @param {string} lookKey key given to setLook()
     * @returns {boolean} false when the frame is full or the look is unknown
     */
    push(position, velocity, radius, travelled, lookKey) {
        const look = this.looks[lookKey];
        if (!look) return false;
        if (this.count >= this.capacity) {
            this.dropped += 1;
            return false;
        }
        const index = this.count;
        const flown = travelled ?? Infinity;
        const tracer = look.tracer && !look.flame ? this.tracerLook : null;
        if (tracer && flown <= tracer.hideBefore) {
            // Not out of the barrel yet: nothing to draw (no disc in front of the muzzle).
            return true;
        }
        const diameter = look.coreRadius !== null ? 2 * look.coreRadius * (look.coreScale > 0 ? 1 : 0) : 2 * radius * look.coreScale;
        const speed = Math.sqrt(velocity.x * velocity.x + velocity.y * velocity.y + velocity.z * velocity.z);
        const wanted = Math.max(speed * look.streakSeconds, look.minStreak);
        const visible = tracer ? flown - tracer.hideBefore : flown;
        const streak = Math.max(diameter, Math.min(wanted, visible + diameter));
        if (speed > 1e-6) {
            _direction.set(velocity.x / speed, velocity.y / speed, velocity.z / speed);
        } else {
            _direction.set(0, 0, 1);
        }
        if (tracer && Number.isFinite(flown)) {
            // Head and tail leave the muzzle and converge onto the real path.
            const muzzle = tracer.muzzle;
            let k = Math.max(0, 1 - flown / tracer.converge);
            let share = k * k;
            _head.set(
                position.x + (_right.x * muzzle[0] + _up.x * muzzle[1]) * share,
                position.y + (_right.y * muzzle[0] + _up.y * muzzle[1]) * share,
                position.z + (_right.z * muzzle[0] + _up.z * muzzle[1]) * share,
            );
            const behind = Math.max(0, streak - diameter);
            k = Math.max(0, 1 - Math.max(0, flown - behind) / tracer.converge);
            share = k * k;
            _tail.set(
                position.x - _direction.x * behind + (_right.x * muzzle[0] + _up.x * muzzle[1]) * share,
                position.y - _direction.y * behind + (_right.y * muzzle[0] + _up.y * muzzle[1]) * share,
                position.z - _direction.z * behind + (_right.z * muzzle[0] + _up.z * muzzle[1]) * share,
            );
            _direction.subVectors(_head, _tail);
            const length = _direction.length();
            if (length > 1e-6) _direction.multiplyScalar(1 / length);
            else _direction.set(0, 0, 1);
            _orientation.setFromUnitVectors(Z_AXIS, _direction);
            _center.addVectors(_head, _tail).multiplyScalar(0.5);
            _scale.set(diameter, diameter, length + diameter);
            _matrix.compose(_center, _orientation, _scale);
            this.cores.setMatrixAt(index, _matrix);
            this.cores.setColorAt(index, look.core);
            _center.copy(_head);
        } else {
            _orientation.setFromUnitVectors(Z_AXIS, _direction);
            // The head stays at the position; the tail trails behind it.
            const back = streak / 2 - diameter / 2;
            _center.set(position.x - _direction.x * back, position.y - _direction.y * back, position.z - _direction.z * back);
            _scale.set(diameter, diameter, streak);
            _matrix.compose(_center, _orientation, _scale);
            this.cores.setMatrixAt(index, _matrix);
            this.cores.setColorAt(index, look.core);
            _center.set(position.x, position.y, position.z);
        }

        if (look.flame) {
            this._flameGlow(index, look, position, velocity, speed, travelled);
        } else if (look.glowSize > 0) {
            _scale.set(look.glowSize, look.glowSize, 1);
            _matrix.compose(_center, _cameraQuaternion, _scale);
            this.glows.setMatrixAt(index, _matrix);
            this.glows.setColorAt(index, look.glow);
        } else {
            this.glows.setMatrixAt(index, ZERO_SCALE_MATRIX);
            this.glows.setColorAt(index, look.glow);
        }
        this.count += 1;
        return true;
    }

    /** Flame tongue of one glow-only projectile (VIS-7). No allocation. */
    _flameGlow(index, look, position, velocity, speed, travelled) {
        const flame = this.flameLook;
        const t = Math.min(1, Math.max(0, (Number.isFinite(travelled) ? travelled : flame.length) / flame.length));
        const size = flame.size[0] + (flame.size[1] - flame.size[0]) * t;
        // Roll the camera-facing quad so its x axis follows the projected velocity.
        let stretch = 1;
        _roll.identity();
        if (speed > 1e-6) {
            _local.set(velocity.x, velocity.y, velocity.z).applyQuaternion(_cameraInverse);
            const planar = Math.hypot(_local.x, _local.y);
            if (planar > 1e-4) {
                _roll.setFromAxisAngle(Z_AXIS, Math.atan2(_local.y, _local.x));
                stretch = 1 + (flame.stretch - 1) * Math.min(1, planar / speed);
            }
        }
        _orientation.copy(_cameraQuaternion).multiply(_roll);
        _scale.set(size * stretch, size, 1);
        // The stream leaves the nozzle and converges onto the projectile's path.
        const muzzle = flame.muzzle;
        if (muzzle && flame.converge > 0 && Number.isFinite(travelled)) {
            const k = Math.max(0, 1 - travelled / flame.converge);
            const share = k * k;
            _center.set(
                position.x + (_right.x * muzzle[0] + _up.x * muzzle[1]) * share,
                position.y + (_right.y * muzzle[0] + _up.y * muzzle[1]) * share,
                position.z + (_right.z * muzzle[0] + _up.z * muzzle[1]) * share,
            );
        } else {
            _center.set(position.x, position.y, position.z);
        }
        _matrix.compose(_center, _orientation, _scale);
        this.glows.setMatrixAt(index, _matrix);
        const [a, b, c] = flame.colors;
        const u = t < 0.5 ? t * 2 : (t - 0.5) * 2;
        const from = t < 0.5 ? a : b;
        const to = t < 0.5 ? b : c;
        const gain = look.glowOpacity * (flame.tongue ?? 1);
        _flameColor.setRGB(
            (from[0] + (to[0] - from[0]) * u) * gain,
            (from[1] + (to[1] - from[1]) * u) * gain,
            (from[2] + (to[2] - from[2]) * u) * gain,
        );
        this.glows.setColorAt(index, _flameColor);
        this.onFlame?.(_center.x, _center.y, _center.z, velocity.x, velocity.y, velocity.z, t, size);
    }

    /** Ends the frame: instance counts, visibility and the uploads (only while something flies). */
    end() {
        const count = this.count;
        const { cores, glows } = this;
        const wasVisible = cores.visible;
        cores.count = count;
        glows.count = count;
        cores.visible = count > 0;
        glows.visible = count > 0;
        if (count > 0 || wasVisible) {
            cores.instanceMatrix.needsUpdate = true;
            cores.instanceColor.needsUpdate = true;
            glows.instanceMatrix.needsUpdate = true;
            glows.instanceColor.needsUpdate = true;
        }
    }

    /**
     * The player's projectiles (records with mesh.position, velocity, radius, weapon,
     * travelled, dead) as one frame. Dead records are skipped.
     * @param {object[]} projectiles
     * @param {THREE.Camera} camera
     */
    sync(projectiles, camera) {
        this.begin(camera);
        for (let index = 0; index < projectiles.length; index += 1) {
            const projectile = projectiles[index];
            if (projectile.dead) continue;
            this.push(projectile.mesh.position, projectile.velocity, projectile.radius, projectile.travelled, projectile.weapon);
        }
        this.end();
    }

    /** No projectile on screen. */
    clear() {
        this.begin(this._camera);
        this.end();
    }

    /**
     * Prewarm specimen (01 §4.3, 05 §4.6): InstancedMesh objects with count ≥ 1 sharing
     * geometry and materials (same instanceColor attribute, so the same programs).
     * @returns {THREE.Group}
     */
    createWarmupSpecimen() {
        const group = new THREE.Group();
        group.name = "projectile-renderer-specimen";
        [[this.coreGeometry, this.coreMaterial], [this.glowGeometry, this.glowMaterial]].forEach(([geometry, material], index) => {
            const mesh = new THREE.InstancedMesh(geometry, material, 1);
            mesh.name = `${material.name}-specimen`;
            mesh.setMatrixAt(0, _matrix.makeScale(0.3, 0.3, 0.6));
            mesh.setColorAt(0, this.looks[Object.keys(this.looks)[0]]?.core ?? new THREE.Color(1, 1, 1));
            mesh.position.x = index * 0.4;
            mesh.frustumCulled = false;
            group.add(mesh);
        });
        return group;
    }

    /** Removes the meshes from the scene and frees what the renderer created. */
    dispose() {
        this.group.removeFromParent();
        this.coreGeometry.dispose();
        this.glowGeometry.dispose();
        if (this._ownsCore) this.coreMaterial.dispose();
        if (this._ownsGlow) this.glowMaterial.dispose();
        this.cores.dispose();
        this.glows.dispose();
    }
}
