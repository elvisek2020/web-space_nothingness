// [D] Lighting and look (05 §3.6, 04 §4). Pure data module: no `three`, no DOM,
// relative imports only (render-budget.js is pure data too), so the pure modules
// of visuals/** import it in Vitest and in module workers.
//
// LOOK (04 §4.2: low/medium/high) is the source of truth of the v7 look:
// VISUALS_V7.quality[q] = { ...RENDER_BUDGET[q], ...LOOK[q] } (05 §3.6), and
// visualProfile() adds LOOK_TEST_OVERRIDES in the lean test profile only (?test=1
// without ?render=full; TEST-1). The legacy v6 look profiles were deleted after F2 (DEAD-1).
// Stream A owns pixelRatio, msaaSamples, shadows, anisotropy and the light budget
// (RENDER_BUDGET); stream D owns every key of LOOK. `ssao` (boolean) means
// "ambient occlusion on", whichever technique D uses.
import { RENDER_BUDGET } from "./render-budget.js";

function deepFreeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Object.keys(value)) {
            deepFreeze(value[key]);
        }
    }
    return value;
}

export const LIGHTING = Object.freeze({
    ambient: {
        color: 0xc7d7dd,
        intensityHigh: 1.55,
        intensityLow: 1.82,
    },
    hemisphere: {
        sky: 0xc9ecff,
        ground: 0x343e45,
        intensityHigh: 1.3,
        intensityLow: 1.5,
    },
    point: {
        normalIntensity: 3.55,
        emergencyIntensity: 4.8,
        range: 20,
        startIntensity: 4.2,
        startRange: 16,
        flickerBase: 3.5,
        flickerAmplitude: 1.2,
    },
    exposure: 1.15,
    brightness: {
        min: 50,
        max: 150,
        default: 100,
    },
    fog: {
        high: { near: 32, far: 92 },
        low: { near: 25, far: 74 },
    },
    materials: {
        wall: 0x657078,
        floor: 0x465159,
        prop: 0x56636b,
    },
});

// ---------------------------------------------------------------------------
// v7 look (visuals: "v7"), moved from visuals/look.js (D2/D3).

// Photometric units: configuration uses candela, nits and kelvin; three.js
// intensities are obtained by a single scale factor (04 §5.1).
export const LIGHT_UNITS = deepFreeze({
    candelaScale: 0.04,
    nitsScale: 0.04,
    whiteBalanceK: 5500,
    // Round 2 (realism critic): partial chromatic adaptation per sector. The white point of a
    // sector is lerp(whiteBalanceK, theme.mainK, adaptation) (photometry.js adaptedWhiteK), so a
    // 2700 K sector reads as warm white instead of a flat orange filter, and its cooler work
    // lights (theme.accentK) and the flashlight give the frame a second tone.
    adaptation: 0.7,
    // The flashlight adapts less (share of the sector adaptation): a 5600 K LED against a
    // sodium room stays a slightly cool white, not blue.
    flashlightAdaptation: 0.25,
});

// Quality profiles owned by D (04 §4.2). A owns pixelRatio, msaaSamples,
// shadows, anisotropy and the light budget in RENDER_BUDGET.
export const LOOK = deepFreeze({
    low: {
        ssao: false,
        aoMode: "off",
        bloomStrength: 0.22,
        bloomRadius: 0.40,
        bloomThreshold: 1.0,
        bloomScale: 0.25,
        textureSize: 512,
        textureSizeSecondary: 256,
        ormScale: 0.5,
        aa: "fxaa", // used only when msaaSamples === 0
        flashlightShadowSize: 0,
        shadowUpdateInterval: 0,
        meshCell: 2.0,
        bake: true,
        kitDensity: 0.45,
        decalsDynamic: 64,
        decalsStatic: 48,
        particlesSmoke: 160,
        particlesGlow: 256,
        // Contact shadows under props (static) and creatures (dynamic): visuals/fx/decals.js.
        contactShadows: { static: 256, dynamic: 32 },
        dustMotes: 0,
        lightCones: 0,
        emitters: 4,
        creatureShading: "standard", // MeshStandardMaterial, no clearcoat or sheen
        chromaticAberration: 0.0,
        grain: 0.030,
        vignette: 0.32,
        envMapSize: 128,
        maxDecalsPerSecond: 12,
    },
    medium: {
        ssao: true,
        aoMode: "gtao",
        gtao: {
            scale: 0.5, samples: 8, radius: 0.9, distanceExponent: 2, thickness: 1.0,
            distanceFallOff: 1.0, pdSamples: 8, pdRings: 2, pdRadius: 5, blend: 0.75,
        },
        // VIS-1: see LOOK.high (soft-knee high pass, only energy above the threshold blooms).
        bloomStrength: 0.10,
        bloomRadius: 0.18,
        bloomThreshold: 6.0,
        bloomKnee: 0.5,
        bloomScale: 0.5,
        textureSize: 1024,
        textureSizeSecondary: 512,
        ormScale: 1,
        aa: "smaa",
        flashlightShadowSize: 512,
        shadowUpdateInterval: 2,
        meshCell: 1.0,
        bake: true,
        kitDensity: 0.75,
        decalsDynamic: 192,
        decalsStatic: 128,
        particlesSmoke: 384,
        particlesGlow: 512,
        contactShadows: { static: 384, dynamic: 48 },
        dustMotes: 300,
        lightCones: 4, // VIS-2: a few faint shafts near the camera (fx/light-cones.js CONE_LIMITS)
        emitters: 8,
        creatureShading: "physical", // clearcoat, no sheen
        chromaticAberration: 0.0012,
        grain: 0.035,
        vignette: 0.34,
        envMapSize: 256,
        maxDecalsPerSecond: 24,
    },
    high: {
        ssao: true,
        aoMode: "gtao",
        // 12 / 8 samples instead of 04's 16 / 16: GTAO + denoise cost 1.6 ms on the reference
        // (M4, 1280×800, MSAA 4) with 16 / 16 and ≈ 1.15 ms with 12 / 8 at the same look (D6).
        gtao: {
            // Round 2: radius 0.9 m (was 0.5: too small for the corners of crate-sized props).
            scale: 0.5, samples: 12, radius: 0.9, distanceExponent: 2, thickness: 1.0,
            distanceFallOff: 1.0, pdSamples: 8, pdRings: 2, pdRadius: 6, blend: 0.90,
        },
        // VIS-1: bloom only around the fixture lenses (photometry.js lensRadiance ≤ 16): threshold
        // in exposed scene units (the chain divides it by the exposure each frame, ≈ 6.5 scene-
        // linear in S1), soft knee 0.5 × threshold, narrow radius. 0.32 / 0.55 / 1.0 with the
        // hard r185 high pass added ≈ 0.96 × the bright content as a milky veil (S1 docking:
        // mean 90.9 vs 27.8 without bloom).
        bloomStrength: 0.10,
        bloomRadius: 0.15,
        bloomThreshold: 6.0,
        bloomKnee: 0.5,
        bloomScale: 0.5,
        textureSize: 1024,
        // PERF-5: 512² for the secondary sets (was 1024²: 18 maps × 5.3 MB): GPU allocations at
        // 1280×800 drop from ≈ 300 MB to ≈ 230 MB (budget 256 MB, RENDER_BUDGET.gpuMemoryMB).
        // The four primary sets (hull, floor, ceiling, dark metal) keep 1024².
        textureSizeSecondary: 512,
        ormScale: 1,
        aa: "smaa", // not used together with MSAA from A
        flashlightShadowSize: 1024,
        shadowUpdateInterval: 1,
        meshCell: 1.0,
        bake: true,
        kitDensity: 1.0,
        decalsDynamic: 384,
        decalsStatic: 200,
        particlesSmoke: 768,
        particlesGlow: 1024,
        contactShadows: { static: 512, dynamic: 64 },
        dustMotes: 700,
        lightCones: 6, // VIS-2: was 24 additive cones, a wavy milky layer in hazy rooms
        emitters: 12,
        creatureShading: "physical-sheen", // clearcoat + sheen
        chromaticAberration: 0.0015,
        grain: 0.040,
        vignette: 0.35,
        envMapSize: 256,
        maxDecalsPerSecond: 40,
    },
});

// Lean test profile (`?test=1` without `?render=full`, TEST-1): smaller textures, no bake,
// no dressing, no static decals, dust, emitters or light cones. Shader programs stay
// identical because none of these values changes a program key. ?render=full draws the
// production content (workers, bake, dressing) so GPU gates and visual checks see the game.
export const LOOK_TEST_OVERRIDES = deepFreeze({
    textureSize: 128,
    textureSizeSecondary: 64,
    bake: false,
    kitDensity: 0,
    decalsStatic: 0,
    dustMotes: 0,
    emitters: 0,
    lightCones: 0,
});

// Photometric content of light anchors by kind (04 §5.3). Candela values are
// converted with LIGHT_UNITS.candelaScale.
export const ANCHOR_LIGHTING = deepFreeze({
    ceilingInset: 0.22, // ceiling fixtures hang 0.22 m below the ceiling
    highbayAbove: 7, // ceilings higher than this get "highbay" fixtures
    wall: { candela: 120, kelvin: 3500, range: 7, distribution: 0.6, tiltDeg: 30 },
    emergency: { range: 6, distribution: 0.6 },
    console: { candela: 8, color: 0x5fd8ff, range: 3, distribution: 2.0 },
    spot: { candela: 600, range: 14, distribution: 2.0, priority: 1 },
    ceiling: { distribution: 1.0 },
    core: { candela: 900, range: 18, color: 0xff3355, priority: 2 },
});

const AMBER = 0xff8a2a;
const RED = 0xff2a1a;

// Shared defaults of all sector themes (04 §5.2).
export const THEME_DEFAULTS = deepFreeze({
    wallCd: 120,
    contrast: 1.06,
    power: [1, 1, 1],
});

function theme(key, sector, values) {
    const { grade, ...rest } = values;
    return {
        key,
        sector,
        wallCd: THEME_DEFAULTS.wallCd,
        // White point the sector's light colours are balanced to (partial adaptation).
        whiteK: Math.round(LIGHT_UNITS.whiteBalanceK + (values.mainK - LIGHT_UNITS.whiteBalanceK) * LIGHT_UNITS.adaptation),
        // Second colour temperature: a share of the working ceiling fixtures (replacement
        // tubes, work lights) burns at accentK instead of mainK.
        accentK: values.mainK,
        accentRatio: 0,
        ...rest,
        grade: {
            slope: grade.slope,
            offset: grade.offset,
            power: [...THEME_DEFAULTS.power],
            saturation: grade.saturation,
            contrast: THEME_DEFAULTS.contrast,
        },
    };
}

// Lighting themes of the 9 sectors, index = sector number - 1 (04 §5.2).
// `growLight` (greenhouse rooms) and `mainColor` are D extensions of the
// LightingTheme interface: a share of ceiling anchors gets an explicit sRGB
// colour instead of the `mainK` temperature.
export const VISUAL_THEMES = deepFreeze([
    // VIS-1: 4900 K and a nearly neutral grade (was 4300 K, slope [1.02, 1.00, 0.97]): against
    // the 5500 K white balance the 4300 K fixtures tinted every surface of the first sector
    // beige, which together with the bloom veil read as a sepia haze.
    theme("dock", 1, {
        mainK: 4900, accentK: 5800, accentRatio: 0.2, floorE: 0.90, deadRatio: 0.15, faultyRatio: 0.10,
        emergency: { color: AMBER, cd: 60, flicker: "pulse" },
        fog: { color: 0x07090b, density: 0.022 }, ambientFloor: 0.018, haze: false,
        emitters: { steam: 0.2, sparks: 0.1 },
        grade: { slope: [1.01, 1.00, 0.99], offset: [0.002, 0.001, 0], saturation: 1.03 },
    }),
    theme("storage", 2, {
        mainK: 6500, accentK: 4800, accentRatio: 0.22, floorE: 0.70, deadRatio: 0.30, faultyRatio: 0.15,
        emergency: { color: RED, cd: 50, flicker: "pulse" },
        fog: { color: 0x06080c, density: 0.026 }, ambientFloor: 0.014, haze: true,
        emitters: { steam: 0.5, sparks: 0.1 },
        grade: { slope: [0.96, 1.00, 1.05], offset: [-0.002, 0, 0.006], saturation: 0.95 },
    }),
    theme("lab", 3, {
        mainK: 5000, accentK: 6000, accentRatio: 0.15, floorE: 1.20, deadRatio: 0.08, faultyRatio: 0.05,
        emergency: { color: RED, cd: 40, flicker: "pulse" },
        fog: { color: 0x070a09, density: 0.018 }, ambientFloor: 0.022, haze: false,
        emitters: { steam: 0.2, sparks: 0.1 },
        grade: { slope: [0.98, 1.02, 1.00], offset: [0, 0, 0], saturation: 1.00 },
    }),
    theme("greenhouse", 4, {
        mainK: 4000, accentK: 5000, accentRatio: 0.2, floorE: 0.80, deadRatio: 0.10, faultyRatio: 0.10,
        emergency: { color: AMBER, cd: 50, flicker: "pulse" },
        fog: { color: 0x0b0f0a, density: 0.032 }, ambientFloor: 0.020, haze: true,
        emitters: { steam: 1.0, sparks: 0.1 },
        grade: { slope: [1.00, 1.03, 0.96], offset: [0, 0.005, 0], saturation: 1.10 },
        roomOverrides: {
            // VIS-9: a third of the fixtures as grow lights (was half: purple room, neon plants).
            greenhouse: { growLight: { color: 0xff4fd8, ratio: 0.3 } },
        },
    }),
    // VIS-1: 3300 K and a milder warm grade (was 2700 K, slope [1.05, 1.00, 0.92]): the sodium
    // tone stays, but the sector is no longer a single orange hue.
    theme("service", 5, {
        mainK: 3300, accentK: 4200, accentRatio: 0.3, floorE: 0.60, deadRatio: 0.40, faultyRatio: 0.20,
        emergency: { color: AMBER, cd: 60, flicker: "pulse" },
        fog: { color: 0x0a0806, density: 0.026 }, ambientFloor: 0.012, haze: true,
        emitters: { steam: 0.2, sparks: 1.0 },
        grade: { slope: [1.02, 1.00, 0.97], offset: [0, 0, 0], saturation: 0.92 },
    }),
    theme("cupola", 6, {
        mainK: 6500, accentK: 4800, accentRatio: 0.2, floorE: 0.70, deadRatio: 0.10, faultyRatio: 0.05,
        emergency: { color: RED, cd: 40, flicker: "pulse" },
        fog: { color: 0x060a12, density: 0.016 }, ambientFloor: 0.020, haze: false,
        emitters: { steam: 0.2, sparks: 0.1 },
        grade: { slope: [0.96, 1.00, 1.06], offset: [0, 0, 0.004], saturation: 1.00 },
    }),
    theme("hangar", 7, {
        mainK: 4000, accentK: 5000, accentRatio: 0.25, floorE: 0.80, deadRatio: 0.20, faultyRatio: 0.10,
        emergency: { color: AMBER, cd: 60, flicker: "alarm" },
        fog: { color: 0x0a0907, density: 0.016 }, ambientFloor: 0.016, haze: true,
        emitters: { steam: 0.2, sparks: 0.1 },
        grade: { slope: [1.02, 1.00, 0.97], offset: [0, 0, 0], saturation: 0.92 },
        roomOverrides: {
            // Round 2: sodium high bays at 3000 K (was 2200 K: the hangars were one flat orange).
            hangar: { mainK: 3000 },
        },
    }),
    // VIS-1: the bloom veil had added a constant lift that mattered most in the dark sectors
    // (S8 control room mean 43 → 18, S9 engineering 13 → 5 / 255 without it): their fixtures
    // are stronger now (floorE 0.55 → 0.8 and 0.40 → 0.6, S9 with fewer dead fixtures).
    theme("command", 8, {
        mainK: 3500, accentK: 4700, accentRatio: 0.25, floorE: 0.80, deadRatio: 0.20, faultyRatio: 0.10,
        emergency: { color: RED, cd: 50, flicker: "alarm" },
        fog: { color: 0x0b0709, density: 0.024 }, ambientFloor: 0.014, haze: false,
        emitters: { steam: 0.2, sparks: 0.5 },
        grade: { slope: [1.00, 0.98, 1.02], offset: [0.004, 0, 0], saturation: 1.02 },
    }),
    theme("reactor", 9, {
        mainK: 2700, accentK: 4200, accentRatio: 0.3, floorE: 0.60, deadRatio: 0.38, faultyRatio: 0.25,
        emergency: { color: RED, cd: 50, flicker: "alarm" },
        fog: { color: 0x0c0707, density: 0.030 }, ambientFloor: 0.016, haze: true,
        emitters: { steam: 0.8, sparks: 1.0 },
        // Round 2: was slope [1.08, 0.95, 0.95], saturation 1.12: on top of 2700 K fixtures the
        // whole sector was a single saturated orange (centre crop R/B 4–19).
        grade: { slope: [1.03, 0.99, 0.97], offset: [0.003, 0, 0], saturation: 1.0 },
    }),
]);

// Effects of `Room.lightProfile` and `Room.tags` on a room theme (04 §5.2).
export const ROOM_LIGHT_RULES = deepFreeze({
    flickerFaultyRatio: 0.7,
    damagedFaultyBonus: 0.3,
    damagedSparksScale: 2,
    ventSteamScale: 2,
});

// Flashlight (04 §5.6): spot 0 of the light pool, cookie texture, lag behind the camera.
export const FLASHLIGHT = deepFreeze({
    // Round 2 (realism critic): a hot spot with a wide spill instead of a flat disk with a hard
    // rim. The cookie (visuals/textures/maps.js COOKIE_PROFILE) carries the profile: a ≈ 9° hot
    // core, a corona to ≈ 26° and a 5–8 % spill out to the 76° cone. 2200 cd with decay 1.7
    // keeps a wall in 10–12 m readable (E ≈ 1.3–1.7, was 0.4–0.56 with 1400 cd and decay 2).
    candela: 2200,
    kelvin: 5600,
    angleDeg: 38,
    penumbra: 0.3,
    range: 40,
    decay: 1.7,
    // Mounted under the barrel, close to the view axis (was [0.22, −0.20, −0.10]: on a wall
    // right in front the spot sat in the bottom right corner, away from the crosshair).
    offset: [0.12, -0.12, -0.05],
    // Toe-in: the cone axis meets the view axis at the first surface along the beam, clamped
    // to this range (m), so the hot spot stays on the crosshair at every distance.
    converge: { min: 1.2, max: 12, rate: 10 },
    lagRate: 16, // 1/s, slerp towards the camera orientation
    bobFollow: 0.6, // share of the head bob the flashlight follows
    shadow: { near: 0.2, bias: -0.00025, normalBias: 0.035, radiusHigh: 2.5, radiusMedium: 1.5 },
    cookieSize: 256,
    toggleFade: 0.06,
    defaultOn: true,
    // Near-surface dimming (D6, VIS-5): below near.range metres to the first surface along the
    // beam the intensity scales with (d / range)^decay, not below near.min, so the hot spot on
    // a wall right in front keeps the illuminance it has at near.range. Probed every
    // probeFrames frames with collision.raycastCircle (walls, closed doors and low props such
    // as consoles; hasLineOfSight + bisection when the collision has no raycast), smoothed at
    // rate 1/s. Round 2: min 0.2 (was 0.06, which dimmed the whole cone, spill included, to
    // nothing as soon as a prop stood in the beam); the cookie profile limits the burnt area.
    // REN-1 (hotfix v7.1): the beam recovers at rateUp 1/s (it dims at `rate`): when the surface
    // in front goes away (a door opened, the player turned from a wall) the far side is not left
    // underlit for a quarter of a second. doorLeaves: a door dims the beam exactly while its leaf
    // stands in it (render/flashlight.js#leafDistance), not by the collision state.
    near: { range: 3.5, min: 0.2, probeFrames: 3, rate: 8, rateUp: 24, doorLeaves: true, steps: [0.6, 1.0, 1.5, 2.1, 3.0, 3.5], bisect: 4 },
    // The exposure intentionally ignores the flashlight (04 §5.8): its displayed brightness
    // would then grow with the auto exposure (0.8–1.8). Intensity × (1 / exposure)^exposurePower:
    // in a dark room (exposure ≈ 2) the displayed spot grows by ≈ 1.2 only.
    exposurePower: 0.7,
    // Bounce fill without a light (round 2): the light the lit surface throws back raises the
    // pool's hemisphere light (uniforms only; the light count never changes). Irradiance at the
    // player ≈ gain × I × fluxSr × albedo / (π d²), d = distance to the lit surface (≥ minDistance,
    // probed up to `range` m), never above `max`. fluxSr = the cone's flux per unit of axial
    // intensity (integral of the cookie profile); `back` = share for surfaces facing the player.
    bounce: { gain: 1.0, fluxSr: 0.26, albedo: 0.4, minDistance: 1.2, range: 14, max: 0.22, back: 0.4, rate: 6 },
});

// Post-processing of the v7 look (04 §9): tone mapping, exposure, the final pass
// ("output": grading, vignette, grain, aberration, hit effects) and the scene pass.
// Profile-dependent values (gtao, bloom*, aa, grain, vignette, chromaticAberration)
// live in LOOK[q]; these are shared by all profiles.
export const POST = deepFreeze({
    toneMapping: "agx", // renderer.toneMapping of the v7 look (THREE.AgXToneMapping), constant per session
    // Scene-referred exposure on top of renderer.toneMappingExposure (A: LIGHTING.exposure ×
    // brightness): auto exposure of the lighting rig (0.8–1.8) × exposureBias. VIS-1: 1.3 (was
    // 1.0): the bloom veil had lifted every pixel by ≈ 0.96 × the bright content; without it the
    // frame needs a third more exposure (S1 docking mean 45/255, start 97, lab 55 on M4).
    exposureBias: 1.3,
    // Global grading multipliers on top of the sector theme (AgX base is flat, 04 §9.3).
    grade: { contrast: 1.15, saturation: 1.1 },
    // Black lift of the brightness setting (50–150 %): lift = clamp((b − 1) × scale, min, max).
    userLift: { scale: 0.05, min: -0.012, max: 0.025 },
    hit: {
        damageBase: 0.25, // uDamage += min(damageMax, damageBase + amount × damagePerHp)
        damagePerHp: 1 / 50,
        damageMax: 0.8,
        damageDecay: 3.5, // 1/s, exponential
        heal: 0.6,
        healDecay: 2.0,
        healMaxStep: 40, // larger hp jumps are resets (new run, upgrade), not heals
        lowHpStart: 0.35, // uDesaturate = clamp((lowHpStart − hp/maxHp) / lowHpStart, 0, desaturateMax)
        desaturateMax: 0.6,
    },
    // StationScenePass: renders into the VFX and VIEWMODEL layers only when objects live
    // there; the layer census runs every `layerCensusFrames` frames (no allocations).
    layerCensusFrames: 30,
    // VIS-4: 62° (was 52°): with the game's 72° FOV the weapon was magnified tan 36° / tan 26° ≈ 1.49×.
    viewmodel: { fov: 62, near: 0.01, far: 5 },
});

// Effects of the v7 look (04 §10, D9). Colours are linear RGB multipliers (HDR > 1 feeds
// the bloom); sizes in metres; lights in candela (× LIGHT_UNITS.candelaScale in code).
export const FX = deepFreeze({
    atlasSize: 512, // particle and decal atlases (tests: atlasSizeTest)
    atlasSizeTest: 128,
    impact: {
        pulse: { decal: "pulseScorch", sparks: 6, sparkColor: [0.55, 1.6, 2.2], sparkEnd: [1.4, 0.45, 0.08],
            sparkLife: [0.25, 0.5], sparkSpeed: [2.2, 4.8], flash: true, light: { candela: 300, life: 0.05, color: 0x8ff6ff } },
        shotgun: { decal: "bulletHole", sparks: 4, sparkColor: [2.4, 1.3, 0.45], sparkEnd: [1.2, 0.35, 0.05],
            sparkLife: [0.2, 0.4], sparkSpeed: [2, 4.2], dust: 2 },
        flamethrower: { decal: "soot", decalChance: 0.25, decalsPerSecond: 4, embers: 3 },
        flesh: { droplets: 8, acidDecalChance: 0.5, dropletColor: [0.3, 0.6, 0.06] },
    },
    explosion: {
        light: { candela: 6000, life: 0.6, tau: 0.18, color: 0xff7a2f, range: 14 },
        fireball: 18, smoke: 24, sparks: 54, blastMark: 2.4,
        // VIS-7: fireball sprites grow to min(fireballSize, fireballRoomShare × the room's narrow
        // side) and start at HDR ≤ 3 (was 2.2 m and (6, 2.6, 0.7): orange rectangles cut by the
        // corridor walls under a strong bloom).
        // Round 2: 3 m fireball in two phases (a white-hot flash of `flash.life` s, then the
        // orange ball that turns into dark smoke), more sparks and fragments, dark dust.
        fireballSize: 3.0, fireballRoomShare: 0.6, fireballColor: [3.0, 1.3, 0.35],
        flash: { life: 0.07, size: 1.5, color: [9, 7.5, 5] },
        dust: { grey: 0.14, alpha: 0.38 },
        traumaRange: 14, trauma: 0.9,
    },
    // VIS-7: flamethrower stream. render/projectile-renderer.js draws one tongue per projectile:
    // it grows from size[0] to size[1] m and cools yellow → orange → dark red over `length` m of
    // flight (the projectiles fly ≈ 9 m). The projectiles start at the eye, so in first person
    // every tongue sat on the crosshair as one ball: the tongues are drawn `muzzle` metres to
    // the right / up of their path (camera space: the nozzle of the viewmodel) and converge
    // onto it within `converge` m. Fx.flameTrail fills the 1.3 m gaps between the tongues with
    // short-lived additive fire puffs (firePerSecond, life, size × the tongue, share of the
    // projectile speed, brightness) and adds the smoke towards the end.
    // Round 2: tracers of the pulse rifle and the shotgun (render/projectile-renderer.js
    // TRACER_LOOK): camera-space offset of the muzzle (right, up; m), the distance over which
    // a streak converges onto the projectile's real path, and the flight before it shows.
    tracer: { muzzle: [0.13, -0.14], converge: 7, hideBefore: 0.35 },
    flame: {
        length: 6.5, size: [0.12, 0.9], stretch: 1.8,
        colors: [[1.0, 0.5, 0.1], [0.9, 0.26, 0.04], [0.28, 0.045, 0.01]],
        tongue: 0.3, // brightness of the round tongue glows (the fire puffs carry the look)
        muzzle: [0.17, -0.2], converge: 3.2,
        firePerSecond: 110, fireLife: [0.24, 0.44], fireSize: [0.9, 2.2], fireSpeed: 0.55, fireColor: 0.6,
        // Round 2: the continuous stream (Fx.flameStream): puffs per shot from the nozzle
        // (`start` m ahead of the eye), speed (m/s), life (s), size from → to (m), lateral
        // spread (share of the speed), distance where the stream meets the crosshair, HDR
        // colours hot → cool.
        stream: {
            puffs: 9, start: 0.75, speed: [12.5, 16.5], life: [0.3, 0.5], size: [0.09, 0.8], spread: 0.09,
            converge: 8, drag: 0.9, gravity: -1.4, hot: [3.4, 1.9, 0.55], cool: [0.75, 0.13, 0.02],
            near: { puffs: 6, speed: [4.5, 9], life: [0.12, 0.22], size: [0.11, 0.36] },
        },
        fireSpread: 1.3, // m: puffs start up to this far behind their tongue (the gap between two shots)
        smokePerSecond: 36, smokeChance: 0.55, smokeFrom: 0.35, smokeSize: [0.25, 0.4], smokeLife: [1.1, 1.8],
    },
    impactGlowMaxLife: 0.12, // s: no impact flash star lives longer
    acid: { droplets: 10, steamSeconds: 1.5, steamInterval: 0.1, steamPerTick: 3 },
    death: { fragments: 12, acidSize: [0.6, 1.2], steamSeconds: 2 },
    steam: { color: [0.85, 0.88, 0.9, 0.12], size: [0.3, 1.4], life: 2.5, speed: 1.5 },
    emitterSparks: { count: 20, light: { candela: 400, life: 0.08, color: 0xffc27a } },
    legacyBurstScale: 0.8, // share of a legacy createParticleBurst count drawn by the pool
    spritePool: 64, // free pooled sprite materials per kind (glow, smoke), refilled at every sector start
    burstHandles: 96,
    hissSlots: 12,
    staticDecalsPerRoom: [1, 6],
});

// Camera effects (04 §11.1). shake/punch/fovKick scale with settings.cameraShake (0–1);
// headBob off with settings.headBob === false. CameraFX is off in test mode.
export const CAMERA_FX = deepFreeze({
    bob: { stepLength: 2.4, vertical: 0.025, lateral: 0.015, rollDeg: 0.35, fadeRate: 8, maxSpeed: 7.2 },
    shake: { yawDeg: 1.2, pitchDeg: 1.0, rollDeg: 2.0, offset: 0.025, frequency: 18, decay: 1.25 },
    fovKick: { damageDeg: -1.5, explosionDeg: 2.5, shotgunDeg: 1.2, returnRate: 6 },
    punch: { pulseDeg: 0.35, shotgunDeg: 2.2, recover: 0.18 },
    trauma: { hitBase: 0.12, hitPerHp: 1 / 60, hitMax: 0.6, landed: 0.35, landedRange: 10 },
});

// Procedural viewmodels (04 §11.2, D10): sway, walk figure eight and recoil springs.
export const VIEWMODEL_FX = deepFreeze({
    // VIS-7: flame at the flamethrower's nozzle while firing (the viewmodel's flash quad with a
    // flame tile): HDR colour, alpha, size range (m), metres in front of the nozzle, frames it
    // stays after a shot (a shot every 75 ms ≈ 4.5 frames at 60 fps: continuous while firing).
    nozzleFlame: { color: [3.0, 1.5, 0.45], alpha: 0.9, size: [0.13, 0.2], ahead: 0.08, frames: 14 },
    // Muzzle flash star (2 frames): size in metres per weapon.
    flashSize: { pulse: 0.2, shotgun: 0.34 },
    // VIS-4: lower and further right with less yaw, so the left side of the receiver shows
    // instead of the top cover (was [0.18, −0.21, −0.46] and yaw 0.1).
    // Round 2: further away and lower (was [0.2, −0.25, −0.44]: the rifle covered ≈ 42 % of
    // the width and 39 % of the height of the view).
    position: [0.235, -0.275, -0.57], // weapon root in the viewmodel camera's space (m)
    rotation: [0.025, 0.05, 0], // radians (pitch up, yaw towards the crosshair)
    sway: { maxOffset: 0.04, maxDeg: 3, omega: 10, perPixel: 0.0009 },
    walk: { x: 0.012, y: 0.008 },
    switchSeconds: 0.25,
    recoil: {
        pulse: { back: 0.025, pitchDeg: 1.6, yawDeg: 0.4, omega: 18 },
        shotgun: { back: 0.09, pitchDeg: 8, yawDeg: 1.0, omega: 12 },
        flamethrower: { back: 0.004, pitchDeg: 0.3, yawDeg: 0, omega: 30, vibration: true },
    },
    pump: { distance: 0.1, seconds: 0.35, delay: 0.12 },
    shells: { capacity: 16, life: 2, gravity: 9.8, restitution: 0.35 },
    heat: { finsPower: 3 },
    display: { width: 128, height: 64 },
});

// Procedural sound atmosphere of the v7 look (04 §15, D12; visuals/audio/atmosphere.js).
// Gains are linear amplitudes into GameAudio.master (which carries volume and mute).
export const ATMOSPHERE = deepFreeze({
    gain: 1,
    // Reverb classes by Room.kind (04 §15); unknown kinds use "hall".
    reverb: {
        small: { rt60: 0.45, preDelay: 0.006, damping: 0.55, width: 0.55, early: false },
        corridor: { rt60: 0.9, preDelay: 0.01, damping: 0.5, width: 0.7, early: true },
        hall: { rt60: 1.8, preDelay: 0.018, damping: 0.42, width: 0.85, early: false },
        huge: { rt60: 2.6, preDelay: 0.026, damping: 0.35, width: 0.95, early: false },
    },
    reverbKinds: {
        small: ["lab", "command", "airlock", "medbay", "quarters", "start"],
        corridor: ["corridor", "junction", "shaft"],
        hall: ["hall", "storage", "cupola", "greenhouse", "service", "boss"],
        huge: ["hangar", "reactor"],
    },
    crossfadeSeconds: 0.8,
    earlyReflections: [0.007, 0.0102, 0.0131, 0.0164, 0.0198, 0.023], // s (corridors)
    reverbReturn: 0.55, // wet level into the bus
    // Bed: ventilation (brown noise loop), mains hum, distant creaks, sector layer.
    vent: { seconds: 4, lowpass: 220, gain: 0.05 },
    hum: { frequencies: [55, 110, 165], weights: [1, 0.5, 0.3], gain: 0.012 },
    creak: { interval: [9, 24], seconds: [2, 4], from: 80, to: 40, q: 6, gain: 0.07, wet: 0.8 },
    sector: {
        reactor: { kind: "hum", frequency: 32, lfo: 0.5, depth: 0.6, gain: 0.03 },
        greenhouse: { kind: "drips", interval: [0.3, 2], frequency: [1400, 2600], seconds: 0.06, gain: 0.012, wet: 0.85 },
        hangar: { kind: "wind", band: [180, 620], q: 0.8, lfo: 0.07, gain: 0.035 },
    },
    // Positional loops of the nearest sources (fixed slots, no node allocation while playing).
    positional: {
        slots: 6,
        range: 14,
        reselectSeconds: 0.5,
        fadeSeconds: 0.2,
        refDistance: 1.5,
        rolloff: 1.2,
        wet: 0.3,
        buzz: { frequency: 120, band: 2400, q: 3, gain: 0.02 },
        steam: { highpass: 3000, lfo: 0.35, sweep: 900, gain: 0.03 },
        sparks: { band: 3500, q: 1, gain: 0.04, rate: 9 },
        terminal: { chirp: [1200, 2400], lowpass: 4000, gain: 0.008, rate: 1.5 },
    },
    // Footsteps from CameraFX's bob phase (one step per π); own budget of 2 voices.
    steps: {
        voices: 2,
        minAmplitude: 0.3,
        noise: { band: 900, q: 1.2, seconds: 0.04, gain: 0.05 },
        thump: { frequency: 80, seconds: 0.06, gain: 0.08 },
        grate: { bands: [1800, 2600, 3900], q: 18, seconds: 0.15, gain: 0.05 },
        detune: 0.08,
    },
});

// ---------------------------------------------------------------------------
// Shared material and effect constants of the plain factories (render/materials.js, textures.js).

export const VISUALS = Object.freeze({
    environmentIntensity: 0.72,
    materials: {
        wall: { metalness: 0.58, roughness: 0.48, envMapIntensity: 0.7 },
        floor: { metalness: 0.66, roughness: 0.62, envMapIntensity: 0.65 },
        trim: { metalness: 0.76, roughness: 0.3, envMapIntensity: 0.9 },
        crate: { metalness: 0.52, roughness: 0.56, envMapIntensity: 0.68 },
        barrel: { metalness: 0.64, roughness: 0.3, clearcoat: 0.45 },
        alien: {
            metalness: 0.08,
            roughness: 0.28,
            clearcoat: 0.9,
            clearcoatRoughness: 0.17,
        },
    },
    emissive: {
        stripIntensity: 2.25,
        fixtureIntensity: 2.7,
        displayIntensity: 2.35,
        eyeIntensity: 3.2,
        projectileIntensity: 4.2,
    },
    particles: {
        deathHigh: 32,
        deathLow: 14,
        explosionHigh: 54,
        explosionLow: 22,
        smokeHigh: 18,
        smokeLow: 8,
    },
    debug: {
        sampleFrames: 120,
        targetFps: 60,
        maxDrawCalls: 650,
        maxTextures: 64,
    },
});

// ---------------------------------------------------------------------------
// v7 composition (05 §3.6).

// R-A1 (04 §4.3): recommended budget for the new medium profile, used only until
// stream A adds RENDER_BUDGET.medium (A's values win as soon as they exist).
export const MEDIUM_BUDGET_FALLBACK = deepFreeze({
    pixelRatio: 1.25,
    anisotropy: 4,
    msaaSamples: 0,
    shadows: true,
});

/** RENDER_BUDGET of a quality ("low" | "medium" | "high"); unknown names fall back to high. */
export function renderBudgetFor(quality) {
    if (RENDER_BUDGET[quality]) return RENDER_BUDGET[quality];
    return quality === "medium" ? MEDIUM_BUDGET_FALLBACK : RENDER_BUDGET.high;
}

export const QUALITY_NAMES = deepFreeze(["low", "medium", "high"]);

/** VISUALS_V7.quality[q] = { ...RENDER_BUDGET[q], ...LOOK[q] } for the v7 look. */
export const VISUALS_V7 = deepFreeze({
    quality: Object.fromEntries(QUALITY_NAMES.map((quality) => [
        quality,
        { ...renderBudgetFor(quality), ...LOOK[quality] },
    ])),
});

/**
 * Composed quality profile of the v7 look: VISUALS_V7.quality[q] (unknown names → high), plus
 * LOOK_TEST_OVERRIDES when `test` is set. Callers pass test = the lean test profile
 * (ctx.flags.test && !ctx.flags.fullRender), so ?render=full draws the production content.
 * `visuals` is accepted for old call sites and ignored (only "v7" exists since F2).
 * @param {string} quality "low" | "medium" | "high"
 * @param {{ visuals?: string, test?: boolean }} [options]
 * @returns {object} frozen profile
 */
export function visualProfile(quality, { test = false } = {}) {
    const base = VISUALS_V7.quality[quality] ?? VISUALS_V7.quality.high;
    return test ? Object.freeze({ ...base, ...LOOK_TEST_OVERRIDES }) : base;
}
