// [B] Test API: world, layout, collision and walking (05 §1.6, §3.8, 02 §18.3).
// The factory reads ctx only inside the methods (importable and creatable in Node).
// F2 deleted the octagon methods (checkWallIntegrity, checkCornerIntegrity, getModules,
// getHub, isInsideModule); checkFloorIntegrity stays as an alias of checkWorldIntegrity.
import { GAME_CONFIG } from "../config.js";
import { gameplayColliders, isInsideAnyCollider } from "../collision.js";
import { visibilityFar } from "../world/install.js";
import { checkShellSealed } from "../world/integrity.js";

function playerPosition(ctx) {
    return { x: ctx.player.camera.position.x, z: ctx.player.camera.position.z };
}

/** Walks the player toward (x, z) for up to `seconds` at 60 steps/s, strafing past jambs. */
function walkToward(ctx, x, z, seconds = 2) {
    const { player } = ctx;
    const steps = Math.ceil(seconds * 60);
    const speed = GAME_CONFIG.player.speed / 60;
    let stuckFrames = 0;
    for (let index = 0; index < steps; index += 1) {
        const beforeX = player.camera.position.x;
        const beforeZ = player.camera.position.z;
        const dx = x - beforeX;
        const dz = z - beforeZ;
        const length = Math.hypot(dx, dz) || 1;
        if (length < 0.35) break;
        const fx = dx / length;
        const fz = dz / length;
        player.moveBy(fx * speed, fz * speed);
        const moved = Math.hypot(
            player.camera.position.x - beforeX,
            player.camera.position.z - beforeZ,
        );
        if (moved < speed * 0.15) {
            stuckFrames += 1;
            // Strafe left/right to slip past jambs / corner catches.
            const side = stuckFrames % 2 === 0 ? 1 : -1;
            player.moveBy(-fz * speed * side, fx * speed * side);
            player.moveBy(fx * speed, fz * speed);
        } else {
            stuckFrames = 0;
        }
    }
    return playerPosition(ctx);
}

const zoneOf = (room) => room.zone ?? (room.kind === "corridor" || room.kind === "junction" ? room.kind : "room");
const round3 = (value) => Math.round(value * 1000) / 1000;

/** Nav graph of a world (ids → index, adjacency without vent-only edges), cached per world. */
const navCache = new WeakMap();
function navGraph(world) {
    let graph = navCache.get(world);
    if (graph) return graph;
    const nodes = world.nav?.nodes ?? [];
    const indexById = new Map(nodes.map((node, index) => [node.id, index]));
    const adjacency = nodes.map(() => []);
    for (const edge of world.nav?.edges ?? []) {
        if (edge.ventOnly) continue;
        const a = indexById.get(edge.from);
        const b = indexById.get(edge.to);
        if (a === undefined || b === undefined) continue;
        const cost = Number.isFinite(edge.cost) ? edge.cost : Math.hypot(nodes[a].x - nodes[b].x, nodes[a].z - nodes[b].z);
        adjacency[a].push([b, cost]);
        adjacency[b].push([a, cost]);
    }
    graph = { nodes, indexById, adjacency };
    navCache.set(world, graph);
    return graph;
}

/** Dijkstra from `source` (O(n²), test code only): { dist, prev }. */
function shortestPaths(graph, source) {
    const count = graph.nodes.length;
    const dist = new Float64Array(count).fill(Infinity);
    const prev = new Int32Array(count).fill(-1);
    const done = new Uint8Array(count);
    if (source < 0) return { dist, prev };
    dist[source] = 0;
    for (;;) {
        let best = -1;
        for (let index = 0; index < count; index += 1) {
            if (!done[index] && dist[index] < Infinity && (best < 0 || dist[index] < dist[best])) best = index;
        }
        if (best < 0) break;
        done[best] = 1;
        for (const [next, cost] of graph.adjacency[best]) {
            const value = dist[best] + cost;
            if (value < dist[next]) {
                dist[next] = value;
                prev[next] = best;
            }
        }
    }
    return { dist, prev };
}

/** Node of a room nearest to its anchor (any node nearest to the anchor when the room has none). */
function roomNode(world, graph, roomId) {
    const room = world.rooms.find((item) => item.id === roomId);
    if (!room) return -1;
    const anchor = room.anchor ?? room.center;
    let best = -1;
    let bestDistance = Infinity;
    let fallback = -1;
    let fallbackDistance = Infinity;
    graph.nodes.forEach((node, index) => {
        const distance = Math.hypot(node.x - anchor.x, node.z - anchor.z);
        if (node.roomId === roomId && distance < bestDistance) {
            best = index;
            bestDistance = distance;
        }
        if (distance < fallbackDistance) {
            fallback = index;
            fallbackDistance = distance;
        }
    });
    return best >= 0 ? best : fallback;
}

/** Rooms reachable on foot from the start room (nav edges without ventOnly). */
function unreachableRooms(world) {
    const graph = navGraph(world);
    const source = roomNode(world, graph, world.startRoomId);
    const { dist } = shortestPaths(graph, source);
    const reached = new Set();
    graph.nodes.forEach((node, index) => {
        if (dist[index] < Infinity && node.roomId) reached.add(node.roomId);
    });
    return world.rooms.filter((room) => !reached.has(room.id)).map((room) => room.id);
}

/** Doors whose opening is not walkable for the player radius (unlocked doors only). */
function blockedDoors(world) {
    const collision = world.collision;
    const hooks = world.worldHooks?.doors;
    return world.doors
        .filter((door) => !hooks?.isLocked?.(door.id))
        .filter((door) => !collision.isWalkable(door.x, door.z) || collision.isBlocked(door.x, door.z, 0.45))
        .map((door) => door.id);
}

/**
 * Floor and hull check of the v7 grid world: every sampled walkable cell has floor
 * geometry under it (world.runtime.floorCoverage), every point 0.3 m past the edge of
 * the walkable floor lies in a collider or outside the bounds.
 */
function v7FloorAndLeaks(world, step) {
    const walk = world.walkGrid;
    const coverage = world.runtime?.floorCoverage ?? null;
    const collision = world.collision;
    const { bounds } = world;
    const stride = Math.max(1, Math.round(step / walk.cellSize));
    const holes = [];
    const leaks = [];
    let floorSamples = 0;
    const reach = walk.cellSize / 2 + 0.3;
    const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (let row = 0; row < walk.rows; row += 1) {
        for (let col = 0; col < walk.cols; col += 1) {
            const index = row * walk.cols + col;
            if (walk.cells[index] < 1) continue;
            const x = walk.originX + (col + 0.5) * walk.cellSize;
            const z = walk.originZ + (row + 0.5) * walk.cellSize;
            if (row % stride === 0 && col % stride === 0) {
                floorSamples += 1;
                if (coverage && coverage[index] !== 1 && holes.length < 50) holes.push({ x: round3(x), z: round3(z), reason: "no-floor" });
            }
            for (const [dx, dz] of offsets) {
                const nc = col + dx;
                const nr = row + dz;
                const outside = nc < 0 || nr < 0 || nc >= walk.cols || nr >= walk.rows || walk.cells[nr * walk.cols + nc] === 0;
                if (!outside) continue;
                const px = x + dx * reach;
                const pz = z + dz * reach;
                const outOfBounds = px < bounds.minX || px > bounds.maxX || pz < bounds.minZ || pz > bounds.maxZ;
                if (!outOfBounds && !collision.isBlocked(px, pz, 0.01) && leaks.length < 50) {
                    leaks.push({ x: round3(px), z: round3(pz) });
                }
            }
        }
    }
    if (!coverage) holes.push({ x: 0, z: 0, reason: "no-floor-coverage" });
    return { floorSamples, holes, leaks };
}

/** checkWorldIntegrity (05 §3.8). */
function worldIntegrity(world, options = {}) {
    const step = options.step ?? 1;
    const floor = v7FloorAndLeaks(world, step);
    const unreachable = unreachableRooms(world);
    const blocked = blockedDoors(world);
    // VIS-10: every zone outline outside the zone's own doors blocks sight and movement.
    const shell = checkShellSealed(world);
    return {
        ok: floor.holes.length === 0 && floor.leaks.length === 0 && unreachable.length === 0 && blocked.length === 0
            && shell.leaks.length === 0,
        floorSamples: floor.floorSamples,
        holes: floor.holes,
        leaks: floor.leaks,
        unreachableRooms: unreachable,
        blockedDoors: blocked,
        shellSamples: shell.samples,
        shellLeaks: shell.leaks,
    };
}

export function worldApi(ctx) {
    const world = () => ctx.level.world;
    const playerRoomId = () => {
        const { x, z } = playerPosition(ctx);
        return world().collision?.roomAt?.(x, z) ?? null;
    };
    return {
        getWorldSummary() {
            const levelWorld = world();
            const rooms = levelWorld.rooms ?? [];
            const corridorLength = rooms
                .filter((room) => zoneOf(room) === "corridor" || zoneOf(room) === "shaft")
                .reduce((sum, room) => sum + Math.max(room.bounds.maxX - room.bounds.minX, room.bounds.maxZ - room.bounds.minZ), 0);
            return {
                generator: levelWorld.generator,
                seed: levelWorld.seed,
                bounds: { ...levelWorld.bounds },
                size: { ...levelWorld.size },
                roomCount: rooms.filter((room) => zoneOf(room) === "room").length,
                zoneCount: rooms.length,
                doorCount: (levelWorld.doors ?? []).length,
                navNodeCount: (levelWorld.nav?.nodes ?? []).length,
                corridorLength: round3(corridorLength),
                startRoomId: levelWorld.startRoomId,
                bossRoomId: levelWorld.bossRoomId ?? null,
                genMs: levelWorld.genMs ?? 0,
                buildMs: levelWorld.buildMs ?? 0,
            };
        },
        getRooms() {
            const levelWorld = world();
            return (levelWorld.rooms ?? []).map((room) => ({
                id: room.id,
                kind: room.kind,
                label: room.label,
                center: { x: room.center.x, z: room.center.z },
                anchor: { x: room.anchor.x, z: room.anchor.z },
                bounds: { ...room.bounds },
                doors: [...(room.doors ?? [])],
                isStart: room.id === levelWorld.startRoomId,
                isBoss: room.id === levelWorld.bossRoomId,
                tags: [...(room.tags ?? [])],
                zone: zoneOf(room),
                type: room.type ?? null,
                area: room.area ?? null,
                ceilingY: room.ceilingY,
            }));
        },
        getDoors() {
            const levelWorld = world();
            const hooks = levelWorld.worldHooks?.doors ?? null;
            return (levelWorld.doors ?? []).map((door) => {
                const state = hooks?.getState?.(door.id) ?? "open";
                return {
                    id: door.id,
                    a: door.a,
                    b: door.b,
                    x: door.x,
                    z: door.z,
                    width: door.width,
                    axis: door.axis,
                    kind: door.kind,
                    variant: door.variant ?? null,
                    lockGroup: door.lockGroup ?? null,
                    locked: state === "locked",
                    open: state === "open",
                    openness: hooks?.getOpenness?.(door.id) ?? 1,
                };
            });
        },
        /** Points from the room node nearest to `fromRoomId`'s anchor to `toRoomId`'s anchor ([] = unreachable). */
        getNavPath(fromRoomId, toRoomId) {
            const levelWorld = world();
            const graph = navGraph(levelWorld);
            const source = roomNode(levelWorld, graph, fromRoomId);
            const target = roomNode(levelWorld, graph, toRoomId);
            if (source < 0 || target < 0) return [];
            const { dist, prev } = shortestPaths(graph, source);
            if (!(dist[target] < Infinity)) return [];
            const path = [];
            for (let node = target; node >= 0; node = prev[node]) path.push({ x: graph.nodes[node].x, z: graph.nodes[node].z });
            path.reverse();
            const room = levelWorld.rooms.find((item) => item.id === toRoomId);
            if (room?.anchor) path.push({ x: room.anchor.x, z: room.anchor.z });
            return path;
        },
        walkPath(points, secondsPerHop = 2.5) {
            (points ?? []).forEach((point) => walkToward(ctx, point.x, point.z, secondsPerHop));
            return playerPosition(ctx);
        },
        getPlayerRoomId: () => playerRoomId(),
        isInsideRoom: (roomId) => playerRoomId() === roomId,
        checkWorldIntegrity: (options = {}) => worldIntegrity(world(), options),
        /**
         * Room visibility (02 §18.3) plus render groups (B6). `{ refresh: true }` first recomputes
         * the portal traversal for the current camera (as the system "visibility" does each frame;
         * tickGame skips that realFrameOnly system), without rendering.
         */
        getVisibilityStats(options = {}) {
            const levelWorld = world();
            if (options?.refresh && levelWorld.visibility?.update && ctx.camera) {
                ctx.camera.updateMatrixWorld();
                levelWorld.visibility.update(ctx.camera, levelWorld.collision ?? null, visibilityFar(ctx.scene));
            }
            const stats = levelWorld.visibility?.stats?.() ?? null;
            const total = (levelWorld.rooms ?? []).length;
            return {
                enabled: Boolean(stats?.enabled),
                visibleRooms: stats ? stats.visibleRooms : total,
                totalRooms: stats ? stats.totalRooms : total,
                visibleGroups: stats?.visibleGroups ?? null,
                totalGroups: stats?.totalGroups ?? null,
                drawCallsEstimate: stats?.drawCallsEstimate ?? ctx.renderer?.info?.render?.calls ?? 0,
                currentRoomId: stats && stats.currentRoomIndex >= 0 ? levelWorld.rooms[stats.currentRoomIndex]?.id ?? null : null,
                frames: stats?.frames ?? 0,
            };
        },
        losForTest: (a, b) => world().collision.hasLineOfSight(a.x, a.z, b.x, b.z),
        /**
         * Sector objective flow (02 §10.1, §18.3): { current: { id, label, target } | null,
         * steps: [{ id, status }] } plus the tracker flags (terminalActivated, arenaSealed, …).
         * Without a tracker (no arena): { current: null, steps: [] }.
         */
        getObjectives() {
            const levelWorld = world();
            const tracker = levelWorld.worldHooks?.objectives ?? null;
            if (!tracker) return { current: null, steps: [] };
            const boards = levelWorld.runtime?.signs ?? null;
            return { ...tracker.state(), signTarget: boards?.target ?? null, signBoards: boards?.count ?? 0 };
        },
        /** Moves the player to the terminal's interaction point and presses E there (tryInteract). */
        activateTerminalForTest() {
            const levelWorld = world();
            const tracker = levelWorld.worldHooks?.objectives ?? null;
            const point = levelWorld.features?.objective?.interact ?? null;
            if (!tracker || !point) return false;
            ctx.player.camera.position.x = point.x;
            ctx.player.camera.position.z = point.z;
            return tracker.tryInteract(ctx.player);
        },
        /** Rooms the worldTracking system has seen the player in (v7; [] without the tracker). */
        getVisitedRoomIds: () => world().worldHooks?.tracking?.visitedIds() ?? [],
        /**
         * Minimap state (05 §3.8, 02 §14): { enabled, visible, expanded, playerRoomId, visitedRoomIds,
         * revealedRatio, markers: { objective, pickups, survivors }, drawCount, lastDrawMs } plus the
         * additive B5 counters. Without a minimap system: enabled false and empty values.
         */
        getMinimapState() {
            const minimap = ctx.level?.minimap ?? null;
            if (typeof minimap?.state === "function") return minimap.state();
            return {
                enabled: false,
                visible: false,
                expanded: false,
                playerRoomId: ctx.level?.world ? playerRoomId() : null,
                visitedRoomIds: [],
                revealedRatio: 0,
                markers: { objective: null, pickups: 0, survivors: 0 },
                drawCount: 0,
                lastDrawMs: 0,
            };
        },
        /** Opens (true), closes (false) or toggles (no argument) the station map; returns expanded. */
        toggleMap(expanded) {
            const minimap = ctx.level?.minimap ?? null;
            if (typeof minimap?.toggle !== "function") return false;
            return minimap.toggle(typeof expanded === "boolean" ? expanded : undefined);
        },
        /** Camera heading (yaw: 0 north, π/2 west) and pitch, as mouse look would set them. */
        setViewForTest(yaw, pitch = 0) {
            const { player } = ctx;
            player.yaw = Number(yaw) || 0;
            player.pitch = Math.max(-1.4, Math.min(1.4, Number(pitch) || 0));
            player.camera.rotation.set(player.pitch, player.yaw, 0, "YXZ");
            return { yaw: player.yaw, pitch: player.pitch };
        },
        getPlanStats() {
            const stats = world().planStats;
            return stats ? JSON.parse(JSON.stringify(stats)) : null;
        },
        /** Per-sector build report of the v7 builder (triangles, meshes, timings). */
        getBuildStats() {
            const stats = world().runtime?.stats;
            return stats ? { ...stats } : null;
        },
        /** Alias of checkWorldIntegrity's floor part (05 §6 F2): { samples, holes }. */
        checkFloorIntegrity(options = {}) {
            const report = worldIntegrity(world(), options);
            return { samples: report.floorSamples, holes: report.holes };
        },
        getLayoutValidation: () => world().layoutValidation || null,
        getNavNodes: () => (world().nav?.nodes || []).map((node) => ({ ...node })),
        walkToward: (x, z, seconds = 2) => walkToward(ctx, x, z, seconds),
        walkNavPath(nodeIds, secondsPerHop = 2.5) {
            const byId = new Map((world().nav?.nodes || []).map((node) => [node.id, node]));
            nodeIds.forEach((id) => {
                const node = byId.get(id);
                if (!node) return;
                walkToward(ctx, node.x, node.z, secondsPerHop);
            });
            return playerPosition(ctx);
        },
        isWalkable: (x, z) => world().collision.isWalkable(x, z),
        isInsideAnyCollider(position) {
            return isInsideAnyCollider(
                position,
                GAME_CONFIG.player.radius,
                gameplayColliders(world().collision.colliders),
            );
        },
        getColliders: () => world().collision.colliders.map((collider) => ({ ...collider })),
        getBounds: () => ({ ...world().bounds }),
    };
}
