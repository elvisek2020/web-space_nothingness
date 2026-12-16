// [D] v7 sector lighting rig = providers.lighting (04 §3.3, §5; 05 §3.4 step 4).
// Loaded only by render/visuals-install.js with a dynamic import().
//
// Per sector: dressing of the v7 world (D8, visuals/dressing/*: kit parts merged into
// stream B's render groups, before the bake) and the space backdrop behind the
// windows → theme → enriched anchors (visuals/anchor-content.js) →
// ctx.lights.setAnchors(anchors, { ambient, hemisphere }) → fixture lenses, fog,
// procedural environment, room light model (setRoomPower / getRoomLight /
// sampleIrradiance), baked bounce light (D7: constant per-room fill at once, the
// bake replaces it off the main thread), AmbientTracker → pool.setAmbient
// (over bakeField2D once baked), exposure estimate.
// REN-1 (hotfix v7.1): every frame the rig tells the pool which room the camera is in and
// which doors of that room are near (pool.setFocus), so the pool keeps a key light lit in the
// room and behind the doors the player walks to (render/light-pool.js).
// The rig creates no PointLight or SpotLight (04 §16.3): every light belongs to
// the pool (A). Fog and environment are session objects: the FogExp2 instance
// and the PMREM size never change, so no program is recompiled between sectors
// (01 §4.1 rule 3); dispose() leaves them in place.
import * as THREE from "three";
import { visualProfile } from "../config/visuals.js";
import { createRng } from "../core/rng.js";
import { SYSTEM_ORDER } from "../game/loop.js";
import { AMBIENT_DEFAULTS, AmbientTracker } from "../visuals/ambient-tracker.js";
import { ENRICHED_ANCHOR_SEED, enrichAnchors } from "../visuals/anchor-content.js";
import { fillConstantIrradiance, hasBakedMaterial } from "../visuals/bake/bake-client.js";
import { setRoomTint } from "../visuals/bake/baked-material.js";
import { IrradianceField, packFixtures, roomBounceTable } from "../visuals/bake/bake-core.js";
import { buildStationDressing } from "../visuals/dressing/station-dressing.js";
import { EnvironmentMaps } from "../visuals/env/environment-map.js";
import { attachSpaceBackdrop } from "../visuals/env/space-backdrop.js";
import { ExposureController, estimateLuminance } from "../visuals/exposure.js";
import { FixtureLenses } from "../visuals/fixture-lenses.js";
import { kelvinToLinearRGB, linearRGBToHex } from "../visuals/photometry.js";
import { RoomLightField } from "../visuals/room-light.js";
import { buildRoomTintGrid } from "../visuals/shell/room-tint.js";
import { themeForLevel } from "../visuals/themes.js";

/** Longest wait for the texture sets before the prewarm (production loading screen). */
export const TEXTURE_READY_TIMEOUT_MS = 8000;

/**
 * Session objects of the v7 look per scene: the single FogExp2 and the
 * environment maps (one PMREM generator per renderer).
 */
const sessions = new WeakMap();

function sessionFor(ctx) {
    const scene = ctx.scene;
    let session = sessions.get(scene);
    if (!session) {
        // A FogExp2 that already hangs on the scene (created by the pipeline for the
        // session warm-up, A4) is adopted, so its programs stay valid.
        const fog = scene.fog?.isFogExp2 ? scene.fog : new THREE.FogExp2(0x07090b, 0.022);
        session = { fog, environment: null, environmentRenderer: null };
        sessions.set(scene, session);
    }
    return session;
}

/** The session environment maps of `ctx` (null without a renderer); exported for tests and the test API. */
export function lightingSession(ctx) {
    return ctx?.scene ? sessions.get(ctx.scene) ?? null : null;
}

/** Applies a theme to the session fog and background (one FogExp2, recoloured). */
function applyFog(scene, session, theme) {
    session.fog.color.setHex(theme.fog.color);
    session.fog.density = theme.fog.density;
    scene.fog = session.fog;
    scene.background = session.fog.color;
}

/** Builds or reuses the session environment maps and puts the theme's map on the scene. */
function applyEnvironment(ctx, session, theme, accent, profile) {
    if (!ctx.renderer) return false;
    if (!session.environment || session.environmentRenderer !== ctx.renderer) {
        session.environment?.dispose();
        session.environment = new EnvironmentMaps(ctx.renderer, { size: profile.envMapSize ?? 256 });
        session.environmentRenderer = ctx.renderer;
    }
    ctx.scene.environment = session.environment.update(theme, accent);
    return true;
}

/**
 * Context restore hook (CORR-8): rebuilds the session environment map, which a lost WebGL
 * context leaves black, and puts it back on the scene. Runs before the prewarm that follows
 * a restore, so its programs are compiled and released outside play.
 * @param {object} ctx GameContext (scene, renderer)
 * @returns {boolean} true when a map was rebuilt
 */
export function restoreLightingSession(ctx) {
    const session = lightingSession(ctx);
    if (!session?.environment || !ctx.renderer || session.environmentRenderer !== ctx.renderer) return false;
    const texture = session.environment.rebuild();
    if (!texture) return false;
    ctx.scene.environment = texture;
    return true;
}

/**
 * Session part of the v7 look before the first sector (A's request for the session
 * warm-up at login, 01 §6.7): the FogExp2, the background and the environment map
 * exist with the final program variants (fog exp2, CubeUV of LOOK.envMapSize) before
 * any sector is built. Sector rigs recolour the same objects. Idempotent.
 * @param {object} ctx GameContext (scene, renderer)
 * @param {{ quality?: string, test?: boolean, config?: object }} [options] config = level for the theme (default sector 1)
 * @returns {boolean} false without a scene
 */
export function prepareLightingSession(ctx, options = {}) {
    if (!ctx?.scene) return false;
    const session = sessionFor(ctx);
    if (session.prepared && (session.environment || !ctx.renderer)) return true;
    const config = options.config ?? null;
    const theme = themeForLevel(config ?? 1);
    const profile = visualProfile(options.quality ?? "high", { visuals: "v7", test: Boolean(options.test) });
    applyFog(ctx.scene, session, theme);
    if (applyEnvironment(ctx, session, theme, config?.accent, profile)) {
        ctx.scene.environmentIntensity = AMBIENT_DEFAULTS.envMin;
    }
    session.prepared = true;
    return true;
}

/** Doors farther than this from the camera are not handed to the pool (its entry radius + hold). */
export const FOCUS_DOOR_RADIUS = 9;
/** Leaves this far open count as open: the room behind is seen (world/doors.js visibleAbove). */
export const FOCUS_OPEN_ABOVE = 0.02;

/**
 * REN-1 (hotfix v7.1): the pool's focus of a sector. `update(x, z)` finds the camera's room and
 * hands the pool the doors of that room that can be walked through and are near
 * (pool.setFocus): the room on the other side, the door's position, whether it is open.
 * Always-open portals (door.kind "open": zone borders inside one space) are not doors here:
 * both sides are seen all the time and the distance score serves them. Locked doors lead
 * nowhere. Allocation free per frame.
 * @param {object} world WorldData (doors, collision.roomAt, worldHooks.doors)
 * @param {object|null} pool FixedLightPool
 * @param {(x: number, z: number) => string|null} [roomAt] fallback room lookup (RoomLightField)
 */
export function createPoolFocus(world, pool, roomAt = null) {
    const active = typeof pool?.setFocus === "function";
    const byRoom = new Map();
    let longest = 0;
    if (active) {
        for (const door of world?.doors ?? []) {
            if (!door || door.kind === "open" || door.a === door.b) continue;
            for (const [from, to] of [[door.a, door.b], [door.b, door.a]]) {
                if (from === null || from === undefined || to === null || to === undefined) continue;
                if (!byRoom.has(from)) byRoom.set(from, []);
                byRoom.get(from).push({ id: door.id, roomId: to, x: door.x, z: door.z });
                longest = Math.max(longest, byRoom.get(from).length);
            }
        }
    }
    const entries = Array.from({ length: longest }, () => ({ roomId: null, x: 0, z: 0, open: false }));
    let roomId = null;
    return {
        active,
        /** Room of the camera at the last update (null before the first one or outside every room). */
        get roomId() {
            return roomId;
        },
        update(x, z) {
            if (!active) return 0;
            const found = world?.collision?.roomAt?.(x, z) ?? roomAt?.(x, z) ?? null;
            // Between two cells of the walk grid (a door frame) the last room stays.
            if (found !== null) roomId = found;
            const doors = roomId === null ? null : byRoom.get(roomId) ?? null;
            const hooks = world?.worldHooks?.doors ?? null;
            let count = 0;
            if (doors) {
                for (let index = 0; index < doors.length; index += 1) {
                    const door = doors[index];
                    const dx = door.x - x;
                    const dz = door.z - z;
                    if (dx * dx + dz * dz > FOCUS_DOOR_RADIUS * FOCUS_DOOR_RADIUS) continue;
                    if (hooks?.isLocked?.(door.id)) continue;
                    const entry = entries[count];
                    entry.roomId = door.roomId;
                    entry.x = door.x;
                    entry.z = door.z;
                    // Without door hooks (unit tests, legacy worlds) a door counts as open.
                    entry.open = typeof hooks?.getOpenness === "function" ? hooks.getOpenness(door.id) > FOCUS_OPEN_ABOVE : true;
                    count += 1;
                }
            }
            pool.setFocus(roomId, entries, count);
            return count;
        },
        dispose() {
            if (active) pool.setFocus(null, null, 0);
        },
    };
}

/** Ambient colour of a theme: the main white balance, half way to neutral (sRGB hex). */
export function ambientColor(theme) {
    const rgb = kelvinToLinearRGB(theme?.mainK ?? 4300, theme?.whiteK);
    return linearRGBToHex(0.5 + rgb.r * 0.5, 0.5 + rgb.g * 0.5, 0.5 + rgb.b * 0.5);
}

function withTimeout(promise, ms) {
    let timer = null;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Room.index of every room id and door id (a door mesh belongs to the room on its
 * side a; B puts door frames in world.staticMeshes with userData.roomId = door id).
 */
export function bakeRoomIndex(world) {
    const byId = new Map();
    (world?.rooms ?? []).forEach((room, position) => {
        if (!byId.has(room.id)) byId.set(room.id, Number.isInteger(room.index) ? room.index : position);
    });
    for (const door of world?.doors ?? []) {
        if (byId.has(door.id)) continue;
        const room = byId.get(door.a) ?? byId.get(door.b);
        if (room !== undefined) byId.set(door.id, room);
    }
    return byId;
}

/** Static meshes of a world that draw with a baked surface material (04 §6.1). */
export function bakedStaticMeshes(world) {
    return (Array.isArray(world?.staticMeshes) ? world.staticMeshes : []).filter(hasBakedMaterial);
}

/**
 * v7 lighting system of one sector (LightingSystem, 04 §3.3).
 * @param {object} ctx GameContext (scene, lights, renderer, flags)
 * @param {object} world WorldData (lightAnchors, rooms, walkGrid, seed, playerStart)
 * @param {object} config LEVEL_CONFIGS[i] (number, accent)
 * @param {{ quality?: string, test?: boolean, materials?: object|null }} [options]
 *   materials = the v7 material factories (texture library for `ready`)
 */
export function createLightingV7(ctx, world, config, options = {}) {
    const scene = ctx.scene ?? null;
    const quality = options.quality ?? "high";
    const test = Boolean(options.test);
    const profile = visualProfile(quality, { visuals: "v7", test });
    const theme = themeForLevel(config);
    const pool = ctx.lights ?? null;
    const fixedPool = pool?.kind === "fixed";
    const session = scene ? sessionFor(ctx) : null;

    // 0. Dressing (04 §8, D8): kit parts in B's render groups, merged into B's meshes of the
    // same material. Before the baked bounce below, so the bake sees it. LOOK.kitDensity
    // (test mode 0; rebuildDressing() forces a density for tests and measurements).
    const dressingOptions = (density) => ({
        materials: options.materials ?? null,
        density,
        quality,
        sector: config.number,
    });
    let dressing = buildStationDressing(world, dressingOptions(profile.kitDensity ?? 0));
    // PERF-2: the dressing's own meshes are detail (hidden in far rooms by ctx.visibility).
    let detailMeshes = null;
    const registerDetail = () => {
        detailMeshes = dressing?.meshes ?? null;
        ctx.visibility?.setDetail?.(detailMeshes, world);
    };
    registerDetail();
    // Room palette (round 2): one tint texture for the sector, shared by every baked surface
    // material (uniforms and texture data only: no program or material changes).
    setRoomTint(buildRoomTintGrid(world.rooms ?? [], config.number));
    // Space behind the windows (04 §8.5): D's star sphere and planet in B's backdrop group.
    const backdrop = attachSpaceBackdrop(world, { sector: config.number, seed: world.seed ?? 0, quality, accent: config.accent });

    // 1. Anchors: D content over B's positions (04 §5.3), deterministic per world seed.
    const source = world.lightAnchors ?? [];
    const rng = createRng(((world.seed ?? 0) ^ ENRICHED_ANCHOR_SEED) >>> 0).fork("lights");
    const anchors = enrichAnchors(source, world.rooms ?? [], theme, rng);
    const anchorById = new Map(anchors.map((anchor) => [anchor.id, anchor]));

    // 2. Room light model and ambient tracking. The tracker samples the baked field
    // (bakeField2D) once it exists, the analytic room field before (04 §5.7).
    const field = new RoomLightField(world, anchors, { ambientFloor: theme.ambientFloor });
    const fallbackIrradiance = Math.min(0.3, Math.max(0.03, field.meanField()));
    let bakedField = null;
    /** Bounce at (x, z): baked field scaled by the room power (setRoomPower), else the room field. */
    function sampleBounce(x, z) {
        if (bakedField) {
            const value = bakedField.sample(x, z);
            if (value >= 0) {
                const position = field.roomIndexAt(x, z);
                const power = position >= 0 ? field.power[position] : 1;
                return theme.ambientFloor + (value - theme.ambientFloor) * power;
            }
        }
        return field.sampleOrMissing(x, z);
    }
    const tracker = new AmbientTracker(sampleBounce, { ambientFloor: theme.ambientFloor });
    const start = world.playerStart ?? { x: 0, y: 1.6, z: 0 };
    tracker.reset(start.x ?? 0, start.z ?? 0);
    const ambientHex = ambientColor(theme);

    // 2b. Baked bounce light (04 §6). At once: every static baked mesh gets the
    // constant bounce of the room each vertex faces (04 §6.3 bake-off value, also
    // in test mode and before the bake finishes). Production (LOOK.bake) bakes the
    // per-vertex irradiance and bakeField2D off the main thread (BakeClient).
    const roomIndexById = bakeRoomIndex(world);
    const fieldPositionById = new Map(field.indexById);
    for (const door of world.doors ?? []) {
        if (fieldPositionById.has(door.id)) continue;
        const position = field.indexById.get(door.a) ?? field.indexById.get(door.b);
        if (position !== undefined) fieldPositionById.set(door.id, position);
    }
    const constantAt = (x, z) => {
        const position = field.roomIndexAt(x, z);
        return position >= 0 ? field.field[position] : -1;
    };
    const constantOf = (mesh) => {
        const position = fieldPositionById.get(mesh?.userData?.roomId);
        return position === undefined ? fallbackIrradiance : field.field[position];
    };
    // Static baked meshes: B's (dressing merged into them) and the dressing's own meshes.
    let statics = bakedStaticMeshes(world).concat(dressing?.meshes ?? []);
    const bakeState = {
        mode: statics.length ? "constant" : "off",
        task: null,
        stats: null,
        fixtures: 0,
        constantMeshes: 0,
        constantVertices: 0,
        error: null,
    };
    if (statics.length) {
        const filled = fillConstantIrradiance(statics, constantAt, constantOf, { force: true });
        bakeState.constantMeshes = filled.meshes;
        bakeState.constantVertices = filled.vertices;
    }
    const bakeClient = options.bakeClient ?? null;
    const canBake = Boolean(bakeClient) && statics.length > 0 && Boolean(world.walkGrid?.cells);
    let rigUpdates = 0;

    // 3. Pool: anchors, ambient and hemisphere (the hemisphere stays dark in v7, 04 §5.7).
    if (fixedPool) {
        pool.setAnchors(anchors, {
            ambient: { color: ambientHex, intensity: tracker.value },
            hemisphere: { sky: 0xffffff, ground: 0x000000, intensity: 0 },
        });
    }
    // REN-1: the pool's focus (camera room and its doors), see createPoolFocus.
    const focus = createPoolFocus(world, fixedPool ? pool : null, (x, z) => {
        const position = field.roomIndexAt(x, z);
        return position >= 0 ? world.rooms?.[position]?.id ?? null : null;
    });
    focus.update(start.x ?? 0, start.z ?? 0);

    // 4. Fog and background: one FogExp2 per session, recoloured (04 §5.7).
    if (session) applyFog(scene, session, theme);

    // 5. Procedural environment (PMREM of an emission-only room), once per sector.
    let environmentIntensity = 0;
    if (session && applyEnvironment(ctx, session, theme, config.accent, profile)) {
        environmentIntensity = tracker.environmentIntensity;
        scene.environmentIntensity = environmentIntensity;
    }

    // 6. Fixture lenses.
    const lenses = new FixtureLenses(anchors, world.rooms ?? []);
    scene?.add(lenses.group);

    // 7. Exposure estimate (applied by the v7 post chain, D6).
    const exposure = new ExposureController();
    const slots = fixedPool ? pool.staticLights?.length ?? pool.budget?.pointStatic ?? 0 : 0;
    const assignedIds = new Array(slots).fill(null);
    const assigned = new Array(Math.max(slots, 1)).fill(null);
    const viewer = { x: start.x ?? 0, z: start.z ?? 0 };
    const eye = { x: start.x ?? 0, y: start.y ?? 1.6, z: start.z ?? 0 };
    let luminance = 0;

    function estimate() {
        if (fixedPool) {
            pool.getAssignedAnchorIds(assignedIds);
            let count = 0;
            for (let i = 0; i < assignedIds.length; i += 1) {
                const anchor = assignedIds[i] === null ? undefined : anchorById.get(assignedIds[i]);
                if (anchor) {
                    assigned[count] = anchor;
                    count += 1;
                }
            }
            luminance = estimateLuminance(tracker.fieldAtCamera, assigned, count, eye.x, eye.y, eye.z);
        } else {
            luminance = estimateLuminance(tracker.fieldAtCamera, anchors, anchors.length, eye.x, eye.y, eye.z);
        }
        return luminance;
    }
    exposure.reset(1);
    estimate();
    exposure.update(10, luminance); // converged start value

    let userBrightness = 1;
    let disposed = false;

    // 8. Bake (04 §6.3): per-vertex bounce of the static meshes and bakeField2D.
    function startBake() {
        if (!canBake || disposed) return Promise.resolve(null);
        bakeState.task?.cancel();
        const roomIndexOf = (roomId) => roomIndexById.get(roomId) ?? -1;
        const packed = packFixtures(anchors, roomIndexOf);
        const rooms = roomBounceTable(world.rooms ?? [], anchors, field.average);
        const entries = [];
        for (const mesh of statics) {
            // Fixture lenses, glass and signs keep the constant (B: userData.bake === false).
            if (mesh.userData?.bake === false || mesh.isInstancedMesh) continue;
            // Merged dressing (D8) may carry userData.bakeInstances = { instanceOf: Int32Array per
            // vertex, centers: Float32Array xyz per instance }: visibility per instance (04 §6.2).
            const instances = mesh.userData?.bakeInstances ?? null;
            entries.push({
                mesh,
                room: roomIndexOf(mesh.userData?.roomId),
                instanceOf: instances?.instanceOf ?? null,
                instanceCenters: instances?.centers ?? null,
            });
        }
        bakeState.mode = "pending";
        bakeState.fixtures = packed.count;
        bakeState.error = null;
        const task = bakeClient.bakeSector({
            walkGrid: world.walkGrid,
            fixtures: packed.fixtures,
            rooms,
            ambientFloor: theme.ambientFloor,
            entries,
            onField(result) {
                if (disposed || bakeState.task !== task) return;
                bakedField = new IrradianceField(result);
                // Before the first frame (loading screen): start converged on the baked field.
                if (rigUpdates === 0) {
                    tracker.reset(viewer.x, viewer.z);
                    estimate();
                    exposure.reset(1);
                    exposure.update(10, luminance);
                }
            },
        });
        bakeState.task = task;
        return task.done.then((stats) => {
            if (bakeState.task !== task) return stats;
            bakeState.stats = stats;
            bakeState.mode = stats.cancelled ? "cancelled" : "baked";
            if (ctx.flags?.debug && !stats.cancelled) {
                console.info("[ORION-9] bake", {
                    level: config.number,
                    ms: Math.round(stats.ms),
                    cpuMs: Math.round(stats.cpuMs),
                    vertices: stats.vertices,
                    meshes: stats.meshes,
                    mode: stats.mode,
                    fixtures: packed.count,
                });
            }
            return stats;
        }, (error) => {
            if (bakeState.task === task) {
                bakeState.mode = "failed";
                bakeState.error = String(error?.message || error);
            }
            console.warn("[ORION-9] bake failed, the constant room bounce stays", error);
            return null;
        });
    }
    const bakeDone = profile.bake && canBake ? startBake() : null;

    // 9. Ready: the bake and the texture sets on the GPU before the prewarm (R-INT5;
    // textures in production only).
    const library = !test ? options.materials?.getLibrary?.() ?? null : null;
    const texturesReady = library
        ? withTimeout(library.ready, TEXTURE_READY_TIMEOUT_MS)
            .then(() => {
                if (ctx.renderer) library.initAll(ctx.renderer);
            })
            .catch((error) => console.warn("[ORION-9] v7 textures not ready", error))
        : null;
    const ready = texturesReady || bakeDone
        ? Promise.all([texturesReady, bakeDone]).then(() => undefined)
        : Promise.resolve();

    function bakeStats() {
        const stats = bakeState.stats;
        return {
            mode: bakeState.mode,
            ms: stats?.ms ?? 0,
            cpuMs: stats?.cpuMs ?? 0,
            vertices: stats?.vertices ?? 0,
            meshes: stats?.meshes ?? 0,
            jobs: stats?.jobs ?? 0,
            worker: Boolean(stats?.worker),
            fieldCells: stats?.fieldCells ?? 0,
            fieldMs: stats?.fieldMs ?? 0,
            fixtures: bakeState.fixtures,
            baked: Boolean(bakedField),
            constantMeshes: bakeState.constantMeshes,
            constantVertices: bakeState.constantVertices,
            error: bakeState.error,
        };
    }

    return {
        id: "lighting",
        order: SYSTEM_ORDER.lighting,
        version: "v7",
        theme,
        anchors,
        ready,
        lenses,
        field,
        tracker,
        /** REN-1: the pool's focus of this sector (camera room, near doors). */
        focus,
        /** Sector mean of the room bounce: constant bakedIrradiance of baked meshes outside the static world. */
        bakedFallbackIrradiance: fallbackIrradiance,
        /** bakeField2D sampler once baked (IrradianceField), else null. */
        get bakedField() {
            return bakedField;
        },
        get exposure() {
            return exposure.value;
        },
        get luminance() {
            return luminance;
        },
        get environmentIntensity() {
            return environmentIntensity;
        },
        get brightness() {
            return userBrightness;
        },
        update(dt, t, frame) {
            if (disposed) return;
            rigUpdates += 1;
            const position = frame?.player?.camera?.position ?? ctx.camera?.position ?? null;
            if (position) {
                viewer.x = position.x;
                viewer.z = position.z;
                eye.x = position.x;
                eye.y = position.y;
                eye.z = position.z;
            }
            focus.update(viewer.x, viewer.z);
            pool?.update(dt, viewer, t);
            if (field.update(dt) > 0) {
                lenses.refreshAll(t);
                field.clearChanged();
            }
            lenses.update(t);
            if (tracker.update(dt, viewer.x, viewer.z)) estimate();
            exposure.update(dt, luminance);
            if (fixedPool) pool.setAmbient(null, tracker.value);
            if (session?.environment && scene) {
                environmentIntensity = tracker.environmentIntensity;
                scene.environmentIntensity = environmentIntensity;
            }
        },
        /** Linear power ramp of every anchor in the room (04 §5.9, request C #5). */
        setRoomPower(roomId, factor, rampSeconds = 0) {
            return field.setRoomPower(roomId, factor, rampSeconds);
        },
        /** Current light of a room 0..1 (mean powerScale of live anchors). */
        getRoomLight(roomId) {
            return field.getRoomLight(roomId);
        },
        /**
         * Bounce irradiance (luminance) at (x, z) for the AI's "room light" (04 §3.3):
         * the baked field scaled by the room power, else the analytic room field.
         */
        sampleIrradiance(x, z) {
            const value = sampleBounce(x, z);
            return value >= 0 ? value : theme.ambientFloor;
        },
        /**
         * Constant room bounce for baked meshes without the attribute under `roots`
         * (meshes outside world.staticMeshes, e.g. door leaves).
         * @returns {{ meshes: number, vertices: number }}
         */
        fillBakedConstants(roots) {
            const meshes = [];
            const users = new Map();
            (Array.isArray(roots) ? roots : [roots]).forEach((root) => root?.traverse?.((object) => {
                if (!hasBakedMaterial(object) || object.geometry?.attributes?.bakedIrradiance) return;
                meshes.push(object);
                users.set(object.geometry, (users.get(object.geometry) ?? 0) + 1);
            }));
            // A geometry drawn by several meshes cannot hold per-room
            // values: it gets the sector mean.
            const own = [];
            const shared = [];
            for (const mesh of meshes) (users.get(mesh.geometry) > 1 ? shared : own).push(mesh);
            const result = fillConstantIrradiance(own, constantAt, constantOf);
            const sharedResult = fillConstantIrradiance(shared, () => -1, () => fallbackIrradiance);
            return { meshes: result.meshes + sharedResult.meshes, vertices: result.vertices + sharedResult.vertices };
        },
        /**
         * Bakes the sector now, also where the profile does not (test mode: E2E and
         * measurements). @returns {Promise<object|null>} bake statistics, null without bake
         */
        rebake() {
            return startBake();
        },
        /**
         * Re-dresses the sector at `density` (tests and measurements: test mode has none),
         * refills the constant bounce of every static mesh; a running bake is cancelled
         * (call rebake() for the per-vertex bounce). @returns {object|null} dressing statistics
         */
        rebuildDressing(density = 1) {
            if (disposed) return null;
            bakeState.task?.cancel();
            dressing?.dispose();
            dressing = buildStationDressing(world, dressingOptions(density));
            registerDetail();
            statics = bakedStaticMeshes(world).concat(dressing?.meshes ?? []);
            if (statics.length) {
                const filled = fillConstantIrradiance(statics, constantAt, constantOf, { force: true });
                bakeState.constantMeshes = filled.meshes;
                bakeState.constantVertices = filled.vertices;
                bakeState.mode = "constant";
            }
            return dressing ? { ...dressing.stats } : null;
        },
        /** Dressing of the sector (D8) or null. */
        get dressing() {
            return dressing;
        },
        /**
         * Brightness setting 50–150 %. The renderer exposure already follows it
         * (pipeline.setExposure); the v7 final pass lifts the blacks with it (D6).
         */
        setBrightness(scale) {
            userBrightness = Number.isFinite(scale) ? scale : 1;
        },
        getStats() {
            let dead = 0;
            let flickering = 0;
            for (const anchor of anchors) {
                if (anchor.dead) dead += 1;
                else if (anchor.flicker && anchor.flicker !== "none") flickering += 1;
            }
            return {
                theme: theme.key,
                anchors: anchors.length,
                deadAnchors: dead,
                flickeringAnchors: flickering,
                lenses: lenses.instanceCount,
                animatedLenses: lenses.animatedCount,
                ambient: tracker.value,
                fieldAtCamera: tracker.fieldAtCamera,
                exposure: exposure.value,
                luminance,
                envIntensity: environmentIntensity,
                envBuilds: session?.environment?.builds ?? 0,
                envMs: session?.environment?.lastMs ?? 0,
                fog: scene?.fog?.isFogExp2 ? { color: scene.fog.color.getHex(), density: scene.fog.density } : null,
                pool: fixedPool ? "fixed" : "none",
                bake: bakeStats(),
                dressing: dressing ? { ...dressing.stats } : null,
                backdrop: Boolean(backdrop),
                // TEST-1: the content profile this sector was built with (lean test overrides or
                // production) and the session texture size actually generated.
                look: {
                    lean: test,
                    textureSize: options.materials?.getStats?.()?.textures?.textureSize ?? profile.textureSize,
                    kitDensity: profile.kitDensity ?? 0,
                    bake: Boolean(profile.bake),
                    lightCones: profile.lightCones ?? 0,
                    dustMotes: profile.dustMotes ?? 0,
                },
            };
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            bakeState.task?.cancel();
            bakedField = null;
            pool?.setAnchors([]);
            focus.dispose();
            lenses.dispose();
            // Only this sector's registration (the next sector may already have its own).
            if (detailMeshes && ctx.visibility?.detailSource === detailMeshes) ctx.visibility.setDetail(null);
            dressing?.dispose();
            dressing = null;
            backdrop?.dispose();
            // Fog, background and environment are session objects: they stay (01 §4.1 rule 3).
        },
    };
}
