// [B] Menu and HUD event handlers of the v7 review: the start failure line (CORR-4, R7),
// stale "CÍL: …" messages after an objective change and the "VETŘELCI" row in the clear
// step (GAME-6, UI-1). Fake bus elements, no DOM.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EventBus, EVENTS } from "../../app/static/js/core/events.js";
import { MessageQueue } from "../../app/static/js/hud.js";
import { applyObjectiveChange } from "../../app/static/js/ui/hud-bindings.js";
import { bindStartError, START_FAILED_EVENT } from "../../app/static/js/ui/start-error.js";
import { OBJECTIVE_TEXT } from "../../app/static/js/world/objectives.js";

function fakeElement() {
    const classes = new Set(["menu-error", "hidden"]);
    return {
        textContent: "",
        classList: {
            add: (name) => classes.add(name),
            contains: (name) => classes.has(name),
            toggle: (name, force) => {
                const on = force === undefined ? !classes.has(name) : Boolean(force);
                if (on) classes.add(name);
                else classes.delete(name);
                return on;
            },
        },
    };
}

describe("start failure line of the menu (CORR-4)", () => {
    it("shows core's message on session:start-failed and hides it on the next start", () => {
        const bus = new EventBus({ rethrow: true });
        const element = fakeElement();
        const line = bindStartError(bus, element, EVENTS);
        expect(EVENTS.startFailed ?? START_FAILED_EVENT).toBe("session:start-failed");
        const message = "Prohlížeč nepodporuje WebGL nebo je vypnutá hardwarová akcelerace.";
        bus.emit(EVENTS.startFailed ?? START_FAILED_EVENT, { kind: "webgl", message });
        expect(element.textContent).toBe(message);
        expect(element.classList.contains("hidden")).toBe(false);
        line.hide();
        expect(element.textContent).toBe("");
        expect(element.classList.contains("hidden")).toBe(true);
        // An event without a text keeps the line hidden.
        bus.emit(START_FAILED_EVENT, { kind: "load" });
        expect(element.classList.contains("hidden")).toBe(true);
        line.dispose();
        expect(bus.listenerCount(START_FAILED_EVENT)).toBe(0);
    });

    it("works with an older core (no EVENTS.startFailed) and without the element", () => {
        const bus = new EventBus({ rethrow: true });
        const element = fakeElement();
        bindStartError(bus, element, {});
        bus.emit(START_FAILED_EVENT, { message: "Spojení se stanicí selhalo." });
        expect(element.textContent).toBe("Spojení se stanicí selhalo.");
        expect(() => bindStartError(bus, null, EVENTS).hide()).not.toThrow();
        expect(() => bindStartError(null, element, EVENTS)).not.toThrow();
    });

    it("menu.js hides the line before every start and never leaves a rejected start unhandled", () => {
        const source = readFileSync(new URL("../../app/static/js/ui/menu.js", import.meta.url), "utf8");
        expect(source).toContain('bindStartError(ctx.bus, document.getElementById("start-error"), EVENTS)');
        expect(source).toMatch(/startError\.hide\(\);\s*Promise\.resolve\(startNewGame\(ctx, mode\)\)\.catch\(\(\) => \{\}\);/);
        for (const id of ["start-btn", "daily-btn", "retry-btn", "victory-retry-btn"]) {
            expect(source).toMatch(new RegExp(`getElementById\\("${id}"\\)\\.addEventListener\\("click", \\(\\) => start\\(`));
        }
        const html = readFileSync(new URL("../../app/templates/index.html", import.meta.url), "utf8");
        expect(html).toContain('<p id="start-error" class="menu-error hidden" role="alert"></p>');
    });
});

describe("objective change in the HUD (GAME-6, UI-1)", () => {
    function hudSpy() {
        const shown = [];
        const timers = [];
        const queue = new MessageQueue(
            (text) => shown.push(text),
            () => shown.push("<hidden>"),
            (fn) => {
                timers.push(fn);
                return timers.length;
            },
            () => {},
        );
        const hud = {
            objective: null,
            highlight: null,
            setObjective(label) {
                this.objective = label;
            },
            dropMessages: (stale) => queue.drop(stale),
            setRemainingHighlight(on) {
                this.highlight = on;
            },
        };
        return { hud, queue, shown, flush: () => timers.shift()?.() };
    }

    it("drops queued and shown messages of the old objective, keeps the new one and the rest", () => {
        const { hud, queue, shown, flush } = hudSpy();
        const old = OBJECTIVE_TEXT.objective("Najdi terminál ŘÍZENÍ DOKU");
        const next = OBJECTIVE_TEXT.objective("Vstup do arény: NÁKLADOVÝ DOK");
        queue.push(old, 2600);
        queue.push("PŘÍSTUP DO ARÉNY ODEMČEN · PLÁN SEKTORU STAŽEN", 3200);
        queue.push(OBJECTIVE_TEXT.objective("Zneškodni bosse"), 2600);
        expect(shown).toEqual([old]);
        applyObjectiveChange(hud, { id: "arena", label: "Vstup do arény: NÁKLADOVÝ DOK" });
        expect(hud.objective).toBe("Vstup do arény: NÁKLADOVÝ DOK");
        // The old objective gave way at once; the unlock message stays.
        expect(shown).toEqual([old, "PŘÍSTUP DO ARÉNY ODEMČEN · PLÁN SEKTORU STAŽEN"]);
        queue.push(next, 2600);
        flush();
        expect(shown.at(-1)).toBe(next);
        flush();
        expect(shown.at(-1)).toBe("<hidden>");
        expect(hud.highlight).toBe(false);
    });

    it("highlights the VETŘELCI row only in the clear step; a moved clear target keeps its message", () => {
        const { hud, queue, shown } = hudSpy();
        const clear = OBJECTIVE_TEXT.objective("Dočisti sektor");
        queue.push(clear, 2600);
        applyObjectiveChange(hud, { id: "clear", label: "Dočisti sektor", target: { x: 1, z: 2 } });
        expect(hud.highlight).toBe(true);
        expect(shown).toEqual([clear]);
        applyObjectiveChange(hud, { id: "escape", label: "Uteč k únikovým modulům" });
        expect(hud.highlight).toBe(false);
    });

    it("index.html names the row VETŘELCI for screen readers too", () => {
        const html = readFileSync(new URL("../../app/templates/index.html", import.meta.url), "utf8");
        expect(html).toContain('aria-label="Zbývající vetřelci">VETŘELCI <span id="remaining-value">0</span>');
        expect(html).not.toContain(">CÍLE <");
        expect(html).toContain('content="Vetřelčí stanice – 3D FPS v prohlížeči na palubě ORION-9."');
    });
});
