// [C] Building blocks of the family handlers (doc 03, 8.6 and 10): the generic melee and
// ranged ENGAGE, a "watch" handler for sessile or shy types, and the attack choice
// helpers. A family handler only decides the intent (move, face, intent.attack); the
// runtime (ai/runtime/combat.js) runs the telegraphed phases of the chosen attack.
// Pure: no three.js, no DOM, no allocations per tick.
import { attackReadyFor } from "../attacks.js";
import { BRAIN, FACE, GAIT, MOVE } from "../behavior-defaults.js";
import { BRAIN_HELPERS } from "../brain.js";
import { MOVE_RADIUS_RATIO } from "../defaults.js";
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

// Back-off directions of a crowded ranged type, degrees off the line away from the player
// (× the agent's side): the old fixed sidestep first, then wider, then almost sideways.
const BACK_OFF_DEG = Object.freeze([22, -22, 60, -60, 100, -100]);

/**
 * Picks where a ranged type steps back to (brain.backX / backZ, kept for BRAIN.backOffHold s):
 * BRAIN.backOffStep m (then half of it) in the first of the directions above that the body
 * walks in a straight line (ctx.thickClear) and from where it still sees the player
 * (ctx.sightFrom, a ray of the frame budget); without such a spot the first walkable one.
 * The old fixed point "2 m away from the player" lay inside the shelf behind the spitter as
 * often as not, and it slid along the shelf, stood, or stepped out of sight (hotfix AI-2).
 * false = cornered: no direction is free.
 */
export function pickBackOff(agent, ctx, d) {
    const b = agent.brain;
    const pos = agent.pos;
    if (ctx.now < b.backUntil) {
        if (!b.backOk) return false;
        const kx = b.backX - pos.x;
        const kz = b.backZ - pos.z;
        if (kx * kx + kz * kz > 0.16) return true; // still on the way to the chosen spot
    }
    const player = ctx.player;
    let ax;
    let az;
    if (d > 0.2) {
        ax = (pos.x - player.x) / d;
        az = (pos.z - player.z) / d;
    } else {
        // the player stands inside the body: straight back
        ax = -Math.sin(agent.heading);
        az = -Math.cos(agent.heading);
    }
    const side = (agent.id & 1) === 0 ? 1 : -1;
    const r = agent.radius * MOVE_RADIUS_RATIO;
    b.backUntil = ctx.now + BRAIN.backOffHold;
    let blind = false; // a walkable spot without a view of the player was found
    for (let pass = 0; pass < 2; pass += 1) {
        const step = pass === 0 ? BRAIN.backOffStep : BRAIN.backOffStep / 2;
        for (let i = 0; i < BACK_OFF_DEG.length; i += 1) {
            const angle = BACK_OFF_DEG[i] * side * DEG;
            const c = Math.cos(angle);
            const sn = Math.sin(angle);
            const tx = pos.x + (ax * c + az * sn) * step;
            const tz = pos.z + (az * c - ax * sn) * step;
            if (ctx.thickClear && !ctx.thickClear(pos.x, pos.z, tx, tz, r)) continue;
            const sees = !ctx.sightFrom || ctx.sightFrom(agent, tx, tz);
            if (!sees && blind) continue;
            b.backX = tx;
            b.backZ = tz;
            if (sees) {
                b.backOk = true;
                return true;
            }
            blind = true;
        }
    }
    b.backOk = blind;
    return blind;
}

/**
 * Ranged ENGAGE (spitter, mutant, queen): keep the profile's distance band, back off with a
 * sidestep when the player comes too close, spit with a fresh line of sight. Inside the
 * attack's minimum range the spit waits for the back-off; a shooter the player keeps crowding
 * for BRAIN.pointBlankSeconds, or one with nowhere to step back, spits point-blank (hotfix
 * AI-2: a spitter that came round a shelf 2 m from the player never attacked at all).
 */
export function rangedEngage() {
    return {
        tick(agent, ctx, dt = 0) {
            const intent = agent.intent;
            const player = ctx.player;
            const profile = agent.profile;
            const b = agent.brain;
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
            const minRange = def?.minRange ?? 0;
            const sees = seesPlayer(agent, ctx.now);
            if (d >= minRange) b.crowdedT = 0;
            else if (sees) b.crowdedT += dt;
            let cornered = false;
            if (d < keep[0] - 2) {
                // back off: away from the player, a little to the side (strafe)
                if (pickBackOff(agent, ctx, d)) {
                    intent.move = MOVE.DIRECT;
                    setGoalPoint(intent, b.backX, b.backZ);
                    intent.gait = GAIT.STRAFE;
                } else {
                    cornered = true;
                    noMove(intent, FACE.LOOK);
                }
            } else if (d > keep[1]) {
                intent.move = MOVE.FLOW;
                setGoalPoint(intent, player.x, player.z, player.node ?? -1);
                intent.gait = GAIT.WALK;
            } else {
                noMove(intent, FACE.LOOK);
            }
            const ready = def ? attackReadyFor(agent, def, ctx.now) : !(agent.timers.attack > 0);
            const inRange = d >= minRange || cornered || b.crowdedT >= BRAIN.pointBlankSeconds;
            // (with the player inside the body the direction to it means nothing)
            if (ready && inRange && d <= range && sees && (d < 0.6 || facingPlayer(agent, ctx))) {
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
