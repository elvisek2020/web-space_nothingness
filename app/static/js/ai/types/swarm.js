// [C] Scavenger swarm (doc 03, 10.2): the agent is the swarm's centroid; it runs straight
// at the player and the members (ai/swarm-sim.js) flow around them and bite on contact
// (2 damage every 0.6 s, at most 6 at once, no windup: small continuous damage). Under
// 40 % of the members alive the swarm scatters (RETREAT by the HP ratio).
import { FACE, GAIT, MOVE } from "../behavior-defaults.js";
import { distTo, lookAtPlayer, noMove, setGoalPoint } from "./common.js";

export const swarmFamily = Object.freeze({
    engage: Object.freeze({
        tick(agent, ctx) {
            const intent = agent.intent;
            const player = ctx.player;
            if (!player) {
                noMove(intent);
                return null;
            }
            const d = distTo(agent, player.x, player.z);
            if (d > 0.35) {
                intent.move = MOVE.DIRECT;
                setGoalPoint(intent, player.x, player.z, player.node ?? -1);
                intent.gait = GAIT.RUN;
            } else {
                noMove(intent, FACE.LOOK);
            }
            intent.faceMode = FACE.VELOCITY;
            lookAtPlayer(intent, ctx);
            return null;
        },
    }),
});
