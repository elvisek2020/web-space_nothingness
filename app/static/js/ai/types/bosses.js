// [C] Bosses (doc 03, 10.3): alpha and the shield bearer strike in melee with a 0.4 s
// windup, the mutant and the queen spit ballistic salvos (windup 0.6 s, ±12° spread).
// They need no attack token. The mother of stalkers runs the ceiling cycle (runtime).
import { meleeEngage, rangedEngage } from "./common.js";

const melee = meleeEngage();
const ranged = rangedEngage();

export const bossFamily = Object.freeze({
    engage: Object.freeze({
        tick: (agent, ctx, dt) => (agent.profile.attackKind === "ranged" ? ranged : melee).tick(agent, ctx, dt),
        exit: (agent, ctx) => melee.exit(agent, ctx),
    }),
});
