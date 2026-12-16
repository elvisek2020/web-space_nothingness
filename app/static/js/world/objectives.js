// [B] Sector objective flow of the v7 station (02 §10.1, §10.2): a pure state machine
// over WorldData v7 (features, objectives, doors, collision). The game side (system
// "objectives", order 170, world/install.js) feeds it the player position every step
// and the room:entered events of the worldTracking system (150), and gives it an
// environment object for everything outside the world (enemies, score, HUD, bus).
//
//   1 terminal  "Najdi terminál {label}"     E within 1.6 m → arena doors unlock, the sector
//                                             plan downloads (exploration.knowAll), +150
//   2 arena     "Vstup do arény: {label}"    player enters the arena → the boss is summoned
//                                             (bus "arena:entered", fallback enemies._spawnBoss());
//                                             the arena seals once the player is ≥ 2 m from
//                                             every arena door passage
//   3 boss      "Zneškodni bosse"            no living boss left → the arena unseals
//   4 clear     "Dočisti sektor"             regular enemies left after the boss; the step's
//                                             target follows the nearest living enemy that
//                                             counts for the clear (GAME-3, ≈ 2× per second)
//   5 escape    "Uteč k únikovým modulům"    S9 self-destruct running → every door unlocked
//
// Older path (10.1): when the boss appears without the arena entry (every regular enemy
// cleared first), the terminal and arena steps complete without the bonus and the arena
// unlocks. No three, no DOM; no allocations per step (events and messages only on changes).
import { TERMINAL_RADIUS } from "./contract.js";

export const OBJECTIVE_RULES = Object.freeze({
    /** Interaction distance from the terminal (2D, m). */
    terminalRadius: TERMINAL_RADIUS,
    /** Score bonus of the terminal (02 §10.1); not multiplied by the combo. */
    terminalBonus: 150,
    /** Minimum distance of the player from every arena door passage before the arena seals (10.2). */
    lockClearance: 2,
    /** Seconds between repeated interaction hints while the player stands at the terminal. */
    hintInterval: 3,
    /** Clear step (GAME-3): seconds between re-targeting the nearest remaining enemy. */
    clearRetarget: 0.5,
    /** objective:changed for a moved clear target only past this many metres (bus stays calm). */
    clearEventDistance: 2,
    /** At most this many remaining enemies are shown on the maps regardless of radar range. */
    lastAliens: 3,
});

/** Bus events of the objective flow (02 §16 #2; not in core/events.js#EVENTS until F2). */
export const OBJECTIVE_EVENTS = Object.freeze({
    objectiveChanged: "objective:changed", //   { id, label, target }
    arenaEntered: "arena:entered", //           { roomId }
    terminalActivated: "terminal:activated", // { roomId }
});

/** Player-facing texts (Czech). */
export const OBJECTIVE_TEXT = Object.freeze({
    objective: (label) => `CÍL: ${label}`,
    terminal: "PŘÍSTUP DO ARÉNY ODEMČEN · PLÁN SEKTORU STAŽEN",
    arenaOpened: "PŘÍSTUP DO ARÉNY ODEMČEN",
    arenaSealed: "ARÉNA UZAVŘENA",
    arenaReleased: "ARÉNA ODEMČENA",
    hint: (key, action) => `[${key}] ${String(action).toUpperCase()}`,
});

export const OBJECTIVE_STATUS = Object.freeze({ LOCKED: "locked", ACTIVE: "active", DONE: "done" });

/**
 * Target of the junctions' objective direction board for a step (02 §10.9): the terminal,
 * then the arena (arena, boss and clear steps), in S9 the escape. null = keep the board.
 */
export function signTargetOf(stepId) {
    if (stepId === "terminal" || stepId === "escape") return stepId;
    return stepId ? "arena" : null;
}

/** Squared distance from (x, z) to an axis-aligned rect (0 inside). */
function rectDistanceSq(x, z, rect) {
    const dx = x < rect.minX ? rect.minX - x : x > rect.maxX ? x - rect.maxX : 0;
    const dz = z < rect.minZ ? rect.minZ - z : z > rect.maxZ ? z - rect.maxZ : 0;
    return dx * dx + dz * dz;
}

function pointOf(target) {
    return target ? { x: target.x, z: target.z } : null;
}

/**
 * State machine of one sector.
 *
 * env (all optional):
 * - doors: worldHooks.doors (setLocked, isLocked)
 * - enemies(): EnemyManagerLike | null (started, bossSpawned, bossDefeated, enemies[])
 * - selfDestructActive(): boolean
 * - summonBoss(): boolean — spawns the boss now unless it exists; true when a boss exists
 * - addScore(amount), message(text, "info" | "warning" | "critical"), emit(type, payload)
 * - knowAll() — the minimap's exploration model learns the whole plan
 * - interactKey(): string — key label of the interaction action ("E")
 * - onStep(stepId) — the current step changed (direction boards follow it)
 */
export class ObjectiveTracker {
    /**
     * @param {object} world WorldData v7
     * @param {object} [env]
     * @param {object} [rules] OBJECTIVE_RULES
     */
    constructor(world, env = {}, rules = OBJECTIVE_RULES) {
        this.world = world;
        this.env = env;
        this.rules = rules === OBJECTIVE_RULES ? rules : { ...OBJECTIVE_RULES, ...rules };
        const features = world.features ?? {};
        this.objective = features.objective ?? null;
        this.arena = features.arena ?? null;
        this.arenaRoomId = this.arena?.roomId ?? world.bossRoomId ?? null;
        const doorById = new Map((world.doors ?? []).map((door) => [door.id, door]));
        this.arenaDoorIds = (this.arena?.doorIds ?? []).filter((id) => doorById.has(id));
        this.arenaDoorRects = this.arenaDoorIds.map((id) => {
            const door = doorById.get(id);
            return door.rect ?? { minX: door.x, maxX: door.x, minZ: door.z, maxZ: door.z };
        });
        this.steps = (Array.isArray(world.objectives) ? world.objectives : []).map((step) => ({
            id: step.id,
            label: step.label,
            action: step.action ?? null,
            roomId: step.roomId ?? null,
            target: pointOf(step.target),
            status: OBJECTIVE_STATUS.LOCKED,
        }));
        this.escapeIndex = this.steps.findIndex((step) => step.id === "escape");

        this.terminalDone = !this.objective;
        this.terminalActivated = false;
        this.planDownloaded = false;
        this.arenaUnlocked = true;
        this.bossSpawned = false;
        this.bossSummoned = false;
        this.seenBoss = false;
        this.bossDefeated = false;
        this.livingBosses = 0;
        this.livingRegulars = 0;
        this.lockPending = false;
        this.arenaSealed = false;
        this.escapeActive = false;
        this.currentIndex = -2;
        this.changes = 0;
        this.nearTerminal = false;
        this.hintTimer = 0;
        this.player = { x: 0, z: 0, known: false };
        this.disposed = false;
        // Clear step (GAME-3): reused target point, last announced target and the count of
        // living enemies that keep the sector from being cleared.
        this.clearTarget = { x: 0, z: 0 };
        this.clearAnnounced = { x: 0, z: 0, has: false };
        this.clearTimer = 0;
        this.clearRemaining = -1;

        // Until the terminal is activated, the arena is locked (02 §10.1 step 1).
        if (this.objective && this.arenaDoorIds.length) this._setArenaLocked(true);
        this.arenaUnlocked = !this.objective || !this.arenaDoorIds.length;
        this._refresh();
    }

    /** The current step (null when every step is done). */
    get current() {
        return this.currentIndex >= 0 ? this.steps[this.currentIndex] : null;
    }

    /** True when the point (x, z) is within reach of a terminal that is still waiting. */
    canInteract(x, z) {
        if (this.terminalDone || !this.objective) return false;
        const terminal = this.objective.terminal;
        const dx = x - terminal.x;
        const dz = z - terminal.z;
        const r = this.rules.terminalRadius;
        return dx * dx + dz * dz <= r * r;
    }

    /**
     * Interaction (E) of the player: activates the terminal when in reach.
     * @param {{ camera?: { position: { x: number, z: number } }, x?: number, z?: number }} player
     * @returns {boolean} true when something happened
     */
    tryInteract(player) {
        const position = player?.camera?.position ?? player;
        if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.z)) return false;
        if (!this.canInteract(position.x, position.z)) return false;
        return this.activateTerminal();
    }

    /**
     * Step 2: unlocks the arena and downloads the sector plan.
     * @param {{ bonus?: boolean }} [options] bonus: add the +150 score (false for the older path)
     * @returns {boolean} false when the terminal was already done or the sector has none
     */
    activateTerminal({ bonus = true } = {}) {
        if (this.disposed || this.terminalDone || !this.objective) return false;
        this.terminalDone = true;
        this.terminalActivated = true;
        this.planDownloaded = true;
        this._unlockArena();
        this.env.knowAll?.();
        if (bonus && this.rules.terminalBonus > 0) this.env.addScore?.(this.rules.terminalBonus);
        this.env.message?.(OBJECTIVE_TEXT.terminal, "warning");
        this.env.emit?.(OBJECTIVE_EVENTS.terminalActivated, { roomId: this.objective.roomId });
        this._refresh();
        return true;
    }

    /**
     * room:entered of the worldTracking system. Entering the unlocked arena summons
     * the boss (step 3) when the sector's enemies are running.
     * @param {{ roomId: string }} payload
     * @returns {boolean} true when the boss was summoned
     */
    onRoomEntered(payload) {
        if (this.disposed || !payload || payload.roomId !== this.arenaRoomId) return false;
        if (!this.arenaUnlocked || this.bossSpawned || this.escapeActive) return false;
        const enemies = this.env.enemies?.() ?? null;
        if (!enemies || !enemies.started) return false;
        this.env.emit?.(OBJECTIVE_EVENTS.arenaEntered, { roomId: this.arenaRoomId });
        if (!this.env.summonBoss?.()) return false;
        this.bossSpawned = true;
        this.bossSummoned = true;
        this.lockPending = this.arenaDoorIds.length > 0;
        this._refresh();
        return true;
    }

    /**
     * One step of the system (order 170).
     * @param {number} dt seconds
     * @param {{ x: number, z: number } | null} player position on the floor plane
     */
    update(dt, player) {
        if (this.disposed) return;
        if (player && Number.isFinite(player.x) && Number.isFinite(player.z)) {
            this.player.x = player.x;
            this.player.z = player.z;
            this.player.known = true;
        }
        this._observeEnemies(this.env.enemies?.() ?? null);
        if (!this.escapeActive && this.env.selfDestructActive?.()) this._startEscape();
        if (this.lockPending) this._tryLock();
        this._updateHint(dt);
        this._refresh();
        if (this.current?.id === "clear") {
            this.clearTimer -= dt;
            if (this.clearTimer <= 0) {
                this.clearTimer = this.rules.clearRetarget;
                this._retargetClear();
            }
        }
    }

    /** True while the clear step runs and at most `lastAliens` counted enemies are left (maps show them all). */
    get showLastAliens() {
        return this.current?.id === "clear" && this.clearRemaining > 0 && this.clearRemaining <= this.rules.lastAliens;
    }

    /** Snapshot for the test API and the minimap legend (allocates; not for the game loop). */
    state() {
        const step = this.current;
        return {
            current: step ? { id: step.id, label: step.label, target: pointOf(step.target) } : null,
            steps: this.steps.map((item) => ({ id: item.id, status: item.status })),
            terminalActivated: this.terminalActivated,
            planDownloaded: this.planDownloaded,
            arenaUnlocked: this.arenaUnlocked,
            arenaSealed: this.arenaSealed,
            lockPending: this.lockPending,
            bossSpawned: this.bossSpawned,
            bossSummoned: this.bossSummoned,
            bossDefeated: this.bossDefeated,
            escapeActive: this.escapeActive,
            livingBosses: this.livingBosses,
            livingRegulars: this.livingRegulars,
            clearRemaining: this.clearRemaining,
            changes: this.changes,
        };
    }

    dispose() {
        this.disposed = true;
        this.env = {};
    }

    // ------------------------------------------------------------------ internals

    _setArenaLocked(value) {
        const doors = this.env.doors;
        if (!doors?.setLocked) return;
        for (let index = 0; index < this.arenaDoorIds.length; index += 1) doors.setLocked(this.arenaDoorIds[index], value);
    }

    _unlockArena() {
        if (!this.arenaSealed) this._setArenaLocked(false);
        this.arenaUnlocked = true;
    }

    _observeEnemies(enemies) {
        if (!enemies) return;
        if (!this.bossSpawned && enemies.bossSpawned) this._onOlderPath();
        if (!this.bossSpawned) return;
        let bosses = 0;
        let regulars = 0;
        const list = enemies.enemies;
        if (Array.isArray(list)) {
            for (let index = 0; index < list.length; index += 1) {
                const enemy = list[index];
                if (!enemy || enemy.dead) continue;
                if (enemy.definition?.boss) bosses += 1;
                // Sessile enemies that do not keep the sector from being cleared (R2) do not hold the step.
                else if (enemy.countsForClear !== false) regulars += 1;
            }
        }
        this.livingBosses = bosses;
        this.livingRegulars = regulars;
        if (bosses > 0) this.seenBoss = true;
        if (!this.bossDefeated && bosses === 0 && (this.seenBoss || enemies.bossDefeated)) this._onBossDefeated();
    }

    /** The boss appeared without the arena entry: terminal and arena steps done, arena open. */
    _onOlderPath() {
        this.bossSpawned = true;
        this.terminalDone = true;
        if (!this.arenaUnlocked) {
            this._unlockArena();
            this.env.message?.(OBJECTIVE_TEXT.arenaOpened, "warning");
        }
    }

    _onBossDefeated() {
        this.bossDefeated = true;
        this.lockPending = false;
        if (this.arenaSealed) {
            this.arenaSealed = false;
            this._setArenaLocked(false);
            this.env.message?.(OBJECTIVE_TEXT.arenaReleased, "info");
        }
        this.arenaUnlocked = true;
    }

    _startEscape() {
        this.escapeActive = true;
        this.lockPending = false;
        this.arenaSealed = false;
        const doors = this.env.doors;
        if (doors?.setLocked) {
            const all = this.world.doors ?? [];
            for (let index = 0; index < all.length; index += 1) {
                const id = all[index].id;
                if (doors.isLocked?.(id) ?? true) doors.setLocked(id, false);
            }
        }
        this.arenaUnlocked = true;
    }

    /** Seals the arena once the player is inside and ≥ lockClearance from every door passage (10.2). */
    _tryLock() {
        if (this.bossDefeated || this.escapeActive) {
            this.lockPending = false;
            return;
        }
        const { player } = this;
        if (!player.known) return;
        const roomId = this.world.collision?.roomAt?.(player.x, player.z) ?? null;
        if (roomId !== this.arenaRoomId) return;
        const clearance = this.rules.lockClearance * this.rules.lockClearance;
        for (let index = 0; index < this.arenaDoorRects.length; index += 1) {
            if (rectDistanceSq(player.x, player.z, this.arenaDoorRects[index]) < clearance) return;
        }
        this.lockPending = false;
        this.arenaSealed = true;
        this._setArenaLocked(true);
        this.env.message?.(OBJECTIVE_TEXT.arenaSealed, "critical");
    }

    _updateHint(dt) {
        const near = this.player.known && this.canInteract(this.player.x, this.player.z);
        if (!near) {
            this.nearTerminal = false;
            return;
        }
        this.hintTimer -= dt;
        if (this.nearTerminal && this.hintTimer > 0) return;
        this.nearTerminal = true;
        this.hintTimer = this.rules.hintInterval;
        const key = this.env.interactKey?.() ?? "E";
        this.env.message?.(OBJECTIVE_TEXT.hint(key, this.objective.action ?? "Aktivuj terminál"), "info");
    }

    /**
     * Clear step target (GAME-3): the nearest living enemy that counts for the clear, from
     * enemies.getMinimapContacts() (R2: countsForClear !== false, missing = counts), else from
     * enemies.enemies. The step's target object is reused; objective:changed only when the
     * target appears, disappears or moves more than clearEventDistance.
     * @param {boolean} [announce] false: update and remember the target without an event
     *   (the step change itself announces it)
     */
    _retargetClear(announce = true) {
        const step = this.current;
        if (!step || step.id !== "clear") return;
        const enemies = this.env.enemies?.() ?? null;
        const px = this.player.x;
        const pz = this.player.z;
        let count = 0;
        let best = Infinity;
        let bx = 0;
        let bz = 0;
        const contacts = typeof enemies?.getMinimapContacts === "function" ? enemies.getMinimapContacts() : null;
        if (contacts) {
            for (let index = 0; index < contacts.length; index += 1) {
                const contact = contacts[index];
                if (!contact || contact.countsForClear === false) continue;
                count += 1;
                const d = (contact.x - px) * (contact.x - px) + (contact.z - pz) * (contact.z - pz);
                if (d < best) {
                    best = d;
                    bx = contact.x;
                    bz = contact.z;
                }
            }
        } else if (Array.isArray(enemies?.enemies)) {
            for (let index = 0; index < enemies.enemies.length; index += 1) {
                const enemy = enemies.enemies[index];
                const position = enemy?.group?.position;
                if (!position || enemy.dead || enemy.countsForClear === false) continue;
                count += 1;
                const d = (position.x - px) * (position.x - px) + (position.z - pz) * (position.z - pz);
                if (d < best) {
                    best = d;
                    bx = position.x;
                    bz = position.z;
                }
            }
        }
        this.clearRemaining = count;
        const announced = this.clearAnnounced;
        if (!announce) {
            step.target = count > 0 ? this.clearTarget : null;
            this.clearTarget.x = bx;
            this.clearTarget.z = bz;
            announced.has = count > 0;
            announced.x = bx;
            announced.z = bz;
            return;
        }
        if (count === 0) {
            step.target = null;
            if (!announced.has) return;
            announced.has = false;
        } else {
            this.clearTarget.x = bx;
            this.clearTarget.z = bz;
            step.target = this.clearTarget;
            const limit = this.rules.clearEventDistance;
            const dx = bx - announced.x;
            const dz = bz - announced.z;
            if (announced.has && dx * dx + dz * dz <= limit * limit) return;
            announced.has = true;
            announced.x = bx;
            announced.z = bz;
        }
        this.env.emit?.(OBJECTIVE_EVENTS.objectiveChanged, { id: step.id, label: step.label, target: pointOf(step.target) });
    }

    _isDone(id) {
        switch (id) {
            case "terminal":
                return this.terminalDone;
            case "arena":
                return this.bossSpawned;
            case "boss":
                return this.bossDefeated;
            case "clear":
                return this.bossDefeated && this.livingRegulars === 0;
            default:
                return false;
        }
    }

    /** Recomputes the step statuses; emits objective:changed when the current step changes. */
    _refresh() {
        let current = -1;
        if (this.escapeActive && this.escapeIndex >= 0) {
            current = this.escapeIndex;
        } else {
            for (let index = 0; index < this.steps.length; index += 1) {
                const step = this.steps[index];
                if (step.id !== "escape" && !this._isDone(step.id)) {
                    current = index;
                    break;
                }
            }
        }
        for (let index = 0; index < this.steps.length; index += 1) {
            const step = this.steps[index];
            step.status = index === current
                ? OBJECTIVE_STATUS.ACTIVE
                : this._isDone(step.id) ? OBJECTIVE_STATUS.DONE : OBJECTIVE_STATUS.LOCKED;
        }
        if (current === this.currentIndex) return;
        this.currentIndex = current;
        this.changes += 1;
        const step = this.current;
        if (!step) return;
        if (step.id === "clear") {
            // Target before the announcement: objective:changed carries the nearest enemy.
            this.clearTimer = this.rules.clearRetarget;
            this._retargetClear(false);
        }
        this.env.emit?.(OBJECTIVE_EVENTS.objectiveChanged, { id: step.id, label: step.label, target: pointOf(step.target) });
        this.env.onStep?.(step.id);
        this.env.message?.(OBJECTIVE_TEXT.objective(step.label), "info");
    }
}
