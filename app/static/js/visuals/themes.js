// Sector lighting themes (04 §5.2). Pure: no `three`, no DOM.
//
// themeForLevel(levelConfig)  → frozen base theme of a sector
// themeForRoom(theme, room)   → new plain LightingTheme for one room
//                               (room overrides, Room.lightProfile, Room.tags)
// resolveTheme(levelConfig, room) = themeForRoom(themeForLevel(levelConfig), room)
//
// A resolved theme carries two extra fields: `profile` (effective
// Room.lightProfile, interpreted by anchor-content.js) and `roomKind`.

import { ROOM_LIGHT_RULES, VISUAL_THEMES } from "../config/visuals.js";

export const THEME_KEYS = Object.freeze(VISUAL_THEMES.map((theme) => theme.key));

export const LIGHT_PROFILES = Object.freeze(["normal", "emergency", "dark", "flicker"]);

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneValue(value) {
    if (Array.isArray(value)) {
        return value.map(cloneValue);
    }
    if (isPlainObject(value)) {
        const out = {};
        for (const key of Object.keys(value)) {
            out[key] = cloneValue(value[key]);
        }
        return out;
    }
    return value;
}

// One level deep merge: nested objects (fog, emergency, grade, emitters) are
// merged key by key, everything else is replaced.
function mergeInto(target, override) {
    if (!isPlainObject(override)) {
        return target;
    }
    for (const key of Object.keys(override)) {
        const value = override[key];
        if (isPlainObject(value) && isPlainObject(target[key])) {
            target[key] = { ...target[key], ...cloneValue(value) };
        } else {
            target[key] = cloneValue(value);
        }
    }
    return target;
}

export function themeByKey(key) {
    return VISUAL_THEMES.find((theme) => theme.key === key) ?? null;
}

// Base theme of a sector: `levelConfig.visualTheme` (theme key) wins, then
// `levelConfig.number` (1..9, wraps around), a bare number is accepted too.
export function themeForLevel(levelConfig) {
    if (levelConfig && typeof levelConfig.visualTheme === "string") {
        const byKey = themeByKey(levelConfig.visualTheme);
        if (byKey) {
            return byKey;
        }
    }
    const number = typeof levelConfig === "number" ? levelConfig : Number(levelConfig?.number);
    if (!Number.isFinite(number)) {
        return VISUAL_THEMES[0];
    }
    const count = VISUAL_THEMES.length;
    const index = (((Math.round(number) - 1) % count) + count) % count;
    return VISUAL_THEMES[index];
}

// Room specific theme. `room` may be null (anchors without a room).
export function themeForRoom(theme, room) {
    const { roomOverrides, ...rest } = theme;
    const resolved = cloneValue(rest);
    resolved.growLight = resolved.growLight ?? null;
    resolved.mainColor = resolved.mainColor ?? null;
    resolved.roomKind = room?.kind ?? null;

    if (room && roomOverrides && roomOverrides[room.kind]) {
        mergeInto(resolved, roomOverrides[room.kind]);
    }

    const profile = LIGHT_PROFILES.includes(room?.lightProfile) ? room.lightProfile : "normal";
    resolved.profile = profile;
    if (profile === "flicker") {
        resolved.faultyRatio = ROOM_LIGHT_RULES.flickerFaultyRatio;
    }

    const tags = Array.isArray(room?.tags) ? room.tags : [];
    if (tags.includes("damaged")) {
        resolved.faultyRatio = Math.min(1, resolved.faultyRatio + ROOM_LIGHT_RULES.damagedFaultyBonus);
        resolved.emitters = {
            ...resolved.emitters,
            sparks: resolved.emitters.sparks * ROOM_LIGHT_RULES.damagedSparksScale,
        };
    }
    if (tags.includes("vent")) {
        resolved.emitters = {
            ...resolved.emitters,
            steam: resolved.emitters.steam * ROOM_LIGHT_RULES.ventSteamScale,
        };
    }
    return resolved;
}

export function resolveTheme(levelConfig, room = null) {
    return themeForRoom(themeForLevel(levelConfig), room);
}
