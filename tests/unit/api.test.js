import { afterEach, describe, expect, it, vi } from "vitest";
import {
    beginRun,
    errorMessageFromPayload,
    RUN_REQUEST_TIMEOUT_MS,
    SAVE_FAILED,
    SAVE_NO_RUN,
    SAVE_OFFLINE,
    SCORE_REQUEST_TIMEOUT_MS,
    submitScore,
    validatePlayerName,
} from "../../app/static/js/api.js";

describe("player name and save errors", () => {
    it.each([
        ["", "Zadej"],
        ["   ", "Zadej"],
        ["X".repeat(21), "nejvýše"],
        ["Rip​ley", "nepovolené"],
        ["Rip‮ley", "nepovolené"],
        ["Rip\u0007ley", "nepovolené"],
    ])("rejects %j", (name, fragment) => {
        expect(validatePlayerName(name)).toContain(fragment);
    });

    it.each(["Ripley", "Řehoř Žluťák", "Ψ-7", "O'Brien", "X".repeat(20)])("accepts %j", (name) => {
        expect(validatePlayerName(name)).toBe("");
    });

    it("counts code points like the server (emoji = 1, not 2)", () => {
        expect(validatePlayerName("🚀".repeat(20))).toBe("");
        expect(validatePlayerName("🚀".repeat(21))).toContain("nejvýše");
    });

    it("turns FastAPI errors into one Czech sentence", () => {
        expect(errorMessageFromPayload({ detail: "Skóre překračuje limit." })).toBe("Skóre překračuje limit.");
        expect(errorMessageFromPayload({
            detail: [{ msg: "Value error, Jméno obsahuje nepovolené řídicí znaky." }],
        })).toBe("Jméno obsahuje nepovolené řídicí znaky.");
        expect(errorMessageFromPayload({}, "fallback")).toBe("fallback");
        expect(errorMessageFromPayload(null, "fallback")).toBe("fallback");
    });
});

/** fetch that never answers until its signal aborts (a hanging connection). */
function hangingFetch(calls) {
    return (url, init) => {
        calls.push({ url, init });
        return new Promise((resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
                const error = new Error("aborted");
                error.name = "AbortError";
                reject(error);
            });
        });
    };
}

describe("run registration and score submission timeouts (CORR-4)", () => {
    afterEach(() => vi.useRealTimers());

    it("beginRun gives up after RUN_REQUEST_TIMEOUT_MS (5 s) and the run starts offline", async () => {
        vi.useFakeTimers();
        expect(RUN_REQUEST_TIMEOUT_MS).toBe(5000);
        const calls = [];
        let settled = false;
        const pending = beginRun("daily", { fetchImpl: hangingFetch(calls) }).then((value) => {
            settled = true;
            return value;
        });
        await vi.advanceTimersByTimeAsync(RUN_REQUEST_TIMEOUT_MS - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toBeNull();
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe("/api/runs");
        expect(JSON.parse(calls[0].init.body)).toEqual({ mode: "daily" });
        expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    });

    it("beginRun returns the token, or null on an error status or network failure", async () => {
        const ok = async () => ({ ok: true, json: async () => ({ token: "t", mode: "classic", day: null, seed: null }) });
        await expect(beginRun("classic", { fetchImpl: ok })).resolves.toMatchObject({ token: "t" });
        await expect(beginRun("classic", { fetchImpl: async () => ({ ok: false, json: async () => ({}) }) })).resolves.toBeNull();
        await expect(beginRun("classic", { fetchImpl: async () => { throw new TypeError("Failed to fetch"); } })).resolves.toBeNull();
    });

    it("submitScore turns a hanging request into the Czech offline message (retryable)", async () => {
        vi.useFakeTimers();
        expect(SCORE_REQUEST_TIMEOUT_MS).toBe(15000);
        const pending = submitScore(
            { name: "Ripley", score: 10, level: 1, token: "t" },
            { fetchImpl: hangingFetch([]) },
        );
        const result = expect(pending).rejects.toThrow(SAVE_OFFLINE);
        await vi.advanceTimersByTimeAsync(SCORE_REQUEST_TIMEOUT_MS);
        await result;
    });

    it("submitScore keeps the old answers: 201 data, 409 already saved, 422 not retryable", async () => {
        const answer = (status, body) => async () => ({ ok: status < 300, status, json: async () => body });
        const payload = { name: " Ripley ", score: 10, level: 1, token: "t" };
        await expect(submitScore(payload, { fetchImpl: answer(201, { id: 3, rank: 1 }) })).resolves.toEqual({ id: 3, rank: 1 });
        await expect(submitScore(payload, { fetchImpl: answer(409, { detail: "x" }) })).resolves.toEqual({ alreadySaved: true });
        const rejected = await submitScore(payload, {
            fetchImpl: answer(422, { detail: [{ msg: "Value error, Bez bodů se záznam do žebříčku neukládá." }] }),
        }).catch((error) => error);
        expect(rejected.message).toBe("Bez bodů se záznam do žebříčku neukládá.");
        expect(rejected.retryable).toBe(false);
        const broken = await submitScore(payload, {
            fetchImpl: async () => ({ ok: false, status: 500, json: async () => { throw new SyntaxError("html"); } }),
        }).catch((error) => error);
        expect(broken.message).toBe(SAVE_FAILED);
        expect(broken.retryable).toBe(true);
        await expect(submitScore({ ...payload, token: null })).rejects.toThrow(SAVE_NO_RUN);
    });
});
