// [C] Vent runtime (doc 03, 8.8 and 9.3; step C4): enemies crawl through the ducts of
// the v7 world. AiNav.vents (ai/level-adapter.js) gives the grates; a trip is
//   walk to the entry floor node → enter (0.7 s, climb to the grate) → travel along the
//   duct nodes at 4 m/s (eel 6 m/s), hidden → wait while the exit grate is watched by the
//   player (≤ 4 s, then another exit) → rattle (1 s, the warning) → exit (0.7 s, drop to a
//   free floor point).
// Every step is continuous (no teleport, < 1 m per frame) and ends walkable outside the
// colliders. Sources of trips: PathService paths with ventMask (flank, retreat, 20 % of
// patrol legs: intent.canVent), forceVentRoute (test API), reinforcements that arrive
// through the ducts and the eel, which lurks behind a grate and drops on the player.
// At most VENT.maxAgents agents are in the ducts at once.
import { AI_SUBSTATES, PERCEPTION } from "../../config.js";
import { bossGroundY } from "../../stalker-physics.js";
import { FACE, GAIT, MOVE, VENT } from "../behavior-defaults.js";
import { BRAIN_HELPERS, beginVentTravel, createVentTravel, rerouteVentTravel, stepVentTravel, VENT_PHASE } from "../brain.js";
import { EDGE_KIND, NODE_KIND } from "../defaults.js";
import { headingTowards } from "../math.js";

const S = AI_SUBSTATES;
export const VENT_RUNTIME = Object.freeze({
    eelSpeed: 6, // m/s in the ducts (doc 03, 8.8)
    entryReach: 0.8, // m from the entry floor node at which the climb starts
    cooldown: 6, // s before an agent plans through a duct again
    lurkWakeDistance: 5.5, // m from the grate: the lurking eel drops on the player
    reinforcementMinGraph: 20, // m by graph from the player (doc 03, 9.3)
    reinforcementStagger: 0.6, // s between two arrivals at the same grate
    forcedMinDuct: 6, // m of duct at least for forceVentRoute
    eelEscapeDistance: 12, // m from the player: the exit the eel flees to
    ductDrop: 0.25, // duct node below the grate (m)
});

const DEG = Math.PI / 180;

function lerp(a, b, t) {
    return a + (b - a) * t;
}

export class VentRuntime {
    /** @param {object} manager EnemyManagerV7 */
    constructor(manager) {
        this.m = manager;
        this.graph = manager.nav.graph;
        this.entrances = manager.nav.vents ?? [];
        this.enabled = this.entrances.length > 0;
        this.byNode = new Map();
        this.entrances.forEach((entrance) => this.byNode.set(entrance.ventNode, entrance));
        this.inVent = 0;
        this.stats = { trips: 0, exits: 0, waits: 0, reroutes: 0, reinforcements: 0, lurking: 0, maxInVent: 0 };
        const N = Math.max(1, this.graph.N);
        this._dist = new Float64Array(N);
        this._prev = new Int32Array(N);
        this._done = new Uint8Array(N);
        this._chain = new Int32Array(N);
        this._search = this.graph.createSearchState();
        this._searchOpts = { sizeClass: 0, canVent: false };
        this._one = new Int32Array(1);
        this._drop = { x: 0, z: 0 };
        this._eye = { x: 0, z: 0 };
    }

    /** Called by spawn(): per-agent vent fields. */
    initAgent(agent) {
        agent.vent = null;
        agent.ventPlan = null;
        agent.ventHidden = false;
        agent.ventLurk = null;
        agent.ventForced = false;
        agent.ventCooldownUntil = 0;
    }

    /** Whether the agent's next path request may use the ducts (PathService ventMask). */
    maskFor(agent) {
        if (!this.enabled || !agent.intent?.canVent || !agent.profile?.canVent) return false;
        if (agent.swarm || agent.legacyStalker || agent.definition.boss || agent.definition.static) return false;
        return this.m.clock >= agent.ventCooldownUntil && this.inVent < VENT.maxAgents;
    }

    _planOf(agent, count) {
        let plan = agent._ventPlanBuffer;
        if (!plan || plan.nodes.length < count) {
            plan = { floorNode: -1, nodes: new Int32Array(Math.max(16, count)), count: 0, entry: null, exit: null, forced: false, mode: "path", sub: "" };
            agent._ventPlanBuffer = plan;
        }
        return plan;
    }

    /**
     * A fresh path (PathService): the part up to the first duct entry stays with the
     * follower, the duct section waits in agent.ventPlan. Returns the number of path
     * nodes for the follower (= length without a duct).
     */
    splitPath(agent, path, length) {
        if (agent.ventPlan?.mode === "path") agent.ventPlan = null;
        if (!this.enabled || agent.ventPlan) return length;
        const kind = this.graph.kind;
        for (let i = 0; i + 1 < length; i += 1) {
            if (kind[path[i]] === NODE_KIND.VENT || kind[path[i + 1]] !== NODE_KIND.VENT) continue;
            let j = i + 1;
            while (j < length && kind[path[j]] === NODE_KIND.VENT) j += 1;
            const entry = this.byNode.get(path[i + 1]);
            const exit = this.byNode.get(path[j - 1]);
            if (j >= length || !entry || !exit || entry === exit) return length;
            const plan = this._planOf(agent, j - i);
            plan.floorNode = path[i];
            plan.count = 0;
            for (let k = i + 1; k < j; k += 1) plan.nodes[plan.count++] = path[k];
            plan.entry = entry;
            plan.exit = exit;
            plan.forced = false;
            plan.mode = "path";
            plan.test = false;
            agent.ventPlan = plan;
            return i + 1;
        }
        return length;
    }

    /** The brain changed its goal: a pending (not forced) duct section is dropped. */
    goalChanged(agent) {
        if (agent.ventPlan?.mode === "path") agent.ventPlan = null;
    }

    /**
     * Steering of a planned trip before the locomotion: "forced" (test API, eel retreat) runs
     * to the entry floor node whatever the brain wants; "detour" (a patrol leg) does the same
     * while the agent still patrols; "path" plans follow the brain's own path.
     */
    steerPlan(agent) {
        const plan = agent.ventPlan;
        if (!plan || plan.mode === "path") return;
        if (plan.mode === "detour" && agent.aiSub !== plan.sub) {
            agent.ventPlan = null;
            agent.pathGoal = -2;
            return;
        }
        const intent = agent.intent;
        intent.move = MOVE.PATH;
        intent.route = null;
        intent.routeLen = 0;
        intent.canVent = false;
        intent.speedScale = 1;
        if (plan.mode !== "detour") intent.gait = GAIT.RUN;
        intent.faceMode = FACE.VELOCITY;
        intent.attack = null;
        BRAIN_HELPERS.setGoalNode(intent, this.graph, plan.floorNode);
    }

    /**
     * A patrol leg through a duct (doc 03, 8.8: 20 % of the legs of canVent agents): when a
     * grate is ≤ 25 m away by walking and a duct exit lies ≥ 5 m nearer to the leg's stop,
     * the agent climbs in there and drops out near the stop. Tried once per leg.
     */
    patrolDetour(agent) {
        const b = agent.brain;
        const key = b.routeIndex + 1;
        if (agent.ventLegKey === key) return false;
        agent.ventLegKey = key;
        if (!this.enabled || !agent.profile?.canVent || this.m.clock < agent.ventCooldownUntil || this.inVent >= VENT.maxAgents) return false;
        const goal = agent.intent.goalNode;
        if (goal < 0 || agent.navNode < 0) return false;
        const graph = this.graph;
        this._searchOpts.sizeClass = agent.navClass ?? 0;
        graph.dijkstraBounded(agent.navNode, 25, this._searchOpts, this._search);
        let entry = null;
        let entryD = Infinity;
        for (let i = 0; i < this.entrances.length; i += 1) {
            const entrance = this.entrances[i];
            const d = this._search.dist(entrance.floorNode);
            if (d < entryD) {
                entryD = d;
                entry = entrance;
            }
        }
        if (!entry) return false;
        const gx = graph.x[goal];
        const gz = graph.z[goal];
        this._ductSearch(entry.ventNode);
        let exit = null;
        let exitD = Math.hypot(entry.x - gx, entry.z - gz) - 5;
        for (let i = 0; i < this.entrances.length; i += 1) {
            const entrance = this.entrances[i];
            if (entrance === entry || !this._done[entrance.ventNode]) continue;
            const d = Math.hypot(entrance.x - gx, entrance.z - gz);
            if (d < exitD) {
                exitD = d;
                exit = entrance;
            }
        }
        if (!exit) return false;
        this._commitPlan(agent, entry, exit, "detour");
        return true;
    }

    /** Hit and run (doc 03, 10.2): the eel flees into the nearest grate ≤ 30 m and lurks at another exit. */
    retreatIntoVent(agent) {
        if (!this.enabled || agent.inVent || agent.ventLurk || agent.navNode < 0) return false;
        const graph = this.graph;
        this._searchOpts.sizeClass = agent.navClass ?? 0;
        graph.dijkstraBounded(agent.navNode, 30, this._searchOpts, this._search);
        let entry = null;
        let entryD = Infinity;
        for (let i = 0; i < this.entrances.length; i += 1) {
            const entrance = this.entrances[i];
            const d = this._search.dist(entrance.floorNode);
            if (d < entryD) {
                entryD = d;
                entry = entrance;
            }
        }
        if (!entry) return false;
        this._ductSearch(entry.ventNode);
        // the nearest exit by duct that lies ≥ 12 m from the player (else the farthest from him)
        const player = this.m.player;
        let exit = null;
        let exitD = Infinity;
        let far = null;
        let farD = -1;
        for (let i = 0; i < this.entrances.length; i += 1) {
            const entrance = this.entrances[i];
            if (entrance === entry || !this._done[entrance.ventNode]) continue;
            const away = Math.hypot(entrance.x - player.x, entrance.z - player.z);
            const duct = this._dist[entrance.ventNode];
            if (away >= VENT_RUNTIME.eelEscapeDistance && duct < exitD) {
                exitD = duct;
                exit = entrance;
            }
            if (away > farD) {
                farD = away;
                far = entrance;
            }
        }
        exit ??= far;
        if (!exit) return false;
        this._commitPlan(agent, entry, exit, "forced");
        return true;
    }

    _commitPlan(agent, entry, exit, mode) {
        const length = this._chainTo(exit.ventNode);
        const plan = this._planOf(agent, length);
        plan.floorNode = entry.floorNode;
        plan.count = length;
        plan.nodes.set(this._chain.subarray(0, length));
        plan.entry = entry;
        plan.exit = exit;
        plan.forced = mode === "forced";
        plan.mode = mode;
        plan.test = false;
        plan.sub = agent.aiSub;
        agent.ventPlan = plan;
        agent.pathGoal = -2;
        return plan;
    }

    /** After locomotion: starts the climb when the agent reached the entry of its planned duct. */
    tryEnter(agent) {
        const plan = agent.ventPlan;
        if (!plan || agent.inVent) return false;
        const position = agent.group.position;
        const dx = this.graph.x[plan.floorNode] - position.x;
        const dz = this.graph.z[plan.floorNode] - position.z;
        if (dx * dx + dz * dz > VENT_RUNTIME.entryReach * VENT_RUNTIME.entryReach) return false;
        if (this.inVent >= VENT.maxAgents && !plan.forced) {
            agent.ventPlan = null;
            agent.pathGoal = -2;
            return false;
        }
        agent.ventForced = plan.forced && plan.test === true;
        agent.ventPlan = null;
        this.begin(agent, plan.nodes, plan.count, plan.entry, plan.exit);
        return true;
    }

    /** Starts a trip over duct nodes (entry grate … exit grate). */
    begin(agent, nodes, count, entry, exit) {
        const m = this.m;
        const travel = agent.vent ?? (agent.vent = createVentTravel(16));
        beginVentTravel(travel, this.graph, nodes, count, entry.id, exit.id);
        const position = agent.group.position;
        agent.ventFromX = position.x;
        agent.ventFromY = position.y;
        agent.ventFromZ = position.z;
        agent.ventEntry = entry;
        agent.ventExit = exit;
        agent.ventCrawlAt = m.clock + VENT.crawlSoundInterval;
        agent.ventHidden = false;
        if (!agent.inVent) {
            this.inVent += 1;
            if (this.inVent > this.stats.maxInVent) this.stats.maxInVent = this.inVent;
        }
        agent.inVent = true;
        agent.attack = null;
        agent.airborne = false;
        m.paths.cancel(agent.id);
        agent.follower.count = 0;
        agent.pathGoal = -1;
        agent.loco.vx = 0;
        agent.loco.vz = 0;
        agent.vx = 0;
        agent.vz = 0;
        agent.speed = 0;
        if (!agent.legacyStalker && agent.aiSub !== S.VENT) m.brain.setState(agent, m.brainCtx, S.VENT);
        this.stats.trips += 1;
        return travel;
    }

    /** Ends a trip (or a lurk) when the agent dies or is removed. */
    release(agent) {
        if (!agent.inVent) return;
        agent.inVent = false;
        agent.ventHidden = false;
        agent.ventLurk = null;
        if (agent.vent) agent.vent.active = false;
        this.inVent = Math.max(0, this.inVent - 1);
        // a corpse belongs on the floor below, not in the duct
        const exit = agent.ventExit ?? agent.ventEntry;
        if (exit) {
            const drop = this.dropPoint(exit, agent.radius);
            agent.group.position.x = drop.x;
            agent.group.position.z = drop.z;
            agent.group.position.y = bossGroundY(agent.radius, this.m.world.floorY ?? 0);
        }
    }

    /** Free floor point under a grate: the grate itself if free, else its floor node. */
    dropPoint(entrance, radius) {
        const out = this._drop;
        if (this.m._isFreeSpot(entrance.x, entrance.z, radius)) {
            out.x = entrance.x;
            out.z = entrance.z;
        } else {
            out.x = this.graph.x[entrance.floorNode];
            out.z = this.graph.z[entrance.floorNode];
        }
        return out;
    }

    /** The player looks at the grate from ≤ 6 m (90° cone, line of sight). */
    exitWatched(entrance) {
        const m = this.m;
        const player = m.player;
        const dx = entrance.x - player.x;
        const dz = entrance.z - player.z;
        const distance = Math.sqrt(dx * dx + dz * dz);
        if (distance > VENT.watchDistance) return false;
        const elements = m._playerRef?.camera?.matrixWorld?.elements;
        if (elements && distance > 1e-3) {
            const fx = -elements[8];
            const fz = -elements[10];
            const length = Math.sqrt(fx * fx + fz * fz);
            if (length > 1e-6 && (dx * fx + dz * fz) / (distance * length) < Math.cos((VENT.watchConeDeg / 2) * DEG)) return false;
        }
        return m._sightClear(player.x, player.y, player.z, entrance.x, entrance.y - 0.1, entrance.z);
    }

    /**
     * One frame of an agent in a duct (trip or lurk): replaces the locomotion. Returns
     * true while the agent is busy with the vent.
     */
    step(agent, dt) {
        if (agent.ventLurk) return this._lurk(agent);
        const travel = agent.vent;
        if (!travel?.active) return false;
        const m = this.m;
        const graph = this.graph;
        const entry = agent.ventEntry;
        const exit = this.entrances[travel.exit] ?? agent.ventExit;
        const speed = agent.family === "eel" ? VENT_RUNTIME.eelSpeed : VENT.speed;
        let watched = false;
        if (travel.phase === VENT_PHASE.WAIT || (travel.phase === VENT_PHASE.TRAVEL && travel.total - travel.s <= speed * dt * 1.5)) {
            watched = !agent.ventForced && this.exitWatched(exit);
        }
        const wasWaiting = travel.phase === VENT_PHASE.WAIT;
        stepVentTravel(travel, graph, dt, speed, watched);
        if (!wasWaiting && travel.phase === VENT_PHASE.WAIT) this.stats.waits += 1;
        const position = agent.group.position;
        switch (travel.event) {
            case "entered":
                agent.ventHidden = true;
                m.signals.emit("vent_bang", entry.x, entry.z, null, agent.id);
                m._voice(agent, "vent", 0.9, true);
                break;
            case "rattle":
                // the eel slips back into hiding at the exit instead of dropping (hit and run)
                if (agent.family === "eel" && !agent.ventForced && !this._eelWantsOut(agent)) {
                    travel.active = false;
                    this._lurkAt(agent, exit);
                    return true;
                }
                m.world.worldHooks?.vents?.rattle?.(exit.linkId, exit.end ?? "a", VENT.rattleSeconds);
                m._voice(agent, "vent", 1.3, true, false);
                break;
            case "reroute":
                this._reroute(agent, travel);
                break;
            case "exiting": {
                const drop = this.dropPoint(exit, agent.radius);
                agent.ventDropX = drop.x;
                agent.ventDropZ = drop.z;
                agent.ventHidden = false;
                break;
            }
            default:
                break;
        }
        const floorY = bossGroundY(agent.radius, m.world.floorY ?? 0);
        switch (travel.phase) {
            case VENT_PHASE.ENTER: {
                const k = Math.min(1, travel.t / VENT.enterSeconds);
                position.x = lerp(agent.ventFromX, entry.x, k);
                position.z = lerp(agent.ventFromZ, entry.z, k);
                position.y = lerp(agent.ventFromY, entry.y - VENT_RUNTIME.ductDrop, k * k);
                const fx = entry.x - agent.ventFromX;
                const fz = entry.z - agent.ventFromZ;
                if (fx * fx + fz * fz > 0.01) agent.heading = headingTowards(fx, fz);
                break;
            }
            case VENT_PHASE.TRAVEL:
            case VENT_PHASE.WAIT:
            case VENT_PHASE.RATTLE: {
                const px = position.x;
                const pz = position.z;
                position.x = travel.x;
                position.z = travel.z;
                position.y = graph.y[travel.path[Math.min(travel.pathLen - 1, travel.segment + 1)]] || position.y;
                const mx = position.x - px;
                const mz = position.z - pz;
                if (mx * mx + mz * mz > 1e-6) agent.heading = headingTowards(mx, mz);
                if (travel.phase === VENT_PHASE.TRAVEL && m.clock >= agent.ventCrawlAt) {
                    agent.ventCrawlAt = m.clock + VENT.crawlSoundInterval;
                    m._voice(agent, "vent", 0.7, true);
                }
                break;
            }
            case VENT_PHASE.EXIT: {
                const k = Math.min(1, travel.t / VENT.exitSeconds);
                position.x = lerp(exit.x, agent.ventDropX, k);
                position.z = lerp(exit.z, agent.ventDropZ, k);
                position.y = lerp(exit.y - VENT_RUNTIME.ductDrop, floorY, k * k);
                break;
            }
            case VENT_PHASE.DONE:
                this._finish(agent, floorY);
                break;
            default:
                break;
        }
        agent.loco.x = position.x;
        agent.loco.z = position.z;
        agent.loco.heading = agent.heading;
        m._applyHeading(agent);
        return true;
    }

    _finish(agent, floorY) {
        const m = this.m;
        const position = agent.group.position;
        position.x = agent.ventDropX ?? position.x;
        position.z = agent.ventDropZ ?? position.z;
        position.y = floorY;
        agent.inVent = false;
        agent.ventHidden = false;
        agent.ventForced = false;
        agent.ventCooldownUntil = m.clock + VENT_RUNTIME.cooldown;
        this.inVent = Math.max(0, this.inVent - 1);
        this.stats.exits += 1;
        const loco = agent.loco;
        loco.x = position.x;
        loco.z = position.z;
        loco.vx = 0;
        loco.vz = 0;
        loco.blocked = 0;
        agent.pathGoal = -2;
        m._updateNavNode(agent, true);
        // leave VENT now (awareness decides: investigate, chase, calm)
        if (!agent.legacyStalker) m.brain.tick(agent, m.brainCtx, 0);
    }

    /** New exit after waiting ≤ 4 s under a watched grate: the nearest unwatched one by duct. */
    _reroute(agent, travel) {
        const from = travel.path[travel.pathLen - 1];
        const count = this._ductSearch(from);
        let best = null;
        let bestD = Infinity;
        for (let i = 0; i < this.entrances.length; i += 1) {
            const entrance = this.entrances[i];
            if (entrance.ventNode === from || !this._done[entrance.ventNode]) continue;
            const d = this._dist[entrance.ventNode];
            if (d < bestD && !this.exitWatched(entrance)) {
                bestD = d;
                best = entrance;
            }
        }
        if (!best || count === 0) return false;
        const length = this._chainTo(best.ventNode);
        rerouteVentTravel(travel, this.graph, this._chain, length, best.id);
        agent.ventExit = best;
        this.stats.reroutes += 1;
        return true;
    }

    /** Dijkstra over duct edges only from a duct node (≤ 30 duct nodes per sector). Returns the reached count. */
    _ductSearch(source) {
        const graph = this.graph;
        const dist = this._dist;
        const prev = this._prev;
        const done = this._done;
        this.entrances.forEach((entrance) => {
            dist[entrance.ventNode] = Infinity;
            prev[entrance.ventNode] = -1;
            done[entrance.ventNode] = 0;
        });
        dist[source] = 0;
        prev[source] = -1;
        done[source] = 0;
        let reached = 0;
        for (;;) {
            let u = -1;
            let best = Infinity;
            if (!done[source] && dist[source] < best) {
                u = source;
                best = dist[source];
            }
            for (let i = 0; i < this.entrances.length; i += 1) {
                const v = this.entrances[i].ventNode;
                if (!done[v] && dist[v] < best) {
                    u = v;
                    best = dist[v];
                }
            }
            if (u < 0) break;
            done[u] = 1;
            reached += 1;
            for (let k = graph.off[u]; k < graph.off[u + 1]; k += 1) {
                if (graph.ekind[k] !== EDGE_KIND.VENT) continue;
                const v = graph.to[k];
                const d = best + graph.len[k];
                if (d < dist[v]) {
                    dist[v] = d;
                    prev[v] = u;
                }
            }
        }
        return reached;
    }

    /** Duct node chain source → target from the last _ductSearch into this._chain; returns the length. */
    _chainTo(target) {
        let length = 0;
        for (let v = target; v >= 0 && length < this._chain.length; v = this._prev[v]) this._chain[length++] = v;
        this._chain.subarray(0, length).reverse();
        return length;
    }

    /**
     * Test API / debug (doc 03, 18.2): sends the agent to the nearest grate (by walking
     * distance) and through the duct to the nearest other exit at least 6 m of duct away
     * (else the farthest). Returns a summary or null.
     */
    forceRoute(agent) {
        if (!this.enabled || !agent || agent.dead || agent.inVent || agent.ventLurk) return null;
        if (agent.legacyStalker || agent.definition.static || agent.definition.boss || agent.swarm) return null;
        const graph = this.graph;
        if (agent.navNode < 0) return null;
        this._searchOpts.sizeClass = agent.navClass ?? 0;
        graph.dijkstraBounded(agent.navNode, Infinity, this._searchOpts, this._search);
        let entry = null;
        let entryD = Infinity;
        for (let i = 0; i < this.entrances.length; i += 1) {
            const entrance = this.entrances[i];
            const d = this._search.dist(entrance.floorNode);
            if (d < entryD) {
                entryD = d;
                entry = entrance;
            }
        }
        if (!entry) return null;
        this._ductSearch(entry.ventNode);
        let exit = null;
        let exitD = Infinity;
        let far = null;
        let farD = -1;
        for (let i = 0; i < this.entrances.length; i += 1) {
            const entrance = this.entrances[i];
            if (entrance === entry || !this._done[entrance.ventNode]) continue;
            const d = this._dist[entrance.ventNode];
            if (d >= VENT_RUNTIME.forcedMinDuct && d < exitD) {
                exitD = d;
                exit = entrance;
            }
            if (d > farD) {
                farD = d;
                far = entrance;
            }
        }
        if (!exit) {
            exit = far;
            exitD = farD;
        }
        if (!exit) return null;
        const plan = this._commitPlan(agent, entry, exit, "forced");
        plan.test = true;
        return {
            id: agent.id,
            entry: entry.id,
            exit: exit.id,
            entryPoint: { x: entry.x, z: entry.z },
            exitPoint: { x: exit.x, z: exit.z },
            walk: entryD,
            duct: exitD,
        };
    }

    // ------------------------------------------------------------ the eel (doc 03, 10.2)

    /** Planned eels hide behind the grate nearest to their spawn (doc 03, 9.2: AMBUSH vent node). */
    placeLurkers(agents, minStartDistance) {
        if (!this.enabled) return 0;
        const start = this.m.world.playerStart;
        const taken = new Set();
        let placed = 0;
        agents.forEach((agent) => {
            if (agent.family !== "eel" || agent.dead || agent.inVent) return;
            const position = agent.group.position;
            let best = null;
            let bestD = Infinity;
            for (let pass = 0; pass < 2 && !best; pass += 1) {
                for (let i = 0; i < this.entrances.length; i += 1) {
                    const entrance = this.entrances[i];
                    if (pass === 0 && taken.has(entrance.id)) continue;
                    if (start && Math.hypot(entrance.x - start.x, entrance.z - start.z) < minStartDistance) continue;
                    const d = Math.hypot(entrance.x - position.x, entrance.z - position.z);
                    if (d < bestD) {
                        bestD = d;
                        best = entrance;
                    }
                }
            }
            if (!best) return;
            taken.add(best.id);
            if (!agent.inVent) {
                this.inVent += 1;
                if (this.inVent > this.stats.maxInVent) this.stats.maxInVent = this.inVent;
            }
            agent.inVent = true;
            this._lurkAt(agent, best);
            this.m.brain.setState(agent, this.m.brainCtx, S.VENT);
            agent.spawnX = best.x;
            agent.spawnZ = best.z;
            placed += 1;
        });
        return placed;
    }

    _lurkAt(agent, entrance) {
        const position = agent.group.position;
        position.x = entrance.x;
        position.z = entrance.z;
        position.y = entrance.y - VENT_RUNTIME.ductDrop;
        agent.loco.x = position.x;
        agent.loco.z = position.z;
        agent.ventLurk = entrance;
        agent.ventEntry = entrance;
        agent.ventExit = entrance;
        agent.ventHidden = true;
        agent.ventForced = false;
        this.stats.lurking += 1;
    }

    _eelWantsOut(agent) {
        const exit = agent.ventExit;
        const player = this.m.player;
        const near = exit && Math.hypot(player.x - exit.x, player.z - exit.z) <= VENT_RUNTIME.lurkWakeDistance * 2;
        return near || agent.brain?.hunt;
    }

    /** Lurking behind a grate: the player close below (or an alarm) → rattle and drop. */
    _lurk(agent) {
        const m = this.m;
        const entrance = agent.ventLurk;
        const player = m.player;
        const dx = player.x - entrance.x;
        const dz = player.z - entrance.z;
        let wake = false;
        if (!m.brainCtx.grace && m.perceptionEnabled && dx * dx + dz * dz <= VENT_RUNTIME.lurkWakeDistance * VENT_RUNTIME.lurkWakeDistance) {
            const drop = this.dropPoint(entrance, agent.radius);
            if (m._sightClear(drop.x, 1.2, drop.z, player.x, player.y - 0.1, player.z)) {
                wake = true;
                m.debugProvoke(agent); // it saw the player through the grate
            }
        }
        if (!wake && !m.brainCtx.grace && (agent.awareness ?? 0) >= PERCEPTION.alert) wake = true;
        if (!wake) return true;
        agent.ventLurk = null;
        this._one[0] = entrance.ventNode;
        const travel = agent.vent ?? (agent.vent = createVentTravel(16));
        beginVentTravel(travel, this.graph, this._one, 1, entrance.id, entrance.id);
        travel.phase = VENT_PHASE.RATTLE;
        travel.t = 0;
        agent.ventExit = entrance;
        m.world.worldHooks?.vents?.rattle?.(entrance.linkId, entrance.end ?? "a", VENT.rattleSeconds);
        m._voice(agent, "vent", 1.3, true, false);
        return true;
    }

    // ------------------------------------------------------------ reinforcements (doc 03, 9.3)

    /**
     * Reinforcements through the ducts: up to `count` crawlers rattle out of grates ≥ 20 m
     * from the player by graph, ≥ minDistance in a straight line and out of sight, and go
     * investigate `origin`. Returns the number spawned (0 = no grate qualifies), or −1
     * without vents (the caller falls back to floor nodes).
     */
    reinforce(type, count, minDistance, rng, origin) {
        if (!this.enabled) return -1;
        const m = this.m;
        const player = m.player;
        const radius = m._typeRadius(type);
        const candidates = [];
        for (let i = 0; i < this.entrances.length; i += 1) {
            const entrance = this.entrances[i];
            const drop = this.dropPoint(entrance, radius);
            const dx = drop.x - player.x;
            const dz = drop.z - player.z;
            if (dx * dx + dz * dz < minDistance * minDistance) continue;
            const graphDistance = m.pathDistance(drop.x, drop.z, player.x, player.z);
            if (!(graphDistance >= VENT_RUNTIME.reinforcementMinGraph) || !Number.isFinite(graphDistance)) continue;
            if (m._sightClear(drop.x, 1.2, drop.z, player.x, player.y - 0.1, player.z)) continue;
            candidates.push(entrance);
        }
        if (!candidates.length) return 0;
        // deterministic shuffle (sector rng), then round robin over the grates
        for (let i = candidates.length - 1; i > 0; i -= 1) {
            const j = Math.floor(rng.float() * (i + 1));
            const swap = candidates[i];
            candidates[i] = candidates[j];
            candidates[j] = swap;
        }
        const pool = candidates.length;
        let spawned = 0;
        for (let index = 0; index < count; index += 1) {
            const pick = candidates[index % pool];
            const floor = pick.floorNode;
            const agent = m._spawnAt(type, this.graph.x[floor], this.graph.z[floor], { investigate: { x: origin.x, z: origin.z } });
            if (!agent) continue;
            this.arrive(agent, pick, VENT_RUNTIME.reinforcementStagger * Math.floor(index / pool));
            spawned += 1;
        }
        this.stats.reinforcements += spawned;
        return spawned;
    }

    /** A new agent arrives through a grate: hidden in the duct, rattle (after `delay` s), then exit. */
    arrive(agent, entrance, delay = 0) {
        this._one[0] = entrance.ventNode;
        const travel = this.begin(agent, this._one, 1, entrance, entrance);
        travel.phase = VENT_PHASE.RATTLE;
        travel.t = -delay;
        agent.ventHidden = true;
        const position = agent.group.position;
        position.x = entrance.x;
        position.z = entrance.z;
        position.y = entrance.y - VENT_RUNTIME.ductDrop;
        agent.loco.x = position.x;
        agent.loco.z = position.z;
        this.m.world.worldHooks?.vents?.rattle?.(entrance.linkId, entrance.end ?? "a", VENT.rattleSeconds + delay);
        return travel;
    }

    /** getAiStats().vents */
    summary() {
        return {
            entrances: this.entrances.length,
            links: this.m.nav.ventLinks?.length ?? 0,
            inVent: this.inVent,
            ...this.stats,
        };
    }
}
