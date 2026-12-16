// [B] StationPlan (world/generator) → WorldData v7 (05 §4.1, 02 §11).
//
// Pure: no three, no DOM. Game points (playerStart, spawnPoints, …) are built
// with an injected `vec3(x, y, z)` factory: level-builder (B3) passes
// `(x, y, z) => new THREE.Vector3(x, y, z)`, tests use plain { x, y, z }
// objects (the default). The returned world has no `runtime`; the provider
// attaches it with contract.js#attachWorldRuntime after building the geometry.
//
// Typed arrays of plan.walk are shared with world.walkGrid (not copied).
import { FEATURES, GAME_CONFIG } from "../config.js";
import { createGridCollision } from "./collision-world.js";

export const V7_GENERATOR = "v7";

/** Heights of the game points (02 §11.1, same as the legacy LevelBuilder). */
export const POINT_HEIGHTS = Object.freeze({
    spawn: 0,
    pickup: 0.65,
    barrel: 0.7,
    survivor: 0.9,
    weapon: 0.7,
    ammo: 0.65,
    turretKit: 0.65,
    oxygenPickup: 0.65,
    floor: 0,
});

/** floorPoints (compatibility): walk cells with clearance ≥ 1.1 m on a 2 m lattice. */
const FLOOR_POINT_STEP = 4; // walk cells (2 m)
const FLOOR_POINT_CLEARANCE = 1.1;

/** Default vec3 factory: plain objects (Node tests, determinism). */
export function plainVec3(x, y, z) {
    return { x, y, z };
}

const roomId = (index) => `room-${index}`;
const doorId = (index) => `door-${index}`;
const navId = (index) => `nav-${index}`;
const xz = (p) => ({ x: p.x, z: p.z });

/** Czech zone label for HUD, minimap and signs: rooms and shafts carry their code ("C-07 OŠETŘOVNA"). */
export function zoneLabel(zone) {
    if (zone.zone === "room" || zone.zone === "shaft") return `${zone.code} ${zone.label}`;
    return zone.label;
}

function planRectToWorld(grid, r) {
    return {
        minX: grid.originX + r.x0,
        maxX: grid.originX + r.x1,
        minZ: grid.originZ + r.z0,
        maxZ: grid.originZ + r.z1,
    };
}

function convertRooms(plan) {
    const { grid } = plan;
    return plan.rooms.map((zone) => {
        const rect = planRectToWorld(grid, zone.rect);
        return {
            id: roomId(zone.index),
            index: zone.index,
            kind: zone.kind,
            label: zoneLabel(zone),
            rects: [rect],
            bounds: { ...rect },
            center: { x: (rect.minX + rect.maxX) / 2, z: (rect.minZ + rect.maxZ) / 2 },
            anchor: xz(zone.anchor),
            floorY: 0,
            ceilingY: zone.ceilingY,
            doors: zone.doorIds.map(doorId),
            tags: zone.tags.slice(),
            lightProfile: zone.lightProfile,
            // v7 additions (02 §11.2)
            zone: zone.zone,
            type: zone.type,
            code: zone.code,
            area: zone.area,
            hullSides: zone.hullSides.slice(),
            patrolPoints: zone.patrolPoints.map(xz),
            baseLight: zone.baseLight,
        };
    });
}

function convertDoors(plan) {
    const { grid } = plan;
    return plan.doors.map((door) => ({
        id: door.id,
        a: roomId(door.a),
        b: roomId(door.b),
        x: door.x,
        z: door.z,
        width: door.width,
        axis: door.axis,
        kind: door.kind,
        // v7 additions (02 §11.2)
        index: door.index,
        variant: door.variant,
        height: door.height,
        lockGroup: door.lockGroup,
        rect: planRectToWorld(grid, door.rect),
    }));
}

function convertNav(plan) {
    const nodes = plan.nav.nodes.map((node) => {
        const out = {
            id: navId(node.index),
            index: node.index,
            x: node.x,
            z: node.z,
            roomId: node.roomIndex >= 0 ? roomId(node.roomIndex) : null,
            kind: node.kind,
            clearance: node.clearance,
        };
        if (node.doorIndex >= 0) out.doorId = doorId(node.doorIndex);
        return out;
    });
    const edges = plan.nav.edges.map((edge) => {
        const out = { from: navId(edge.a), to: navId(edge.b), cost: edge.cost, width: edge.width };
        if (edge.doorIndex >= 0) out.doorId = doorId(edge.doorIndex);
        return out;
    });
    return { nodes, edges };
}

/** Static colliders in the collision.js#createCollider shape (yaw 0, exact plan bounds) + top, blocksSight. */
function convertColliders(plan) {
    return plan.colliders.map((c) => ({
        id: c.id,
        type: c.type,
        yaw: 0,
        cx: (c.minX + c.maxX) / 2,
        cz: (c.minZ + c.maxZ) / 2,
        halfW: (c.maxX - c.minX) / 2,
        halfD: (c.maxZ - c.minZ) / 2,
        minX: c.minX,
        maxX: c.maxX,
        minZ: c.minZ,
        maxZ: c.maxZ,
        top: c.top,
        blocksSight: c.blocksSight === true,
    }));
}

function convertVents(plan) {
    const grates = plan.interior.grates;
    const end = (g) => ({ x: g.x, z: g.z, roomId: roomId(g.roomIndex), y: g.y, mount: g.mount });
    return plan.interior.ventLinks.map((link) => ({
        id: link.id,
        a: end(grates[link.a]),
        b: end(grates[link.b]),
        length: link.length,
    }));
}

function convertFeatures(plan) {
    const f = plan.features;
    return {
        playerStart: { x: f.playerStart.x, z: f.playerStart.z, yaw: f.playerStart.yaw },
        objective: f.objective
            ? {
                  roomId: roomId(f.objective.roomIndex),
                  terminal: { x: f.objective.terminal.x, z: f.objective.terminal.z, yaw: f.objective.terminal.yaw },
                  interact: xz(f.objective.interact),
                  label: f.objective.label,
                  action: f.objective.action,
              }
            : null,
        arena: {
            roomId: roomId(f.arena.roomIndex),
            center: xz(f.arena.center),
            radius: f.arena.radius,
            doorIds: f.arena.doorIds.map(doorId),
            label: f.arena.label,
            ceilingY: f.arena.ceilingY,
            theme: f.arena.theme,
        },
        airlock: f.airlock
            ? {
                  roomId: roomId(f.airlock.roomIndex),
                  doorId: doorId(f.airlock.doorIndex),
                  panel: { x: f.airlock.panel.x, z: f.airlock.panel.z, yaw: f.airlock.panel.yaw },
                  interact: xz(f.airlock.interact),
                  hatch: f.airlock.hatch ? { a: xz(f.airlock.hatch.a), b: xz(f.airlock.hatch.b) } : null,
                  ventDirection: xz(f.airlock.ventDirection),
              }
            : null,
        oxygenZone: f.oxygenZone ? { roomId: roomId(f.oxygenZone.roomIndex), ...oxygenRect(f.oxygenZone) } : null,
        survivors: f.survivors.map((s) => ({ roomId: roomId(s.roomIndex), x: s.x, z: s.z })),
        escape: f.escape ? { roomId: roomId(f.escape.roomIndex), x: f.escape.x, z: f.escape.z } : null,
    };
}

function oxygenRect(zone) {
    return {
        minX: zone.minX,
        maxX: zone.maxX,
        minZ: zone.minZ,
        maxZ: zone.maxZ,
        centerX: zone.centerX,
        centerZ: zone.centerZ,
    };
}

/**
 * Static description of the sector objective flow (02 §10.1). The runtime state
 * machine (B4, world/objectives.js) walks these steps; ids are stable.
 */
export function buildObjectives(features, rooms) {
    const steps = [];
    const arenaRoom = rooms.find((room) => room.id === features.arena.roomId);
    if (features.objective) {
        steps.push({
            id: "terminal",
            label: `Najdi terminál ${features.objective.label}`,
            action: features.objective.action,
            roomId: features.objective.roomId,
            target: xz(features.objective.interact),
        });
    }
    steps.push({
        id: "arena",
        label: `Vstup do arény: ${features.arena.label}`,
        action: null,
        roomId: features.arena.roomId,
        target: arenaRoom ? xz(arenaRoom.anchor) : xz(features.arena.center),
    });
    steps.push({ id: "boss", label: "Zneškodni bosse", action: null, roomId: features.arena.roomId, target: xz(features.arena.center) });
    steps.push({ id: "clear", label: "Dočisti sektor", action: null, roomId: null, target: null });
    if (features.escape) {
        steps.push({
            id: "escape",
            label: "Uteč k únikovým modulům",
            action: null,
            roomId: features.escape.roomId,
            target: xz(features.escape),
        });
    }
    return steps;
}

function floorPointsOf(walk, vec3) {
    const out = [];
    const half = FLOOR_POINT_STEP / 2;
    for (let row = half; row < walk.rows; row += FLOOR_POINT_STEP) {
        for (let col = half; col < walk.cols; col += FLOOR_POINT_STEP) {
            const k = row * walk.cols + col;
            if (walk.cells[k] !== 1 || walk.roomIndex[k] === 0 || walk.clearance[k] < FLOOR_POINT_CLEARANCE) continue;
            out.push(vec3(walk.originX + (col + 0.5) * walk.cellSize, POINT_HEIGHTS.floor, walk.originZ + (row + 0.5) * walk.cellSize));
        }
    }
    return out;
}

/**
 * Converts a generated StationPlan into WorldData v7.
 *
 * Counts come from the sector configuration exactly like the legacy LevelBuilder:
 * `config.pickups` health packs, FEATURES.barrels.countByLevel barrels (the first N
 * shuffled slots), one ammo point per `config.ammoPickups` entry, weapon / turret kit /
 * oxygen pickup / airlock only when the config enables them. Without `config` the plan
 * decides (all slots, every feature it has).
 *
 * @param {object} plan StationPlan from world/generator/index.js#generateStation
 * @param {object|null} [config] LEVEL_CONFIGS[sector − 1]
 * @param {{ vec3?: (x: number, y: number, z: number) => object, genMs?: number, buildMs?: number,
 *           barrels?: number }} [options]
 * @returns {object} WorldData (generator "v7", no runtime)
 */
export function planToWorld(plan, config = null, options = {}) {
    if (!plan?.features || !plan.walk || !plan.nav) throw new Error("[world v7] planToWorld needs a complete plan (G12–G16)");
    const vec3 = options.vec3 ?? plainVec3;
    const { grid } = plan;
    const f = plan.features;
    const sectorIndex = (config?.number ?? plan.sector) - 1;
    const has = (key) => (config ? Boolean(config[key]) : true);

    const rooms = convertRooms(plan);
    const doors = convertDoors(plan);
    const nav = convertNav(plan);
    const colliders = convertColliders(plan);
    const walk = plan.walk;
    const walkGrid = {
        cellSize: walk.cellSize,
        originX: walk.originX,
        originZ: walk.originZ,
        cols: walk.cols,
        rows: walk.rows,
        cells: walk.cells,
        roomIndex: walk.roomIndex,
        clearance: walk.clearance,
        navNode: walk.navNode,
    };
    // Inner hull rectangle grown by the legacy 1 m margin and shrunk by radius + 0.5
    // (LevelBuilder._expandBounds + _finalizeBounds): the clamp never cuts walkable floor.
    const pad = GAME_CONFIG.player.radius + 0.5;
    const bounds = {
        minX: grid.originX + pad,
        maxX: grid.originX + grid.cols - pad,
        minZ: grid.originZ + pad,
        maxZ: grid.originZ + grid.rows - pad,
    };
    const collision = createGridCollision({ bounds, colliders, walkGrid, rooms, doors });

    const features = convertFeatures(plan);
    const startRoomId = roomId(plan.startRoom);
    const bossRoomId = roomId(plan.bossRoom);
    let ceilingY = 0;
    for (const room of rooms) ceilingY = Math.max(ceilingY, room.ceilingY);

    const pickupCount = config ? config.pickups ?? 0 : f.pickupSlots.length;
    const barrelCount = options.barrels ?? (config ? FEATURES.barrels.countByLevel[sectorIndex] ?? 0 : f.barrelSlots.length);
    const ammoTypes = config ? config.ammoPickups ?? [] : f.ammoSlots.map(() => null);
    const fallbackSlot = f.pickupSlots[0] ?? rooms[plan.startRoom].anchor;
    const ammoSlot = (index) => f.ammoSlots[index] ?? f.pickupSlots[f.pickupSlots.length - 1 - index] ?? fallbackSlot;

    const world = {
        // --- v7 ---
        generator: V7_GENERATOR,
        seed: plan.seed,
        genMs: options.genMs ?? 0,
        buildMs: options.buildMs ?? 0,
        rooms,
        doors,
        nav,
        patrolRoutes: plan.patrolRoutes.map((route) => ({
            id: route.id,
            roomIds: route.roomIndexes.map(roomId),
            nodeIds: route.nodeIndexes.map(navId),
            loop: route.loop,
            ceilingOk: route.ceilingOk,
        })),
        coverPoints: plan.interior.cover.map((c) => ({ x: c.x, z: c.z, nx: c.nx, nz: c.nz, roomId: roomId(c.roomIndex) })),
        vents: convertVents(plan),
        ceilingAnchors: plan.ceilingAnchors.map((a) => ({ x: a.x, y: a.y, z: a.z })),
        lightAnchors: plan.interior.anchors.map((a) => ({
            id: a.id,
            x: a.x,
            y: a.y,
            z: a.z,
            roomId: roomId(a.roomIndex),
            kind: a.kind,
            color: a.color,
            intensity: a.intensity,
            range: a.range,
            decay: 2,
            flicker: a.flicker,
            castShadow: a.castShadow,
            fixtureId: a.fixtureId,
        })),
        walkGrid,
        collision,
        startRoomId,
        bossRoomId,
        size: { width: grid.cols, depth: grid.rows, walkableArea: plan.stats.walkableArea },
        layoutValidation: {
            ok: plan.validation.ok,
            errors: plan.validation.errors.slice(),
            warnings: (plan.validation.warnings ?? []).slice(),
        },
        // --- v7 additions (02 §11.2) ---
        features,
        objectives: buildObjectives(features, rooms),
        spawnMeta: plan.spawn.points.map((p) => ({ roomId: roomId(p.roomIndex), weight: p.weight, stalkerOk: p.stalkerOk, lair: p.lair })),
        signs: plan.interior.signs.map((s) => {
            const out = { roomId: roomId(s.roomIndex), x: s.x, y: s.y, z: s.z, facing: s.facing, text: s.text, arrow: s.arrow, style: s.style };
            if (s.doorIndex !== undefined) out.doorId = doorId(s.doorIndex);
            if (s.target !== undefined) out.target = s.target;
            return out;
        }),
        planStats: { ...plan.stats, version: plan.version, attempt: plan.attempt, attemptSeed: plan.attemptSeed, fallback: plan.fallback },
        // --- game points (Vector3 through vec3) ---
        playerStart: vec3(f.playerStart.x, GAME_CONFIG.player.height, f.playerStart.z),
        bounds,
        floorY: 0,
        ceilingY,
        spawnPoints: plan.spawn.points.map((p) => vec3(p.x, POINT_HEIGHTS.spawn, p.z)),
        pickupPoints: f.pickupSlots.slice(0, pickupCount).map((p) => vec3(p.x, POINT_HEIGHTS.pickup, p.z)),
        floorPoints: floorPointsOf(walk, vec3),
        barrelPoints: f.barrelSlots.slice(0, barrelCount).map((p) => vec3(p.x, POINT_HEIGHTS.barrel, p.z)),
        survivorPoints: f.survivors.map((p) => vec3(p.x, POINT_HEIGHTS.survivor, p.z)),
        weaponPoint: (config ? config.weaponPickup : true) && f.weaponSlot ? vec3(f.weaponSlot.x, POINT_HEIGHTS.weapon, f.weaponSlot.z) : null,
        ammoPoints: ammoTypes.map((type, index) => {
            const slot = ammoSlot(index);
            return { type, position: vec3(slot.x, POINT_HEIGHTS.ammo, slot.z) };
        }),
        turretKitPoint: has("turretKit") && f.turretKitSlot ? vec3(f.turretKitSlot.x, POINT_HEIGHTS.turretKit, f.turretKitSlot.z) : null,
        oxygenPickupPoint: has("oxygenZone") && f.oxygenPickupSlot
            ? vec3(f.oxygenPickupSlot.x, POINT_HEIGHTS.oxygenPickup, f.oxygenPickupSlot.z)
            : null,
        airlockPosition: has("airlock") && f.airlock ? vec3(f.airlock.panel.x, 0, f.airlock.panel.z) : null,
        escapePoint: f.escape ? vec3(f.escape.x, 0, f.escape.z) : null,
        oxygenZone: has("oxygenZone") && f.oxygenZone ? oxygenRect(f.oxygenZone) : null,
        bossArena: {
            center: vec3(f.arena.center.x, 0, f.arena.center.z),
            radius: f.arena.radius,
            roomId: bossRoomId,
        },
    };
    return world;
}
