import * as THREE from "three";
import { MAX_LIGHTS_PER_FRAGMENT, lightBudgetFor } from "../config/render-budget.js";

/**
 * FixedLightPool — a constant set of lights for the whole session (redesign v7, stream A).
 *
 * Every light is created once in the constructor, added to the scene and never removed
 * until dispose(). Inactive lights keep `visible = true` and only drop to `intensity = 0`,
 * so the light counts that three.js bakes into program keys (numPointLights,
 * numSpotLights, numPointLightShadows, ...) never change and no shader is recompiled.
 *
 * Interface: 05-architektura-testy.md §4.4 (LightPool). Implementation and budget:
 * 01-vykon.md §4.2. Backwards compatible extensions:
 *   - setRoomFilter(roomIds)                 (01 §4.2, room visibility)
 *   - onAnchorAssigned(anchorId, assigned)   (01 §4.2, hook for stream D)
 *   - setAmbient / setHemisphere             (04 R-A2, uniforms only)
 *   - anchor.powerScale and anchor.priority read live, TransientRequest.falloff / tau,
 *     updateTransient(handle, patch)         (04 R-A3)
 *   - setFlickerFunctions({ flickerFactor, anchorPhase })   (04 R-A4 injection point)
 *   - light.layers.enableAll()               (04 R-A8)
 *   - attachTransientAt(position, request)   stationary flash (explosions, impacts)
 *   - isTransientLit(handle), stats().transientBindings, kind = "fixed"
 *   - REN-1 (hotfix v7.1): anchors are scored with a look-ahead of the viewer's movement,
 *     lit slots move to new anchors one group at a time (LIGHT_POOL_TUNING.switchGroup) and
 *     the assignment runs at once when a lit anchor's room leaves the room filter; lookAhead()
 *   - REN-1 (second pass): setFocus(roomId, entries) → key lights. The fixture that gives the
 *     most light in the viewer's room, and in the room behind a door the viewer walks to or
 *     looks through, always holds a slot, and gets it fast (keyFadeOutS), so a room is lit
 *     before the viewer steps into it; getKeyAnchorIds(), focusState()
 *   - REN-1 (second pass): a faulty fixture never takes the whole picture with it. Its light
 *     dips only as far as the other lit slots can carry the view (flickerKeepShare); flickerFloor
 *
 * Transient lights are *bindings* (A1): attachTransient(object, request) says "this object
 * emits this light" until detach(object) or the end of `life`. The binding holds one of the
 * pointTransient slots only
 * while it emits: the object is visible and in the scene and its current intensity is > 0.
 * A binding that loses its slot (object left the scene, intensity 0, taken by a stronger
 * request) keeps its handle and takes a slot again as soon as one is free or held by a
 * lower priority. That keeps every light site of the game unchanged: pooled projectile and
 * acid meshes light up again when they re-enter the scene, an idle muzzle (intensity 0)
 * does not block a slot, and updateTransient works on the handle at any time.
 *
 * The module is pure with respect to the game: it only imports three.js and the pure
 * budget data in config/render-budget.js, so it runs in Node unit tests over a bare
 * THREE.Scene.
 */

/**
 * Light budgets per profile, from config/render-budget.js (RENDER_BUDGET.lights,
 * shadowMapSize, tierOverrides.integrated). pointStatic + pointTransient + spot is capped
 * at MAX_LIGHTS_PER_FRAGMENT.
 */
export const DEFAULT_LIGHT_BUDGETS = Object.freeze({
    high: lightBudgetFor("high"),
    integrated: lightBudgetFor("high", { tier: "integrated" }),
    low: lightBudgetFor("low"),
});

export { MAX_LIGHTS_PER_FRAGMENT };

/** Tunables of the pool (01 §4.2). */
export const LIGHT_POOL_TUNING = Object.freeze({
    assignIntervalS: 0.25,      // anchor assignment runs 4x per second
    hysteresisM: 2.0,           // an anchor that already holds a slot is treated as 2 m closer
    emergencyBonusM: 3.0,       // kind "emergency" or flicker "alarm"
    priorityBonusM: 3.0,        // per anchor.priority level (04 R-A3)
    candidateMarginM: 25,       // candidate when distance <= range + margin
    fadeS: 0.2,                 // fade out / fade in when a slot changes anchor
    initialAnchorCapacity: 512, // work arrays are preallocated for this many anchors
    spotShadowNear: 0.3,
    spotShadowFar: 24,
    spotShadowBias: -0.0004,
    spotShadowNormalBias: 0.03,
    pointShadowMapSize: 512,    // only used when budget.shadowPoint > 0
    defaultFlashLifeS: 0.1,     // attachTransientAt without life
    maxBindings: 256,           // transient bindings kept at once (oldest unlit one is evicted)
    // PERF-3: visibility of a bound object's ancestors up to this depth (room culling hides
    // the room group, not the light point), out-of-range bindings and same-priority takeover.
    visibleDepth: 6,
    transientAcquireMarginM: 8, // a binding farther than range + margin from the camera waits
    transientReleaseMarginM: 12, // … and a lit one farther than range + this releases its slot
    takeoverRatio: 0.7,         // a waiting binding takes a same-priority slot when ≤ 70 % of
    takeoverMinM: 3,            // the holder's distance and at least 3 m closer (never slot 0)
    // REN-1 (hotfix v7.1): the anchors lead a moving viewer. Anchors are scored from the
    // viewer's position and from where the viewer will be in lookAheadS (at most
    // lookAheadMaxM ahead); while moving, anchors that are only near the present position
    // count as up to lookAheadBiasM farther. A slot moves to a new anchor through zero
    // (fade out, jump, fade in: ≈ 0.4 s plus the assignment interval), so with a score from
    // the present position alone the lights of a room came on up to 0.65 s after the player
    // had run into it, while the lights behind were already fading: the picture sank by
    // half at the doors ("all lights go out at once").
    lookAheadS: 0.55,
    lookAheadMaxM: 4.5,
    lookAheadBiasM: 1.5,
    velocityTauS: 0.12,         // smoothing of the viewer's velocity
    teleportM: 2.5,             // a larger jump in one update is not movement (new sector, tests)
    // REN-1: lit slots that may fade out for a move to another anchor at the same time:
    // one per `switchGroup` static slots (high 6 → 2, low 3 → 1). When the viewer changed
    // rooms, most slots moved at once and the sum of the static lights fell to a third for
    // ≈ 0.3 s. The others stay lit on their old anchor until their turn; the nearest new
    // anchor goes first. Second pass: a slot counts as away until its new anchor is
    // transitSettledFade faded in (see _startSwitches).
    switchGroup: 3,
    transitSettledFade: 0.75,
    // REN-1, second pass (the verification still found rooms that were dark for 0.2–0.5 s after
    // the player had walked in). Key lights: the roomKeys fixtures that give the most light
    // (see keySoftM) in the viewer's room and the best one of each "entry" room hold slots
    // ahead of every other anchor: the main lights of the room the viewer is in, then the
    // main light of the room the viewer is about to enter, then the accents (emergency lamps
    // with their 3 m bonus) and whatever else is near. An entry is a door of the viewer's room within entryRadiusM that the
    // viewer walks towards (speed ≥ entryMinSpeed m/s, cosine to the door ≥ entryTowardCos); it
    // stays one while the viewer stands in front of the open door and does not walk away
    // (cosine > entryAwayCos): the room behind it is about to be entered. One entry per
    // entryPerSlots static slots (high 2, low 1), the one nearest to the look-ahead point first.
    // Before, a slot went to the nearest anchors only:
    // on low the weak emergency lamp of the next room (3 m bonus) took the one slot that moved
    // in time and the ceiling fixture came on 0.3 s after the player was inside.
    roomKeys: 2,
    entryRadiusM: 7,
    entryMinSpeed: 1,
    entryTowardCos: 0.3,
    entryAwayCos: -0.2,
    entryPerSlots: 3,
    entryCapacity: 8,           // entries kept per setFocus call
    keyHysteresis: 1.25,        // the key light of a room changes when another gives 25 % more
    // Key light = the most power / (distance² + keySoftM²) inside the fixture's range: the
    // fixture that lights the room around the viewer, not the weak lamp the viewer happens to
    // stand under (an emergency lamp 1 m away gives the eye more than the ceiling fixture 5 m
    // away, but the room is lit by the latter).
    keySoftM: 4,
    keyMinLight: 0.005,         // below this there is no key light (a far console)
    keyNearM: 1.5,              // light at the viewer: distances below this count as this
    entryDepthM: 2,             // the key light of an entry room is the best this far behind its door
    viewerEyeM: 1.6,            // eye height the light at the viewer is estimated for
    // A slot that makes room for a key light fades out in keyFadeOutS instead of fadeS and does
    // not wait for its group's turn (one slot always stays settled): key light lit ≈ 0.28 s
    // after it was asked for (2 m of running; doors open at 2.2–2.6 m). The same fade-out for
    // a slot whose anchor the viewer no longer sees (its room left the room filter).
    keyFadeOutS: 0.08,
    // REN-1, second pass: "the screen blinks to black now and then, as if all lights went out
    // at once". A faulty fixture goes to zero for 83–250 ms (visuals/flicker.js). Where it is
    // the only lit fixture (small rooms, dark sectors, low: three slots) the whole picture went
    // black with it. Its light now dips only so far that the lit slots together keep
    // flickerKeepShare of the light they give at the viewer: a faulty fixture among steady ones
    // still goes fully dark (share ≤ 1 − keep), the only fixture of a room dips to keep. The
    // lens, the light cone and the buzz keep the full pattern (visuals/*), so the fixture still
    // reads as broken. Steady = flicker "none"; slow pulses (pulse, alarm) count softFlickerShare.
    // A steady fixture of another room than the viewer's counts otherRoomShare (it lights its
    // own room first: in a doorway the lamp of the room behind does not carry the view ahead).
    // The floor rises fast and falls slowly: on the way from a steadily lit place into a room
    // with faulty fixtures only it is there before the next outage.
    flickerKeepShare: 0.72,
    flickerFloorRateUp: 30,     // 1/s
    flickerFloorRateDown: 4,    // 1/s
    softFlickerShare: 0.5,
    otherRoomShare: 0.35,
});

/** Score of a key light (REN-1): ahead of every distance score, in order of reservation. */
const KEY_SCORE = -1e6;

/** Flicker kinds with hard drops to zero: their light gets the floor (REN-1). */
function isHardFlicker(kind) {
    return kind === "faulty" || kind === "strobe";
}

const TWO_PI = Math.PI * 2;
const NO_ANCHOR = -1;

/** Sum of lights that every lit fragment iterates over. */
export function lightsPerFragment(budget) {
    return (budget.pointStatic | 0) + (budget.pointTransient | 0) + (budget.spot | 0);
}

/**
 * Validates a light budget. Returns a list of human readable errors (empty when valid).
 * @param {object} budget
 * @param {number} [maxPerFragment] optional cap for pointStatic + pointTransient + spot
 */
export function validateLightBudget(budget, maxPerFragment) {
    const errors = [];
    if (!budget || typeof budget !== "object") {
        return ["budget must be an object"];
    }
    for (const key of ["pointStatic", "pointTransient", "spot", "shadowPoint", "shadowSpot"]) {
        const value = budget[key];
        if (!Number.isInteger(value) || value < 0) {
            errors.push(`${key} must be a non-negative integer`);
        }
    }
    if (errors.length) {
        return errors;
    }
    if (budget.shadowSpot > budget.spot) {
        errors.push("shadowSpot must not exceed spot");
    }
    if (budget.shadowPoint > budget.pointStatic) {
        errors.push("shadowPoint must not exceed pointStatic");
    }
    if (maxPerFragment !== undefined && lightsPerFragment(budget) > maxPerFragment) {
        errors.push(`pointStatic + pointTransient + spot must be <= ${maxPerFragment}`);
    }
    return errors;
}

/** Integer hash of two values into [0, 1). Deterministic and allocation free. */
export function hash2(a, b) {
    let h = Math.imul((a | 0) ^ 0x9e3779b9, 0x85ebca6b);
    h = Math.imul(h ^ (b | 0) ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
    h = Math.imul(h, 0x27d4eb2d);
    h ^= h >>> 15;
    return (h >>> 0) / 4294967296;
}

/** Stable per-anchor phase in [0, 1) from its id (FNV-1a). Same contract as D's visuals/flicker.js. */
export function anchorPhase(id) {
    const text = String(id ?? "");
    let h = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
        h ^= text.charCodeAt(index);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0) / 4294967296;
}

/**
 * Flicker factor of an anchor (01 §4.2). Signature matches D's flickerFactor(kind, t, phase).
 *   none   → 1
 *   faulty → 0.15 when hash(phase, floor(t × 12)) > 0.93, otherwise 1
 *   pulse  → 0.75 + 0.25 · sin(2π · 0.5 · t)
 *   alarm  → 0.2 + 0.8 · max(0, sin(2π · 1.2 · t))⁴
 * Unknown kinds return 1.
 */
export function flicker(kind, t, phase = 0) {
    switch (kind) {
        case "faulty":
            return hash2(Math.floor(phase * 2147483647), Math.floor(t * 12)) > 0.93 ? 0.15 : 1;
        case "pulse":
            return 0.75 + 0.25 * Math.sin(TWO_PI * 0.5 * t);
        case "alarm": {
            const s = Math.max(0, Math.sin(TWO_PI * 1.2 * t));
            const s2 = s * s;
            return 0.2 + 0.8 * s2 * s2;
        }
        default:
            return 1;
    }
}

/**
 * Intensity envelope of a transient light at age t (01 §4.2, 04 R-A3).
 *   no life (undefined, 0, Infinity): 1 (or exp(-t/tau) with falloff "exp")
 *   falloff "linear": max(0, 1 − t/life)
 *   falloff "exp":    exp(−t/tau), tau defaults to life / 3
 *   default:          life ≤ 0.1 s → (1 − t/life)², otherwise max(0, 1 − t/life)^1.5
 * Returns 0 once t ≥ life.
 */
export function envelope(t, life, falloff, tau) {
    const finiteLife = Number.isFinite(life) && life > 0;
    if (finiteLife && t >= life) {
        return 0;
    }
    const age = t > 0 ? t : 0;
    if (falloff === "exp") {
        const timeConstant = tau > 0 ? tau : (finiteLife ? life / 3 : 0);
        return timeConstant > 0 ? Math.exp(-age / timeConstant) : 1;
    }
    if (!finiteLife) {
        return 1;
    }
    const remaining = 1 - age / life;
    if (falloff === "linear") {
        return remaining;
    }
    if (life <= 0.1) {
        return remaining * remaining;
    }
    return Math.pow(remaining, 1.5);
}

/**
 * Partial selection of the k smallest scores, O(n·k), no allocation.
 * Entries with a non-finite score are not candidates. Ties keep the lower index.
 * @param {Float32Array|Float64Array|number[]} scores effective distance per anchor
 * @param {number} n number of entries to inspect
 * @param {number} k number of entries to select
 * @param {Int16Array|Int32Array|number[]} out receives indices sorted by score; unused tail = -1
 * @returns {number} number of selected entries
 */
export function selectAnchors(scores, n, k, out) {
    let count = 0;
    for (let slot = 0; slot < k; slot += 1) {
        out[slot] = NO_ANCHOR;
    }
    if (k <= 0) {
        return 0;
    }
    for (let index = 0; index < n; index += 1) {
        const score = scores[index];
        if (!(score < Infinity)) {
            continue;
        }
        if (count === k && score >= scores[out[k - 1]]) {
            continue;
        }
        let position = count < k ? count : k - 1;
        while (position > 0 && scores[out[position - 1]] > score) {
            out[position] = out[position - 1];
            position -= 1;
        }
        out[position] = index;
        if (count < k) {
            count += 1;
        }
    }
    return count;
}

/**
 * Counts the lights in a scene graph by type (test API, debug overlay, test N2).
 * Invisible lights are counted too: three.js skips them, so they would change program keys.
 * @param {THREE.Object3D} root
 * @param {object} [out]
 */
export function countSceneLights(root, out = {}) {
    out.point = 0;
    out.spot = 0;
    out.directional = 0;
    out.ambient = 0;
    out.hemisphere = 0;
    out.shadowCasting = 0;
    out.invisible = 0;
    out.total = 0;
    root.traverse((object) => {
        if (!object.isLight) {
            return;
        }
        out.total += 1;
        if (object.isPointLight) out.point += 1;
        else if (object.isSpotLight) out.spot += 1;
        else if (object.isDirectionalLight) out.directional += 1;
        else if (object.isAmbientLight) out.ambient += 1;
        else if (object.isHemisphereLight) out.hemisphere += 1;
        if (object.castShadow) out.shadowCasting += 1;
        if (!object.visible) out.invisible += 1;
    });
    return out;
}

function isConnectedTo(object, root) {
    let node = object;
    while (node) {
        if (node === root) {
            return true;
        }
        node = node.parent;
    }
    return false;
}

/**
 * PERF-3: the object and its first `depth` ancestors are visible and the chain reaches
 * `root` (room culling hides a room group, so a pickup's light point inside it stays
 * visible itself). No allocation.
 */
export function isVisibleChain(object, root, depth = LIGHT_POOL_TUNING.visibleDepth) {
    let node = object;
    let level = 0;
    while (node) {
        if (node === root) {
            return true;
        }
        if (level <= depth && node.visible === false) {
            return false;
        }
        level += 1;
        node = node.parent;
    }
    return false;
}

function createTransientSlot(index) {
    return { index, binding: null };
}

function createBinding() {
    return {
        handle: 0,
        object: null,       // followed Object3D, or null for a stationary flash
        stationary: false,
        x: 0,               // stationary position
        y: 0,
        z: 0,
        priority: 0,
        intensity: 0,
        color: 0xffffff,
        range: 0,
        life: 0,            // 0 = until detach
        falloff: undefined,
        tau: 0,
        age: 0,
        slot: -1,           // index into transientLights, -1 = not lit
        live: false,        // visible and in the scene (updated every frame)
        effective: 0,       // intensity × envelope (updated every frame)
    };
}

export class FixedLightPool {
    /**
     * @param {THREE.Scene} scene the single session scene
     * @param {{pointStatic:number, pointTransient:number, spot:number, shadowPoint:number,
     *          shadowSpot:number, shadowMapSize?:number}} budget
     * @param {{shadowMapSize?:number, ambient?:{color:number, intensity:number},
     *          hemisphere?:{sky:number, ground:number, intensity:number},
     *          flickerFactor?:Function, anchorPhase?:Function, maxPerFragment?:number}} [options]
     */
    constructor(scene, budget, options = {}) {
        if (!scene || typeof scene.add !== "function") {
            throw new TypeError("FixedLightPool needs a THREE.Scene");
        }
        const errors = validateLightBudget(budget, options.maxPerFragment);
        if (errors.length) {
            throw new RangeError(`Invalid light budget: ${errors.join("; ")}`);
        }
        this.scene = scene;
        this.budget = Object.freeze({
            pointStatic: budget.pointStatic,
            pointTransient: budget.pointTransient,
            spot: budget.spot,
            shadowPoint: budget.shadowPoint,
            shadowSpot: budget.shadowSpot,
        });
        this.onAnchorAssigned = null;
        this.disposed = false;

        this._flickerFactor = typeof options.flickerFactor === "function" ? options.flickerFactor : flicker;
        this._anchorPhase = typeof options.anchorPhase === "function" ? options.anchorPhase : anchorPhase;
        this._roomFilter = null;
        this._filterSize = -1;
        this._anchors = [];
        this._anchorCount = 0;
        this._assignTimer = LIGHT_POOL_TUNING.assignIntervalS;
        this._viewerX = 0;
        this._viewerZ = 0;
        // REN-1: smoothed velocity of the viewer and the look-ahead point derived from it.
        this._viewerSeen = false;
        this._velocityX = 0;
        this._velocityZ = 0;
        this._aheadX = 0;
        this._aheadZ = 0;
        this._aheadShare = 0; // 0 = standing, 1 = look-ahead at lookAheadMaxM
        // REN-1 (second pass): focus = the viewer's room and the doors near the viewer (setFocus),
        // the entries chosen from them, and the key lights reserved at the last assignment.
        const entryCapacity = LIGHT_POOL_TUNING.entryCapacity;
        this._focusRoom = null;
        this._entryRoom = new Array(entryCapacity).fill(null);
        this._entryX = new Float64Array(entryCapacity);
        this._entryZ = new Float64Array(entryCapacity);
        this._entryOpen = new Uint8Array(entryCapacity);
        this._entryCount = 0;
        const maxEntries = Math.max(1, Math.floor(budget.pointStatic / LIGHT_POOL_TUNING.entryPerSlots));
        this._chosenRoom = new Array(maxEntries).fill(null);
        this._chosenX = new Float64Array(maxEntries);
        this._chosenZ = new Float64Array(maxEntries);
        this._chosenRank = new Float64Array(maxEntries);
        this._chosenCount = 0;
        this._lastChosenRoom = new Array(maxEntries).fill(null);
        this._lastChosenCount = 0;
        this._lastFocusRoom = null;
        this._focusChanged = false;
        // Key lights of the last assignment: [0, roomKeys) the viewer's room, then one per entry.
        this._roomKeys = Math.max(1, LIGHT_POOL_TUNING.roomKeys | 0);
        this._keys = new Int32Array(this._roomKeys + maxEntries).fill(NO_ANCHOR);
        this._keyRoom = new Array(this._roomKeys + maxEntries).fill(null); // room each key was reserved for
        this._keyCount = 0;
        /** Floor of the light of faulty fixtures, 0..flickerKeepShare (REN-1). */
        this.flickerFloor = 0;
        this._flickerFloorSet = false;
        this.kind = "fixed";
        this._handleCounter = 0;
        this._scratch = new THREE.Vector3();
        this._scratchB = new THREE.Vector3();

        const shadowMapSize = budget.shadowMapSize ?? options.shadowMapSize ?? 1024;
        const lights = [];

        /** @type {THREE.PointLight[]} */
        this.staticLights = [];
        for (let index = 0; index < this.budget.pointStatic; index += 1) {
            const light = new THREE.PointLight(0xffffff, 0, 1, 2);
            light.castShadow = index < this.budget.shadowPoint;
            if (light.castShadow) {
                light.shadow.mapSize.set(LIGHT_POOL_TUNING.pointShadowMapSize, LIGHT_POOL_TUNING.pointShadowMapSize);
            }
            light.name = `pool-static-${index}`;
            light.userData.lightPool = "static";
            light.userData.poolSlot = index;
            this.staticLights.push(light);
            lights.push(light);
        }

        /** @type {THREE.PointLight[]} */
        this.transientLights = [];
        for (let index = 0; index < this.budget.pointTransient; index += 1) {
            const light = new THREE.PointLight(0xffffff, 0, 1, 2);
            light.castShadow = false;
            light.name = `pool-transient-${index}`;
            light.userData.lightPool = "transient";
            light.userData.poolSlot = index;
            this.transientLights.push(light);
            lights.push(light);
        }

        /** @type {THREE.SpotLight[]} spot 0 = flashlight (stream D) */
        this.spotLights = [];
        for (let index = 0; index < this.budget.spot; index += 1) {
            const light = new THREE.SpotLight(0xffffff, 0, 24, Math.PI / 7.5, 0.35, 2);
            light.castShadow = index < this.budget.shadowSpot;
            const size = shadowMapSize > 0 ? shadowMapSize : 512;
            light.shadow.mapSize.set(size, size);
            light.shadow.camera.near = LIGHT_POOL_TUNING.spotShadowNear;
            light.shadow.camera.far = LIGHT_POOL_TUNING.spotShadowFar;
            light.shadow.bias = LIGHT_POOL_TUNING.spotShadowBias;
            light.shadow.normalBias = LIGHT_POOL_TUNING.spotShadowNormalBias;
            light.name = `pool-spot-${index}`;
            light.userData.lightPool = "spot";
            light.userData.poolSlot = index;
            light.target.name = `pool-spot-${index}-target`;
            light.target.position.set(0, 0, -1); // never at the light's own position (degenerate lookAt)
            this.spotLights.push(light);
            lights.push(light);
        }

        const ambient = options.ambient ?? {};
        this.ambient = new THREE.AmbientLight(ambient.color ?? 0xffffff, ambient.intensity ?? 0);
        this.ambient.name = "pool-ambient";
        this.ambient.userData.lightPool = "ambient";
        lights.push(this.ambient);

        const hemisphere = options.hemisphere ?? {};
        this.hemisphere = new THREE.HemisphereLight(
            hemisphere.sky ?? 0xffffff,
            hemisphere.ground ?? 0x000000,
            hemisphere.intensity ?? 0,
        );
        this.hemisphere.name = "pool-hemisphere";
        this.hemisphere.userData.lightPool = "hemisphere";
        lights.push(this.hemisphere);

        for (const light of lights) {
            light.visible = true;
            light.layers.enableAll();
            scene.add(light);
        }
        // Spot targets live in the scene so their world matrices update with the scene graph.
        for (const light of this.spotLights) {
            scene.add(light.target);
        }
        /** @type {THREE.Light[]} every light owned by the pool, in creation order */
        this.lights = Object.freeze(lights);

        this._staticSlots = this.staticLights.map((light, index) => ({
            index,
            anchor: NO_ANCHOR,
            next: NO_ANCHOR,
            fade: 0,
            // REN-1: true while the slot fades out for a move (see _startSwitches)
            leaving: false,
            shadow: light.castShadow,
        }));
        this._transientSlots = this.transientLights.map((_, index) => createTransientSlot(index));
        /** @type {object[]} live bindings (dense, swap-remove) */
        this._bindings = [];
        /** Same-priority takeovers of transient slots (PERF-3, stats). */
        this.transientTakeovers = 0;
        /** @type {object[]} recycled binding records (no allocation once warm) */
        this._bindingPool = [];

        this._selected = new Int32Array(Math.max(1, this.budget.pointStatic));
        this._ensureCapacity(LIGHT_POOL_TUNING.initialAnchorCapacity);
    }

    _ensureCapacity(count) {
        if (this._capacity >= count) {
            return;
        }
        let capacity = this._capacity || LIGHT_POOL_TUNING.initialAnchorCapacity;
        while (capacity < count) {
            capacity *= 2;
        }
        this._capacity = capacity;
        this._scores = new Float32Array(capacity);
        this._selectedFlag = new Uint8Array(capacity);
        this._currentSlot = new Int32Array(capacity).fill(NO_ANCHOR);
        this._pendingSlot = new Int32Array(capacity).fill(NO_ANCHOR);
        this._phase = new Float32Array(capacity);
        this._keyFlag = new Uint8Array(capacity);  // 1 = key light of the last assignment
        this._keyPrev = new Uint8Array(capacity);  // … and of the one before (hysteresis)
    }

    /**
     * Sets the light anchors of a sector. Nothing is added to or removed from the scene.
     * All static slots go dark immediately (no onAnchorAssigned calls for the old sector);
     * the next update() assigns the new anchors without waiting for the 4 Hz tick.
     * @param {object[]} anchors LightAnchor[] (05 §4.1); the array is referenced, not copied,
     *   so intensity, powerScale and priority are read live
     * @param {{ambient?:{color:number, intensity:number},
     *          hemisphere?:{sky:number, ground:number, intensity:number}}} [environment]
     */
    setAnchors(anchors, environment) {
        if (this.disposed) {
            return;
        }
        const list = Array.isArray(anchors) ? anchors : [];
        this._ensureCapacity(list.length);
        this._anchors = list;
        this._anchorCount = list.length;
        this._currentSlot.fill(NO_ANCHOR);
        this._pendingSlot.fill(NO_ANCHOR);
        this._keyFlag.fill(0);
        this._keyPrev.fill(0);
        this._keys.fill(NO_ANCHOR);
        this._keyRoom.fill(null);
        this._keyCount = 0;
        this._flickerFloorSet = false;
        for (let index = 0; index < list.length; index += 1) {
            this._phase[index] = this._anchorPhase(list[index]?.id ?? index);
        }
        for (let slotIndex = 0; slotIndex < this._staticSlots.length; slotIndex += 1) {
            const slot = this._staticSlots[slotIndex];
            slot.anchor = NO_ANCHOR;
            slot.next = NO_ANCHOR;
            slot.fade = 0;
            slot.leaving = false;
            this.staticLights[slotIndex].intensity = 0;
        }
        this._assignTimer = LIGHT_POOL_TUNING.assignIntervalS;
        if (environment?.ambient) {
            this.setAmbient(environment.ambient.color, environment.ambient.intensity);
        }
        if (environment?.hemisphere) {
            const { sky, ground, intensity } = environment.hemisphere;
            this.setHemisphere(sky, ground, intensity);
        }
    }

    /**
     * Restricts anchor candidates to rooms in the set (called once per frame by room visibility).
     * The set is referenced, not copied. null = no filter. An empty set also filters nothing
     * (A5): room visibility (world/visibility.js, B) hands over its reused activeRooms set when
     * the sector is built, and that set stays empty until the first visibility update, which
     * runs only on real frames. A computed set is never empty (it holds the camera's room).
     * @param {ReadonlySet<string>|null} roomIds
     */
    setRoomFilter(roomIds) {
        this._roomFilter = roomIds && typeof roomIds.has === "function" ? roomIds : null;
    }

    /** The room filter in effect (null = every room), for the test API. */
    get roomFilter() {
        const filter = this._roomFilter;
        return filter && filter.size !== 0 ? filter : null;
    }

    /**
     * REN-1 (second pass): where the viewer is and which doors are near (called every frame by
     * the lighting rig, before update). The pool picks the entries itself (it knows the viewer's
     * velocity) and keeps a key light lit in the viewer's room and in the rooms behind them.
     * The values are copied; nothing is allocated. Without a call the pool works by distance only.
     * @param {string|null} roomId room of the viewer (null = unknown: no key lights)
     * @param {Array<{roomId:string, x:number, z:number, open:boolean}>} [entries] doors of that
     *   room that can be walked through (not locked): the room on the other side, the door's
     *   position and whether its leaves are open at all (an open door keeps its entry while
     *   the viewer stands in front of it)
     * @param {number} [count] entries to read (default entries.length, at most entryCapacity)
     */
    setFocus(roomId, entries, count) {
        this._focusRoom = roomId === undefined ? null : roomId;
        const list = Array.isArray(entries) ? entries : null;
        const wanted = list ? Math.min(Number.isFinite(count) ? count : list.length, list.length, this._entryRoom.length) : 0;
        let written = 0;
        for (let index = 0; index < wanted; index += 1) {
            const entry = list[index];
            if (!entry || entry.roomId === null || entry.roomId === undefined || entry.roomId === this._focusRoom) continue;
            this._entryRoom[written] = entry.roomId;
            this._entryX[written] = entry.x;
            this._entryZ[written] = entry.z;
            this._entryOpen[written] = entry.open ? 1 : 0;
            written += 1;
        }
        this._entryCount = written;
    }

    /** Ambient light colour and intensity (uniforms only, may be called every frame). */
    setAmbient(color, intensity) {
        if (color !== undefined && color !== null) {
            this.ambient.color.set(color);
        }
        if (Number.isFinite(intensity)) {
            this.ambient.intensity = Math.max(0, intensity);
        }
    }

    /** Hemisphere light colours and intensity (uniforms only, may be called every frame). */
    setHemisphere(sky, ground, intensity) {
        if (sky !== undefined && sky !== null) {
            this.hemisphere.color.set(sky);
        }
        if (ground !== undefined && ground !== null) {
            this.hemisphere.groundColor.set(ground);
        }
        if (Number.isFinite(intensity)) {
            this.hemisphere.intensity = Math.max(0, intensity);
        }
    }

    /**
     * Direction the hemisphere's sky colour comes from (world space, uniforms only). The
     * flashlight uses the hemisphere as its bounce fill: sky = surfaces facing along the beam.
     */
    setHemisphereDirection(x, y, z) {
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
        const length = Math.hypot(x, y, z);
        if (length < 1e-6) return;
        this.hemisphere.position.set(x / length, y / length, z / length);
    }

    /**
     * Replaces the flicker functions (04 R-A4: D's visuals/flicker.js). Phases of the current
     * anchors are recomputed.
     */
    setFlickerFunctions({ flickerFactor, anchorPhase: phaseFn } = {}) {
        if (typeof flickerFactor === "function") {
            this._flickerFactor = flickerFactor;
        }
        if (typeof phaseFn === "function") {
            this._anchorPhase = phaseFn;
            for (let index = 0; index < this._anchorCount; index += 1) {
                this._phase[index] = phaseFn(this._anchors[index]?.id ?? index);
            }
        }
    }

    /** @returns {THREE.SpotLight|null} spot `index` (0 = flashlight) or null outside the budget */
    getSpot(index) {
        return this.spotLights[index] ?? null;
    }

    /**
     * Binds a transient point light to a followed object (sticky until detach or `life`).
     * The light uses a slot only while the object is visible, in the scene and its intensity
     * is > 0. Slot 0 only takes priority 3 (muzzle flash). Without a free slot the request
     * takes the slot with the lowest priority (ties: farthest from the viewer) when it has a
     * higher priority or the same priority and is closer; otherwise it waits without a slot
     * and takes one as soon as one is free or held by a lower priority.
     * Re-attaching an object that is already bound restarts it with the new request.
     * @param {THREE.Object3D} object
     * @param {{color:number, intensity:number, range:number, priority:0|1|2|3, life?:number,
     *          falloff?:"linear"|"exp", tau?:number}} request
     * @returns {number} handle (> 0); -1 after dispose, for invalid arguments or when
     *   maxBindings unlit bindings are already waiting
     */
    attachTransient(object, request) {
        if (this.disposed || !object || !request) {
            return -1;
        }
        let binding = this._findBinding(object);
        if (binding) {
            if (binding.slot === 0 && (request.priority | 0) < 3) {
                // slot 0 is reserved for priority 3; the restarted binding competes again
                this._unassign(binding);
            }
        } else {
            binding = this._newBinding();
            if (!binding) {
                return -1;
            }
        }
        this._startBinding(binding, object, request, 0);
        this._refreshBinding(binding);
        if (binding.slot >= 0) {
            this._applySlot(binding);
        } else if (binding.live && binding.effective > 0) {
            this._acquire(binding, true);
        }
        return binding.handle;
    }

    /**
     * Stationary transient flash at a world position (extension; for explosions and impacts
     * whose object leaves the scene immediately). Without `life` the flash lasts 0.1 s.
     * @returns {number} handle (> 0), -1 after dispose or for invalid arguments
     */
    attachTransientAt(position, request) {
        if (this.disposed || !position || !request) {
            return -1;
        }
        const binding = this._newBinding();
        if (!binding) {
            return -1;
        }
        const life = Number.isFinite(request.life) && request.life > 0
            ? request.life
            : LIGHT_POOL_TUNING.defaultFlashLifeS;
        this._startBinding(binding, null, request, life);
        binding.x = position.x ?? 0;
        binding.y = position.y ?? 0;
        binding.z = position.z ?? 0;
        this._refreshBinding(binding);
        if (binding.effective > 0) {
            this._acquire(binding, true);
        }
        return binding.handle;
    }

    /** Removes the binding of `object` and frees its slot (no-op when it has none). */
    detach(object) {
        if (!object) {
            return;
        }
        for (let index = 0; index < this._bindings.length; index += 1) {
            if (this._bindings[index].object === object) {
                this._removeBinding(index);
                return;
            }
        }
    }

    /**
     * Updates a binding (04 R-A3). Works whether or not the binding currently holds a slot;
     * raising the intensity of a waiting binding makes it compete for a slot right away.
     * @returns {boolean} true when the handle belongs to a live binding
     */
    updateTransient(handle, patch) {
        if (!(handle > 0) || !patch) {
            return false;
        }
        const binding = this._findBindingByHandle(handle);
        if (!binding) {
            return false;
        }
        if (Number.isFinite(patch.intensity)) {
            binding.intensity = Math.max(0, patch.intensity);
        }
        if (patch.color !== undefined && patch.color !== null) {
            binding.color = patch.color;
        }
        if (Number.isFinite(patch.range) && patch.range > 0) {
            binding.range = patch.range;
        }
        this._refreshBinding(binding);
        if (binding.slot >= 0) {
            this._applySlot(binding);
        } else if (binding.live && binding.effective > 0) {
            this._acquire(binding, true);
        }
        return true;
    }

    /** @returns {boolean} true when the binding `handle` currently lights a slot */
    isTransientLit(handle) {
        const binding = handle > 0 ? this._findBindingByHandle(handle) : null;
        return Boolean(binding && binding.slot >= 0);
    }

    /**
     * Per-frame update (system "lighting", order 250).
     * @param {number} dt seconds since the last frame
     * @param {{x:number, z:number}|null} viewer camera position on the floor plane
     * @param {number} elapsed session time in seconds (drives flicker)
     */
    update(dt, viewer, elapsed) {
        if (this.disposed) {
            return;
        }
        const step = dt > 0 ? Math.min(dt, 0.5) : 0;
        if (viewer) this._trackViewer(viewer.x, viewer.z, step);
        this._chooseEntries();
        this._assignTimer += step;
        // REN-1: a lit anchor whose room left the room filter (the viewer changed rooms) lights
        // nothing the viewer sees: assign now instead of up to assignIntervalS later. The same
        // when the viewer's room or the entries changed (a key light may be needed at once).
        // And when the room filter grew or shrank (a door opened: the rooms behind it are in sight).
        const filterSize = this._roomFilter ? this._roomFilter.size : -1;
        const filterChanged = filterSize !== this._filterSize;
        this._filterSize = filterSize;
        if (this._assignTimer < LIGHT_POOL_TUNING.assignIntervalS
            && (this._focusChanged || filterChanged || this._litOutsideFilter())) {
            this._assignTimer = LIGHT_POOL_TUNING.assignIntervalS;
        }
        const assignTick = this._assignTimer >= LIGHT_POOL_TUNING.assignIntervalS;
        if (assignTick) {
            this._assignTimer = 0;
            this._assignAnchors();
        }
        this._updateStaticSlots(step, elapsed || 0);
        this._updateBindings(step);
        if (assignTick) this._rebalanceTransient();
    }

    /**
     * REN-1: viewer position, its smoothed velocity and the look-ahead point the anchors are
     * scored from. A jump (teleport, first update, no time step) stops the look-ahead.
     */
    _trackViewer(x, z, step) {
        const tuning = LIGHT_POOL_TUNING;
        const dx = x - this._viewerX;
        const dz = z - this._viewerZ;
        const moved = Math.sqrt(dx * dx + dz * dz);
        if (!this._viewerSeen || !(step > 0) || !(moved <= tuning.teleportM)) {
            this._velocityX = 0;
            this._velocityZ = 0;
        } else {
            const blend = 1 - Math.exp(-step / tuning.velocityTauS);
            this._velocityX += (dx / step - this._velocityX) * blend;
            this._velocityZ += (dz / step - this._velocityZ) * blend;
            // Standing: no residue of the last step (below 0.1 m/s).
            if (this._velocityX * this._velocityX + this._velocityZ * this._velocityZ < 0.01) {
                this._velocityX = 0;
                this._velocityZ = 0;
            }
        }
        this._viewerSeen = true;
        this._viewerX = x;
        this._viewerZ = z;
        let ax = this._velocityX * tuning.lookAheadS;
        let az = this._velocityZ * tuning.lookAheadS;
        const length = Math.sqrt(ax * ax + az * az);
        if (length > tuning.lookAheadMaxM) {
            ax *= tuning.lookAheadMaxM / length;
            az *= tuning.lookAheadMaxM / length;
        }
        this._aheadX = x + ax;
        this._aheadZ = z + az;
        this._aheadShare = tuning.lookAheadMaxM > 0 ? Math.min(1, length / tuning.lookAheadMaxM) : 0;
    }

    /**
     * REN-1: true when a slot that holds its anchor (the last assignment left it there) lights
     * an anchor outside the room filter.
     */
    _litOutsideFilter() {
        const filter = this._roomFilter;
        if (!filter || filter.size === 0) return false;
        const slots = this._staticSlots;
        for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
            const slot = slots[slotIndex];
            // Only a slot the last assignment left on its anchor: one that already has its
            // orders (it fades out or waits for its turn) needs no new assignment.
            if (slot.anchor === NO_ANCHOR || slot.leaving || slot.next !== slot.anchor) continue;
            const anchor = this._anchors[slot.anchor];
            if (anchor && !filter.has(anchor.roomId)) return true;
        }
        return false;
    }

    /** REN-1: the point the anchors are scored from besides the viewer (test API, debug). */
    lookAhead(out = {}) {
        out.x = this._aheadX;
        out.z = this._aheadZ;
        out.share = this._aheadShare;
        return out;
    }

    /**
     * REN-1 (second pass): picks the entries (rooms about to be seen) from the doors of
     * setFocus, the nearest to the look-ahead point first, at most one per entryPerSlots static
     * slots. An entry that was chosen in the last update keeps its place a little longer
     * (1 m of radius, 0.2 of the cosine). Sets _focusChanged when the viewer's room or the
     * chosen rooms differ from the last update. No allocation.
     */
    _chooseEntries() {
        const tuning = LIGHT_POOL_TUNING;
        const limit = this._chosenRoom.length;
        const speed = Math.sqrt(this._velocityX * this._velocityX + this._velocityZ * this._velocityZ);
        const moving = speed >= tuning.entryMinSpeed;
        let count = 0;
        for (let index = 0; index < this._entryCount; index += 1) {
            const roomId = this._entryRoom[index];
            const dx = this._entryX[index] - this._viewerX;
            const dz = this._entryZ[index] - this._viewerZ;
            const distance = Math.sqrt(dx * dx + dz * dz);
            let held = false;
            for (let k = 0; k < this._lastChosenCount; k += 1) {
                if (this._lastChosenRoom[k] === roomId) held = true;
            }
            if (distance > tuning.entryRadiusM + (held ? 1 : 0)) continue;
            // In the doorway itself (< 0.5 m) the direction to the door means nothing.
            const toward = moving && distance > 0.5 ? (this._velocityX * dx + this._velocityZ * dz) / (speed * distance) : 0;
            const open = this._entryOpen[index] === 1;
            const walking = moving && toward >= tuning.entryTowardCos - (held ? 0.2 : 0);
            // An open door only keeps an entry (the viewer stopped in front of it); it does not
            // make one: the room behind an open door the viewer just came through, or stands
            // next to, competes by distance like every visible room.
            if (!walking && !(held && open && toward > tuning.entryAwayCos)) continue;
            const ax = this._entryX[index] - this._aheadX;
            const az = this._entryZ[index] - this._aheadZ;
            const rank = Math.sqrt(ax * ax + az * az) - (held ? 1 : 0);
            // One entry per room (two doors into the same room: the better one).
            let position = -1;
            for (let k = 0; k < count; k += 1) {
                if (this._chosenRoom[k] === roomId) position = k;
            }
            if (position >= 0) {
                if (rank >= this._chosenRank[position]) continue;
                for (let k = position; k < count - 1; k += 1) this._copyChosen(k + 1, k);
                count -= 1;
            }
            if (count === limit && rank >= this._chosenRank[limit - 1]) continue;
            position = count < limit ? count : limit - 1;
            while (position > 0 && this._chosenRank[position - 1] > rank) {
                this._copyChosen(position - 1, position);
                position -= 1;
            }
            this._chosenRoom[position] = roomId;
            this._chosenX[position] = this._entryX[index];
            this._chosenZ[position] = this._entryZ[index];
            this._chosenRank[position] = rank;
            if (count < limit) count += 1;
        }
        for (let k = count; k < limit; k += 1) this._chosenRoom[k] = null;
        this._chosenCount = count;
        // Changed against the last update (as sets: the order alone is not a change)?
        let changed = this._focusRoom !== this._lastFocusRoom || count !== this._lastChosenCount;
        for (let k = 0; k < count && !changed; k += 1) {
            let found = false;
            for (let j = 0; j < this._lastChosenCount; j += 1) {
                if (this._lastChosenRoom[j] === this._chosenRoom[k]) found = true;
            }
            if (!found) changed = true;
        }
        this._focusChanged = changed;
        this._lastFocusRoom = this._focusRoom;
        this._lastChosenCount = count;
        for (let k = 0; k < limit; k += 1) this._lastChosenRoom[k] = this._chosenRoom[k];
    }

    _copyChosen(from, to) {
        this._chosenRoom[to] = this._chosenRoom[from];
        this._chosenX[to] = this._chosenX[from];
        this._chosenZ[to] = this._chosenZ[from];
        this._chosenRank[to] = this._chosenRank[from];
    }

    /**
     * REN-1 (second pass): ids of the key lights of the last assignment: those of the viewer's
     * room first, then the entry rooms'. For the test API and debug.
     * @param {string[]} [out]
     */
    getKeyAnchorIds(out = []) {
        out.length = 0;
        for (let index = 0; index < this._keys.length; index += 1) {
            if (this._keys[index] !== NO_ANCHOR) out.push(this._anchors[this._keys[index]]?.id ?? null);
        }
        return out;
    }

    /**
     * REN-1 (second pass): fade level 0..1 of every static slot, in slot order (1 = fully lit
     * on its anchor, below 1 = fading in or out). For the test API.
     * @param {number[]} [out]
     */
    getSlotFades(out = []) {
        out.length = this._staticSlots.length;
        for (let index = 0; index < this._staticSlots.length; index += 1) {
            const slot = this._staticSlots[index];
            out[index] = slot.anchor === NO_ANCHOR ? 0 : slot.fade;
        }
        return out;
    }

    /**
     * REN-1 (second pass): the focus of the last assignment (test API, debug): the viewer's
     * room with its key lights (roomKeys, the best first = roomKey; null without one), the
     * entry rooms and theirs (entryKeys[k]: anchor id, null when that room has no usable
     * fixture). Allocates.
     */
    focusState() {
        const idOf = (index) => (index === NO_ANCHOR ? null : this._anchors[index]?.id ?? null);
        const roomKeys = [];
        const entryRooms = [];
        const entryKeys = [];
        for (let index = 0; index < this._keys.length; index += 1) {
            if (index < this._roomKeys) {
                if (this._keys[index] !== NO_ANCHOR) roomKeys.push(idOf(this._keys[index]));
            } else if (this._keyRoom[index] !== null) {
                entryRooms.push(this._keyRoom[index]);
                entryKeys.push(idOf(this._keys[index]));
            }
        }
        return {
            roomId: this._keyRoom[0],
            roomKey: roomKeys[0] ?? null,
            roomKeys,
            entryRooms,
            entryKeys,
            flickerFloor: this.flickerFloor,
        };
    }

    /**
     * Counts for the test API and debug overlay.
     * @param {object} [out] optional object to fill (avoids allocation)
     */
    stats(out = {}) {
        let shadowCasting = 0;
        for (let index = 0; index < this.lights.length; index += 1) {
            if (this.lights[index].castShadow) {
                shadowCasting += 1;
            }
        }
        let activeTransient = 0;
        for (let index = 0; index < this._transientSlots.length; index += 1) {
            if (this._transientSlots[index].binding) {
                activeTransient += 1;
            }
        }
        let assigned = 0;
        for (let index = 0; index < this._staticSlots.length; index += 1) {
            if (this._staticSlots[index].anchor !== NO_ANCHOR) {
                assigned += 1;
            }
        }
        out.point = this.staticLights.length + this.transientLights.length;
        out.spot = this.spotLights.length;
        out.shadowCasting = shadowCasting;
        out.activeTransient = activeTransient;
        out.transientBindings = this._bindings.length;
        out.transientTakeovers = this.transientTakeovers;
        out.anchors = this._anchorCount;
        out.assigned = assigned;
        out.keys = this._keyCount;
        out.flickerFloor = this.flickerFloor;
        return out;
    }

    /**
     * Ids of the anchors currently lit by static slots, in slot order (null = dark slot).
     * @param {Array<string|null>} [out]
     */
    getAssignedAnchorIds(out = []) {
        out.length = this._staticSlots.length;
        for (let index = 0; index < this._staticSlots.length; index += 1) {
            const anchor = this._staticSlots[index].anchor;
            out[index] = anchor === NO_ANCHOR ? null : (this._anchors[anchor]?.id ?? null);
        }
        return out;
    }

    /**
     * Room ids of the anchors in the static slots (null = free slot or anchor without a room),
     * same order as getAssignedAnchorIds. For the test API (N11: lit anchors ⊂ active rooms).
     * @param {Array<string|null>} [out]
     * @returns {Array<string|null>}
     */
    getAssignedRoomIds(out = []) {
        out.length = this._staticSlots.length;
        for (let index = 0; index < this._staticSlots.length; index += 1) {
            const anchor = this._staticSlots[index].anchor;
            out[index] = anchor === NO_ANCHOR ? null : (this._anchors[anchor]?.roomId ?? null);
        }
        return out;
    }

    /** Removes every pool light from the scene graph. Only for rendering.dispose(). */
    dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        // removeFromParent: stream D may re-parent the flashlight spot (e.g. to the camera).
        for (const light of this.spotLights) {
            light.target.removeFromParent();
        }
        for (const light of this.lights) {
            light.removeFromParent();
            light.dispose?.();
        }
        for (const slot of this._transientSlots) {
            slot.binding = null;
        }
        for (const binding of this._bindings) {
            binding.object = null;
            binding.slot = -1;
        }
        this._bindings.length = 0;
        this._bindingPool.length = 0;
        this._anchors = [];
        this._anchorCount = 0;
        this._roomFilter = null;
        this.onAnchorAssigned = null;
    }

    // --- static anchors ---------------------------------------------------------------

    _scoreAnchors() {
        const anchors = this._anchors;
        const scores = this._scores;
        // An empty set is a filter that was not computed yet (setRoomFilter): no filter.
        const filter = this._roomFilter && this._roomFilter.size !== 0 ? this._roomFilter : null;
        const tuning = LIGHT_POOL_TUNING;
        const bias = tuning.lookAheadBiasM * this._aheadShare;
        for (let index = 0; index < this._anchorCount; index += 1) {
            const anchor = anchors[index];
            scores[index] = Infinity;
            if (!anchor) {
                continue;
            }
            const power = (anchor.intensity ?? 0) * (anchor.powerScale ?? 1);
            if (!(power > 0)) {
                continue;
            }
            if (filter && !filter.has(anchor.roomId)) {
                continue;
            }
            const dx = anchor.x - this._viewerX;
            const dz = anchor.z - this._viewerZ;
            let distance = Math.sqrt(dx * dx + dz * dz);
            if (bias > 0) {
                // REN-1: while the viewer moves, an anchor near where they will be counts as
                // near, and one that is only near where they are as a little farther.
                const ax = anchor.x - this._aheadX;
                const az = anchor.z - this._aheadZ;
                distance = Math.min(distance + bias, Math.sqrt(ax * ax + az * az));
            }
            if (!(distance <= (anchor.range ?? 0) + tuning.candidateMarginM)) {
                continue;
            }
            let effective = distance;
            if (this._currentSlot[index] !== NO_ANCHOR || this._pendingSlot[index] !== NO_ANCHOR) {
                effective -= tuning.hysteresisM;
            }
            if (anchor.kind === "emergency" || anchor.flicker === "alarm") {
                effective -= tuning.emergencyBonusM;
            }
            // Positive levels pull an anchor closer, negative ones push it away (VIS-6: the
            // wall beacons of an arena yield to its high bays).
            const priority = anchor.priority;
            if (priority > 0 || priority < 0) {
                effective -= tuning.priorityBonusM * priority;
            }
            scores[index] = effective;
        }
        this._reserveKeys();
    }

    /**
     * REN-1 (second pass): the key lights. The candidate (scored above: it has power, its room
     * is in the room filter) that gives the most light at the viewer gets a score ahead of
     * every distance score, then the same for each entry room, measured at its door.
     */
    _reserveKeys() {
        const previous = this._keyFlag;
        this._keyFlag = this._keyPrev;
        this._keyPrev = previous;
        this._keyFlag.fill(0, 0, this._anchorCount);
        this._keyCount = 0;
        // _keys[0 .. roomKeys) = the viewer's room (the best first), then one per entry
        // (NO_ANCHOR: the room has no usable fixture left).
        this._keys.fill(NO_ANCHOR);
        this._keyRoom.fill(null);
        const roomKeys = this._roomKeys;
        for (let index = 0; index < roomKeys; index += 1) {
            this._keyRoom[index] = this._focusRoom;
            if (this._focusRoom === null) continue;
            this._keys[index] = this._reserveKey(this._focusRoom, this._viewerX, this._viewerZ);
            if (this._keys[index] === NO_ANCHOR) break;
        }
        const depth = LIGHT_POOL_TUNING.entryDepthM;
        for (let index = 0; index < this._chosenCount; index += 1) {
            // Measured entryDepthM behind the door as the viewer comes to it, not in the doorway:
            // the weak lamp over a door would otherwise beat the fixture that lights the room.
            let x = this._chosenX[index];
            let z = this._chosenZ[index];
            const dx = x - this._viewerX;
            const dz = z - this._viewerZ;
            const distance = Math.sqrt(dx * dx + dz * dz);
            if (distance > 0.5) {
                x += (dx / distance) * depth;
                z += (dz / distance) * depth;
            }
            this._keyRoom[roomKeys + index] = this._chosenRoom[index];
            this._keys[roomKeys + index] = this._reserveKey(this._chosenRoom[index], x, z);
        }
    }

    /**
     * Reserves the candidate of `roomId` that gives the most light at (x, z), if any does.
     * @returns {number} its anchor index or NO_ANCHOR
     */
    _reserveKey(roomId, x, z) {
        const tuning = LIGHT_POOL_TUNING;
        const anchors = this._anchors;
        const scores = this._scores;
        const soft2 = tuning.keySoftM * tuning.keySoftM;
        let best = NO_ANCHOR;
        let bestLight = tuning.keyMinLight;
        for (let index = 0; index < this._anchorCount; index += 1) {
            // Not a candidate, or already a key light (scores ≤ KEY_SCORE + keys).
            if (!(scores[index] < Infinity) || scores[index] < KEY_SCORE / 2) continue;
            const anchor = anchors[index];
            if (anchor.roomId !== roomId) continue;
            const dx = anchor.x - x;
            const dz = anchor.z - z;
            const dy = (anchor.y ?? tuning.viewerEyeM) - tuning.viewerEyeM;
            const d2 = dx * dx + dz * dz + dy * dy;
            const range = anchor.range ?? 0;
            if (range > 0 && d2 > range * range) continue;
            let light = ((anchor.intensity ?? 0) * (anchor.powerScale ?? 1)) / (d2 + soft2);
            if (this._keyPrev[index]) light *= tuning.keyHysteresis;
            if (light > bestLight) {
                bestLight = light;
                best = index;
            }
        }
        if (best === NO_ANCHOR) return NO_ANCHOR;
        scores[best] = KEY_SCORE + this._keyCount;
        this._keyFlag[best] = 1;
        this._keyCount += 1;
        return best;
    }

    _assignAnchors() {
        const slots = this._staticSlots;
        if (!slots.length) {
            return;
        }
        this._scoreAnchors();
        const selected = this._selected;
        const count = selectAnchors(this._scores, this._anchorCount, slots.length, selected);
        const flags = this._selectedFlag;
        flags.fill(0, 0, this._anchorCount);
        for (let index = 0; index < count; index += 1) {
            flags[selected[index]] = 1;
        }

        // Keep slots whose anchor (current or pending) is still selected, free the rest.
        for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
            const slot = slots[slotIndex];
            const pending = slot.next !== NO_ANCHOR && slot.next !== slot.anchor && flags[slot.next] === 1;
            if (pending && slot.leaving && slot.anchor !== NO_ANCHOR && flags[slot.anchor]
                && this._scores[slot.next] < this._scores[slot.anchor]) {
                // REN-1 (second pass): a move that is already fading out towards a better anchor
                // goes on, although its old anchor is selected again (the selection changed on
                // the way). Turning back cost the better anchor a whole new fade-out elsewhere.
            } else if (slot.anchor !== NO_ANCHOR && flags[slot.anchor]) {
                slot.next = slot.anchor;
            } else if (pending) {
                // pending switch stays
            } else {
                slot.next = NO_ANCHOR;
            }
        }
        // Rebuild anchor → target slot. By construction an anchor targets at most one slot;
        // the duplicate check is only defensive.
        this._pendingSlot.fill(NO_ANCHOR, 0, this._anchorCount);
        for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
            const slot = slots[slotIndex];
            if (slot.next === NO_ANCHOR) {
                continue;
            }
            if (this._pendingSlot[slot.next] !== NO_ANCHOR) {
                slot.next = NO_ANCHOR;
                continue;
            }
            this._pendingSlot[slot.next] = slotIndex;
        }
        // Give every selected anchor without a slot a free slot, in order of score.
        for (let index = 0; index < count; index += 1) {
            const anchorIndex = selected[index];
            if (this._pendingSlot[anchorIndex] !== NO_ANCHOR) {
                continue;
            }
            // Still lit by a slot that moves on to a better anchor (above): it gets a slot
            // again at an assignment after that slot let go of it, not a second one now.
            if (this._currentSlot[anchorIndex] !== NO_ANCHOR) {
                continue;
            }
            const slotIndex = this._pickFreeStaticSlot(this._anchors[anchorIndex]?.castShadow === true);
            if (slotIndex === NO_ANCHOR) {
                break;
            }
            slots[slotIndex].next = anchorIndex;
            this._pendingSlot[anchorIndex] = slotIndex;
        }
    }

    _pickFreeStaticSlot(wantsShadow) {
        let best = NO_ANCHOR;
        let bestRank = Infinity;
        for (let slotIndex = 0; slotIndex < this._staticSlots.length; slotIndex += 1) {
            const slot = this._staticSlots[slotIndex];
            if (slot.next !== NO_ANCHOR) {
                continue;
            }
            // Prefer dark slots (no fade-out needed), then a matching shadow capability. Among
            // the lit ones (REN-1): a slot already on its way out (the lower its light, the
            // sooner it is free), then one that lights nothing the viewer sees, then the rest.
            let rank = (slot.shadow === wantsShadow ? 0 : 1);
            if (slot.anchor !== NO_ANCHOR) {
                if (slot.fade <= 0) rank += 0;
                else if (slot.leaving) rank += 2 + slot.fade * 0.5;
                else if (!this._anchorSeen(slot.anchor)) rank += 2.6;
                else rank += 2.8;
            }
            if (rank < bestRank) {
                bestRank = rank;
                best = slotIndex;
            }
        }
        return best;
    }

    /**
     * REN-1: lets the waiting slots with the nearest new anchors start their fade-out while
     * fewer than the limit are "away". A slot that waits keeps its light.
     *
     * Second pass: away = fading out, or on a new anchor and not yet transitSettledFade faded
     * in. Before, only the fade-outs counted and a slot whose room had left the room filter did
     * not wait at all: when the camera's room changed, every such slot went out together and
     * the replacements were all still fading in. On low all three static lights were dark for
     * 0.1–0.2 s ("all lights go out at once"). A fixture outside the room filter still lights
     * the corridor next to its room (no pool light casts a shadow), so it now keeps its light
     * until its turn; it only fades out faster (keyFadeOutS). Slots that give no light (free,
     * faded out, switched-off anchor) never wait. A key light starts at once, whatever else
     * is away, as long as one slot stays settled; it counts as away for the others.
     */
    _startSwitches() {
        const slots = this._staticSlots;
        const tuning = LIGHT_POOL_TUNING;
        const limit = Math.max(1, Math.floor(slots.length / tuning.switchGroup));
        let away = 0;
        let waiting = 0;
        for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
            const slot = slots[slotIndex];
            if (slot.next === slot.anchor) {
                slot.leaving = false;
                if (slot.anchor !== NO_ANCHOR && slot.fade < tuning.transitSettledFade) away += 1;
            } else if (slot.anchor === NO_ANCHOR || slot.fade <= 0 || !this._anchorEmits(slot.anchor)) {
                // Dark (free slot, switched-off anchor): nothing is lost, no need to wait.
                slot.leaving = true;
            } else if (slot.leaving) {
                away += 1;
            } else {
                waiting += 1;
            }
        }
        // A key light does not wait for the group's turn, as long as one slot stays settled:
        // behind an ordinary move (0.2 s out, 0.15 s in) it came on after the viewer was
        // through the next door when two doors stand 3 m apart.
        for (let slotIndex = 0; slotIndex < slots.length && waiting > 0 && away < slots.length - 1; slotIndex += 1) {
            const slot = slots[slotIndex];
            if (slot.next === slot.anchor || slot.leaving || slot.next === NO_ANCHOR || !this._keyFlag[slot.next]) continue;
            slot.leaving = true;
            away += 1;
            waiting -= 1;
        }
        while (waiting > 0 && away < limit) {
            let best = NO_ANCHOR;
            let bestScore = Infinity;
            for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
                const slot = slots[slotIndex];
                if (slot.next === slot.anchor || slot.leaving) continue;
                // A slot that only goes dark (no new anchor) yields to those that bring light.
                const score = slot.next === NO_ANCHOR ? Number.MAX_VALUE : this._scores[slot.next];
                if (best === NO_ANCHOR || score < bestScore) {
                    best = slotIndex;
                    bestScore = score;
                }
            }
            if (best === NO_ANCHOR) break;
            slots[best].leaving = true;
            away += 1;
            waiting -= 1;
        }
    }

    /** True when the anchor at `index` has power (a dead or switched-off anchor emits nothing). */
    _anchorEmits(index) {
        const anchor = this._anchors[index];
        return Boolean(anchor) && (anchor.intensity ?? 0) * (anchor.powerScale ?? 1) > 0;
    }

    /**
     * True when the anchor at `index` emits light the viewer can see: it has power (a dead or
     * switched-off anchor emits nothing) and was a candidate of the last assignment (inside
     * the room filter and within range).
     */
    _anchorSeen(index) {
        const anchor = this._anchors[index];
        return Boolean(anchor) && (anchor.intensity ?? 0) * (anchor.powerScale ?? 1) > 0 && this._scores[index] < Infinity;
    }

    _updateStaticSlots(step, elapsed) {
        const fadeStep = step / LIGHT_POOL_TUNING.fadeS;
        const keyStep = step / LIGHT_POOL_TUNING.keyFadeOutS;
        this._startSwitches();
        for (let slotIndex = 0; slotIndex < this._staticSlots.length; slotIndex += 1) {
            const slot = this._staticSlots[slotIndex];
            const light = this.staticLights[slotIndex];
            if (slot.next !== slot.anchor) {
                if (slot.leaving) {
                    // REN-1 (second pass): a slot that makes room for a key light hurries, and
                    // so does one that lights nothing the viewer sees (its room left the room
                    // filter: only its leak through the walls fades, quickly but not in one frame).
                    const hurry = (slot.next !== NO_ANCHOR && this._keyFlag[slot.next] === 1) || !this._anchorSeen(slot.anchor);
                    slot.fade -= hurry ? keyStep : fadeStep;
                    if (slot.fade <= 0) {
                        slot.fade = 0;
                        slot.leaving = false;
                        this._switchSlot(slot, light);
                    }
                } else if (slot.fade < 1) {
                    // Waiting for its turn (a fade-in the assignment interrupted goes on).
                    slot.fade = Math.min(1, slot.fade + fadeStep);
                }
            } else if (slot.anchor !== NO_ANCHOR && slot.fade < 1) {
                slot.fade = Math.min(1, slot.fade + fadeStep);
            }
        }
        const floor = this._updateFlickerFloor(step);
        for (let slotIndex = 0; slotIndex < this._staticSlots.length; slotIndex += 1) {
            const slot = this._staticSlots[slotIndex];
            const light = this.staticLights[slotIndex];
            if (slot.anchor === NO_ANCHOR) {
                light.intensity = 0;
                continue;
            }
            const anchor = this._anchors[slot.anchor];
            const power = (anchor.intensity ?? 0) * (anchor.powerScale ?? 1);
            let factor = anchor.flicker && anchor.flicker !== "none"
                ? this._flickerFactor(anchor.flicker, elapsed, this._phase[slot.anchor])
                : 1;
            // REN-1 (second pass): the light of a faulty fixture dips to the floor, not to zero.
            if (floor > 0 && factor < 1 && isHardFlicker(anchor.flicker)) factor = floor + (1 - floor) * factor;
            light.intensity = power > 0 ? power * factor * slot.fade : 0;
        }
    }

    /**
     * REN-1 (second pass): how far the light of faulty fixtures may dip. From the light every
     * lit slot gives at the viewer (power × fade / distance², inside its range): when the faulty
     * ones give more than 1 − flickerKeepShare of it, their dips stop at the floor that keeps
     * flickerKeepShare of the whole. Smoothed (flickerFloorRateUp / Down). No allocation.
     * @returns {number} the floor in effect, 0..flickerKeepShare
     */
    _updateFlickerFloor(step) {
        const tuning = LIGHT_POOL_TUNING;
        const near2 = tuning.keyNearM * tuning.keyNearM;
        let steady = 0;
        let hard = 0;
        for (let slotIndex = 0; slotIndex < this._staticSlots.length; slotIndex += 1) {
            const slot = this._staticSlots[slotIndex];
            if (slot.anchor === NO_ANCHOR || !(slot.fade > 0)) continue;
            const anchor = this._anchors[slot.anchor];
            const power = (anchor.intensity ?? 0) * (anchor.powerScale ?? 1);
            if (!(power > 0)) continue;
            const dx = anchor.x - this._viewerX;
            const dz = anchor.z - this._viewerZ;
            const dy = (anchor.y ?? tuning.viewerEyeM) - tuning.viewerEyeM;
            const d2 = dx * dx + dz * dz + dy * dy;
            const range = anchor.range ?? 0;
            if (range > 0 && d2 > range * range) continue;
            const given = (power * slot.fade) / (d2 > near2 ? d2 : near2);
            if (isHardFlicker(anchor.flicker)) {
                hard += given;
                continue;
            }
            const elsewhere = this._focusRoom !== null && anchor.roomId !== this._focusRoom ? tuning.otherRoomShare : 1;
            steady += given * elsewhere * (anchor.flicker && anchor.flicker !== "none" ? tuning.softFlickerShare : 1);
        }
        let target = 0;
        if (hard > 0) {
            const spare = 1 - tuning.flickerKeepShare;
            const share = hard / (hard + steady);
            if (share > spare) target = 1 - spare / share;
        }
        if (this._flickerFloorSet && step > 0) {
            const rate = target > this.flickerFloor ? tuning.flickerFloorRateUp : tuning.flickerFloorRateDown;
            this.flickerFloor += (target - this.flickerFloor) * (1 - Math.exp(-rate * step));
        } else {
            this.flickerFloor = target;
            this._flickerFloorSet = true;
        }
        return this.flickerFloor;
    }

    _switchSlot(slot, light) {
        const previous = slot.anchor;
        const next = slot.next;
        if (previous !== NO_ANCHOR && this._currentSlot[previous] === slot.index) {
            this._currentSlot[previous] = NO_ANCHOR;
        }
        slot.anchor = next;
        light.intensity = 0;
        if (next !== NO_ANCHOR) {
            const anchor = this._anchors[next];
            this._currentSlot[next] = slot.index;
            light.position.set(anchor.x ?? 0, anchor.y ?? 0, anchor.z ?? 0);
            light.color.set(anchor.color ?? 0xffffff);
            light.distance = anchor.range ?? 0;
            light.decay = anchor.decay ?? 2;
        }
        const hook = this.onAnchorAssigned;
        if (typeof hook === "function") {
            if (previous !== NO_ANCHOR) {
                hook(this._anchors[previous]?.id ?? null, false);
            }
            if (next !== NO_ANCHOR) {
                hook(this._anchors[next]?.id ?? null, true);
            }
        }
    }

    // --- transient lights -------------------------------------------------------------

    _findBinding(object) {
        for (let index = 0; index < this._bindings.length; index += 1) {
            if (this._bindings[index].object === object) {
                return this._bindings[index];
            }
        }
        return null;
    }

    _findBindingByHandle(handle) {
        for (let index = 0; index < this._bindings.length; index += 1) {
            if (this._bindings[index].handle === handle) {
                return this._bindings[index];
            }
        }
        return null;
    }

    /** A recycled or new binding appended to the list; null when the list is full. */
    _newBinding() {
        if (this._bindings.length >= LIGHT_POOL_TUNING.maxBindings && !this._evictBinding()) {
            return null;
        }
        const binding = this._bindingPool.pop() ?? createBinding();
        this._bindings.push(binding);
        return binding;
    }

    /** Evicts the oldest binding that is not lit and not live (leaked by a caller). */
    _evictBinding() {
        for (let index = 0; index < this._bindings.length; index += 1) {
            const binding = this._bindings[index];
            if (binding.slot < 0 && !binding.stationary && !this._isLive(binding)) {
                this._removeBinding(index);
                return true;
            }
        }
        return false;
    }

    _removeBinding(index) {
        const bindings = this._bindings;
        const binding = bindings[index];
        if (binding.slot >= 0) {
            this._unassign(binding);
        }
        const last = bindings.length - 1;
        if (index !== last) {
            bindings[index] = bindings[last];
        }
        bindings.length = last;
        binding.object = null;
        binding.handle = 0;
        this._bindingPool.push(binding);
    }

    _startBinding(binding, object, request, lifeOverride) {
        this._handleCounter = this._handleCounter >= 0x3fffffff ? 1 : this._handleCounter + 1;
        binding.handle = this._handleCounter;
        binding.object = object;
        binding.stationary = object === null;
        binding.priority = request.priority | 0;
        binding.intensity = Math.max(0, request.intensity ?? 0);
        binding.color = request.color ?? 0xffffff;
        binding.range = request.range ?? 0;
        binding.life = lifeOverride || (Number.isFinite(request.life) && request.life > 0 ? request.life : 0);
        binding.falloff = request.falloff;
        binding.tau = request.tau ?? 0;
        binding.age = 0;
    }

    _isLive(binding) {
        if (binding.stationary) {
            return true;
        }
        const object = binding.object;
        return Boolean(object) && isVisibleChain(object, this.scene);
    }

    /** PERF-3: horizontal distance of a binding to the camera within range + margin. */
    _inReach(binding, margin) {
        const position = this._bindingPosition(binding, this._scratchB);
        const reach = (binding.range > 0 ? binding.range : 0) + margin;
        return this._distanceSq(position) <= reach * reach;
    }

    /** Recomputes binding.live and binding.effective (current intensity). */
    _refreshBinding(binding) {
        binding.live = this._isLive(binding);
        binding.effective = binding.intensity * envelope(binding.age, binding.life, binding.falloff, binding.tau);
    }

    /** World position of a binding into `out`. */
    _bindingPosition(binding, out) {
        if (binding.stationary) {
            return out.set(binding.x, binding.y, binding.z);
        }
        return binding.object.getWorldPosition(out);
    }

    _distanceSq(position) {
        const dx = position.x - this._viewerX;
        const dz = position.z - this._viewerZ;
        return dx * dx + dz * dz;
    }

    /**
     * Gives `binding` a slot: a free one, else the weakest slot (lowest priority, then
     * farthest) when the binding has a higher priority or — for an explicit request
     * (attach, updateTransient) — the same priority and is strictly closer.
     * @returns {boolean} true when the binding got a slot
     */
    _acquire(binding, explicit) {
        const slots = this._transientSlots;
        const first = binding.priority >= 3 ? 0 : 1;
        for (let index = first; index < slots.length; index += 1) {
            if (!slots[index].binding) {
                this._assign(binding, slots[index]);
                return true;
            }
        }
        let victim = null;
        let victimDistance = -1;
        for (let index = first; index < slots.length; index += 1) {
            const holder = slots[index].binding;
            const light = this.transientLights[index];
            const distance = this._distanceSq(light.position);
            if (!victim || holder.priority < victim.binding.priority
                || (holder.priority === victim.binding.priority && distance > victimDistance)) {
                victim = slots[index];
                victimDistance = distance;
            }
        }
        if (!victim) {
            return false;
        }
        const holder = victim.binding;
        let take = binding.priority > holder.priority;
        if (!take && explicit && binding.priority === holder.priority) {
            take = this._distanceSq(this._bindingPosition(binding, this._scratchB)) < victimDistance;
        }
        if (!take) {
            return false;
        }
        this._unassign(holder);
        this._assign(binding, victim);
        return true;
    }

    _assign(binding, slot) {
        slot.binding = binding;
        binding.slot = slot.index;
        const light = this.transientLights[slot.index];
        this._bindingPosition(binding, light.position);
        light.decay = 2;
        this._applySlot(binding);
    }

    /** Copies colour, range and current intensity of a lit binding to its light. */
    _applySlot(binding) {
        const light = this.transientLights[binding.slot];
        light.color.set(binding.color);
        light.distance = binding.range;
        light.intensity = binding.live ? binding.effective : 0;
    }

    _unassign(binding) {
        const slot = this._transientSlots[binding.slot];
        if (slot) {
            slot.binding = null;
            this.transientLights[slot.index].intensity = 0;
        }
        binding.slot = -1;
    }

    _updateBindings(step) {
        const bindings = this._bindings;
        let waitingPriority = -1;
        for (let index = bindings.length - 1; index >= 0; index -= 1) {
            const binding = bindings[index];
            binding.age += step;
            if (binding.life > 0 && binding.age >= binding.life) {
                this._removeBinding(index);
                continue;
            }
            this._refreshBinding(binding);
            if (binding.slot >= 0) {
                if (!binding.live || !(binding.effective > 0)
                    || (!binding.stationary && !this._inReach(binding, LIGHT_POOL_TUNING.transientReleaseMarginM))) {
                    this._unassign(binding);
                } else {
                    const light = this.transientLights[binding.slot];
                    if (!binding.stationary) {
                        binding.object.getWorldPosition(light.position);
                    }
                    light.intensity = binding.effective;
                }
            } else if (binding.live && binding.effective > 0 && binding.priority > waitingPriority
                && this._eligible(binding)) {
                waitingPriority = binding.priority;
            }
        }
        if (waitingPriority >= 0) {
            this._acquireWaiting(waitingPriority);
        }
    }

    /** A waiting binding may take a slot: live, emitting and within range + acquire margin. */
    _eligible(binding) {
        return binding.stationary || this._inReach(binding, LIGHT_POOL_TUNING.transientAcquireMarginM);
    }

    /**
     * PERF-3 (4 Hz with the anchor assignment): the nearest waiting binding takes the slot of
     * the farthest same-priority holder when it is at most takeoverRatio of its distance and
     * takeoverMinM closer. Never slot 0 (muzzle flashes). The double margin keeps two
     * bindings from swapping back and forth. At most one swap per call. No allocation.
     */
    _rebalanceTransient() {
        const slots = this._transientSlots;
        let best = null;
        let bestDistance = Infinity;
        for (let index = 0; index < this._bindings.length; index += 1) {
            const binding = this._bindings[index];
            if (binding.slot >= 0 || !binding.live || !(binding.effective > 0) || !this._eligible(binding)) continue;
            const distance = this._distanceSq(this._bindingPosition(binding, this._scratchB));
            if (distance < bestDistance) {
                best = binding;
                bestDistance = distance;
            }
        }
        if (!best) return false;
        let victim = null;
        let victimDistance = -1;
        for (let index = 1; index < slots.length; index += 1) {
            const holder = slots[index].binding;
            if (!holder || holder.priority !== best.priority) continue;
            const distance = this._distanceSq(this.transientLights[index].position);
            if (distance > victimDistance) {
                victim = slots[index];
                victimDistance = distance;
            }
        }
        if (!victim) return false;
        const near = Math.sqrt(bestDistance);
        const far = Math.sqrt(victimDistance);
        if (near > far * LIGHT_POOL_TUNING.takeoverRatio || far - near < LIGHT_POOL_TUNING.takeoverMinM) return false;
        this._unassign(victim.binding);
        this._assign(best, victim);
        this.transientLights[best.slot].intensity = best.effective;
        this.transientTakeovers += 1;
        return true;
    }

    /**
     * Waiting bindings (live, emitting, no slot) take free slots or slots of a strictly lower
     * priority, best first (priority, then distance). No same-priority takeover here, so two
     * equal requests never swap slots back and forth.
     */
    _acquireWaiting(maxWaitingPriority) {
        const slots = this._transientSlots;
        for (let guard = 0; guard < slots.length; guard += 1) {
            let hasFree = false;
            let minHeld = Infinity;
            for (let index = 0; index < slots.length; index += 1) {
                const holder = slots[index].binding;
                if (!holder) {
                    if (index > 0 || maxWaitingPriority >= 3) hasFree = true;
                } else if (index > 0 || maxWaitingPriority >= 3) {
                    minHeld = Math.min(minHeld, holder.priority);
                }
            }
            if (!hasFree && !(maxWaitingPriority > minHeld)) {
                return;
            }
            let best = null;
            let bestDistance = Infinity;
            for (let index = 0; index < this._bindings.length; index += 1) {
                const binding = this._bindings[index];
                if (binding.slot >= 0 || !binding.live || !(binding.effective > 0) || !this._eligible(binding)) {
                    continue;
                }
                if (best && binding.priority < best.priority) {
                    continue;
                }
                const distance = this._distanceSq(this._bindingPosition(binding, this._scratchB));
                if (!best || binding.priority > best.priority || distance < bestDistance) {
                    best = binding;
                    bestDistance = distance;
                }
            }
            if (!best || !this._acquire(best, false)) {
                return;
            }
            const light = this.transientLights[best.slot];
            light.intensity = best.effective;
        }
    }
}
