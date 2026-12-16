// Photometry helpers (04 §5.1). Pure: no `three`, no DOM, relative imports only.
//
// Light colours are white balanced to LIGHT_UNITS.whiteBalanceK and normalised
// so that the brightest linear channel equals 1; the magnitude lives in the
// intensity. Intensities in configuration are candela and become three.js
// units through LIGHT_UNITS.candelaScale.

import { LIGHT_UNITS } from "../config/visuals.js";

export { LIGHT_UNITS };

export function candelaToThree(cd) {
    return cd * LIGHT_UNITS.candelaScale;
}

export function nitsToThree(nits) {
    return nits * LIGHT_UNITS.nitsScale;
}

/**
 * White point of a sector lit mainly at `mainK` (partial chromatic adaptation): the eye and
 * the camera follow the dominant light only part of the way, LIGHT_UNITS.adaptation by default.
 */
export function adaptedWhiteK(mainK, amount = LIGHT_UNITS.adaptation ?? 0) {
    const base = LIGHT_UNITS.whiteBalanceK;
    if (!Number.isFinite(mainK)) return base;
    return Math.round(base + (mainK - base) * Math.min(1, Math.max(0, amount)));
}

// Intensity (three units) that yields `targetFloorE` directly below a fixture
// mounted `mountHeight` metres above the floor (inverse square law).
export function mountIntensity(targetFloorE, mountHeight) {
    return targetFloorE * (mountHeight * mountHeight);
}

export function rangeFor(mountHeight) {
    return Math.min(18, Math.max(6, 2.2 * mountHeight + 4));
}

// Emissive radiance of a fixture lens, compressed roughly tenfold compared to
// reality so that bloom stays controllable.
export function lensRadiance(intensityThree, lensArea) {
    if (!(lensArea > 0)) {
        return 0;
    }
    return Math.min(16, (intensityThree / lensArea) * 0.15);
}

export function srgbToLinear(c) {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

// Same transfer function as three.js `LinearToSRGB` (r185).
export function linearToSrgb(c) {
    return c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 0.41666) - 0.055;
}

function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
}

// Tanner Helland approximation of a black body colour, sRGB channels 0..1.
function kelvinToSrgbRaw(kelvin, out) {
    const t = Math.min(40000, Math.max(1000, kelvin)) / 100;
    let r;
    let g;
    let b;
    if (t <= 66) {
        r = 255;
        g = 99.4708025861 * Math.log(t) - 161.1195681661;
    } else {
        r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
        g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    }
    if (t >= 66) {
        b = 255;
    } else if (t <= 19) {
        b = 0;
    } else {
        b = 138.5177312231 * Math.log(t - 10) - 305.0447927307;
    }
    out.r = clamp01(r / 255);
    out.g = clamp01(g / 255);
    out.b = clamp01(b / 255);
    return out;
}

const scratchWhite = { r: 1, g: 1, b: 1 };
let cachedWhiteK = NaN;
const cachedWhite = { r: 1, g: 1, b: 1 };

function whiteLinear(whiteK) {
    if (whiteK !== cachedWhiteK) {
        kelvinToSrgbRaw(whiteK, scratchWhite);
        cachedWhite.r = Math.max(1e-6, srgbToLinear(scratchWhite.r));
        cachedWhite.g = Math.max(1e-6, srgbToLinear(scratchWhite.g));
        cachedWhite.b = Math.max(1e-6, srgbToLinear(scratchWhite.b));
        cachedWhiteK = whiteK;
    }
    return cachedWhite;
}

// Linear RGB colour of a black body at `kelvin`, white balanced to `whiteK`
// and normalised so that max(r, g, b) = 1. `out` may be any object with
// r/g/b fields (for example a THREE.Color, whose fields are linear).
export function kelvinToLinearRGB(kelvin, whiteK = LIGHT_UNITS.whiteBalanceK, out = { r: 0, g: 0, b: 0 }) {
    kelvinToSrgbRaw(kelvin, out);
    const white = whiteLinear(whiteK);
    const r = srgbToLinear(out.r) / white.r;
    const g = srgbToLinear(out.g) / white.g;
    const b = srgbToLinear(out.b) / white.b;
    const max = Math.max(r, g, b, 1e-6);
    out.r = r / max;
    out.g = g / max;
    out.b = b / max;
    return out;
}

// Linear RGB (0..1) → sRGB hex, identical to
// `new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace).getHex()`.
export function linearRGBToHex(r, g, b) {
    const R = Math.round(clamp01(linearToSrgb(clamp01(r))) * 255);
    const G = Math.round(clamp01(linearToSrgb(clamp01(g))) * 255);
    const B = Math.round(clamp01(linearToSrgb(clamp01(b))) * 255);
    return (R << 16) | (G << 8) | B;
}

// sRGB hex → linear RGB (0..1), the inverse of linearRGBToHex.
export function hexToLinearRGB(hex, out = { r: 0, g: 0, b: 0 }) {
    out.r = srgbToLinear(((hex >> 16) & 255) / 255);
    out.g = srgbToLinear(((hex >> 8) & 255) / 255);
    out.b = srgbToLinear((hex & 255) / 255);
    return out;
}

const scratchKelvin = { r: 0, g: 0, b: 0 };

// sRGB hex of a white balanced colour temperature (LightAnchor.color contract).
export function kelvinToHex(kelvin, whiteK = LIGHT_UNITS.whiteBalanceK) {
    kelvinToLinearRGB(kelvin, whiteK, scratchKelvin);
    return linearRGBToHex(scratchKelvin.r, scratchKelvin.g, scratchKelvin.b);
}

// Rec. 709 luminance of a linear colour.
export function luminance(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
