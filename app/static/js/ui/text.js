// [INT] Player-facing texts, Czech plurals and labels (moved from main.js, 05 §1.1).
import { ENEMY_TYPES, WEAPONS } from "../config.js";
import { BOSS_GROUPS } from "../config/level-threats.js";
import { keyLabel } from "../settings.js";

const PICKUP_LABELS = {
    health: "LÉKÁRNIČKA",
    ammo: "MUNICE",
    oxygen: "KYSLÍK",
    turret: "SADA VĚŽIČKY",
};

export function pickupMessage(kind, subtype) {
    if (kind === "weapon" || (kind === "ammo" && subtype)) {
        const weapon = WEAPONS[subtype]?.label || "ZBRAŇ";
        return kind === "weapon" ? `NOVÁ ZBRAŇ · ${weapon}` : `MUNICE · ${weapon}`;
    }
    return `SEBRÁNO · ${PICKUP_LABELS[kind] || kind.toUpperCase()}`;
}

export function czPlural(count, one, few, many) {
    const rule = new Intl.PluralRules("cs").select(count);
    if (rule === "one") return one;
    if (rule === "few") return few;
    return many;
}

/** Player-facing boss name (03 §17 #7): composite bosses of BOSS_GROUPS, else the v7 label of the type. */
export function bossLabel(bossKey) {
    const group = BOSS_GROUPS[bossKey]?.label;
    if (group) return group;
    const type = ENEMY_TYPES[bossKey];
    return type ? (type.v7?.label ?? type.label) : "Neznámý boss";
}

/** Player-facing label of an enemy type (the v7 names, 03 §17 #7). */
export function enemyLabel(type) {
    const definition = ENEMY_TYPES[type];
    if (!definition) return null;
    return definition.v7?.label ?? definition.label;
}

/** Label of the boss room (05 §1.8), "" without an arena. */
export function bossLocation(world) {
    if (!world?.bossRoomId) return "";
    return world.rooms?.find((room) => room.id === world.bossRoomId)?.label || "";
}

export function weaponKeyLabels(settings) {
    return {
        pulse: keyLabel(settings.bindings.weapon1[0]),
        shotgun: keyLabel(settings.bindings.weapon2[0]),
        flamethrower: keyLabel(settings.bindings.weapon3[0]),
    };
}
