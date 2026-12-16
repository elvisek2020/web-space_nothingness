// [C] Cable eel (doc 03, 10.2): ambushes from cable ducts and vents. Lunge: windup 0.35 s
// (coils into an S, rattles), 3.2 m in 0.18 s, 12 damage, recovery 0.6 s (stretched out,
// vulnerable). Hit and run: after 2 strikes or 40 HP taken it retreats (into a vent when
// the map has them) and comes back later; a flame hit sends it away at once (runtime).
import { meleeEngage } from "./common.js";

const lunge = meleeEngage();

export const eelFamily = Object.freeze({
    engage: Object.freeze({
        tick(agent, ctx, dt) {
            const run = agent.profile.hitAndRun;
            if (!agent.attack && run && (agent.strikes >= run.strikes || agent.damageTaken >= run.damage)) {
                agent.brain.forceRetreat = true; // the transition table picks RETREAT next tick
            }
            return lunge.tick(agent, ctx, dt);
        },
        exit: (agent, ctx) => lunge.exit(agent, ctx),
    }),
});
