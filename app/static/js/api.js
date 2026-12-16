export function escapeHtml(value) {
    const element = document.createElement("div");
    element.textContent = String(value);
    return element.innerHTML;
}

export const SAVE_FAILED = "Záznam se nepodařilo uložit.";
export const SAVE_OFFLINE = "Spojení s terminálem selhalo. Zkontroluj připojení a zkus to znovu.";

// Same rule as the server (app/main.py): no control, format (bidi, zero-width),
// surrogate, private-use, unassigned or line/paragraph separator characters.
const FORBIDDEN_NAME_CHARACTERS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;
export const NAME_MAX_LENGTH = 20;

/** Return a Czech error message for an invalid crew name, or "" when it is valid. */
export function validatePlayerName(rawName) {
    const name = String(rawName ?? "").normalize("NFC").trim();
    if (!name) return "Zadej jméno člena posádky.";
    if ([...name].length > NAME_MAX_LENGTH) return `Jméno může mít nejvýše ${NAME_MAX_LENGTH} znaků.`;
    if (FORBIDDEN_NAME_CHARACTERS.test(name)) return "Jméno obsahuje nepovolené (neviditelné nebo řídicí) znaky.";
    return "";
}

/** Turn a FastAPI error payload into one readable Czech sentence. */
export function errorMessageFromPayload(payload, fallback = SAVE_FAILED) {
    const detail = payload?.detail;
    if (typeof detail === "string" && detail) return detail;
    if (Array.isArray(detail) && detail.length) {
        const message = String(detail[0]?.msg || "").replace(/^Value error,\s*/i, "");
        if (message) return message;
    }
    return fallback;
}

export const SAVE_NO_RUN = "Běh se při startu nepodařilo zaregistrovat (chybělo spojení), skóre proto nejde uložit.";

/** CORR-4: a hanging POST /api/runs gives up after this and the run starts offline. */
export const RUN_REQUEST_TIMEOUT_MS = 5000;
/** A hanging POST /api/scores gives up after this; the player can retry (409 = already stored). */
export const SCORE_REQUEST_TIMEOUT_MS = 15000;

/**
 * fetch with an abort timeout (covers the response body too: call `read` inside).
 * @template T
 * @param {string} url
 * @param {RequestInit} init
 * @param {number} timeoutMs
 * @param {(response: Response) => Promise<T>} read
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<T>}
 */
async function fetchWithTimeout(url, init, timeoutMs, read, fetchImpl = globalThis.fetch) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? globalThis.setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        const response = await fetchImpl(url, controller ? { ...init, signal: controller.signal } : init);
        return await read(response);
    } finally {
        if (timer !== null) globalThis.clearTimeout(timer);
    }
}

/**
 * Register a run on the server before it starts. The signed token proves when
 * the run began; the server uses it to reject implausible scores.
 * Returns {token, mode, day, seed} or null when offline (no answer within
 * RUN_REQUEST_TIMEOUT_MS, network error, error status): the run then starts without a token.
 * @param {"classic"|"daily"} [mode]
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [options] tests inject a fake fetch
 */
export async function beginRun(mode = "classic", { timeoutMs = RUN_REQUEST_TIMEOUT_MS, fetchImpl } = {}) {
    try {
        return await fetchWithTimeout(
            "/api/runs",
            {
                method: "POST",
                headers: { "Content-Type": "application/json", "Accept": "application/json" },
                body: JSON.stringify({ mode }),
            },
            timeoutMs,
            async (response) => (response.ok ? response.json() : null),
            fetchImpl,
        );
    } catch {
        return null;
    }
}

export async function submitScore(
    { name, score, level, victory = false, token = null },
    { timeoutMs = SCORE_REQUEST_TIMEOUT_MS, fetchImpl } = {},
) {
    if (!token) {
        const error = new Error(SAVE_NO_RUN);
        error.retryable = false;
        throw error;
    }
    let result;
    try {
        result = await fetchWithTimeout(
            "/api/scores",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
                body: JSON.stringify({
                    name: name.normalize("NFC").trim(),
                    score,
                    level,
                    victory: Boolean(victory),
                    token,
                }),
            },
            timeoutMs,
            async (response) => {
                // Already stored (e.g. the first response was lost and the player retried).
                if (response.status === 409) return { ok: true, data: { alreadySaved: true } };
                let payload = null;
                try {
                    payload = await response.json();
                } catch (error) {
                    if (error?.name === "AbortError") throw error;
                    // Keep a safe, user-facing fallback for non-JSON server errors.
                }
                return { ok: response.ok, status: response.status, data: payload };
            },
            fetchImpl,
        );
    } catch {
        // Network failure or timeout: never show the browser's English "Failed to fetch".
        throw new Error(SAVE_OFFLINE);
    }
    if (!result.ok) {
        const error = new Error(result.data ? errorMessageFromPayload(result.data) : SAVE_FAILED);
        // 422 = the payload itself is wrong; retrying the same data cannot help.
        error.retryable = result.status !== 422;
        throw error;
    }
    return result.data;
}

export function leaderboardUrl(mode = "classic", highlight = null) {
    const params = new URLSearchParams({ mode: mode === "daily" ? "daily" : "classic" });
    if (Number.isInteger(highlight)) params.set("highlight", String(highlight));
    return `/partials/leaderboard?${params}`;
}

export function loadLeaderboard(target, mode = "classic", highlight = null) {
    if (!window.htmx || !target) return;
    // Each panel must be its own request source: without `source` htmx uses
    // <body> for all of them and its request queue drops the middle one.
    window.htmx.ajax("GET", leaderboardUrl(mode, highlight), {
        source: target,
        target,
        swap: "innerHTML",
    });
}

export function refreshLeaderboards(mode = "classic", highlight = null) {
    document.querySelectorAll("[data-leaderboard]").forEach((target) => {
        loadLeaderboard(target, mode, highlight);
    });
}

export const LEADERBOARD_ERROR = "Žebříček se nepodařilo načíst. Zkus to znovu později.";

export function installLeaderboardErrorHandling(root = document.body) {
    const showError = (event) => {
        const target = event.detail?.target;
        if (target?.matches?.("[data-leaderboard]")) target.textContent = LEADERBOARD_ERROR;
    };
    root.addEventListener("htmx:responseError", showError);
    root.addEventListener("htmx:sendError", showError);
    root.addEventListener("htmx:timeout", showError);
}
