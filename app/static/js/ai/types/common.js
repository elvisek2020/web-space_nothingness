// [C] Building blocks of the family handlers (doc 03, 8.6 and 10): the generic melee and
// ranged ENGAGE, a "watch" handler for sessile or shy types, and the attack choice
// helpers. A family handler only decides the intent (move, face, intent.attack); the
// runtime (ai/runtime/combat.js) runs the telegraphed phases of the chosen attack.
// Pure: no three.js, no DOM, no allocations per tick.
import { attackReadyFor } from "../attacks.js";
import { BRAIN, FACE, GAIT, MOVE } from "../behavior-defaults.js";
import { BRAIN_HELPERS } from "../brain.js";
import { DEG, headingTowards, wrapAngle } from "../math.js";

const { noMove, setGoalPoint, lookAt, lookAtPlayer, distTo, releaseToken, newestStimulus, seesPlayer } = BRAIN_HELPERS;

export { noMove, setGoalPoint, lookAt, lookAtPlayer, distTo, releaseToken, newestStimulus, seesPlayer };

/** |angle| between the heading and the direction to (x, z), radians. */
export function facingError(agent, x, z) {
    return Math.abs(wrapAngle(headingTowards(x - agent.pos.x, z - agent.pos.z) - agent.heading));
}

/** The agent faces the player within `deg` (default the brain's attack facing). */
export function facingPlayer(agent, ctx, deg = BRAIN.attackFacingDeg) {
    const player = ctx.player;
    return Boolean(player) && facingError(agent, player.x, player.z) <= deg * DEG;
}

/** Attack definition `id` of the agent when it is ready now, else null. */
export function readyAttack(agent, ctx, id) {
    const def = agent.attackDefs?.[id];
    return def && attackReadyFor(agent, def, ctx.now) ? def : null;
}

/** While an attack runs the body holds still and keeps facing the player (windup turn is capped by the runtime). */
export function holdForAttack(agent, ctx) {
    const intent = agent.intent;
    noMove(intent, FACE.LOOK);
    lookAtPlayer(intent, ctx);
}

/**
 * Melee ENGAGE (crawler, stalker, hunter, eel, melee bosses): close in to the strike range,
 * attack when facing. options.pickSpecial(agent, ctx, d) → attack id | null (pounce,
 * charge) wins over the basic attack; options.approach(agent, ctx, d, intent) overrides
 * the closing-in movement.
 */
export function meleeEngage(options = {}) {
    return {
        tick(agent, ctx) {
            const intent = agent.intent;
            const player = ctx.player;
            intent.faceMode = FACE.LOOK;
            lookAtPlayer(intent, ctx);
            if (!player || agent.attack) {
                holdForAttack(agent, ctx);
                return null;
            }
            const d = distTo(agent, player.x, player.z);
            const special = options.pickSpecial?.(agent, ctx, d) ?? null;
            if (special) {
                holdForAttack(agent, ctx);
                intent.attack = special;
                return null;
            }
            const id = agent.profile.attackId;
            const def = agent.attackDefs?.[id] ?? null;
            const range = def?.range ?? agent.profile.attackRange;
            if (d > range * 0.85) {
                if (options.approach) {
                    options.approach(agent, ctx, d, intent);
                } else {
                    intent.move = MOVE.DIRECT;
                    setGoalPoint(intent, player.x, player.z, player.node ?? -1);
                    intent.gait = GAIT.RUN;
                }
            } else {
                noMove(intent, FACE.LOOK);
            }
            const ready = def ? attackReadyFor(agent, def, ctx.now) : !agent.attack && !(agent.timers.attack > 0);
            if (ready && d <= range && facingPlayer(agent, ctx)) intent.attack = id;
            intent.faceMode = FACE.LOOK;
            return null;
        },
        exit(agent, ctx) {
            releaseToken(agent, ctx);
        },
    };
}

/**
 * Ranged ENGAGE (spitter, mutant, queen): keep the profile's distance band, back off with a
 * sidestep when the player comes too close, spit with a fresh line of sight.
 */
export function rangedEngage() {
    return {
        tick(agent, ctx) {
            const intent = agent.intent;
            const player = ctx.player;
            const profile = agent.profile;
            intent.faceMode = FACE.LOOK;
            lookAtPlayer(intent, ctx);
            if (!player || agent.attack) {
                holdForAttack(agent, ctx);
                return null;
            }
            const d = distTo(agent, player.x, player.z);
            const def = agent.attackDefs?.[profile.attackId] ?? null;
            const range = def?.range ?? profile.attackRange;
            const keep = profile.keepDistance ?? [range * 0.5, range];
            if (d < keep[0] - 2 && d > 1e-6) {
                // back off: away from the player, a little to the side (strafe)
                const ax = (agent.pos.x - player.x) / d;
                const az = (agent.pos.z - player.z) / d;
                const side = (agent.id & 1) === 0 ? 1 : -1;
                intent.move = MOVE.DIRECT;
                setGoalPoint(intent, agent.pos.x + (ax + az * 0.4 * side) * 2, agent.pos.z + (az - ax * 0.4 * side) * 2);
                intent.gait = GAIT.STRAFE;
            } else if (d > keep[1]) {
                intent.move = MOVE.FLOW;
                setGoalPoint(intent, player.x, player.z, player.node ?? -1);
                intent.gait = GAIT.WALK;
            } else {
                noMove(intent, FACE.LOOK);
            }
            const ready = def ? attackReadyFor(agent, def, ctx.now) : !(agent.timers.attack > 0);
            const minRange = def?.minRange ?? 0;
            if (ready && d >= minRange && d <= range && facingPlayer(agent, ctx) && seesPlayer(agent, ctx.now)) {
                intent.attack = profile.attackId;
            }
            intent.faceMode = FACE.LOOK;
            return null;
        },
        exit(agent, ctx) {
            releaseToken(agent, ctx);
        },
    };
}

/**
 * Watch handler (sessile shrieker, a dimmer that lost the player): no movement, the head
 * and body turn to the newest stimulus. After `timeout` s it returns to the calm state
 * (0 = never; the transition table moves it on).
 */
export function watchHandler(timeout = 0) {
    return {
        tick(agent, ctx) {
            const intent = agent.intent;
            noMove(intent, FACE.LOOK);
            const stim = newestStimulus(agent);
            if (stim.valid) lookAt(intent, stim.x, stim.z);
            else intent.faceMode = FACE.FIXED;
            if (timeout > 0 && agent.brain.stateTime >= timeout) return BRAIN_HELPERS.calmState(agent);
            return null;
        },
    };
}
