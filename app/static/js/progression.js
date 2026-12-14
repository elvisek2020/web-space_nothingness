/**
 * Run progression rules: kill combo, per-sector stats and bonuses, upgrades.
 * Pure logic (no DOM, no Three.js) so balance rules are unit-testable.
 */

export const COMBO = Object.freeze({
    windowSeconds: 4,
    stepPerKill: 0.1,
    maxMultiplier: 2,
});

export class ComboTracker {
    constructor() {
        this.count = 0;
        this.lastKill = -Infinity;
    }

    /** Register a kill at time `now` (seconds); returns the multiplier for it. */
    registerKill(now) {
        this.count = now - this.lastKill <= COMBO.windowSeconds ? this.count + 1 : 1;
        this.lastKill = now;
        return this.multiplier();
    }

    multiplier() {
        if (this.count <= 1) return 1;
        return Math.min(COMBO.maxMultiplier, 1 + (this.count - 1) * COMBO.stepPerKill);
    }

    /** Remaining window (0 = combo expired). */
    remaining(now) {
        return Math.max(0, COMBO.windowSeconds - (now - this.lastKill));
    }

    expire(now) {
        if (this.count > 0 && this.remaining(now) <= 0) {
            this.count = 0;
            return true;
        }
        return false;
    }

    reset() {
        this.count = 0;
        this.lastKill = -Infinity;
    }
}

export const NO_DAMAGE_BONUS_PER_SECTOR = 250;

export function emptyStats() {
    return {
        seconds: 0,
        shots: 0,
        hits: 0,
        damageTaken: 0,
        kills: {},
        killCount: 0,
        bestCombo: 0,
    };
}

export function addStats(total, sector) {
    const kills = { ...total.kills };
    Object.entries(sector.kills).forEach(([label, count]) => {
        kills[label] = (kills[label] || 0) + count;
    });
    return {
        seconds: total.seconds + sector.seconds,
        shots: total.shots + sector.shots,
        hits: total.hits + sector.hits,
        damageTaken: total.damageTaken + sector.damageTaken,
        kills,
        killCount: total.killCount + sector.killCount,
        bestCombo: Math.max(total.bestCombo, sector.bestCombo),
    };
}

export function accuracy(stats) {
    return stats.shots > 0 ? Math.min(1, stats.hits / stats.shots) : 0;
}

/** Bonus for clearing a sector without taking damage (scaled by sector number). */
export function sectorBonus(stats, sectorNumber) {
    return stats.damageTaken <= 0 && stats.killCount > 0 ? NO_DAMAGE_BONUS_PER_SECTOR * sectorNumber : 0;
}

export function formatDuration(seconds) {
    const total = Math.max(0, Math.round(seconds));
    const minutes = Math.floor(total / 60);
    const rest = String(total % 60).padStart(2, "0");
    return `${minutes}:${rest}`;
}

export function formatPercent(ratio) {
    return `${Math.round(ratio * 100)} %`;
}

export const UPGRADES = Object.freeze({
    armor: {
        label: "Pancíř",
        description: "+20 max. integrity a plné vyléčení",
        maxHpBonus: 20,
    },
    supply: {
        label: "Zásobování",
        description: "+50 % munice ze všech zdrojů",
        ammoMultiplierBonus: 0.5,
    },
    turret: {
        label: "Věžička",
        description: "+1 sada a +10 s výdrže věžičky",
        turretKits: 1,
        turretLifetimeBonus: 10,
    },
});

export const UPGRADE_CAPS = Object.freeze({
    maxHp: 180,
    ammoMultiplier: 2.5,
    turretLifetimeBonus: 40,
});

export function baseLoadout() {
    return {
        maxHp: 100,
        ammoMultiplier: 1,
        turretLifetimeBonus: 0,
        turretKits: 0,
        upgrades: [],
    };
}

/** Apply one upgrade to a loadout (returns a new object, respects caps). */
export function applyUpgrade(loadout, key) {
    const upgrade = UPGRADES[key];
    if (!upgrade) return { ...loadout };
    const next = { ...loadout, upgrades: [...loadout.upgrades, key] };
    if (upgrade.maxHpBonus) next.maxHp = Math.min(UPGRADE_CAPS.maxHp, next.maxHp + upgrade.maxHpBonus);
    if (upgrade.ammoMultiplierBonus) {
        next.ammoMultiplier = Math.min(UPGRADE_CAPS.ammoMultiplier, next.ammoMultiplier + upgrade.ammoMultiplierBonus);
    }
    if (upgrade.turretKits) next.turretKits += upgrade.turretKits;
    if (upgrade.turretLifetimeBonus) {
        next.turretLifetimeBonus = Math.min(
            UPGRADE_CAPS.turretLifetimeBonus,
            next.turretLifetimeBonus + upgrade.turretLifetimeBonus,
        );
    }
    return next;
}

/** Deterministic daily seed for a given level (same layout for everyone that day). */
export function dailyLevelSeed(daySeed, levelIndex) {
    return (Number(daySeed) * 31 + levelIndex * 7919) % 2147483647;
}
