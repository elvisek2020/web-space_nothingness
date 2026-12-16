// [B] v7 station generator entry point (02 §7, §8).
//
// generateStation(layout, sector, seed, options) → StationPlan (pure data).
// G1–G11 topology (lattice, reservations, rooms, doors, types, zones), G12
// features, G13 interior, G14 walk grid, G15 navigation, G16 colliders and
// G17 validation (V1–V16). Up to maxAttempts attempts with derived seeds, then
// the fallback blueprint (fallback.js).
//
// Determinism: core/rng.js (integer mulberry32) with labelled forks, integer
// cells, sorted output.
// Pure module: no three, no DOM, no wall clock, no platform randomness and no
// trigonometry in topology (05 §4.1 rules 1 and 2).

import { createRng, hashSeed } from "../../core/rng.js";
import { DECK_LETTERS, WORLD_GEN } from "../../config/world.js";
import { GenerationError, countCells, createPlanGrid, isPassable, rectD, rectW } from "./plan-grid.js";
import { buildCorridorGraph, createLattice, paintCorridors } from "./lattice.js";
import { arenaCandidates, buildReservation, chooseStart, placeArena, reserveMajors } from "./reserve.js";
import { assignTypes, carveRooms, hullSidesOf } from "./rooms.js";
import { computeDistances, finalizeZones, placeDoors, repairReachability } from "./openings.js";
import { barrelSlotCap, barrelSlotsClearOfNav, finishFeatures, planFixedFeatures, weaponSlot } from "./features.js";
import { planCover, planGrates, planLightAnchors, planProps, planSigns, planVentLinks, planWindows, propKey } from "./interior.js";
import { buildWalkGrid, reachMask, walkIndex } from "./walk.js";
import {
    buildNav,
    createGraph,
    dijkstra,
    distToPoint,
    nodeOfPoint,
    planCeilingAnchors,
    planPatrolRoutes,
    planSpawn,
} from "./nav.js";
import { buildColliders } from "./walls.js";
import { generateFallback } from "./fallback.js";
import { ALL_CHECKS, B0_CHECKS, validatePlan, zoneGraphCycles } from "./validate.js";

export const GENERATOR_VERSION = WORLD_GEN.version;
const ARENA_CANDIDATE_LIMIT = 8;

/** uint32 seed of attempt k (02 §7): attempt 0 uses the level seed itself. */
export function attemptSeed(seed, attempt) {
    return attempt === 0 ? createRng(seed).seed : hashSeed(seed, attempt);
}

function buildTopology(ctx, root, topoRoot) {
    const { layout, params } = ctx;
    const rLattice = topoRoot.fork("lattice");
    const rRooms = topoRoot.fork("rooms");
    const rDoors = topoRoot.fork("doors");
    const rTypes = root.fork("types");

    // G1, G2
    const lat = createLattice(layout, params, rLattice);
    ctx.lat = lat;
    // G3, G4 (each arena candidate gets its own reservation and corridor graph)
    ctx.start = chooseStart(lat, params, rLattice, ctx.options.startSide ?? null);
    const candidates = arenaCandidates(lat, ctx.start, layout, rLattice);
    let found = false;
    for (const cand of candidates.slice(0, ARENA_CANDIDATE_LIMIT)) {
        const arena = placeArena(lat, cand, layout, params, rLattice);
        if (!arena) continue;
        const majors = reserveMajors(lat, ctx.start, arena, layout, params, rLattice);
        const reservation = buildReservation(lat, ctx.start, arena, majors);
        if (!buildCorridorGraph(lat, reservation, layout, params, rLattice)) continue;
        ctx.arena = arena;
        ctx.majors = majors;
        found = true;
        break;
    }
    if (!found) throw new GenerationError("G3/G4: no arena placement with a connected corridor graph");

    // G5
    ctx.grid = createPlanGrid(layout.width, layout.depth);
    ctx.corr = paintCorridors(ctx.grid, lat);
    // G6
    ctx.rooms = carveRooms(ctx, rRooms);
    for (const room of ctx.rooms) room.hullSides = hullSidesOf(ctx.grid, room.rect);
    // G7, G8
    ctx.doors = [];
    placeDoors(ctx, rDoors);
    ctx.removedRooms = repairReachability(ctx);
    // G9, G10
    computeDistances(ctx);
    ctx.warnings.push(...assignTypes(ctx, rTypes));
    // G11
    const { rooms, doors } = finalizeZones(ctx);
    ctx.roomPlans = rooms;
    ctx.doorPlans = doors;
}

function latticeOut(lat) {
    if (!lat) return null;
    return {
        nx: lat.nx,
        nz: lat.nz,
        xs: lat.xs.slice(),
        zs: lat.zs.slice(),
        mainV: lat.mainV,
        mainH: lat.mainH,
        removedNode: lat.removedNode,
        segments: lat.segments.map((s) => ({
            index: s.index,
            orientation: s.orientation,
            line: s.line,
            span: s.span,
            a: s.a,
            b: s.b,
            stub: s.stub,
            main: s.main,
            cls: s.cls,
            width: s.width,
            zoneIndex: s.zoneIndex,
        })),
    };
}

function emptyPlanShape(ctx) {
    return {
        version: ctx.params.version,
        generator: "v7",
        sector: ctx.sector,
        seed: ctx.seed,
        attempt: ctx.attempt,
        attemptSeed: ctx.attemptSeed,
        fallback: false,
        layout: ctx.layout,
        grid: ctx.grid ?? null,
        lattice: latticeOut(ctx.lat),
        rooms: [],
        doors: [],
        startRoom: -1,
        bossRoom: -1,
        // Filled by buildInterior (G12–G16) once the topology validates.
        features: null,
        interior: null,
        walk: null,
        nav: null,
        patrolRoutes: [],
        ceilingAnchors: [],
        spawn: null,
        colliders: [],
        stats: null,
        validation: null,
    };
}

function computeStats(plan, ctx) {
    let corridorLength = 0;
    for (const z of plan.rooms) {
        if (z.zone === "room") continue;
        corridorLength += Math.max(rectW(z.rect), rectD(z.rect));
    }
    return {
        walkableArea: countCells(plan.grid, isPassable),
        roomCount: plan.rooms.filter((r) => r.zone === "room").length,
        zoneCount: plan.rooms.length,
        doorCount: plan.doors.length,
        loops: zoneGraphCycles(plan).cycles,
        corridorLength,
        removedRooms: ctx.removedRooms ?? 0,
        majorRooms: ctx.majors ? ctx.majors.length : 0,
        criticalPath: ctx.metrics?.criticalPath ?? 0,
        maxPath: ctx.metrics?.maxPath ?? 0,
        navNodes: plan.nav ? plan.nav.nodes.length : 0,
        navEdges: plan.nav ? plan.nav.edges.length : 0,
        wallBoxes: ctx.wallCount ?? 0,
        propColliders: ctx.propCount ?? 0,
        props: plan.interior ? plan.interior.props.length : 0,
        lightAnchors: plan.interior ? plan.interior.anchors.length : 0,
        spawnPoints: plan.spawn ? plan.spawn.points.length : 0,
        patrolRoutes: plan.patrolRoutes.length,
        propRepairs: ctx.propRepairs ?? 0,
    };
}

const round3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : v);

/** Fixed targets that must stay reachable at clearance 0.68 (G14 repair loop). */
function blockedTargets(plan, features, walk, reach) {
    const out = [];
    const test = (x, z, zone) => {
        const k = walkIndex(walk, x, z);
        if (k < 0 || !reach[k]) out.push({ x, z, zone });
    };
    if (features.objective) test(features.objective.interact.x, features.objective.interact.z, features.objective.roomIndex);
    if (features.airlock) test(features.airlock.interact.x, features.airlock.interact.z, features.airlock.roomIndex);
    test(features.arena.center.x, features.arena.center.z, plan.bossRoom);
    for (const d of plan.doors) test(d.x, d.z, d.a);
    // Arena: both doors → centre with clearance 1.5 (V4, boss).
    const arena = plan.rooms[plan.bossRoom];
    const ck = walkIndex(walk, features.arena.center.x, features.arena.center.z);
    for (const di of arena.doorIds) {
        const d = plan.doors[di];
        const mask = reachMask(walk, walkIndex(walk, d.x, d.z), 1.5, (k) => walk.roomIndex[k] === arena.index + 1);
        if (ck < 0 || !mask[ck]) out.push({ x: features.arena.center.x, z: features.arena.center.z, zone: arena.index, arena: true });
    }
    return out;
}

/**
 * G12–G16 on a valid topology. Fills features, interior, walk, nav, patrol
 * routes, ceiling anchors, spawn and colliders; ctx gets metrics and counts.
 */
function buildInterior(plan, ctx, root) {
    const rInterior = root.fork("interior");
    const rFeatures = root.fork("features");
    const rNav = root.fork("nav");
    const fixed = planFixedFeatures(plan, ctx);
    const features = fixed.features;
    const ictx = {
        plan,
        layout: ctx.layout,
        params: ctx.params,
        options: ctx.options,
        sector: ctx.sector,
        deckLetter: ctx.deckLetter,
        features,
        walk: null,
        reach: null,
    };
    const windows = planWindows(plan, ictx, rInterior.fork("windows"));
    ictx.windows = windows; // arena wall lights keep off the windows (R5)

    // G13 + G14 with the repair loop (props blocking fixed targets are removed, ≤ 3 repairs).
    const removed = new Set();
    let props;
    let landmarks;
    ctx.propRepairs = 0;
    for (let pass = 0; ; pass++) {
        ({ props, landmarks } = planProps(plan, ictx, fixed.keepouts, fixed.fixedProps, rInterior.fork("props"), removed));
        const walk = buildWalkGrid(plan.grid, props);
        const start = features.playerStart;
        ictx.walk = walk;
        ictx.reach = reachMask(walk, walkIndex(walk, start.x, start.z), 0.68);
        const { missingAnchors } = finishFeatures(plan, ictx, rFeatures);
        if (pass >= 3) break;
        const blocked = blockedTargets(plan, features, walk, ictx.reach);
        const before = removed.size;
        for (const t of blocked) {
            for (const p of props) {
                if (p.roomIndex !== t.zone || p.kind === "terminal") continue;
                if (t.arena ? p.kind === "pillar" : Math.abs(p.x - t.x) <= 3 + p.w / 2 && Math.abs(p.z - t.z) <= 3 + p.d / 2) removed.add(propKey(p));
            }
        }
        for (const zi of missingAnchors) for (const p of props) if (p.roomIndex === zi && p.kind !== "terminal") removed.add(propKey(p));
        if (removed.size === before) break;
        ctx.propRepairs++;
    }
    const { walk } = ictx;

    const anchors = planLightAnchors(plan, ictx, rInterior.fork("lights"));
    const grates = planGrates(plan, ictx, rInterior.fork("vents")).map((g) => ({ ...g, arena: g.arena === true }));
    const cover = planCover(plan, ictx, props);

    // G15
    const nav = buildNav(plan, ictx);
    const graph = createGraph(nav.nodes.length, nav.edges);
    const startNode = nav.nodes.findIndex((n) => n.kind === "start");
    const bossNode = nav.nodes.findIndex((n) => n.kind === "boss");
    const fromStart = dijkstra(graph, startNode);
    const distFromStart = (x, z) => distToPoint(fromStart, walk, nav.nodes, x, z);
    let maxPath = 0;
    for (const n of nav.nodes) if (Number.isFinite(fromStart.dist[n.index])) maxPath = Math.max(maxPath, fromStart.dist[n.index]);
    let criticalPath = 0;
    if (features.objective) {
        const t = features.objective.interact;
        const tn = nodeOfPoint(walk, nav.nodes, t.x, t.z);
        const fromTerminal = tn.node >= 0 ? dijkstra(graph, tn.node) : null;
        let toDoor = Infinity;
        if (fromTerminal) {
            for (const n of nav.nodes) {
                if (n.kind === "door" && plan.doors[n.doorIndex].lockGroup === "arena") toDoor = Math.min(toDoor, fromTerminal.dist[n.index] + tn.extra);
            }
        }
        criticalPath = distFromStart(t.x, t.z) + toDoor;
    }
    ctx.metrics = { criticalPath: round3(criticalPath), maxPath: round3(maxPath), toArena: round3(fromStart.dist[bossNode]) };
    features.weaponSlot = weaponSlot(plan, ictx, distFromStart, Number.isFinite(criticalPath) ? criticalPath : maxPath, rFeatures.fork("weapon"));
    // Barrels (1 × 1 m dynamic colliders) never block a nav edge: same candidates and
    // rng stream as the provisional pick, filtered by the walking lanes of the graph.
    features.barrelSlots = barrelSlotsClearOfNav(plan, ictx, rFeatures.fork("barrels"), barrelSlotCap(ctx.options), nav);
    const patrolRoutes = planPatrolRoutes(plan, nav, graph, rNav.fork("patrol"));
    const spawn = planSpawn(plan, ictx, fromStart, nav.nodes);
    const ceilingAnchors = planCeilingAnchors(plan, ictx);

    // Vent links need walking distances between grates.
    const grateNode = grates.map((g) => nodeOfPoint(walk, nav.nodes, g.x, g.z));
    const fromGrate = new Map();
    const pathDist = (a, b) => {
        const na = grateNode[a.id];
        const nb = grateNode[b.id];
        if (na.node < 0 || nb.node < 0) return Infinity;
        if (!fromGrate.has(a.id)) fromGrate.set(a.id, dijkstra(graph, na.node));
        return fromGrate.get(a.id).dist[nb.node] + na.extra + nb.extra;
    };
    const ventLinks = planVentLinks(grates, ctx.layout, pathDist);

    // Direction signs: first step of the shortest path towards each target.
    const fromTarget = new Map();
    const firstStep = (from, target) => {
        if (from === target) return -1;
        if (!fromTarget.has(target)) fromTarget.set(target, dijkstra(graph, target));
        return fromTarget.get(target).prev[from];
    };
    const pointNode = (p) => (p ? nodeOfPoint(walk, nav.nodes, p.x, p.z).node : -1);
    const targets = [
        { id: "terminal", node: pointNode(features.objective?.interact), text: `TERMINÁL · ${features.objective?.label ?? ""}`.trim() },
        { id: "arena", node: bossNode, text: features.arena.label },
        { id: "escape", node: pointNode(features.escape), text: "ÚNIKOVÉ MODULY" },
        { id: "airlock", node: pointNode(features.airlock?.interact), text: "PŘECHODOVÁ KOMORA" },
        { id: "lift", node: startNode, text: "VÝTAH" },
    ].filter((t) => t.node >= 0);
    const signs = planSigns(plan, ictx, nav, firstStep, targets);

    // G16
    const built = buildColliders(plan, props);
    ctx.wallCount = built.wallCount;
    ctx.propCount = built.propCount;

    plan.features = features;
    plan.interior = { props, anchors, windows, signs, landmarks, cover, grates, ventLinks };
    plan.walk = walk;
    plan.nav = nav;
    plan.patrolRoutes = patrolRoutes;
    plan.ceilingAnchors = ceilingAnchors;
    plan.spawn = spawn;
    plan.colliders = built.colliders;
}

/**
 * One generation attempt (G1–G17). Never throws for expected generation
 * failures: returns a plan with validation.ok === false instead.
 * options.topologySeed (fallback) seeds lattice, rooms and doors separately.
 */
export function generateAttempt(layout, sector, seed, attempt, options = {}) {
    const params = options.params ?? WORLD_GEN;
    const ctx = {
        layout,
        sector,
        seed,
        attempt,
        attemptSeed: attemptSeed(seed, attempt),
        options,
        params,
        deckLetter: DECK_LETTERS[sector - 1] ?? "X",
        warnings: [],
    };
    const root = createRng(ctx.attemptSeed);
    const topoRoot = options.topologySeed !== undefined ? createRng(options.topologySeed) : root;
    try {
        buildTopology(ctx, root, topoRoot);
    } catch (err) {
        if (!(err instanceof GenerationError)) throw err;
        const failed = emptyPlanShape(ctx);
        failed.validation = { ok: false, errors: [err.message], warnings: ctx.warnings };
        return failed;
    }
    const plan = emptyPlanShape(ctx);
    plan.rooms = ctx.roomPlans;
    plan.doors = ctx.doorPlans;
    plan.startRoom = ctx.startRoom.index;
    plan.bossRoom = ctx.arenaRoom.index;
    plan.stats = computeStats(plan, ctx);
    // Topology first: a failed topology skips G12–G16.
    const topology = validatePlan(plan, { layout, params, options, checks: B0_CHECKS });
    if (!topology.ok || options.topologyOnly) {
        plan.validation = topology;
        plan.validation.warnings.push(...ctx.warnings);
        return plan;
    }
    try {
        buildInterior(plan, ctx, root);
    } catch (err) {
        if (!(err instanceof GenerationError)) throw err;
        plan.validation = { ok: false, errors: [err.message], warnings: ctx.warnings };
        return plan;
    }
    plan.stats = computeStats(plan, ctx);
    plan.validation = validatePlan(plan, { layout, params, options, checks: ALL_CHECKS });
    plan.validation.warnings.push(...ctx.warnings);
    return plan;
}

/**
 * Generate a sector station: attempts 0…maxAttempts−1 with derived seeds, then
 * the fallback blueprint (02 §8.3). When even the fallback fails (a code bug),
 * options.throwOnFailure (tests, debug) throws; otherwise the fallback plan is
 * returned with validation.ok === false and the caller logs it.
 * @param {object} layout sector layout (config/level-layouts.js LEVEL_LAYOUTS[sector − 1], v7 keys)
 * @param {number} sector 1-based sector number
 * @param {number} seed level seed (any finite number)
 * @param {{ survivors?: number, airlock?: boolean, oxygenZone?: boolean, escape?: boolean,
 *           enemies?: number, barrels?: number, pickups?: number, ammoPickups?: number,
 *           spawnSafeRadius?: number, maxAttempts?: number, params?: object,
 *           fallback?: boolean, throwOnFailure?: boolean }} [options]
 */
export function generateStation(layout, sector, seed, options = {}) {
    const params = options.params ?? WORLD_GEN;
    const maxAttempts = Math.max(1, options.maxAttempts ?? params.maxAttempts);
    const log = [];
    let last = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const plan = generateAttempt(layout, sector, seed, attempt, options);
        if (plan.validation.ok) {
            plan.validation.warnings.unshift(...log);
            return plan;
        }
        log.push(`attempt ${attempt}: ${plan.validation.errors.slice(0, 3).join("; ")}`);
        if (!last || plan.rooms.length > 0) last = plan;
    }
    if (options.fallback === false) {
        last.validation.warnings.unshift(...log);
        return last;
    }
    const fb = generateFallback(generateAttempt, layout, sector, seed, { ...options, firstAttempt: maxAttempts });
    fb.validation.warnings.unshift(...log);
    if (!fb.validation.ok && options.throwOnFailure) {
        throw new Error(`[world v7] S${sector} seed ${seed}: fallback blueprint failed: ${fb.validation.errors.slice(0, 5).join("; ")}`);
    }
    return fb;
}

/** Fallback blueprint of a sector (02 §8.3), see fallback.js. */
export function generateFallbackStation(layout, sector, seed, options = {}) {
    return generateFallback(generateAttempt, layout, sector, seed, options);
}
