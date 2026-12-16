/**
 * Player settings (look, audio, key bindings) persisted in localStorage.
 * Pure helpers so the rules are unit-testable without a browser.
 */

export const SETTINGS_KEY = "orion_settings";

export const ACTIONS = Object.freeze([
    "forward",
    "back",
    "left",
    "right",
    "interact",
    "turret",
    "flashlight",
    "map",
    "weapon1",
    "weapon2",
    "weapon3",
    "mute",
    "fullscreen",
]);

export const ACTION_LABELS = Object.freeze({
    forward: "Dopředu",
    back: "Dozadu",
    left: "Doleva",
    right: "Doprava",
    interact: "Interakce",
    turret: "Položit věžičku",
    flashlight: "Baterka",
    map: "Mapa stanice",
    weapon1: "Pulzní puška",
    weapon2: "Brokovnice",
    weapon3: "Plamenomet",
    mute: "Vypnout zvuk",
    fullscreen: "Celá obrazovka",
});

export const DEFAULT_BINDINGS = Object.freeze({
    forward: ["KeyW", "ArrowUp"],
    back: ["KeyS", "ArrowDown"],
    left: ["KeyA", "ArrowLeft"],
    right: ["KeyD", "ArrowRight"],
    interact: ["KeyE"],
    turret: ["KeyT"],
    // F, M and Tab are taken or reserved; G is used by the rebinding E2E test (05 §3.7).
    flashlight: ["KeyQ"],
    map: ["KeyN"],
    weapon1: ["Digit1"],
    weapon2: ["Digit2"],
    weapon3: ["Digit3"],
    mute: ["KeyM"],
    fullscreen: ["KeyF"],
});

export const LIMITS = Object.freeze({
    sensitivity: { min: 0.3, max: 2.5, step: 0.05 },
    fov: { min: 60, max: 100, step: 1 },
    volume: { min: 0, max: 1, step: 0.05 },
    // Camera effects of the v7 look (04 §18 R-INT4): stream D reads them live.
    cameraShake: { min: 0, max: 1, step: 0.05 },
});

// Keys the game reserves: Escape releases pointer lock, Tab/Meta belong to the OS.
const RESERVED_CODES = new Set(["Escape", "Tab", "MetaLeft", "MetaRight", "OSLeft", "OSRight"]);

export function defaultSettings() {
    return {
        sensitivity: 1,
        invertY: false,
        fov: 72,
        volume: 0.8,
        cameraShake: 1,
        headBob: true,
        filmGrain: true,
        bindings: cloneBindings(DEFAULT_BINDINGS),
    };
}

function cloneBindings(bindings) {
    return Object.fromEntries(ACTIONS.map((action) => [action, [...(bindings[action] || [])]]));
}

function clamp(value, { min, max }, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
}

/**
 * Merge untrusted stored data over the defaults; never throws.
 * An action missing from the stored bindings (e.g. one added in a newer version)
 * gets its default keys minus those the stored actions already use, so a key
 * the player rebound earlier never ends up on two actions (it stays `[]` then).
 */
export function normalizeSettings(raw) {
    const defaults = defaultSettings();
    if (!raw || typeof raw !== "object") return defaults;
    const bindings = cloneBindings(DEFAULT_BINDINGS);
    if (raw.bindings && typeof raw.bindings === "object") {
        const missing = [];
        const used = new Set();
        ACTIONS.forEach((action) => {
            const codes = raw.bindings[action];
            if (Array.isArray(codes)) {
                const valid = codes.filter((code) => typeof code === "string" && code && !RESERVED_CODES.has(code));
                bindings[action] = [...new Set(valid)].slice(0, 2);
                bindings[action].forEach((code) => used.add(code));
            } else {
                missing.push(action);
            }
        });
        missing.forEach((action) => {
            bindings[action] = bindings[action].filter((code) => !used.has(code));
        });
    }
    return {
        sensitivity: clamp(raw.sensitivity, LIMITS.sensitivity, defaults.sensitivity),
        invertY: raw.invertY === true,
        fov: Math.round(clamp(raw.fov, LIMITS.fov, defaults.fov)),
        volume: clamp(raw.volume, LIMITS.volume, defaults.volume),
        cameraShake: clamp(raw.cameraShake, LIMITS.cameraShake, defaults.cameraShake),
        headBob: raw.headBob !== false,
        filmGrain: raw.filmGrain !== false,
        bindings,
    };
}

export function loadSettings(storage = globalThis.localStorage) {
    try {
        return normalizeSettings(JSON.parse(storage?.getItem(SETTINGS_KEY) || "null"));
    } catch {
        return defaultSettings();
    }
}

export function saveSettings(settings, storage = globalThis.localStorage) {
    try {
        storage?.setItem(SETTINGS_KEY, JSON.stringify(normalizeSettings(settings)));
    } catch {
        // Private mode / quota: settings simply stay for this session.
    }
}

export function actionForCode(settings, code) {
    return ACTIONS.find((action) => settings.bindings[action]?.includes(code)) || null;
}

export function isActionHeld(settings, keys, action) {
    // Called four times per frame by the player: a plain loop, no closure (PERF-4).
    const codes = settings.bindings[action];
    if (!codes) return false;
    for (let index = 0; index < codes.length; index += 1) {
        if (keys.has(codes[index])) return true;
    }
    return false;
}

/**
 * Bind `code` as the primary key of `action`. A key may belong to one action
 * only, so it is removed from any other action first (no double bindings).
 * Returns false for reserved keys.
 */
export function bindKey(settings, action, code) {
    if (!ACTIONS.includes(action) || !code || RESERVED_CODES.has(code)) return false;
    ACTIONS.forEach((other) => {
        settings.bindings[other] = settings.bindings[other].filter((existing) => existing !== code);
    });
    const secondary = settings.bindings[action].filter((existing) => existing !== code).slice(0, 1);
    settings.bindings[action] = [code, ...secondary];
    return true;
}

export function resetBindings(settings) {
    settings.bindings = cloneBindings(DEFAULT_BINDINGS);
}

const SPECIAL_KEY_LABELS = {
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Space: "Mezerník",
    Enter: "Enter",
    Backspace: "Backspace",
    ShiftLeft: "Shift",
    ShiftRight: "Pravý Shift",
    ControlLeft: "Ctrl",
    ControlRight: "Pravý Ctrl",
    AltLeft: "Alt",
    AltRight: "Pravý Alt",
    CapsLock: "Caps Lock",
};

export function keyLabel(code) {
    if (!code) return "—";
    if (SPECIAL_KEY_LABELS[code]) return SPECIAL_KEY_LABELS[code];
    if (code.startsWith("Key")) return code.slice(3);
    if (code.startsWith("Digit")) return code.slice(5);
    if (code.startsWith("Numpad")) return `Num ${code.slice(6)}`;
    return code;
}

export function bindingLabel(settings, action) {
    const codes = settings.bindings[action] || [];
    return codes.length ? codes.map(keyLabel).join(" / ") : "nepřiřazeno";
}
