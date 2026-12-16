// Light flicker patterns (04 §5.4). Pure: no `three`, no DOM, no allocations
// in flickerFactor(), so A can call it per light per frame (request R-A4) and D
// uses it for lens emission, light cones and hum. Both sides stay in sync.

// Original brightness strings, "a" = 0 … "z" = 1, sampled at 12 Hz with
// linear interpolation.
export const FLICKER_PATTERNS = Object.freeze({
    faulty: "zzzzzzzzzzyzzzzzzazzzzzzzzzzzzbzazzzzzzzzzzzzzzzzzzzzaaazzzzzzzzz",
    dying: "zzyxzzzwzzvzzzzzazzzzzzpzzzzzzzzbzazzzzzzmzzzzz",
    startup: "aaaaazaaaazzaaaaazzzzzzz", // 2 s, then constantly 1
});

export const FLICKER_KINDS = Object.freeze(["none", "faulty", "pulse", "alarm", "strobe", "startup"]);

export const FLICKER_SAMPLE_RATE = 12;
export const PULSE_PERIOD = 2.4;
export const ALARM_PERIOD = 1.2;
export const STROBE_PERIOD = 1.2;
export const STROBE_ON = 0.08;
export const FAULTY_GAP_MIN = 4;
export const FAULTY_GAP_SPAN = 10; // gap between outages 4–14 s depending on phase

const TWO_PI = Math.PI * 2;

export function patternLevel(char) {
    const code = char.charCodeAt(0) - 97;
    return code <= 0 ? 0 : code >= 25 ? 1 : code / 25;
}

function compile(pattern) {
    const values = new Float32Array(pattern.length);
    for (let i = 0; i < pattern.length; i += 1) {
        values[i] = patternLevel(pattern[i]);
    }
    return values;
}

const COMPILED = Object.freeze({
    faulty: compile(FLICKER_PATTERNS.faulty),
    dying: compile(FLICKER_PATTERNS.dying),
    startup: compile(FLICKER_PATTERNS.startup),
});

export function patternDuration(name) {
    const values = COMPILED[name];
    return values ? values.length / FLICKER_SAMPLE_RATE : 0;
}

function positiveMod(value, period) {
    const r = value % period;
    return r < 0 ? r + period : r;
}

// Value of a compiled pattern at `t` seconds. Looping patterns wrap around,
// one-shot patterns interpolate towards 1 after the last sample and stay at 1.
function sampleCompiled(values, t, loop) {
    const n = values.length;
    let x = t * FLICKER_SAMPLE_RATE;
    if (loop) {
        x = positiveMod(x, n);
    } else if (x <= 0) {
        return values[0];
    } else if (x >= n) {
        return 1;
    }
    const i = Math.floor(x);
    const f = x - i;
    const a = values[i];
    const b = i + 1 < n ? values[i + 1] : loop ? values[0] : 1;
    return a + (b - a) * f;
}

export function samplePattern(name, t, loop = true) {
    const values = COMPILED[name];
    return values ? sampleCompiled(values, t, loop) : 1;
}

// Brightness factor 0..1 of a light at game time `t` (seconds). `phase`
// (0..1, usually anchorPhase(id)) shifts the pattern so that neighbouring
// lights do not flicker in lockstep. "startup" treats `t` as time since the
// light was switched on.
export function flickerFactor(kind, t, phase = 0) {
    switch (kind) {
        case "faulty": {
            const values = positiveMod(phase * 7, 1) < 0.6 ? COMPILED.faulty : COMPILED.dying;
            const burst = values.length / FLICKER_SAMPLE_RATE;
            const cycle = burst + FAULTY_GAP_MIN + FAULTY_GAP_SPAN * phase;
            const local = positiveMod(t + phase * cycle, cycle);
            return local < burst ? sampleCompiled(values, local, false) : 1;
        }
        case "pulse": {
            const s = 0.5 + 0.5 * Math.sin((TWO_PI * (t + phase * PULSE_PERIOD)) / PULSE_PERIOD);
            return 0.25 + 0.75 * s * s;
        }
        case "alarm": {
            const c = Math.cos((TWO_PI * (t + phase)) / ALARM_PERIOD);
            if (c <= 0) {
                return 0.1;
            }
            const c2 = c * c;
            return c2 * c2 * c2 * 0.9 + 0.1;
        }
        case "strobe":
            return positiveMod(t + phase * STROBE_PERIOD, STROBE_PERIOD) < STROBE_ON ? 1 : 0;
        case "startup":
            return sampleCompiled(COMPILED.startup, t, false);
        default:
            return 1;
    }
}

// Stable phase 0..1 derived from an anchor id (FNV-1a, 32 bit, over UTF-16
// code units).
export function anchorPhase(id) {
    const text = String(id);
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) / 4294967296;
}
