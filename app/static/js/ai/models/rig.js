// [C] Creature rig (doc 03, 13.3–13.5): a skeleton of THREE.Bone in a flat array,
// 1–3 SkinnedMesh sharing one Skeleton, IK legs driven by the GaitController
// (feet planted in the world, no sliding), spring chains for tails, head look,
// breathing, twitches, additive attack poses, hit flinches and a ragdoll-lite death.
//
// Conventions: model space = metres, +Y up, ground at y = 0 under the body centre,
// head on +Z (doc 03 13.3: `forward: '+Z'`, regression-tested in enemy-rig.test.js).
// Bones have identity rotations in the bind pose, so a bone's bind frame is the model
// frame and every boneInverse is a pure translation (shared by all instances).
//
// Hierarchy of one creature:
//   root (= agent.group: position, rotation.y = heading)
//     surfaceRoot (= group.userData.model: rotation.z = π on the ceiling, legacy crouch scale)
//       bodyRoot (height above the contact plane, lean, flinch, attack lunge)
//         bone 0 … n (skeleton), SkinnedMesh shell / glow / extra
import * as THREE from "three";
import { ANIM } from "../behavior-defaults.js";
import { clamp, smoothstep, wrapAngle } from "../math.js";
import {
    BodyLean,
    breathPeriod,
    breathScale,
    cheapLegAngle,
    createTwoBoneResult,
    CriticalSpring,
    GaitController,
    HeadLook,
    solveTwoBoneFor,
    createAimInput,
    createGaitInput,
    SpineChain,
    TwitchTrack,
} from "../procedural-anim.js";
import { mergeSkinned, tintColors, vertexCount } from "./geometry-kit.js";

/** Mesh slots of a creature: chitin, emissive parts, and plate or acid sac. */
export const RIG_SLOTS = Object.freeze(["shell", "glow", "extra"]);
export const RIG_MODE = Object.freeze({ FLOOR: 0, CEILING: 1, AIR: 2 });

const IDENTITY = new THREE.Matrix4();
const LOD_DETAIL = Object.freeze([1, 0.55, 0.3]);

// ------------------------------------------------------------------ builder

/**
 * Collects bones (absolute model-space positions), skinned parts, legs, chains,
 * hit spheres and poses of one creature model; the creature modules call it.
 */
export class RigBuilder {
    constructor(name, { scale = 1, detail = 1 } = {}) {
        this.name = name;
        this.s = scale;
        this.detail = detail;
        this.bones = [];
        this.byName = new Map();
        this.parts = { shell: [], glow: [], extra: [] };
        this.legs = [];
        this.chains = [];
        this.neck = [];
        this.head = -1;
        this.body = -1;
        this.mandibles = [];
        this.breathers = [];
        this.inflaters = [];
        this.fans = [];
        this.poses = [];
        this.spheres = [];
        this.extraKind = null;
        this.gait = null;
        this.lunge = 0.12;
        /**
         * Pattern tint of the shell parts (neutral by default). The hue of the type colour is
         * corrected once per template: createRigTemplate({ shellTint }) (VIS-3, catalog.js).
         */
        this.tint = [1, 1, 1];
        this.deathCurl = 0.45; // lying body centre = baseHeight × (1 − deathCurl)
    }

    /** Radial/ring count scaled by the LOD detail (never below `min`). */
    seg(n, min = 3) {
        return Math.max(min, Math.round(n * this.detail));
    }

    /** Point scaled by the model scale. */
    p(x, y, z) {
        return [x * this.s, y * this.s, z * this.s];
    }

    bone(name, parent, abs) {
        const parentIndex = typeof parent === "string" ? this.byName.get(parent) : parent;
        const index = this.bones.length;
        this.bones.push({ name, parent: parentIndex ?? -1, abs: [abs[0], abs[1], abs[2]] });
        this.byName.set(name, index);
        return index;
    }

    index(name) {
        const index = typeof name === "number" ? name : this.byName.get(name);
        if (index === undefined) throw new Error(`rig ${this.name}: unknown bone ${name}`);
        return index;
    }

    /** Skinned part: rigid on `bone`, or weightsFn(x, y, z, out = [i0, i1, w0, w1]) for smooth chains. */
    add(slot, geometry, bone, weightsFn = null) {
        this.parts[slot].push({ geometry, bone: this.index(bone), weightsFn });
        return geometry;
    }

    /**
     * IK leg: femur bone at `hip`, tibia at `knee`, optional metatarsus at `ankle`;
     * the foot (toe) rests at `foot` on the ground. pole = knee bend direction.
     */
    leg({ femur, tibia, meta = null, hip, knee, ankle = null, foot, pole, group = 0, phase = 0, side = 1 }) {
        this.legs.push({
            femur: this.index(femur),
            tibia: this.index(tibia),
            meta: meta === null ? -1 : this.index(meta),
            hip,
            knee,
            ankle,
            foot,
            pole,
            group,
            phase,
            side,
        });
    }

    /** Spring chain (tail, abdomen): yaw lags behind the body turn (SpineChain). */
    /** speedWave (C3, eel): the wave grows with the speed and its period shrinks (lateral undulation). */
    chain(bones, { k = ANIM.tailK, wave = ANIM.tailWaveAmplitude, period = ANIM.tailWavePeriod, gain = 1, droop = 0, speedWave = false, lag } = {}) {
        this.chains.push({ bones: bones.map((bone) => this.index(bone)), k, wave, period, gain, droop, speedWave, lag });
    }

    /** Hit sphere on a bone (centre in model space, doc 03, 11). */
    sphere(name, bone, center, radius) {
        this.spheres.push({ name, bone: this.index(bone), center, radius });
    }

    /** Additive attack pose: Euler offsets [x, y, z] at full windup (crouch) and full strike. */
    pose(bone, windup, strike) {
        this.poses.push({ bone: this.index(bone), windup, strike });
    }
}

// ------------------------------------------------------------------ template

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();

function sub(a, b) {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dist(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function axis(from, to) {
    return new THREE.Vector3(to[0] - from[0], to[1] - from[1], to[2] - from[2]).normalize();
}

/**
 * Builds a RigTemplate: define(builder, { lod, elite }) is the creature module.
 * The skeleton, legs and spheres come from LOD 0; other LODs only reuse the geometry
 * of define() with a smaller detail (same bones, same skin indices).
 */
export function createRigTemplate(key, define, { scale = 1, elite = false, shellTint = null } = {}) {
    const builder = new RigBuilder(key, { scale, detail: LOD_DETAIL[0] });
    define(builder, { lod: 0, elite });
    const bones = builder.bones.map((bone) => {
        const parentAbs = bone.parent >= 0 ? builder.bones[bone.parent].abs : [0, 0, 0];
        return { name: bone.name, parent: bone.parent, abs: bone.abs, local: sub(bone.abs, parentAbs) };
    });
    // Identity bind rotations: boneInverse = translation(−abs).
    const boneInverses = bones.map((bone) => new THREE.Matrix4().makeTranslation(-bone.abs[0], -bone.abs[1], -bone.abs[2]));
    const body = builder.body >= 0 ? builder.body : 0;
    const bodyAbs = bones[body].abs;
    const legs = builder.legs.map((leg) => {
        const target = leg.ankle ?? leg.foot;
        const L1 = dist(leg.hip, leg.knee);
        const L2 = dist(leg.knee, target);
        const L3 = leg.ankle ? dist(leg.ankle, leg.foot) : 0;
        const pole = new THREE.Vector3(leg.pole[0], leg.pole[1], leg.pole[2]).normalize();
        return {
            femur: leg.femur,
            tibia: leg.tibia,
            meta: leg.meta,
            hip: sub(leg.hip, bodyAbs),
            restLocal: sub(leg.foot, bodyAbs),
            rest: [leg.foot[0], leg.foot[1], leg.foot[2]],
            metaOffset: leg.ankle ? sub(leg.ankle, leg.foot) : null,
            L1,
            L2,
            L3,
            femurAxis: axis(leg.hip, leg.knee),
            tibiaAxis: axis(leg.knee, target),
            metaAxis: leg.ankle ? axis(leg.ankle, leg.foot) : null,
            pole: { x: pole.x, y: pole.y, z: pole.z },
            group: leg.group,
            phase: leg.phase,
            side: leg.side,
            reach: L1 + L2,
        };
    });
    let radius = 0;
    let minY = Infinity;
    let maxY = -Infinity;
    builder.parts.shell.concat(builder.parts.glow, builder.parts.extra).forEach(({ geometry }) => {
        const position = geometry.attributes.position;
        for (let i = 0; i < position.count; i += 1) {
            const y = position.getY(i);
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    });
    const centerY = Number.isFinite(minY) ? (minY + maxY) / 2 : bodyAbs[1];
    builder.parts.shell.concat(builder.parts.glow, builder.parts.extra).forEach(({ geometry }) => {
        const position = geometry.attributes.position;
        for (let i = 0; i < position.count; i += 1) {
            const r = Math.hypot(position.getX(i), position.getY(i) - centerY, position.getZ(i));
            if (r > radius) radius = r;
        }
    });
    const template = {
        key,
        scale,
        elite,
        define,
        bones,
        boneInverses,
        body,
        bodyAbs,
        baseHeight: bodyAbs[1],
        head: builder.head,
        headAbs: builder.head >= 0 ? bones[builder.head].abs : bodyAbs,
        neck: builder.neck.slice(),
        legs,
        chains: builder.chains,
        mandibles: builder.mandibles,
        breathers: builder.breathers,
        inflaters: builder.inflaters,
        fans: builder.fans,
        poses: builder.poses,
        spheres: builder.spheres,
        extraKind: builder.extraKind,
        gait: builder.gait,
        lunge: builder.lunge,
        lieHeight: bodyAbs[1] * (1 - builder.deathCurl),
        boundingRadius: radius,
        // Manual bounding sphere (doc 03, 13.3): limbs leave the bind pose, × 1.3.
        boundingSphere: new THREE.Sphere(new THREE.Vector3(0, centerY, 0), radius * 1.3),
        // VIS-3: multiplier of the shell's vertex colours (geometry-kit counterTint of the type colour)
        shellTint,
        geometries: [null, null, null],
        vertices: [0, 0, 0],
    };
    template.geometries[0] = mergeSlots(builder, shellTint);
    template.vertices[0] = countVertices(template.geometries[0]);
    return template;
}

function mergeSlots(builder, shellTint = null) {
    const out = {};
    RIG_SLOTS.forEach((slot) => {
        const parts = builder.parts[slot];
        if (!parts.length) {
            out[slot] = null;
            return;
        }
        const geometry = mergeSkinned(parts);
        // only the shell uses the material with the type colour (glow and extra have their own)
        if (slot === "shell" && shellTint) tintColors(geometry, shellTint);
        geometry.userData.sharedVisual = true;
        geometry.name = `${builder.name}:${slot}`;
        out[slot] = geometry;
    });
    return out;
}

function countVertices(set) {
    return RIG_SLOTS.reduce((sum, slot) => sum + vertexCount(set[slot]), 0);
}

/** Geometry of LOD `lod` (0–2), built lazily with the same skeleton. */
export function templateGeometry(template, lod = 0) {
    const level = clamp(lod | 0, 0, 2);
    if (!template.geometries[level]) {
        const builder = new RigBuilder(`${template.key}-lod${level}`, { scale: template.scale, detail: LOD_DETAIL[level] });
        template.define(builder, { lod: level, elite: template.elite });
        template.geometries[level] = mergeSlots(builder, template.shellTint);
        template.vertices[level] = countVertices(template.geometries[level]);
    }
    return template.geometries[level];
}

/** Draw calls of one instance (non-empty slots). */
export function templateDrawCalls(template) {
    const set = template.geometries[0];
    return RIG_SLOTS.reduce((sum, slot) => sum + (set[slot] ? 1 : 0), 0);
}

const _ik = createTwoBoneResult();
const _hip = { x: 0, y: 0, z: 0 };
const _target = { x: 0, y: 0, z: 0 };
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();

// ------------------------------------------------------------------ runtime rig

const _inv = new THREE.Matrix4();
const _foot = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _euler = new THREE.Euler();
const _qa = new THREE.Quaternion();
const _sphere = new THREE.Vector3();

function setBoneEuler(bone, x, y, z) {
    _euler.set(x, y, z, "XYZ");
    bone.quaternion.setFromEuler(_euler);
}

// PERF-4: the per-frame rig code writes the angles into _bone and calls applyBone(bone):
// three numbers handed to a function V8 does not inline are boxed into HeapNumbers.
const _bone = { x: 0, y: 0, z: 0 };

function applyBone(bone) {
    _euler.set(_bone.x, _bone.y, _bone.z, "XYZ");
    bone.quaternion.setFromEuler(_euler);
}

/**
 * Input of Rig.update (one reusable object per manager): contact planes, airborne flag,
 * look target or scan yaw, breathing mode and the additive pose weights.
 */
export function createRigDrive() {
    return {
        floorY: 0,
        ceilingY: 6.85,
        airborne: false,
        lookValid: false,
        lookX: 0,
        lookY: 0,
        lookZ: 0,
        scanYaw: 0,
        breath: "calm",
        crouch: 0,
        strike: 0,
        charged: false,
        full: true,
    };
}

export class Rig {
    /**
     * @param {object} template createRigTemplate()
     * @param {object} materials creature material set (shell, glow, glowCharged, hit, burnt, plate?, sac?)
     * @param {object} [options] { lod, quality, rng (function or { next() }) }
     */
    constructor(template, materials, options = {}) {
        this.template = template;
        this.materials = materials;
        this.quality = options.quality ?? "high";
        this.lod = clamp(options.lod ?? 0, 0, 2);
        this.root = new THREE.Group();
        this.root.name = template.key;
        this.surfaceRoot = new THREE.Group();
        this.surfaceRoot.name = `${template.key}-model`;
        this.bodyRoot = new THREE.Group();
        this.root.add(this.surfaceRoot);
        this.surfaceRoot.add(this.bodyRoot);
        this.root.userData.model = this.surfaceRoot;
        this.root.userData.rig = this;

        this.bones = template.bones.map((def) => {
            const bone = new THREE.Bone();
            bone.name = def.name;
            bone.position.set(def.local[0], def.local[1], def.local[2]);
            return bone;
        });
        template.bones.forEach((def, i) => {
            if (def.parent >= 0) this.bones[def.parent].add(this.bones[i]);
            else this.bodyRoot.add(this.bones[i]);
        });
        this.skeleton = new THREE.Skeleton(this.bones, template.boneInverses);

        const set = templateGeometry(template, this.lod);
        this.meshes = [];
        this.shellMesh = this._mesh(set.shell, materials.shell, "shell");
        this.glowMesh = this._mesh(set.glow, materials.glow ?? materials.eye, "glow");
        const extraMaterial = template.extraKind ? materials[template.extraKind] ?? materials.shell : null;
        this.extraMesh = this._mesh(set.extra, extraMaterial, "extra");
        if (this.shellMesh) this.shellMesh.userData.primaryShell = true;

        // animation state
        const gaitDef = template.gait;
        this.gait = gaitDef && template.legs.length
            ? new GaitController(template.legs.map((leg) => ({ rest: leg.rest, phase: leg.phase, group: leg.group })), gaitDef, { runSpeed: options.runSpeed ?? 4 })
            : null;
        this.lean = new BodyLean();
        this.offset = new CriticalSpring(-template.baseHeight);
        this.head = template.head >= 0 ? new HeadLook() : null;
        // PERF-4: reused inputs of gait.updateFrom / head.aimAtFrom
        this._gaitIn = createGaitInput();
        this._aimIn = createAimInput();
        this.chains = template.chains.map((chain) => ({
            def: chain,
            spring: new SpineChain(chain.bones.length, { k: chain.k, waveAmplitude: chain.wave, wavePeriod: chain.period, waveLag: chain.lag }),
        }));
        const rng = options.rng ?? null;
        this.twitch = rng && template.mandibles.length ? new TwitchTrack(rng) : null;
        this.time = (options.phase ?? 0) * 3;
        this.mode = -1;
        this.prevX = 0;
        this.prevZ = 0;
        this.prevHeading = 0;
        this.unwrapped = 0;
        this.vx = 0;
        this.vz = 0;
        this.speed = 0;
        this.yawRate = 0;
        this.accel = 0;
        this.fresh = true;
        this.cheapPhase = 0;
        this.flinchT = 1;
        this.flinchSide = 0;
        this.state = { hit: false, burning: false, charged: false };
        this.chargeLevel = 0;
        this.footLocal = new Float64Array(3 * template.legs.length);
        template.legs.forEach((leg, i) => {
            this.footLocal[3 * i] = leg.restLocal[0];
            this.footLocal[3 * i + 1] = leg.restLocal[1];
            this.footLocal[3 * i + 2] = leg.restLocal[2];
        });
        // Pose offsets multiply onto bones another driver sets every frame; others are absolute.
        const driven = new Set([template.head, ...template.neck]);
        template.chains.forEach((chain) => chain.bones.forEach((bone) => driven.add(bone)));
        template.mandibles.forEach((mandible) => driven.add(mandible.bone));
        template.fans.forEach((fan) => driven.add(fan.bone));
        this.additivePose = template.poses.map((pose) => driven.has(pose.bone));
        this.dead = false;
        this.settled = false;
        this.dissolve = 0;
        this.hitSpheres = template.spheres.map((sphere) => ({
            name: sphere.name,
            x: 0,
            y: 0,
            z: 0,
            r: sphere.radius,
            cx: sphere.center[0],
            cy: sphere.center[1],
            cz: sphere.center[2],
        }));
        this.stamp = 0;
        this.shadow = false;
    }

    _mesh(geometry, material, slot) {
        if (!geometry || !material) return null;
        const mesh = new THREE.SkinnedMesh(geometry, material);
        mesh.name = `${this.template.key}:${slot}`;
        mesh.bind(this.skeleton, IDENTITY);
        mesh.boundingSphere = this.template.boundingSphere;
        mesh.userData.rigSlot = slot;
        this.bodyRoot.add(mesh);
        this.meshes.push(mesh);
        return mesh;
    }

    get drawCalls() {
        return this.meshes.length;
    }

    get vertexCount() {
        return this.meshes.reduce((sum, mesh) => sum + vertexCount(mesh.geometry), 0);
    }

    /** Geometry LOD (same skeleton, same skin indices). */
    setLod(level) {
        const lod = clamp(level | 0, 0, 2);
        if (lod === this.lod) return;
        this.lod = lod;
        const set = templateGeometry(this.template, lod);
        if (this.shellMesh) this.shellMesh.geometry = set.shell;
        if (this.glowMesh) this.glowMesh.geometry = set.glow;
        if (this.extraMesh) this.extraMesh.geometry = set.extra;
    }

    /** Shadow only from the main mesh, only on high and only at T0 (doc 03, 13.3). */
    setShadow(on) {
        const value = Boolean(on) && this.quality === "high";
        if (value === this.shadow) return;
        this.shadow = value;
        if (this.shellMesh) this.shellMesh.castShadow = value;
    }

    /**
     * Material state (doc 03, 13.2): a swap between shared variants, never a property
     * change. Priority hit > burnt > shell and glowCharged > glow.
     */
    setState(hit, burning, charged) {
        const state = this.state;
        if (state.hit === hit && state.burning === burning && state.charged === charged) return;
        state.hit = hit;
        state.burning = burning;
        state.charged = charged;
        const m = this.materials;
        if (this.shellMesh) this.shellMesh.material = hit ? m.hit ?? m.shell : burning ? m.burnt ?? m.shell : m.shell;
        if (this.glowMesh) this.glowMesh.material = charged ? m.glowCharged ?? m.glow : m.glow;
    }

    /** Puts the feet on their rest points under the current root pose (spawn, teleport). */
    reset(drive) {
        this.fresh = true;
        this.mode = -1;
        this._motion(1 / 60);
        this._surface(drive, 1 / 60, true);
        this.offset.reset(this.offset.target ?? this.offset.value);
    }

    /** Hit reaction (doc 03, 11): bend away from the hit for 0.08 s, back in 0.3 s. */
    flinch(dirX, dirZ) {
        const heading = this.root.rotation.y;
        // side of the hit in body space (+1 = from the creature's left side)
        const side = Math.cos(heading) * dirX - Math.sin(heading) * dirZ;
        this.flinchSide = side >= 0 ? 1 : -1;
        this.flinchT = 0;
    }

    _motion(dt) {
        const p = this.root.position;
        const heading = this.root.rotation.y;
        if (this.fresh) {
            this.prevX = p.x;
            this.prevZ = p.z;
            this.prevHeading = heading;
            this.vx = 0;
            this.vz = 0;
            this.yawRate = 0;
            this.accel = 0;
            this.speed = 0;
            this.fresh = false;
            this.mode = -1; // re-plant the feet (spawn, teleport, back on screen)
            return;
        }
        const inv = 1 / Math.max(1e-4, dt);
        const k = 1 - Math.exp(-dt / 0.06);
        const rvx = (p.x - this.prevX) * inv;
        const rvz = (p.z - this.prevZ) * inv;
        // A teleport (rescue, spawn move) is not a velocity.
        const jump = Math.abs(rvx) + Math.abs(rvz) > 40;
        this.vx += ((jump ? 0 : rvx) - this.vx) * k;
        this.vz += ((jump ? 0 : rvz) - this.vz) * k;
        const dh = wrapAngle(heading - this.prevHeading);
        this.unwrapped += dh;
        this.yawRate += (dh * inv - this.yawRate) * k;
        const speed = Math.sqrt(this.vx * this.vx + this.vz * this.vz);
        const forward = (Math.sin(heading) * this.vx + Math.cos(heading) * this.vz) >= 0 ? 1 : -1;
        this.accel += (((speed - this.speed) * inv) * forward - this.accel) * k;
        this.speed = speed;
        this.prevX = p.x;
        this.prevZ = p.z;
        this.prevHeading = heading;
        if (jump && this.gait) this.mode = -1; // re-plant the feet after a teleport
    }

    _surface(drive, dt, snap = false) {
        const c = Math.cos(this.surfaceRoot.rotation.z);
        const mode = drive.airborne ? RIG_MODE.AIR : c > 0.75 ? RIG_MODE.FLOOR : c < -0.75 ? RIG_MODE.CEILING : RIG_MODE.AIR;
        const planeY = mode === RIG_MODE.CEILING ? drive.ceilingY : drive.floorY;
        const y = this.root.position.y;
        const target = mode === RIG_MODE.AIR ? -this.template.baseHeight : (planeY - y) * c;
        this.offset.target = target;
        if (mode !== this.mode) {
            this.mode = mode;
            if (this.gait && mode !== RIG_MODE.AIR) {
                const normal = mode === RIG_MODE.CEILING ? -1 : 1;
                // On the ceiling the model is mirrored in x (rotation.z = π).
                this.template.legs.forEach((leg, i) => {
                    this.gait.restX[i] = leg.rest[0] * normal;
                });
                const p = this.root.position;
                this.gait.reset(p.x, p.z, this.root.rotation.y, planeY, normal);
            }
        }
        if (snap) this.offset.reset(target);
        else this.offset.step(target, mode === RIG_MODE.AIR ? 9 : 16, dt);
        return planeY;
    }

    /**
     * Advances the rig by dt. drive = createRigDrive() filled by the manager. With
     * drive.full false (T2) the legs run the cheap sine cycle without IK.
     */
    update(dt, drive) {
        if (!(dt > 0)) return;
        if (this.dead) {
            this._updateDeath(dt);
            return;
        }
        const t = this.template;
        this.time += dt;
        this.stamp += 1;
        this._motion(dt);
        const planeY = this._surface(drive, dt);
        const mode = this.mode;
        const root = this.root;
        const p = root.position;
        const heading = root.rotation.y;

        // charge (glow, throat sac, fan) eases in and out
        const chargeTarget = this.state.charged || drive.charged ? 1 : 0;
        this.chargeLevel += (chargeTarget - this.chargeLevel) * (1 - Math.exp(-dt * 10));
        this.flinchT += dt;
        const flinch = this.flinchT < 0.08 ? this.flinchT / 0.08 : Math.max(0, 1 - (this.flinchT - 0.08) / 0.3);
        const flinchAmount = flinch * this.flinchSide;

        // body: height over the contact plane, lean, crouch, lunge
        let gaitLift = 0;
        if (this.gait && mode !== RIG_MODE.AIR) {
            if (drive.full) {
                const gaitIn = this._gaitIn;
                gaitIn.dt = dt;
                gaitIn.x = p.x;
                gaitIn.z = p.z;
                gaitIn.heading = heading;
                gaitIn.vx = this.vx;
                gaitIn.vz = this.vz;
                gaitIn.yawRate = this.yawRate;
                gaitIn.planeY = planeY;
                gaitIn.normalY = mode === RIG_MODE.CEILING ? -1 : 1;
                this.gait.updateFrom(gaitIn);
                gaitLift = this.gait.heightOffset();
            } else {
                const stride = t.gait.strideLen * (1 + t.gait.strideScale * 0.5);
                this.cheapPhase = (this.cheapPhase + (dt * (this.speed + Math.abs(this.yawRate) * 0.5)) / stride) % 1;
            }
        }
        this.lean.update(dt, this.accel, this.speed, this.yawRate);
        const crouch = clamp(drive.crouch, 0, 1);
        const strike = clamp(drive.strike, 0, 1);
        const body = this.bodyRoot;
        body.position.y = this.offset.value + gaitLift - crouch * t.baseHeight * (1 - ANIM.windupCrouch);
        body.position.z = strike * t.lunge;
        body.rotation.set(-this.lean.pitch + strike * 0.12 - crouch * 0.05, flinchAmount * 0.12, this.lean.roll + flinchAmount * 0.15);

        // breathing, mandibles, sacs, fans
        const period = breathPeriod(drive.breath);
        for (let i = 0; i < t.breathers.length; i += 1) {
            const breather = t.breathers[i];
            const scale = breathScale(this.time, period, ANIM.breathAmplitude * (breather.amp ?? 1), breather.phase ?? 0);
            this.bones[breather.bone].scale.setScalar(scale);
        }
        for (let i = 0; i < t.inflaters.length; i += 1) {
            const inflater = t.inflaters[i];
            this.bones[inflater.bone].scale.setScalar(1 + (inflater.scale - 1) * this.chargeLevel);
        }
        const twitch = this.twitch ? this.twitch.update(dt) : 0;
        for (let i = 0; i < t.mandibles.length; i += 1) {
            const mandible = t.mandibles[i];
            const open = mandible.open * (0.15 + 0.85 * Math.max(crouch, this.chargeLevel)) - mandible.open * 0.6 * strike;
            _bone.x = 0;
            _bone.y = mandible.side * (open + twitch * 0.5);
            _bone.z = 0;
            applyBone(this.bones[mandible.bone]);
        }
        for (let i = 0; i < t.fans.length; i += 1) {
            const fan = t.fans[i];
            const spread = fan.rest + (fan.open - fan.rest) * Math.max(this.chargeLevel, crouch);
            _bone.x = fan.axis === "x" ? spread : 0;
            _bone.y = fan.axis === "y" ? spread : 0;
            _bone.z = fan.axis === "z" ? spread : 0;
            applyBone(this.bones[fan.bone]);
        }

        // tails and abdomens: spring chains lagging behind the body turn
        for (let c = 0; c < this.chains.length; c += 1) {
            const chain = this.chains[c];
            const def = chain.def;
            if (drive.full) chain.spring.update(this.unwrapped, dt);
            // Kinematic undulation (eel, doc 03 10.2): 1.2 waves per metre travelled, a slow
            // sway at rest; each bone bends relative to the previous one with a phase lag.
            let sway = 0;
            if (def.speedWave) {
                chain.phase = ((chain.phase ?? 0) + dt * Math.PI * 2 * (0.5 + 1.2 * this.speed)) % (Math.PI * 2);
                sway = def.wave * Math.min(1, 0.25 + this.speed / 2.5);
            }
            for (let i = 0; i < def.bones.length; i += 1) {
                const wave = sway ? sway * Math.sin(chain.phase - i * (def.lag ?? 1)) : 0;
                const yaw = clamp(chain.spring.relative(i) * def.gain + wave, -0.6, 0.6) - flinchAmount * 0.1;
                _bone.x = def.droop;
                _bone.y = yaw;
                _bone.z = 0;
                applyBone(this.bones[def.bones[i]]);
            }
        }

        // head look (yaw/pitch relative to the body), shared with the neck bones
        if (this.head && t.head >= 0) {
            const flip = mode === RIG_MODE.CEILING ? -1 : 1;
            if (drive.lookValid) {
                const hx = p.x + Math.sin(heading) * t.headAbs[2];
                const hz = p.z + Math.cos(heading) * t.headAbs[2];
                const hy = p.y + flip * (this.offset.value + t.headAbs[1]);
                const aimIn = this._aimIn;
                aimIn.hx = hx;
                aimIn.hy = hy;
                aimIn.hz = hz;
                aimIn.heading = heading;
                aimIn.tx = drive.lookX;
                aimIn.ty = drive.lookY;
                aimIn.tz = drive.lookZ;
                aimIn.dt = dt;
                this.head.aimAtFrom(aimIn);
            } else {
                this.head.update(drive.scanYaw, 0, dt);
            }
            // On the ceiling the model is mirrored (rotation.z = π): both angles flip.
            const yaw = flip * this.head.yaw + flinchAmount * 0.3;
            const pitch = -flip * this.head.pitch;
            const neck = t.neck;
            const share = 1 / (neck.length + 1);
            for (let i = 0; i < neck.length; i += 1) {
                _bone.x = pitch * share;
                _bone.y = yaw * share;
                _bone.z = 0;
                applyBone(this.bones[neck[i]]);
            }
            _bone.x = pitch * share + crouch * 0.15 - strike * 0.1;
            _bone.y = yaw * share;
            _bone.z = 0;
            applyBone(this.bones[t.head]);
        }

        // attack poses (additive on top of the IK-free bones)
        for (let i = 0; i < t.poses.length; i += 1) {
            const pose = t.poses[i];
            const bone = this.bones[pose.bone];
            _euler.set(
                pose.windup[0] * crouch + pose.strike[0] * strike,
                pose.windup[1] * crouch + pose.strike[1] * strike,
                pose.windup[2] * crouch + pose.strike[2] * strike,
                "XYZ",
            );
            if (this.additivePose[i]) {
                _qa.setFromEuler(_euler);
                bone.quaternion.multiply(_qa);
            } else {
                bone.quaternion.setFromEuler(_euler);
            }
        }

        // legs
        if (!this.gait) return;
        if (!drive.full) {
            this._cheapLegs();
            return;
        }
        body.updateWorldMatrix(true, false);
        _inv.copy(body.matrixWorld).invert();
        const bodyAbs = t.bodyAbs;
        for (let i = 0; i < t.legs.length; i += 1) {
            const leg = t.legs[i];
            if (mode === RIG_MODE.AIR) {
                // tucked legs while flying (jump, fall)
                _foot.set(leg.restLocal[0] * 0.75, leg.restLocal[1] + t.baseHeight * 0.45, leg.restLocal[2] * 0.85);
            } else {
                _foot.set(this.gait.feet[3 * i], this.gait.feet[3 * i + 1], this.gait.feet[3 * i + 2]).applyMatrix4(_inv);
                _foot.x -= bodyAbs[0];
                _foot.y -= bodyAbs[1];
                _foot.z -= bodyAbs[2];
            }
            this.footLocal[3 * i] = _foot.x;
            this.footLocal[3 * i + 1] = _foot.y;
            this.footLocal[3 * i + 2] = _foot.z;
            this._solveLeg(leg, _foot);
        }
    }

    /** Leg IK to the foot point `foot` ({ x, y, z } in body space). */
    _solveLeg(leg, foot) {
        const fx = foot.x;
        const fy = foot.y;
        const fz = foot.z;
        _hip.x = leg.hip[0];
        _hip.y = leg.hip[1];
        _hip.z = leg.hip[2];
        if (leg.metaOffset) {
            _target.x = fx + leg.metaOffset[0];
            _target.y = fy + leg.metaOffset[1];
            _target.z = fz + leg.metaOffset[2];
        } else {
            _target.x = fx;
            _target.y = fy;
            _target.z = fz;
        }
        solveTwoBoneFor(_hip, _target, leg, _ik); // L1, L2, pole from the leg
        const femur = this.bones[leg.femur];
        _dir.set(_ik.knee.x - _hip.x, _ik.knee.y - _hip.y, _ik.knee.z - _hip.z).normalize();
        femur.quaternion.setFromUnitVectors(leg.femurAxis, _dir);
        _q1.copy(femur.quaternion).invert();
        _dir.set(_ik.foot.x - _ik.knee.x, _ik.foot.y - _ik.knee.y, _ik.foot.z - _ik.knee.z).normalize().applyQuaternion(_q1);
        const tibia = this.bones[leg.tibia];
        tibia.quaternion.setFromUnitVectors(leg.tibiaAxis, _dir);
        if (leg.meta >= 0) {
            _q2.copy(femur.quaternion).multiply(tibia.quaternion).invert();
            _dir.set(fx - _ik.foot.x, fy - _ik.foot.y, fz - _ik.foot.z);
            if (_dir.lengthSq() < 1e-10) _dir.copy(leg.metaAxis);
            _dir.normalize().applyQuaternion(_q2);
            this.bones[leg.meta].quaternion.setFromUnitVectors(leg.metaAxis, _dir);
        }
    }

    /** T2: thighs swing on a sine of the gait phase, no IK (doc 03, 13.5). */
    _cheapLegs() {
        const legs = this.template.legs;
        const moving = this.speed > 0.15 ? 1 : 0;
        for (let i = 0; i < legs.length; i += 1) {
            const leg = legs[i];
            const angle = moving * cheapLegAngle(this.cheapPhase, leg.phase, 0.35);
            _bone.x = 0;
            _bone.y = angle * leg.side;
            _bone.z = 0;
            applyBone(this.bones[leg.femur]);
            this.bones[leg.tibia].quaternion.identity();
            if (leg.meta >= 0) this.bones[leg.meta].quaternion.identity();
        }
    }

    // ------------------------------------------------------------ hit spheres

    /**
     * World centres of the hit spheres (doc 03, 11): bodyRoot transform (height, lean,
     * surface flip, heading) of the current pose; bone motion inside the body is ignored.
     */
    updateHitSpheres() {
        this.bodyRoot.updateWorldMatrix(true, false);
        const matrix = this.bodyRoot.matrixWorld;
        const scale = this.root.scale.x;
        for (let i = 0; i < this.hitSpheres.length; i += 1) {
            const sphere = this.hitSpheres[i];
            _sphere.set(sphere.cx, sphere.cy, sphere.cz).applyMatrix4(matrix);
            sphere.x = _sphere.x;
            sphere.y = _sphere.y;
            sphere.z = _sphere.z;
            sphere.r = this.template.spheres[i].radius * scale;
        }
        return this.hitSpheres;
    }

    /** World position of the head bone tip area (bind head position through the body transform). */
    headWorld(out) {
        this.bodyRoot.updateWorldMatrix(true, false);
        const head = this.template.headAbs;
        return out.set(head[0], head[1], head[2] + 0.05).applyMatrix4(this.bodyRoot.matrixWorld);
    }

    // ------------------------------------------------------------ death (ragdoll-lite)

    /**
     * Starts the death (doc 03, 11): IK off, joints fold into a curled pose in 0.3 s,
     * the body drops ballistically to the floor with a random tilt (±25°).
     * @param {object} options { floorY, roll, pitch }
     */
    die({ floorY = 0, roll = 0, pitch = 0 } = {}) {
        if (this.dead) return;
        this.dead = true;
        this.deathT = 0;
        this.setState(false, false, false);
        const t = this.template;
        this.bodyRoot.updateWorldMatrix(true, false);
        _foot.set(0, t.baseHeight, 0).applyMatrix4(this.bodyRoot.matrixWorld);
        // The body centre becomes the root (bodyRoot at −baseHeight), so the surface flip,
        // the tilt and the dissolve all turn around it; the root falls with gravity.
        this.root.position.y = _foot.y;
        this.bodyRoot.position.set(0, -t.baseHeight, 0);
        this.fallY = _foot.y;
        this.fallV = 0;
        this.restY = floorY + t.lieHeight;
        this.deathFlip = wrapAngle(this.surfaceRoot.rotation.z);
        this.surfaceRoot.scale.setScalar(1);
        this.deathRoll = roll;
        this.deathPitch = pitch;
        this.deathFrom = Float64Array.from(this.footLocal);
        this.deathBodyRot = [this.bodyRoot.rotation.x, this.bodyRoot.rotation.y, this.bodyRoot.rotation.z];
    }

    _updateDeath(dt) {
        if (this.settled) return;
        const t = this.template;
        this.deathT += dt;
        let fallDone = false;
        if (this.fallY > this.restY) {
            this.fallV -= 9.8 * dt;
            this.fallY += this.fallV * dt;
        }
        if (this.fallY <= this.restY) {
            this.fallY = this.restY;
            fallDone = true;
        }
        this.root.position.y = this.fallY;
        const u = smoothstep(0, 0.3, this.deathT);
        const flipU = fallDone ? 1 : smoothstep(0, 0.5, this.deathT);
        this.surfaceRoot.rotation.z = this.deathFlip * (1 - flipU);
        const body = this.bodyRoot;
        const from = this.deathBodyRot;
        body.rotation.set(
            from[0] + (this.deathPitch - from[0]) * u,
            from[1] * (1 - u),
            from[2] + (this.deathRoll - from[2]) * u,
        );
        if (this.head && t.head >= 0) setBoneEuler(this.bones[t.head], 0.35 * u, this.head.yaw * (1 - u), 0);
        for (let c = 0; c < this.chains.length; c += 1) {
            const def = this.chains[c].def;
            for (let i = 0; i < def.bones.length; i += 1) setBoneEuler(this.bones[def.bones[i]], def.droop + 0.12 * u, 0.15 * u, 0);
        }
        for (let i = 0; i < t.legs.length; i += 1) {
            const leg = t.legs[i];
            // curled: the foot comes in under the hip and up towards the body
            const cx = leg.hip[0] + (leg.restLocal[0] - leg.hip[0]) * 0.35;
            const cy = leg.hip[1] - leg.reach * 0.25;
            const cz = leg.hip[2] + (leg.restLocal[2] - leg.hip[2]) * 0.3;
            const fx = this.deathFrom[3 * i] + (cx - this.deathFrom[3 * i]) * u;
            const fy = this.deathFrom[3 * i + 1] + (cy - this.deathFrom[3 * i + 1]) * u;
            const fz = this.deathFrom[3 * i + 2] + (cz - this.deathFrom[3 * i + 2]) * u;
            this._solveLeg(leg, _foot.set(fx, fy, fz));
        }
        if (this.deathT >= 0.35 && fallDone) this.settled = true;
    }

    /** Corpse dissolve 0–1 (doc 03, 11): scale → 0.2 with the glowing hit material. */
    setDissolve(amount) {
        this.dissolve = clamp(amount, 0, 1);
        this.root.scale.setScalar(1 - 0.8 * this.dissolve);
        if (this.shellMesh && this.dissolve > 0) this.shellMesh.material = this.materials.hit ?? this.materials.shell;
    }

    /** Removes the rig; shared geometries and materials stay (sharedVisual). */
    dispose() {
        this.root.removeFromParent();
        this.skeleton.dispose();
        this.meshes.forEach((mesh) => {
            mesh.skeleton = null;
        });
    }
}

/**
 * Debug/test helper: model-space axis check. Returns the dot product of the head
 * direction (body → head in world) with the direction to (tx, tz) from the root.
 */
export function headFacingDot(rig, tx, tz) {
    rig.root.updateWorldMatrix(true, true);
    const head = rig.headWorld(_v1);
    _v2.copy(rig.root.position);
    const hx = head.x - _v2.x;
    const hz = head.z - _v2.z;
    const dx = tx - _v2.x;
    const dz = tz - _v2.z;
    const lh = Math.hypot(hx, hz) || 1;
    const ld = Math.hypot(dx, dz) || 1;
    return (hx * dx + hz * dz) / (lh * ld);
}
