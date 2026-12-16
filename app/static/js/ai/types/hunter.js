// [C] Hunter family (doc 03, 10.1): double slash (windup 0.3 s, 2 × 8 damage 0.08 s
// apart, recovery 0.5 s) and the pounce from 4–6 m (windup 0.45 s crouched with the tail
// up, ballistic 0.5 s flight onto the predicted position, 18 damage, recovery 0.8 s,
// cooldown 6 s).
import { distTo, facingPlayer, meleeEngage, readyAttack, seesPlayer } from "./common.js";

function pickPounce(agent, ctx, d) {
    const def = readyAttack(agent, ctx, "pounce");
    if (!def || d < def.minRange || d > def.range) return null;
    if (!seesPlayer(agent, ctx.now) || !facingPlayer(agent, ctx, 25)) return null;
    const player = ctx.player;
    // the landing spot must be reachable in a straight line (no wall in between)
    if (ctx.thickClear && !ctx.thickClear(agent.pos.x, agent.pos.z, player.x, player.z, agent.radius * 0.6)) return null;
    return distTo(agent, player.x, player.z) >= def.minRange ? "pounce" : null;
}

export const hunterFamily = Object.freeze({ engage: meleeEngage({ pickSpecial: pickPounce }) });
