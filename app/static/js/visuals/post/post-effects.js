// Pure helpers of the v7 post chain (04 §9.3): hit effects driven by the player's
// health, colour grading values of a sector theme and the brightness black lift.
// No `three`, no DOM, no allocations per frame (Vitest and workers can import it).
import { POST, VISUAL_THEMES } from "../../config/visuals.js";

const NEUTRAL_GRADE = Object.freeze({
    slope: Object.freeze([1, 1, 1]),
    offset: Object.freeze([0, 0, 0]),
    power: Object.freeze([1, 1, 1]),
    saturation: 1,
    contrast: 1,
});

function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
}

/**
 * Grading of a sector theme (ASC CDL + saturation + contrast, 04 §5.2). Missing
 * values fall back to neutral. Returns the theme's own (frozen) arrays.
 * @param {object|null} theme LightingTheme (VISUAL_THEMES entry) or null
 */
export function gradeOf(theme) {
    const grade = theme?.grade;
    if (!grade) return NEUTRAL_GRADE;
    return {
        slope: grade.slope ?? NEUTRAL_GRADE.slope,
        offset: grade.offset ?? NEUTRAL_GRADE.offset,
        power: grade.power ?? NEUTRAL_GRADE.power,
        saturation: Number.isFinite(grade.saturation) ? grade.saturation : 1,
        contrast: Number.isFinite(grade.contrast) ? grade.contrast : 1,
    };
}

/** Default theme for the session warm-up (sector 1). */
export const DEFAULT_GRADE_THEME = VISUAL_THEMES[0];

/**
 * Black lift of the brightness setting (04 §21: 50–150 % lifts the blacks too).
 * @param {number} brightness scale 0.5–1.5 (1 = 100 %)
 */
export function userLift(brightness, options = POST.userLift) {
    const scale = Number.isFinite(brightness) ? brightness : 1;
    return clamp((scale - 1) * options.scale, options.min, options.max);
}

/**
 * Hit effects of the final pass from the player's health (04 §9.3). Watches hp
 * frame by frame instead of an event (R-INT2 `playerDamaged` does not exist yet):
 *   damage += min(damageMax, damageBase + Δhp × damagePerHp), decays exponentially
 *   heal = 0.6 when hp rises by at most healMaxStep, decays exponentially
 *   desaturate = clamp((lowHpStart − hp/maxHp) / lowHpStart, 0, desaturateMax)
 * A new `owner` (sector runtime) or a large hp jump resets without an effect.
 */
export class HitEffects {
    constructor(options = POST.hit) {
        this.options = options;
        this.damage = 0;
        this.heal = 0;
        this.desaturate = 0;
        this._hp = null;
        this._owner = null;
    }

    reset() {
        this.damage = 0;
        this.heal = 0;
        this.desaturate = 0;
        this._hp = null;
        this._owner = null;
    }

    /**
     * @param {number} dt seconds
     * @param {number} hp current health (non-finite = no player)
     * @param {number} maxHp
     * @param {object|null} [owner] identity of the current sector; a change resets the baseline
     * @returns {HitEffects} this
     */
    update(dt, hp, maxHp, owner = null) {
        const o = this.options;
        const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
        if (step > 0) {
            this.damage *= Math.exp(-o.damageDecay * step);
            this.heal *= Math.exp(-o.healDecay * step);
            if (this.damage < 1e-4) this.damage = 0;
            if (this.heal < 1e-4) this.heal = 0;
        }
        if (!Number.isFinite(hp)) {
            this._hp = null;
            this.desaturate = 0;
            return this;
        }
        if (owner !== this._owner) {
            this._owner = owner;
            this._hp = null;
        }
        if (this._hp !== null) {
            const delta = hp - this._hp;
            if (delta < 0) {
                this.damage = Math.min(o.damageMax, this.damage + Math.min(o.damageMax, o.damageBase - delta * o.damagePerHp));
            } else if (delta > 0 && delta <= o.healMaxStep) {
                this.heal = o.heal;
            }
        }
        this._hp = hp;
        const max = Number.isFinite(maxHp) && maxHp > 0 ? maxHp : 1;
        const ratio = hp / max;
        this.desaturate = clamp((o.lowHpStart - ratio) / o.lowHpStart, 0, o.desaturateMax);
        return this;
    }
}
