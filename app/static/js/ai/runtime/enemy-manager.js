// [C] AI v7 runtime (doc 03, 3–4 and 19 step C1): EnemyManager implementing
// EnemyManagerLike (doc 05, 4.7) on top of the pure ai/ modules. Navigation from
// ai/level-adapter.js (WorldData v7), hearing over the NoiseBus along the
// graph, vision with 2.5D rays from a per-frame budget, the HFSM brain, squads and
// tokens, path service with flow fields, kinematic steering with world.collision,
// population and pacing directors.
//
// C2: procedural SkinnedMesh rigs (ai/models, head on +Z) with IK legs and gait,
// shared material sets (hit/burnt/charged are material swaps), hit spheres with armour
// and weak points, hit reactions and stagger, ragdoll-lite corpses, acid without lights.
// C3: telegraphed attacks per family (ai/types, ai/attacks.js, ./combat.js) with the 12.1
// balance (combatDefinition), the five new types (shrieker, swarm, ram, dimmer, eel), the
// v7 population (LEVEL_THREATS_V7), enemy voices (audio.enemyVoice). The ceiling stalker
// keeps the legacy ceiling cycle (warning → jump → ground → return); on the floor it
// slashes with a windup (combat.stalkerGround).
// C4: the v7 world (doc 03, 2 and 8.8–9.3): ducts (./vents.js: trips, lurking eels,
// reinforcements from the grates), runtime door states (locked doors close graph edges,
// closed leaves cost sound and block sight), per-room ceilings (stalkers, rigs, spit arcs),
// the generator's patrol routes, room visibility for the animation LOD.
import * as THREE from "three";
import {
    AI_STATES,
    AI_SUBSTATES,
    CEILING_Y,
    ELITE_MULTIPLIERS,
    ENEMY_TYPES,
    FEATURES,
    MAX_ENEMIES_PER_SECTOR,
    NOISE,
    PERCEPTION,
    SPAWN_GRACE_SECONDS,
    SPAWN_SAFE_RADIUS,
    VISUALS,
} from "../../config.js";
import { gameplayColliders, isInsideAnyCollider } from "../../collision.js";
import { EVENTS } from "../../core/events.js";
import { createRng } from "../../core/rng.js";
import { BOSS_GROUPS, LEVEL_THREATS_V7 } from "../../config/level-threats.js";
import { EnemyManager as LegacyEnemyManager } from "../../enemies.js";
import { effectMaterial } from "../../render/materials.js";
import { createGlowSprite, createParticleBurst, disposeObject3D, getVisuals } from "../../visual-utils.js";
import { bossGroundY, calculateBallisticVelocity, clampBossJumpY, STALKER_STATES } from "../../stalker-physics.js";
import { AgentHash } from "../agent-hash.js";
import { FACE, GAIT, MOVE } from "../behavior-defaults.js";
import { ATTACK_PHASE, WINDUP_TURN_SCALE } from "../attacks.js";
import { Brain, hearingMultiplier, seesPlayer } from "../brain.js";
import { DOOR_STATE, HEARING, LOS } from "../defaults.js";
import { PacingDirector, planPopulation } from "../director.js";
import { AiSignals, Hearing } from "../hearing.js";
import { clearanceAt, fromWorldData, navSizeClass } from "../level-adapter.js";
import { CollisionGrid } from "../los.js";
import { headingTowards } from "../math.js";
import { SOUND_SEARCH } from "../nav-graph.js";
import { NO_PATH, PathService } from "../path-service.js";
import { Scheduler } from "../scheduler.js";
import { applyVision, evaluateSight, HEAR_RESULT } from "../senses.js";
import { SquadBoard } from "../squad.js";
import {
    afterMoveFrom,
    BLOCK,
    composeDesiredFrom,
    createDesiredInput,
    createFeelerInput,
    createSeparationInput,
    createSteerInput,
    separationForceFrom,
    steerStepFrom,
    wallFeelersFrom,
} from "../steering.js";
import { Tactics } from "../tactics.js";
import { createCreatureRig, swarmParams } from "../models/catalog.js";
import { createSwarmState, movingMembers, stepSwarm, SWARM_MODE, trimMembers } from "../swarm-sim.js";
import { registerFamilies } from "../types/index.js";
import { createRigDrive } from "../models/rig.js";
import { MOVE_RADIUS_RATIO, STUCK_PROBE_RATIO } from "./constants.js";
import { CombatRuntime } from "./combat.js";
import { CorpseField } from "./corpses.js";
import { VentRuntime } from "./vents.js";
import { brainProfileFor, combatDefinition, createEnemyAgent, locomotionFor } from "./enemy-agent.js";
import { hitMultiplier } from "./hits.js";

const S = AI_SUBSTATES;
const RNG_SALT = 0xa11ce;
const NODE_REQUERY = 0.75; // re-query the nearest nav node after moving this far (m)
const PLAYER_NODE_REQUERY = 0.5;
const VELOCITY_TAU = 0.15; // player velocity smoothing (s)
const FIRING_WINDOW = 0.3; // "firing" flash factor after a player gunshot (s)
const FLOW_REFRESH = 0.25;
const DIRECT_CHASE_RANGE = 22;
const MOVED_THRESHOLD = 2; // getAiStats().movedSinceSpawn (m)
const STATS_WINDOW = 120; // frames for aiMsAvg / aiMsMax
const PURSUIT = new Set([S.CHASE, S.ENGAGE, S.FLANK]);
const PLAYER_GOAL_STATES = new Set([S.CHASE, S.ENGAGE, S.FLANK, S.INVESTIGATE]);
const HIT_FLASH = 0.07; // s of game time (doc 03, 11)
const STAGGER = Object.freeze({ ratio: 0.25, seconds: 0.4, immunity: 1.2, bossRatio: 0.08, bossSeconds: 0.5, bossImmunity: 10 });
const GIB = Object.freeze({ overkill: 40, sources: new Set(["shotgun", "barrel", "explosion"]) });
const DEATH_TILT = (25 * Math.PI) / 180;
const STEP_HEARING = 12; // enemy footsteps are played for T0 agents this close (doc 03, 14)
const MAX_STEPS_PER_FRAME = 4;
const STEP_LENGTH = Object.freeze({ ram: 1.1, dimmer: 1.4, hunter: 1.2, crawler: 0.9, spitter: 0.9, stalker: 1.0, boss: 1.6, eel: 0.6, swarm: 0.5 });
const VOICE_GAP = Object.freeze({ alert: 2.5, hurt: 0.45, idle: 5 });
const SWARM_ENGAGE_RANGE = 3;
// v7 rooms have their own ceilings (3–14 m): stalkers keep to rooms 3.5–9 m high, hang
// at the legacy offset under the ceiling, and the rig's ceiling plane follows at 8 m/s.
const STALKER_CEILING = Object.freeze({ min: 3.5, max: 9, minY: 2.2, clearance: 0.5 });
const CEILING_FOLLOW = 8; // m/s
// Blocked for this long → the clearance gradient joins the steering (weight × gait speed).
const UNSTICK = Object.freeze({ after: 0.1, weight: 1.2, step: 0.5 });
// Hunt mode for ceiling stalkers (GAME-3): a ping keeps them hunting this long (the director
// pings every 10 s); no progress along the graph for stuckSeconds on the ceiling → drop down.
const STALKER_HUNT = Object.freeze({ seconds: 15, stuckSeconds: 4, progress: 1 });

function nowMs() {
    return globalThis.performance?.now?.() ?? 0;
}

/** Public aiState of a legacy ceiling stalker (AI_STATES only, doc 05 4.7). */
function stalkerAiState(state) {
    switch (state) {
        case STALKER_STATES.WARNING:
        case STALKER_STATES.JUMP:
            return AI_STATES.ATTACK;
        case STALKER_STATES.GROUND:
            return AI_STATES.CHASE;
        default:
            return AI_STATES.PATROL;
    }
}

export class EnemyManagerV7 extends LegacyEnemyManager {
    /**
     * @param {THREE.Scene} scene
     * @param {object} levelConfig LEVEL_CONFIGS[i]
     * @param {object} world WorldData v7 (doc 05, 4.1) with world.collision
     * @param {"high"|"low"} quality
     * @param {object|null} audio
     * @param {object} callbacks onCount, onBoss, onComplete, onHit, onKill, onDrop, onBossEnraged, onReinforcements
     * @param {object} [ctx] GameContext (noise, bus); optional in unit tests
     */
    constructor(scene, levelConfig, world, quality, audio, callbacks = {}, ctx = null) {
        super(scene, levelConfig, world, quality, audio, callbacks);
        this._roomPoint = { x: 0, z: 0 }; // _roomIndexAt scratch (used from the first world queries on)
        this.ctx = ctx;
        this.version = "v7";
        this.collision = world.collision;
        this.noise = ctx?.noise ?? null;
        this.bus = ctx?.bus ?? null;
        this.levelSeed = world.seed ?? 0;
        this.perceptionEnabled = true;
        this.frameIndex = 0;

        // --- navigation and senses (once per sector) ---
        this.nav = fromWorldData(world);
        this.graph = this.nav.graph;
        this.paths = new PathService(this.graph);
        this.tactics = new Tactics(this.graph, this.paths);
        this.squads = new SquadBoard();
        this.squads.setSector(levelConfig.number ?? 1);
        this.signals = new AiSignals();
        this.hearing = new Hearing(this.graph, { hearingMultOf: hearingMultiplier });
        this.scheduler = new Scheduler({ quality });
        this.hash = new AgentHash({ capacity: 128 });
        this.brain = registerFamilies(new Brain());
        // v7 population of the sector (doc 03, 12.3); the legacy wave stays in levelConfig
        this.threats = LEVEL_THREATS_V7[(levelConfig.number ?? 1) - 1] ?? levelConfig;
        this.losGrid = new CollisionGrid();
        this._gridVersion = -1;
        this._gridCount = -1;
        this._ensureGrid();
        this.pacing = new PacingDirector(FEATURES.reinforcements);

        // --- the v7 world (C4): patrol routes, door states, sight through door leaves, ceilings, ducts
        // gunshots and explosions carry farther on the larger v7 station (balance C4)
        this.hearing.radiusScale = HEARING.v7RadiusScale;
        this.hearing.kindScale = HEARING.kindScale; // GAME-7: gunshots 2.2 × along the graph
        this.hearing.kindFalloff = HEARING.kindFalloff; // … and loud over most of that reach
        if (this.nav.patrolRoutes?.length) this.tactics.setPatrolRoutes(this.nav.patrolRoutes, this.nav.rooms.map((room) => room.kind));
        // closed/locked door leaves and tall props block sight in the v7 collision (2D, exact)
        this._doorSight = this.collision?.kind === "v7" && typeof this.collision.hasLineOfSight === "function";
        this._doorVersion = -1;
        this._doorLocks = 0;
        this._syncDoors();
        this._roomCeiling = Float32Array.from(this.nav.rooms, (room) => room.ceilingY);
        this.ventRuntime = new VentRuntime(this);

        // --- per-frame scratch (no allocations in the hot loop) ---
        this.agents = [];
        this.agentById = new Map();
        this._xs = new Float32Array(128);
        this._zs = new Float32Array(128);
        this._radii = new Float32Array(128);
        this._ids = new Int32Array(128);
        this._maxRadius = 0;
        this._moveOut = { x: 0, z: 0 };
        this._moveIn = { x: 0, z: 0, dx: 0, dz: 0, radius: 0 };
        this._steerOut = { x: 0, z: 0, speedScale: 1, done: false, remaining: 0 };
        this._stalkerRouteDir = { x: 0, z: 0 };
        this._desired = { x: 0, z: 0 };
        this._sep = { x: 0, z: 0 };
        this._feel = { x: 0, z: 0, hits: 0 };
        this._hpBefore = new Float32Array(128);
        this._visionOptions = { enabled: true, grace: false };
        this._isInside = (x, z) => this.losGrid.isInside(x, z, 0.05);
        // PERF-4: reused inputs of the steering helpers (numbers travel in objects, not arguments)
        this._sepIn = createSeparationInput();
        this._feelIn = createFeelerInput();
        this._feelIn.probe.r = 0.05;
        this._desiredIn = createDesiredInput();
        this._steerIn = createSteerInput();
        this._thickClear = (ax, az, bx, bz, r) => this.losGrid.thickClear(ax, az, bx, bz, r);
        this._onHear = (agent, intensity, record) => this._handleHear(agent, intensity, record);
        this._onNoiseTap = (sample) => this._tapNoise(sample);
        this._noiseCursor = this.noise?.lastSeq ?? 0;
        this.hearing.resetCursor(this._noiseCursor, 0);
        this._heardCount = 0;
        this.player = { x: 0, y: 1.7, z: 0, vx: 0, vz: 0, node: -1, room: -1, roomId: null };
        this._playerQueryX = Infinity;
        this._playerQueryZ = Infinity;
        this._playerPrevX = NaN;
        this._playerPrevZ = NaN;
        this._lastPlayerShot = -Infinity;
        this._playerRef = null;
        this.brainCtx = {
            now: 0,
            graph: this.graph,
            paths: this.paths,
            tactics: this.tactics,
            squads: this.squads,
            signals: this.signals,
            budget: this.scheduler,
            player: this.player,
            grace: false,
            perceptionEnabled: true,
            nodeOfAgent: (id) => this.agentById.get(id)?.navNode ?? -1,
            thickClear: (ax, az, bx, bz, r) => this.losGrid.thickClear(ax, az, bx, bz, r),
            hooks: {
                onAlerted: (agent, cause) => this._onAlerted(agent, cause),
                onStateChange: null,
                onBerserk: null,
                onAttackInterrupted: null,
                onRetreat: (agent) => {
                    agent.strikes = 0;
                    agent.damageTaken = 0;
                    // the eel strikes and vanishes into the nearest duct (doc 03, 10.2)
                    if (agent.family === "eel") this.ventRuntime?.retreatIntoVent(agent);
                },
            },
        };
        this._squadCtx = {
            getAgent: (id) => this.agentById.get(id) ?? null,
            player: this.player,
            playerRoomDoors: 0,
            now: 0,
        };
        this.stats = {
            frames: 0,
            aiMs: new Float32Array(STATS_WINDOW),
            perceptionMs: new Float32Array(STATS_WINDOW),
            losRays: 0,
            maxLosRays: 0,
            astar: 0,
            maxAstar: 0,
            dijkstra: 0,
            pathRequests: 0,
            pathRequestsWindow: [],
            spawned: 0,
        };
        this.lastContactAt = 0;

        // --- models, hits, corpses (C2)
        this.corpses = new CorpseField();
        this.drive = createRigDrive();
        this._hitIds = new Int32Array(64);
        this._hitInfo = { mult: 1, weak: false, front: false };
        this._frustum = new THREE.Frustum();
        this._projScreen = new THREE.Matrix4();
        this._cullSphere = new THREE.Sphere();
        this._frustumValid = false;
        this._deathRng = this._rootRng().fork("deaths");

        // --- attacks, acid, shrieks, flashes, feeding (C3)
        this.combat = new CombatRuntime(this);
        this._voiceRng = this._rootRng().fork("voices");
        this._stepsThisFrame = 0;
        this._swarmCount = 0;
        this._swarmOut = { x: 0, z: 0 };
        this._swarmMove = (x, z, dx, dz, out) => {
            const moved = this.collision.moveCircle(x, z, dx, dz, 0.1, this._swarmOut);
            out.x = moved.x;
            out.z = moved.z;
            return out;
        };
        this._swarmCtx = { cx: 0, cz: 0, cvx: 0, cvz: 0, mode: 0, px: 0, pz: 0, move: this._swarmMove, out: { x: 0, z: 0 } };
    }

    // ------------------------------------------------------------ v7 world (C4)

    /**
     * Runtime door states → nav graph (on collision.doorVersion change): locked doors close
     * their edges (walking Infinity, sound +14), closed leaves only cost sound (+8): enemies
     * open them on their way (world/doors.js), so walking costs and path caches stay put.
     */
    _syncDoors() {
        const collision = this.collision;
        const doors = this.nav.doors;
        if (!collision?.getDoorState || !doors.length) return;
        const version = collision.doorVersion ?? 0;
        if (version === this._doorVersion) return;
        this._doorVersion = version;
        const graph = this.graph;
        let lockChanged = false;
        let locks = 0;
        for (let i = 0; i < doors.length; i += 1) {
            const code = collision.getDoorState(i);
            const locked = code === DOOR_STATE.LOCKED;
            if (locked) locks += 1;
            if (graph.setDoorState(i, locked ? DOOR_STATE.LOCKED : DOOR_STATE.OPEN)) lockChanged = true;
            graph.setDoorAcoustics(i, code === DOOR_STATE.CLOSED);
        }
        this._doorLocks = locks;
        // a lock may cut a path in progress: everybody on a path asks again
        if (lockChanged) for (let i = 0; i < this.enemies.length; i += 1) if (this.enemies[i].pathGoal >= 0) this.enemies[i].pathGoal = -2;
    }

    /**
     * Line of sight for the senses: the 2.5D ray over the colliders (low props do not block)
     * and, in the v7 world, the exact 2D test of closed door leaves and sight-blocking props.
     */
    _sightClear(ax, ay, az, bx, by, bz) {
        if (!this.losGrid.losSegment2_5D(ax, ay, az, bx, by, bz, 0)) return false;
        return !this._doorSight || this.collision.hasLineOfSight(ax, az, bx, bz, 0);
    }

    /** Room index at a point (walkGrid; −1 in door passages and outside rooms). */
    _roomIndexAt(x, z) {
        const point = this._roomPoint;
        point.x = x;
        point.z = z;
        return this._roomIndexOf(point);
    }

    /** Walk-grid room index (−1 outside / in door passages) of a point { x, z } (PERF-4: no boxed numbers). */
    _roomIndexOf(point) {
        const grid = this.nav.walkGrid;
        if (!grid?.roomIndex) return -1;
        const cell = grid.cellSize || 0.5;
        const c = Math.floor((point.x - grid.originX) / cell + 1e-6);
        const r = Math.floor((point.z - grid.originZ) / cell + 1e-6);
        if (c < 0 || r < 0 || c >= grid.cols || r >= grid.rows) return -1;
        return grid.roomIndex[r * grid.cols + c] - 1;
    }

    /** Ceiling height at a point: the room's ceiling, the sector's outside every room. */
    ceilingAt(x, z, fallbackRoom = -1) {
        const fallback = this.world.ceilingY ?? CEILING_Y;
        let room = this._roomIndexAt(x, z);
        if (room < 0) room = fallbackRoom;
        return room >= 0 ? this._roomCeiling[room] : fallback;
    }

    /** Smoothed ceiling above the agent (rig plane, stalker height, jump arcs). */
    _followCeiling(agent, delta) {
        // ceilingAt(position, nav-node room) without numbers crossing calls (PERF-4)
        let room = this._roomIndexOf(agent.group.position);
        if (room < 0) room = agent.navNode >= 0 ? this.graph.room[agent.navNode] : -1;
        const target = room >= 0 ? this._roomCeiling[room] : this.world.ceilingY ?? CEILING_Y;
        if (!Number.isFinite(agent.ceilY)) agent.ceilY = target;
        const step = CEILING_FOLLOW * delta;
        agent.ceilY = Math.abs(target - agent.ceilY) <= step ? target : agent.ceilY + Math.sign(target - agent.ceilY) * step;
        return agent.ceilY;
    }

    /** Logical height of a ceiling stalker under the current ceiling. */
    _stalkerHangY(agent) {
        const definition = agent.definition;
        const ceiling = Number.isFinite(agent.ceilY) ? agent.ceilY : this.ceilingAt(agent.group.position.x, agent.group.position.z);
        const floorY = this.world.floorY ?? 0;
        const hang = CEILING_Y - definition.ceilingY;
        return Math.max(floorY + STALKER_CEILING.minY, Math.min(ceiling - STALKER_CEILING.clearance, ceiling - hang));
    }

    /** Whether a ceiling stalker may crawl under the ceiling at (x, z) (3.5–9 m high rooms). */
    _stalkerCeilingOk(x, z) {
        const height = this.ceilingAt(x, z, -2) - (this.world.floorY ?? 0);
        return height >= STALKER_CEILING.min && height <= STALKER_CEILING.max;
    }

    /**
     * v7: a large agent (ram, mother stalker) plans with its own size class when that class
     * still reaches ≥ 8 floor nodes around its spawn: it keeps to the wide corridors and the
     * rooms behind 3–5 m doors instead of wedging itself into 2 m doorways (C4).
     */
    _ownClass(agent) {
        const graph = this.graph;
        const node = graph.nearestNode(agent.group.position.x, agent.group.position.z);
        if (node < 0) return agent.navClass;
        const state = this._classSearch ??= graph.createSearchState();
        for (let sizeClass = agent.sizeClass; sizeClass > agent.navClass; sizeClass -= 1) {
            graph.dijkstraBounded(node, 60, { sizeClass }, state);
            let reached = 0;
            for (let v = 0; v < graph.N && reached < 8; v += 1) if (state.reached(v)) reached += 1;
            if (reached >= 8) return sizeClass;
        }
        return agent.navClass;
    }

    _typeRadius(type) {
        return combatDefinition(type)?.radius ?? ENEMY_TYPES[type]?.radius ?? 0.6;
    }

    _spawnAt(type, x, z, opts = null) {
        return this.spawn(type, new THREE.Vector3(x, 0, z), false, opts);
    }

    // ------------------------------------------------------------ setup

    _rootRng() {
        if (!this._rng || this._rngSeed !== this.levelSeed) {
            this._rngSeed = this.levelSeed;
            this._rng = createRng((Number(this.levelSeed) ^ RNG_SALT) >>> 0);
        }
        return this._rng;
    }

    _ensureGrid() {
        const colliders = this.collision?.colliders ?? [];
        const version = this.collision?.version ?? 0;
        if (version === this._gridVersion && colliders.length === this._gridCount) return;
        this._gridVersion = version;
        this._gridCount = colliders.length;
        this.losGrid.build(colliders, version);
    }

    start() {
        this.started = true;
        this.graceRemaining = SPAWN_GRACE_SECONDS;
        const threats = this.threats;
        const rng = this._rootRng().fork("director");
        const start = this.world.playerStart;
        const plan = planPopulation({
            nav: this.nav,
            enemies: this._availableThreats(threats.enemies),
            elite: this._availableThreats(threats.elite),
            typeInfo: (type) => {
                const definition = combatDefinition(type);
                if (!definition) return null;
                const family = definition.family ?? (definition.ceilingStalker ? "stalker" : "crawler");
                return {
                    radius: definition.radius,
                    family,
                    ceilingStalker: Boolean(definition.ceilingStalker),
                    calm: this._calmWeights(definition),
                };
            },
            rng,
            isFree: (x, z, radius) => this._isFreeSpot(x, z, radius),
            hasLineOfSight: (ax, az, bx, bz) => this._sightClear(ax, 1.2, az, bx, 1.5, bz),
            playerStart: start ? { x: start.x, z: start.z } : null,
            safeRadius: SPAWN_SAFE_RADIUS,
            extraPoints: this.world.spawnPoints || [],
        });
        if (plan.warnings.length && this.ctx?.flags?.debug) console.warn("[ORION-9] population plan", plan.warnings);
        const squadOfGroup = new Map();
        plan.groups.forEach((group) => {
            squadOfGroup.set(group.id, this.squads.create([]));
        });
        plan.spawns.forEach((spawn) => {
            this.spawn(spawn.type, new THREE.Vector3(spawn.x, 0, spawn.z), spawn.elite, {
                squadId: squadOfGroup.get(spawn.group),
                calmMode: spawn.calmMode,
                homeNode: spawn.homeNode,
                planned: true,
            });
        });
        // eels hide behind the grates near their spawn (doc 03, 9.2); without vents there are none
        this.ventRuntime.placeLurkers(this.enemies, SPAWN_SAFE_RADIUS + 5);
        this.pacing.setInitialPopulation(this._countForClear(), this.clock);
        this.lastContactAt = this.clock;
        this._notifyCount();
    }

    _calmWeights(definition) {
        return brainProfileFor(definition).calm;
    }

    /**
     * The sector's counts with the stand-ins of doc 03 (12.2, 20): without vents the eels
     * become the same number of hunters (they live in the ducts).
     */
    _availableThreats(counts) {
        const out = { ...(counts || {}) };
        const vents = this.nav.vents?.length ?? this.world.vents?.length ?? 0;
        if (out.eel && vents === 0) {
            out.hunter = (out.hunter ?? 0) + out.eel;
            delete out.eel;
        }
        return out;
    }

    /** gameplayColliders(world.collision.colliders), cached per collision version. */
    _gameplayColliders() {
        const colliders = this.collision?.colliders ?? [];
        const key = `${this.collision?.version ?? 0}:${colliders.length}`;
        if (this._solidKey !== key) {
            this._solidKey = key;
            this._solid = gameplayColliders(colliders);
        }
        return this._solid;
    }

    /** Walkable and not inside a gameplay collider (same probe as the test API check). */
    _isFreeSpot(x, z, radius) {
        const collision = this.collision;
        if (collision?.isWalkable && !collision.isWalkable(x, z)) return false;
        const probe = Math.max(0.7, radius * 0.85);
        if (collision?.isBlocked?.(x, z, probe)) return false;
        this._probePoint ??= { x: 0, z: 0 };
        this._probePoint.x = x;
        this._probePoint.z = z;
        return !isInsideAnyCollider(this._probePoint, probe, this._gameplayColliders());
    }

    // ------------------------------------------------------------ spawning

    /**
     * EnemyManagerLike.spawn + SpawnOpts (doc 03, 3.1): { state, squadId, calmMode,
     * homeNode, awareness, investigate: { x, z }, heading }.
     */
    spawn(type, requestedPosition = null, elite = false, opts = null) {
        const definition = combatDefinition(type);
        if (!definition) return null;
        if (!definition.boss && this.stats.spawned >= MAX_ENEMIES_PER_SECTOR) return null;
        let point = requestedPosition || this._pickSpawnPoint(definition);
        if (!point) return null;
        // The shrieker grows by a wall, facing away from it (doc 03, 9.2).
        let mountHeading = null;
        if (definition.static) {
            const mount = this._wallMount(point.x, point.z, definition.radius, !requestedPosition || opts?.planned);
            if (mount) {
                point = new THREE.Vector3(mount.x, 0, mount.z);
                mountHeading = mount.heading;
            }
        }
        const stats = elite ? ELITE_MULTIPLIERS : null;
        const color = elite
            ? new THREE.Color(definition.color).lerp(new THREE.Color(0xffe066), 0.35).getHex()
            : definition.color;
        const rootRng = this._rootRng();
        const id = this.nextId++;
        const rng = rootRng.fork(`agent-${id}`);
        // Procedural rig, head on +Z: headingTowards() turns it to the target (doc 03, 13.3).
        // The swarm is an instanced body over its boids state (ai/swarm-sim.js).
        const swarm = definition.instanced ? createSwarmState(swarmParams(definition), rng.fork("swarm"), point.x, point.z) : null;
        const group = this._createModel(type, { ...definition, color }, elite, rng, swarm);
        const hp = Math.round(definition.hp * (stats?.hp ?? 1));
        const legacy = {
            hp,
            maxHp: hp,
            enraged: false,
            cooldownMultiplier: 1,
            // a short random first delay (telegraphed attacks: no long initial cooldown)
            attackTimer: rng.float() * Math.min(1, definition.attackCooldown),
            jumpTimer: 1 + rng.float() * 2,
            summonTimer: 6,
            summonsLeft: 10,
            hitTimer: 0,
            phase: rng.float() * Math.PI * 2,
            burnRemaining: 0,
            burnDamage: 0,
            dead: false,
            aiState: AI_STATES.IDLE,
            alertTimer: 0,
            damageMultiplier: stats?.damage ?? 1,
            speedMultiplier: stats?.speed ?? 1,
            scoreMultiplier: stats?.score ?? 1,
            patrolDirection: new THREE.Vector3(rng.float() - 0.5, 0, rng.float() - 0.5).normalize(),
            // ceiling stalker cycle: the same keys for every type, so all agents share one
            // hidden class (PERF-4, enemy-agent.js)
            stalkerState: undefined,
            stalkerTimer: 0,
            soundTimer: 0,
            jumpElapsed: 0,
            jumpStart: null,
            jumpVelocity: null,
        };
        if (definition.ceilingStalker) {
            legacy.stalkerState = STALKER_STATES.PATROL;
            legacy.stalkerTimer = definition.returnCooldown * (0.35 + rng.float() * 0.65);
            legacy.soundTimer = 0.35 + rng.float();
            legacy.aiState = AI_STATES.PATROL;
        }
        group.position.set(point.x, 0, point.z);
        const heading = opts?.heading ?? mountHeading ?? rng.float() * Math.PI * 2 - Math.PI;
        group.rotation.set(0, heading, 0);
        const agent = createEnemyAgent({ id, type, definition, elite, group, rng, roomCount: this.nav.rooms.length, legacy });
        agent.navClass = navSizeClass(this.nav, agent.sizeClass);
        group.position.y = definition.ceilingStalker
            ? definition.ceilingY
            : bossGroundY(definition.radius, this.world.floorY ?? 0);
        this.ventRuntime.initAgent(agent);
        agent.ceilY = this.ceilingAt(point.x, point.z);
        agent.directDetourUntil = 0;
        if (agent.sizeClass > agent.navClass) agent.navClass = this._ownClass(agent);
        if (definition.ceilingStalker) group.position.y = this._stalkerHangY(agent);
        if (definition.ceilingStalker) group.userData.model.rotation.z = Math.PI;
        this._rescueIfStuck(agent);
        agent.rig = group.userData.rig ?? null;
        agent.swarm = swarm;
        if (agent.rig && swarm) agent.rig.floorY = this.world.floorY ?? 0;
        agent.mountHeading = mountHeading ?? heading;
        agent.feedRoom = null;
        agent.lastShriekAt = -Infinity;
        agent.airborne = false;
        agent.strikeAt = -Infinity;
        agent.staggerReadyAt = 0;
        agent.frameDamage = 0;
        agent.frameWeak = false;
        agent.overkill = 0;
        if (agent.rig) {
            this._fillDrive(agent);
            agent.rig.reset(this.drive);
        }
        agent.loco.x = group.position.x;
        agent.loco.z = group.position.z;
        agent.spawnX = group.position.x;
        agent.spawnZ = group.position.z;
        this._updateNavNode(agent, true);
        this.scene.add(group);
        this.enemies.push(agent);
        this.agentById.set(id, agent);
        this.stats.spawned += 1;

        // Squad: given, or the nearest squad within 25 m by graph (doc 03, 9.1), else a new one.
        let squadId = opts?.squadId;
        if (squadId === undefined || squadId === null) {
            squadId = this.squads.nearestSquad(this.graph, agent.navNode, this.brainCtx.nodeOfAgent, 25);
            if (squadId < 0) squadId = this.squads.create([]);
        }
        this.squads.join(squadId, id);
        agent.squadId = squadId;
        if (!agent.legacyStalker) {
            this.brainCtx.now = this.clock;
            const init = {
                squadId,
                homeNode: opts?.homeNode ?? agent.navNode,
            };
            if (opts?.calmMode) init.calmMode = opts.calmMode;
            if (opts?.state) init.state = opts.state;
            if (opts?.awareness !== undefined) init.awareness = opts.awareness;
            if (opts?.investigate) init.investigate = opts.investigate;
            this.brain.init(agent, this.brainCtx, init);
            // Ambushers wait at an AMBUSH node (by a door) near home, not where they spawned.
            if (agent.brain.calmMode === "ambush" && agent.brain.homeNode >= 0) {
                agent.brain.ambushNode = this.tactics.ambushSpot(agent.brain.homeNode, { radius: 20, sizeClass: agent.navClass });
            }
        }
        this._notifyCount();
        return agent;
    }

    /**
     * Procedural rig of the type (doc 03, 13): root = the enemy group, root.userData.model
     * = surfaceRoot (ceiling flip, legacy crouch), root.userData.rig = the Rig.
     */
    _createModel(type, definition, elite = false, rng = null, swarm = null) {
        const rig = createCreatureRig(type, {
            elite,
            quality: this.quality,
            rng: rng?.fork ? rng.fork("anim") : rng,
            phase: rng?.float ? rng.float() : 0,
            runSpeed: definition.speed,
            swarm,
        });
        rig.root.name = definition.label;
        return rig.root;
    }

    /** The legacy stalker cycle calls this; the rig animates in _animateAgent instead. */
    _animate() {}

    /** Free spawn point away from the player start (fallback for spawn(type, null)). */
    _pickSpawnPoint(definition) {
        const graph = this.graph;
        const start = this.world.playerStart;
        const count = graph.N;
        for (let attempt = 0; attempt < count * 2; attempt += 1) {
            const node = (this.spawnCursor++) % Math.max(1, count);
            const x = graph.x[node];
            const z = graph.z[node];
            if (start && Math.hypot(x - start.x, z - start.z) < SPAWN_SAFE_RADIUS) continue;
            if (!this._isFreeSpot(x, z, definition.radius)) continue;
            return new THREE.Vector3(x, 0, z);
        }
        const fallback = (this.world.spawnPoints || [])[0];
        return fallback ? new THREE.Vector3(fallback.x, 0, fallback.z) : null;
    }

    /**
     * Nearest wall within 3 m of (x, z) (16 rays against the colliders and the floor edge):
     * a free point `radius + 0.25` m off it and the heading away from it, or null. A planned
     * spawn keeps the safe radius from the player start.
     */
    _wallMount(x, z, radius, planned = true) {
        let best = Infinity;
        let bestAngle = 0;
        for (let k = 0; k < 16; k += 1) {
            const angle = (k / 16) * Math.PI * 2;
            const sx = Math.sin(angle);
            const sz = Math.cos(angle);
            for (let d = 0.3; d <= 3.0 + 1e-6 && d < best; d += 0.15) {
                const px = x + sx * d;
                const pz = z + sz * d;
                if (this.losGrid.isInside(px, pz, 0.02) || (this.collision.isWalkable && !this.collision.isWalkable(px, pz))) {
                    best = d;
                    bestAngle = angle;
                    break;
                }
            }
        }
        if (!Number.isFinite(best)) return null;
        const keep = radius + 0.25;
        const shift = Math.max(0, best - keep);
        const mx = x + Math.sin(bestAngle) * shift;
        const mz = z + Math.cos(bestAngle) * shift;
        const start = this.world.playerStart;
        if (planned && start && Math.hypot(mx - start.x, mz - start.z) < SPAWN_SAFE_RADIUS + 0.5) return null;
        const probe = radius * 0.85;
        this._probePoint ??= { x: 0, z: 0 };
        this._probePoint.x = mx;
        this._probePoint.z = mz;
        if (this.collision.isWalkable && !this.collision.isWalkable(mx, mz)) return null;
        if (this.collision.isBlocked?.(mx, mz, probe) || isInsideAnyCollider(this._probePoint, probe, this._gameplayColliders())) return null;
        return { x: mx, z: mz, heading: headingTowards(-Math.sin(bestAngle), -Math.cos(bestAngle)) };
    }

    _navSpawnPool() {
        const graph = this.graph;
        const points = [];
        for (let v = 0; v < graph.N; v += 1) points.push(new THREE.Vector3(graph.x[v], 0, graph.z[v]));
        (this.world.spawnPoints || []).forEach((point) => points.push(new THREE.Vector3(point.x, 0, point.z)));
        return points;
    }

    _spawnBlocked(point, probe) {
        return !this._isFreeSpot(point.x, point.z, probe / 0.85);
    }

    /** Genuinely embedded (probe r × STUCK_PROBE_RATIO): move to the nearest free nav node. */
    _rescueIfStuck(enemy) {
        if (enemy.inVent) return false;
        if (
            enemy.definition.ceilingStalker
            && (
                enemy.stalkerState === STALKER_STATES.JUMP
                || enemy.stalkerState === STALKER_STATES.WARNING
                || enemy.stalkerState === STALKER_STATES.RETURN
            )
        ) {
            return false;
        }
        const position = enemy.group.position;
        const probe = enemy.radius * STUCK_PROBE_RATIO;
        if (!this.collision.isBlocked(position.x, position.z, probe)) return false;
        const graph = this.graph;
        const node = graph.nearestNode(position.x, position.z, (v) => this._isFreeSpot(graph.x[v], graph.z[v], enemy.radius));
        if (node < 0) return false;
        position.x = graph.x[node];
        position.z = graph.z[node];
        if (enemy.loco) {
            enemy.loco.x = position.x;
            enemy.loco.z = position.z;
            enemy.loco.vx = 0;
            enemy.loco.vz = 0;
            enemy.loco.blocked = 0;
        }
        if (!enemy.definition.ceilingStalker) position.y = bossGroundY(enemy.radius, this.world.floorY ?? 0);
        return true;
    }

    // ------------------------------------------------------------ legacy hooks (collision, sight)

    _moveEnemy(enemy, movement) {
        const position = enemy.group.position;
        const out = this.collision.moveCircle(position.x, position.z, movement.x, movement.z, enemy.radius * MOVE_RADIUS_RATIO, this._moveOut);
        position.x = out.x;
        position.z = out.z;
        if (enemy.loco) {
            enemy.loco.x = out.x;
            enemy.loco.z = out.z;
        }
    }

    _clearLine(from, to) {
        return this.losGrid.hasLineOfSight(from.x, from.z, to.x, to.z, 0.1);
    }

    _stalkerSeesPlayer(enemy, player) {
        if (!this.perceptionEnabled) return false;
        const position = enemy.group.position;
        const target = player.camera.position;
        const range = enemy.definition.visionRange ?? enemy.definition.detectionRange ?? 20;
        if (Math.hypot(target.x - position.x, target.z - position.z) > range) return false;
        this.stats.losRays += 1;
        return this._sightClear(position.x, position.y, position.z, target.x, target.y - LOS.playerHeadOffset, target.z);
    }

    // ------------------------------------------------------------ hearing

    _tapNoise(sample) {
        if (sample.source !== "player" || sample.kind !== "gunshot") return;
        this._lastPlayerShot = this.clock;
        if (sample.radius >= FEATURES.reinforcements.loudRadius) this.pacing.noteLoud(this.clock);
    }

    _handleHear(agent, intensity, record) {
        if (agent.dead) return;
        this._heardCount += 1;
        if (agent.legacyStalker) {
            if (!this.perceptionEnabled || this.graceRemaining > 0) return;
            // global alarm (self-destruct): the stalkers hunt the player like everybody else
            if (record.radius >= HEARING.globalAlarmRadius && !agent.definition.boss) this._huntStalker(agent);
            const gain = intensity * (0.6 + 0.9 * (record.loudness ?? 1));
            if (gain >= PERCEPTION.suspicious || record.radius >= 999) {
                agent.alertTimer = PERCEPTION.soundAlertDuration;
                agent.heardAt = this.clock;
                agent.heardX = record.x;
                agent.heardZ = record.z;
            }
            return;
        }
        const result = this.brain.onHeard(agent, intensity, record, this.brainCtx);
        // Global alarm (self-destruct, r ≥ 999): everybody hunts the player (doc 03, 7.3 and 8.9).
        if (result === HEAR_RESULT.GLOBAL_ALARM && !agent.definition.boss) this.brain.huntPing(agent, this.brainCtx);
        if (result !== HEAR_RESULT.NONE) {
            agent.heardAt = this.clock;
            agent.heardX = record.x;
            agent.heardZ = record.z;
        }
    }

    /** Propagates one sample immediately (test API). */
    hearNow(sample) {
        this._refreshAgents();
        this.brainCtx.now = this.clock;
        this.brainCtx.grace = this.graceRemaining > 0;
        this.brainCtx.perceptionEnabled = this.perceptionEnabled;
        return this.hearing.hearNow(sample, this.hash, this.agents, this._onHear);
    }

    /**
     * Test API: emits a NoiseBus sample (other consumers see it too) and lets the
     * enemies hear it at once. Returns the number of listeners.
     */
    emitNoise({ x, z, radius, kind = "gunshot", loudness = 1, source = "world" }) {
        if (this.noise) {
            this.hearing.consume(this.noise, this.signals);
            this._noiseCursor = this.noise.forEachSince(this._noiseCursor, this._onNoiseTap);
            this.noise.emit(kind, x, z, radius, loudness, source);
            this.hearing.lastSeq = this.noise.lastSeq;
            this._noiseCursor = this.noise.lastSeq;
        }
        return this.hearNow({ kind, x, z, radius, loudness, source });
    }

    setPerceptionEnabled(enabled) {
        this.perceptionEnabled = Boolean(enabled);
    }

    // ------------------------------------------------------------ per-frame helpers

    _trackPlayer(player, dt) {
        const position = player.camera.position;
        const tracked = this.player;
        if (dt > 0 && Number.isFinite(this._playerPrevX)) {
            const k = 1 - Math.exp(-dt / VELOCITY_TAU);
            tracked.vx += ((position.x - this._playerPrevX) / dt - tracked.vx) * k;
            tracked.vz += ((position.z - this._playerPrevZ) / dt - tracked.vz) * k;
        }
        this._playerPrevX = position.x;
        this._playerPrevZ = position.z;
        tracked.x = position.x;
        tracked.y = position.y;
        tracked.z = position.z;
        const dx = position.x - this._playerQueryX;
        const dz = position.z - this._playerQueryZ;
        if (tracked.node < 0 || dx * dx + dz * dz > PLAYER_NODE_REQUERY * PLAYER_NODE_REQUERY) {
            tracked.node = this.graph.nearestNode(position.x, position.z);
            this._playerQueryX = position.x;
            this._playerQueryZ = position.z;
            const roomId = this.collision?.roomAt?.(position.x, position.z) ?? null;
            if (roomId !== tracked.roomId) {
                tracked.roomId = roomId;
                tracked.room = roomId !== null ? this.nav.roomIndex.get(roomId) ?? -1 : -1;
                if (tracked.room < 0 && tracked.node >= 0) tracked.room = this.graph.room[tracked.node];
                this._squadCtx.playerRoomDoors = tracked.room >= 0 ? this.nav.rooms[tracked.room].doorCount : 0;
            }
        }
    }

    _updateNavNode(agent, force = false) {
        const position = agent.group.position;
        const dx = position.x - agent.nodeX;
        const dz = position.z - agent.nodeZ;
        if (force || agent.navNode < 0 || dx * dx + dz * dz > NODE_REQUERY * NODE_REQUERY) {
            agent.navNode = this.graph.nearestNode(position.x, position.z);
            agent.nodeX = position.x;
            agent.nodeZ = position.z;
        }
        if (agent.navNode >= 0) {
            const nx = this.graph.x[agent.navNode] - position.x;
            const nz = this.graph.z[agent.navNode] - position.z;
            agent.distToNode = Math.sqrt(nx * nx + nz * nz);
        }
    }

    /** Living agents into this.agents + position arrays + agent hash (ids = indices). */
    _refreshAgents() {
        const agents = this.agents;
        agents.length = 0;
        const list = this.enemies;
        for (let i = 0; i < list.length; i += 1) if (!list[i].dead) agents.push(list[i]);
        const n = agents.length;
        if (n > this._xs.length) {
            let size = this._xs.length;
            while (size < n) size *= 2;
            this._xs = new Float32Array(size);
            this._zs = new Float32Array(size);
            this._radii = new Float32Array(size);
            this._ids = new Int32Array(size);
            this._hpBefore = new Float32Array(size);
        }
        let maxRadius = 0;
        let swarms = 0;
        for (let i = 0; i < n; i += 1) {
            const agent = agents[i];
            if (agent.swarm) swarms += 1;
            this._xs[i] = agent.group.position.x;
            this._zs[i] = agent.group.position.z;
            // agents in the ducts do not push the ones on the floor below
            this._radii[i] = agent.inVent ? 0 : agent.radius;
            if (agent.radius > maxRadius) maxRadius = agent.radius;
        }
        this._maxRadius = maxRadius;
        this._swarmCount = swarms;
        this.hash.rebuild(this._xs, this._zs, n);
        return n;
    }

    _countForClear() {
        let count = 0;
        for (let i = 0; i < this.enemies.length; i += 1) {
            const enemy = this.enemies[i];
            if (!enemy.dead && enemy.countsForClear !== false) count += 1;
        }
        return count;
    }

    _onAlerted(agent, cause) {
        if (cause === "sight") this._noteContact();
        this._voice(agent, "alert", cause === "sight" ? 1 : 0.7);
        this.bus?.emit(EVENTS.enemyAlerted, {
            id: agent.id,
            type: agent.type,
            x: agent.group.position.x,
            z: agent.group.position.z,
            cause,
        });
    }

    _noteContact() {
        this.lastContactAt = this.clock;
        this.pacing.noteContact(this.clock);
    }

    // ------------------------------------------------------------ update (doc 03, 4)

    update(delta, elapsed, player) {
        if (!player?.active) return;
        const started = nowMs();
        this.clock += delta;
        this.frameIndex += 1;
        this.graceRemaining = Math.max(0, this.graceRemaining - delta);
        const passive = this.graceRemaining > 0;
        const ctx = this.brainCtx;
        ctx.now = this.clock;
        ctx.grace = passive;
        ctx.perceptionEnabled = this.perceptionEnabled;
        this.signals.time = this.clock;
        this._ensureGrid();
        this._syncDoors();
        this._playerRef = player;

        // 2. player tracker, view frustum (animation culling, on-screen tier)
        this._trackPlayer(player, delta);
        this._updateFrustum();
        const firing = this.clock - this._lastPlayerShot <= FIRING_WINDOW;

        // living agents, nav nodes, hash
        const count = this._refreshAgents();
        this._stepsThisFrame = 0;
        let pursuitMask = 0;
        for (let i = 0; i < count; i += 1) {
            const agent = this.agents[i];
            this._updateNavNode(agent);
            if (agent.legacyStalker ? this._stalkerHunting(agent) : PLAYER_GOAL_STATES.has(agent.aiSub)) pursuitMask |= 1 << agent.navClass;
            this._hpBefore[i] = agent.hp;
            agent.frameDamage = 0;
            agent.frameWeak = false;
        }

        // 3. flow fields towards the player
        this.paths.beginFrame?.();
        if (pursuitMask) this.paths.updateFlowFields(delta, this.player.node, pursuitMask);

        // 4. hearing (NoiseBus + AiSignals, ≤ 4 propagations)
        if (this.noise) this._noiseCursor = this.noise.forEachSince(this._noiseCursor, this._onNoiseTap);
        this.hearing.beginFrame();
        this.hearing.update(this.noise, this.signals, this.hash, this.agents, this._onHear);

        // 5. scheduler inputs + plan
        const perceptionStart = nowMs();
        for (let i = 0; i < count; i += 1) this._prepareSchedule(this.agents[i], firing);
        this.scheduler.plan(this.agents, count, this.clock, delta);

        // 6. vision (granted rays), brains, attacks, locomotion, animation
        let contact = false;
        for (let i = 0; i < count; i += 1) {
            const agent = this.agents[i];
            if (agent.dead) continue;
            if (agent.legacyStalker) {
                agent.attackTimer -= delta; // the legacy stalker cycle owns attackTimer
                agent.timers.attack -= delta; // the floor slash (C3) uses the shared attack timer
            } else {
                agent.timers.attack -= delta;
                agent.attackTimer = agent.timers.attack;
            }
            if (agent.timers.stun > 0) agent.timers.stun = Math.max(0, agent.timers.stun - delta);
            agent.jumpTimer -= delta;
            agent.hitTimer = Math.max(0, agent.hitTimer - delta);
            if (agent.burnRemaining > 0) {
                agent.burnRemaining -= delta;
                agent.hp -= agent.burnDamage * delta;
                if (agent.hp <= 0) agent.dead = true;
            }
            if (agent.dead) continue;
            this._followCeiling(agent, delta);
            if (agent.legacyStalker) {
                this._updateStalker(agent, delta, elapsed, player, passive);
                this._animateAgent(agent, delta);
                this._footsteps(agent, delta);
                continue;
            }
            if (agent.losGranted) this._vision(agent);
            if (agent.brainDue) this.brain.tick(agent, ctx, agent.brainDt);
            // in a duct (trip or lurk): the vent runtime moves the body (C4, doc 03 8.8)
            if ((agent.inVent || agent.ventLurk) && this.ventRuntime.step(agent, delta)) {
                this._animateAgent(agent, delta);
                continue;
            }
            if (seesPlayer(agent, this.clock)) contact = true;
            this._checkEnrage(agent);
            if (agent.enraged && !agent.enrageApplied) {
                agent.enrageApplied = true;
                agent.locoProfile = locomotionFor(agent.definition, agent.speedMultiplier);
            }
            // the attack in progress may drive the body (charge, lunge, pounce)
            const driven = this.combat.update(agent, delta, player, passive);
            if (!driven) this._locomotion(agent, delta, i);
            if (agent.swarm) this._swarmStep(agent, delta, player, passive);
            if (agent.definition.feeding) this.combat.feed(agent);
            this._bossExtras(agent, delta, passive);
            this._animateAgent(agent, delta);
            this._footsteps(agent, delta);
        }
        const perceptionMs = nowMs() - perceptionStart;
        if (contact) this._noteContact();

        // 7. squads (roles, token purge every 0.2 s)
        this._squadCtx.now = this.clock;
        this.squads.update(delta, this._squadCtx);
        // 8. queued A* (shared budget with the tactics searches of this frame's brain ticks)
        this.paths.process(Math.max(0, this.scheduler.budget.astar - this.scheduler.astar));

        // 11–13. projectiles, acid, effects, deaths (legacy code paths)
        this._collidePlayerProjectiles(player);
        this._reactToDamage();
        this.combat.updateAcid(delta, player);
        this._updateEffects(delta);
        this._removeDeadEnemies(player);
        this.corpses.update(delta);

        // 14. pacing: reinforcements, hunt mode, boss, completion
        if (!passive) this._updatePacing(delta, player);
        const living = this._countForClear();
        if (this.started && !this.bossSpawned && living === 0) this._spawnBoss();
        if (this.started && this.bossDefeated && living === 0 && !this.completed) {
            this.completed = true;
            this._witherSessile();
            this.callbacks.onComplete?.();
        }

        // stats
        this._recordStats(nowMs() - started, perceptionMs);
    }

    _prepareSchedule(agent, firing) {
        const position = agent.group.position;
        const player = this.player;
        const dx = player.x - position.x;
        const dz = player.z - position.z;
        const euclid = Math.sqrt(dx * dx + dz * dz);
        let distance = euclid;
        const flow = this.paths.flowSource?.(agent.navClass) === player.node && agent.navNode >= 0
            ? this.paths.flowDistance(agent.navClass, agent.navNode) + agent.distToNode
            : Infinity;
        if (Number.isFinite(flow)) distance = Math.max(euclid, flow);
        agent.schedDistance = distance;
        agent.schedCombat = PURSUIT.has(agent.aiSub);
        // AI LOD (01 §6.2): on screen = in the frustum and in a visible room or a neighbour of the camera's
        agent.schedOnScreen = distance <= 30 && this._roomActive(agent) && this._inView(agent);
        if (agent.legacyStalker || agent.inVent) {
            agent.wantsLos = false;
            return;
        }
        // Cheap sight prefilter (doc 03, 7.2): range, angle, room hops; a ray only when worth it.
        const query = agent.sight;
        query.ax = position.x;
        query.az = position.z;
        query.heading = agent.heading;
        query.headYaw = agent.headYaw;
        query.px = player.x;
        query.pz = player.z;
        query.playerSpeed = Math.sqrt(player.vx * player.vx + player.vz * player.vz);
        query.firing = firing;
        const room = agent.navNode >= 0 ? this.graph.room[agent.navNode] : -1;
        // room light of the player's room: lighting provider / dimmer feeding (combat.roomLight)
        query.roomLight = player.room >= 0 ? this.combat.roomLight(player.room) : 1;
        query.playerLit = false;
        query.boss = Boolean(agent.definition.boss);
        const hops = room >= 0 && player.room >= 0 ? this.graph.hops(room, player.room) : 0;
        agent.wantsLos = this.perceptionEnabled && evaluateSight(query, hops === 255 ? 99 : hops);
    }

    _vision(agent) {
        const position = agent.group.position;
        const player = this.player;
        const eyeY = (this.world.floorY ?? 0) + agent.radius * LOS.eyeHeightFactor + LOS.eyeHeightOffset;
        const clear = this._sightClear(position.x, eyeY, position.z, player.x, player.y - LOS.playerHeadOffset, player.z);
        this.stats.losRays += 1;
        const options = this._visionOptions;
        options.enabled = this.perceptionEnabled;
        options.grace = this.graceRemaining > 0;
        applyVision(agent.perception, agent.sight, clear, agent.losDt, this.clock, options);
    }

    /** Intent → steering → world.collision.moveCircle → facing (doc 03, 4 step 9). */
    _locomotion(agent, delta, index) {
        // T0/T1 every frame, T2/T3 every second frame (T3 is not abstract in C1: no jumps > 1 m).
        agent.locoAccum += delta;
        if (agent.tier >= 2 && ((this.frameIndex + agent.id) & 1) === 1) return;
        const dt = agent.locoAccum;
        agent.locoAccum = 0;
        if (dt <= 0) return;
        const position = agent.group.position;
        const loco = agent.loco;
        loco.x = position.x;
        loco.z = position.z;
        if (agent.ventPlan) this.ventRuntime.steerPlan(agent);
        else if (agent.aiSub === S.PATROL && agent.brain?.legVent) this.ventRuntime.patrolDetour(agent);
        const intent = agent.intent;
        // During a windup the body turns at half rate at most (doc 03, 8.6): a sidestep beats it.
        const profile = agent.attack?.phase === ATTACK_PHASE.WINDUP ? this._windupProfile(agent) : agent.locoProfile;
        let speed = this._gaitSpeed(agent, intent.gait) * intent.speedScale;
        let seekX = 0;
        let seekZ = 0;
        switch (intent.move) {
            case MOVE.PATH:
                if (this._followPath(agent, dt, speed)) {
                    seekX = this._steerOut.x - position.x;
                    seekZ = this._steerOut.z - position.z;
                    speed *= this._steerOut.speedScale;
                } else {
                    speed = 0;
                }
                break;
            case MOVE.FLOW:
                if (this._followFlow(agent, dt, speed)) {
                    seekX = this._steerOut.x - position.x;
                    seekZ = this._steerOut.z - position.z;
                    speed *= this._steerOut.speedScale;
                } else {
                    speed = 0;
                }
                break;
            case MOVE.DIRECT:
            case MOVE.SLOT:
                if (intent.goal.valid && agent.directDetourUntil > this.clock) {
                    // the straight line is blocked (door frame, prop): round it by the graph for a while
                    if (intent.goalNode < 0) intent.goalNode = this.graph.nearestNode(intent.goal.x, intent.goal.z);
                    if (this._followPath(agent, dt, speed)) {
                        seekX = this._steerOut.x - position.x;
                        seekZ = this._steerOut.z - position.z;
                        speed *= this._steerOut.speedScale;
                    } else {
                        speed = 0;
                    }
                } else if (intent.goal.valid) {
                    seekX = intent.goal.x - position.x;
                    seekZ = intent.goal.z - position.z;
                    const distance = Math.sqrt(seekX * seekX + seekZ * seekZ);
                    if (distance < 0.25) speed = 0;
                    else if (distance < 1.2) speed *= distance / 1.2;
                } else {
                    speed = 0;
                }
                break;
            default:
                speed = 0;
        }
        if (intent.move !== MOVE.PATH && !(agent.directDetourUntil > this.clock && (intent.move === MOVE.DIRECT || intent.move === MOVE.SLOT))) {
            agent.pathGoal = -1;
        }

        // Separation and wall feelers (T0/T1).
        let sepX = 0;
        let sepZ = 0;
        let feelX = 0;
        let feelZ = 0;
        if (agent.tier <= 1) {
            if (index >= 0) {
                const sepIn = this._sepIn;
                sepIn.id = index;
                sepIn.x = position.x;
                sepIn.z = position.z;
                sepIn.radius = agent.radius;
                sepIn.maxRadius = this._maxRadius;
                separationForceFrom(sepIn, this.hash, this._xs, this._zs, this._radii, this._sep, this._ids);
                sepX = this._sep.x;
                sepZ = this._sep.z;
            }
            if (speed > 0.05) {
                const feelIn = this._feelIn;
                feelIn.x = position.x;
                feelIn.z = position.z;
                feelIn.heading = agent.heading;
                feelIn.speed = Math.sqrt(loco.vx * loco.vx + loco.vz * loco.vz);
                feelIn.seekX = seekX;
                feelIn.seekZ = seekZ;
                wallFeelersFrom(feelIn, this.losGrid, this._feel);
                feelX = this._feel.x * 0.5;
                feelZ = this._feel.z * 0.5;
            }
        }
        const desiredIn = this._desiredIn;
        desiredIn.seekX = seekX;
        desiredIn.seekZ = seekZ;
        desiredIn.speed = speed;
        desiredIn.sepX = sepX * (speed > 0 ? 1 : 0.6);
        desiredIn.sepZ = sepZ * (speed > 0 ? 1 : 0.6);
        desiredIn.feelX = feelX;
        desiredIn.feelZ = feelZ;
        const desired = composeDesiredFrom(this._desired, desiredIn);
        // Standing still: separation alone still pushes apart (scaled into the walk speed).
        if (speed <= 0 && (sepX || sepZ)) {
            const push = Math.min(profile.walk, Math.sqrt(sepX * sepX + sepZ * sepZ) * 1.5);
            const length = Math.sqrt(sepX * sepX + sepZ * sepZ) || 1;
            desired.x = (sepX / length) * push;
            desired.z = (sepZ / length) * push;
        }
        // Pinned on a corner (door frame, prop edge): climb the clearance field towards the
        // middle of the passage; the seek keeps the forward part (C4: no wedging in doorways).
        if (loco.blocked > UNSTICK.after && speed > 0 && this.nav.clearance) {
            const gradient = this._clearanceGradient(position.x, position.z);
            desired.x += gradient.x * speed * UNSTICK.weight;
            desired.z += gradient.z * speed * UNSTICK.weight;
        }
        let lookHeading = NaN;
        if (intent.faceMode === FACE.LOOK && intent.look.valid) {
            const lx = intent.look.x - position.x;
            const lz = intent.look.z - position.z;
            if (lx * lx + lz * lz > 0.01) lookHeading = Math.atan2(lx, lz); // headingTowards
        } else if (intent.faceMode === FACE.FIXED || (speed <= 0 && !(desired.x || desired.z))) {
            lookHeading = loco.heading;
        }
        const steerIn = this._steerIn;
        steerIn.desiredX = desired.x;
        steerIn.desiredZ = desired.z;
        steerIn.dt = dt;
        steerIn.lookHeading = lookHeading;
        steerStepFrom(loco, steerIn, profile);
        // moveCircle takes five numbers, which are boxed at the call in V8's lower tiers; the
        // v7 collision offers moveCircleFrom with the input in one record (PERF-4, optional API).
        const collision = this.collision;
        let out;
        if (typeof collision.moveCircleFrom === "function") {
            const moveIn = this._moveIn;
            moveIn.x = position.x;
            moveIn.z = position.z;
            moveIn.dx = loco.vx * dt;
            moveIn.dz = loco.vz * dt;
            moveIn.radius = agent.radius * MOVE_RADIUS_RATIO;
            out = collision.moveCircleFrom(moveIn, this._moveOut);
        } else {
            out = collision.moveCircle(position.x, position.z, loco.vx * dt, loco.vz * dt, agent.radius * MOVE_RADIUS_RATIO, this._moveOut);
        }
        const block = afterMoveFrom(loco, out, steerIn);
        position.x = loco.x;
        position.z = loco.z;
        agent.vx = loco.vx;
        agent.vz = loco.vz;
        agent.speed = Math.sqrt(loco.vx * loco.vx + loco.vz * loco.vz);
        agent.heading = loco.heading;
        this._applyHeading(agent);
        // Head scan (vision uses heading + headYaw, never the mesh rotation).
        agent.headYaw = intent.scan > 0 ? intent.scan * Math.sin(this.clock * 1.3 + agent.phase) : agent.headYaw * 0.8;
        const sx = position.x - agent.spawnX;
        const sz = position.z - agent.spawnZ;
        const displacement = Math.sqrt(sx * sx + sz * sz);
        if (displacement > agent.maxDisplacement) agent.maxDisplacement = displacement;
        // a planned duct starts at its entry floor node (doc 03, 8.8)
        if (agent.ventPlan && this.ventRuntime.tryEnter(agent)) return;
        if (block !== BLOCK.NONE && (intent.move === MOVE.DIRECT || intent.move === MOVE.SLOT) && !(agent.directDetourUntil > this.clock)) {
            agent.directDetourUntil = this.clock + 2.5;
            agent.pathGoal = -2;
        }
        if (block === BLOCK.REPLAN) {
            agent.pathGoal = -2; // ask again from the current node
        } else if (block === BLOCK.RESCUE) {
            if (!this._rescueIfStuck(agent)) {
                // Not embedded, just pinned: tell the brain the goal is unreachable.
                this.paths.cancel(agent.id);
                this.paths.results.set(agent.id, NO_PATH);
                agent.pathGoal = agent.intent.goalNode; // keep NO_PATH until the brain picks another goal
                agent.pathReady = true;
                agent.follower.count = 0;
            }
            loco.blocked = 0;
        }
    }

    /** Unit gradient of the walk-grid clearance at (x, z) (towards open floor); zero on a plateau. */
    _clearanceGradient(x, z) {
        const out = this._gradient ??= { x: 0, z: 0 };
        const grid = this.nav.walkGrid;
        const field = this.nav.clearance;
        const h = UNSTICK.step;
        const gx = clearanceAt(grid, field, x + h, z) - clearanceAt(grid, field, x - h, z);
        const gz = clearanceAt(grid, field, x, z + h) - clearanceAt(grid, field, x, z - h);
        const length = Math.sqrt(gx * gx + gz * gz);
        out.x = length > 1e-6 ? gx / length : 0;
        out.z = length > 1e-6 ? gz / length : 0;
        return out;
    }

    /** Locomotion profile with half the turn rates (cached per agent and profile). */
    _windupProfile(agent) {
        const base = agent.locoProfile;
        if (agent._windupBase !== base) {
            agent._windupBase = base;
            agent._windupLoco = {
                ...base,
                turnRate: base.turnRate * WINDUP_TURN_SCALE,
                turnRateAtRun: (base.turnRateAtRun ?? base.turnRate) * WINDUP_TURN_SCALE,
            };
        }
        return agent._windupLoco;
    }

    _gaitSpeed(agent, gait) {
        const profile = agent.locoProfile;
        switch (gait) {
            case GAIT.WALK:
                return profile.walk;
            case GAIT.RUN:
            case GAIT.CHARGE:
                return profile.run;
            case GAIT.SPRINT:
                return Math.max(profile.run, (agent.profile.sprint?.speed ?? profile.run) * (agent.speedMultiplier ?? 1));
            case GAIT.STRAFE:
                return Math.max(profile.walk, profile.strafe || profile.walk);
            default:
                return 0;
        }
    }

    /** MOVE.PATH: precomputed route (flank, retreat) or a PathService path to intent.goalNode. */
    _followPath(agent, dt, speed) {
        const intent = agent.intent;
        const follower = agent.follower;
        const position = agent.group.position;
        if (intent.route && intent.routeLen >= 2) {
            if (agent.routeRef !== intent.route || agent.routeLen !== intent.routeLen) {
                agent.routeRef = intent.route;
                agent.routeLen = intent.routeLen;
                follower.setFromNodes(this.graph, intent.route, intent.routeLen);
                agent.pathGoal = -1;
            }
        } else {
            agent.routeRef = null;
            const goal = intent.goalNode;
            if (goal < 0) {
                // Off-graph goal: straight at it (wall feelers and collision slide).
                if (!intent.goal.valid) return false;
                agent.pathGoal = -1;
                this._steerOut.x = intent.goal.x;
                this._steerOut.z = intent.goal.z;
                const dx = intent.goal.x - position.x;
                const dz = intent.goal.z - position.z;
                const distance = Math.sqrt(dx * dx + dz * dz);
                this._steerOut.speedScale = distance < 1.2 ? distance / 1.2 : 1;
                return distance > 0.3;
            } else {
                if (agent.pathGoal !== goal) {
                    if (agent.pathGoal >= 0) this.ventRuntime.goalChanged(agent);
                    agent.pathGoal = goal;
                    agent.pathReady = false;
                    this.paths.cancel(agent.id);
                    const start = agent.navNode >= 0 ? agent.navNode : goal;
                    // canVent agents may plan through the ducts (flank, retreat, some patrol legs)
                    this.paths.request({ agentId: agent.id, start, goal, sizeClass: agent.navClass, ventMask: this.ventRuntime.maskFor(agent) });
                    this.stats.pathRequests += 1;
                }
                if (!agent.pathReady) {
                    const path = this.paths.get(agent.id);
                    if (path === null) {
                        // Pending (≤ 1 frame): head straight for the goal meanwhile.
                        this._steerOut.x = intent.goal.valid ? intent.goal.x : this.graph.x[goal];
                        this._steerOut.z = intent.goal.valid ? intent.goal.z : this.graph.z[goal];
                        this._steerOut.speedScale = 1;
                        return true;
                    }
                    agent.pathReady = true;
                    if (path.length === 0) {
                        follower.count = 0;
                        return false; // unreachable: the brain sees NO_PATH and picks another goal
                    }
                    // a duct on the way: the follower walks to its entry, the vent runtime takes over there
                    const floorCount = this.ventRuntime.splitPath(agent, path, path.length);
                    follower.setFromNodes(this.graph, path, floorCount);
                    if (intent.goal.valid && floorCount === path.length) {
                        const last = path[path.length - 1];
                        const ex = intent.goal.x - this.graph.x[last];
                        const ez = intent.goal.z - this.graph.z[last];
                        if (ex * ex + ez * ez > 0.25) follower.appendPoint(intent.goal.x, intent.goal.z);
                    }
                    follower.needsRepull = true;
                }
                if (follower.count === 0) return false;
            }
        }
        if (follower.repullDue(dt, agent.tier === 0 ? 0.3 : 0.6) && this.scheduler.takeRay()) {
            follower.repull(position.x, position.z, agent.radius * MOVE_RADIUS_RATIO, this._thickClear, 3);
        }
        const out = follower.steer(position.x, position.z, Math.max(speed, 0.1), agent.locoProfile.decel, this._steerOut);
        return !out.done;
    }

    /** MOVE.FLOW: straight at the player when the way is clear, else the flow field's next hops. */
    _followFlow(agent, dt, speed) {
        const position = agent.group.position;
        const player = this.player;
        const dx = player.x - position.x;
        const dz = player.z - position.z;
        const distance = Math.sqrt(dx * dx + dz * dz);
        if (distance < DIRECT_CHASE_RANGE && this.losGrid.thickClear(position.x, position.z, player.x, player.z, agent.radius * MOVE_RADIUS_RATIO)) {
            this._steerOut.x = player.x;
            this._steerOut.z = player.z;
            this._steerOut.speedScale = 1;
            return distance > 0.3;
        }
        const follower = agent.follower;
        agent.flowAge += dt;
        if (agent.flowNode !== agent.navNode || agent.flowAge >= FLOW_REFRESH || follower.count === 0) {
            agent.flowNode = agent.navNode;
            agent.flowAge = 0;
            if (agent.navNode < 0 || this.paths.flowSource(agent.navClass) !== player.node) {
                this._steerOut.x = player.x;
                this._steerOut.z = player.z;
                this._steerOut.speedScale = 1;
                return true;
            }
            if (!Number.isFinite(this.paths.flowDistance(agent.navClass, agent.navNode))) {
                // the player is out of reach for this body (2 m door, locked arena): hold, do not push
                follower.count = 0;
                return false;
            }
            follower.fillFromFlow(this.graph, this.paths, agent.navClass, agent.navNode, 3);
            follower.appendPoint(player.x, player.z);
            follower.needsRepull = true;
        }
        if (follower.repullDue(dt, 0.3) && this.scheduler.takeRay()) {
            follower.repull(position.x, position.z, agent.radius * MOVE_RADIUS_RATIO, this._thickClear, 3);
        }
        const out = follower.steer(position.x, position.z, Math.max(speed, 0.1), agent.locoProfile.decel, this._steerOut);
        return !out.done;
    }

    _applyHeading(agent) {
        // Facing only through the heading (headingTowards convention), never Object3D.lookAt.
        agent.group.rotation.y = agent.heading;
    }

    /** Boss jump arcs (visual), queen summons (legacy rules). */
    _bossExtras(agent, delta, passive) {
        const definition = agent.definition;
        const position = agent.group.position;
        // a pounce in flight owns the height (combat._leap)
        if (agent.airborne) return;
        const floorY = bossGroundY(agent.radius, this.world.floorY ?? 0);
        const engaged = agent.aiState === AI_STATES.CHASE || agent.aiState === AI_STATES.ATTACK;
        if (definition.jumper) {
            if (agent.jumpTimer < 0) agent.jumpTimer = 2.4 + agent.rng.float() * 2;
            const jumping = engaged && !passive && agent.jumpTimer > 1.9;
            position.y = jumping
                ? clampBossJumpY(floorY, agent.jumpTimer - 1.9, 1.1, floorY, agent.ceilY ?? this.world.ceilingY ?? 6.85, agent.radius)
                : floorY;
        } else {
            position.y = floorY;
        }
        if (definition.summons && engaged && !passive && agent.summonsLeft > 0) {
            agent.summonTimer -= delta;
            if (agent.summonTimer <= 0 && this._countForClear() < 12) {
                agent.summonsLeft -= 2;
                for (let index = 0; index < 2; index += 1) {
                    const offset = new THREE.Vector3((index ? 1 : -1) * 2.2, 0, 1.5);
                    this.spawn("crawler", position.clone().add(offset), false, {
                        squadId: agent.squadId,
                        investigate: { x: this.player.x, z: this.player.z },
                    });
                }
                agent.summonTimer = 8;
                this.audio?.alienCry(true);
            }
        }
    }

    // ------------------------------------------------------------ animation (doc 03, 13.4–13.5)

    _updateFrustum() {
        const camera = this.ctx?.camera;
        this._frustumValid = false;
        if (!camera?.projectionMatrix || !camera.matrixWorldInverse) return;
        this._projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        this._frustum.setFromProjectionMatrix(this._projScreen);
        this._frustumValid = true;
    }

    /**
     * Room of the agent's body for the room LOD: the walk-grid room at its position (−1 in
     * door passages, which always count as visible) — never the nav node's room, which may
     * lie behind the wall of a doorway.
     */
    _bodyRoom(agent) {
        return this._roomIndexOf(agent.group.position);
    }

    /** Visible room (ctx.visibility) or unknown; true without room visibility. */
    _roomVisible(agent) {
        const visibility = this.ctx?.visibility;
        if (!visibility?.isRoomVisible || agent.inVent) return true;
        const room = this._bodyRoom(agent);
        return room < 0 || visibility.isRoomVisible(room);
    }

    /** Visible room or a neighbour of the camera's room (AI LOD input); true without room visibility. */
    _roomActive(agent) {
        const visibility = this.ctx?.visibility;
        if (!visibility?.isRoomActive) return true;
        const room = this._bodyRoom(agent);
        return room < 0 || visibility.isRoomActive(room);
    }

    /** In the camera frustum (bounding sphere of the model); true without a camera. */
    _inView(agent) {
        if (!this._frustumValid) return false;
        const sphere = this._cullSphere;
        const template = agent.rig?.template;
        sphere.center.copy(agent.group.position);
        sphere.radius = (template?.boundingSphere.radius ?? agent.radius * 2) + 0.5;
        return this._frustum.intersectsSphere(sphere);
    }

    /** Attack pose weights: the telegraphed attack (crouch over the windup, strike), else the legacy cycle. */
    _poseWeights(agent, out) {
        // C3: an attack in progress drives the pose (ai/runtime/combat.js poseOf)
        if (this.combat.poseOf(agent, out)) return out;
        const definition = agent.definition;
        let crouch = 0;
        let strike = 0;
        if (agent.legacyStalker) {
            if (agent.stalkerState === STALKER_STATES.WARNING) {
                crouch = 1 - Math.max(0, agent.stalkerTimer) / Math.max(0.05, definition.warningDuration);
            } else if (agent.stalkerState === STALKER_STATES.JUMP) {
                strike = 1;
            }
        }
        const since = this.clock - agent.strikeAt;
        if (since >= 0 && since < 0.45) strike = Math.max(strike, since < 0.1 ? since / 0.1 : 1 - (since - 0.1) / 0.35);
        out.crouch = crouch;
        out.strike = strike;
        // Glow charges for the stalker's warning and right after a ranged spit.
        out.charged = crouch > 0.35 || (Boolean(definition.ranged) && since >= 0 && since < 0.15);
        return out;
    }

    /** Rig input of one agent (contact planes, airborne, look, breathing, poses). */
    _fillDrive(agent) {
        const drive = this.drive;
        const definition = agent.definition;
        const position = agent.group.position;
        const floorY = this.world.floorY ?? 0;
        drive.floorY = floorY;
        drive.ceilingY = Number.isFinite(agent.ceilY) ? agent.ceilY : this.world.ceilingY ?? 6.85;
        if (agent.inVent) {
            drive.airborne = true; // climbing into / dropping out of a grate: legs folded
        } else if (agent.legacyStalker) {
            drive.airborne = agent.stalkerState === STALKER_STATES.JUMP || agent.stalkerState === STALKER_STATES.RETURN;
        } else {
            drive.airborne = agent.airborne || (Boolean(definition.jumper) && position.y > bossGroundY(agent.radius, floorY) + 0.15);
        }
        const tier = agent.tier ?? 0;
        drive.full = tier <= 1;
        const player = this.player;
        const engaged = agent.legacyStalker
            ? agent.stalkerState !== STALKER_STATES.PATROL
            : (agent.awareness ?? 0) >= 0.6 && Boolean(agent.perception?.losClear);
        drive.lookValid = engaged;
        drive.lookX = player.x;
        drive.lookY = player.y - 0.25;
        drive.lookZ = player.z;
        drive.scanYaw = agent.headYaw ?? 0;
        drive.breath = agent.aiSub === S.DORMANT ? "dormant" : engaged || PURSUIT.has(agent.aiSub) ? "combat" : "calm";
        this._poseWeights(agent, drive);
        return drive;
    }

    _animateAgent(agent, delta) {
        const rig = agent.rig;
        if (!rig) return;
        const tier = agent.tier ?? 0;
        // T3, inside a duct, or in a room the portal pass hides this frame (01 §6.2, ctx.visibility)
        const hidden = tier >= 3 || agent.ventHidden || !this._roomVisible(agent);
        const group = agent.group;
        if (group.visible === hidden) group.visible = !hidden;
        const drive = this._fillDrive(agent);
        rig.setState(agent.hitTimer > 0, agent.burnRemaining > 0, drive.charged);
        if (hidden) {
            rig.fresh = true;
            return;
        }
        if (tier > 0 && !agent.animDue) return;
        const dt = tier > 0 ? agent.animDt || delta : delta;
        rig.setLod(tier >= 2 ? 2 : tier);
        rig.setShadow(tier === 0);
        // Off screen: skip the animation, locomotion runs on (doc 03, 13.5).
        if (this._frustumValid && !this._inView(agent)) {
            rig.fresh = true;
            return;
        }
        rig.update(dt, drive);
    }

    /** Legacy ceiling stalker cycle with v7 collision and senses. */
    _updateStalker(agent, delta, elapsed, player, passive) {
        const position = agent.group.position;
        const beforeX = position.x;
        const beforeZ = position.z;
        if (passive) {
            this._animate(agent, elapsed * 0.45);
        } else if (agent.stalkerState === STALKER_STATES.GROUND) {
            // C3: on the floor the slash is telegraphed (windup 0.3 s) instead of instant
            this.combat.stalkerGround(agent, delta, player, passive);
        } else {
            this._updateCeilingStalker(agent, delta, elapsed, player);
        }
        // C4: the stalker cycle knows one ceiling; v7 rooms have their own (3–14 m)
        if (agent.stalkerState === STALKER_STATES.PATROL) {
            const hunting = !passive && this._stalkerHunting(agent);
            if (!this._stalkerCeilingOk(position.x, position.z)) {
                // no ceiling to crawl on (shaft, arena, hangar): turn back, or drop and walk when hunting
                position.x = beforeX;
                position.z = beforeZ;
                if (hunting) this._stalkerDrop(agent);
                else agent.patrolDirection.multiplyScalar(-1);
            } else if (hunting && this._stalkerHuntStuck(agent, player)) {
                this._stalkerDrop(agent); // the ceiling route makes no progress: go on foot
            }
            if (agent.stalkerState === STALKER_STATES.PATROL) position.y = this._stalkerHangY(agent);
        } else if (agent.stalkerState === STALKER_STATES.RETURN) {
            const definition = agent.definition;
            const progress = Math.min(1, Math.max(0, 1 - agent.stalkerTimer / definition.returnDuration));
            position.y = (agent.returnStartY ?? position.y) + (this._stalkerHangY(agent) - (agent.returnStartY ?? position.y)) * progress;
        }
        agent.aiState = stalkerAiState(agent.stalkerState);
        agent.aiSub = agent.stalkerState === STALKER_STATES.PATROL ? S.AMBUSH : agent.aiState === AI_STATES.CHASE ? S.CHASE : S.ENGAGE;
        agent.heading = agent.group.rotation.y;
        agent.loco.x = position.x;
        agent.loco.z = position.z;
        if (agent.stalkerState === STALKER_STATES.WARNING || agent.stalkerState === STALKER_STATES.JUMP) this._noteContact();
    }

    // ------------------------------------------------------------ ceiling stalkers in hunt mode (GAME-3)

    /** Hunt ping for a ceiling stalker: alert (it leaps once in range) and a route to the player. */
    _huntStalker(agent) {
        if (agent.dead || !agent.legacyStalker) return;
        if (!(agent.huntUntil > this.clock)) {
            agent.huntBest = Infinity;
            agent.huntBestAt = this.clock;
        }
        agent.huntUntil = this.clock + STALKER_HUNT.seconds;
        agent.alertTimer = Math.max(agent.alertTimer ?? 0, PERCEPTION.soundAlertDuration);
    }

    _stalkerHunting(agent) {
        return agent.huntUntil > this.clock;
    }

    /**
     * Route of a hunting stalker (enemies.js hook): the flow field towards the player
     * (straight when the way is clear) → this._stalkerRouteDir (unit XZ). False when not
     * hunting or the player is out of reach for its size class.
     */
    _stalkerRoute(agent, delta) {
        if (!this._stalkerHunting(agent)) return false;
        const position = agent.group.position;
        const definition = agent.definition;
        const speed = agent.stalkerState === STALKER_STATES.GROUND ? definition.speed : definition.patrolSpeed ?? definition.speed;
        if (!this._followFlow(agent, delta, speed)) return false;
        const dx = this._steerOut.x - position.x;
        const dz = this._steerOut.z - position.z;
        const length = Math.sqrt(dx * dx + dz * dz);
        if (length < 1e-4) return false;
        const out = this._stalkerRouteDir;
        out.x = dx / length;
        out.z = dz / length;
        return true;
    }

    /** Graph distance of a hunting stalker to the player; true after stuckSeconds without progress. */
    _stalkerHuntStuck(agent, player) {
        const position = agent.group.position;
        const target = player.camera.position;
        const horizontal = Math.hypot(target.x - position.x, target.z - position.z);
        if (horizontal <= agent.definition.detectionRange) {
            agent.huntBestAt = this.clock;
            return false;
        }
        let distance = horizontal;
        if (agent.navNode >= 0 && this.paths.flowSource?.(agent.navClass) === this.player.node) {
            const flow = this.paths.flowDistance(agent.navClass, agent.navNode);
            if (Number.isFinite(flow)) distance = flow + agent.distToNode;
        }
        if (!(agent.huntBest < Infinity) || distance < agent.huntBest - STALKER_HUNT.progress) {
            agent.huntBest = distance;
            agent.huntBestAt = this.clock;
            return false;
        }
        return this.clock - agent.huntBestAt > STALKER_HUNT.stuckSeconds;
    }

    /** Drops from the ceiling straight down (legacy JUMP arc) and lands in GROUND. */
    _stalkerDrop(agent) {
        const definition = agent.definition;
        const position = agent.group.position;
        const floorY = bossGroundY(agent.radius, this.world.floorY ?? 0);
        agent.stalkerState = STALKER_STATES.JUMP;
        agent.jumpElapsed = 0;
        agent.jumpStart = (agent.jumpStart ?? new THREE.Vector3()).copy(position);
        agent.jumpTarget = (agent.jumpTarget ?? new THREE.Vector3()).set(position.x, floorY, position.z);
        const velocity = calculateBallisticVelocity(agent.jumpStart, agent.jumpTarget, definition.jumpDuration, definition.jumpForce);
        agent.jumpVelocity = (agent.jumpVelocity ?? new THREE.Vector3()).set(velocity.x, velocity.y, velocity.z);
        agent.huntBest = Infinity;
        agent.huntBestAt = this.clock;
        this.stats.stalkerDrops = (this.stats.stalkerDrops ?? 0) + 1;
    }

    /**
     * May a stalker on the floor climb back now (combat.stalkerGround)? Not where the
     * ceiling cannot be crawled on (hangar, shaft, arena), nor while it hunts (in hunt
     * mode it keeps after the player on foot and slashes, GAME-3).
     */
    _stalkerMayReturn(agent) {
        const position = agent.group.position;
        if (!this._stalkerCeilingOk(position.x, position.z)) return false;
        return !this._stalkerHunting(agent);
    }

    /** Hits taken this frame (projectiles) → brain.onDamaged (awareness ≥ 0.9, source direction). */
    _reactToDamage() {
        const ctx = this.brainCtx;
        for (let i = 0; i < this.agents.length; i += 1) {
            const agent = this.agents[i];
            if (agent.hp < this._hpBefore[i] - 1e-6) {
                this._noteContact();
                if (!agent.legacyStalker && !agent.dead) this.brain.onDamaged(agent, this.player.x, this.player.z, ctx);
                if (agent.legacyStalker) agent.alertTimer = PERCEPTION.soundAlertDuration;
            }
        }
    }

    damageEnemy(enemy, damage, source = "external") {
        // a ram stunned against a wall takes × 2 (doc 03, 10.2)
        if (enemy && enemy.vulnerableUntil > this.clock) damage *= 2;
        const killed = super.damageEnemy(enemy, damage, source);
        if (!enemy || !(damage > 0)) return killed;
        this.combat.onDamaged(enemy, damage, source);
        if (!enemy.dead) this._voice(enemy, "hurt", 0.7);
        enemy.hitTimer = Math.max(enemy.hitTimer ?? 0, HIT_FLASH);
        if (enemy.dead) enemy.overkill = Math.max(enemy.overkill ?? 0, -enemy.hp);
        const position = enemy.group.position;
        enemy.rig?.flinch(position.x - this.player.x, position.z - this.player.z);
        if (!enemy.dead) {
            enemy.frameDamage = (enemy.frameDamage ?? 0) + damage;
            this._checkStagger(enemy, false);
        }
        if (!enemy.legacyStalker && enemy.brain && !enemy.dead) {
            this.brainCtx.now = this.clock;
            this.brain.onDamaged(enemy, this.player.x, this.player.z, this.brainCtx);
        }
        return killed;
    }

    /**
     * STAGGER (doc 03, 11): ≥ 25 % max HP in one hit or one shotgun blast → 0.4 s, it
     * interrupts a wind-up; bosses only from a weak point (≥ 8 %, 1× per 10 s).
     */
    _checkStagger(agent, weak) {
        if (agent.dead || agent.legacyStalker || this.clock < (agent.staggerReadyAt ?? 0)) return false;
        const boss = Boolean(agent.definition.boss);
        if (boss) {
            if (!weak || agent.frameDamage < STAGGER.bossRatio * agent.maxHp) return false;
            agent.timers.stun = STAGGER.bossSeconds;
            agent.staggerReadyAt = this.clock + STAGGER.bossImmunity;
            return true;
        }
        if (agent.frameDamage < STAGGER.ratio * agent.maxHp) return false;
        agent.timers.stun = STAGGER.seconds;
        agent.staggerReadyAt = this.clock + STAGGER.immunity;
        return true;
    }

    // ------------------------------------------------------------ hits (doc 03, 11)

    /**
     * Player projectiles against the hit spheres of the agents near each segment
     * (agent hash), earliest hit along the segment wins; armour and weak points scale
     * the damage; flash, flinch, burning, stagger.
     */
    _collidePlayerProjectiles(player) {
        const projectiles = player.projectiles;
        if (!projectiles?.length) return;
        const agents = this.agents;
        const ids = this._hitIds;
        const info = this._hitInfo;
        // swarm members spread up to ~3 m from the centroid when they surround the player
        const reach = Math.max(this._maxRadius * 3 + 1.5, this._swarmCount ? 4.5 : 0);
        for (let p = 0; p < projectiles.length; p += 1) {
            const projectile = projectiles[p];
            if (projectile.dead) continue;
            const a = projectile.previousPosition || projectile.mesh.position;
            const b = projectile.mesh.position;
            const mx = (a.x + b.x) * 0.5;
            const mz = (a.z + b.z) * 0.5;
            const half = Math.sqrt((b.x - a.x) * (b.x - a.x) + (b.z - a.z) * (b.z - a.z)) * 0.5;
            const found = this.hash.query(mx, mz, half + reach, ids);
            let best = null;
            let bestT = 2;
            let bestSphere = "";
            // The segment–sphere test of ai/runtime/hits.js#segmentSphereT, written out here:
            // ten numbers per call would be boxed at the call boundary for every sphere of
            // every candidate (PERF-4: 0.25 MB/s under sustained fire). Same arithmetic, same
            // order; enemy-rig.test.js compares the two.
            const ax = a.x;
            const ay = a.y;
            const az = a.z;
            const dx = b.x - ax;
            const dy = b.y - ay;
            const dz = b.z - az;
            const lengthSq = dx * dx + dy * dy + dz * dz;
            const projectileRadius = projectile.radius;
            for (let k = 0; k < found; k += 1) {
                const agent = agents[ids[k]];
                if (!agent || agent.dead || agent.inVent || !agent.rig) continue;
                const spheres = agent.rig.updateHitSpheres();
                for (let i = 0; i < spheres.length; i += 1) {
                    const sphere = spheres[i];
                    const r = sphere.r + projectileRadius;
                    const ox = ax - sphere.x;
                    const oy = ay - sphere.y;
                    const oz = az - sphere.z;
                    const c = ox * ox + oy * oy + oz * oz - r * r;
                    let t = -1;
                    if (c <= 0) {
                        t = 0; // the segment starts inside the sphere
                    } else if (lengthSq >= 1e-12) {
                        const along = ox * dx + oy * dy + oz * dz;
                        if (along <= 0) {
                            const disc = along * along - lengthSq * c;
                            if (disc >= 0) {
                                const hit = (-along - Math.sqrt(disc)) / lengthSq;
                                if (hit >= 0 && hit <= 1) t = hit;
                            }
                        }
                    }
                    if (t >= 0 && t < bestT) {
                        bestT = t;
                        best = agent;
                        bestSphere = sphere.name;
                    }
                }
            }
            if (!best) continue;
            projectile.dead = true;
            const velocity = projectile.velocity;
            hitMultiplier(best.definition, bestSphere, best.heading ?? best.group.rotation.y, velocity?.x ?? 0, velocity?.z ?? 0, info);
            let damage = projectile.damage * info.mult;
            if (best.swarm) {
                // one projectile kills one mite (doc 03, 10.2: the pulse rifle kills 1 member per shot)
                best.rig.killSphere(bestSphere);
                damage = best.definition.swarm.memberHp;
                info.front = false;
            } else if (best.vulnerableUntil > this.clock) {
                // a ram stunned against a wall: × 2 from every side, no armour
                damage = projectile.damage * (best.attackDefs?.charge?.stunDamageMult ?? 2);
                info.front = false;
            }
            best.hp -= damage;
            this.combat.onDamaged(best, damage, projectile.weapon ?? "player");
            if (best.hp > 0) this._voice(best, "hurt", 0.6);
            best.lastDamageSource = projectile.weapon ?? "player";
            best.frameDamage += damage;
            if (info.weak) best.frameWeak = true;
            best.hitTimer = HIT_FLASH;
            best.rig.flinch(velocity?.x ?? 0, velocity?.z ?? 0);
            const hx = a.x + (b.x - a.x) * bestT;
            const hy = a.y + (b.y - a.y) * bestT;
            const hz = a.z + (b.z - a.z) * bestT;
            this._hitPoint ??= new THREE.Vector3();
            this._hitPoint.set(hx, hy, hz);
            this.effects.push(createParticleBurst(this.scene, {
                position: this._hitPoint,
                color: info.front && best.definition.armor ? 0xb8c4cc : projectile.mesh.material.color,
                count: this.quality === "high" ? 9 : 4,
                speed: 3.4,
                life: 0.42,
                size: 0.1,
                gravity: 4,
                random: () => this._random(),
            }));
            if (projectile.burnDuration > 0) {
                const ignited = !(best.burnRemaining > 0);
                best.burnRemaining = Math.max(best.burnRemaining, projectile.burnDuration);
                best.burnDamage = Math.max(best.burnDamage, projectile.burnDamage);
                if (ignited && best.hp > 0) this.combat.onIgnited(best); // burning panic (doc 03, 11)
            }
            this.audio?.hit();
            this.callbacks.onHit?.(best.hp <= 0);
            if (best.hp <= 0) {
                best.dead = true;
                best.overkill = -best.hp;
            }
        }
        // one stagger check per agent and frame (a shotgun blast counts as one hit)
        for (let i = 0; i < agents.length; i += 1) {
            const agent = agents[i];
            if (agent.frameDamage > 0 && !agent.dead) this._checkStagger(agent, agent.frameWeak);
        }
    }

    /** Acid projectile without a light (doc 03, 16.4): emissive sphere + additive glow sprite. */
    _acquireAcid(boss) {
        const key = boss ? "boss" : "normal";
        for (let i = 0; i < this.acidPool.length; i += 1) {
            if (this.acidPool[i].key !== key) continue;
            const pooled = this.acidPool[i];
            this.acidPool.splice(i, 1);
            pooled.mesh.visible = true;
            return pooled;
        }
        const radius = boss ? 0.24 : 0.17;
        const mesh = new THREE.Mesh(
            getVisuals().getGeometry(`acid-${key}`, () => new THREE.SphereGeometry(radius, 7, 6)),
            effectMaterial("acid"),
        );
        mesh.add(createGlowSprite(0x8dff1f, boss ? 1.2 : 0.8, 0.8));
        return { key, mesh, velocity: new THREE.Vector3(), life: 0, damage: 0, radius: boss ? 0.35 : 0.25 };
    }

    // ------------------------------------------------------------ deaths (doc 03, 11)

    /**
     * Removes dead agents: AI bookkeeping, a corpse (or gibs after an explosive or
     * shotgun overkill > 40 HP), score, drops, boss flag; legacy callbacks unchanged.
     */
    _removeDeadEnemies(player) {
        let removed = 0;
        const floorY = this.world.floorY ?? 0;
        for (let i = 0; i < this.enemies.length; i += 1) {
            const agent = this.enemies[i];
            if (!agent.dead) continue;
            removed += 1;
            if (agent.inVent) this.ventRuntime.release(agent); // the body drops under its grate
            const position = agent.group.position;
            const { x, z } = position;
            const definition = agent.definition;
            const baseScore = Math.round(definition.score * (agent.scoreMultiplier ?? 1));
            if (!agent._removed) {
                agent._removed = true;
                this.squads.remove(agent.id);
                this.paths.cancel(agent.id);
                this.agentById.delete(agent.id);
            }
            if (!agent._announced && !agent.silentDeath) {
                agent._announced = true;
                this.signals.emit("death", x, z, null, agent.id, null, null);
                this.noise?.emit("creature", x, z, NOISE.creatureRadius, NOISE.creatureLoudness, "enemy");
                this.bus?.emit(EVENTS.enemyKilled, {
                    id: agent.id,
                    type: agent.type,
                    label: definition.label,
                    elite: agent.elite,
                    boss: Boolean(definition.boss),
                    baseScore,
                    x,
                    z,
                });
                this._noteContact();
            }
            if (agent.feedRoom !== null && agent.feedRoom !== undefined) this.combat.stopFeeding(agent, definition.feeding?.restoreSeconds ?? 1);
            if (agent.silentDeath) {
                // a sessile shrieker withers when the sector is cleared: no score, no corpse burst
                agent.rig?.dispose();
                continue;
            }
            const gib = (agent.overkill ?? 0) > GIB.overkill && GIB.sources.has(agent.lastDamageSource);
            this._deathEffect(position, definition.color, Boolean(definition.boss), gib && !agent.swarm);
            if (agent.rig?.noCorpse) {
                agent.rig.die();
                agent.rig.dispose();
            } else if (agent.rig && !gib) {
                agent.group.visible = true;
                const rng = this._deathRng;
                agent.rig.die({ floorY, roll: (rng.float() * 2 - 1) * DEATH_TILT, pitch: (rng.float() * 2 - 1) * DEATH_TILT * 0.4 });
                this.corpses.add(agent.rig, { x, z, type: agent.type, id: agent.id });
            } else if (agent.rig) {
                agent.rig.dispose();
            } else {
                disposeObject3D(agent.group);
            }
            if (this.callbacks.onKill) {
                this.callbacks.onKill({ type: agent.type, label: definition.label, elite: agent.elite, boss: Boolean(definition.boss), baseScore });
            } else {
                player?.addScore?.(baseScore);
            }
            if (agent.elite && this._random() < FEATURES.drops.eliteChance) this.callbacks.onDrop?.(position.clone());
            if (this.audio?.enemyVoice) this._voice(agent, "death", definition.boss ? 1 : 0.8, true);
            else this.audio?.enemyDeath(definition.boss);
            if (definition.boss) this.bossDefeated = true;
        }
        if (removed) {
            let write = 0;
            for (let read = 0; read < this.enemies.length; read += 1) {
                const agent = this.enemies[read];
                if (!agent.dead) {
                    this.enemies[write] = agent;
                    write += 1;
                }
            }
            this.enemies.length = write;
            this._notifyCount();
        }
    }

    /** Death burst; gibs (fragments) only for an explosive or shotgun overkill (doc 03, 11). */
    _deathEffect(position, color, large, gib = false) {
        const baseCount = this.quality === "high" ? VISUALS.particles.deathHigh : VISUALS.particles.deathLow;
        this.effects.push(createParticleBurst(this.scene, {
            position,
            color,
            count: Math.round(baseCount * (large ? 1.6 : 1) * (gib ? 1 : 0.6)),
            speed: large ? 7 : 4,
            life: large ? 1.4 : 0.8,
            size: large ? 0.24 : 0.15,
            gravity: 5,
            random: () => this._random(),
        }));
        if (gib) this._gibs(position, color, large);
    }

    _gibs(position, color, large) {
        const group = new THREE.Group();
        const material = effectMaterial("fragment", { color, large });
        const pieces = [];
        const count = large ? 12 : 7;
        for (let index = 0; index < count; index += 1) {
            const mesh = new THREE.Mesh(
                getVisuals().getGeometry(`gib-${large ? "large" : "small"}`, () => new THREE.TetrahedronGeometry(large ? 0.3 : 0.18)),
                material,
            );
            mesh.scale.setScalar(0.7 + this._random() * 0.6);
            mesh.position.set(
                position.x + (this._random() - 0.5) * 0.7,
                position.y + (this._random() - 0.5) * 0.7,
                position.z + (this._random() - 0.5) * 0.7,
            );
            group.add(mesh);
            pieces.push({
                mesh,
                velocity: new THREE.Vector3((this._random() - 0.5) * 6, 2 + this._random() * 5, (this._random() - 0.5) * 6),
                spin: new THREE.Vector3(this._random(), this._random(), this._random()).multiplyScalar(8),
            });
        }
        this.scene.add(group);
        const floorY = this.world.floorY ?? 0;
        this.effects.push({
            object: group,
            pieces,
            life: large ? 1.7 : 1.1,
            maxLife: large ? 1.7 : 1.1,
            update(delta) {
                this.life -= delta;
                this.pieces.forEach((piece) => {
                    piece.velocity.y -= delta * 9;
                    piece.mesh.position.addScaledVector(piece.velocity, delta);
                    if (piece.mesh.position.y < floorY + 0.05) {
                        piece.mesh.position.y = floorY + 0.05;
                        piece.velocity.multiplyScalar(0.4);
                        piece.velocity.y = Math.abs(piece.velocity.y) * 0.3;
                    }
                    piece.mesh.rotation.x += piece.spin.x * delta;
                    piece.mesh.rotation.y += piece.spin.y * delta;
                    piece.mesh.rotation.z += piece.spin.z * delta;
                });
                material.emissiveIntensity = Math.max(0, (2 * this.life) / this.maxLife);
                return this.life > 0;
            },
            dispose() {
                disposeObject3D(this.object);
            },
        });
    }

    // ------------------------------------------------------------ C3: bosses, swarms, voices

    /**
     * Boss of the v7 population (doc 03, 9.3 and 10.3): one boss, a composite group
     * (BOSS_GROUPS) or a boss with an escort (S1: alpha + 4 crawlers), in the arena.
     */
    _spawnBoss() {
        this.bossSpawned = true;
        const arena = this.world.bossArena;
        const center = arena ? arena.center : { x: 0, z: 0 };
        const boss = this.threats.boss;
        const group = BOSS_GROUPS[boss];
        const types = [];
        if (group) group.members.forEach((member) => {
            for (let i = 0; i < member.count; i += 1) types.push(member.type);
        });
        else if (boss) types.push(boss);
        let squadId = -1;
        const place = (type, angle, ring) => {
            const definition = combatDefinition(type);
            let x = center.x + Math.sin(angle) * ring;
            let z = center.z + Math.cos(angle) * ring;
            if (ring > 0 && !this._isFreeSpot(x, z, definition?.radius ?? 1)) {
                x = center.x;
                z = center.z;
            }
            const agent = this.spawn(type, new THREE.Vector3(x, 0, z), false, squadId >= 0 ? { squadId } : null);
            if (agent && squadId < 0) squadId = agent.squadId;
            return agent;
        };
        types.forEach((type, index) => place(type, index === 0 ? 0 : ((index - 1) / Math.max(1, types.length - 1)) * Math.PI * 2 + 0.6, index === 0 ? 0 : 3.4));
        let escortIndex = 0;
        Object.entries(this.threats.bossEscort ?? {}).forEach(([type, count]) => {
            for (let i = 0; i < count; i += 1) {
                place(type, (escortIndex / Math.max(1, count)) * Math.PI * 2 + 0.3, 3.2);
                escortIndex += 1;
            }
        });
        this.callbacks.onBoss?.(group?.label ?? combatDefinition(boss)?.label ?? boss);
        this.audio?.bossAlarm();
    }

    /** HUD count = what still has to die for the sector (sessile shriekers do not). */
    _notifyCount() {
        this.callbacks.onCount?.(this._countForClear());
    }

    /** Sector cleared: sessile types wither (no score, no kill event). */
    _witherSessile() {
        for (let i = 0; i < this.enemies.length; i += 1) {
            const agent = this.enemies[i];
            if (agent.dead || agent.countsForClear !== false) continue;
            agent.dead = true;
            agent.silentDeath = true;
            agent.hp = 0;
        }
    }

    /** Swarm members (ai/swarm-sim.js): boids around the centroid, bites, HP ↔ living members. */
    _swarmStep(agent, dt, player, passive) {
        const sim = agent.swarm;
        const ctx = this._swarmCtx;
        const position = agent.group.position;
        const target = player.camera.position;
        ctx.cx = position.x;
        ctx.cz = position.z;
        ctx.cvx = agent.vx ?? 0;
        ctx.cvz = agent.vz ?? 0;
        ctx.px = target.x;
        ctx.pz = target.z;
        const near = Math.hypot(target.x - position.x, target.z - position.z) <= SWARM_ENGAGE_RANGE;
        const fighting = agent.aiSub === S.ENGAGE || agent.aiSub === S.CHASE;
        ctx.mode = !passive && fighting && near ? SWARM_MODE.ENGAGE : (agent.speed ?? 0) > 0.3 ? SWARM_MODE.MOVE : SWARM_MODE.CALM;
        ctx.move = (agent.tier ?? 0) <= 1 ? this._swarmMove : null;
        const bites = stepSwarm(sim, dt, ctx);
        if (bites > 0 && !passive) {
            const nibble = agent.attackDefs?.nibble;
            player.damage(Math.round(bites * (nibble?.damage ?? 2) * (agent.damageMultiplier ?? 1)), this._source(agent));
            agent.strikeAt = this.clock;
            this.combat.stats.strikes += bites;
            this._noteContact();
        }
        // HP ↔ living members (burning, explosions and tests lower the HP, hits kill mites)
        const memberHp = agent.definition.swarm?.memberHp ?? 8;
        const alive = Math.max(0, Math.ceil(agent.hp / memberHp - 1e-6));
        if (sim.aliveCount > alive) trimMembers(sim, alive);
        if (agent.hp > sim.aliveCount * memberHp) agent.hp = sim.aliveCount * memberHp;
        if (sim.aliveCount === 0 && !agent.dead) {
            agent.hp = 0;
            agent.dead = true;
        }
        agent.swarmMoving = movingMembers(sim);
    }

    /**
     * Footsteps (T0 within 12 m, ≤ 4 per frame) and calm idle sounds of nearby agents
     * (doc 03, 14). Nothing without audio.enemyVoice.
     */
    _footsteps(agent, dt) {
        if (!this.audio?.enemyVoice || (agent.tier ?? 0) !== 0 || agent.inVent) return;
        const position = agent.group.position;
        const dx = this.player.x - position.x;
        const dz = this.player.z - position.z;
        const distance = Math.sqrt(dx * dx + dz * dz);
        const speed = agent.swarm ? Math.min(4, agent.swarmMoving ?? 0) : agent.speed ?? 0;
        if (speed > 0.3 && distance <= STEP_HEARING && this._stepsThisFrame < MAX_STEPS_PER_FRAME) {
            agent.stepAccum = (agent.stepAccum ?? 0) + speed * dt;
            const length = STEP_LENGTH[agent.family] ?? 1;
            if (agent.stepAccum >= length) {
                agent.stepAccum -= length;
                this._stepsThisFrame += 1;
                this._voice(agent, "step", Math.min(1, 0.4 + speed / 6), true);
            }
        }
        if (distance <= 15 && !PURSUIT.has(agent.aiSub) && this.clock >= (agent.idleVoiceAt ?? 0)) {
            agent.idleVoiceAt = this.clock + 5 + this._voiceRng.float() * 6;
            if (agent.idleVoiceAt > 0 && this.clock > 0.5) this._voice(agent, "idle", 0.6, true);
        }
    }

    /** Positional enemy voice (audio.enemyVoice), throttled per agent for alert / hurt. */
    _voice(agent, event, intensity = 1, force = false, inVent = Boolean(agent?.inVent && agent?.ventHidden)) {
        const audio = this.audio;
        if (!audio?.enemyVoice || !agent) return;
        const gap = VOICE_GAP[event];
        if (gap && !force) {
            agent.voiceGates ??= {};
            if (this.clock < (agent.voiceGates[event] ?? -Infinity)) return;
            agent.voiceGates[event] = this.clock + gap;
        }
        const position = agent.group.position;
        const voice = this._voicePos ??= { x: 0, y: 0, z: 0 };
        voice.x = position.x;
        voice.y = agent.inVent ? position.y : (this.world.floorY ?? 0) + Math.min(2.2, agent.radius * 1.4 + 0.3);
        voice.z = position.z;
        audio.enemyVoice(agent.family, event, voice, intensity, inVent);
    }

    /** Small particle burst (dust, acid splash, sparks); the effect pools come with D9. */
    _effectBurst(position, color, life = 0.5, count = 8) {
        this.effects.push(createParticleBurst(this.scene, {
            position,
            color,
            count: this.quality === "high" ? count : Math.max(2, Math.ceil(count / 2)),
            speed: 3,
            life,
            size: 0.12,
            gravity: 4,
            random: () => this._random(),
        }));
    }

    _updatePacing(delta, player) {
        const pacing = this.pacing;
        const living = this._countForClear();
        if (this.started && pacing.wantsReinforcements(delta, this.clock, living, this.bossSpawned)) {
            const config = FEATURES.reinforcements;
            const position = player.camera.position;
            // v7: they rattle out of grates ≥ 20 m away by graph, out of sight (doc 03, 9.3)
            const viaVents = this.ventRuntime.reinforce(
                "crawler",
                config.crawlers,
                config.minDistance,
                this._rootRng().fork(`reinforcement-${pacing.reinforcementWaves}`),
                position,
            );
            const points = viaVents >= 0 ? [] : this._navSpawnPool().filter((point) => (
                Math.hypot(point.x - position.x, point.z - position.z) >= config.minDistance
                && this._isFreeSpot(point.x, point.z, ENEMY_TYPES.crawler.radius)
                && !this._sightClear(point.x, 1.2, point.z, position.x, position.y - LOS.playerHeadOffset, position.z)
            ));
            if (viaVents > 0) {
                pacing.reinforced();
                this.reinforcementWaves = pacing.reinforcementWaves;
                this.callbacks.onReinforcements?.(viaVents);
            } else if (viaVents === 0) {
                pacing.retry(5);
            } else if (!points.length) {
                pacing.retry(5);
            } else {
                const rng = this._rootRng().fork(`reinforcement-${pacing.reinforcementWaves}`);
                let spawned = 0;
                for (let index = 0; index < config.crawlers && points.length; index += 1) {
                    const pick = points.splice(Math.floor(rng.float() * points.length), 1)[0];
                    // Drawn by the noise: investigate where the shooting was (doc 03, 9.3).
                    if (this.spawn("crawler", pick, false, { investigate: { x: position.x, z: position.z } })) spawned += 1;
                }
                pacing.reinforced();
                this.reinforcementWaves = pacing.reinforcementWaves;
                if (spawned) this.callbacks.onReinforcements?.(spawned);
            }
        }
        // Hunt mode (doc 03, 8.9): the last enemies look for the player; ceiling stalkers
        // crawl to it along the graph (GAME-3), bosses keep their arena.
        if (this.started && pacing.huntDue(this.clock, living)) {
            for (let i = 0; i < this.enemies.length; i += 1) {
                const agent = this.enemies[i];
                if (agent.dead || agent.definition.boss || agent.countsForClear === false) continue;
                if (agent.legacyStalker) this._huntStalker(agent);
                else this.brain.huntPing(agent, this.brainCtx);
            }
        }
    }

    _recordStats(aiMs, perceptionMs) {
        const stats = this.stats;
        const slot = stats.frames % STATS_WINDOW;
        stats.aiMs[slot] = aiMs;
        stats.perceptionMs[slot] = perceptionMs;
        stats.frames += 1;
        stats.lastLosRays = this.scheduler.rays;
        if (this.scheduler.rays > stats.maxLosRays) stats.maxLosRays = this.scheduler.rays;
        stats.lastAstar = (this.paths.frame?.searches ?? 0) + this.scheduler.astar;
        if (stats.lastAstar > stats.maxAstar) stats.maxAstar = stats.lastAstar;
        stats.lastDijkstra = this.hearing.frame.dijkstra + this.scheduler.dijkstra;
        const window = stats.pathRequestsWindow;
        window.push(this.clock, stats.pathRequests);
        while (window.length > 4 && this.clock - window[0] > 1) window.splice(0, 2);
    }

    // ------------------------------------------------------------ queries (doc 03, 3.1)

    getNearest(position, range) {
        let nearest = null;
        let nearestDistance = range;
        for (let i = 0; i < this.enemies.length; i += 1) {
            const enemy = this.enemies[i];
            if (enemy.dead || enemy.inVent) continue;
            const distance = enemy.group.position.distanceTo(position);
            if (distance < nearestDistance) {
                nearest = enemy;
                nearestDistance = distance;
            }
        }
        return nearest;
    }

    /**
     * Nearest enemy the turret can see (A2): the nearest living enemy outside the ducts
     * within `range` (distanceTo) with a clear AI-grid line and, on v7, a clear
     * world.collision line (closed doors block); null otherwise. One LOS check per
     * candidate, nearest first (stable for equal distances), no allocation.
     */
    getNearestVisible(position, range) {
        let hits = this._visibleHits;
        let dist = this._visibleDist;
        if (!hits) hits = this._visibleHits = [];
        if (!dist || dist.length < this.enemies.length) dist = this._visibleDist = new Float64Array(Math.max(16, this.enemies.length * 2));
        let count = 0;
        for (let i = 0; i < this.enemies.length; i += 1) {
            const enemy = this.enemies[i];
            if (enemy.dead || enemy.inVent) continue;
            const distance = enemy.group.position.distanceTo(position);
            if (distance > range) continue;
            let slot = count;
            while (slot > 0 && dist[slot - 1] > distance) {
                hits[slot] = hits[slot - 1];
                dist[slot] = dist[slot - 1];
                slot -= 1;
            }
            hits[slot] = enemy;
            dist[slot] = distance;
            count += 1;
        }
        let found = null;
        for (let i = 0; i < count; i += 1) {
            const enemy = hits[i];
            const target = enemy.group.position;
            if (!this.losGrid.hasLineOfSight(position.x, position.z, target.x, target.z, 0.1)) continue;
            if (this._doorSight && !this.collision.hasLineOfSight(position.x, position.z, target.x, target.z, 0)) continue;
            found = enemy;
            break;
        }
        for (let i = 0; i < count; i += 1) hits[i] = null;
        return found;
    }

    /**
     * Motion tracker input (A4, PERF-4): the living enemies as
     * { position, boss, ceiling, inVent, speed, family }. The returned array and its
     * entries are reused by every call (no allocation per frame): they are valid only
     * until the next call, consumers (hud.updateRadar, minimap#collectMarkers) read them
     * at once and never keep them. `position` is the enemy's live group.position.
     * @returns {Array<{ position: THREE.Vector3, boss: boolean, ceiling: boolean, inVent: boolean, speed: number, family: string }>}
     */
    getRadarEntities() {
        const out = this._radarOut ?? (this._radarOut = []);
        const pool = this._radarPool ?? (this._radarPool = []);
        let count = 0;
        for (let i = 0; i < this.enemies.length; i += 1) {
            const enemy = this.enemies[i];
            if (enemy.dead) continue;
            let entry = pool[count];
            if (!entry) {
                entry = { position: null, boss: false, ceiling: false, inVent: false, speed: 0, family: "" };
                pool[count] = entry;
            }
            entry.position = enemy.group.position;
            entry.boss = Boolean(enemy.definition.boss);
            entry.ceiling = Boolean(enemy.definition.ceilingStalker) && (
                enemy.stalkerState === STALKER_STATES.PATROL
                || enemy.stalkerState === STALKER_STATES.WARNING
            );
            entry.inVent = Boolean(enemy.inVent);
            entry.speed = enemy.speed ?? 0;
            entry.family = enemy.family;
            out[count] = entry;
            count += 1;
        }
        out.length = count;
        return out;
    }

    /**
     * Minimap contacts (doc 03 §3.1, A3): { x, z, kind, moving, inVent, ageSeconds,
     * countsForClear }. countsForClear = the enemy keeps the sector from being cleared
     * (false for the sessile shriekers). Same reuse contract as getRadarEntities: the
     * array and the entries are valid until the next call.
     */
    getMinimapContacts() {
        const out = this._contactOut ?? (this._contactOut = []);
        const pool = this._contactPool ?? (this._contactPool = []);
        let count = 0;
        for (let i = 0; i < this.enemies.length; i += 1) {
            const enemy = this.enemies[i];
            if (enemy.dead) continue;
            let entry = pool[count];
            if (!entry) {
                entry = { x: 0, z: 0, kind: "enemy", moving: false, inVent: false, ageSeconds: 0, countsForClear: true };
                pool[count] = entry;
            }
            entry.x = enemy.group.position.x;
            entry.z = enemy.group.position.z;
            entry.kind = enemy.definition.boss ? "boss" : enemy.family === "swarm" ? "swarm" : "enemy";
            entry.moving = (enemy.speed ?? 0) > 0.3;
            entry.inVent = Boolean(enemy.inVent);
            entry.ageSeconds = 0;
            entry.countsForClear = enemy.countsForClear !== false;
            out[count] = entry;
            count += 1;
        }
        out.length = count;
        return out;
    }

    /** AiStats (doc 03, 3.1) + the doc 05 fields (perceptionMsAvg, pathRequestsPerSecond). */
    getAiStats() {
        const stats = this.stats;
        const frames = Math.min(stats.frames, STATS_WINDOW);
        let sum = 0;
        let max = 0;
        let perception = 0;
        for (let i = 0; i < frames; i += 1) {
            sum += stats.aiMs[i];
            perception += stats.perceptionMs[i];
            if (stats.aiMs[i] > max) max = stats.aiMs[i];
        }
        const byState = {};
        Object.values(AI_STATES).forEach((state) => {
            byState[state] = 0;
        });
        let total = 0;
        let ceiling = 0;
        let moved = 0;
        let inVent = 0;
        this.enemies.forEach((enemy) => {
            if (enemy.dead) return;
            total += 1;
            byState[enemy.aiState] = (byState[enemy.aiState] ?? 0) + 1;
            if (enemy.inVent) inVent += 1;
            if (enemy.definition.ceilingStalker) {
                ceiling += 1;
                return;
            }
            if (enemy.maxDisplacement > MOVED_THRESHOLD) moved += 1;
        });
        const window = stats.pathRequestsWindow;
        const span = window.length >= 4 ? window[window.length - 2] - window[0] : 0;
        const requests = window.length >= 4 ? window[window.length - 1] - window[1] : 0;
        return {
            version: "v7",
            total,
            agents: total,
            ceiling,
            byState,
            byTier: [...this.scheduler.byTier],
            movedSinceSpawn: moved,
            perceptionMsAvg: frames ? perception / frames : 0,
            pathRequestsPerSecond: span > 0 ? requests / span : 0,
            losRays: stats.lastLosRays ?? 0,
            maxLosRays: stats.maxLosRays,
            losBudget: this.scheduler.budget.losRays,
            astar: stats.lastAstar ?? 0,
            maxAstar: stats.maxAstar,
            dijkstra: stats.lastDijkstra ?? 0,
            aiMsAvg: frames ? sum / frames : 0,
            aiMsMax: max,
            inVent,
            heard: this._heardCount,
            perceptionEnabled: this.perceptionEnabled,
            graceRemaining: this.graceRemaining,
            hunt: this.pacing.hunt,
            navNodes: this.graph.N,
            acid: this.acidProjectiles.length,
            corpses: this.corpses.count,
            puddles: this.combat.puddles.length,
            combat: { ...this.combat.stats },
            attacking: this.enemies.reduce((sum, enemy) => sum + (!enemy.dead && enemy.attack ? 1 : 0), 0),
            vents: this.ventRuntime.summary(),
            lockedDoors: this._doorLocks,
        };
    }

    resetAiStats() {
        this.stats.frames = 0;
        this.stats.maxLosRays = 0;
        this.stats.maxAstar = 0;
        this.stats.aiMs.fill(0);
        this.stats.perceptionMs.fill(0);
    }

    /** Debug/test: provokes the enemy as if it saw the player (ceiling stalker: warning). */
    debugProvoke(enemy) {
        if (!enemy || enemy.dead) return false;
        if (enemy.legacyStalker) {
            enemy.alertTimer = 5;
            enemy.stalkerState = STALKER_STATES.WARNING;
            enemy.stalkerTimer = 0.15;
            return true;
        }
        const p = enemy.perception;
        p.awareness = 1;
        p.losClear = true;
        p.lastVisionAt = this.clock;
        p.lastSeenAt = this.clock;
        p.lastStimulusAt = this.clock;
        enemy.awareness = 1;
        return true;
    }

    /**
     * Test API (doc 03, 18.2): sends the agent to the nearest grate and through the duct to
     * the farthest exit (./vents.js). null on maps without vents or for agents that cannot.
     */
    forceVentRoute(enemy) {
        return this.ventRuntime.forceRoute(enemy);
    }

    /** Graph distance (m) between two points for the test API (A* on the AI graph, class 0). */
    pathDistance(ax, az, bx, bz) {
        const graph = this.graph;
        const a = graph.nearestNode(ax, az);
        const da = graph.lastNearestDist;
        const b = graph.nearestNode(bx, bz);
        const db = graph.lastNearestDist;
        if (a < 0 || b < 0) return Infinity;
        if (a === b) return Math.hypot(bx - ax, bz - az);
        const length = graph.astar(a, b, { sizeClass: 0 });
        return length > 0 ? graph.lastPathCost + da + db : Infinity;
    }

    /** Sound distance along the graph (what hearing uses) from a source to a listener point. */
    soundDistance(sx, sz, lx, lz) {
        const graph = this.graph;
        const state = graph.createSearchState();
        const source = graph.nearestNode(sx, sz);
        if (source < 0) return Infinity;
        graph.dijkstraBounded([source, graph.lastNearestDist], Infinity, SOUND_SEARCH, state);
        const listener = graph.nearestNode(lx, lz);
        if (listener < 0 || !state.reached(listener)) return Infinity;
        return state.dist(listener) + graph.lastNearestDist;
    }

    dispose() {
        this.combat.dispose();
        this.enemies.forEach((enemy) => enemy.rig?.dispose());
        super.dispose();
        this.corpses.dispose();
        this.agents.length = 0;
        this.agentById.clear();
        this.squads.clear();
    }
}

/**
 * providers.enemies (doc 05, 3.4), installed by ai/install.js.
 * @param {object} ctx GameContext
 * @param {object} world WorldData
 * @param {object} config LEVEL_CONFIGS[i]
 * @param {object} callbacks EnemyCallbacks
 * @param {"high"|"low"} quality
 */
export function createEnemyManager(ctx, world, config, callbacks, quality) {
    const manager = new EnemyManagerV7(ctx.scene, config, world, quality, ctx.audio, callbacks, ctx);
    manager.lights = ctx.lights;
    return manager;
}
