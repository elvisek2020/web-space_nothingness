// [B] Modal confirmation dialog of the game (UI-M1, hotfix v7.1).
//
// The game asks before its two irreversible actions: giving the mission up (pause screen)
// and leaving a running mission (click on the title). Both used window.confirm, a browser
// window outside the game's look. They now share one <dialog id="confirm-dialog"> of
// index.html, opened with showModal():
//
// - modal for real: the browser puts it in the top layer (above every screen, also in
//   fullscreen) and makes the rest of the page inert (no click, no focus, hidden from
//   assistive technology); role="alertdialog", aria-modal and the labels are in the markup;
// - keys: while it is open a capture-phase listener on window takes every keydown before
//   the game's own listeners (movement, weapons, map, flashlight, mute, fullscreen, debug).
//   Esc cancels, Tab and Shift+Tab cycle inside the dialog, Enter and Space activate the
//   focused button through the browser's default action; an auto-repeated Enter is ignored,
//   so the key that opened the dialog cannot also answer it;
// - focus: an irreversible question starts on the cancel button; closing returns the focus
//   to the element that opened the dialog (or to `fallbackFocus`);
// - the confirming button ignores clicks for a moment after opening (CONFIRM_RULES.armDelayMs):
//   the second click of a double click must not confirm the question it just opened.
//
// The dialog never touches the session: the game under it stays paused, cancel returns to
// the screen below. CSP: only textContent, classList and focus(); styles in css/dialog.css.
// Testable in Node with stand-in elements (no document or window at import).

export const CONFIRM_RULES = Object.freeze({
    /** ms after opening during which the confirming button ignores clicks (double click). */
    armDelayMs: 350,
});

/** Element ids of the dialog in index.html. */
export const CONFIRM_IDS = Object.freeze({
    root: "confirm-dialog",
    title: "confirm-dialog-title",
    text: "confirm-dialog-text",
    cancel: "confirm-dialog-cancel",
    accept: "confirm-dialog-accept",
});

/** Czech texts of the two questions; the buttons name the action, not "OK / Zrušit". */
export const CONFIRM_TEXT = Object.freeze({
    /**
     * Pause screen, "Vzdát misi a uložit skóre". A run without points is not written to the
     * leaderboard (game/scoring.js), so the text says what will really happen.
     * @param {number} score
     */
    abandon(score) {
        const points = Number.isFinite(score) ? Math.max(0, Math.floor(score)) : 0;
        return {
            title: "Vzdát misi?",
            text: points > 0
                ? `Mise tím končí a nepůjde v ní pokračovat. Dosažené skóre ${points} se uloží do žebříčku.`
                : "Mise tím končí a nepůjde v ní pokračovat. Bez bodů se záznam do žebříčku neukládá.",
            confirmLabel: "Vzdát misi",
            cancelLabel: "Zůstat v misi",
        };
    },
    /** Click on the title while a mission is running: the page reloads. */
    leave: Object.freeze({
        title: "Opustit rozehranou misi?",
        text: "Stránka se načte znovu a rozehraná mise skončí. Skóre se neuloží.",
        confirmLabel: "Opustit misi",
        cancelLabel: "Zůstat v misi",
    }),
});

/**
 * Focus target of Tab (or Shift+Tab) among the dialog's buttons: the next (previous) one,
 * wrapping around; a focus outside the list enters at the first (last) one.
 * @template T
 * @param {T[]} focusables in tab order
 * @param {T|null} active the focused element
 * @param {boolean} backwards Shift+Tab
 * @returns {T|null} null without a focusable element
 */
export function nextFocus(focusables, active, backwards) {
    const count = focusables.length;
    if (count === 0) return null;
    const index = focusables.indexOf(active);
    if (index < 0) return backwards ? focusables[count - 1] : focusables[0];
    return focusables[(index + (backwards ? count - 1 : 1)) % count];
}

function focusElement(element) {
    if (!element || typeof element.focus !== "function") return false;
    try {
        element.focus({ preventScroll: true });
    } catch {
        return false;
    }
    return true;
}

/**
 * Controller of the confirmation dialog.
 *
 * @param {{ root: HTMLDialogElement, title: HTMLElement, text: HTMLElement,
 *   cancel: HTMLElement, accept: HTMLElement }} elements
 * @param {{ window?: Window|null, document?: Document|null, now?: () => number,
 *   rules?: { armDelayMs: number } }} [env]
 * @returns {{ open(options: ConfirmOptions): Promise<boolean>, dismiss(): boolean,
 *   readonly isOpen: boolean, dispose(): void }}
 *
 * @typedef {object} ConfirmOptions
 * @property {string} title
 * @property {string} text
 * @property {string} confirmLabel
 * @property {string} cancelLabel
 * @property {boolean} [irreversible] default true: the cancel button gets the focus and the
 *   confirming button is drawn as dangerous
 * @property {HTMLElement|null} [opener] element that gets the focus back (default: the
 *   focused element at the time of opening)
 * @property {(() => HTMLElement|null)|null} [fallbackFocus] used when the opener cannot take
 *   the focus (not focusable, or gone)
 */
export function createConfirmDialog(elements, env = {}) {
    const { root, title, text, cancel, accept } = elements;
    const win = env.window === undefined ? (globalThis.window ?? null) : env.window;
    const doc = env.document === undefined ? (globalThis.document ?? null) : env.document;
    const now = env.now ?? (() => globalThis.performance?.now?.() ?? Date.now());
    const rules = env.rules ?? CONFIRM_RULES;
    /** @type {{ resolve: (value: boolean) => void, opener: HTMLElement|null, fallbackFocus: (() => HTMLElement|null)|null, armedAt: number }|null} */
    let pending = null;
    let disposed = false;

    const buttons = () => [cancel, accept].filter((button) => button && !button.disabled && !button.hidden);
    const inside = (element) => Boolean(element) && (element === root || Boolean(root.contains?.(element)));

    function restoreFocus(current) {
        const opener = current.opener;
        if (opener && opener.isConnected !== false && focusElement(opener) && (!doc || doc.activeElement === opener)) return;
        focusElement(current.fallbackFocus?.() ?? null);
    }

    /** Closes the dialog and answers the open question; safe to call twice. */
    function settle(result) {
        const current = pending;
        if (!current) return false;
        pending = null;
        win?.removeEventListener?.("keydown", onKeyDown, true);
        if (root.open) root.close();
        restoreFocus(current);
        current.resolve(result === true);
        return true;
    }

    function onKeyDown(event) {
        if (!pending) return;
        // Nothing reaches the game's key handlers while the question is open.
        event.stopImmediatePropagation();
        const key = event.key;
        if (key === "Escape" || event.code === "Escape") {
            // Cancel only: the pause below stays, the pointer lock is not touched.
            event.preventDefault();
            settle(false);
            return;
        }
        if (key === "Tab") {
            event.preventDefault();
            focusElement(nextFocus(buttons(), doc?.activeElement ?? null, event.shiftKey === true));
            return;
        }
        if (key === "Enter" || key === " " || key === "Spacebar") {
            // A held key (the one that opened the dialog) must not answer it.
            if (event.repeat) event.preventDefault();
            // Focus outside the buttons: the key picks the safe button first, it does not act.
            else if (doc && !buttons().includes(doc.activeElement)) {
                event.preventDefault();
                focusElement(cancel);
            }
            return;
        }
        if (doc && !inside(doc.activeElement)) focusElement(cancel);
    }

    const onCancelClick = () => settle(false);
    const onAcceptClick = () => {
        if (!pending || now() < pending.armedAt) return;
        settle(true);
    };
    // The browser's own close request (Esc, a platform back gesture) cancels as well.
    const onNativeCancel = (event) => {
        event.preventDefault?.();
        settle(false);
    };
    // Closed from outside (another script): the question is cancelled. The event arrives a
    // task after close(); a question opened in the meantime (dialog open again) is not its.
    const onClose = () => {
        if (!root.open) settle(false);
    };
    // A click on the card's text or on the backdrop must not take the focus off the buttons.
    const onMouseDown = (event) => {
        const target = event.target;
        if (target !== cancel && target !== accept && !cancel.contains?.(target) && !accept.contains?.(target)) {
            event.preventDefault?.();
        }
    };

    cancel.addEventListener("click", onCancelClick);
    accept.addEventListener("click", onAcceptClick);
    root.addEventListener("cancel", onNativeCancel);
    root.addEventListener("close", onClose);
    root.addEventListener("mousedown", onMouseDown);

    return {
        /**
         * Shows the question and resolves with the player's answer (true = confirmed). A
         * question still open is cancelled first.
         * @param {ConfirmOptions} options
         * @returns {Promise<boolean>}
         */
        open(options) {
            if (disposed || typeof root.showModal !== "function") return Promise.resolve(false);
            settle(false);
            const irreversible = options.irreversible !== false;
            title.textContent = options.title;
            text.textContent = options.text;
            accept.textContent = options.confirmLabel;
            cancel.textContent = options.cancelLabel;
            accept.classList.toggle("btn-danger", irreversible);
            const opener = options.opener === undefined ? (doc?.activeElement ?? null) : options.opener;
            return new Promise((resolve) => {
                pending = {
                    resolve,
                    opener,
                    fallbackFocus: options.fallbackFocus ?? null,
                    armedAt: now() + rules.armDelayMs,
                };
                try {
                    root.showModal();
                } catch (error) {
                    // Already open as a non-modal dialog or detached: no question, no action.
                    pending = null;
                    console.warn("[ORION-9] confirmation dialog could not open", error);
                    resolve(false);
                    return;
                }
                win?.addEventListener?.("keydown", onKeyDown, true);
                focusElement(irreversible ? cancel : accept);
            });
        },
        /** Cancels an open question (a screen change under the dialog); true when one was open. */
        dismiss() {
            return settle(false);
        },
        get isOpen() {
            return pending !== null;
        },
        dispose() {
            settle(false);
            disposed = true;
            cancel.removeEventListener("click", onCancelClick);
            accept.removeEventListener("click", onAcceptClick);
            root.removeEventListener("cancel", onNativeCancel);
            root.removeEventListener("close", onClose);
            root.removeEventListener("mousedown", onMouseDown);
        },
    };
}

/** The page's dialog (one per document), created on first use. */
let shared = null;
let sharedDocument = null;

/**
 * The confirmation dialog of `doc` (index.html), or null when the markup is missing.
 * @param {Document} [doc]
 * @param {Window} [win]
 */
export function confirmDialog(doc = globalThis.document, win = globalThis.window) {
    if (shared && sharedDocument === doc) return shared;
    const byId = (id) => doc?.getElementById?.(id) ?? null;
    const elements = {
        root: byId(CONFIRM_IDS.root),
        title: byId(CONFIRM_IDS.title),
        text: byId(CONFIRM_IDS.text),
        cancel: byId(CONFIRM_IDS.cancel),
        accept: byId(CONFIRM_IDS.accept),
    };
    if (Object.values(elements).some((element) => !element)) return null;
    shared = createConfirmDialog(elements, { window: win, document: doc });
    sharedDocument = doc;
    return shared;
}

/**
 * Asks the question in the page's dialog. Without the dialog (broken markup) the answer is
 * "no": an irreversible action never runs unasked.
 * @param {ConfirmOptions} options
 * @returns {Promise<boolean>}
 */
export function askConfirm(options) {
    const dialog = confirmDialog();
    return dialog ? dialog.open(options) : Promise.resolve(false);
}

/** Cancels the page's open question, if any (ui/screens.js calls it on a screen change). */
export function dismissConfirm() {
    return shared ? shared.dismiss() : false;
}
