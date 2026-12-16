// Telegraphed attacks (doc 03, 8.6, 10 and 12.2): every attack runs windup → active →
// recovery. Damage only lands in the active phase and only when the player is within
// the reach and the arc of the heading at that moment, so a sidestep during the windup
// beats it. The attack slot lives on the agent (agent.attackSlot, reused; agent.attack
// points to it while an attack runs, null otherwise), cooldowns are absolute ready
// times per attack id. Pure module: no three.js, no DOM, no allocations per step.
import { ENEMY_ATTACKS } from "../config/enemies.js";
import { DEG, headingTowards, wrapAngle } from "./math.js";

export const ATTACK_PHASE = Object.freeze({ WINDUP: "windup", ACTIVE: "active", RECOVERY: "recovery" });

/** Bit flags returned by stepAttack (several can fire in one step). */
export const ATTACK_EVENT = Object.freeze({ NONE: 0, ACTIVE: 1, HIT: 2, RECOVERY: 4, DONE: 8 });

/** Extra reach beyond `range` for the damage check (doc 03, 8.6: range[1] + 0.3 m). */
export const STRIKE_SLACK = 0.3;
/** Default arc of a strike (± degrees from the heading). */
export const STRIKE_ARC_DEG = 50;
/** Turn rate scale during a windup (doc 03, 8.6: at most 0.5 × turnRate). */
export const WINDUP_TURN_SCALE = 0.5;

/**
 * Attack definition of one type with the legacy fallbacks filled in (null in the table =
 * the type's damage / attackRange / attackCooldown). Built once per type and attack.
 * @param {string} id ENEMY_ATTACKS key
 * @param {object} definition the type's (v7) definition
 */
export function resolveAttack(id, definition = {}) {
    const base = ENEMY_ATTACKS[id];
    if (!base) throw new Error(`unknown enemy attack ${id}`);
    const range = base.range ?? definition.attackRange ?? 1.5;
    return Object.freeze({
        ...base,
        id,
        damage: base.damage ?? definition.damage ?? 0,
        range,
        minRange: base.minRange ?? 0,
        reach: base.reach ?? range + STRIKE_SLACK,
        arcDeg: base.arcDeg ?? STRIKE_ARC_DEG,
        cooldown: base.cooldown ?? definition.attackCooldown ?? 1,
        hits: base.hits ?? 1,
        hitGap: base.hitGap ?? 0,
        // a special attack keeps its own cooldown (pounce, charge); the others share the agent's
        own: base.kind === "leap" || base.kind === "charge",
        // the runtime moves the body and decides the strike (lunge, charge, leap)
        motion: base.kind === "leap" || base.kind === "charge" || base.kind === "lunge",
    });
}

/** Resolved attacks of a type: { [id]: def } from definition.attacks (or brain attackId). */
export function resolveAttacks(definition, profile = null) {
    const ids = definition.attacks ?? (profile?.attackId && ENEMY_ATTACKS[profile.attackId] ? [profile.attackId] : []);
    const out = {};
    ids.forEach((id) => {
        out[id] = resolveAttack(id, definition);
    });
    return out;
}

/** Reusable attack slot (one per agent). */
export function createAttackSlot() {
    return {
        id: "",
        def: null,
        phase: "",
        t: 0, // since the start of the windup
        phaseT: 0, // since the start of the current phase
        hitsDone: 0,
        connected: false, // a strike of this attack hit the player
        // motion attacks (lunge, charge, leap): start and aim, travelled distance
        startX: 0,
        startZ: 0,
        aimX: 0,
        aimZ: 0,
        travelled: 0,
        endedEarly: false,
        wall: false,
        prevT: 0, // phase time of the previous frame (runtime; declared here: one shape, PERF-4)
    };
}

/** Total length of an attack's phases (s). */
export function attackLength(def) {
    return def.windup + def.active + def.recovery;
}

/** The attack is off cooldown and nothing runs (its own cooldown or the agent's shared one). */
export function attackReadyFor(agent, def, now) {
    if (!def || agent.attack) return false;
    const ready = agent.cooldowns?.[def.id] ?? -Infinity;
    if (now + 1e-9 < ready) return false;
    return def.own || !((agent.timers?.attack ?? 0) > 0);
}

/**
 * Starts `def`: windup phase, cooldowns (shared: timers.attack = cooldown × scale; own:
 * cooldowns[id] = now + cooldown × scale and the shared gap = the attack's length).
 * @param {object} agent { attackSlot, timers, cooldowns, pos, heading }
 * @param {number} [cooldownScale] enrage / berserk multiplier
 */
export function beginAttack(agent, def, now, cooldownScale = 1, aimX = NaN, aimZ = NaN) {
    const slot = agent.attackSlot ?? (agent.attackSlot = createAttackSlot());
    slot.id = def.id;
    slot.def = def;
    slot.phase = ATTACK_PHASE.WINDUP; // a zero windup turns active on the first step
    slot.t = 0;
    slot.phaseT = 0;
    slot.hitsDone = 0;
    slot.connected = false;
    slot.startX = agent.pos.x;
    slot.startZ = agent.pos.z;
    slot.aimX = Number.isFinite(aimX) ? aimX : agent.pos.x;
    slot.aimZ = Number.isFinite(aimZ) ? aimZ : agent.pos.z;
    slot.travelled = 0;
    slot.endedEarly = false;
    slot.wall = false;
    agent.attack = slot;
    agent.cooldowns ??= {};
    const cooldown = def.cooldown * cooldownScale;
    if (def.own) {
        agent.cooldowns[def.id] = now + cooldown;
        agent.timers.attack = Math.max(agent.timers.attack ?? 0, attackLength(def));
    } else {
        agent.timers.attack = cooldown;
    }
    return slot;
}

/**
 * Advances the running attack by dt. Returns ATTACK_EVENT flags: ACTIVE when the active
 * phase starts, HIT for every strike moment (the first at the start of the active phase,
 * further ones every hitGap for multi-hit attacks), RECOVERY, DONE (agent.attack → null).
 */
export function stepAttack(agent, dt) {
    const slot = agent.attack;
    if (!slot) return ATTACK_EVENT.NONE;
    const def = slot.def;
    let events = ATTACK_EVENT.NONE;
    slot.t += dt;
    slot.phaseT += dt;
    if (slot.phase === ATTACK_PHASE.WINDUP && slot.phaseT >= def.windup - 1e-9) {
        slot.phase = ATTACK_PHASE.ACTIVE;
        slot.phaseT -= def.windup;
        events |= ATTACK_EVENT.ACTIVE;
    }
    if (slot.phase === ATTACK_PHASE.ACTIVE) {
        // strike moments: 0, hitGap, 2·hitGap … (motion attacks strike from the runtime)
        while (!def.motion && slot.hitsDone < def.hits && slot.phaseT + 1e-9 >= slot.hitsDone * def.hitGap) {
            slot.hitsDone += 1;
            events |= ATTACK_EVENT.HIT;
        }
        // motion attacks end from the runtime (landing, contact, wall); the time is a fallback
        const limit = def.motion ? def.active + 0.25 : def.active;
        if (slot.endedEarly || slot.phaseT >= limit - 1e-9) {
            slot.phase = ATTACK_PHASE.RECOVERY;
            slot.phaseT = slot.endedEarly ? 0 : slot.phaseT - def.active;
            events |= ATTACK_EVENT.RECOVERY;
        }
    }
    if (slot.phase === ATTACK_PHASE.RECOVERY && slot.phaseT >= def.recovery - 1e-9) {
        agent.attack = null;
        events |= ATTACK_EVENT.DONE;
    }
    return events;
}

/** Ends the active phase now (a charge hit a wall or the player, a leap landed). */
export function endActive(agent) {
    if (agent.attack?.phase === ATTACK_PHASE.ACTIVE) agent.attack.endedEarly = true;
}

/** Interrupts a windup (stagger, doc 03 11). Returns true when an attack was cancelled. */
export function interruptWindup(agent) {
    if (agent.attack?.phase !== ATTACK_PHASE.WINDUP) return false;
    agent.attack = null;
    return true;
}

/** Windup progress 0–1 (0 outside a windup). */
export function windupProgress(agent) {
    const slot = agent.attack;
    if (!slot || slot.phase !== ATTACK_PHASE.WINDUP) return 0;
    return slot.def.windup > 0 ? Math.min(1, slot.phaseT / slot.def.windup) : 1;
}

/**
 * Strike check (doc 03, 8.6): the target is within `reach` of (ax, az) and within
 * ±arcDeg of the heading. extraRadius widens the reach (body radius for charges).
 */
export function strikeConnects(ax, az, heading, px, pz, reach, arcDeg = STRIKE_ARC_DEG, extraRadius = 0) {
    const dx = px - ax;
    const dz = pz - az;
    const distance = Math.sqrt(dx * dx + dz * dz);
    if (distance > reach + extraRadius) return false;
    if (distance < 1e-6) return true;
    return Math.abs(wrapAngle(headingTowards(dx, dz) - heading)) <= arcDeg * DEG;
}

/**
 * Dimmer flash strength (doc 03, 10.2): 1 when the player looks within gazeDeg of the
 * lantern, sideStrength otherwise, × (1 − d / falloff), clamped to 0–1.
 * @param {number} lookDot cosine between the player's view direction and the direction to the lantern
 */
export function flashStrength(def, distance, lookDot) {
    const gaze = lookDot >= Math.cos((def.gazeDeg ?? 30) * DEG) ? 1 : def.sideStrength ?? 0.4;
    const falloff = Math.max(0, 1 - distance / Math.max(1e-6, def.falloff ?? 12));
    return Math.max(0, Math.min(1, gaze * falloff));
}
