// [B] Corner minimap and station map (02 §14, 05 §4.8), loaded by world/install.js.
//
// providers.minimap(ctx, world) → createMinimapSystem: the LevelSystem "minimap"
// (order 1250). Its update runs every step (tickGame too): the player's room (the
// worldTracking hook, or the walk grid for worlds without it), the exploration model
// (ui/minimap-model.js) and the 5 Hz reveal through open doors. Drawing happens only on
// real frames, at most 15× per second and right after a room change or a reveal:
//
// - #minimap (corner, north up, centred on the player): two offscreen layers at the
//   corner's own pixel scale (known outlines after the terminal, revealed rooms painted
//   once when they are revealed) blitted 1:1, then markers and the player's arrow;
// - #map-overlay-canvas (station map on the `map` action, default N; does not pause):
//   a base canvas with the rooms and labels, rebuilt only when the exploration changes,
//   plus the route to the objective (A*, 2× per s), enemies in radar range and markers;
//   #map-legend lists the symbols, the explored share and the current objective.
// - MAP-1: an enemy is a contact of the sensor only in a revealed room or corridor (entered
//   or seen through an open door) and never in a duct; a room known only from the terminal's
//   plan (outline and "?") shows none. Both views use the same mask
//   (minimap-model.js#createSensorMask, system.sensorMask for hud.js). The "last aliens" of
//   the clear step below are the deliberate exception.
// - the motion sensor (#radar, hud.js#updateRadar) is a layer of the corner view (GAME-4):
//   this system hands it the corner's CSS scale and size (hud.setSensorView) and hides it
//   while the station map is open (#hud.map-open hides the left column and the messages).
// - in the clear step with ≤ 3 enemies left (ObjectiveTracker#showLastAliens) both views
//   mark them beyond radar range; off the corner an arrow sits on its edge (GAME-3).
//
// CSP: only Canvas 2D, classList and textContent; sizes live in css/hud-minimap.css,
// canvas backing stores are set through canvas.width/height. No allocation per frame
// in the update/draw path (marker buffers, reused out objects, cached strings).
import { GAME_CONFIG } from "../config.js";
import { EVENTS } from "../core/events.js";
import { DOOR_STATE, walkCellIndex } from "../world/contract.js";
import { OBJECTIVE_TEXT } from "../world/objectives.js";
import {
    buildRoomRaster,
    clampToEdge,
    cornerScaleFor,
    createNodeLocator,
    createSensorMask,
    ExplorationModel,
    MINIMAP_RULES,
    revealCandidates,
    rgba,
    ROOM_FILL_ALPHA,
    roomFillColor,
    routeNodes,
    routePathOf,
    toMinimap,
    zoneOf,
} from "./minimap-model.js";

/** game/loop.js#SYSTEM_ORDER.minimap (kept here: no import of the loop). */
export const MINIMAP_SYSTEM_ORDER = 1250;

const TAU = Math.PI * 2;
const FONT_FAMILY = "\"Segoe UI\", system-ui, sans-serif";

export const MINIMAP_COLORS = Object.freeze({
    wall: "rgba(150, 255, 244, 0.9)",
    knownWall: "rgba(110, 225, 214, 0.35)",
    knownFill: "rgba(32, 227, 210, 0.05)",
    props: "rgba(0, 0, 0, 0.34)",
    hatch: "rgba(255, 64, 87, 0.6)",
    range: "rgba(32, 227, 210, 0.22)",
    locked: "#ff4057",
    survivor: "#48aaff",
    pickup: "#43ff81",
    objective: "#ffd23f",
    arena: "#ff4057",
    escape: "#35ff8b",
    enemy: "#ff4057",
    lastAlien: "#ff2d4a",
    player: "#ffffff",
    outline: "rgba(0, 8, 10, 0.85)",
    label: "rgba(225, 255, 250, 0.92)",
    unknownLabel: "rgba(160, 220, 215, 0.65)",
    route: "#ffd23f",
});

/** Station map legend (02 §14.3): [icon class suffix, Czech text]. */
export const MAP_LEGEND = Object.freeze([
    ["player", "Ty"],
    ["objective", "Cíl"],
    ["arena", "Aréna"],
    ["survivor", "Přeživší"],
    ["pickup", "Předměty"],
    ["enemy", "Vetřelci v dosahu senzoru (jen prozkoumané prostory)"],
    ["last", "Poslední vetřelci"],
    ["locked", "Zamčené dveře"],
    ["oxygen", "Bez kyslíku"],
    ["airlock", "Přechodová komora"],
    ["escape", "Únik"],
]);

export const MINIMAP_TEXT = Object.freeze({
    corner: "Mapa okolí",
    cornerRoom: (label) => `Mapa okolí, místnost ${label}`,
    map: "Mapa stanice",
    mapExplored: (percent) => `Mapa stanice, prozkoumáno ${percent} %`,
    explored: (percent) => `Prozkoumáno ${percent} %`,
    unknownRoom: "?",
});

const MARKER_FLAG = Object.freeze({ BOSS: 1, CEILING: 2 });

/** CSS px from the arena ring's centre up to a pinned objective diamond (corner, map). */
const ARENA_PIN = Object.freeze({ corner: 11, map: 12 });

function percentOf(ratio) {
    return Math.round(Math.max(0, Math.min(1, ratio)) * 100);
}

function round4(value) {
    return Math.round(value * 10000) / 10000;
}

/** Growable Float32Array buffer of `stride` numbers per entry. */
function createBuffer(stride, capacity) {
    return { stride, data: new Float32Array(stride * capacity), count: 0 };
}

function bufferPush(buffer, a, b, c = 0) {
    const { stride } = buffer;
    if ((buffer.count + 1) * stride > buffer.data.length) {
        const next = new Float32Array(buffer.data.length * 2);
        next.set(buffer.data);
        buffer.data = next;
    }
    const offset = buffer.count * stride;
    buffer.data[offset] = a;
    buffer.data[offset + 1] = b;
    if (stride > 2) buffer.data[offset + 2] = c;
    buffer.count += 1;
}

/**
 * The minimap LevelSystem of one sector (providers.minimap, 05 §3.4 step 7).
 * Works without DOM (Node tests, missing slots): the model still updates, nothing draws.
 *
 * @param {object} ctx GameContext (bus, player, level, settings)
 * @param {object} world WorldData (rooms, doors, walkGrid, collision, nav, features)
 * @param {{ document?: Document|null, window?: Window|null, rules?: object, now?: () => number }} [options]
 * @returns {object|null} LevelSystem { id, order, update, dispose } + model, step, draw,
 *   setExpanded, toggle, state
 */
export function createMinimapSystem(ctx, world, options = {}) {
    const rooms = world?.rooms;
    const grid = world?.walkGrid;
    if (!Array.isArray(rooms) || !rooms.length || !grid?.roomIndex || !grid.cells) return null;
    const rules = options.rules ?? MINIMAP_RULES;
    const doc = options.document === undefined ? (globalThis.document ?? null) : options.document;
    const win = options.window === undefined ? (globalThis.window ?? null) : options.window;
    const clock = options.now ?? (() => globalThis.performance?.now?.() ?? Date.now());
    const doors = Array.isArray(world.doors) ? world.doors : [];
    const collision = world.collision ?? null;
    const radarRange = GAME_CONFIG.radar?.range ?? 34;

    // ---------------------------------------------------------------- static data
    const raster = buildRoomRaster(grid, rooms.length);
    const model = new ExplorationModel(
        rooms.map((room, index) => ({ index, area: raster.area[index], zone: zoneOf(room) })),
        raster.totalArea,
    );
    if (Object.isExtensible(world)) world.exploration = model;
    // MAP-1: what the motion sensor may show (corner layer in hud.js and the station map):
    // revealed rooms only, the terminal's plan (known outlines) adds nothing.
    const sensorMask = createSensorMask(raster, model);

    const roomIndexById = new Map(rooms.map((room, index) => [room.id, index]));
    const fills = rooms.map((room) => rgba(roomFillColor(room), ROOM_FILL_ALPHA));
    const hatched = rooms.map((room) => (room.tags ?? []).includes("noOxygen"));
    const labelled = rooms.map((room) => zoneOf(room) === "room");
    const features = world.features ?? {};
    const arenaPoint = features.arena?.center ?? null;
    const arenaRadius = Number.isFinite(features.arena?.radius) && features.arena.radius > 0 ? features.arena.radius : 4;
    const escapePoint = features.escape ?? world.escapePoint ?? null;
    const escapeRoom = features.escape ? roomIndexById.get(features.escape.roomId) ?? -1 : -1;
    const doorRoomA = new Int32Array(doors.length).fill(-1);
    const doorRoomB = new Int32Array(doors.length).fill(-1);
    const lockable = [];
    doors.forEach((door, index) => {
        doorRoomA[index] = roomIndexById.get(door.a) ?? -1;
        doorRoomB[index] = roomIndexById.get(door.b) ?? -1;
        if (door.kind !== "open") lockable.push(index);
    });
    const worldWidth = raster.cols * raster.cellSize;
    const worldDepth = raster.rows * raster.cellSize;

    const isDoorOpen = (index) => (collision?.getDoorState ? collision.getDoorState(index) === DOOR_STATE.OPEN : true);
    const los = (ax, az, bx, bz) => (collision?.hasLineOfSight ? collision.hasLineOfSight(ax, az, bx, bz) : true);
    const locateNode = createNodeLocator(world);
    const isEdgeBlocked = (edge) => edge.doorId != null && Boolean(world.worldHooks?.doors?.isLocked?.(edge.doorId));

    // ---------------------------------------------------------------- live state
    const view = { x: 0, z: 0, yaw: 0, t: 0, room: -1 };
    const candidates = [];
    const pickups = createBuffer(2, 64);
    const survivors = createBuffer(2, 16);
    const enemies = createBuffer(3, 64);
    /** MAP-1: enemies in radar range the mask hid at the last collectMarkers (test API). */
    let maskedEnemies = 0;
    // GAME-3: the last ≤ 3 enemies of the clear step, shown on both maps beyond radar range.
    const lastAliens = createBuffer(2, 8);
    const route = createBuffer(2, 64);
    const rel = { px: 0, py: 0 };
    const edge = { px: 0, py: 0, clamped: false };
    let expanded = false;
    let disposed = false;
    let revealTimer = 0;
    let drawTimer = 0;
    let routeTimer = 0;
    let ariaTimer = 0;
    let forceDraw = true;
    let ariaPending = true;
    let drawCount = 0;
    let cornerDraws = 0;
    let mapDraws = 0;
    let lastDrawMs = 0;
    let objectiveChanges = -1;
    let distanceValue = -1;
    let distanceText = "";

    // ---------------------------------------------------------------- DOM
    const corner = doc?.getElementById?.("minimap") ?? null;
    const cornerG = corner?.getContext?.("2d") ?? null;
    const hudRoot = doc?.getElementById?.("hud") ?? null;
    /** The motion sensor (hud.js) is a layer of this corner view (GAME-4): same centre and scale. */
    const sensorView = (mode, scale = 0, size = 0) => ctx?.hud?.setSensorView?.(mode, scale, size);
    const overlay = doc?.getElementById?.("map-overlay") ?? null;
    const mapCanvas = doc?.getElementById?.("map-overlay-canvas") ?? null;
    const mapG = mapCanvas?.getContext?.("2d") ?? null;
    const legend = doc?.getElementById?.("map-legend") ?? null;
    const cornerView = { dpr: 1, size: 0, scale: 0, dirty: true, font: "" };
    const mapView = {
        dpr: 1, width: 0, height: 0, scale: 1, ox: 0, oy: 0, dirty: true, dash: [6, 5], baseVersion: -1, font: "",
    };
    let layers = null;
    let mapBase = null;
    let legendExplored = null;
    let legendObjective = null;

    const markerFont = (dpr) => `700 ${Math.round(9 * dpr)}px ${FONT_FAMILY}`;
    const pixelRatio = () => Math.min(rules.maxPixelRatio, Math.max(1, Number(win?.devicePixelRatio) || 1));

    function createCanvas(width, height) {
        const canvas = doc.createElement("canvas");
        canvas.width = Math.max(1, Math.ceil(width));
        canvas.height = Math.max(1, Math.ceil(height));
        return { canvas, g: canvas.getContext("2d") };
    }

    function releaseCanvas(entry) {
        if (!entry?.canvas) return;
        entry.canvas.width = 0;
        entry.canvas.height = 0;
    }

    // ---------------------------------------------------------------- painting (layers and map base)
    function roomPath(g, room, cell, ox, oy) {
        const runs = raster.runs[room];
        g.beginPath();
        for (let i = 0; i < runs.length; i += 3) {
            g.rect(ox + runs[i + 1] * cell, oy + runs[i] * cell, (runs[i + 2] - runs[i + 1]) * cell, cell);
        }
    }

    function strokeWalls(g, room, cell, ox, oy, color, width) {
        const walls = raster.walls[room];
        if (!walls.length) return;
        g.beginPath();
        for (let i = 0; i < walls.length; i += 4) {
            g.moveTo(ox + walls[i] * cell, oy + walls[i + 1] * cell);
            g.lineTo(ox + walls[i + 2] * cell, oy + walls[i + 3] * cell);
        }
        g.strokeStyle = color;
        g.lineWidth = width;
        g.lineCap = "square";
        g.stroke();
    }

    function hatchRoom(g, room, cell, ox, oy, spacing, width) {
        const b = room * 4;
        if (raster.cellBounds[b] < 0) return;
        const x0 = ox + raster.cellBounds[b] * cell;
        const y0 = oy + raster.cellBounds[b + 1] * cell;
        const x1 = ox + raster.cellBounds[b + 2] * cell;
        const y1 = oy + raster.cellBounds[b + 3] * cell;
        g.save();
        roomPath(g, room, cell, ox, oy);
        g.clip();
        g.beginPath();
        const span = (x1 - x0) + (y1 - y0);
        for (let d = 0; d <= span; d += spacing) {
            g.moveTo(x0 + d, y0);
            g.lineTo(x0 + d - (y1 - y0), y1);
        }
        g.strokeStyle = MINIMAP_COLORS.hatch;
        g.lineWidth = width;
        g.stroke();
        g.restore();
    }

    /** Revealed room: fill by kind, furniture, no-oxygen hatching, walls with door gaps. */
    function paintRevealed(g, room, scale, ox, oy, wallWidth) {
        const cell = raster.cellSize * scale;
        roomPath(g, room, cell, ox, oy);
        g.fillStyle = fills[room];
        g.fill();
        const props = raster.props[room];
        if (props.length) {
            g.beginPath();
            for (let i = 0; i < props.length; i += 3) {
                g.rect(ox + props[i + 1] * cell, oy + props[i] * cell, (props[i + 2] - props[i + 1]) * cell, cell);
            }
            g.fillStyle = MINIMAP_COLORS.props;
            g.fill();
        }
        if (hatched[room]) hatchRoom(g, room, cell, ox, oy, Math.max(3, 1.1 * scale), Math.max(1, wallWidth * 0.6));
        strokeWalls(g, room, cell, ox, oy, MINIMAP_COLORS.wall, wallWidth);
    }

    /** Known room (terminal plan): faint fill and outline only. */
    function paintKnown(g, room, scale, ox, oy, wallWidth) {
        const cell = raster.cellSize * scale;
        roomPath(g, room, cell, ox, oy);
        g.fillStyle = MINIMAP_COLORS.knownFill;
        g.fill();
        strokeWalls(g, room, cell, ox, oy, MINIMAP_COLORS.knownWall, wallWidth);
    }

    /** Corner layers at the corner's pixel scale (blitted 1:1). */
    function buildLayers(scale) {
        releaseCanvas(layers?.known);
        releaseCanvas(layers?.revealed);
        const width = worldWidth * scale;
        const height = worldDepth * scale;
        layers = {
            scale,
            wall: Math.max(1, 0.6 * scale),
            known: createCanvas(width, height),
            revealed: createCanvas(width, height),
            knownVersion: -1,
        };
        // Repaint what is already revealed (sector start or a pixel-ratio change).
        for (let room = 0; room < rooms.length; room += 1) {
            if (model.revealed[room]) paintRevealed(layers.revealed.g, room, scale, 0, 0, layers.wall);
        }
        model.pendingCount = 0;
    }

    function flushLayers() {
        if (!layers) return;
        if (layers.knownVersion !== model.knownVersion) {
            layers.knownVersion = model.knownVersion;
            const { g, canvas } = layers.known;
            g.clearRect(0, 0, canvas.width, canvas.height);
            for (let room = 0; room < rooms.length; room += 1) {
                if (model.known[room]) paintKnown(g, room, layers.scale, 0, 0, layers.wall);
            }
        }
        for (let i = 0; i < model.pendingCount; i += 1) {
            paintRevealed(layers.revealed.g, model.pending[i], layers.scale, 0, 0, layers.wall);
        }
        model.pendingCount = 0;
    }

    function syncCornerSize() {
        cornerView.dirty = false;
        if (!corner) return;
        const dpr = pixelRatio();
        const css = corner.clientWidth || 220;
        const size = Math.max(1, Math.round(css * dpr));
        if (corner.width !== size) corner.width = size;
        if (corner.height !== size) corner.height = size;
        cornerView.size = size;
        cornerView.dpr = dpr;
        cornerView.font = markerFont(dpr);
        // The radar range circle always fits the corner (small HUD heights shrink it, GAME-6).
        const cssScale = cornerScaleFor(css, radarRange, rules);
        const scale = cssScale * dpr;
        if (!layers || layers.scale !== scale) buildLayers(scale);
        cornerView.scale = scale;
        if (!expanded && !disposed) sensorView(true, cssScale, css);
    }

    function syncMapSize() {
        mapView.dirty = false;
        if (!mapCanvas) return;
        const dpr = pixelRatio();
        const rect = mapCanvas.getBoundingClientRect?.() ?? null;
        const cssWidth = rect?.width > 0 ? rect.width : 1024;
        const cssHeight = rect?.height > 0 ? rect.height : 1024;
        const width = Math.max(1, Math.round(cssWidth * dpr));
        const height = Math.max(1, Math.round(cssHeight * dpr));
        if (mapCanvas.width !== width) mapCanvas.width = width;
        if (mapCanvas.height !== height) mapCanvas.height = height;
        const margin = rules.mapMargin * dpr;
        const scale = Math.max(0.5, Math.min((width - 2 * margin) / worldWidth, (height - 2 * margin) / worldDepth));
        mapView.dpr = dpr;
        mapView.width = width;
        mapView.height = height;
        mapView.scale = scale;
        mapView.ox = (width - worldWidth * scale) / 2;
        mapView.oy = (height - worldDepth * scale) / 2;
        mapView.dash = [6 * dpr, 5 * dpr];
        mapView.font = markerFont(dpr);
        mapView.baseVersion = -1;
        if (!mapBase || mapBase.canvas.width !== width || mapBase.canvas.height !== height) {
            releaseCanvas(mapBase);
            mapBase = createCanvas(width, height);
        }
    }

    /** Text of a room on the map: label, else its code, else nothing (fits the room). */
    function fitLabel(g, room, width) {
        const label = rooms[room].label ?? "";
        if (label && g.measureText(label).width <= width) return label;
        const code = rooms[room].code ?? "";
        if (code && g.measureText(code).width <= width) return code;
        return "";
    }

    function rebuildMapBase() {
        const { g, canvas } = mapBase;
        const { scale, ox, oy, dpr } = mapView;
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, canvas.width, canvas.height);
        const wall = Math.max(1, 1.4 * dpr);
        for (let room = 0; room < rooms.length; room += 1) {
            if (model.revealed[room]) paintRevealed(g, room, scale, ox, oy, wall);
            else if (model.known[room]) paintKnown(g, room, scale, ox, oy, wall);
        }
        // Labels: code + label of revealed rooms, "?" for known rooms not revealed yet.
        const fontSize = Math.round(11 * dpr);
        g.font = `600 ${fontSize}px ${FONT_FAMILY}`;
        g.textAlign = "center";
        g.textBaseline = "middle";
        g.lineJoin = "round";
        g.lineWidth = Math.max(2, 3 * dpr);
        g.strokeStyle = MINIMAP_COLORS.outline;
        const cell = raster.cellSize * scale;
        for (let room = 0; room < rooms.length; room += 1) {
            if (!labelled[room] || !model.known[room]) continue;
            const b = room * 4;
            if (raster.cellBounds[b] < 0) continue;
            const width = (raster.cellBounds[b + 2] - raster.cellBounds[b]) * cell - 4 * dpr;
            const height = (raster.cellBounds[b + 3] - raster.cellBounds[b + 1]) * cell;
            if (height < fontSize) continue;
            const text = model.revealed[room] ? fitLabel(g, room, width) : MINIMAP_TEXT.unknownRoom;
            if (!text) continue;
            const center = rooms[room].center;
            const x = ox + (center.x - raster.originX) * scale;
            const y = oy + (center.z - raster.originZ) * scale;
            g.strokeText(text, x, y);
            g.fillStyle = model.revealed[room] ? MINIMAP_COLORS.label : MINIMAP_COLORS.unknownLabel;
            g.fillText(text, x, y);
        }
        mapView.baseVersion = model.version;
    }

    // ---------------------------------------------------------------- markers
    function roomIndexAt(x, z) {
        const cell = walkCellIndex(grid, x, z);
        return cell < 0 ? -1 : grid.roomIndex[cell] - 1;
    }

    function inRange(x, z) {
        const dx = x - view.x;
        const dz = z - view.z;
        return dx * dx + dz * dz <= radarRange * radarRange;
    }

    function collectMarkers(level, withEnemies) {
        pickups.count = 0;
        survivors.count = 0;
        enemies.count = 0;
        lastAliens.count = 0;
        maskedEnemies = 0;
        // GAME-3 (R2, R3): contacts are reused by the AI and read at once. Deliberately not
        // masked (MAP-1): the last ≤ 3 enemies are a hint against a stuck clear step.
        if (objectiveTracker()?.showLastAliens && typeof level?.enemies?.getMinimapContacts === "function") {
            const contacts = level.enemies.getMinimapContacts();
            for (let i = 0; i < contacts.length; i += 1) {
                const contact = contacts[i];
                if (contact && contact.countsForClear !== false) bufferPush(lastAliens, contact.x, contact.z);
            }
        }
        const pickupList = level?.pickups?.pickups;
        if (Array.isArray(pickupList)) {
            for (let i = 0; i < pickupList.length; i += 1) {
                const item = pickupList[i];
                const position = item?.group?.position;
                if (!position || item.collected || !inRange(position.x, position.z)) continue;
                bufferPush(pickups, position.x, position.z);
            }
        } else if (typeof level?.pickups?.getRadarEntities === "function") {
            for (const item of level.pickups.getRadarEntities()) {
                if (item?.position && inRange(item.position.x, item.position.z)) bufferPush(pickups, item.position.x, item.position.z);
            }
        }
        const survivorList = level?.survivors?.survivors;
        if (Array.isArray(survivorList)) {
            for (let i = 0; i < survivorList.length; i += 1) {
                const item = survivorList[i];
                const position = item?.group?.position;
                if (!position || item.rescued) continue;
                const room = roomIndexAt(position.x, position.z);
                if (!inRange(position.x, position.z) && !(room >= 0 && model.revealed[room])) continue;
                bufferPush(survivors, position.x, position.z);
            }
        }
        if (withEnemies && typeof level?.enemies?.getRadarEntities === "function") {
            const list = level.enemies.getRadarEntities();
            for (let i = 0; i < list.length; i += 1) {
                const position = list[i]?.position;
                if (!position || !inRange(position.x, position.z)) continue;
                // MAP-1: no contact in a duct or in a room that is not revealed yet.
                if (list[i].inVent || !sensorMask.shows(position)) {
                    maskedEnemies += 1;
                    continue;
                }
                const flags = (list[i].boss ? MARKER_FLAG.BOSS : 0) | (list[i].ceiling ? MARKER_FLAG.CEILING : 0);
                bufferPush(enemies, position.x, position.z, flags);
            }
        }
    }

    function objectiveTracker() {
        return world.worldHooks?.objectives ?? null;
    }

    function objectiveTarget() {
        return objectiveTracker()?.current?.target ?? null;
    }

    function showArena() {
        const tracker = objectiveTracker();
        return Boolean(arenaPoint && tracker?.arenaUnlocked && !tracker.bossDefeated);
    }

    /**
     * The objective (arena or boss step) lies in the shown arena: its diamond is pinned on top
     * of the ring instead of covering the "B" (both mark the same place).
     */
    function objectiveAtArena(target) {
        if (!showArena()) return false;
        const dx = target.x - arenaPoint.x;
        const dz = target.z - arenaPoint.z;
        return dx * dx + dz * dz <= arenaRadius * arenaRadius;
    }

    function showEscape() {
        if (!escapePoint) return false;
        return Boolean(objectiveTracker()?.escapeActive) || (escapeRoom >= 0 && model.revealed[escapeRoom] === 1);
    }

    function computeRoute() {
        route.count = 0;
        const target = objectiveTarget();
        if (!target || !world.nav?.nodes?.length) return;
        const start = locateNode(view.x, view.z);
        const goal = locateNode(target.x, target.z);
        const count = routeNodes(world.nav, start, goal, isEdgeBlocked);
        if (count === 0) return;
        const path = routePathOf(world.nav);
        const nodes = world.nav.nodes;
        bufferPush(route, view.x, view.z);
        for (let i = 0; i < count; i += 1) bufferPush(route, nodes[path[i]].x, nodes[path[i]].z);
        bufferPush(route, target.x, target.z);
    }

    // ---------------------------------------------------------------- marker shapes
    function diamond(g, x, y, r, color, outline) {
        g.beginPath();
        g.moveTo(x, y - r);
        g.lineTo(x + r, y);
        g.lineTo(x, y + r);
        g.lineTo(x - r, y);
        g.closePath();
        g.fillStyle = color;
        g.fill();
        g.lineWidth = outline;
        g.strokeStyle = MINIMAP_COLORS.outline;
        g.stroke();
    }

    function cross(g, x, y, r, color) {
        const w = r * 0.42;
        g.fillStyle = MINIMAP_COLORS.outline;
        g.fillRect(x - r - 1, y - w - 1, 2 * r + 2, 2 * w + 2);
        g.fillRect(x - w - 1, y - r - 1, 2 * w + 2, 2 * r + 2);
        g.fillStyle = color;
        g.fillRect(x - r, y - w, 2 * r, 2 * w);
        g.fillRect(x - w, y - r, 2 * w, 2 * r);
    }

    /** Last enemy of the clear step (GAME-3): red ring with a dot, dark outline. */
    function lastAlienMark(g, x, y, r, dpr) {
        g.beginPath();
        g.arc(x, y, r, 0, TAU);
        g.lineWidth = 3.5 * dpr;
        g.strokeStyle = MINIMAP_COLORS.outline;
        g.stroke();
        g.lineWidth = 2 * dpr;
        g.strokeStyle = MINIMAP_COLORS.lastAlien;
        g.stroke();
        g.beginPath();
        g.arc(x, y, r * 0.38, 0, TAU);
        g.fillStyle = MINIMAP_COLORS.lastAlien;
        g.fill();
    }

    function arenaMark(g, x, y, r, dpr) {
        g.beginPath();
        g.arc(x, y, r, 0, TAU);
        g.fillStyle = MINIMAP_COLORS.outline;
        g.fill();
        g.lineWidth = 2 * dpr;
        g.strokeStyle = MINIMAP_COLORS.arena;
        g.stroke();
        g.fillStyle = MINIMAP_COLORS.arena;
        g.textAlign = "center";
        g.textBaseline = "middle";
        g.fillText("B", x, y + 0.5 * dpr);
    }

    /** Arrow pointing in `angle` (canvas radians, 0 = up), via setTransform (no save/restore). */
    function arrow(g, x, y, angle, size, color, outline) {
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        g.setTransform(c, s, -s, c, x, y);
        g.beginPath();
        g.moveTo(0, -size);
        g.lineTo(size * 0.72, size * 0.8);
        g.lineTo(0, size * 0.38);
        g.lineTo(-size * 0.72, size * 0.8);
        g.closePath();
        g.fillStyle = color;
        g.fill();
        g.lineWidth = outline;
        g.strokeStyle = MINIMAP_COLORS.outline;
        g.stroke();
        g.setTransform(1, 0, 0, 1, 0, 0);
    }

    function lockedDoors(g, s, ox, oy, rx, rz, width) {
        const hooks = world.worldHooks?.doors;
        if (!hooks?.isLocked || !lockable.length) return;
        g.beginPath();
        let any = false;
        for (let i = 0; i < lockable.length; i += 1) {
            const index = lockable[i];
            if (!hooks.isLocked(index)) continue;
            const a = doorRoomA[index];
            const b = doorRoomB[index];
            if (!((a >= 0 && model.known[a]) || (b >= 0 && model.known[b]))) continue;
            const door = doors[index];
            const half = door.width / 2;
            const x = ox + (door.x - rx) * s;
            const y = oy + (door.z - rz) * s;
            if (door.axis === "x") {
                g.moveTo(x - half * s, y);
                g.lineTo(x + half * s, y);
            } else {
                g.moveTo(x, y - half * s);
                g.lineTo(x, y + half * s);
            }
            any = true;
        }
        if (!any) return;
        g.strokeStyle = MINIMAP_COLORS.locked;
        g.lineWidth = width;
        g.lineCap = "butt";
        g.stroke();
    }

    function drawMarkers(g, s, ox, oy, rx, rz, dpr, font) {
        for (let i = 0; i < pickups.count; i += 1) {
            diamond(g, ox + (pickups.data[i * 2] - rx) * s, oy + (pickups.data[i * 2 + 1] - rz) * s, 3.5 * dpr, MINIMAP_COLORS.pickup, dpr);
        }
        for (let i = 0; i < survivors.count; i += 1) {
            cross(g, ox + (survivors.data[i * 2] - rx) * s, oy + (survivors.data[i * 2 + 1] - rz) * s, 4.5 * dpr, MINIMAP_COLORS.survivor);
        }
        g.font = font;
        if (showArena()) arenaMark(g, ox + (arenaPoint.x - rx) * s, oy + (arenaPoint.z - rz) * s, 7 * dpr, dpr);
        if (showEscape()) arrow(g, ox + (escapePoint.x - rx) * s, oy + (escapePoint.z - rz) * s, 0, 7 * dpr, MINIMAP_COLORS.escape, dpr);
    }

    // ---------------------------------------------------------------- corner minimap
    function drawCorner() {
        if (cornerView.dirty) syncCornerSize();
        flushLayers();
        const g = cornerG;
        const size = cornerView.size;
        const dpr = cornerView.dpr;
        const s = cornerView.scale;
        const center = size / 2;
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, size, size);
        // Layers are at the corner's own scale: a 1:1 blit offset by the player.
        // Whole-pixel offset keeps the blit unfiltered (markers stay within 0.5 px of it).
        const lx = Math.round(center - (view.x - raster.originX) * s);
        const ly = Math.round(center - (view.z - raster.originZ) * s);
        g.drawImage(layers.known.canvas, lx, ly);
        g.drawImage(layers.revealed.canvas, lx, ly);
        // Radar reach (detector of motion stays the radar's job; 05 §3.7).
        g.beginPath();
        g.arc(center, center, radarRange * s, 0, TAU);
        g.strokeStyle = MINIMAP_COLORS.range;
        g.lineWidth = dpr;
        g.stroke();
        lockedDoors(g, s, center, center, view.x, view.z, 3 * dpr);
        drawMarkers(g, s, center, center, view.x, view.z, dpr, cornerView.font);
        // Last enemies (GAME-3): on the corner when inside, else an arrow pinned to its edge.
        for (let i = 0; i < lastAliens.count; i += 1) {
            toMinimap(lastAliens.data[i * 2], lastAliens.data[i * 2 + 1], view.x, view.z, s, rel);
            clampToEdge(rel.px, rel.py, center, rules.edgeMargin * dpr, edge);
            if (edge.clamped) arrow(g, center + edge.px, center + edge.py, Math.atan2(edge.px, -edge.py), 6 * dpr, MINIMAP_COLORS.lastAlien, dpr);
            else lastAlienMark(g, center + edge.px, center + edge.py, 5 * dpr, dpr);
        }
        const target = objectiveTarget();
        if (target) {
            toMinimap(target.x, target.z, view.x, view.z, s, rel);
            clampToEdge(rel.px, rel.py, center, rules.edgeMargin * dpr, edge);
            if (edge.clamped) {
                const angle = Math.atan2(edge.px, -edge.py);
                arrow(g, center + edge.px, center + edge.py, angle, 7 * dpr, MINIMAP_COLORS.objective, dpr);
                const distance = Math.round(Math.hypot(target.x - view.x, target.z - view.z));
                if (distance !== distanceValue) {
                    distanceValue = distance;
                    distanceText = `${distance} m`;
                }
                g.font = cornerView.font;
                g.textAlign = "center";
                g.textBaseline = "middle";
                const inward = 13 * dpr;
                const length = Math.hypot(edge.px, edge.py) || 1;
                const tx = center + edge.px - (edge.px / length) * inward;
                const ty = center + edge.py - (edge.py / length) * inward;
                g.lineWidth = 3 * dpr;
                g.strokeStyle = MINIMAP_COLORS.outline;
                g.strokeText(distanceText, tx, ty);
                g.fillStyle = MINIMAP_COLORS.objective;
                g.fillText(distanceText, tx, ty);
            } else if (objectiveAtArena(target)) {
                toMinimap(arenaPoint.x, arenaPoint.z, view.x, view.z, s, rel);
                diamond(g, center + rel.px, center + rel.py - ARENA_PIN.corner * dpr, 5.5 * dpr, MINIMAP_COLORS.objective, 1.5 * dpr);
            } else {
                diamond(g, center + edge.px, center + edge.py, 5.5 * dpr, MINIMAP_COLORS.objective, 1.5 * dpr);
            }
        }
        arrow(g, center, center, -view.yaw, 7 * dpr, MINIMAP_COLORS.player, 1.5 * dpr);
    }

    // ---------------------------------------------------------------- station map
    function drawMap() {
        if (mapView.dirty) syncMapSize();
        if (!mapBase) return;
        if (mapView.baseVersion !== model.version) rebuildMapBase();
        const g = mapG;
        const { scale: s, ox, oy, dpr } = mapView;
        const rx = raster.originX;
        const rz = raster.originZ;
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, mapView.width, mapView.height);
        g.drawImage(mapBase.canvas, 0, 0);
        lockedDoors(g, s, ox, oy, rx, rz, 3.5 * dpr);
        const px = ox + (view.x - rx) * s;
        const py = oy + (view.z - rz) * s;
        // Route to the objective (dashed, 02 §14.3).
        if (route.count > 1) {
            g.beginPath();
            g.moveTo(ox + (route.data[0] - rx) * s, oy + (route.data[1] - rz) * s);
            for (let i = 1; i < route.count; i += 1) {
                g.lineTo(ox + (route.data[i * 2] - rx) * s, oy + (route.data[i * 2 + 1] - rz) * s);
            }
            g.setLineDash(mapView.dash);
            g.lineWidth = 2 * dpr;
            g.lineJoin = "round";
            g.strokeStyle = MINIMAP_COLORS.route;
            g.stroke();
            g.setLineDash(NO_DASH);
        }
        g.beginPath();
        g.arc(px, py, radarRange * s, 0, TAU);
        g.strokeStyle = MINIMAP_COLORS.range;
        g.lineWidth = dpr;
        g.stroke();
        drawMarkers(g, s, ox, oy, rx, rz, dpr, mapView.font);
        // Enemies in radar range: boss larger, ceiling stalkers blink.
        const blink = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(view.t * 9));
        for (let i = 0; i < enemies.count; i += 1) {
            const flags = enemies.data[i * 3 + 2];
            g.globalAlpha = flags & MARKER_FLAG.CEILING ? blink : 1;
            g.beginPath();
            g.arc(ox + (enemies.data[i * 3] - rx) * s, oy + (enemies.data[i * 3 + 1] - rz) * s,
                (flags & MARKER_FLAG.BOSS ? 6 : 3.5) * dpr, 0, TAU);
            g.fillStyle = MINIMAP_COLORS.enemy;
            g.fill();
            g.lineWidth = dpr;
            g.strokeStyle = MINIMAP_COLORS.outline;
            g.stroke();
        }
        g.globalAlpha = 1;
        for (let i = 0; i < lastAliens.count; i += 1) {
            lastAlienMark(g, ox + (lastAliens.data[i * 2] - rx) * s, oy + (lastAliens.data[i * 2 + 1] - rz) * s, 6.5 * dpr, dpr);
        }
        const target = objectiveTarget();
        if (target && objectiveAtArena(target)) {
            diamond(g, ox + (arenaPoint.x - rx) * s, oy + (arenaPoint.z - rz) * s - ARENA_PIN.map * dpr, 6 * dpr, MINIMAP_COLORS.objective, 1.5 * dpr);
        } else if (target) {
            diamond(g, ox + (target.x - rx) * s, oy + (target.z - rz) * s, 7 * dpr, MINIMAP_COLORS.objective, 1.5 * dpr);
        }
        arrow(g, px, py, -view.yaw, 9 * dpr, MINIMAP_COLORS.player, 1.5 * dpr);
    }

    // ---------------------------------------------------------------- legend and labels
    function buildLegend() {
        if (!legend || !doc?.createElement) return;
        legend.replaceChildren();
        for (const [key, text] of MAP_LEGEND) {
            const item = doc.createElement("li");
            const icon = doc.createElement("span");
            icon.className = `map-legend-icon map-legend-icon--${key}`;
            icon.setAttribute("aria-hidden", "true");
            const label = doc.createElement("span");
            label.textContent = text;
            item.append(icon, label);
            legend.append(item);
        }
        legendExplored = doc.createElement("li");
        legendExplored.className = "map-legend-explored";
        legend.append(legendExplored);
        legendObjective = doc.createElement("li");
        legendObjective.className = "map-legend-objective";
        legend.append(legendObjective);
    }

    /** Explored share in the legend and the overlay's aria-label (≤ 1× per second). */
    function updateExplored() {
        const percent = percentOf(model.revealedRatio());
        if (legendExplored) legendExplored.textContent = MINIMAP_TEXT.explored(percent);
        overlay?.setAttribute?.("aria-label", MINIMAP_TEXT.mapExplored(percent));
    }

    /** Current objective row of the legend, rewritten only when the objective changes. */
    function updateObjectiveRow() {
        const tracker = objectiveTracker();
        const changes = tracker ? tracker.changes : -1;
        if (changes === objectiveChanges) return;
        objectiveChanges = changes;
        if (!legendObjective) return;
        const label = tracker?.current?.label ?? "";
        legendObjective.textContent = label ? OBJECTIVE_TEXT.objective(label) : "";
        legendObjective.classList.toggle("hidden", !label);
    }

    function updateCornerAria() {
        ariaPending = false;
        if (!corner) return;
        const label = view.room >= 0 ? rooms[view.room].label : "";
        corner.setAttribute("aria-label", label ? MINIMAP_TEXT.cornerRoom(label) : MINIMAP_TEXT.corner);
    }

    // ---------------------------------------------------------------- model step
    function currentRoom(x, z) {
        const tracking = world.worldHooks?.tracking;
        if (tracking && tracking.roomIndex >= 0) return tracking.roomIndex;
        const index = roomIndexAt(x, z);
        return index >= 0 && index < rooms.length ? index : view.room;
    }

    /** @returns {boolean} true when a room was revealed by this look around */
    function revealAround() {
        revealCandidates(view.room, view, rooms, doors, isDoorOpen, los, rules.revealDistance, candidates, rules.revealDepth);
        let revealed = false;
        for (let i = 0; i < candidates.length; i += 1) revealed = model.reveal(candidates[i]) || revealed;
        return revealed;
    }

    /**
     * MinimapModel.update of 05 §4.8: room, visits and the 5 Hz reveal. Runs every step.
     * @returns {boolean} true when the player's room changed
     */
    function step(x, z, yaw, dt, t = view.t) {
        view.x = x;
        view.z = z;
        view.yaw = yaw;
        view.t = t;
        const room = currentRoom(x, z);
        let changed = false;
        if (room >= 0 && room !== view.room) {
            view.room = room;
            model.visit(room);
            changed = true;
            ariaPending = true;
            forceDraw = true;
        }
        revealTimer += dt;
        if (changed || revealTimer >= rules.revealInterval) {
            revealTimer = 0;
            // MAP-1: a room revealed through a door is painted in this very frame. The sensor
            // (hud.js, order 1200) shows its contacts from the next frame on, so a dot never
            // lies on a part of the corner map that the 15 Hz draw has not painted yet.
            if (revealAround()) forceDraw = true;
        }
        return changed;
    }

    /**
     * Drawing of one real frame (≤ 15 Hz, immediately after a room change, a reveal or a toggle).
     * @param {string} [mode] "corner" | "full" (default: the current mode)
     */
    function draw(mode = expanded ? "full" : "corner", level = ctx.level) {
        const full = mode === "full";
        if (full ? !mapG : !cornerG) return false;
        const started = clock();
        collectMarkers(level, full);
        if (full) {
            if (routeTimer >= rules.routeInterval) {
                routeTimer = 0;
                computeRoute();
            }
            drawMap();
            mapDraws += 1;
        } else {
            drawCorner();
            cornerDraws += 1;
        }
        drawCount += 1;
        lastDrawMs = clock() - started;
        return true;
    }

    function render(dt, level) {
        drawTimer += dt;
        ariaTimer += dt;
        if (expanded) routeTimer += dt;
        if (ariaTimer >= rules.ariaInterval) {
            ariaTimer = 0;
            if (ariaPending) updateCornerAria();
            if (expanded) updateExplored();
        }
        if (expanded) updateObjectiveRow();
        if (!forceDraw && drawTimer < rules.drawInterval) return;
        drawTimer = 0;
        forceDraw = false;
        draw(expanded ? "full" : "corner", level);
    }

    /** Opens or closes the station map (does not pause the game). */
    function setExpanded(on) {
        const next = Boolean(on) && !disposed;
        if (next === expanded) return expanded;
        expanded = next;
        overlay?.classList.toggle("hidden", !expanded);
        corner?.classList.toggle("is-covered", expanded);
        // GAME-6: the open map hides the left HUD column and the centre messages (css), the
        // motion sensor (hud.js) hides with the corner view and comes back at the next draw.
        hudRoot?.classList?.toggle("map-open", expanded);
        if (expanded) sensorView(false);
        else cornerView.dirty = true;
        if (expanded) {
            mapView.dirty = true;
            routeTimer = rules.routeInterval;
            objectiveChanges = -2;
            updateExplored();
            updateObjectiveRow();
        } else {
            overlay?.setAttribute?.("aria-label", MINIMAP_TEXT.map);
            // The base canvas (up to ≈ 15 MB at 1080p × 2) lives only while the map is open.
            releaseCanvas(mapBase);
            mapBase = null;
            mapView.dirty = true;
        }
        forceDraw = true;
        return expanded;
    }

    // ---------------------------------------------------------------- wiring
    const subscriptions = [];
    if (ctx?.bus?.on) {
        subscriptions.push(ctx.bus.on(EVENTS.inputMap, () => setExpanded(!expanded)));
        subscriptions.push(ctx.bus.on(EVENTS.levelCleared, () => setExpanded(false)));
    }
    // Pause = the pointer lock is released (Esc): close the map (02 §14.3).
    const onPointerLock = () => {
        if (expanded && !doc?.pointerLockElement) setExpanded(false);
    };
    const onResize = () => {
        cornerView.dirty = true;
        mapView.dirty = true;
        forceDraw = true;
    };
    doc?.addEventListener?.("pointerlockchange", onPointerLock);
    win?.addEventListener?.("resize", onResize);

    if (corner) {
        corner.classList.remove("hidden", "is-covered");
        corner.setAttribute("aria-label", MINIMAP_TEXT.corner);
    }
    overlay?.classList.add("hidden");
    overlay?.setAttribute?.("aria-label", MINIMAP_TEXT.map);
    buildLegend();
    // Backing stores are sized at the first draw (the game screen is hidden while loading).

    // The player already stands on the sector start (level-runtime step 5).
    const start = ctx?.player?.camera?.position;
    if (start) step(start.x, start.z, ctx.player.yaw ?? 0, 0);

    const system = {
        id: "minimap",
        order: MINIMAP_SYSTEM_ORDER,
        model,
        raster,
        /** MAP-1: the contact mask of the motion sensor (hud.js#updateRadar reads it every frame). */
        sensorMask,
        update(dt, t, frame) {
            if (disposed) return;
            const player = frame?.player ?? ctx.player;
            const position = player?.camera?.position;
            if (!position) return;
            step(position.x, position.z, player.yaw ?? 0, dt, t);
            if (frame?.realFrame) render(dt, frame.level ?? ctx.level);
        },
        step,
        draw,
        setExpanded,
        /** Toggles the station map, or sets it when `value` is a boolean; returns the new state. */
        toggle(value) {
            return setExpanded(typeof value === "boolean" ? value : !expanded);
        },
        get expanded() {
            return expanded;
        },
        /** getMinimapState of 05 §3.8 (allocates; test API). */
        state() {
            // With enemies (MAP-1): the contacts the station map draws and those the mask hides.
            collectMarkers(ctx?.level ?? null, true);
            const target = objectiveTarget();
            return {
                enabled: !disposed,
                visible: Boolean(corner) && !disposed && !expanded && !corner.classList.contains("hidden"),
                expanded,
                playerRoomId: view.room >= 0 ? rooms[view.room].id : null,
                visitedRoomIds: model.visitedIds(rooms),
                revealedRatio: round4(model.revealedRatio()),
                markers: {
                    objective: target ? { x: target.x, z: target.z } : null,
                    pickups: pickups.count,
                    survivors: survivors.count,
                    lastAliens: lastAliens.count,
                    // MAP-1: enemies in radar range drawn by the sensor / hidden by its mask.
                    enemies: enemies.count,
                    enemiesHidden: maskedEnemies,
                },
                // GAME-4: CSS px per metre of the corner view (= the motion sensor's scale).
                cornerScale: cornerView.dpr > 0 && cornerView.scale > 0 ? round4(cornerView.scale / cornerView.dpr) : null,
                drawCount,
                lastDrawMs: round4(lastDrawMs),
                // Additive (B5): exploration counters, draw split, route.
                revealedRooms: model.revealedCount,
                revealedRoomIds: model.revealedIds(rooms),
                knownRooms: model.knownCount,
                visitedRooms: model.visitedCount,
                totalRooms: rooms.length,
                knownAll: model.allKnown,
                cornerDraws,
                mapDraws,
                routePoints: route.count,
                drawing: Boolean(cornerG || mapG),
            };
        },
        dispose() {
            if (disposed) return;
            setExpanded(false);
            disposed = true;
            sensorView(null);
            hudRoot?.classList?.remove("map-open");
            subscriptions.splice(0).forEach((unsubscribe) => unsubscribe());
            doc?.removeEventListener?.("pointerlockchange", onPointerLock);
            win?.removeEventListener?.("resize", onResize);
            if (corner) {
                cornerG?.setTransform?.(1, 0, 0, 1, 0, 0);
                cornerG?.clearRect?.(0, 0, corner.width, corner.height);
                corner.classList.add("hidden");
                corner.classList.remove("is-covered");
                corner.setAttribute("aria-label", MINIMAP_TEXT.corner);
            }
            if (mapCanvas) {
                mapG?.setTransform?.(1, 0, 0, 1, 0, 0);
                mapG?.clearRect?.(0, 0, mapCanvas.width, mapCanvas.height);
            }
            legend?.replaceChildren?.();
            releaseCanvas(layers?.known);
            releaseCanvas(layers?.revealed);
            releaseCanvas(mapBase);
            layers = null;
            mapBase = null;
            if (world.exploration === model) delete world.exploration;
        },
    };
    return system;
}

const NO_DASH = Object.freeze([]);

/** providers.minimap (05 §3.4 step 7) of world/install.js. */
export function createMinimapProvider(options = {}) {
    return (ctx, world) => createMinimapSystem(ctx, world, options);
}
