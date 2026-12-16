// [C] Dimmer (doc 03, 10.2): feeds on the lights of a room (runtime: setRoomPower) and
// never fights. It keeps 15–25 m from the player and runs away; when the player gets
// within 6 m it winds up for 1.2 s (the lantern flares, a rising whine) and flashes
// (`enemy:flash`, strength by gaze and distance), then flees.
import { BRAIN, FACE, GAIT, MOVE, TACTICS } from "../behavior-defaults.js";
import { BRAIN_HELPERS } from "../brain.js";
import { distTo, holdForAttack, lookAtPlayer, noMove, readyAttack, setGoalPoint, watchHandler } from "./common.js";

const { budgetDijkstra, storePath } = BRAIN_HELPERS;
const FLEE_OPTS = { sizeClass: 0, canVent: true, playerNode: -1, playerRoom: -1, radius: TACTICS.retreatRadius };
const FLEE_RECHECK = 1.5;
const FLEE_AFTER_FLASH = 3;

/** Runs away along a retreat route (tactics.retreatTarget), straight away as a fallback. */
function flee(agent, ctx, d) {
    const b = agent.brain;
    const intent = agent.intent;
    const player = ctx.player;
    const graph = ctx.graph;
    if (ctx.now >= b.fleeCheckAt && ctx.tactics && agent.navNode >= 0 && player.node >= 0 && budgetDijkstra(ctx)) {
        b.fleeCheckAt = ctx.now + FLEE_RECHECK;
        FLEE_OPTS.sizeClass = agent.navClass ?? agent.sizeClass ?? 0;
        FLEE_OPTS.playerNode = player.node;
        FLEE_OPTS.playerRoom = player.room ?? -1;
        const result = ctx.tactics.retreatTarget(agent.navNode, FLEE_OPTS);
        if (result.node >= 0) {
            b.retreatNode = result.node;
            b.retreatLen = storePath(b, "retreatPath", ctx.tactics.retreatPath, ctx.tactics.retreatLength);
        } else {
            b.retreatLen = 0;
        }
    }
    if (b.retreatLen >= 2 && graph) {
        intent.move = MOVE.PATH;
        intent.route = b.retreatPath;
        intent.routeLen = b.retreatLen;
        intent.goalNode = b.retreatNode;
        intent.goal.valid = true;
        intent.goal.x = graph.x[b.retreatNode];
        intent.goal.z = graph.z[b.retreatNode];
    } else if (d > 1e-6) {
        intent.move = MOVE.DIRECT;
        setGoalPoint(intent, agent.pos.x + ((agent.pos.x - player.x) / d) * 4, agent.pos.z + ((agent.pos.z - player.z) / d) * 4);
    }
    intent.gait = GAIT.RUN;
    intent.faceMode = FACE.VELOCITY;
}

export const dimmerFamily = Object.freeze({
    engage: Object.freeze({
        enter(agent) {
            agent.brain.fleeCheckAt = -Infinity;
        },
        tick(agent, ctx) {
            const intent = agent.intent;
            const player = ctx.player;
            if (!player || agent.attack) {
                holdForAttack(agent, ctx);
                return null;
            }
            const b = agent.brain;
            const d = distTo(agent, player.x, player.z);
            const flash = readyAttack(agent, ctx, "flash");
            if (flash && d <= flash.range) {
                holdForAttack(agent, ctx);
                intent.attack = "flash";
                b.fleeUntil = ctx.now + flash.windup + flash.active + flash.recovery + FLEE_AFTER_FLASH;
                return null;
            }
            const keep = agent.profile.keepDistance ?? [15, 25];
            if (d < keep[0] || ctx.now < (b.fleeUntil ?? 0)) {
                flee(agent, ctx, d);
                lookAtPlayer(intent, ctx);
                return null;
            }
            noMove(intent, FACE.LOOK);
            lookAtPlayer(intent, ctx);
            intent.scan = BRAIN.patrolScanDeg * 0.01;
            return null;
        },
    }),
    // It does not hunt: after losing the player it watches the last sighting, then calms down.
    chase: watchHandler(0),
});
