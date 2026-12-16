/** One-time onboarding tips, remembered in localStorage. */

export const TIPS_KEY = "orion_tips_seen";

export const TIPS = Object.freeze({
    // C7: the motion sensor is a layer of the corner minimap (world-ui), enemies only.
    // MAP-1: contacts only in revealed rooms (the terminal's plan alone reveals none).
    radar: "Senzor pohybu na mapě okolí: červená tečka = vetřelec, blikající = na stropě, kroužek = boss. Ukazuje jen prozkoumané prostory.",
    pickup: "Předměty sebereš tím, že přes ně projdeš.",
    weapon: "Zbraně přepínáš klávesami 1 / 2 / 3 nebo kolečkem myši.",
    overheat: "Pulzní puška se přehřála. Chvíli nestřílej, nebo přepni na jinou zbraň.",
    airlock: "Přechodová komora vysaje vetřelce v okolí. Bosse jen těžce zraní.",
    turret: "Sadu věžičky položíš klávesou T. Věžička sama střílí po vetřelcích.",
    oxygen: "Tady chybí kyslík. Mimo zónu se zásoba zase doplní.",
    combo: "Zabíjej rychle za sebou: kombo násobí body až dvojnásobně.",
});

export class TipTracker {
    constructor(storage = globalThis.localStorage) {
        this.storage = storage;
        this.seen = new Set();
        try {
            const stored = JSON.parse(storage?.getItem(TIPS_KEY) || "[]");
            if (Array.isArray(stored)) stored.forEach((key) => this.seen.add(String(key)));
        } catch {
            // Corrupt storage: start fresh.
        }
    }

    /** Text of the tip if it was never shown (and mark it shown), else null. */
    take(key) {
        if (!TIPS[key] || this.seen.has(key)) return null;
        this.seen.add(key);
        try {
            this.storage?.setItem(TIPS_KEY, JSON.stringify([...this.seen]));
        } catch {
            // Ignore quota/private mode.
        }
        return TIPS[key];
    }

    reset() {
        this.seen.clear();
        try {
            this.storage?.removeItem(TIPS_KEY);
        } catch {
            // Ignore.
        }
    }
}
