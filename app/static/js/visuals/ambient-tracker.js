// Local bounce light → ambient light, environment intensity (04 §5.7) and the
// field term of the exposure estimate (04 §5.8). Pure: no `three`, no DOM, no
// allocations per frame.
//
// 4× per second the tracker samples the bounce field (the baked bakeField2D in
// D7, the analytic RoomLightField before that) at the camera and on two rings
// (3 m, 6 m) around it. Samples outside every room are skipped.
//   target = weightedMean(samples) × ambientScale + ambientFloor
//   value += (target − value) × (1 − exp(−rate · dt))          (every frame)
//   environmentIntensity = clamp(value × envScale, envMin, envMax)   (see AMBIENT_DEFAULTS)
// `value` goes to pool.setAmbient (R-A2): only dynamic objects use it, static
// surfaces subtract the ambient term in the baked shader (04 §6.4).

export const AMBIENT_DEFAULTS = Object.freeze({
    ambientScale: 0.6,
    radius: 6,
    rate: 2,
    interval: 0.25,
    // 04 §5.7 has ×6 (0.05–0.5). The procedural environment averages a radiance of
    // ≈ 0.15, so its diffuse IBL (π · 0.15 · k) would be ~3× the bounce it should
    // match; ×2 keeps IBL ≈ ambient and still lets lit rooms reflect the strips.
    envScale: 2,
    envMin: 0.03,
    envMax: 0.35,
    ringWeights: Object.freeze([1, 0.6, 0.3]), // centre, inner ring (radius / 2), outer ring (radius)
    ringSamples: 6,
});

function ringOffsets(radius, samples) {
    const offsets = new Float64Array(2 + samples * 4);
    // index 0/1 = centre
    for (let ring = 0; ring < 2; ring += 1) {
        const r = ring === 0 ? radius / 2 : radius;
        const turn = ring === 0 ? 0 : Math.PI / samples; // outer ring rotated by half a step
        for (let i = 0; i < samples; i += 1) {
            const angle = turn + (i / samples) * Math.PI * 2;
            const k = 2 + (ring * samples + i) * 2;
            offsets[k] = Math.cos(angle) * r;
            offsets[k + 1] = Math.sin(angle) * r;
        }
    }
    return offsets;
}

export class AmbientTracker {
    /**
     * @param {(x: number, z: number) => number} sampler bounce irradiance at (x, z); negative = outside (skipped)
     * @param {{ ambientFloor?: number } & Partial<typeof AMBIENT_DEFAULTS>} [options]
     */
    constructor(sampler, options = {}) {
        if (typeof sampler !== "function") throw new TypeError("AmbientTracker needs a sampler function");
        this.sampler = sampler;
        this.options = Object.freeze({ ...AMBIENT_DEFAULTS, ...options });
        this.ambientFloor = Number.isFinite(options.ambientFloor) ? options.ambientFloor : 0.015;
        this._offsets = ringOffsets(this.options.radius, this.options.ringSamples);
        this._timer = Infinity; // sample on the first update
        /** Smoothed ambient irradiance (pool.setAmbient intensity). */
        this.value = this.ambientFloor;
        /** Ambient the value converges to (from the last sample). */
        this.target = this.ambientFloor;
        /** Field value at the camera (exposure input), ambientFloor outside rooms. */
        this.fieldAtCamera = this.ambientFloor;
        /** Valid samples in the last sampling (diagnostics). */
        this.samples = 0;
    }

    /** Samples the field around (x, z) and sets `target` and `fieldAtCamera`. */
    sample(x, z) {
        const { ringWeights, ringSamples, ambientScale } = this.options;
        const offsets = this._offsets;
        let sum = 0;
        let weight = 0;
        let count = 0;
        this.fieldAtCamera = this.ambientFloor;
        const total = 1 + ringSamples * 2;
        for (let i = 0; i < total; i += 1) {
            const value = this.sampler(x + offsets[i * 2], z + offsets[i * 2 + 1]);
            if (!(value >= 0)) continue;
            const w = i === 0 ? ringWeights[0] : i <= ringSamples ? ringWeights[1] : ringWeights[2];
            sum += value * w;
            weight += w;
            count += 1;
            if (i === 0) this.fieldAtCamera = value;
        }
        this.samples = count;
        const mean = weight > 0 ? sum / weight : 0;
        this.target = mean * ambientScale + this.ambientFloor;
        return this.target;
    }

    /**
     * Per-frame update: samples 4× per second, smooths `value` towards `target`.
     * @returns {boolean} true when a new sample was taken this call
     */
    update(dt, x, z) {
        const step = dt > 0 ? dt : 0;
        this._timer += step;
        let sampled = false;
        if (this._timer >= this.options.interval) {
            this._timer = 0;
            this.sample(x, z);
            sampled = true;
        }
        this.value += (this.target - this.value) * (1 - Math.exp(-this.options.rate * step));
        return sampled;
    }

    /** Jumps to the converged state at (x, z) (new sector, teleport). */
    reset(x, z) {
        this.sample(x, z);
        this.value = this.target;
        this._timer = 0;
        return this.value;
    }

    /** scene.environmentIntensity for the current ambient (dark corners reflect less). */
    get environmentIntensity() {
        const { envScale, envMin, envMax } = this.options;
        const value = this.value * envScale;
        return value < envMin ? envMin : value > envMax ? envMax : value;
    }
}
