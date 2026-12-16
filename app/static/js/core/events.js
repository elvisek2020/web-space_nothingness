// [INT] Synchronous event bus for cross-stream notifications (05 §3.5).
// Player and legacy system callbacks to the HUD stay direct; noise has its own
// NoiseBus (core/noise-bus.js) because it is frequent.

export const EVENTS = Object.freeze({
    runStarted: "run:started", //               { mode }
    // CORR-4: a run could not start; message is a finished Czech sentence for the menu (#start-error).
    startFailed: "session:start-failed", //     { kind: "webgl" | "network" | "load", message }
    levelBuilt: "level:built", //               { index }
    levelReady: "level:ready", //               { index, prewarm: PrewarmReport | null }
    levelDisposed: "level:disposed", //         { index }
    levelCleared: "level:cleared", //           { index }
    roomEntered: "room:entered", //             { roomId, previousRoomId, firstVisit }       (B)
    enemyKilled: "enemy:killed", //             { id, type, label, elite, boss, baseScore, x, z } (C)
    enemyAlerted: "enemy:alerted", //           { id, type, x, z, cause: "sight" | "noise" } (C)
    bossSpawned: "boss:spawned", //             { name, roomId }
    flashlightToggled: "flashlight:toggled", // { on }                                       (D)
    playerShot: "player:shot", //               { weapon, pellets }                          (A)
    inputFlashlight: "input:flashlight", //     {} key action, consumed by D (05 §3.7)
    inputMap: "input:map", //                   {} key action, consumed by B (05 §3.7)
    // F2: cross-stream events of F1 (same strings as the streams' own catalogs:
    // world/objectives.js#OBJECTIVE_EVENTS, visuals/fx/impact-fx.js#FX_EVENTS, config/enemies.js#AI_EVENTS).
    objectiveChanged: "objective:changed", //   { id, label, target }                        (B)
    arenaEntered: "arena:entered", //           { roomId }                                   (B)
    terminalActivated: "terminal:activated", // { roomId }                                   (B)
    projectileImpact: "projectile:impact", //   { x, y, z, nx, ny, nz, surface, weapon }     (A → D)
    enemyHit: "enemy:hit", //                   { id, type, x, y, z, dirX, dirZ, damage, weapon, size } (C → D)
    playerDamaged: "player:damaged", //         { amount, sourceX, sourceZ }                 (INT → D)
    explosion: "explosion", //                  { x, y, z, radius }                          (INT → D)
    acidSplash: "acid:splash", //               { x, y, z, size }                            (C → D)
    weaponChanged: "player:weaponChanged", //   { weapon }                                   (A → D)
    enemyLanded: "enemy:landed", //             { x, z, boss }                               (C → D)
    enemyAlarm: "enemy:alarm", //               { x, z, id }        HUD "POPLACH V SEKTORU"  (C → INT)
    enemyFlash: "enemy:flash", //               { strength, id }    HUD white vignette       (C → INT)
    enemyImpulse: "enemy:impulse", //           { vx, vz, id }      player.applyImpulse      (C → A)
});

function defaultErrorHandler(error, type) {
    console.error(`[ORION-9] event handler for "${type}" failed`, error);
}

export class EventBus {
    /**
     * @param {{ rethrow?: boolean, onError?: (error: unknown, type: string) => void }} [options]
     *   rethrow: test/debug mode, a failing handler throws out of emit().
     *   Otherwise the error is reported and the remaining handlers still run.
     */
    constructor({ rethrow = false, onError = defaultErrorHandler } = {}) {
        this.rethrow = rethrow;
        this.onError = onError;
        this._handlers = new Map();
        this._emitting = 0;
        this._dirty = false;
    }

    /**
     * Registers a handler; returns an idempotent unsubscribe function.
     * A handler added during emit() runs from the next emit of that type.
     */
    on(type, handler) {
        if (typeof handler !== "function") throw new TypeError("EventBus.on needs a handler function");
        let list = this._handlers.get(type);
        if (!list) {
            list = [];
            this._handlers.set(type, list);
        }
        const entry = { handler };
        list.push(entry);
        return () => {
            if (!entry.handler) return;
            entry.handler = null;
            if (this._emitting > 0) {
                this._dirty = true;
            } else {
                list.splice(list.indexOf(entry), 1);
            }
        };
    }

    /** Calls the handlers of `type` synchronously in registration order. */
    emit(type, payload) {
        const list = this._handlers.get(type);
        if (!list || list.length === 0) return;
        const count = list.length;
        this._emitting += 1;
        try {
            for (let index = 0; index < count; index += 1) {
                const { handler } = list[index];
                if (!handler) continue;
                try {
                    handler(payload);
                } catch (error) {
                    if (this.rethrow) throw error;
                    this.onError(error, type);
                }
            }
        } finally {
            this._emitting -= 1;
            if (this._emitting === 0 && this._dirty) this._compact();
        }
    }

    /** Number of live handlers for `type` (diagnostics and tests). */
    listenerCount(type) {
        const list = this._handlers.get(type);
        if (!list) return 0;
        let count = 0;
        for (const entry of list) if (entry.handler) count += 1;
        return count;
    }

    /** Removes every handler of every type. */
    clear() {
        for (const list of this._handlers.values()) {
            for (const entry of list) entry.handler = null;
        }
        this._handlers.clear();
        this._dirty = false;
    }

    _compact() {
        this._dirty = false;
        for (const [type, list] of this._handlers) {
            let write = 0;
            for (let read = 0; read < list.length; read += 1) {
                if (list[read].handler) list[write++] = list[read];
            }
            list.length = write;
            if (write === 0) this._handlers.delete(type);
        }
    }
}
