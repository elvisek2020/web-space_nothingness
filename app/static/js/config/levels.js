// [INT] LEVEL_CONFIGS = merge(LEVEL_META, LEVEL_LAYOUTS, LEVEL_THREATS) (05 §3.6).
// Key order matches the pre-F0 objects: identity, threats, features, layout.
import { LEVEL_COUNT } from "./core.js";
import { LEVEL_LAYOUTS } from "./level-layouts.js";
import { LEVEL_META } from "./level-meta.js";
import { LEVEL_THREATS } from "./level-threats.js";

function composeLevel(index) {
    const { number, name, subtitle, accent, fog, ...features } = LEVEL_META[index];
    return Object.freeze({
        number,
        name,
        subtitle,
        accent,
        fog,
        ...LEVEL_THREATS[index],
        ...features,
        layout: LEVEL_LAYOUTS[index],
    });
}

export const LEVEL_CONFIGS = Object.freeze(
    Array.from({ length: LEVEL_COUNT }, (_, index) => composeLevel(index)),
);
