import { describe, expect, it } from "vitest";
import {
    accuracy,
    addStats,
    applyUpgrade,
    baseLoadout,
    COMBO,
    ComboTracker,
    dailyLevelSeed,
    emptyStats,
    formatDuration,
    NO_DAMAGE_BONUS_PER_SECTOR,
    sectorBonus,
    UPGRADE_CAPS,
} from "../../app/static/js/progression.js";
import {
    actionForCode,
    bindKey,
    bindingLabel,
    DEFAULT_BINDINGS,
    defaultSettings,
    isActionHeld,
    keyLabel,
    loadSettings,
    normalizeSettings,
    resetBindings,
    saveSettings,
} from "../../app/static/js/settings.js";
import { buildAdjacency, NavRouter, shortestPath } from "../../app/static/js/navigation.js";
import { TipTracker, TIPS } from "../../app/static/js/tips.js";
import { MessageQueue, MESSAGE_PRIORITY } from "../../app/static/js/hud.js";

function memoryStorage() {
    const data = new Map();
    return {
        getItem: (key) => (data.has(key) ? data.get(key) : null),
        setItem: (key, value) => data.set(key, String(value)),
        removeItem: (key) => data.delete(key),
    };
}

describe("combo", () => {
    it("grows by 0.1 per quick kill, caps at ×2 and resets after the window", () => {
        const combo = new ComboTracker();
        expect(combo.registerKill(0)).toBe(1);
        expect(combo.registerKill(1)).toBeCloseTo(1.1);
        expect(combo.registerKill(2)).toBeCloseTo(1.2);
        for (let index = 0; index < 20; index += 1) combo.registerKill(3);
        expect(combo.multiplier()).toBe(COMBO.maxMultiplier);
        expect(combo.registerKill(3 + COMBO.windowSeconds + 0.5)).toBe(1);
    });

    it("expires only once the window has passed", () => {
        const combo = new ComboTracker();
        combo.registerKill(10);
        combo.registerKill(11);
        expect(combo.expire(12)).toBe(false);
        expect(combo.expire(11 + COMBO.windowSeconds + 0.01)).toBe(true);
        expect(combo.count).toBe(0);
    });
});

describe("stats and bonuses", () => {
    it("sums sector stats into run stats", () => {
        const first = { ...emptyStats(), seconds: 30, shots: 10, hits: 5, killCount: 3, kills: { Plazivec: 3 }, bestCombo: 3 };
        const second = { ...emptyStats(), seconds: 20, shots: 10, hits: 10, damageTaken: 15, killCount: 2, kills: { Plazivec: 1, Lovec: 1 }, bestCombo: 2 };
        const total = addStats(addStats(emptyStats(), first), second);
        expect(total.seconds).toBe(50);
        expect(total.kills).toEqual({ Plazivec: 4, Lovec: 1 });
        expect(total.bestCombo).toBe(3);
        expect(accuracy(total)).toBeCloseTo(0.75);
        expect(accuracy(emptyStats())).toBe(0);
    });

    it("awards the no-damage bonus only for a clean sector with kills", () => {
        expect(sectorBonus({ ...emptyStats(), killCount: 5 }, 3)).toBe(NO_DAMAGE_BONUS_PER_SECTOR * 3);
        expect(sectorBonus({ ...emptyStats(), killCount: 5, damageTaken: 1 }, 3)).toBe(0);
        expect(sectorBonus(emptyStats(), 3)).toBe(0);
    });

    it("formats durations as m:ss", () => {
        expect(formatDuration(0)).toBe("0:00");
        expect(formatDuration(65.4)).toBe("1:05");
    });
});

describe("upgrades", () => {
    it("applies upgrades immutably and respects caps", () => {
        let loadout = baseLoadout();
        const before = { ...loadout };
        loadout = applyUpgrade(loadout, "armor");
        expect(before.maxHp).toBe(100);
        expect(loadout.maxHp).toBe(120);
        for (let index = 0; index < 10; index += 1) loadout = applyUpgrade(loadout, "armor");
        expect(loadout.maxHp).toBe(UPGRADE_CAPS.maxHp);
        loadout = applyUpgrade(loadout, "turret");
        expect(loadout.turretKits).toBe(1);
        expect(loadout.turretLifetimeBonus).toBe(10);
        loadout = applyUpgrade(loadout, "supply");
        expect(loadout.ammoMultiplier).toBeCloseTo(1.5);
        expect(applyUpgrade(loadout, "nonsense")).toEqual(loadout);
    });

    it("daily seeds are deterministic per day and differ per level", () => {
        expect(dailyLevelSeed(20261214, 0)).toBe(dailyLevelSeed(20261214, 0));
        expect(dailyLevelSeed(20261214, 0)).not.toBe(dailyLevelSeed(20261214, 1));
        expect(dailyLevelSeed(20261214, 0)).not.toBe(dailyLevelSeed(20261215, 0));
    });
});

describe("settings", () => {
    it("normalizes untrusted stored values", () => {
        const settings = normalizeSettings({
            sensitivity: 99,
            fov: "abc",
            volume: -1,
            invertY: "yes",
            bindings: { forward: ["KeyI", "Escape", 5], bogus: ["KeyX"] },
        });
        expect(settings.sensitivity).toBe(2.5);
        expect(settings.fov).toBe(72);
        expect(settings.volume).toBe(0);
        expect(settings.invertY).toBe(false);
        expect(settings.bindings.forward).toEqual(["KeyI"]);
        expect(settings.bindings.back).toEqual(DEFAULT_BINDINGS.back);
        expect(normalizeSettings(null)).toEqual(defaultSettings());
    });

    it("round-trips through storage and survives corrupt JSON", () => {
        const storage = memoryStorage();
        const settings = defaultSettings();
        settings.fov = 90;
        saveSettings(settings, storage);
        expect(loadSettings(storage).fov).toBe(90);
        storage.setItem("orion_settings", "{broken");
        expect(loadSettings(storage)).toEqual(defaultSettings());
    });

    it("rebinding moves a key away from its previous action", () => {
        const settings = defaultSettings();
        expect(bindKey(settings, "interact", "KeyW")).toBe(true);
        expect(actionForCode(settings, "KeyW")).toBe("interact");
        expect(settings.bindings.forward).toEqual(["ArrowUp"]);
        expect(settings.bindings.interact).toEqual(["KeyW", "KeyE"]);
        expect(bindKey(settings, "interact", "Escape")).toBe(false);
        resetBindings(settings);
        expect(actionForCode(settings, "KeyW")).toBe("forward");
    });

    it("checks held actions and labels keys in Czech", () => {
        const settings = defaultSettings();
        expect(isActionHeld(settings, new Set(["ArrowLeft"]), "left")).toBe(true);
        expect(isActionHeld(settings, new Set(["KeyQ"]), "left")).toBe(false);
        expect(keyLabel("KeyW")).toBe("W");
        expect(keyLabel("Digit3")).toBe("3");
        expect(keyLabel("Space")).toBe("Mezerník");
        expect(bindingLabel(settings, "forward")).toBe("W / ↑");
    });
});

describe("navigation", () => {
    const graph = {
        navNodes: [
            { id: "a", x: 0, z: 0 },
            { id: "b", x: 10, z: 0 },
            { id: "c", x: 10, z: 10 },
            { id: "d", x: 50, z: 50 },
        ],
        navEdges: [["a", "b"], ["b", "a"], ["b", "c"], ["c", "b"]],
    };

    it("finds the shortest hop path and reports unreachable nodes", () => {
        const adjacency = buildAdjacency(graph.navEdges);
        expect(shortestPath(adjacency, "a", "c")).toEqual(["a", "b", "c"]);
        expect(shortestPath(adjacency, "a", "d")).toEqual([]);
        expect(shortestPath(adjacency, "a", "a")).toEqual(["a"]);
    });

    it("routes via waypoints and skips the node we stand on", () => {
        const router = new NavRouter(graph);
        expect(router.ready).toBe(true);
        expect(router.route({ x: 0.2, z: 0 }, { x: 10.5, z: 9.5 })).toEqual([
            { x: 10, z: 0 },
            { x: 10, z: 10 },
        ]);
        expect(new NavRouter(null).route({ x: 0, z: 0 }, { x: 1, z: 1 })).toEqual([]);
    });

    it("prefers a visible entry node", () => {
        const router = new NavRouter(graph);
        const visible = (from, node) => node.id !== "a";
        const route = router.route({ x: 1, z: 0 }, { x: 10, z: 10 }, visible);
        expect(route[0]).toEqual({ x: 10, z: 0 });
    });
});

describe("tips", () => {
    it("shows each tip once and remembers it", () => {
        const storage = memoryStorage();
        const tracker = new TipTracker(storage);
        expect(tracker.take("radar")).toBe(TIPS.radar);
        expect(tracker.take("radar")).toBeNull();
        expect(new TipTracker(storage).take("radar")).toBeNull();
        expect(tracker.take("unknown")).toBeNull();
        tracker.reset();
        expect(new TipTracker(storage).take("radar")).toBe(TIPS.radar);
    });
});

describe("HUD message queue", () => {
    function setup() {
        const shown = [];
        const timers = [];
        const queue = new MessageQueue(
            (text) => shown.push(text),
            () => shown.push("<hidden>"),
            (fn) => { timers.push(fn); return timers.length; },
            () => {},
        );
        return { queue, shown, flush: () => timers.shift()?.() };
    }

    it("queues equal priority instead of overwriting", () => {
        const { queue, shown, flush } = setup();
        queue.push("+25 HP", 900);
        queue.push("SEBRÁNO · MUNICE", 900);
        expect(shown).toEqual(["+25 HP"]);
        flush();
        expect(shown).toEqual(["+25 HP", "SEBRÁNO · MUNICE"]);
        flush();
        expect(shown.at(-1)).toBe("<hidden>");
    });

    it("lets higher priority interrupt and drops duplicates", () => {
        const { queue, shown } = setup();
        queue.push("info", 900, MESSAGE_PRIORITY.info);
        queue.push("BOSS", 900, MESSAGE_PRIORITY.critical);
        queue.push("BOSS", 900, MESSAGE_PRIORITY.critical);
        expect(shown).toEqual(["info", "BOSS"]);
    });
});
