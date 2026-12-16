// Procedural animation math (doc 03, 13.4): two-bone IK, gait controller with
// world-planted feet, spring chains, trail follower, head look, breathing and
// twitches. Pure module: no three.js, no DOM, no allocations per update.
// The rig (ai/models/rig.js, step C2) turns these numbers into bone rotations.

import { ANIM } from "./behavior-defaults.js";
import { DEG, TWO_PI, clamp, headingTowards, nextRandom, smoothstep, wrapAngle } from "./math.js";

// ------------------------------------------------------------------ two-bone IK

/** Reusable result object for solveTwoBone(). */
export function createTwoBoneResult() {
    return { knee: { x: 0, y: 0, z: 0 }, foot: { x: 0, y: 0, z: 0 }, reached: false, distance: 0 };
}

/**
 * Analytic two-bone IK. hip and target are points, pole is the direction the
 * knee should bend towards ({x, y, z}). Writes out.knee and out.foot
 * (|knee − hip| = L1, |foot − knee| = L2 exactly). An unreachable target gives
 * a leg stretched to (L1 + L2) × 0.999 straight towards it.
 */
export function solveTwoBone(hip, target, L1, L2, pole, out = createTwoBoneResult()) {
    const lengths = TWO_BONE_IN;
    lengths.L1 = L1;
    lengths.L2 = L2;
    lengths.pole = pole;
    const result = solveTwoBoneFor(hip, target, lengths, out);
    lengths.pole = null;
    return result;
}

const TWO_BONE_IN = { L1: 1, L2: 1, pole: null };

/**
 * solveTwoBone with the bone lengths and the pole in `leg` ({ L1, L2, pole }, e.g. a rig
 * LegDef): PERF-4, no number crosses the call boundary.
 */
export function solveTwoBoneFor(hip, target, leg, out = createTwoBoneResult()) {
    const L1 = leg.L1;
    const L2 = leg.L2;
    const pole = leg.pole;
    let dx = target.x - hip.x;
    let dy = target.y - hip.y;
    let dz = target.z - hip.z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const minD = Math.abs(L1 - L2) + 1e-6;
    const maxD = (L1 + L2) * 0.999;
    const d = clamp(distance, minD, maxD);
    if (distance > 1e-12) {
        dx /= distance;
        dy /= distance;
        dz /= distance;
    } else {
        dx = 0;
        dy = -1;
        dz = 0;
    }
    const cosA = clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
    const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));

    // Bend direction: pole without its component along dir; degenerate → +Y, then +Z.
    let px = pole?.x ?? 0;
    let py = pole?.y ?? 1;
    let pz = pole?.z ?? 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const along = px * dx + py * dy + pz * dz;
        const qx = px - dx * along;
        const qy = py - dy * along;
        const qz = pz - dz * along;
        const length = Math.sqrt(qx * qx + qy * qy + qz * qz);
        if (length > 1e-9) {
            px = qx / length;
            py = qy / length;
            pz = qz / length;
            break;
        }
        if (attempt === 0) {
            px = 0;
            py = 1;
            pz = 0;
        } else {
            px = 0;
            py = 0;
            pz = 1;
        }
    }

    out.knee.x = hip.x + dx * L1 * cosA + px * L1 * sinA;
    out.knee.y = hip.y + dy * L1 * cosA + py * L1 * sinA;
    out.knee.z = hip.z + dz * L1 * cosA + pz * L1 * sinA;
    out.foot.x = hip.x + dx * d;
    out.foot.y = hip.y + dy * d;
    out.foot.z = hip.z + dz * d;
    out.distance = distance;
    out.reached = distance <= maxD && distance >= minD;
    return out;
}

// ------------------------------------------------------------------ springs

/** Critically damped spring (exact integration, never overshoots from rest). */
export class CriticalSpring {
    constructor(value = 0) {
        this.value = value;
        this.velocity = 0;
    }

    reset(value = 0) {
        this.value = value;
        this.velocity = 0;
    }

    step(target, omega, dt) {
        if (!(dt > 0)) return this.value;
        const y = this.value - target;
        const e = Math.exp(-omega * dt);
        const temp = (this.velocity + omega * y) * dt;
        this.value = target + (y + temp) * e;
        this.velocity = (this.velocity - omega * temp) * e;
        return this.value;
    }
}

/**
 * Body lean (doc 03, 13.4): forward = −0.04 × a_fwd, into turns = 0.05 × v × yawRate,
 * both clipped to ±12° and critically damped (ω = 8). Angles in radians.
 */
export class BodyLean {
    constructor(options = {}) {
        this.omega = options.omega ?? ANIM.leanOmega;
        this.max = (options.maxDeg ?? ANIM.leanMaxDeg) * DEG;
        this.pitchSpring = new CriticalSpring();
        this.rollSpring = new CriticalSpring();
        this.pitch = 0;
        this.roll = 0;
    }

    reset() {
        this.pitchSpring.reset();
        this.rollSpring.reset();
        this.pitch = 0;
        this.roll = 0;
    }

    update(dt, accelForward, speed, yawRate) {
        const pitchTarget = clamp(-ANIM.leanForward * accelForward, -this.max, this.max);
        const rollTarget = clamp(ANIM.leanTurn * speed * yawRate, -this.max, this.max);
        this.pitch = clamp(this.pitchSpring.step(pitchTarget, this.omega, dt), -this.max, this.max);
        this.roll = clamp(this.rollSpring.step(rollTarget, this.omega, dt), -this.max, this.max);
    }
}

// ------------------------------------------------------------------ gait

const SWING_NONE = 0;
const SWING_PHASE = 1; // driven by the gait phase
const SWING_TIMED = 2; // finishing, idle correction or emergency step

function frac(value) {
    return value - Math.floor(value);
}

/**
 * Hybrid phase + drift gait controller (doc 03, 13.4). Feet in stance stay put
 * in the world; at most half of the legs swing at once (phase offsets of the
 * family keep it so, timed steps respect the cap).
 *
 * legs: [{ rest: [x, y, z] (body space, +Z forward, y along the surface normal),
 *          phase: 0..1, group: integer }]
 * def: GaitDef { strideLen, strideScale, swingFrac, stepHeight, maxReach }
 * options: { runSpeed = 5 }
 *
 * Body space → world: x' = x + lx cos h + lz sin h, z' = z − lx sin h + lz cos h
 * (the same yaw convention as headingTowards / group.rotation.y).
 */
/** Input of GaitController#updateFrom (one reusable object per rig). */
export function createGaitInput() {
    return { dt: 0, x: 0, z: 0, heading: 0, vx: 0, vz: 0, yawRate: 0, planeY: 0, normalY: 1 };
}

const GAIT_IN = createGaitInput();

export class GaitController {
    constructor(legs, def, options = {}) {
        const n = legs.length;
        this.n = n;
        this.def = def;
        this.runSpeed = options.runSpeed ?? 5;
        this.restX = new Float64Array(n);
        this.restY = new Float64Array(n);
        this.restZ = new Float64Array(n);
        this.legPhase = new Float64Array(n);
        this.legGroup = new Int32Array(n);
        let span = 0;
        legs.forEach((leg, index) => {
            this.restX[index] = leg.rest[0];
            this.restY[index] = leg.rest[1] ?? 0;
            this.restZ[index] = leg.rest[2];
            this.legPhase[index] = leg.phase ?? 0;
            this.legGroup[index] = leg.group ?? 0;
            span = Math.max(span, Math.sqrt(leg.rest[0] * leg.rest[0] + leg.rest[2] * leg.rest[2]));
        });
        this.legSpan = span;
        this.maxSwinging = Math.max(1, Math.floor(n / 2));

        this.feet = new Float64Array(3 * n);
        this.fromX = new Float64Array(n);
        this.fromY = new Float64Array(n);
        this.fromZ = new Float64Array(n);
        this.swingMode = new Uint8Array(n);
        this.swinging = new Uint8Array(n);
        this.swingT = new Float64Array(n);
        this.swingDuration = new Float64Array(n);

        this.phase = 0;
        this.footSpeed = 0;
        this.speed = 0;
        this.moving = false;
        this.swingCount = 0;
        this.lastSwingSeconds = ANIM.maxSwingSeconds;
        this.x = 0;
        this.z = 0;
        this.heading = 0;
        this.planeY = 0;
        this.normalY = 1;
        this._tx = 0;
        this._ty = 0;
        this._tz = 0;
    }

    /** Puts all feet on their rest points (spawn, teleport, surface change). */
    reset(x = 0, z = 0, heading = 0, planeY = 0, normalY = 1) {
        this.x = x;
        this.z = z;
        this.heading = heading;
        this.planeY = planeY;
        this.normalY = normalY >= 0 ? 1 : -1;
        this.phase = 0;
        this.footSpeed = 0;
        this.speed = 0;
        this.moving = false;
        for (let i = 0; i < this.n; i += 1) {
            this._restAt(i, x, z, heading);
            this.feet[3 * i] = this._tx;
            this.feet[3 * i + 1] = this._ty;
            this.feet[3 * i + 2] = this._tz;
            this.swingMode[i] = SWING_NONE;
            this.swinging[i] = 0;
            this.swingT[i] = 0;
        }
        this.swingCount = 0;
    }

    /** World rest point of leg i for a body pose → this._tx/_ty/_tz. */
    _restAt(i, x, z, heading) {
        const c = Math.cos(heading);
        const s = Math.sin(heading);
        const lx = this.restX[i];
        const lz = this.restZ[i];
        this._tx = x + lx * c + lz * s;
        this._tz = z - lx * s + lz * c;
        this._ty = this.planeY + this.normalY * this.restY[i];
    }

    /** Horizontal distance of foot i from its rest point at the current pose. */
    deviation(i) {
        this._restAt(i, this.x, this.z, this.heading);
        const dx = this.feet[3 * i] - this._tx;
        const dz = this.feet[3 * i + 2] - this._tz;
        return Math.sqrt(dx * dx + dz * dz);
    }

    footX(i) {
        return this.feet[3 * i];
    }

    footY(i) {
        return this.feet[3 * i + 1];
    }

    footZ(i) {
        return this.feet[3 * i + 2];
    }

    /** Stride length at speed v: strideLen × (1 + strideScale × v / run). */
    strideLength(speed) {
        return this.def.strideLen * (1 + this.def.strideScale * (speed / Math.max(1e-6, this.runSpeed)));
    }

    _startSwing(i, mode, duration) {
        this.fromX[i] = this.feet[3 * i];
        this.fromY[i] = this.feet[3 * i + 1];
        this.fromZ[i] = this.feet[3 * i + 2];
        this.swingMode[i] = mode;
        this.swinging[i] = 1;
        this.swingT[i] = 0;
        this.swingDuration[i] = duration;
    }

    _place(i, t) {
        const s = smoothstep(0, 1, t);
        const lift = this.normalY * this.def.stepHeight * Math.sin(Math.PI * clamp(t, 0, 1));
        this.feet[3 * i] = this.fromX[i] + (this._tx - this.fromX[i]) * s;
        this.feet[3 * i + 1] = this.fromY[i] + (this._ty - this.fromY[i]) * s + lift;
        this.feet[3 * i + 2] = this.fromZ[i] + (this._tz - this.fromZ[i]) * s;
        this.swingT[i] = t;
    }

    _land(i) {
        this.feet[3 * i] = this._tx;
        this.feet[3 * i + 1] = this._ty;
        this.feet[3 * i + 2] = this._tz;
        this.swingMode[i] = SWING_NONE;
        this.swinging[i] = 0;
        this.swingT[i] = 0;
    }

    /** Target of a step: rest point at the body pose predicted `lead` seconds ahead. */
    _targetAt(i, x, z, heading, vx, vz, yawRate, lead) {
        this._restAt(i, x + vx * lead, z + vz * lead, heading + yawRate * lead);
    }

    _countSwinging() {
        let count = 0;
        for (let i = 0; i < this.n; i += 1) count += this.swinging[i];
        this.swingCount = count;
        return count;
    }

    /**
     * Advances the gait to the body pose at the end of dt. vx, vz = actual body
     * velocity (m/s, from the position change, not the desired one), yawRate in rad/s.
     */
    update(dt, x, z, heading, vx, vz, yawRate = 0, planeY = this.planeY, normalY = this.normalY) {
        const input = GAIT_IN;
        input.dt = dt;
        input.x = x;
        input.z = z;
        input.heading = heading;
        input.vx = vx;
        input.vz = vz;
        input.yawRate = yawRate;
        input.planeY = planeY;
        input.normalY = normalY;
        this.updateFrom(input);
    }

    /**
     * update() with the body pose in `input` (createGaitInput; PERF-4: the rig reuses one
     * object, so the nine numbers do not cross the call boundary).
     */
    updateFrom(input) {
        const dt = input.dt;
        const x = input.x;
        const z = input.z;
        const heading = input.heading;
        const vx = input.vx;
        const vz = input.vz;
        const yawRate = input.yawRate;
        const planeY = input.planeY;
        const normalY = input.normalY;
        if (!(dt > 0)) return;
        this.planeY = planeY;
        this.normalY = normalY >= 0 ? 1 : -1;
        const speed = Math.sqrt(vx * vx + vz * vz);
        const footSpeed = speed + Math.abs(yawRate) * this.legSpan;
        const stride = this.strideLength(speed);
        const swingFrac = this.def.swingFrac;
        const phaseStep = (dt * footSpeed) / stride;
        const steps = Math.max(1, Math.ceil(dt / ANIM.maxSubstep), Math.ceil(phaseStep / (swingFrac * 0.25)));
        const h = dt / steps;
        const x0 = this.x;
        const z0 = this.z;
        const turn = wrapAngle(heading - this.heading);
        const h0 = this.heading;
        this.speed = speed;
        this.footSpeed = footSpeed;
        this.moving = footSpeed > ANIM.footSpeedThreshold;
        for (let step = 1; step <= steps; step += 1) {
            const u = step / steps;
            this.x = x0 + (x - x0) * u;
            this.z = z0 + (z - z0) * u;
            this.heading = h0 + turn * u;
            this._substep(h, vx, vz, yawRate, stride);
        }
        this.x = x;
        this.z = z;
        this.heading = heading;
    }

    _substep(h, vx, vz, yawRate, stride) {
        const def = this.def;
        const swingFrac = def.swingFrac;
        const { x, z, heading } = this;
        this._countSwinging();
        if (this.moving) {
            const footSpeed = this.footSpeed;
            this.phase = frac(this.phase + (h * footSpeed) / stride);
            const stanceTime = ((1 - swingFrac) * stride) / footSpeed;
            const swingTime = clamp((swingFrac * stride) / footSpeed, ANIM.minSwingSeconds, ANIM.maxSwingSeconds);
            this.lastSwingSeconds = swingTime;
            const lead = 0.5 * stanceTime;
            for (let i = 0; i < this.n; i += 1) {
                const cycle = frac(this.phase + this.legPhase[i]);
                const mode = this.swingMode[i];
                if (cycle < swingFrac) {
                    if (mode !== SWING_PHASE) {
                        if (mode === SWING_NONE) this._startSwing(i, SWING_PHASE, swingTime);
                        else this.swingMode[i] = SWING_PHASE;
                    }
                    this._targetAt(i, x, z, heading, vx, vz, yawRate, lead);
                    this._place(i, cycle / swingFrac);
                } else if (mode === SWING_PHASE) {
                    this._targetAt(i, x, z, heading, vx, vz, yawRate, lead);
                    this._land(i);
                } else if (mode === SWING_TIMED) {
                    this._advanceTimed(i, h, vx, vz, yawRate, lead);
                } else if (this.deviation(i) > def.maxReach && this._countSwinging() < this.maxSwinging) {
                    this._startSwing(i, SWING_TIMED, swingTime); // emergency step
                    this._advanceTimed(i, h, vx, vz, yawRate, lead);
                }
            }
        } else {
            for (let i = 0; i < this.n; i += 1) {
                if (this.swingMode[i] === SWING_PHASE) {
                    this.swingMode[i] = SWING_TIMED;
                    this.swingDuration[i] = this.lastSwingSeconds;
                }
                if (this.swingMode[i] === SWING_TIMED) this._advanceTimed(i, h, 0, 0, 0, 0);
            }
            if (this._countSwinging() === 0) this._idleCorrection();
        }
        this._countSwinging();
    }

    _advanceTimed(i, h, vx, vz, yawRate, lead) {
        const duration = Math.max(1e-3, this.swingDuration[i]);
        const t = this.swingT[i] + h / duration;
        this._targetAt(i, this.x, this.z, this.heading, vx, vz, yawRate, lead);
        if (t >= 1) this._land(i);
        else this._place(i, t);
    }

    /** At rest: re-plant the worst group whose feet drifted > 0.6 × maxReach. */
    _idleCorrection() {
        const limit = ANIM.idleCorrectionRatio * this.def.maxReach;
        let worst = -1;
        let worstDeviation = limit;
        for (let i = 0; i < this.n; i += 1) {
            const deviation = this.deviation(i);
            if (deviation > worstDeviation) {
                worstDeviation = deviation;
                worst = i;
            }
        }
        if (worst < 0) return;
        const group = this.legGroup[worst];
        const tidy = 0.25 * this.def.maxReach;
        let started = 0;
        for (let i = 0; i < this.n && started < this.maxSwinging; i += 1) {
            if (this.legGroup[i] !== group || this.deviation(i) <= tidy) continue;
            this._startSwing(i, SWING_TIMED, ANIM.correctionSwingSeconds);
            started += 1;
        }
    }

    /**
     * Body height offset over the contact plane: mean foot lift × 0.5 + bob,
     * bob = 0.02 × sin(2π × phase × 2) faded in with the foot speed.
     */
    heightOffset() {
        let lift = 0;
        for (let i = 0; i < this.n; i += 1) lift += (this.feet[3 * i + 1] - this.planeY) * this.normalY;
        const bob = ANIM.bobAmplitude * Math.sin(TWO_PI * this.phase * 2) * clamp(this.footSpeed, 0, 1);
        return (this.n > 0 ? (lift / this.n) * 0.5 : 0) + bob;
    }
}

// ------------------------------------------------------------------ spine / tail

/**
 * Angular spring chain (doc 03, 13.4): θ''_i = k (θ_{i−1} − θ_i) − c θ'_i with
 * θ_{−1} = root angle, c = 2√k × 0.7. Semi-implicit Euler, substeps ≤ 1/30 s.
 * Optional slow wave (tail: 0.15 rad, period 1.8 s). Angles are absolute
 * (relative to the body); relative(i) gives the local bone angle.
 */
export class SpineChain {
    constructor(count, options = {}) {
        this.count = count;
        this.k = options.k ?? ANIM.spineK;
        this.c = 2 * Math.sqrt(this.k) * (options.dampingRatio ?? ANIM.spineDampingRatio);
        this.waveAmplitude = options.waveAmplitude ?? 0;
        this.wavePeriod = options.wavePeriod ?? ANIM.tailWavePeriod;
        this.waveLag = options.waveLag ?? ANIM.tailWaveLag;
        this.maxStep = options.maxStep ?? ANIM.maxSubstep;
        this.angles = new Float64Array(count);
        this.velocities = new Float64Array(count);
        this.root = 0;
        this.time = 0;
    }

    /** Tail preset: k = 25 and the 0.15 rad wave. */
    static tail(count, options = {}) {
        return new SpineChain(count, { k: ANIM.tailK, waveAmplitude: ANIM.tailWaveAmplitude, ...options });
    }

    reset(angle = 0) {
        this.root = angle;
        this.angles.fill(angle);
        this.velocities.fill(0);
    }

    update(rootAngle, dt) {
        if (!(dt > 0)) return;
        this.root = rootAngle;
        const steps = Math.max(1, Math.ceil(dt / this.maxStep));
        const h = dt / steps;
        const { angles, velocities, k, c, count } = this;
        const waveStep = this.waveAmplitude / Math.max(1, count);
        for (let step = 0; step < steps; step += 1) {
            this.time += h;
            const omega = (TWO_PI * this.time) / this.wavePeriod;
            for (let i = 0; i < count; i += 1) {
                const previous = i === 0 ? rootAngle : angles[i - 1];
                const wave = waveStep === 0 ? 0 : waveStep * Math.sin(omega - i * this.waveLag);
                velocities[i] += h * (k * (previous + wave - angles[i]) - c * velocities[i]);
                angles[i] += h * velocities[i];
            }
        }
    }

    relative(i) {
        return this.angles[i] - (i === 0 ? this.root : this.angles[i - 1]);
    }
}

// ------------------------------------------------------------------ trail follower

/**
 * Snake body (doc 03, 13.4): a ring buffer of head positions sampled every
 * `spacing` metres of travelled path. Bone i lies on the trail at i × segLen
 * behind the head and faces along the trail tangent (no side slip).
 */
export class TrailFollower {
    constructor(options = {}) {
        this.segments = options.segments ?? 24;
        this.segLen = options.segLen ?? 0.15;
        this.spacing = options.spacing ?? ANIM.trailSpacing;
        this.capacity = Math.max(4, options.capacity ?? ANIM.trailCapacity);
        this.buf = new Float32Array(2 * this.capacity);
        this.newest = 0;
        this.count = 0;
        this.headX = 0;
        this.headZ = 0;
        this.xs = new Float64Array(this.segments + 1);
        this.zs = new Float64Array(this.segments + 1);
        this.headings = new Float64Array(this.segments + 1);
        this._x = 0;
        this._z = 0;
        this._heading = 0;
    }

    /** Lays the body straight behind the head along `heading`. */
    reset(x, z, heading = 0) {
        const needed = Math.ceil((this.segments * this.segLen) / this.spacing) + 2;
        const count = Math.min(this.capacity, needed);
        const dx = Math.sin(heading);
        const dz = Math.cos(heading);
        this.count = 0;
        this.newest = this.capacity - 1;
        for (let j = count - 1; j >= 0; j -= 1) this._push(x - dx * j * this.spacing, z - dz * j * this.spacing);
        this.headX = x;
        this.headZ = z;
    }

    _push(x, z) {
        this.newest = (this.newest + 1) % this.capacity;
        this.buf[2 * this.newest] = x;
        this.buf[2 * this.newest + 1] = z;
        if (this.count < this.capacity) this.count += 1;
    }

    /** Records the new head position (samples are exactly `spacing` apart). */
    update(x, z) {
        this.headX = x;
        this.headZ = z;
        if (this.count === 0) {
            this._push(x, z);
            return;
        }
        let nx = this.buf[2 * this.newest];
        let nz = this.buf[2 * this.newest + 1];
        let dx = x - nx;
        let dz = z - nz;
        let d = Math.sqrt(dx * dx + dz * dz);
        while (d >= this.spacing) {
            const t = this.spacing / d;
            nx += dx * t;
            nz += dz * t;
            this._push(nx, nz);
            dx = x - nx;
            dz = z - nz;
            d = Math.sqrt(dx * dx + dz * dz);
        }
    }

    _sampleIndex(back) {
        return (this.newest - back + this.capacity * 2) % this.capacity;
    }

    /**
     * Point at arc length `distance` behind the head → this._x, _z, _heading.
     * Returns false when the trail is shorter (clamped to the oldest sample).
     */
    sample(distance) {
        const nx = this.buf[2 * this.newest];
        const nz = this.buf[2 * this.newest + 1];
        const hx = this.headX - nx;
        const hz = this.headZ - nz;
        const d0 = Math.sqrt(hx * hx + hz * hz);
        if (distance <= d0 && d0 > 1e-9) {
            const t = distance / d0;
            this._x = this.headX - hx * t;
            this._z = this.headZ - hz * t;
            this._heading = headingTowards(hx, hz);
            return true;
        }
        if (this.count < 2) {
            this._x = nx;
            this._z = nz;
            this._heading = d0 > 1e-9 ? headingTowards(hx, hz) : 0;
            return false;
        }
        const rest = Math.max(0, distance - d0) / this.spacing;
        let index = Math.floor(rest);
        let t = rest - index;
        let inside = true;
        if (index >= this.count - 1) {
            index = this.count - 2;
            t = 1;
            inside = false;
        }
        const a = this._sampleIndex(index);
        const b = this._sampleIndex(index + 1);
        const ax = this.buf[2 * a];
        const az = this.buf[2 * a + 1];
        const bx = this.buf[2 * b];
        const bz = this.buf[2 * b + 1];
        this._x = ax + (bx - ax) * t;
        this._z = az + (bz - az) * t;
        this._heading = headingTowards(ax - bx, az - bz);
        return inside;
    }

    /** Fills xs/zs/headings for bones 0..segments (bone 0 = head). */
    solve() {
        for (let i = 0; i <= this.segments; i += 1) {
            this.sample(i * this.segLen);
            this.xs[i] = this._x;
            this.zs[i] = this._z;
            this.headings[i] = this._heading;
        }
        return this.segments + 1;
    }
}

// ------------------------------------------------------------------ head look

/**
 * Head aim relative to the body (doc 03, 13.4): yaw ±70°, pitch ±40°,
 * critically damped (ω = 10). When the target stays > 20° beyond the limit for
 * 0.4 s, wantsBodyTurn becomes true (brain/locomotion then uses faceMode 'look').
 */
/** Input of HeadLook#aimAtFrom (one reusable object per rig). */
export function createAimInput() {
    return { hx: 0, hy: 0, hz: 0, heading: 0, tx: 0, ty: 0, tz: 0, dt: 0 };
}

const AIM_IN = createAimInput();

export class HeadLook {
    constructor(options = {}) {
        this.yawLimit = (options.yawLimitDeg ?? ANIM.headYawDeg) * DEG;
        this.pitchLimit = (options.pitchLimitDeg ?? ANIM.headPitchDeg) * DEG;
        this.omega = options.omega ?? ANIM.headOmega;
        this.over = (options.overDeg ?? ANIM.headOverDeg) * DEG;
        this.overSeconds = options.overSeconds ?? ANIM.headOverSeconds;
        this.yawSpring = new CriticalSpring();
        this.pitchSpring = new CriticalSpring();
        this.yaw = 0;
        this.pitch = 0;
        this.overTime = 0;
        this.wantsBodyTurn = false;
    }

    reset() {
        this.yawSpring.reset();
        this.pitchSpring.reset();
        this.yaw = 0;
        this.pitch = 0;
        this.overTime = 0;
        this.wantsBodyTurn = false;
    }

    /** targetYaw / targetPitch relative to the body (rad). Returns wantsBodyTurn. */
    update(targetYaw, targetPitch, dt) {
        const yawWanted = wrapAngle(targetYaw);
        const yawTarget = clamp(yawWanted, -this.yawLimit, this.yawLimit);
        const pitchTarget = clamp(targetPitch, -this.pitchLimit, this.pitchLimit);
        this.yaw = this.yawSpring.step(yawTarget, this.omega, dt);
        this.pitch = this.pitchSpring.step(pitchTarget, this.omega, dt);
        if (Math.abs(this.yaw) > this.yawLimit) {
            this.yaw = clamp(this.yaw, -this.yawLimit, this.yawLimit);
            this.yawSpring.value = this.yaw;
            this.yawSpring.velocity = 0;
        }
        if (Math.abs(this.pitch) > this.pitchLimit) {
            this.pitch = clamp(this.pitch, -this.pitchLimit, this.pitchLimit);
            this.pitchSpring.value = this.pitch;
            this.pitchSpring.velocity = 0;
        }
        const beyond =
            Math.abs(yawWanted) > this.yawLimit + this.over || Math.abs(targetPitch) > this.pitchLimit + this.over;
        this.overTime = beyond ? this.overTime + Math.max(0, dt) : 0;
        this.wantsBodyTurn = this.overTime >= this.overSeconds;
        return this.wantsBodyTurn;
    }

    /** Aims at a world point from the head position, body heading `heading`. */
    aimAt(hx, hy, hz, heading, tx, ty, tz, dt) {
        const input = AIM_IN;
        input.hx = hx;
        input.hy = hy;
        input.hz = hz;
        input.heading = heading;
        input.tx = tx;
        input.ty = ty;
        input.tz = tz;
        input.dt = dt;
        return this.aimAtFrom(input);
    }

    /** aimAt with { hx, hy, hz, heading, tx, ty, tz, dt } in `input` (createAimInput, PERF-4). */
    aimAtFrom(input) {
        const dx = input.tx - input.hx;
        const dy = input.ty - input.hy;
        const dz = input.tz - input.hz;
        const horizontal = Math.sqrt(dx * dx + dz * dz);
        const yaw = horizontal > 1e-9 ? wrapAngle(headingTowards(dx, dz) - input.heading) : 0;
        return this.update(yaw, Math.atan2(dy, Math.max(1e-9, horizontal)), input.dt);
    }
}

// ------------------------------------------------------------------ breathing, twitches, poses

/** Breathing period for 'calm' | 'combat' | 'dormant' (2.4 / 0.9 / 3.5 s). */
export function breathPeriod(mode = "calm") {
    return ANIM.breathPeriod[mode] ?? ANIM.breathPeriod.calm;
}

/** Chest scale 1 + 0.025 × sin(2π (t / T + phaseOffset)). Abdomen/sac: phaseOffset 0.3. */
export function breathScale(time, period, amplitude = ANIM.breathAmplitude, phaseOffset = 0) {
    return 1 + amplitude * Math.sin(TWO_PI * (time / period + phaseOffset));
}

/**
 * Mandible / antenna twitches as a Poisson process (λ = 0.5/s, 0.2 rad, 0.15 s).
 * rng: function or createRng stream.
 */
export class TwitchTrack {
    constructor(rng, options = {}) {
        this.rng = rng;
        this.rate = options.rate ?? ANIM.twitchRate;
        this.amplitude = options.amplitude ?? ANIM.twitchAmplitude;
        this.seconds = options.seconds ?? ANIM.twitchSeconds;
        this.time = 0;
        this.value = 0;
        this.events = 0;
        this.active = false;
        this.start = 0;
        this.sign = 1;
        this.next = this._interval();
    }

    _interval() {
        return -Math.log(1 - nextRandom(this.rng)) / Math.max(1e-6, this.rate);
    }

    update(dt) {
        this.time += Math.max(0, dt);
        if (!this.active && this.time >= this.next) {
            this.active = true;
            this.start = this.time;
            this.sign = nextRandom(this.rng) < 0.5 ? -1 : 1;
            this.events += 1;
        }
        if (this.active) {
            const u = (this.time - this.start) / this.seconds;
            if (u >= 1) {
                this.active = false;
                this.value = 0;
                this.next = this.time + this._interval();
            } else {
                this.value = this.sign * this.amplitude * Math.sin(Math.PI * u);
            }
        }
        return this.value;
    }
}

/** Reusable { crouch, strike } weights for attack poses. */
export function createPoseWeights() {
    return { crouch: 0, strike: 0 };
}

/**
 * Additive attack pose weights (doc 03, 13.4): windup = crouch into the
 * wind-up, active = fast lunge, recovery = slow return. t = progress 0..1 of the phase.
 */
export function poseWeights(phase, t, out = createPoseWeights()) {
    const u = clamp(t, 0, 1);
    if (phase === "windup") {
        out.crouch = smoothstep(0, 1, u);
        out.strike = 0;
    } else if (phase === "active") {
        out.crouch = 1 - smoothstep(0, 0.5, u);
        out.strike = smoothstep(0, 0.6, u);
    } else if (phase === "recovery") {
        out.crouch = 0;
        out.strike = 1 - smoothstep(0, 1, u);
    } else {
        out.crouch = 0;
        out.strike = 0;
    }
    return out;
}

/** bodyRoot height factor for a crouch weight (windup: × 0.85). */
export function crouchScale(crouch) {
    return 1 - (1 - ANIM.windupCrouch) * clamp(crouch, 0, 1);
}

/** Cheap T2 leg cycle: thigh angle = amplitude × sin(2π (phase + legPhase)). */
export function cheapLegAngle(phase, legPhase, amplitude) {
    return amplitude * Math.sin(TWO_PI * (phase + legPhase));
}
