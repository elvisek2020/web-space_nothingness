// [C] Ram (doc 03, 10.2): a heavy armoured quadruped. Charge from 5–25 m: windup 0.9 s
// (head down, scraping, a snort), then up to 2.2 s at 11 m/s turning ≤ 0.6 rad/s; hitting
// the player = 30 damage + an impulse of 9 m/s, hitting a wall = stunned for 1.8 s and
// × 2 damage from every side. Stomp up close: windup 0.5 s, 2.2 m area, 18 damage.
// It never retreats.
import { GAIT, MOVE } from "../behavior-defaults.js";
import { facingPlayer, meleeEngage, readyAttack, seesPlayer, setGoalPoint } from "./common.js";

function pickRamAttack(agent, ctx, d) {
    const stomp = readyAttack(agent, ctx, "stomp");
    if (stomp && d <= stomp.range && facingPlayer(agent, ctx, 60)) return "stomp";
    const charge = readyAttack(agent, ctx, "charge");
    if (!charge || d < charge.minRange || d > charge.range) return null;
    if (!seesPlayer(agent, ctx.now) || !facingPlayer(agent, ctx, 20)) return null;
    const player = ctx.player;
    if (ctx.thickClear && !ctx.thickClear(agent.pos.x, agent.pos.z, player.x, player.z, agent.radius * 0.75)) return null;
    return "charge";
}

/** Heavy approach: walk the flow field when far, run straight in when close. */
function approach(agent, ctx, d, intent) {
    const player = ctx.player;
    intent.move = d > 8 ? MOVE.FLOW : MOVE.DIRECT;
    setGoalPoint(intent, player.x, player.z, player.node ?? -1);
    intent.gait = d > 8 ? GAIT.WALK : GAIT.RUN;
}

export const ramFamily = Object.freeze({ engage: meleeEngage({ pickSpecial: pickRamAttack, approach }) });
