// Automatic eye adaptation without GPU read-back (04 §5.8). Pure: no `three`,
// no DOM, no allocations per frame.
//
//   L      = (fieldLuma + Σ_assigned I·D/d² × anchorWeight) × reflectance / π
//   target = clamp(sqrt(key / max(L, minLuminance)), min, max)
//   e     += (target − e) × (1 − exp(−dt / τ)),  τ = tauBright when the target
//            is darker than the current exposure (eye adapts to light), else tauDark
//
// The flashlight is intentionally not part of L. The resulting exposure is a
// multiplier applied by StationScenePass; renderer.toneMappingExposure stays
// owned by A (user brightness).

// VIS-1: key 0.03 (was 0.02): without the bloom veil the darker rooms (S5 service, S8
// command, S9 reactor) adapt a little further; bright rooms stay at the 0.8 floor.
export const EXPOSURE_DEFAULTS = Object.freeze({
    key: 0.03,
    min: 0.8,
    max: 1.8,
    minLuminance: 0.002,
    tauBright: 0.45,
    tauDark: 1.4,
    anchorWeight: 0.5,
    reflectance: 0.3,
    minDistanceSq: 0.25,
    initial: 1,
});

export function exposureTarget(luminance, options = EXPOSURE_DEFAULTS) {
    const key = options.key ?? EXPOSURE_DEFAULTS.key;
    const floor = options.minLuminance ?? EXPOSURE_DEFAULTS.minLuminance;
    const min = options.min ?? EXPOSURE_DEFAULTS.min;
    const max = options.max ?? EXPOSURE_DEFAULTS.max;
    const L = Number.isFinite(luminance) ? Math.max(luminance, floor) : floor;
    const value = Math.sqrt(key / L);
    return value < min ? min : value > max ? max : value;
}

// Directional factor D = max(0, cos θ)^k of an anchor towards the viewer.
function directionalFactor(anchor, dx, dy, dz, distance) {
    const k = anchor.distribution;
    const dir = anchor.direction;
    if (!dir || !(k > 0) || distance <= 0) {
        return 1;
    }
    const cos = (dir.x * dx + dir.y * dy + dir.z * dz) / distance;
    return cos > 0 ? Math.pow(cos, k) : 0;
}

// Estimated luminance at the camera. `anchors` is an array of (enriched)
// anchors, only the first `count` entries are used (the pool's assigned set).
export function estimateLuminance(fieldLuma, anchors, count, x, y, z, options = EXPOSURE_DEFAULTS) {
    const weight = options.anchorWeight ?? EXPOSURE_DEFAULTS.anchorWeight;
    const reflectance = options.reflectance ?? EXPOSURE_DEFAULTS.reflectance;
    const minDistanceSq = options.minDistanceSq ?? EXPOSURE_DEFAULTS.minDistanceSq;
    let direct = 0;
    const n = anchors ? Math.min(count ?? anchors.length, anchors.length) : 0;
    for (let i = 0; i < n; i += 1) {
        const anchor = anchors[i];
        if (!anchor || anchor.dead) {
            continue;
        }
        const intensity = (anchor.intensity ?? 0) * (anchor.powerScale ?? 1);
        if (!(intensity > 0)) {
            continue;
        }
        const dx = x - anchor.x;
        const dy = y - anchor.y;
        const dz = z - anchor.z;
        const d2 = Math.max(minDistanceSq, dx * dx + dy * dy + dz * dz);
        if (anchor.range > 0 && d2 > anchor.range * anchor.range) {
            continue;
        }
        direct += (intensity * directionalFactor(anchor, dx, dy, dz, Math.sqrt(d2))) / d2;
    }
    const field = Number.isFinite(fieldLuma) ? Math.max(0, fieldLuma) : 0;
    return ((field + direct * weight) * reflectance) / Math.PI;
}

export class ExposureController {
    constructor(options = {}) {
        this.options = Object.freeze({ ...EXPOSURE_DEFAULTS, ...options });
        this.value = this.options.initial;
        this.target = this.options.initial;
    }

    reset(value = this.options.initial) {
        this.value = value;
        this.target = value;
        return this.value;
    }

    // Advance adaptation by `dt` seconds towards the exposure for `luminance`.
    update(dt, luminance) {
        this.target = exposureTarget(luminance, this.options);
        if (!(dt > 0)) {
            return this.value;
        }
        const tau = this.target < this.value ? this.options.tauBright : this.options.tauDark;
        this.value += (this.target - this.value) * (1 - Math.exp(-dt / tau));
        return this.value;
    }
}
