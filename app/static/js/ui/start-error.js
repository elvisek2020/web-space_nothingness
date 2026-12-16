// [B] Start failure line of the menu (CORR-4, R7): core emits EVENTS.startFailed
// ({ kind: "webgl" | "network" | "load", message }) after it returned to the menu; the
// message (a finished Czech sentence from core) shows in #start-error until the player
// starts again. Pure DOM through the passed element: no inline styles (CSP), only
// textContent and the `hidden` class. Testable with a fake element and bus.

/** Bus event name when core/events.js has no EVENTS.startFailed yet (R7). */
export const START_FAILED_EVENT = "session:start-failed";

/**
 * @param {{ on: (type: string, handler: (payload: object) => void) => () => void }|null} bus
 * @param {{ textContent: string, classList: DOMTokenList }|null} element #start-error
 * @param {{ startFailed?: string }} [events] core/events.js EVENTS
 * @returns {{ show: (message: string) => void, hide: () => void, dispose: () => void }}
 */
export function bindStartError(bus, element, events = {}) {
    const show = (message) => {
        if (!element) return;
        const text = typeof message === "string" ? message.trim() : "";
        element.textContent = text;
        element.classList.toggle("hidden", !text);
    };
    const hide = () => {
        if (!element) return;
        element.textContent = "";
        element.classList.add("hidden");
    };
    const off = bus?.on?.(events.startFailed ?? START_FAILED_EVENT, (payload) => show(payload?.message ?? "")) ?? null;
    return {
        show,
        hide,
        dispose: () => off?.(),
    };
}
