// [C] Shrieker (doc 03, 10.2): a sessile alarm polyp. It never moves, only turns its stalk
// (3 rad/s) to stimuli. With awareness 1 it winds up for 1.2 s (the collar opens into a
// 1.2 m fan, the throat glows, an inhale), then shrieks: signal `shriek_alarm` (40 m along
// the graph, packs get the exact player position) and the `enemy:alarm` event; cooldown
// 12 s. A hit that does not kill it makes it shriek at once at half range (runtime).
import { FACE } from "../behavior-defaults.js";
import { holdForAttack, readyAttack, watchHandler } from "./common.js";

const watch = watchHandler(0);
const watchThenCalm = watchHandler(4);

export const shriekerFamily = Object.freeze({
    engage: Object.freeze({
        tick(agent, ctx) {
            holdForAttack(agent, ctx);
            agent.intent.faceMode = FACE.LOOK;
            if (!agent.attack && readyAttack(agent, ctx, "shriek")) agent.intent.attack = "shriek";
            return null;
        },
    }),
    ambush: watch,
    suspicious: watch,
    chase: watch,
    flank: watch,
    investigate: watchThenCalm,
    search: watchThenCalm,
    idle: watch,
    patrol: watch,
    wander: watch,
});
