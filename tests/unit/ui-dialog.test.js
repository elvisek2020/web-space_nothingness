// [B] Modal confirmation dialog (UI-M1, hotfix v7.1): ui/dialog.js with stand-in elements
// (no jsdom). Opening (texts, showModal, default focus on the cancel button), the answers
// (buttons, Esc, the browser's cancel and close), the key filter in front of the game's
// listeners, the focus trap and the focus return; the markup of index.html, the stylesheet
// and the wiring of menu.js (no window.confirm any more).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
    CONFIRM_IDS,
    CONFIRM_RULES,
    CONFIRM_TEXT,
    createConfirmDialog,
    nextFocus,
} from "../../app/static/js/ui/dialog.js";
import { ZERO_SCORE_TEXT } from "../../app/static/js/game/scoring.js";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

class FakeTarget {
    constructor() {
        this.listeners = [];
    }

    addEventListener(type, handler, capture = false) {
        this.listeners.push({ type, handler, capture: capture === true });
    }

    removeEventListener(type, handler, capture = false) {
        this.listeners = this.listeners.filter((entry) => !(entry.type === type && entry.handler === handler && entry.capture === (capture === true)));
    }

    count(type) {
        return this.listeners.filter((entry) => entry.type === type).length;
    }

    /** Capture listeners first, then the others, in registration order; honours stopImmediatePropagation. */
    dispatch(type, event = {}) {
        const ordered = [
            ...this.listeners.filter((entry) => entry.type === type && entry.capture),
            ...this.listeners.filter((entry) => entry.type === type && !entry.capture),
        ];
        for (const entry of ordered) {
            if (event.stopped) break;
            entry.handler(event);
        }
        return event;
    }
}

class FakeElement extends FakeTarget {
    constructor(doc, id, { focusable = true } = {}) {
        super();
        this.doc = doc;
        this.id = id;
        this.focusable = focusable;
        this.textContent = "";
        this.children = [];
        this.parent = null;
        this.isConnected = true;
        const classes = new Set();
        this.classList = {
            contains: (name) => classes.has(name),
            toggle: (name, force) => {
                const on = force === undefined ? !classes.has(name) : Boolean(force);
                if (on) classes.add(name);
                else classes.delete(name);
                return on;
            },
        };
    }

    append(...children) {
        children.forEach((child) => {
            child.parent = this;
            this.children.push(child);
        });
    }

    contains(element) {
        for (let node = element; node; node = node.parent) if (node === this) return true;
        return false;
    }

    focus() {
        if (this.focusable && this.isConnected) this.doc.activeElement = this;
    }

    click() {
        this.dispatch("click", { target: this });
    }
}

class FakeDialog extends FakeElement {
    constructor(doc, id) {
        super(doc, id, { focusable: false });
        this.open = false;
        this.showModalCalls = 0;
        this.closeCalls = 0;
        this.pendingCloseEvents = 0;
    }

    showModal() {
        if (this.open) throw new Error("InvalidStateError: already open");
        this.open = true;
        this.showModalCalls += 1;
    }

    /** Like the browser: `open` drops at once, the close event follows in a later task. */
    close() {
        if (!this.open) return;
        this.open = false;
        this.closeCalls += 1;
        this.pendingCloseEvents += 1;
    }

    flushCloseEvents() {
        while (this.pendingCloseEvents > 0) {
            this.pendingCloseEvents -= 1;
            this.dispatch("close", { target: this });
        }
    }
}

function keyEvent(key, extra = {}) {
    return {
        key,
        code: extra.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key),
        shiftKey: false,
        repeat: false,
        defaultPrevented: false,
        stopped: false,
        preventDefault() {
            this.defaultPrevented = true;
        },
        stopImmediatePropagation() {
            this.stopped = true;
        },
        ...extra,
    };
}

function setup({ armDelayMs = CONFIRM_RULES.armDelayMs } = {}) {
    const doc = { activeElement: null };
    const win = new FakeTarget();
    const root = new FakeDialog(doc, CONFIRM_IDS.root);
    const title = new FakeElement(doc, CONFIRM_IDS.title, { focusable: false });
    const text = new FakeElement(doc, CONFIRM_IDS.text, { focusable: false });
    const cancel = new FakeElement(doc, CONFIRM_IDS.cancel);
    const accept = new FakeElement(doc, CONFIRM_IDS.accept);
    root.append(title, text, cancel, accept);
    const opener = new FakeElement(doc, "abandon-btn");
    const body = new FakeElement(doc, "body", { focusable: false });
    doc.activeElement = opener;
    let time = 1000;
    const dialog = createConfirmDialog({ root, title, text, cancel, accept }, {
        window: win,
        document: doc,
        now: () => time,
        rules: { armDelayMs },
    });
    // The game's own key listeners (player.js, menu.js: window, bubble phase).
    const gameKeys = [];
    win.addEventListener("keydown", (event) => gameKeys.push(event.code));
    return {
        doc, win, root, title, text, cancel, accept, opener, body, dialog, gameKeys,
        advance: (ms) => { time += ms; },
        press: (key, extra) => win.dispatch("keydown", keyEvent(key, extra)),
    };
}

const question = (extra = {}) => ({ ...CONFIRM_TEXT.abandon(1250), ...extra });

describe("confirmation dialog: opening (UI-M1)", () => {
    it("fills the texts, opens modally and puts the focus on the cancel button", () => {
        const { dialog, root, title, text, cancel, accept, doc, win } = setup();
        expect(dialog.isOpen).toBe(false);
        dialog.open(question());
        expect(root.open).toBe(true);
        expect(root.showModalCalls).toBe(1);
        expect(dialog.isOpen).toBe(true);
        expect(title.textContent).toBe("Vzdát misi?");
        expect(text.textContent).toContain("1250");
        expect(cancel.textContent).toBe("Zůstat v misi");
        expect(accept.textContent).toBe("Vzdát misi");
        // Irreversible: Enter right after opening must hit the safe answer.
        expect(doc.activeElement).toBe(cancel);
        expect(accept.classList.contains("btn-danger")).toBe(true);
        // One capture-phase key listener while open.
        expect(win.listeners.filter((entry) => entry.type === "keydown" && entry.capture)).toHaveLength(1);
    });

    it("a reversible question starts on the confirming button without the danger colours", () => {
        const { dialog, accept, doc } = setup();
        dialog.open(question({ irreversible: false }));
        expect(doc.activeElement).toBe(accept);
        expect(accept.classList.contains("btn-danger")).toBe(false);
    });

    it("answers no without opening when the dialog cannot open", async () => {
        const { dialog, root, win } = setup();
        root.showModal = () => { throw new Error("InvalidStateError"); };
        const warn = console.warn;
        console.warn = () => {};
        try {
            await expect(dialog.open(question())).resolves.toBe(false);
        } finally {
            console.warn = warn;
        }
        expect(dialog.isOpen).toBe(false);
        expect(win.listeners.filter((entry) => entry.capture)).toHaveLength(0);
        delete root.showModal;
        root.showModal = undefined;
        await expect(dialog.open(question())).resolves.toBe(false);
    });
});

describe("confirmation dialog: answers", () => {
    it("the cancel button answers no, closes and returns the focus to the opener", async () => {
        const { dialog, root, cancel, opener, doc, win } = setup();
        const answer = dialog.open(question());
        cancel.click();
        await expect(answer).resolves.toBe(false);
        expect(root.open).toBe(false);
        expect(dialog.isOpen).toBe(false);
        expect(doc.activeElement).toBe(opener);
        expect(win.listeners.filter((entry) => entry.capture)).toHaveLength(0);
    });

    it("the confirming button answers yes, but not within the arming delay (double click)", async () => {
        const { dialog, root, accept, advance } = setup();
        let settled = null;
        const answer = dialog.open(question()).then((value) => { settled = value; return value; });
        accept.click(); // second click of the double click that opened the dialog
        await Promise.resolve();
        expect(settled).toBeNull();
        expect(root.open).toBe(true);
        advance(CONFIRM_RULES.armDelayMs - 1);
        accept.click();
        await Promise.resolve();
        expect(settled).toBeNull();
        advance(1);
        accept.click();
        await expect(answer).resolves.toBe(true);
        expect(root.open).toBe(false);
    });

    it("Esc answers no, is consumed and never reaches the game", async () => {
        const { dialog, root, press, gameKeys, opener, doc } = setup();
        const answer = dialog.open(question());
        const event = press("Escape");
        await expect(answer).resolves.toBe(false);
        expect(event.defaultPrevented).toBe(true);
        expect(event.stopped).toBe(true);
        expect(gameKeys).toEqual([]);
        expect(root.open).toBe(false);
        expect(doc.activeElement).toBe(opener);
        // Closed: keys belong to the game again.
        press("Escape");
        expect(gameKeys).toEqual(["Escape"]);
    });

    it("the browser's own cancel request and a close from outside answer no as well", async () => {
        const first = setup();
        const one = first.dialog.open(question());
        const cancelEvent = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
        first.root.dispatch("cancel", cancelEvent);
        await expect(one).resolves.toBe(false);
        expect(cancelEvent.defaultPrevented).toBe(true);
        expect(first.root.open).toBe(false);

        const second = setup();
        const two = second.dialog.open(question());
        second.root.close(); // another script closed the element
        second.root.flushCloseEvents();
        await expect(two).resolves.toBe(false);
        expect(second.dialog.isOpen).toBe(false);
    });

    it("a second question cancels the first; the first's late close event does not close the second", async () => {
        const { dialog, root, accept, advance, title } = setup();
        const first = dialog.open(question());
        const second = dialog.open({ ...CONFIRM_TEXT.leave });
        await expect(first).resolves.toBe(false);
        expect(root.open).toBe(true);
        expect(title.textContent).toBe("Opustit rozehranou misi?");
        root.flushCloseEvents(); // the close event of the first question arrives now
        expect(dialog.isOpen).toBe(true);
        expect(root.open).toBe(true);
        advance(CONFIRM_RULES.armDelayMs);
        accept.click();
        await expect(second).resolves.toBe(true);
        root.flushCloseEvents();
        expect(dialog.isOpen).toBe(false);
    });

    it("dismiss() cancels an open question (screen change) and reports whether one was open", async () => {
        const { dialog, root } = setup();
        expect(dialog.dismiss()).toBe(false);
        const answer = dialog.open(question());
        expect(dialog.dismiss()).toBe(true);
        await expect(answer).resolves.toBe(false);
        expect(root.open).toBe(false);
    });

    it("dispose() cancels, removes every listener and refuses to open again", async () => {
        const { dialog, root, cancel, accept, win } = setup();
        const answer = dialog.open(question());
        dialog.dispose();
        await expect(answer).resolves.toBe(false);
        expect(cancel.listeners).toHaveLength(0);
        expect(accept.listeners).toHaveLength(0);
        expect(root.listeners).toHaveLength(0);
        expect(win.listeners.filter((entry) => entry.capture)).toHaveLength(0);
        await expect(dialog.open(question())).resolves.toBe(false);
        expect(root.open).toBe(false);
    });
});

describe("confirmation dialog: keys stay in the dialog", () => {
    it("movement, weapons, interact, flashlight, map, mute and fullscreen never reach the game", () => {
        const { dialog, press, gameKeys, root } = setup();
        dialog.open(question());
        const codes = ["KeyW", "KeyA", "KeyS", "KeyD", "Digit1", "Digit2", "KeyE", "KeyT", "KeyQ", "KeyN", "KeyM", "KeyF", "Digit0", "ArrowUp"];
        for (const code of codes) {
            const event = press(code.replace(/^Key|^Digit/, "").toLowerCase(), { code });
            expect(event.stopped, code).toBe(true);
            // Not cancelled: browser shortcuts (reload, dev tools) keep working.
            expect(event.defaultPrevented, code).toBe(false);
        }
        expect(gameKeys).toEqual([]);
        expect(root.open).toBe(true);
    });

    it("Enter and Space on a focused button are left to the browser (they activate it)", () => {
        const { dialog, press, cancel, accept, doc, gameKeys } = setup();
        dialog.open(question());
        expect(doc.activeElement).toBe(cancel);
        for (const key of ["Enter", " "]) {
            const event = press(key, { code: key === " " ? "Space" : "Enter" });
            expect(event.defaultPrevented).toBe(false);
            expect(event.stopped).toBe(true);
        }
        accept.focus();
        expect(press("Enter").defaultPrevented).toBe(false);
        expect(gameKeys).toEqual([]);
    });

    it("an auto-repeated Enter (the key that opened the dialog, still held) answers nothing", () => {
        const { dialog, press, root } = setup();
        dialog.open(question());
        const event = press("Enter", { repeat: true });
        expect(event.defaultPrevented).toBe(true);
        expect(root.open).toBe(true);
    });

    it("Enter with the focus outside the buttons only moves the focus to the cancel button", () => {
        const { dialog, press, cancel, body, doc, root } = setup();
        dialog.open(question());
        doc.activeElement = body;
        const event = press("Enter");
        expect(event.defaultPrevented).toBe(true);
        expect(doc.activeElement).toBe(cancel);
        expect(root.open).toBe(true);
        // Any other key pulls a lost focus back as well.
        doc.activeElement = body;
        press("x");
        expect(doc.activeElement).toBe(cancel);
    });

    it("a click on the card or the backdrop keeps the focus on the buttons", () => {
        const { dialog, root, text, cancel, accept } = setup();
        dialog.open(question());
        const prevented = (target) => {
            const event = { target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
            root.dispatch("mousedown", event);
            return event.defaultPrevented;
        };
        expect(prevented(root)).toBe(true); // backdrop
        expect(prevented(text)).toBe(true);
        expect(prevented(cancel)).toBe(false);
        expect(prevented(accept)).toBe(false);
        // The dialog stays open: a click outside is no answer to an irreversible question.
        expect(root.open).toBe(true);
    });
});

describe("confirmation dialog: focus trap and focus return", () => {
    it("nextFocus cycles forwards and backwards and enters from outside", () => {
        const a = { id: "a" };
        const b = { id: "b" };
        const c = { id: "c" };
        expect(nextFocus([a, b, c], a, false)).toBe(b);
        expect(nextFocus([a, b, c], c, false)).toBe(a);
        expect(nextFocus([a, b, c], a, true)).toBe(c);
        expect(nextFocus([a, b, c], b, true)).toBe(a);
        expect(nextFocus([a, b], null, false)).toBe(a);
        expect(nextFocus([a, b], { id: "outside" }, true)).toBe(b);
        expect(nextFocus([a], a, false)).toBe(a);
        expect(nextFocus([], a, false)).toBeNull();
    });

    it("Tab and Shift+Tab stay on the two buttons", () => {
        const { dialog, press, cancel, accept, doc, body } = setup();
        dialog.open(question());
        const order = [];
        for (let i = 0; i < 4; i += 1) {
            const event = press("Tab");
            expect(event.defaultPrevented).toBe(true);
            expect(event.stopped).toBe(true);
            order.push(doc.activeElement);
        }
        expect(order).toEqual([accept, cancel, accept, cancel]);
        const back = [];
        for (let i = 0; i < 3; i += 1) {
            press("Tab", { shiftKey: true });
            back.push(doc.activeElement);
        }
        expect(back).toEqual([accept, cancel, accept]);
        // Focus fell out (a click on the page chrome): Tab enters at the first, Shift+Tab at the last.
        doc.activeElement = body;
        press("Tab");
        expect(doc.activeElement).toBe(cancel);
        doc.activeElement = body;
        press("Tab", { shiftKey: true });
        expect(doc.activeElement).toBe(accept);
    });

    it("a disabled button is skipped by the trap", () => {
        const { dialog, press, cancel, accept, doc } = setup();
        dialog.open(question());
        accept.disabled = true;
        press("Tab");
        expect(doc.activeElement).toBe(cancel);
    });

    it("returns the focus to the given opener, else to the fallback", async () => {
        const one = setup();
        const explicit = new FakeElement(one.doc, "explicit");
        const first = one.dialog.open(question({ opener: explicit }));
        one.press("Escape");
        await first;
        expect(one.doc.activeElement).toBe(explicit);

        // The title is no focus target: the fallback (the screen's main button) takes it.
        const two = setup();
        const resume = new FakeElement(two.doc, "resume-btn");
        const second = two.dialog.open(question({ opener: null, fallbackFocus: () => resume }));
        two.cancel.click();
        await second;
        expect(two.doc.activeElement).toBe(resume);

        // An opener that cannot take the focus (hidden with its screen) falls back too.
        const three = setup();
        const gone = new FakeElement(three.doc, "gone", { focusable: false });
        const retry = new FakeElement(three.doc, "retry-btn");
        const third = three.dialog.open(question({ opener: gone, fallbackFocus: () => retry }));
        three.advance(CONFIRM_RULES.armDelayMs);
        three.accept.click();
        await expect(third).resolves.toBe(true);
        expect(three.doc.activeElement).toBe(retry);
    });
});

describe("confirmation texts (Czech, concrete)", () => {
    it("the buttons name the action; no generic OK / Zrušit / Ano / Ne", () => {
        const all = [CONFIRM_TEXT.abandon(10), CONFIRM_TEXT.abandon(0), CONFIRM_TEXT.leave];
        all.forEach((entry) => {
            expect(entry.title.endsWith("?")).toBe(true);
            expect(entry.text.length).toBeGreaterThan(20);
            [entry.confirmLabel, entry.cancelLabel].forEach((label) => {
                expect(label).not.toMatch(/^(ok|zrušit|ano|ne|storno|potvrdit)$/i);
                expect(label.split(" ").length).toBeGreaterThanOrEqual(2);
            });
            expect(entry.confirmLabel).not.toBe(entry.cancelLabel);
        });
        expect(CONFIRM_TEXT.abandon(10).confirmLabel).toBe("Vzdát misi");
        expect(CONFIRM_TEXT.leave.confirmLabel).toBe("Opustit misi");
        expect(CONFIRM_TEXT.leave.cancelLabel).toBe("Zůstat v misi");
        expect(CONFIRM_TEXT.leave.text).toContain("Skóre se neuloží");
    });

    it("giving up tells the truth about the score: saved with points, not saved without", () => {
        expect(CONFIRM_TEXT.abandon(1250).text).toContain("Dosažené skóre 1250 se uloží do žebříčku.");
        expect(CONFIRM_TEXT.abandon(1250.9).text).toContain("skóre 1250 ");
        // The same sentence as the save status of the end screen (game/scoring.js).
        for (const score of [0, -5, NaN, undefined]) expect(CONFIRM_TEXT.abandon(score).text).toContain(ZERO_SCORE_TEXT);
        expect(CONFIRM_TEXT.abandon(0).text).not.toContain("se uloží");
    });
});

describe("markup, stylesheet and wiring", () => {
    const html = read("app/templates/index.html");

    it("index.html has one modal alert dialog with labels and the buttons of the pause screen", () => {
        expect(html.match(/<dialog\b/g)).toHaveLength(1);
        const tag = html.match(/<dialog\b[^>]*>/)[0];
        expect(tag).toContain(`id="${CONFIRM_IDS.root}"`);
        expect(tag).toContain('role="alertdialog"');
        expect(tag).toContain('aria-modal="true"');
        expect(tag).toContain(`aria-labelledby="${CONFIRM_IDS.title}"`);
        expect(tag).toContain(`aria-describedby="${CONFIRM_IDS.text}"`);
        // Closed in the markup: showModal() opens it (an `open` attribute would be non-modal).
        expect(tag).not.toMatch(/\sopen\b/);
        const body = html.slice(html.indexOf("<dialog"), html.indexOf("</dialog>"));
        expect(body).toContain(`<h2 id="${CONFIRM_IDS.title}"></h2>`);
        expect(body).toContain(`<p id="${CONFIRM_IDS.text}"></p>`);
        expect(body).toContain("game-card");
        // Cancel first in the tab order; both are real buttons in the game's style.
        expect(body.indexOf(CONFIRM_IDS.cancel)).toBeLessThan(body.indexOf(CONFIRM_IDS.accept));
        expect(body).toMatch(new RegExp(`<button id="${CONFIRM_IDS.cancel}" class="btn btn-primary[^"]*" type="button">`));
        expect(body).toMatch(new RegExp(`<button id="${CONFIRM_IDS.accept}" class="btn btn-outline[^"]*" type="button">`));
        // CSP: no inline style or handler anywhere in the template.
        expect(html).not.toMatch(/\sstyle="/);
        expect(html).not.toMatch(/\son[a-z]+="/);
    });

    it("the dialog's styles live in css/dialog.css, linked after game.css with the version", () => {
        expect(existsSync(new URL("../../app/static/css/dialog.css", import.meta.url))).toBe(true);
        expect(html).toContain("path='css/dialog.css') }}?v={{ app_version }}");
        expect(html.indexOf("css/game.css")).toBeLessThan(html.indexOf("css/dialog.css"));
        const css = read("app/static/css/dialog.css");
        expect(css).toContain(".confirm-dialog::backdrop");
        // The reset of app.css removes the user agent's centring margin: it must be set here.
        expect(css).toMatch(/\.confirm-dialog \{[^}]*margin: auto;/);
        expect(css).toMatch(/max-height: calc\(100dvh - [\d.]+rem\)/);
    });

    it("menu.js asks both irreversible questions through the dialog, never window.confirm", () => {
        const source = read("app/static/js/ui/menu.js");
        expect(source).not.toMatch(/\bconfirm\s*\(/);
        expect(source).toContain('import { askConfirm, CONFIRM_TEXT } from "./dialog.js";');
        expect(source).toMatch(/await askConfirm\(\{ \.\.\.CONFIRM_TEXT\.abandon\(ctx\.player\?\.score \?\? 0\), opener \}\)\) abandonRun\(ctx\);/);
        expect(source).toMatch(/\.\.\.CONFIRM_TEXT\.leave,/);
        // A pending key capture of the settings screen would eat the dialog's Esc.
        expect(source.indexOf("cancelRebind(ctx);")).toBeGreaterThan(0);
        expect(source.indexOf("cancelRebind(ctx);")).toBeLessThan(source.indexOf("...CONFIRM_TEXT.leave"));
        // The reload happens only after a confirmed question (or without a running mission).
        expect(source).toMatch(/if \(!leave\) return;\s*\}\s*window\.location\.reload\(\);/);
    });

    it("a screen change cancels an open question; showing the same screen again keeps it", () => {
        const source = read("app/static/js/ui/screens.js");
        expect(source).toMatch(/if \(screenId !== currentScreenId\) dismissConfirm\(\);\s*currentScreenId = screenId;/);
    });
});
