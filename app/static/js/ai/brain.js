// Brain: hierarchical state machine with an awareness meter (doc 03, 8).
// Each tick: awareness update → observations (sighting, contact alarm) →
// transition table (8.3, top-down, first valid row wins) → state handler →
// Intent for locomotion and animation. Pure module: no three.js, no DOM, no
// allocations per tick (reused scratch objects, valid flags instead of null).
//
// Agent fields read/written (EnemyAgent subset, doc 03 3.2):
//   id, hp, maxHp, dead, family?, pos { x, z } (= group.position at runtime),
//   heading, navNode, sizeClass (index), profile (createBrainProfile), senses,
//   perception (createPerception), memory (createMemory), rng (createRng fork),
//   timers { stun, attack }, attack (null | { id, phase, t }), inVent,
//   squadId, role → aiSub, aiState, awareness, alertTimer, intent, brain.
// ctx: { now, graph, paths?, tactics?, squads?, signals?, budget?, hooks?,
//        player: { x, z, vx, vz, node, room }, grace?, perceptionEnabled? }

import {
    AI_STATE_VALUES,
    AI_STATES,
    AI_SUBSTATES as S,
    BRAIN,
    BRAIN_PROFILE_DEFAULTS,
    BRAIN_PROFILES,
    CALM_SUBSTATES,
    FACE,
    GAIT,
    IDLE_ANIMS,
    MOVE,
    POSTURE,
    PUBLIC_STATE_OF,
    ROLE,
    TACTICS,
    VENT,
} from "./behavior-defaults.js";
import { HEARING, PERCEPTION_DEFAULTS as P } from "./defaults.js";
import { DEG, TWO_PI, headingTowards, nextRandom, wrapAngle } from "./math.js";
import {
    HEAR_RESULT,
    createMemory,
    createPerception,
    createSenses,
    hearEvent,
    markVisited,
    onDamaged as senseDamaged,
    rememberSighting,
    sensePresence,
    setAwarenessFloor,
    updateAwareness,
} from "./senses.js";
import { PLAYER_TARGET, TOKEN_KIND } from "./squad.js";

// ------------------------------------------------------------------ public state

/** aiSub → aiState (only AI_STATES values; stagger/dying keep the previous one). */
export function publicState(sub, previous = AI_STATES.IDLE) {
    const mapped = PUBLIC_STATE_OF[sub];
    if (mapped) return mapped;
    return AI_STATE_VALUES.includes(previous) ? previous : AI_STATES.IDLE;
}

// ------------------------------------------------------------------ intent

/** Intent (doc 03, 8.2) with valid flags instead of null for goal and look. */
export function createIntent() {
    return {
        move: MOVE.NONE,
        goal: { valid: false, x: 0, z: 0 },
        goalNode: -1,
        route: null, // precomputed node route (flank, retreat) or null = ask PathService
        routeLen: 0,
        gait: GAIT.IDLE,
        speedScale: 1,
        faceMode: FACE.VELOCITY,
        look: { valid: false, x: 0, y: 0, z: 0 },
        posture: POSTURE.NORMAL,
        attack: null,
        feint: false,
        scan: 0, // head scan amplitude (rad), 0 = none
        canVent: false,
        idleAnim: "",
        idleAnimSeq: 0, // grows with every new idle animation trigger
        waking: false,
    };
}

export function resetIntent(intent) {
    intent.move = MOVE.NONE;
    intent.goal.valid = false;
    intent.goalNode = -1;
    intent.route = null;
    intent.routeLen = 0;
    intent.gait = GAIT.IDLE;
    intent.speedScale = 1;
    intent.faceMode = FACE.VELOCITY;
    intent.look.valid = false;
    intent.posture = POSTURE.NORMAL;
    intent.attack = null;
    intent.feint = false;
    intent.scan = 0;
    intent.canVent = false;
    intent.idleAnim = "";
    intent.waking = false;
    return intent;
}

// ------------------------------------------------------------------ profile and agent state

/** Brain profile: defaults ← family table (BRAIN_PROFILES) ← overrides. */
export function createBrainProfile(family = null, overrides = null) {
    const base = family && BRAIN_PROFILES[family] ? BRAIN_PROFILES[family] : null;
    return { ...BRAIN_PROFILE_DEFAULTS, ...(base ?? {}), ...(overrides ?? {}) };
}

/** Per-agent brain scratch state. */
export function createBrainState() {
    return {
        stateTime: 0,
        enteredAt: 0,
        legT: 0,
        prevSub: "",
        nextSub: "", // set by setState() before exit() (exit handlers may look at it)
        transitions: 0,
        reenter: false,
        calmMode: "idle",
        homeNode: -1,
        woke: false,
        wakeT: -1,
        // idle
        nextIdleSeconds: 0,
        idleUntil: 0,
        nextIdleAnimAt: 0,
        idleAnim: "",
        idleAnimSeq: 0,
        // patrol / wander
        route: new Int32Array(8),
        routeLen: 0,
        routeIndex: 0,
        routePending: false,
        patrolFailed: false,
        patrolMisses: 0, // legs in a row whose stop was out of reach
        patrolCutVersion: -1, // graph version at which the whole route was out of reach (−1 = not cut)
        patrolAtX: NaN, // where it last arrived at a stop
        patrolAtZ: NaN,
        patrolStop: false,
        stopUntil: 0,
        legVent: false,
        wanderNode: -1,
        wanderRadius: 0, // > 0: radius of a short wander from calm mode idle
        alertPatrolUntil: -Infinity,
        // suspicious
        susX: 0,
        susZ: 0,
        susLookX: 0,
        susLookZ: 0,
        susStimT: -Infinity,
        // investigate
        inv: { valid: false, x: 0, z: 0, node: -1, t: -Infinity, kind: "" },
        lastStimulusT: -Infinity,
        invX: 0, // where the investigator last made headway (it moved investigateProgress m), and when
        invZ: 0,
        invMovedAt: 0,
        // a point given up as out of reach for this body: stimuli around it do not restart the
        // investigation until deadUntil (the searcher walks its round instead of standing there)
        deadX: 0,
        deadZ: 0,
        deadUntil: -Infinity,
        // search
        searchRaw: new Int32Array(TACTICS.searchMax),
        searchPts: new Int32Array(TACTICS.searchMax),
        searchCount: 0,
        searchIndex: 0,
        searchLooking: true,
        searchLookT: 0,
        searchBase: 0,
        searchUntil: 0,
        searchPending: false,
        // chase / engage
        chaseT: -Infinity,
        chaseX: 0,
        chaseZ: 0,
        chaseNode: -1,
        feintAt: 0,
        sprintLeft: 0,
        sprintCooldown: 0,
        // ranged engage: the chosen back-off point and how long the player has stood inside
        // the attack's minimum range (ai/types/common.js)
        backX: 0,
        backZ: 0,
        backUntil: -Infinity,
        backOk: true,
        crowdedT: 0,
        // flank
        flankPath: new Int32Array(32),
        flankLen: 0,
        flankCheckedAt: -Infinity,
        flankPlayerNode: -1,
        flankValid: false,
        // retreat / recover
        retreatedOnce: false,
        berserk: false,
        cooldownScale: 1,
        retreatPath: new Int32Array(32),
        retreatLen: 0,
        retreatNode: -1,
        retreatCheckAt: -Infinity,
        retreatTryAt: -Infinity,
        recoverStimulusRef: -Infinity,
        ambushNode: -1,
        forceRetreat: false, // set by family handlers (hit and run) and the runtime (flame)
        panicUntil: 0, // burning panic (doc 03, 11): the forced retreat ends at this time
        dashUntil: 0, // crawler sprint–freeze (doc 03, 10.1)
        dashFreeze: false,
        fleeCheckAt: -Infinity, // dimmer keeps its distance
        fleeUntil: 0, // dimmer: flees until this time after its flash
        // contact, glimpse, hunt
        wasCombat: false,
        packCallAt: -Infinity,
        glimpse: { valid: false, x: 0, z: 0, t: -Infinity, node: -1 },
        hunt: false,
        // a boss that met the player fights to the end: it never goes calm again (hotfix AI-3)
        fight: false,
    };
}

/**
 * Builds a plain agent with everything the brain needs (tests, C1 EnemyAgent
 * base). opts: { id, x, z, heading, hp, maxHp, radius, sizeClass, family,
 * profile, senses, rng, roomCount, navNode }.
 */
export function createBrainAgent(opts = {}) {
    const hp = opts.hp ?? 100;
    return {
        id: opts.id ?? 0,
        family: opts.family ?? null,
        hp,
        maxHp: opts.maxHp ?? hp,
        radius: opts.radius ?? 0.55,
        sizeClass: opts.sizeClass ?? 0,
        dead: false,
        pos: { x: opts.x ?? 0, z: opts.z ?? 0 },
        heading: opts.heading ?? 0,
        navNode: opts.navNode ?? -1,
        distToNode: 0,
        profile: opts.profile ?? createBrainProfile(opts.family ?? null),
        senses: opts.senses ?? createSenses(),
        perception: createPerception(),
        memory: createMemory(opts.roomCount ?? 0),
        rng: opts.rng,
        timers: { stun: 0, attack: 0 },
        attack: null,
        inVent: false,
        squadId: opts.squadId ?? -1,
        role: ROLE.NONE,
        aiSub: "",
        aiState: AI_STATES.IDLE,
        awareness: 0,
        alertTimer: 0,
        presence: 0, // proximity sense input (0–1), filled by the runtime every frame
        intent: createIntent(),
        brain: createBrainState(),
    };
}

// ------------------------------------------------------------------ helpers

const STIM = { valid: false, x: 0, z: 0, node: -1, t: -Infinity, kind: "" };
const EXACT = { x: 0, z: 0, node: -1 };
const PREDICTED = { x: 0, z: 0 };
const AWARENESS_OPTS = { grace: false, loseSightSeconds: P.loseSightSeconds };
const HEAR_OPTS = { rng: null, graph: null, gainMult: 1, enabled: true, grace: false };
const DAMAGE_OPTS = { enabled: true, grace: false };
const PRESENCE_OPTS = { enabled: true, grace: false, scale: 1, loseSightSeconds: P.loseSightSeconds };
const SEARCH_OPTS = { memory: null, now: 0, dirX: 0, dirZ: 0, radius: TACTICS.searchRadius, max: TACTICS.searchMax, sizeClass: 0, canVent: false };
const TACTIC_OPTS = { sizeClass: 0, canVent: false, presserNode: -1, playerNode: -1, playerRoom: -1, radius: 20 };
const PATROL_OPTS = { radius: BRAIN.patrolRadius, minRooms: BRAIN.patrolRoomsMin, maxRooms: BRAIN.patrolRoomsMax, sizeClass: 0, canVent: false };
const CALM_ORDER = Object.freeze(["patrol", "wander", "idle", "dormant", "ambush"]);

function randRange(rng, min, max) {
    return min + (max - min) * nextRandom(rng);
}

function distTo(agent, x, z) {
    const dx = x - agent.pos.x;
    const dz = z - agent.pos.z;
    return Math.sqrt(dx * dx + dz * dz);
}

function setGoalNode(intent, graph, node) {
    intent.goalNode = node;
    if (node >= 0 && graph) {
        intent.goal.valid = true;
        intent.goal.x = graph.x[node];
        intent.goal.z = graph.z[node];
    }
}

function setGoalPoint(intent, x, z, node = -1) {
    intent.goal.valid = true;
    intent.goal.x = x;
    intent.goal.z = z;
    intent.goalNode = node;
}

function lookAt(intent, x, z, y = 1) {
    intent.look.valid = true;
    intent.look.x = x;
    intent.look.y = y;
    intent.look.z = z;
}

function lookAtPlayer(intent, ctx) {
    const player = ctx.player;
    if (player) lookAt(intent, player.x, player.z, player.y ?? 1.5);
}

/**
 * Size class the agent's routes are planned with: the runtime's navClass (a big body on a
 * station of 2 m doors plans one class down, level-adapter.navSizeClass), else its own.
 * The tactics (wander, patrol, search, retreat, flank) must ask for the same class as the
 * path service, or a ram finds no wander target at all and stands for good (hotfix AI-2).
 */
function planClass(agent) {
    return agent.navClass ?? agent.sizeClass ?? 0;
}

function roomOf(graph, node) {
    return graph && node >= 0 ? graph.room[node] : -1;
}

function budgetDijkstra(ctx) {
    return !ctx.budget || ctx.budget.takeDijkstra();
}

function budgetAstar(ctx) {
    return !ctx.budget || ctx.budget.takeAstar();
}

/** true when the last ray result says "path computed and empty" (NO_PATH). */
function pathUnreachable(agent, ctx) {
    if (agent.brain.legT < 0.5) return false;
    const result = ctx.paths?.get?.(agent.id);
    return result !== null && result !== undefined && result.length === 0;
}

function storePath(brain, key, source, count) {
    let buffer = brain[key];
    if (buffer.length < count) {
        buffer = new Int32Array(Math.max(count, buffer.length * 2));
        brain[key] = buffer;
    }
    for (let i = 0; i < count; i += 1) buffer[i] = source[i];
    return count;
}

/** Senses multipliers of the current state (DORMANT: sight × 0.5, hearing × 0.6). */
export function sightScale(agent) {
    return agent.aiSub === S.DORMANT && agent.brain.wakeT < 0 ? BRAIN.dormantSightScale : 1;
}

export function hearingScale(agent) {
    return agent.aiSub === S.DORMANT && agent.brain.wakeT < 0 ? BRAIN.dormantHearingScale : 1;
}

/** hearingMultOf for Hearing: senses.hearingMult × state scale. */
export function hearingMultiplier(agent) {
    return (agent.senses?.hearingMult ?? 1) * hearingScale(agent);
}

/** Calm mode from the profile weights (deterministic with the agent rng). */
export function pickCalmMode(weights, rng) {
    let total = 0;
    for (let i = 0; i < CALM_ORDER.length; i += 1) total += Math.max(0, weights?.[CALM_ORDER[i]] ?? 0);
    if (total <= 0) return "idle";
    let roll = nextRandom(rng) * total;
    for (let i = 0; i < CALM_ORDER.length; i += 1) {
        const weight = Math.max(0, weights?.[CALM_ORDER[i]] ?? 0);
        if (roll < weight) return CALM_ORDER[i];
        roll -= weight;
    }
    return CALM_ORDER[CALM_ORDER.length - 1];
}

/** Calm (profile) state for the agent's calm mode. */
export function calmState(agent) {
    const b = agent.brain;
    switch (b.calmMode) {
        case "patrol":
            return b.patrolFailed ? S.WANDER : S.PATROL;
        case "wander":
            return S.WANDER;
        case "dormant":
            return b.woke ? S.WANDER : S.DORMANT;
        case "ambush":
            return S.AMBUSH;
        default:
            return S.IDLE;
    }
}

/**
 * Confirmed visual contact right now: the last vision check (a granted ray)
 * saw the player with awareness 1, and it is not stale.
 */
export function seesPlayer(agent, now) {
    const p = agent.perception;
    return (
        p.losClear &&
        p.awareness >= 1 - 1e-6 &&
        p.lastSeenAt >= p.lastVisionAt - 1e-9 &&
        now - p.lastVisionAt <= BRAIN.visionStaleSeconds
    );
}

/** Shared squad target (kept fresh by members that see the player) younger than loseSightSeconds. */
function squadTarget(agent, ctx) {
    if (!ctx.squads || agent.squadId < 0) return null;
    const target = ctx.squads.target(agent.squadId);
    const loseSight = agent.senses?.loseSightSeconds ?? P.loseSightSeconds;
    return target && target.valid && ctx.now - target.t <= loseSight ? target : null;
}

/**
 * Pack hunting: a member that does not see the player adopts the squad's fresh
 * target as its LKP (same as an exact pack call, doc 03 8.6) and stays alert.
 */
function adoptSquadTarget(agent, shared, now) {
    const lkp = agent.memory.lkp;
    if (shared.t <= lkp.t + 1e-9) return false;
    lkp.valid = true;
    lkp.x = shared.x;
    lkp.z = shared.z;
    lkp.t = shared.t;
    lkp.node = shared.node;
    agent.memory.lkpVel.x = 0;
    agent.memory.lkpVel.z = 0;
    agent.perception.lastStimulusAt = now;
    return true;
}

function lostRecently(agent, now) {
    const p = agent.perception;
    const loseSight = agent.senses?.loseSightSeconds ?? P.loseSightSeconds;
    return agent.memory.lkp.valid && now - p.lastSeenAt <= loseSight && !seesPlayer(agent, now);
}

/** Newest stimulus among heard, last seen, damage source and glimpse → out. */
export function newestStimulus(agent, out = STIM) {
    const m = agent.memory;
    const glimpse = agent.brain.glimpse;
    out.valid = false;
    out.t = -Infinity;
    out.node = -1;
    out.kind = "";
    if (m.heard.valid && m.heard.t > out.t) setStim(out, m.heard.x, m.heard.z, m.heard.node, m.heard.t, "heard");
    if (m.lkp.valid && m.lkp.t >= out.t) setStim(out, m.lkp.x, m.lkp.z, m.lkp.node, m.lkp.t, "lkp");
    if (m.damagedFrom.valid && m.lastDamagedAt > out.t) {
        setStim(out, m.damagedFrom.x, m.damagedFrom.z, -1, m.lastDamagedAt, "damage");
    }
    if (glimpse.valid && glimpse.t > out.t) setStim(out, glimpse.x, glimpse.z, glimpse.node, glimpse.t, "glimpse");
    return out;
}

/** The stimulus lies at the spot the agent has just given up as out of reach. */
function deadSpot(agent, stim, now) {
    const b = agent.brain;
    if (!(now < b.deadUntil)) return false;
    const dx = stim.x - b.deadX;
    const dz = stim.z - b.deadZ;
    return dx * dx + dz * dz <= BRAIN.unreachableRadius * BRAIN.unreachableRadius;
}

function setStim(out, x, z, node, t, kind) {
    out.valid = true;
    out.x = x;
    out.z = z;
    out.node = node;
    out.t = t;
    out.kind = kind;
}

function hasNewStimulus(agent, now = Infinity) {
    const stim = newestStimulus(agent);
    if (!stim.valid || !(stim.t > agent.brain.lastStimulusT + 1e-9)) return false;
    const b = agent.brain;
    if (now < b.deadUntil) {
        // more of the same from a spot this body cannot get to (hotfix AI-2)
        const dx = stim.x - b.deadX;
        const dz = stim.z - b.deadZ;
        if (dx * dx + dz * dz <= BRAIN.unreachableRadius * BRAIN.unreachableRadius) return false;
    }
    return true;
}

/**
 * Where the player is expected after losing sight: lkp + lkpVel × 1.5 s, cut where the
 * straight run would hit a wall or a prop (v7 walk grid) → out { x, z }.
 */
function predictLkp(agent, ctx, out) {
    const memory = agent.memory;
    const x = memory.lkp.x + memory.lkpVel.x * BRAIN.chasePredictSeconds;
    const z = memory.lkp.z + memory.lkpVel.z * BRAIN.chasePredictSeconds;
    if (ctx.graph) ctx.graph.walkRay(memory.lkp.x, memory.lkp.z, x, z, out);
    else {
        out.x = x;
        out.z = z;
    }
    return out;
}

/**
 * Investigation point of a stimulus: LKP gets the 1.5 s prediction. On the open floor of the
 * v7 walk grid the point itself is the goal (the runtime walks the last leg around the props);
 * elsewhere it is projected on the nearest graph node.
 */
function resolveStimulus(agent, ctx, stim, out) {
    const graph = ctx.graph;
    let x = stim.x;
    let z = stim.z;
    let node = stim.node;
    if (stim.kind === "lkp") {
        predictLkp(agent, ctx, PREDICTED);
        x = PREDICTED.x;
        z = PREDICTED.z;
        node = -1;
    }
    if (node < 0 && graph) node = graph.nodeAt(x, z);
    if (node >= 0 && graph && stim.kind !== "heard" && !graph.floorAt(x, z)) {
        x = graph.x[node];
        z = graph.z[node];
    }
    out.valid = true;
    out.x = x;
    out.z = z;
    out.node = node;
    out.t = stim.t;
    out.kind = stim.kind;
    return out;
}

function attackKindOf(profile) {
    return profile.attackKind === "ranged" ? TOKEN_KIND.RANGED : TOKEN_KIND.MELEE;
}

function releaseToken(agent, ctx) {
    ctx.squads?.releaseToken(PLAYER_TARGET, agent.id, ctx.now);
}

/** ENGAGE allowed: distance in engageRange (+0.5 m hysteresis while engaged) and a token (bosses / support types need none). */
function canEngage(agent, ctx) {
    const player = ctx.player;
    if (!player) return false;
    const profile = agent.profile;
    const d = distTo(agent, player.x, player.z);
    const slack = agent.aiSub === S.ENGAGE ? BRAIN.engageHysteresis : 0;
    if (d < profile.engageRange[0] - slack || d > profile.engageRange[1] + slack) return false;
    if (profile.boss || profile.attackKind === "none" || !ctx.squads) return true;
    return ctx.squads.requestToken(PLAYER_TARGET, agent.id, attackKindOf(profile), ctx.now);
}

function ambushTriggered(agent, ctx) {
    const player = ctx.player;
    const p = agent.perception;
    if (!player || !p.losClear || ctx.now - p.lastVisionAt > BRAIN.visionStaleSeconds) return false;
    if (distTo(agent, player.x, player.z) > agent.profile.attackRange) return false;
    return canEngage(agent, ctx);
}

/** FLANK route available (cached 2 s per player node); a rejected route demotes to presser. */
function flankAvailable(agent, ctx) {
    const b = agent.brain;
    const player = ctx.player;
    if (!ctx.tactics || !player || agent.navNode < 0 || player.node < 0) return false;
    const fresh = ctx.now - b.flankCheckedAt < BRAIN.flankRecheck && b.flankPlayerNode === player.node;
    if (fresh) return b.flankValid;
    if (!budgetAstar(ctx)) return b.flankValid && b.flankPlayerNode === player.node;
    const presser = ctx.squads?.presserOf?.(agent.squadId) ?? -1;
    TACTIC_OPTS.sizeClass = planClass(agent);
    TACTIC_OPTS.canVent = Boolean(agent.profile.canVent);
    TACTIC_OPTS.presserNode = presser >= 0 && presser !== agent.id && ctx.nodeOfAgent ? ctx.nodeOfAgent(presser) : agent.navNode;
    if (TACTIC_OPTS.presserNode < 0) TACTIC_OPTS.presserNode = agent.navNode;
    const length = ctx.tactics.flankRoute(agent.navNode, player.node, TACTIC_OPTS);
    b.flankCheckedAt = ctx.now;
    b.flankPlayerNode = player.node;
    if (length > 0) {
        b.flankLen = storePath(b, "flankPath", ctx.tactics.flankPath, length);
        b.flankValid = true;
        return true;
    }
    b.flankValid = false;
    b.flankLen = 0;
    agent.role = ROLE.PRESSER;
    ctx.squads?.reportFlankFailed?.(agent.id, ctx.now);
    return false;
}

function becomeBerserk(agent, ctx) {
    const b = agent.brain;
    b.berserk = true;
    b.retreatedOnce = true;
    b.cooldownScale = BRAIN.berserkCooldown;
    ctx.hooks?.onBerserk?.(agent);
}

/** Row 4: below retreatHpRatio, not retreated yet, a target exists. Cornered → berserk instead. */
function wantsRetreat(agent, ctx) {
    const b = agent.brain;
    const profile = agent.profile;
    // A forced retreat (eel hit and run, a flame hit) ignores the HP ratio and the once-rule.
    if (b.forceRetreat && b.panicUntil > 0 && ctx.now >= b.panicUntil) {
        // a burning panic that found no way out in time is dropped
        b.forceRetreat = false;
        b.panicUntil = 0;
    }
    if (!b.forceRetreat) {
        if (!(profile.retreatHpRatio > 0) || b.retreatedOnce || b.berserk) return false;
        if (agent.hp / Math.max(1e-6, agent.maxHp) >= profile.retreatHpRatio) return false;
    }
    const player = ctx.player;
    if (!ctx.tactics || !player || agent.navNode < 0 || player.node < 0) return false;
    if (ctx.now < b.retreatTryAt || !budgetDijkstra(ctx)) return false;
    b.retreatTryAt = ctx.now + 1;
    TACTIC_OPTS.sizeClass = planClass(agent);
    TACTIC_OPTS.canVent = Boolean(profile.canVent);
    TACTIC_OPTS.playerNode = player.node;
    TACTIC_OPTS.playerRoom = player.room ?? roomOf(ctx.graph, player.node);
    TACTIC_OPTS.radius = TACTICS.retreatRadius;
    const result = ctx.tactics.retreatTarget(agent.navNode, TACTIC_OPTS);
    if (result.cornered) {
        b.forceRetreat = false;
        if (b.panicUntil > 0) {
            b.panicUntil = 0; // a cornered panic just keeps fighting, no berserk
            return false;
        }
        if (!b.berserk) becomeBerserk(agent, ctx);
        return false;
    }
    if (result.node < 0) return false;
    b.retreatNode = result.node;
    b.retreatLen = storePath(b, "retreatPath", ctx.tactics.retreatPath, ctx.tactics.retreatLength);
    return true;
}

// ------------------------------------------------------------------ transition table

/**
 * Transition table (doc 03, 8.3), evaluated top-down, first valid row wins.
 * Returns the next substate or null (stay). Sticky states (RETREAT, RECOVER,
 * an attack in progress, waking from DORMANT, INVESTIGATE/SEARCH, AMBUSH) leave
 * through their own tick, lower rows cannot interrupt them.
 */
export function selectTransition(agent, ctx) {
    const b = agent.brain;
    const p = agent.perception;
    const current = agent.aiSub;
    const now = ctx.now;
    // 1–3
    if (agent.dead || agent.hp <= 0) return S.DYING;
    if (current === S.DYING) return null;
    if ((agent.timers?.stun ?? 0) > 0) return S.STAGGER;
    if (agent.inVent) return S.VENT;
    if (current === S.RETREAT || current === S.RECOVER) return null;
    if (current === S.ENGAGE && agent.attack) return null;
    if (current === S.DORMANT) {
        if (b.wakeT < 0) {
            if (p.awareness >= P.suspicious) b.wakeT = 0;
            return null;
        }
        if (b.wakeT < BRAIN.dormantWakeSeconds) return null;
    }
    // 4
    if (wantsRetreat(agent, ctx)) return S.RETREAT;
    // 5
    if (seesPlayer(agent, now)) {
        if (!ctx.grace && canEngage(agent, ctx)) return S.ENGAGE;
        if (agent.role === ROLE.FLANKER && flankAvailable(agent, ctx)) return S.FLANK;
        return S.CHASE;
    }
    if (current === S.AMBUSH && !ctx.grace && ambushTriggered(agent, ctx)) return S.ENGAGE;
    // A boss never gives up the fight it started (hotfix AI-3): out of sight it keeps after
    // the player along the graph (ChaseState) instead of investigating and going calm.
    if (b.fight && !ctx.grace) return S.CHASE;
    // A flank route leaves the line of sight by design: keep going while the squad still knows where the player is.
    if (current === S.FLANK && b.flankValid && b.flankLen >= 2 && (lostRecently(agent, now) || squadTarget(agent, ctx))) {
        return null;
    }
    // 6 (+ pack hunting: a member already chasing keeps the squad's fresh shared target)
    if (lostRecently(agent, now)) return S.CHASE;
    if ((current === S.CHASE || current === S.FLANK) && squadTarget(agent, ctx)) return S.CHASE;
    // Hunt mode (doc 03, 8.9; GAME-3): an ambusher gives up its spot and goes for the
    // ping, otherwise the last enemies of a sector could wait in ambush forever.
    // (AmbushState.exit drops the spot, leaveAmbush.)
    if (current === S.AMBUSH && b.hunt && !agent.static && !ctx.grace && newestStimulus(agent).valid) return S.INVESTIGATE;
    if (current === S.AMBUSH) return null;
    // 7
    if (current === S.SEARCH) {
        if (!hasNewStimulus(agent, now)) return null;
        b.reenter = true;
        return S.INVESTIGATE;
    }
    if (current === S.INVESTIGATE) return null;
    if (p.awareness >= P.alert && newestStimulus(agent).valid && !deadSpot(agent, STIM, now)) return S.INVESTIGATE;
    // 8 (hysteresis: back to calm only below 0.22 and after 2.5 s)
    if (current === S.SUSPICIOUS) {
        if (p.awareness >= BRAIN.suspiciousExit || b.stateTime < BRAIN.suspiciousMinSeconds) return null;
        return calmState(agent);
    }
    if (p.awareness >= P.suspicious) return S.SUSPICIOUS;
    if (current === S.DORMANT) return S.SUSPICIOUS; // woke up without a stimulus left
    // 9
    if (CALM_SUBSTATES.includes(current)) return null;
    return calmState(agent);
}

/**
 * The ambusher leaves for good (hunt mode): no ambush node, and its calm mode becomes
 * "wander", so SEARCH does not send it back to a hiding spot between the hunt pings.
 */
function leaveAmbush(b) {
    b.ambushNode = -1;
    if (b.calmMode === "ambush") b.calmMode = "wander";
}

// ------------------------------------------------------------------ state handlers

function noMove(intent, face = FACE.FIXED) {
    intent.move = MOVE.NONE;
    intent.gait = GAIT.IDLE;
    intent.faceMode = face;
}

function applySprint(agent, intent, dt, distance) {
    const sprint = agent.profile.sprint;
    const b = agent.brain;
    if (!sprint) return;
    b.sprintCooldown = Math.max(0, b.sprintCooldown - dt);
    if (b.sprintLeft > 0) {
        b.sprintLeft -= dt;
        intent.gait = GAIT.SPRINT;
        if (b.sprintLeft <= 0) {
            b.sprintLeft = 0;
            b.sprintCooldown = sprint.cooldown;
        }
    } else if (b.sprintCooldown <= 0 && distance > BRAIN.sprintMinDistance) {
        b.sprintLeft = sprint.maxSeconds;
        intent.gait = GAIT.SPRINT;
    }
}

/**
 * Insect sprint–freeze (doc 03, 10.1, profile.dash = { run: [s, s], stop: [s, s] }):
 * runs for 1.0–1.6 s, then freezes for 0.3–0.6 s with the antennae moving.
 */
function applyDash(agent, intent, ctx) {
    const dash = agent.profile.dash;
    if (!dash) return;
    const b = agent.brain;
    if (ctx.now >= b.dashUntil) {
        b.dashFreeze = !b.dashFreeze;
        const range = b.dashFreeze ? dash.stop : dash.run;
        b.dashUntil = ctx.now + randRange(agent.rng, range[0], range[1]);
    }
    if (b.dashFreeze) {
        intent.speedScale = 0;
        intent.scan = 0.35;
    }
}

const IdleState = {
    enter(agent, ctx) {
        const b = agent.brain;
        const seconds = b.nextIdleSeconds > 0 ? b.nextIdleSeconds : randRange(agent.rng, BRAIN.idleMin, BRAIN.idleMax);
        b.nextIdleSeconds = 0;
        b.idleUntil = ctx.now + seconds;
        // Every 3–7 s while idle; after a walk the first one comes soon (sniff on arrival).
        if (b.nextIdleAnimAt < ctx.now) b.nextIdleAnimAt = ctx.now + randRange(agent.rng, BRAIN.idleAnimFirstMin, BRAIN.idleAnimFirstMax);
    },
    tick(agent, ctx) {
        const b = agent.brain;
        const intent = agent.intent;
        noMove(intent);
        if (ctx.now >= b.nextIdleAnimAt) {
            b.idleAnim = IDLE_ANIMS[Math.min(IDLE_ANIMS.length - 1, Math.floor(nextRandom(agent.rng) * IDLE_ANIMS.length))];
            b.idleAnimSeq += 1;
            b.nextIdleAnimAt = ctx.now + randRange(agent.rng, BRAIN.idleAnimMin, BRAIN.idleAnimMax);
        }
        intent.idleAnim = b.idleAnim;
        if (ctx.now < b.idleUntil) return null;
        const next = calmState(agent);
        if (next === S.IDLE) {
            // Calm mode "idle": now and then a short shuffle around home (not for feeding families).
            const chance = agent.profile.idleWanderChance ?? 0;
            if (chance > 0 && b.homeNode >= 0 && nextRandom(agent.rng) < chance) {
                b.wanderRadius = agent.profile.idleWanderRadius ?? BRAIN.wanderRadius;
                return S.WANDER;
            }
            b.idleUntil = ctx.now + randRange(agent.rng, BRAIN.idleMin, BRAIN.idleMax);
            return null;
        }
        return next;
    },
};

function computePatrolRoute(agent, ctx) {
    const b = agent.brain;
    if (!ctx.tactics || b.homeNode < 0) {
        b.routeLen = 0;
        b.routePending = false;
        b.patrolFailed = true;
        return;
    }
    if (!budgetDijkstra(ctx)) {
        b.routePending = true;
        return;
    }
    PATROL_OPTS.sizeClass = planClass(agent);
    b.routeLen = ctx.tactics.patrolRoute(b.homeNode, agent.rng, PATROL_OPTS, b.route);
    b.routePending = false;
    b.patrolFailed = b.routeLen < 2;
}

function nearestRouteIndex(agent, graph) {
    const b = agent.brain;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < b.routeLen; i += 1) {
        const d = distTo(agent, graph.x[b.route[i]], graph.z[b.route[i]]);
        if (d < bestDist) {
            bestDist = d;
            best = i;
        }
    }
    return best;
}

const PatrolState = {
    enter(agent, ctx) {
        const b = agent.brain;
        if (b.routeLen < 2) computePatrolRoute(agent, ctx);
        if (b.routeLen >= 2 && ctx.graph) b.routeIndex = nearestRouteIndex(agent, ctx.graph);
        b.patrolStop = false;
        b.legVent = false;
        b.legT = 0;
    },
    tick(agent, ctx, dt) {
        const b = agent.brain;
        const intent = agent.intent;
        const graph = ctx.graph;
        if (b.routeLen < 2) {
            if (b.routePending) computePatrolRoute(agent, ctx);
            if (b.routeLen < 2) {
                noMove(intent);
                return b.routePending ? null : S.WANDER;
            }
            b.routeIndex = nearestRouteIndex(agent, graph);
        }
        if (b.patrolCutVersion >= 0) {
            // the route is cut off (see below): idle while the graph stays as it is
            if ((graph.navVersion ?? 0) === b.patrolCutVersion) {
                noMove(intent);
                b.nextIdleSeconds = randRange(agent.rng, BRAIN.idleMin, BRAIN.idleMax);
                return S.IDLE;
            }
            b.patrolCutVersion = -1;
        }
        b.legT += dt;
        if (b.patrolStop) {
            noMove(intent);
            intent.scan = BRAIN.patrolScanDeg * DEG;
            if (ctx.now >= b.stopUntil) {
                b.routeIndex = (b.routeIndex + 1) % b.routeLen;
                b.patrolStop = false;
                b.legT = 0;
                b.legVent = Boolean(agent.profile.canVent) && nextRandom(agent.rng) < BRAIN.patrolVentChance;
            }
            return null;
        }
        const node = b.route[b.routeIndex];
        intent.move = MOVE.PATH;
        setGoalNode(intent, graph, node);
        intent.gait = GAIT.WALK;
        intent.speedScale = ctx.now < b.alertPatrolUntil ? BRAIN.alertPatrolScale : 1;
        intent.canVent = b.legVent;
        if (distTo(agent, graph.x[node], graph.z[node]) <= BRAIN.arrive) {
            b.patrolStop = true;
            // a stop it walked to (not the one it has been standing at all along) clears the misses
            if (!(distTo(agent, b.patrolAtX, b.patrolAtZ) <= 2)) b.patrolMisses = 0;
            b.patrolAtX = agent.pos.x;
            b.patrolAtZ = agent.pos.z;
            b.stopUntil = ctx.now + randRange(agent.rng, BRAIN.patrolStopMin, BRAIN.patrolStopMax);
        } else if (pathUnreachable(agent, ctx)) {
            b.routeIndex = (b.routeIndex + 1) % b.routeLen;
            b.legT = 0;
            b.patrolMisses += 1;
            if (b.patrolMisses >= b.routeLen) {
                // Every stop of the route is out of reach (a door locked behind the patroller: the
                // sealed arena). It used to try them in turn for ever, standing in its walk. It
                // rests until the graph changes (the door unlocks), then the route goes on.
                b.patrolMisses = 0;
                b.patrolCutVersion = graph.navVersion ?? 0;
                noMove(intent);
                b.nextIdleSeconds = randRange(agent.rng, BRAIN.idleMin, BRAIN.idleMax);
                return S.IDLE;
            }
        }
        return null;
    },
};

function pickWanderTarget(agent, ctx) {
    const b = agent.brain;
    if (!ctx.tactics || b.homeNode < 0) {
        b.wanderNode = -1;
        return;
    }
    if (!budgetDijkstra(ctx)) {
        b.wanderNode = -2; // pending
        return;
    }
    TACTIC_OPTS.sizeClass = planClass(agent);
    TACTIC_OPTS.canVent = false;
    TACTIC_OPTS.radius = b.wanderRadius > 0 ? b.wanderRadius : BRAIN.wanderRadius;
    b.wanderNode = ctx.tactics.wanderTarget(b.homeNode, agent.rng, TACTIC_OPTS);
}

const WanderState = {
    enter(agent, ctx) {
        agent.brain.legT = 0;
        pickWanderTarget(agent, ctx);
    },
    exit(agent) {
        agent.brain.wanderRadius = 0; // the short idle shuffle radius lasts one wander
    },
    tick(agent, ctx, dt) {
        const b = agent.brain;
        const intent = agent.intent;
        if (b.wanderNode === -2) pickWanderTarget(agent, ctx);
        if (b.wanderNode === -2) {
            noMove(intent);
            return null;
        }
        b.legT += dt;
        const graph = ctx.graph;
        const node = b.wanderNode;
        if (
            node < 0 ||
            distTo(agent, graph.x[node], graph.z[node]) <= BRAIN.arrive ||
            b.stateTime > BRAIN.wanderTimeout ||
            pathUnreachable(agent, ctx)
        ) {
            b.nextIdleSeconds = randRange(agent.rng, BRAIN.wanderIdleMin, BRAIN.wanderIdleMax);
            noMove(intent);
            return S.IDLE;
        }
        intent.move = MOVE.PATH;
        setGoalNode(intent, graph, node);
        intent.gait = GAIT.WALK;
        intent.speedScale = ctx.now < b.alertPatrolUntil ? BRAIN.alertPatrolScale : 1;
        return null;
    },
};

const DormantState = {
    enter(agent) {
        agent.brain.wakeT = -1;
    },
    tick(agent, ctx, dt) {
        const b = agent.brain;
        const intent = agent.intent;
        noMove(intent);
        intent.posture = POSTURE.COILED;
        if (b.wakeT >= 0) {
            b.wakeT += dt;
            intent.waking = true;
            intent.posture = POSTURE.NORMAL;
        }
        return null;
    },
    exit(agent) {
        agent.brain.woke = true; // disturbed: it does not curl up again
        agent.brain.wakeT = -1;
    },
};

const AmbushState = {
    exit(agent) {
        const b = agent.brain;
        if (b.hunt && b.nextSub === S.INVESTIGATE) leaveAmbush(b);
    },
    tick(agent, ctx) {
        const b = agent.brain;
        const intent = agent.intent;
        const graph = ctx.graph;
        const node = b.ambushNode;
        if (node >= 0 && graph && distTo(agent, graph.x[node], graph.z[node]) > BRAIN.arrive) {
            intent.move = MOVE.PATH;
            setGoalNode(intent, graph, node);
            intent.gait = agent.perception.awareness >= P.alert ? GAIT.RUN : GAIT.WALK;
            return null;
        }
        noMove(intent);
        intent.posture = POSTURE.LOW;
        const stim = newestStimulus(agent);
        if (agent.perception.awareness >= P.suspicious && stim.valid) {
            intent.faceMode = FACE.LOOK;
            lookAt(intent, stim.x, stim.z);
        }
        return null;
    },
};

function aimSuspicious(agent, stim) {
    const b = agent.brain;
    if (!stim.valid) {
        b.susLookX = agent.pos.x + Math.sin(agent.heading) * 3;
        b.susLookZ = agent.pos.z + Math.cos(agent.heading) * 3;
        b.susX = agent.pos.x;
        b.susZ = agent.pos.z;
        b.susStimT = -Infinity;
        return;
    }
    b.susLookX = stim.x;
    b.susLookZ = stim.z;
    b.susStimT = stim.t;
    const d = distTo(agent, stim.x, stim.z);
    const step = Math.max(0, Math.min(BRAIN.suspiciousStep, d - 0.5));
    b.susX = agent.pos.x + (d > 1e-6 ? ((stim.x - agent.pos.x) / d) * step : 0);
    b.susZ = agent.pos.z + (d > 1e-6 ? ((stim.z - agent.pos.z) / d) * step : 0);
}

const SuspiciousState = {
    enter(agent) {
        aimSuspicious(agent, newestStimulus(agent));
    },
    tick(agent) {
        const b = agent.brain;
        const intent = agent.intent;
        const stim = newestStimulus(agent);
        if (stim.valid && stim.t > b.susStimT + 1e-9) aimSuspicious(agent, stim);
        if (distTo(agent, b.susX, b.susZ) > 0.3) {
            intent.move = MOVE.DIRECT;
            setGoalPoint(intent, b.susX, b.susZ);
            intent.gait = GAIT.WALK;
            intent.speedScale = BRAIN.suspiciousSpeedScale;
        } else {
            noMove(intent);
        }
        intent.faceMode = FACE.LOOK;
        lookAt(intent, b.susLookX, b.susLookZ);
        intent.scan = BRAIN.suspiciousScanDeg * DEG;
        return null;
    },
};

const InvestigateState = {
    enter(agent, ctx) {
        const b = agent.brain;
        const stim = newestStimulus(agent);
        if (stim.valid) resolveStimulus(agent, ctx, stim, b.inv);
        else b.inv.valid = false;
        b.lastStimulusT = stim.valid ? stim.t : b.lastStimulusT;
        b.legT = 0;
        b.invX = agent.pos.x;
        b.invZ = agent.pos.z;
        b.invMovedAt = ctx.now;
        const from = b.prevSub;
        if (stim.kind === "heard" && (from === S.SUSPICIOUS || CALM_SUBSTATES.includes(from))) {
            ctx.hooks?.onAlerted?.(agent, "noise");
        }
    },
    tick(agent, ctx, dt) {
        const b = agent.brain;
        const intent = agent.intent;
        const p = agent.perception;
        b.legT += dt;
        const stim = newestStimulus(agent);
        if (stim.valid && stim.t > b.lastStimulusT + 1e-9) {
            const moved = !b.inv.valid || Math.abs(stim.x - b.inv.x) + Math.abs(stim.z - b.inv.z) > 1.5;
            if (moved || stim.t - b.lastStimulusT > 0.5) {
                resolveStimulus(agent, ctx, stim, b.inv);
                b.lastStimulusT = stim.t;
                if (moved) b.invMovedAt = ctx.now;
            }
        }
        if (!b.inv.valid) return S.SEARCH;
        const left = distTo(agent, b.inv.x, b.inv.z);
        if (left <= BRAIN.investigateArrive) return S.SEARCH;
        if (b.stateTime > BRAIN.investigateTimeout || pathUnreachable(agent, ctx)) return S.SEARCH;
        // Standing on the way (the point lies behind a gap too narrow for this body and the
        // agent is as close as it gets, or it is pinned): give the spot up for a while and
        // search around instead of standing in front of it (hotfix AI-2).
        if (distTo(agent, b.invX, b.invZ) > BRAIN.investigateProgress) {
            b.invX = agent.pos.x;
            b.invZ = agent.pos.z;
            b.invMovedAt = ctx.now;
        } else if (ctx.now - b.invMovedAt > BRAIN.investigateStallSeconds) {
            b.deadX = b.inv.x;
            b.deadZ = b.inv.z;
            b.deadUntil = ctx.now + BRAIN.unreachableSeconds;
            return S.SEARCH;
        }
        intent.move = b.inv.node >= 0 ? MOVE.PATH : MOVE.DIRECT;
        setGoalPoint(intent, b.inv.x, b.inv.z, b.inv.node);
        if (p.awareness >= BRAIN.investigateRunAwareness || b.hunt) {
            intent.gait = GAIT.RUN;
        } else {
            intent.gait = GAIT.WALK;
            intent.speedScale = BRAIN.investigateWalkScale;
        }
        intent.faceMode = FACE.VELOCITY;
        lookAt(intent, b.inv.x, b.inv.z);
        intent.canVent = Boolean(agent.profile.canVent);
        return null;
    },
};

function computeSearchPoints(agent, ctx) {
    const b = agent.brain;
    if (!ctx.tactics) {
        b.searchCount = 0;
        b.searchPending = false;
        return;
    }
    if (!budgetDijkstra(ctx)) return;
    const lkpNode = b.inv.valid && b.inv.node >= 0 ? b.inv.node : agent.navNode;
    const fromLkp = b.inv.kind === "lkp";
    SEARCH_OPTS.memory = agent.memory;
    SEARCH_OPTS.now = ctx.now;
    SEARCH_OPTS.dirX = fromLkp ? agent.memory.lkpVel.x : 0;
    SEARCH_OPTS.dirZ = fromLkp ? agent.memory.lkpVel.z : 0;
    SEARCH_OPTS.sizeClass = planClass(agent);
    SEARCH_OPTS.canVent = false;
    const found = ctx.tactics.searchPoints(lkpNode, SEARCH_OPTS, b.searchRaw);
    SEARCH_OPTS.memory = null;
    let count = 0;
    for (let i = 0; i < found; i += 1) {
        const node = b.searchRaw[i];
        if (!ctx.squads || agent.squadId < 0 || ctx.squads.claimSearch(agent.squadId, agent.id, node)) {
            b.searchPts[count++] = node;
        }
    }
    b.searchCount = count;
    b.searchPending = false;
}

/** A node to stroll to while searching with no search point left (≤ 10 m by graph), −1 = none. */
function searchStroll(agent, ctx) {
    if (!ctx.tactics || agent.navNode < 0 || !budgetDijkstra(ctx)) return -1;
    TACTIC_OPTS.sizeClass = planClass(agent);
    TACTIC_OPTS.canVent = false;
    TACTIC_OPTS.radius = BRAIN.searchStrollRadius;
    return ctx.tactics.wanderTarget(agent.navNode, agent.rng, TACTIC_OPTS);
}

function finishSearch(agent, ctx) {
    const b = agent.brain;
    const p = agent.perception;
    setAwarenessFloor(p, P.searchFloor, P.searchFloorSeconds, ctx.now);
    p.awareness = P.searchFloor;
    agent.awareness = p.awareness;
    b.alertPatrolUntil = ctx.now + P.searchFloorSeconds;
    const stim = newestStimulus(agent);
    if (stim.valid) b.lastStimulusT = Math.max(b.lastStimulusT, stim.t);
    return calmState(agent);
}

const SearchState = {
    enter(agent, ctx) {
        const b = agent.brain;
        b.searchUntil = ctx.now + (agent.profile.searchSeconds ?? 0);
        b.searchCount = 0;
        b.searchIndex = 0;
        b.searchLooking = true; // first look around where the stimulus was
        b.searchLookT = 0;
        b.searchBase = agent.heading;
        b.searchPending = true;
        b.legT = 0;
        markVisited(agent.memory, roomOf(ctx.graph, agent.navNode), ctx.now);
        computeSearchPoints(agent, ctx);
    },
    tick(agent, ctx, dt) {
        const b = agent.brain;
        const intent = agent.intent;
        if (b.searchPending) computeSearchPoints(agent, ctx);
        if (ctx.now >= b.searchUntil) return finishSearch(agent, ctx);
        if (b.searchLooking) {
            b.searchLookT += dt;
            noMove(intent, FACE.LOOK);
            const angle = b.searchBase + BRAIN.searchBodyDeg * DEG * Math.sin((TWO_PI * b.searchLookT) / BRAIN.searchLookSeconds);
            lookAt(intent, agent.pos.x + Math.sin(angle) * 3, agent.pos.z + Math.cos(angle) * 3);
            intent.scan = BRAIN.searchHeadDeg * DEG;
            if (b.searchLookT >= BRAIN.searchLookSeconds) {
                markVisited(agent.memory, roomOf(ctx.graph, agent.navNode), ctx.now);
                if (b.searchCount === 0 && !b.searchPending) {
                    // Nothing left for us (squad mates took the points): walk on to a spot
                    // nearby and look there (hotfix AI-2: a searcher keeps moving); without
                    // one, another look around.
                    const stroll = searchStroll(agent, ctx);
                    if (stroll >= 0) {
                        b.searchPts[0] = stroll;
                        b.searchCount = 1;
                        b.searchIndex = 0;
                        b.searchLooking = false;
                        b.legT = 0;
                        return null;
                    }
                    b.searchLookT = 0;
                    b.searchBase = wrapAngle(b.searchBase + Math.PI / 2);
                    return null;
                }
                if (b.searchIndex >= b.searchCount && !b.searchPending) return finishSearch(agent, ctx);
                b.searchLooking = false;
                b.legT = 0;
            }
            return null;
        }
        if (b.searchIndex >= b.searchCount) return b.searchPending ? null : finishSearch(agent, ctx);
        b.legT += dt;
        const graph = ctx.graph;
        const node = b.searchPts[b.searchIndex];
        intent.move = MOVE.PATH;
        setGoalNode(intent, graph, node);
        intent.gait = GAIT.WALK;
        if (distTo(agent, graph.x[node], graph.z[node]) <= BRAIN.arrive || pathUnreachable(agent, ctx) || b.legT > 15) {
            b.searchIndex += 1;
            b.searchLooking = true;
            b.searchLookT = 0;
            b.searchBase = agent.heading;
        }
        return null;
    },
    exit(agent, ctx) {
        ctx.squads?.releaseSearch?.(agent.id);
    },
};

const ChaseState = {
    enter(agent, ctx) {
        agent.brain.feintAt = ctx.now + randRange(agent.rng, BRAIN.feintMin, BRAIN.feintMax);
        agent.brain.chaseT = -Infinity;
    },
    exit(agent, ctx) {
        // A token taken while closing in goes with the agent into ENGAGE, otherwise back to the pool.
        if (agent.brain.nextSub !== S.ENGAGE) releaseToken(agent, ctx);
    },
    tick(agent, ctx, dt) {
        const b = agent.brain;
        const intent = agent.intent;
        const player = ctx.player;
        const profile = agent.profile;
        intent.canVent = Boolean(profile.canVent);
        if (player && seesPlayer(agent, ctx.now)) {
            const d = distTo(agent, player.x, player.z);
            const circling =
                !profile.boss && profile.attackKind !== "none" && d <= profile.engageRange[1] + BRAIN.engageHysteresis;
            // The token decides who closes in: a holder (or a type that needs none) goes for the
            // engage range, the others circle in a surround slot outside it (doc 03, 8.6).
            const token =
                circling &&
                (profile.boss ||
                    !ctx.squads ||
                    ctx.squads.requestToken(PLAYER_TARGET, agent.id, attackKindOf(profile), ctx.now));
            if (token) {
                intent.move = MOVE.DIRECT;
                setGoalPoint(intent, player.x, player.z, player.node ?? -1);
                intent.gait = GAIT.RUN;
                intent.faceMode = FACE.LOOK;
                lookAtPlayer(intent, ctx);
                return null;
            }
            if (circling) {
                // In range without an attack token: circle in a surround slot, feint now and then.
                const slot = ctx.squads?.slotFor?.(agent.id) ?? null;
                if (slot) {
                    setGoalPoint(intent, slot.x, slot.z);
                } else {
                    const radius = profile.attackKind === "ranged" ? TACTICS.slotRadiusRanged : TACTICS.slotRadiusMelee;
                    const angle = headingTowards(agent.pos.x - player.x, agent.pos.z - player.z) + BRAIN.slotFallbackDeg * DEG;
                    setGoalPoint(intent, player.x + Math.sin(angle) * radius, player.z + Math.cos(angle) * radius);
                }
                intent.move = MOVE.SLOT;
                intent.gait = GAIT.STRAFE;
                intent.faceMode = FACE.LOOK;
                lookAtPlayer(intent, ctx);
                if (ctx.now >= b.feintAt) {
                    intent.feint = true;
                    b.feintAt = ctx.now + randRange(agent.rng, BRAIN.feintMin, BRAIN.feintMax);
                }
                return null;
            }
            intent.move = MOVE.FLOW;
            setGoalPoint(intent, player.x, player.z, player.node ?? -1);
            intent.gait = GAIT.RUN;
            applySprint(agent, intent, dt, d);
            applyDash(agent, intent, ctx);
            intent.faceMode = FACE.VELOCITY;
            lookAtPlayer(intent, ctx);
            return null;
        }
        if (b.fight && player) {
            // A boss in its fight tracks the player itself (hotfix AI-3): the flow field to the
            // player's node through every corridor and door its body fits, a straight line
            // when the way is clear; where it cannot follow it waits at the nearest spot.
            intent.move = MOVE.FLOW;
            setGoalPoint(intent, player.x, player.z, player.node ?? -1);
            intent.gait = GAIT.RUN;
            intent.faceMode = FACE.VELOCITY;
            lookAtPlayer(intent, ctx);
            return null;
        }
        // Lost sight (< loseSightSeconds): head for lkp + lkpVel × 1.5 s on the graph, not the
        // real player; a fresher shared squad target (pack hunting) wins over the own sighting.
        const memory = agent.memory;
        const shared = squadTarget(agent, ctx);
        if (shared) adoptSquadTarget(agent, shared, ctx.now);
        if (b.chaseT !== memory.lkp.t) {
            b.chaseT = memory.lkp.t;
            predictLkp(agent, ctx, PREDICTED);
            b.chaseX = PREDICTED.x;
            b.chaseZ = PREDICTED.z;
            b.chaseNode = ctx.graph ? ctx.graph.nodeAt(b.chaseX, b.chaseZ) : -1;
            // off the walk grid (or without one): the graph node stands in for the point
            if (b.chaseNode >= 0 && !ctx.graph.floorAt(b.chaseX, b.chaseZ)) {
                b.chaseX = ctx.graph.x[b.chaseNode];
                b.chaseZ = ctx.graph.z[b.chaseNode];
            }
        }
        intent.move = b.chaseNode >= 0 ? MOVE.PATH : MOVE.DIRECT;
        setGoalPoint(intent, b.chaseX, b.chaseZ, b.chaseNode);
        intent.gait = GAIT.RUN;
        intent.faceMode = FACE.VELOCITY;
        lookAt(intent, b.chaseX, b.chaseZ);
        return null;
    },
};

function attackReady(agent) {
    return !agent.attack && !((agent.timers?.attack ?? 0) > 0);
}

/** Default ENGAGE (types override it in ai/types/<family>.js, step C3). */
const EngageState = {
    tick(agent, ctx) {
        const intent = agent.intent;
        const player = ctx.player;
        const profile = agent.profile;
        intent.faceMode = FACE.LOOK;
        lookAtPlayer(intent, ctx);
        if (!player) {
            noMove(intent, FACE.LOOK);
            return null;
        }
        if (agent.attack) {
            noMove(intent, FACE.LOOK);
            return null;
        }
        const d = distTo(agent, player.x, player.z);
        const facing = Math.abs(wrapAngle(headingTowards(player.x - agent.pos.x, player.z - agent.pos.z) - agent.heading));
        const facingOk = facing <= BRAIN.attackFacingDeg * DEG;
        if (profile.attackKind === "ranged") {
            const keep = profile.keepDistance ?? profile.engageRange;
            if (d < keep[0] - 2 && d > 1e-6) {
                intent.move = MOVE.DIRECT;
                setGoalPoint(intent, agent.pos.x + ((agent.pos.x - player.x) / d) * 2, agent.pos.z + ((agent.pos.z - player.z) / d) * 2);
                intent.gait = GAIT.STRAFE;
            } else if (d > keep[1]) {
                intent.move = MOVE.FLOW;
                setGoalPoint(intent, player.x, player.z, player.node ?? -1);
                intent.gait = GAIT.WALK;
            } else {
                noMove(intent, FACE.LOOK);
            }
            if (attackReady(agent) && facingOk && d <= profile.attackRange && seesPlayer(agent, ctx.now)) {
                intent.attack = profile.attackId;
            }
        } else if (profile.attackKind === "none") {
            noMove(intent, FACE.LOOK);
        } else {
            if (d > profile.attackRange * 0.85) {
                intent.move = MOVE.DIRECT;
                setGoalPoint(intent, player.x, player.z, player.node ?? -1);
                intent.gait = GAIT.RUN;
            } else {
                noMove(intent, FACE.LOOK);
            }
            if (attackReady(agent) && facingOk && d <= profile.attackRange) intent.attack = profile.attackId;
        }
        intent.faceMode = FACE.LOOK;
        return null;
    },
    exit(agent, ctx) {
        releaseToken(agent, ctx);
    },
};

const FlankState = {
    tick(agent, ctx, dt) {
        const b = agent.brain;
        const intent = agent.intent;
        const player = ctx.player;
        if (b.flankLen < 2 || !player) return S.CHASE;
        const graph = ctx.graph;
        const end = b.flankPath[b.flankLen - 1];
        if (graph && distTo(agent, graph.x[end], graph.z[end]) <= BRAIN.arrive) return S.CHASE; // route done
        // Goal: the player when seen, else the squad's shared target, else the last sighting.
        const shared = squadTarget(agent, ctx);
        if (shared && !seesPlayer(agent, ctx.now)) adoptSquadTarget(agent, shared, ctx.now);
        let gx = agent.memory.lkp.x;
        let gz = agent.memory.lkp.z;
        let gnode = agent.memory.lkp.node;
        if (seesPlayer(agent, ctx.now)) {
            gx = player.x;
            gz = player.z;
            gnode = player.node ?? -1;
        }
        intent.move = MOVE.PATH;
        intent.route = b.flankPath;
        intent.routeLen = b.flankLen;
        setGoalPoint(intent, gx, gz, gnode);
        intent.gait = GAIT.RUN;
        applySprint(agent, intent, dt, distTo(agent, gx, gz));
        intent.faceMode = FACE.VELOCITY; // the head follows the route, the flanker stays silent
        intent.canVent = Boolean(agent.profile.canVent);
        return null;
    },
};

const RetreatState = {
    enter(agent, ctx) {
        const b = agent.brain;
        // a burning panic is a short flight, not the one HP retreat of the profile
        if (!(b.panicUntil > ctx.now)) b.retreatedOnce = true;
        b.forceRetreat = false;
        ctx.hooks?.onRetreat?.(agent);
        b.retreatCheckAt = ctx.now + BRAIN.retreatRecheck;
        releaseToken(agent, ctx);
    },
    tick(agent, ctx) {
        const b = agent.brain;
        const intent = agent.intent;
        const graph = ctx.graph;
        const node = b.retreatNode;
        const arrived = node < 0 || !graph || distTo(agent, graph.x[node], graph.z[node]) <= BRAIN.retreatArrive;
        if (b.panicUntil > 0 && (arrived || ctx.now >= b.panicUntil)) {
            // the panic is over: back into the fight (no recovery, no regeneration)
            b.panicUntil = 0;
            return S.CHASE;
        }
        if (arrived) return S.RECOVER;
        const player = ctx.player;
        if (ctx.now >= b.retreatCheckAt && ctx.tactics && player && player.node >= 0 && agent.navNode >= 0) {
            b.retreatCheckAt = ctx.now + BRAIN.retreatRecheck;
            // The player caught up: look for a new way out, or turn and fight.
            const caughtUp = distTo(agent, player.x, player.z) < TACTICS.retreatNearPlayer + 3;
            if (caughtUp && budgetDijkstra(ctx)) {
                TACTIC_OPTS.sizeClass = planClass(agent);
                TACTIC_OPTS.canVent = Boolean(agent.profile.canVent);
                TACTIC_OPTS.playerNode = player.node;
                TACTIC_OPTS.playerRoom = player.room ?? roomOf(graph, player.node);
                TACTIC_OPTS.radius = TACTICS.retreatRadius;
                const result = ctx.tactics.retreatTarget(agent.navNode, TACTIC_OPTS);
                if (result.cornered || result.node < 0) {
                    if (b.panicUntil > 0) b.panicUntil = 0;
                    else becomeBerserk(agent, ctx);
                    return S.CHASE;
                }
                b.retreatNode = result.node;
                b.retreatLen = storePath(b, "retreatPath", ctx.tactics.retreatPath, ctx.tactics.retreatLength);
            }
        }
        intent.move = MOVE.PATH;
        intent.route = b.retreatPath;
        intent.routeLen = b.retreatLen;
        setGoalNode(intent, graph, b.retreatNode);
        intent.gait = GAIT.RUN;
        intent.faceMode = FACE.VELOCITY;
        intent.canVent = Boolean(agent.profile.canVent);
        return null;
    },
};

const RecoverState = {
    enter(agent) {
        agent.brain.recoverStimulusRef = agent.perception.lastStimulusAt;
    },
    tick(agent, ctx, dt) {
        const b = agent.brain;
        const intent = agent.intent;
        const profile = agent.profile;
        const cap = (profile.regenCapRatio ?? 0) * agent.maxHp;
        const regenerating = profile.regenPerSec > 0 && agent.hp < cap;
        if (regenerating) agent.hp = Math.min(cap, agent.hp + profile.regenPerSec * dt);
        noMove(intent);
        intent.posture = POSTURE.LOW;
        const p = agent.perception;
        const alerted = p.lastStimulusAt > b.recoverStimulusRef + 1e-9 && p.awareness >= BRAIN.recoverExitAwareness;
        const healed = profile.regenPerSec > 0 && agent.hp >= cap - 1e-9;
        if (!alerted && !healed && b.stateTime < BRAIN.recoverMaxSeconds) return null;
        b.ambushNode = agent.navNode;
        if (ctx.tactics && agent.navNode >= 0 && budgetDijkstra(ctx)) {
            TACTIC_OPTS.sizeClass = planClass(agent);
            TACTIC_OPTS.canVent = false;
            TACTIC_OPTS.radius = TACTICS.ambushRadius;
            const spot = ctx.tactics.ambushSpot(agent.navNode, TACTIC_OPTS);
            if (spot >= 0) b.ambushNode = spot;
        }
        return S.AMBUSH;
    },
};

const StaggerState = {
    enter(agent, ctx) {
        if (agent.attack && agent.attack.phase === "windup") {
            agent.attack = null; // a stagger interrupts the wind-up (doc 03, 11)
            ctx.hooks?.onAttackInterrupted?.(agent);
        }
        releaseToken(agent, ctx);
    },
    tick(agent) {
        noMove(agent.intent);
        return null;
    },
};

const VentState = {
    tick(agent) {
        const intent = agent.intent;
        intent.move = MOVE.VENT;
        intent.gait = GAIT.RUN;
        intent.faceMode = FACE.VELOCITY;
        return null;
    },
};

const DyingState = {
    enter(agent, ctx) {
        releaseToken(agent, ctx);
        ctx.squads?.releaseSearch?.(agent.id);
    },
    tick(agent) {
        noMove(agent.intent);
        return null;
    },
};

/** Default handlers per substate: { enter?(agent, ctx), tick(agent, ctx, dt) → substate | null, exit?(agent, ctx) }. */
export const DEFAULT_HANDLERS = Object.freeze({
    [S.DORMANT]: DormantState,
    [S.IDLE]: IdleState,
    [S.PATROL]: PatrolState,
    [S.WANDER]: WanderState,
    [S.AMBUSH]: AmbushState,
    [S.SUSPICIOUS]: SuspiciousState,
    [S.INVESTIGATE]: InvestigateState,
    [S.SEARCH]: SearchState,
    [S.CHASE]: ChaseState,
    [S.ENGAGE]: EngageState,
    [S.FLANK]: FlankState,
    [S.RETREAT]: RetreatState,
    [S.RECOVER]: RecoverState,
    [S.VENT]: VentState,
    [S.STAGGER]: StaggerState,
    [S.DYING]: DyingState,
});

/** Small intent helpers shared with the family handlers (ai/types/*.js). */
export const BRAIN_HELPERS = Object.freeze({
    noMove,
    setGoalPoint,
    setGoalNode,
    lookAt,
    lookAtPlayer,
    distTo,
    randRange,
    releaseToken,
    attackReady,
    storePath,
    budgetDijkstra,
    newestStimulus,
    calmState,
    seesPlayer,
});

// ------------------------------------------------------------------ brain

export class Brain {
    constructor() {
        this.handlers = { ...DEFAULT_HANDLERS };
        this.families = new Map();
    }

    /**
     * Family overrides (ai/types/<family>.js): handlers keyed by substate name, e.g.
     * { engage (every family, C3), ambush?, retreat?, chase?, investigate? … }.
     */
    registerFamily(family, overrides) {
        this.families.set(family, overrides);
    }

    handler(agent, sub) {
        const family = agent.family ? this.families.get(agent.family) : undefined;
        return family?.[sub] ?? this.handlers[sub];
    }

    /**
     * Spawn: calm mode from profile.calm weights (agent rng), home node, initial
     * state. opts (SpawnOpts, doc 03 3.1): { state, calmMode, homeNode, squadId,
     * awareness, investigate: { x, z } }.
     */
    init(agent, ctx, opts = null) {
        const b = agent.brain;
        b.homeNode = opts?.homeNode ?? agent.navNode;
        b.calmMode = opts?.calmMode ?? pickCalmMode(agent.profile.calm, agent.rng);
        if (opts?.squadId !== undefined) agent.squadId = opts.squadId;
        const p = agent.perception;
        if (opts?.awareness !== undefined) p.awareness = opts.awareness;
        let initial = opts?.state ?? calmState(agent);
        if (opts?.investigate) {
            const heard = agent.memory.heard;
            heard.valid = true;
            heard.x = opts.investigate.x;
            heard.z = opts.investigate.z;
            heard.kind = "noise";
            heard.t = ctx.now;
            heard.node = ctx.graph ? ctx.graph.nodeAt(heard.x, heard.z) : -1;
            p.awareness = Math.max(p.awareness, P.alert + 0.05);
            p.lastStimulusAt = ctx.now;
            initial = S.INVESTIGATE;
        }
        agent.awareness = p.awareness;
        agent.aiSub = "";
        this.setState(agent, ctx, initial);
        return agent.aiSub;
    }

    /** Changes the substate (exit → enter), updates aiState. */
    setState(agent, ctx, next) {
        const b = agent.brain;
        const current = agent.aiSub;
        b.nextSub = next;
        if (current) this.handler(agent, current)?.exit?.(agent, ctx);
        b.prevSub = current;
        agent.aiSub = next;
        b.stateTime = 0;
        b.enteredAt = ctx.now;
        b.legT = 0;
        b.transitions += 1;
        this.handler(agent, next)?.enter?.(agent, ctx);
        agent.aiState = publicState(next, agent.aiState);
        ctx.hooks?.onStateChange?.(agent, current, next);
    }

    /** One brain tick (dt = time since this agent's previous tick). Returns aiSub. */
    tick(agent, ctx, dt) {
        const b = agent.brain;
        const p = agent.perception;
        b.stateTime += dt;
        AWARENESS_OPTS.grace = Boolean(ctx.grace);
        AWARENESS_OPTS.loseSightSeconds = agent.senses?.loseSightSeconds ?? P.loseSightSeconds;
        if (agent.aiSub !== S.DYING && agent.presence > 0 && ctx.player) {
            // proximity sense (hotfix AI-2): the runtime fills agent.presence (0–1) every frame
            PRESENCE_OPTS.enabled = ctx.perceptionEnabled !== false;
            PRESENCE_OPTS.grace = Boolean(ctx.grace);
            PRESENCE_OPTS.scale = hearingScale(agent);
            PRESENCE_OPTS.loseSightSeconds = AWARENESS_OPTS.loseSightSeconds;
            sensePresence(p, agent.memory, agent.presence, dt, ctx.now, ctx.player.x, ctx.player.z, ctx.player.node ?? -1, PRESENCE_OPTS);
        }
        if (agent.aiSub !== S.DYING) updateAwareness(p, dt, ctx.now, AWARENESS_OPTS);
        // a boss in its fight stays one glimpse from full awareness
        if (b.fight && !ctx.grace && p.awareness < HEARING.awarenessCap) p.awareness = HEARING.awarenessCap;
        agent.awareness = p.awareness;
        this._observe(agent, ctx);

        const next = selectTransition(agent, ctx);
        if (next !== null && (next !== agent.aiSub || b.reenter)) this.setState(agent, ctx, next);
        b.reenter = false;
        for (let i = 0; i < BRAIN.maxTransitionsPerTick; i += 1) {
            resetIntent(agent.intent);
            const result = this.handler(agent, agent.aiSub)?.tick?.(agent, ctx, dt) ?? null;
            if (result === null || result === agent.aiSub) break;
            this.setState(agent, ctx, result);
        }
        this._finalize(agent, ctx);
        return agent.aiSub;
    }

    _observe(agent, ctx) {
        const b = agent.brain;
        const p = agent.perception;
        const player = ctx.player;
        const now = ctx.now;
        if (player && seesPlayer(agent, now)) {
            rememberSighting(agent.memory, player.x, player.z, player.vx ?? 0, player.vz ?? 0, player.node ?? -1, now);
            if (ctx.squads && agent.squadId >= 0) ctx.squads.shareTarget(agent.squadId, player.x, player.z, player.node ?? -1, now);
        }
        if (player && p.losClear && p.lastVisibility > 0 && now - p.lastVisionAt <= BRAIN.visionStaleSeconds) {
            const glimpse = b.glimpse;
            glimpse.valid = true;
            glimpse.x = player.x;
            glimpse.z = player.z;
            glimpse.t = p.lastVisionAt;
            glimpse.node = player.node ?? -1;
        }
        const combat = p.inCombat && !ctx.grace;
        if (combat && !b.wasCombat) this._onContact(agent, ctx);
        b.wasCombat = combat;
        // A boss that met the player (saw it, or its pack did) fights to the end (hotfix AI-3).
        if (agent.profile.boss && !b.fight && !ctx.grace && (combat || squadTarget(agent, ctx) !== null)) b.fight = true;
    }

    /** Entering COMBAT: share the target with the squad, pack call with the exact position (doc 03, 8.6). */
    _onContact(agent, ctx) {
        const b = agent.brain;
        const player = ctx.player;
        if (!player) return;
        if (ctx.squads && agent.squadId >= 0) ctx.squads.shareTarget(agent.squadId, player.x, player.z, player.node ?? -1, ctx.now);
        if (
            agent.profile.packCall &&
            agent.role !== ROLE.FLANKER &&
            ctx.signals &&
            ctx.now - b.packCallAt >= BRAIN.packCallCooldown
        ) {
            EXACT.x = player.x;
            EXACT.z = player.z;
            EXACT.node = player.node ?? -1;
            ctx.signals.emit("pack_call", agent.pos.x, agent.pos.z, null, agent.id, EXACT, null);
            b.packCallAt = ctx.now;
        }
        ctx.hooks?.onAlerted?.(agent, "sight");
    }

    _finalize(agent, ctx) {
        const b = agent.brain;
        const intent = agent.intent;
        if (ctx.grace) intent.attack = null;
        if (b.berserk) intent.speedScale *= BRAIN.berserkSpeed;
        intent.idleAnimSeq = b.idleAnimSeq;
        agent.aiState = publicState(agent.aiSub, agent.aiState);
        if (agent.aiSub === S.INVESTIGATE) agent.alertTimer = Math.max(0, BRAIN.investigateTimeout - b.stateTime);
        else if (agent.aiSub === S.SEARCH) agent.alertTimer = Math.max(0, b.searchUntil - ctx.now);
        else agent.alertTimer = 0;
    }

    /**
     * Hearing callback (Hearing.update onHear). Pack calls carry the exact
     * position only for members of the caller's squad (they also get awareness
     * 0.95); strangers hear a cry with a position error. Scavengers × 2.5 for
     * 'death'. A global alarm (self-destruct) switches on hunt mode.
     */
    onHeard(agent, intensity, record, ctx) {
        if (agent.dead) return HEAR_RESULT.NONE;
        const profile = agent.profile;
        let stripped = false;
        if (record.isSignal && record.hasExact && record.kind === "pack_call") {
            const sameSquad = ctx.squads && agent.squadId >= 0 && ctx.squads.squadOf(record.sourceId) === agent.squadId;
            if (!sameSquad) {
                record.hasExact = false;
                stripped = true;
            }
        }
        HEAR_OPTS.rng = agent.rng;
        HEAR_OPTS.graph = ctx.graph ?? null;
        HEAR_OPTS.gainMult = profile.scavenger && record.kind === "death" ? HEARING.scavengerDeathGain : 1;
        HEAR_OPTS.enabled = ctx.perceptionEnabled !== false;
        HEAR_OPTS.grace = Boolean(ctx.grace);
        const result = hearEvent(agent.perception, agent.memory, intensity, record, ctx.now, HEAR_OPTS);
        HEAR_OPTS.rng = null;
        HEAR_OPTS.graph = null;
        if (stripped) record.hasExact = true;
        const p = agent.perception;
        if (result === HEAR_RESULT.ALERT && record.kind === "pack_call" && !ctx.grace) {
            p.awareness = Math.max(p.awareness, BRAIN.squadAlertAwareness);
        }
        if (result === HEAR_RESULT.GLOBAL_ALARM) agent.brain.hunt = true;
        agent.awareness = p.awareness;
        return result;
    }

    /** Hit by the player (awareness ≥ 0.9, damage source with 2 m error). */
    onDamaged(agent, fromX, fromZ, ctx) {
        if (agent.dead) return;
        DAMAGE_OPTS.enabled = ctx.perceptionEnabled !== false;
        DAMAGE_OPTS.grace = Boolean(ctx.grace);
        senseDamaged(agent.perception, agent.memory, fromX, fromZ, ctx.now, agent.rng, DAMAGE_OPTS);
        agent.awareness = agent.perception.awareness;
        // shooting a boss starts its fight wherever it stands (hotfix AI-3)
        if (agent.profile.boss && DAMAGE_OPTS.enabled && !DAMAGE_OPTS.grace) agent.brain.fight = true;
    }

    /**
     * Hunt mode ping (doc 03, 8.9, called by the director every 10 s): heard =
     * player position with an 8 m error on the graph, awareness ≥ 0.9, run.
     */
    huntPing(agent, ctx) {
        const player = ctx.player;
        if (!player || agent.dead) return false;
        const angle = nextRandom(agent.rng) * TWO_PI;
        const magnitude = BRAIN.huntError * Math.sqrt(nextRandom(agent.rng));
        let x = player.x + Math.sin(angle) * magnitude;
        let z = player.z + Math.cos(angle) * magnitude;
        const node = ctx.graph ? ctx.graph.nodeAt(x, z) : -1;
        if (node >= 0) {
            x = ctx.graph.x[node];
            z = ctx.graph.z[node];
        }
        const heard = agent.memory.heard;
        heard.valid = true;
        heard.x = x;
        heard.z = z;
        heard.kind = "hunt";
        heard.t = ctx.now;
        heard.node = node;
        agent.memory.lastHeardAt = ctx.now;
        const p = agent.perception;
        p.awareness = Math.max(p.awareness, BRAIN.huntAwareness);
        p.lastStimulusAt = ctx.now;
        agent.awareness = p.awareness;
        agent.brain.hunt = true;
        return true;
    }
}

// ------------------------------------------------------------------ vent travel (doc 03, 8.8)

export const VENT_PHASE = Object.freeze({
    ENTER: "enter",
    TRAVEL: "travel",
    WAIT: "wait",
    RATTLE: "rattle",
    EXIT: "exit",
    DONE: "done",
});

/** Vent travel state; event = what happened in the last step ('' | 'entered' | 'rattle' | 'exiting' | 'done' | 'reroute'). */
export function createVentTravel(capacity = 16) {
    return {
        active: false,
        entry: -1,
        exit: -1,
        path: new Int32Array(capacity),
        pathLen: 0,
        s: 0,
        total: 0,
        phase: VENT_PHASE.DONE,
        t: 0,
        x: 0,
        z: 0,
        segment: 0,
        event: "",
    };
}

function ventPathLength(travel, graph) {
    let total = 0;
    for (let i = 1; i < travel.pathLen; i += 1) {
        const a = travel.path[i - 1];
        const c = travel.path[i];
        const dx = graph.x[c] - graph.x[a];
        const dz = graph.z[c] - graph.z[a];
        total += Math.sqrt(dx * dx + dz * dz);
    }
    return total;
}

/** Starts a vent trip over `nodes` (floor node at the entry grate → … → exit floor node). */
export function beginVentTravel(travel, graph, nodes, count, entry = -1, exit = -1) {
    if (travel.path.length < count) travel.path = new Int32Array(count);
    for (let i = 0; i < count; i += 1) travel.path[i] = nodes[i];
    travel.pathLen = count;
    travel.entry = entry;
    travel.exit = exit;
    travel.total = ventPathLength(travel, graph);
    travel.s = 0;
    travel.segment = 0;
    travel.t = 0;
    travel.phase = VENT_PHASE.ENTER;
    travel.active = true;
    travel.event = "";
    travel.x = count > 0 ? graph.x[nodes[0]] : 0;
    travel.z = count > 0 ? graph.z[nodes[0]] : 0;
    return travel;
}

/** New exit after waiting too long: continues from the current point over `nodes`. */
export function rerouteVentTravel(travel, graph, nodes, count, exit = -1) {
    const x = travel.x;
    const z = travel.z;
    beginVentTravel(travel, graph, nodes, count, travel.entry, exit);
    travel.phase = VENT_PHASE.TRAVEL;
    travel.x = x;
    travel.z = z;
    return travel;
}

function placeOnVentPath(travel, graph) {
    let remaining = travel.s;
    for (let i = 1; i < travel.pathLen; i += 1) {
        const a = travel.path[i - 1];
        const c = travel.path[i];
        const dx = graph.x[c] - graph.x[a];
        const dz = graph.z[c] - graph.z[a];
        const length = Math.sqrt(dx * dx + dz * dz);
        if (remaining <= length || i === travel.pathLen - 1) {
            const t = length > 1e-9 ? Math.min(1, remaining / length) : 1;
            travel.x = graph.x[a] + dx * t;
            travel.z = graph.z[a] + dz * t;
            travel.segment = i - 1;
            return;
        }
        remaining -= length;
    }
}

/**
 * Advances a vent trip: enter 0.7 s → travel at `speed` (continuous, no
 * teleport) → wait while the exit is watched (≤ 4 s, then event 'reroute') →
 * rattle 1 s → exit 0.7 s → done. Returns the phase; travel.event tells the
 * runtime what to do (inVent, visibility, vent_bang, grate rattle).
 */
export function stepVentTravel(travel, graph, dt, speed = VENT.speed, exitWatched = false) {
    travel.event = "";
    if (!travel.active) return travel.phase;
    travel.t += dt;
    switch (travel.phase) {
        case VENT_PHASE.ENTER:
            if (travel.t >= VENT.enterSeconds) {
                travel.phase = VENT_PHASE.TRAVEL;
                travel.t = 0;
                travel.event = "entered";
            }
            break;
        case VENT_PHASE.TRAVEL:
            travel.s = Math.min(travel.total, travel.s + speed * dt);
            placeOnVentPath(travel, graph);
            if (travel.s >= travel.total - 1e-9) {
                travel.phase = exitWatched ? VENT_PHASE.WAIT : VENT_PHASE.RATTLE;
                travel.t = 0;
                if (!exitWatched) travel.event = "rattle";
            }
            break;
        case VENT_PHASE.WAIT:
            if (!exitWatched) {
                travel.phase = VENT_PHASE.RATTLE;
                travel.t = 0;
                travel.event = "rattle";
            } else if (travel.t >= VENT.maxWaitSeconds) {
                travel.t = 0;
                travel.event = "reroute";
            }
            break;
        case VENT_PHASE.RATTLE:
            if (travel.t >= VENT.rattleSeconds) {
                travel.phase = VENT_PHASE.EXIT;
                travel.t = 0;
                travel.event = "exiting";
            }
            break;
        case VENT_PHASE.EXIT:
            if (travel.t >= VENT.exitSeconds) {
                travel.phase = VENT_PHASE.DONE;
                travel.active = false;
                travel.t = 0;
                travel.event = "done";
            }
            break;
        default:
            break;
    }
    return travel.phase;
}
