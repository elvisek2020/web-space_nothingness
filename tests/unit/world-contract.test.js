// [INT/B] WorldData v7 contract (05 §4.1, §7.2, 02 §11): the v7 generator +
// plan-to-world on 9 sectors × 5 seeds (plan and WorldData determinism, rules 1–6,
// the 02 §11.2 additions; no three). F2 deleted the legacy octagon adapter and its
// collision facade; the generic validateWorldData checks run on a v7 world.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { FEATURES, GAME_CONFIG, LEVEL_CONFIGS, SPAWN_SAFE_RADIUS } from "../../app/static/js/config.js";
import { LEVEL_LAYOUTS } from "../../app/static/js/config/level-layouts.js";
import { clampToBounds } from "../../app/static/js/collision.js";
import { bossLocation } from "../../app/static/js/ui/text.js";
import {
    COLLISION_METHODS,
    serializeWorldData,
    V7_COLLISION_METHODS,
    validateWorldData,
} from "../../app/static/js/world/contract.js";
import { generateStation } from "../../app/static/js/world/generator/index.js";
import { createGraph, dijkstra } from "../../app/static/js/world/generator/nav.js";
import { planToWorld, POINT_HEIGHTS } from "../../app/static/js/world/plan-to-world.js";
import { circleHitsBox, optionsFor, walkCell } from "./world-helpers.js";

// ------------------------------------------------------------------ v7

const V7_SEEDS = [20261215, 1, 987654321, -42, 1734260000123];
const v7SeedOf = (sector, k) => V7_SEEDS[k] + sector * 31;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../app/static/js");

function generateV7(sector, seed) {
    const started = performance.now();
    const plan = generateStation(LEVEL_LAYOUTS[sector - 1], sector, seed, optionsFor(sector));
    const genMs = performance.now() - started;
    return { plan, world: planToWorld(plan, LEVEL_CONFIGS[sector - 1], { genMs }) };
}

/** Finds non-finite numbers anywhere in a value (they would turn into null in JSON). */
function nonFinite(value, path = "plan", out = []) {
    if (out.length > 5) return out;
    if (typeof value === "number") {
        if (!Number.isFinite(value)) out.push(path);
    } else if (ArrayBuffer.isView(value)) {
        for (let i = 0; i < value.length; i++) if (!Number.isFinite(value[i])) out.push(`${path}[${i}]`);
    } else if (Array.isArray(value)) {
        value.forEach((v, i) => nonFinite(v, `${path}[${i}]`, out));
    } else if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) nonFinite(v, `${path}.${k}`, out);
    }
    return out;
}

/** Relative import closure of a module and the bare specifiers it reaches. */
function importClosure(entries) {
    const seen = new Set();
    const bare = new Set();
    const queue = entries.map((file) => resolve(ROOT, file));
    while (queue.length) {
        const file = queue.pop();
        if (seen.has(file)) continue;
        seen.add(file);
        const src = readFileSync(file, "utf8");
        for (const match of src.matchAll(/(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)) {
            const spec = match[1] ?? match[2];
            if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec));
            else bare.add(spec);
        }
    }
    return { files: [...seen], bare: [...bare] };
}

const V7_RUNS = [];
for (let sector = 1; sector <= 9; sector++) {
    for (let k = 0; k < V7_SEEDS.length; k++) {
        const seed = v7SeedOf(sector, k);
        V7_RUNS.push({ sector, seed, ...generateV7(sector, seed) });
    }
}
const ONE_PER_SECTOR = V7_RUNS.filter((_, index) => index % V7_SEEDS.length === 0);

describe("v7 WorldData (9 sectors × 5 seeds, no three)", () => {
    it("passes validateWorldData strictly (rules 3–5 and the 02 §11.2 additions), without warnings", () => {
        for (const { sector, seed, world } of V7_RUNS) {
            const report = validateWorldData(world);
            expect(report.errors, `S${sector} seed ${seed}`).toEqual([]);
            expect(report.warnings, `S${sector} seed ${seed}`).toEqual([]);
            expect(world.layoutValidation.ok).toBe(true);
        }
    }, 30000);

    // ~2 MB of plan JSON and ~0.7 MB of WorldData JSON per run: generous timeout for a loaded machine.
    it("rule 1: same seed and configuration → byte-identical JSON (plan and WorldData); another seed → another station", () => {
        for (const { sector, seed, plan, world } of V7_RUNS) {
            const again = generateV7(sector, seed);
            expect(JSON.stringify(again.plan) === JSON.stringify(plan), `S${sector} seed ${seed} plan`).toBe(true);
            expect(serializeWorldData(again.world) === serializeWorldData(world), `S${sector} seed ${seed} world`).toBe(true);
            const other = generateV7(sector, seed + 1);
            expect(JSON.stringify(other.world.rooms) === JSON.stringify(world.rooms), `S${sector} seed ${seed} vs +1`).toBe(false);
        }
    }, 60000);

    it("rule 2: the v7 world modules reach neither three nor the DOM (Worker-ready generator)", () => {
        const { files, bare } = importClosure([
            "world/plan-to-world.js",
            "world/collision-world.js",
            "world/contract.js",
            "world/generator/index.js",
            "world/objectives.js",
            "world/tracking.js",
        ]);
        expect(bare).toEqual([]);
        expect(files.some((file) => file.endsWith("config/level-layouts.js") || file.endsWith("config/world.js"))).toBe(true);
        for (const file of files.filter((f) => f.includes("/world/"))) {
            const src = readFileSync(file, "utf8");
            expect(src, file).not.toMatch(/\b(window|document|localStorage|navigator)\s*\./);
            expect(src, file).not.toMatch(/from\s+["']three/);
        }
        const generator = importClosure(["world/generator/index.js"]);
        expect(generator.files.every((f) => f.includes("/world/generator/") || f.includes("/config/") || f.endsWith("/core/rng.js"))).toBe(true);
    });

    it("serializes without collision, timings or runtime; plans hold only finite numbers", () => {
        const { world, plan } = V7_RUNS[0];
        const json = JSON.parse(serializeWorldData(world));
        ["collision", "genMs", "buildMs", "runtime", "segmentParts", "layoutGraph"].forEach((key) => expect(json, key).not.toHaveProperty(key));
        expect(Array.isArray(json.walkGrid.cells)).toBe(true);
        expect(json.walkGrid.navNode.length).toBe(world.walkGrid.cols * world.walkGrid.rows);
        expect(json.playerStart).toEqual({ x: world.playerStart.x, y: GAME_CONFIG.player.height, z: world.playerStart.z });
        for (const { sector, seed, plan: p } of V7_RUNS) expect(nonFinite(p), `S${sector} seed ${seed}`).toEqual([]);
        for (const { sector, seed, world: w } of ONE_PER_SECTOR) {
            expect(nonFinite(JSON.parse(serializeWorldData(w)), "world"), `S${sector} seed ${seed}`).toEqual([]);
        }
        expect(plan.colliders.length).toBe(plan.stats.wallBoxes + plan.stats.propColliders);
    }, 30000);

    it("rule 3 on the plan graph: every zone and the arena are reachable from the start", () => {
        for (const { sector, seed, plan } of V7_RUNS) {
            const graph = createGraph(plan.nav.nodes.length, plan.nav.edges);
            const r = dijkstra(graph, plan.nav.nodes.findIndex((n) => n.kind === "start"));
            for (const zone of plan.rooms) {
                const reached = plan.nav.nodes.some((n) => n.roomIndex === zone.index && Number.isFinite(r.dist[n.index]));
                expect(reached, `S${sector} seed ${seed} ${zone.id}`).toBe(true);
            }
            expect(Number.isFinite(r.dist[plan.nav.nodes.find((n) => n.kind === "boss").index])).toBe(true);
        }
    });

    it("rules 4–5: anchors and game points lie on free floor (r 0.45), spawns ≥ 15 m from the start", () => {
        for (const { sector, seed, plan, world } of V7_RUNS) {
            const tag = `S${sector} seed ${seed}`;
            const points = [
                ...world.rooms.map((room) => room.anchor),
                world.playerStart,
                ...world.spawnPoints,
                ...world.pickupPoints,
                ...world.barrelPoints,
                ...world.survivorPoints,
                ...world.ammoPoints.map((ammo) => ammo.position),
                world.bossArena.center,
                ...[world.weaponPoint, world.turretKitPoint, world.oxygenPickupPoint, world.escapePoint].filter(Boolean),
            ];
            if (world.oxygenZone) points.push({ x: world.oxygenZone.centerX, z: world.oxygenZone.centerZ });
            for (const p of points) {
                const k = walkCell(plan.walk, p.x, p.z);
                expect(k >= 0 && plan.walk.cells[k] >= 1, `${tag} (${p.x}, ${p.z}) on floor`).toBe(true);
                expect(plan.colliders.find((c) => circleHitsBox(p.x, p.z, 0.45, c))?.id ?? null, `${tag} (${p.x}, ${p.z})`).toBe(null);
            }
            for (const p of world.spawnPoints) {
                expect(Math.hypot(p.x - world.playerStart.x, p.z - world.playerStart.z), tag).toBeGreaterThanOrEqual(SPAWN_SAFE_RADIUS);
            }
        }
    }, 30000);

    // Best of 3 runs per sector: the suite runs in parallel on a machine shared with other jobs.
    it("rule 6: generation stays far below 250 ms per sector in Node", () => {
        for (const { world } of V7_RUNS) expect(world.genMs).toBeGreaterThanOrEqual(0);
        for (let sector = 1; sector <= 9; sector++) {
            let best = Infinity;
            for (let k = 0; k < 3; k++) {
                const started = performance.now();
                generateStation(LEVEL_LAYOUTS[sector - 1], sector, 31337 + k, optionsFor(sector));
                best = Math.min(best, performance.now() - started);
            }
            expect(best, `S${sector}`).toBeLessThan(250);
        }
    }, 30000);

    it("maps zones, doors, nav and the walk grid of the plan (ids, Czech labels, shared arrays)", () => {
        for (const { sector, seed, plan, world } of V7_RUNS) {
            const tag = `S${sector} seed ${seed}`;
            expect(world.generator).toBe("v7");
            expect(world.rooms).toHaveLength(plan.rooms.length);
            world.rooms.forEach((room, index) => {
                const zone = plan.rooms[index];
                expect(room.id).toBe(`room-${index}`);
                expect(room.label, tag).toMatch(/^[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ0-9 ·-]+$/);
                expect(room.label.includes(zone.label)).toBe(true);
                if (zone.zone === "room") expect(room.label.startsWith(`${zone.code} `)).toBe(true);
                expect(room.rects).toHaveLength(1);
                expect(room.doors).toEqual(zone.doorIds.map((i) => `door-${i}`));
            });
            expect(world.doors.map((door) => [door.a, door.b])).toEqual(plan.doors.map((door) => [`room-${door.a}`, `room-${door.b}`]));
            expect(world.nav.nodes.map((node) => node.id)).toEqual(plan.nav.nodes.map((_, index) => `nav-${index}`));
            expect(world.nav.edges).toHaveLength(plan.nav.edges.length);
            expect(world.nav.edges.filter((edge) => edge.doorId).length).toBeGreaterThan(world.doors.length);
            expect(world.walkGrid.cells).toBe(plan.walk.cells);
            expect(world.walkGrid.clearance).toBe(plan.walk.clearance);
            expect(world.size).toEqual({ width: plan.grid.cols, depth: plan.grid.rows, walkableArea: plan.stats.walkableArea });
            expect(world.startRoomId).toBe(`room-${plan.startRoom}`);
            expect(world.bossRoomId).toBe(`room-${plan.bossRoom}`);
            expect(world.collision.roomAt(world.playerStart.x, world.playerStart.z)).toBe(world.startRoomId);
            expect(world.collision.roomAt(world.bossArena.center.x, world.bossArena.center.z)).toBe(world.bossRoomId);
            expect(world.rooms.filter((room) => room.zone === "room")).toHaveLength(plan.stats.roomCount);
            expect(world.lightAnchors).toHaveLength(plan.interior.anchors.length);
            expect(world.vents).toHaveLength(plan.interior.ventLinks.length);
            expect(world.patrolRoutes.map((route) => route.nodeIds.length)).toEqual(plan.patrolRoutes.map((route) => route.nodeIndexes.length));
        }
    });

    it("places game points from the sector configuration", () => {
        for (const { sector, seed, world } of V7_RUNS) {
            const tag = `S${sector} seed ${seed}`;
            const config = LEVEL_CONFIGS[sector - 1];
            expect(world.pickupPoints, tag).toHaveLength(config.pickups);
            expect(world.barrelPoints, tag).toHaveLength(FEATURES.barrels.countByLevel[sector - 1]);
            expect(world.survivorPoints, tag).toHaveLength(FEATURES.survivors.countByLevel[sector - 1]);
            expect(world.ammoPoints.map((ammo) => ammo.type)).toEqual(config.ammoPickups);
            expect(Boolean(world.weaponPoint)).toBe(Boolean(config.weaponPickup));
            expect(Boolean(world.turretKitPoint)).toBe(Boolean(config.turretKit));
            expect(Boolean(world.oxygenPickupPoint)).toBe(Boolean(config.oxygenZone));
            expect(Boolean(world.oxygenZone)).toBe(Boolean(config.oxygenZone));
            expect(Boolean(world.airlockPosition)).toBe(Boolean(config.airlock));
            expect(Boolean(world.escapePoint)).toBe(sector === 9);
            expect(world.pickupPoints.every((p) => p.y === POINT_HEIGHTS.pickup)).toBe(true);
            expect(world.barrelPoints.every((p) => p.y === POINT_HEIGHTS.barrel)).toBe(true);
            expect(world.survivorPoints.every((p) => p.y === POINT_HEIGHTS.survivor)).toBe(true);
            expect(world.spawnMeta).toHaveLength(world.spawnPoints.length);
            expect(world.floorPoints.length).toBeGreaterThan(100);
        }
    });

    it("has the 02 §11.2 additions: features, objectives, signs, plan stats", () => {
        for (const { sector, seed, plan, world } of V7_RUNS) {
            const tag = `S${sector} seed ${seed}`;
            const { features } = world;
            expect(features.arena.roomId).toBe(world.bossRoomId);
            expect(features.arena.doorIds.every((id) => world.doors.find((door) => door.id === id).variant === "blast")).toBe(true);
            expect(features.objective.roomId).toBe(`room-${plan.features.objective.roomIndex}`);
            expect(features.objective.label).toBe(LEVEL_LAYOUTS[sector - 1].objective.label);
            if (features.airlock) {
                expect(world.doors.find((door) => door.id === features.airlock.doorId).kind).toBe("airlock");
                expect(Math.abs(features.airlock.ventDirection.x) + Math.abs(features.airlock.ventDirection.z)).toBe(1);
            }
            expect(world.objectives.map((step) => step.id)).toEqual(
                sector === 9 ? ["terminal", "arena", "boss", "clear", "escape"] : ["terminal", "arena", "boss", "clear"],
            );
            expect(world.objectives[0].label).toBe(`Najdi terminál ${features.objective.label}`);
            expect(world.signs.length).toBeGreaterThan(world.doors.length / 2);
            expect(world.signs.filter((sign) => sign.doorId).every((sign) => world.doors.some((door) => door.id === sign.doorId))).toBe(true);
            expect(world.planStats).toMatchObject({ attempt: plan.attempt, fallback: false, version: plan.version });
            expect(world.vents.every((link) => link.a.mount === "ceiling" && link.a.y > 2)).toBe(true);
            expect(world.collision.colliders.every((c) => c.yaw === 0 && typeof c.blocksSight === "boolean" && Number.isFinite(c.top))).toBe(true);
            expect(world.nav.nodes.filter((node) => node.kind === "door").every((node) => node.doorId), tag).toBe(true);
        }
    });

    it("places the sector features of 02 §10.2–10.7 from the configuration (B4)", () => {
        for (const { sector, seed, world } of V7_RUNS) {
            const tag = `S${sector} seed ${seed}`;
            const config = LEVEL_CONFIGS[sector - 1];
            const { features } = world;
            const roomOf = (id) => world.rooms.find((room) => room.id === id);
            // Arena: every boss-room door is a lockable blast door of the arena lock group.
            const arenaDoors = world.doors.filter((door) => door.a === world.bossRoomId || door.b === world.bossRoomId);
            expect(features.arena.doorIds.slice().sort(), tag).toEqual(arenaDoors.map((door) => door.id).sort());
            expect(arenaDoors.every((door) => door.kind !== "open" && door.lockGroup === "arena"), tag).toBe(true);
            // Airlock, oxygen zone, escape exactly where the sector configuration asks for them.
            expect(Boolean(features.airlock), tag).toBe(Boolean(config.airlock));
            expect(Boolean(features.oxygenZone), tag).toBe(Boolean(config.oxygenZone));
            expect(Boolean(features.escape), tag).toBe(sector === 9);
            if (features.airlock) {
                expect(roomOf(features.airlock.roomId).kind, tag).toBe("airlock");
                const door = world.doors.find((item) => item.id === features.airlock.doorId);
                const corridor = door.a === features.airlock.roomId ? door.b : door.a;
                expect(world.collision.roomAt(features.airlock.panel.x, features.airlock.panel.z), tag).toBe(corridor);
                expect(world.collision.isBlocked(features.airlock.interact.x, features.airlock.interact.z, 0.45), tag).toBe(false);
                expect({ x: world.airlockPosition.x, z: world.airlockPosition.z }).toEqual({ x: features.airlock.panel.x, z: features.airlock.panel.z });
            }
            if (features.oxygenZone) {
                expect(roomOf(features.oxygenZone.roomId).tags, tag).toContain("noOxygen");
                expect(world.oxygenZone).toEqual(Object.fromEntries(
                    ["minX", "maxX", "minZ", "maxZ", "centerX", "centerZ"].map((key) => [key, features.oxygenZone[key]]),
                ));
            }
            // Survivors: one per room, never in the arena or without oxygen.
            expect(features.survivors, tag).toHaveLength(FEATURES.survivors.countByLevel[sector - 1]);
            expect(new Set(features.survivors.map((item) => item.roomId)).size).toBe(features.survivors.length);
            features.survivors.forEach((item) => {
                const room = roomOf(item.roomId);
                expect(room.tags, tag).toContain("survivor");
                expect(room.tags, tag).not.toContain("noOxygen");
                expect(item.roomId, tag).not.toBe(world.bossRoomId);
            });
            if (features.escape) {
                expect(roomOf(features.escape.roomId).tags, tag).toContain("escape");
                expect({ x: world.escapePoint.x, z: world.escapePoint.z }).toEqual({ x: features.escape.x, z: features.escape.z });
                expect(world.objectives.at(-1)).toMatchObject({ id: "escape", roomId: features.escape.roomId });
            }
            // Terminal in its own room, interaction point within reach and free.
            const { objective } = features;
            expect(objective.roomId, tag).not.toBe(world.bossRoomId);
            expect(objective.roomId, tag).not.toBe(world.startRoomId);
            expect(Math.hypot(objective.interact.x - objective.terminal.x, objective.interact.z - objective.terminal.z)).toBeLessThanOrEqual(1.6);
            expect(world.collision.roomAt(objective.interact.x, objective.interact.z), tag).toBe(objective.roomId);
        }
    });

    it("has no legacy compatibility fields since F2 and names the boss room by its label", () => {
        for (const { world } of ONE_PER_SECTOR) {
            ["colliders", "segmentParts", "layout", "navNodes", "layoutGraph"].forEach((key) => expect(world, key).not.toHaveProperty(key));
            expect(world.bossArena).not.toHaveProperty("moduleId");
            expect(world.bossArena.roomId).toBe(world.bossRoomId);
            expect(bossLocation(world)).toBe(world.rooms.find((room) => room.id === world.bossRoomId).label);
            expect(world.floorY).toBe(0);
            expect(world.ceilingY).toBe(Math.max(...world.rooms.map((room) => room.ceilingY)));
        }
    });

    it("bounds never clamp a standing position on the floor (radius 0.45)", () => {
        for (const { world } of ONE_PER_SECTOR) {
            const grid = world.walkGrid;
            let checked = 0;
            const clamped = [];
            for (let k = 0; k < grid.cells.length; k++) {
                if (grid.cells[k] !== 1) continue;
                const p = { x: grid.originX + ((k % grid.cols) + 0.5) * 0.5, z: grid.originZ + (Math.floor(k / grid.cols) + 0.5) * 0.5 };
                if (world.collision.isBlocked(p.x, p.z, GAME_CONFIG.player.radius)) continue;
                const c = clampToBounds(p, GAME_CONFIG.player.radius, world.bounds);
                if (c.x !== p.x || c.z !== p.z) clamped.push(p);
                checked++;
            }
            expect(clamped.slice(0, 5)).toEqual([]);
            expect(checked).toBeGreaterThan(1000);
            expect(world.collision.bounds).toBe(world.bounds);
        }
    }, 30000);

    it("builds game points with the injected vec3 factory (THREE.Vector3 in the game)", () => {
        const { plan } = V7_RUNS[4];
        const world = planToWorld(plan, LEVEL_CONFIGS[0], { vec3: (x, y, z) => new THREE.Vector3(x, y, z) });
        expect(world.playerStart).toBeInstanceOf(THREE.Vector3);
        expect(world.spawnPoints.every((p) => p instanceof THREE.Vector3)).toBe(true);
        expect(world.bossArena.center).toBeInstanceOf(THREE.Vector3);
        expect(world.ammoPoints.every((ammo) => ammo.position instanceof THREE.Vector3)).toBe(true);
        expect(validateWorldData(world).ok).toBe(true);
        expect(() => planToWorld({ ...plan, walk: null })).toThrow(/complete plan/);
    });
});

describe("validateWorldData (generic rules on a v7 world)", () => {
    const fresh = () => planToWorld(V7_RUNS[0].plan, LEVEL_CONFIGS[V7_RUNS[0].sector - 1]);
    function broken(mutate) {
        const world = fresh();
        mutate(world);
        return validateWorldData(world);
    }

    it("the fresh world is valid and implements the whole WorldCollision interface", () => {
        const world = fresh();
        expect(validateWorldData(world).errors).toEqual([]);
        [...COLLISION_METHODS, ...V7_COLLISION_METHODS].forEach((name) => expect(typeof world.collision[name], name).toBe("function"));
    });

    it("rejects a missing collision method", () => {
        const report = broken((world) => {
            world.collision = { ...world.collision, roomAt: undefined };
        });
        expect(report.ok).toBe(false);
        expect(report.errors.join()).toMatch(/WorldCollision/);
    });

    it("rejects doors and nav nodes pointing at unknown rooms", () => {
        const report = broken((world) => {
            world.doors[0].a = "nowhere";
            world.nav.nodes[0].roomId = "nowhere";
        });
        expect(report.errors.some((error) => error.includes(`door ${V7_RUNS[0].world.doors[0].id}`))).toBe(true);
        expect(report.errors.some((error) => error.includes("unknown room nowhere"))).toBe(true);
    });

    it("rejects an unreachable room", () => {
        const world = fresh();
        const victim = world.rooms.find((room) => room.zone === "room" && room.id !== world.startRoomId && room.id !== world.bossRoomId);
        const cut = new Set(world.nav.nodes.filter((node) => node.roomId === victim.id).map((node) => node.id));
        world.nav.edges = world.nav.edges.filter((edge) => !cut.has(edge.from) && !cut.has(edge.to));
        expect(validateWorldData(world).errors).toContain(`room ${victim.id} is not reachable from the start room`);
    });

    it("rejects spawn points inside the safe radius; strictPoints: false turns point defects into warnings", () => {
        const world = fresh();
        world.spawnPoints.push(new THREE.Vector3(world.playerStart.x + 2, 0, world.playerStart.z));
        expect(validateWorldData(world).errors.some((error) => error.includes("from playerStart"))).toBe(true);
        world.spawnPoints.pop();
        const wall = world.collision.colliders.find((collider) => collider.type === "wall");
        world.pickupPoints.push(new THREE.Vector3((wall.minX + wall.maxX) / 2, 0.7, (wall.minZ + wall.maxZ) / 2));
        const strict = validateWorldData(world);
        expect(strict.errors.some((error) => /pickupPoints\[\d+\]/.test(error))).toBe(true);
        const lenient = validateWorldData(world, { strictPoints: false });
        expect(lenient.errors.some((error) => /pickupPoints\[\d+\]/.test(error))).toBe(false);
        expect(lenient.warnings.some((warning) => /pickupPoints\[\d+\]/.test(warning))).toBe(true);
    });

    it("checks the walk grid types and rejects other generators", () => {
        const report = broken((world) => {
            world.walkGrid = { ...world.walkGrid, cells: Array.from(world.walkGrid.cells) };
            world.generator = "legacy-octagon";
        });
        expect(report.errors).toContain("walkGrid.cells must be a Uint8Array of cols × rows");
        expect(report.errors).toContain("unknown generator legacy-octagon");
    });
});

describe("validateWorldData: v7 rules (02 §11.2)", () => {
    function brokenV7(mutate) {
        const { plan } = V7_RUNS[2];
        const world = planToWorld(plan, LEVEL_CONFIGS[0]);
        mutate(world);
        return validateWorldData(world).errors;
    }

    it("rejects overlapping zones and a second rect", () => {
        expect(brokenV7((w) => {
            w.rooms[1].rects = [{ ...w.rooms[0].rects[0] }];
        }).some((e) => /zones room-0 and room-1 overlap/.test(e))).toBe(true);
        expect(brokenV7((w) => {
            w.rooms[3].rects.push({ ...w.rooms[3].rects[0] });
        })).toContain("v7: room room-3 must have exactly one rect");
    });

    it("rejects narrow doors (1.8 m, arena 3.6 m)", () => {
        expect(brokenV7((w) => {
            w.doors.find((d) => d.lockGroup === null).width = 1.5;
        }).some((e) => /width 1.5 < 1.8 m/.test(e))).toBe(true);
        expect(brokenV7((w) => {
            w.doors.find((d) => d.lockGroup === "arena").width = 3;
        }).some((e) => /width 3 < 3.6 m/.test(e))).toBe(true);
    });

    it("rejects missing additive fields (clearance, collider sight flags, spawn meta, objectives, features)", () => {
        expect(brokenV7((w) => {
            w.walkGrid = { ...w.walkGrid, clearance: null };
        })).toContain("v7: walkGrid.clearance must be a Float32Array of cols × rows");
        expect(brokenV7((w) => {
            delete w.collision.colliders[0].blocksSight;
        }).some((e) => /blocksSight must be boolean/.test(e))).toBe(true);
        expect(brokenV7((w) => {
            w.spawnMeta.pop();
        })).toContain("v7: spawnMeta must align with spawnPoints");
        expect(brokenV7((w) => {
            w.objectives = [];
        })).toContain("v7: objectives must be a non-empty array of { id, label }");
        expect(brokenV7((w) => {
            w.features.arena.roomId = "room-0";
        })).toContain("v7: features.arena.roomId must equal bossRoomId");
        expect(brokenV7((w) => {
            w.vents[0].a.roomId = "nowhere";
        }).some((e) => /unknown room nowhere/.test(e))).toBe(true);
        expect(brokenV7((w) => {
            w.collision.version = undefined;
        })).toContain("collision.version must be a finite number (03 §2.5-2)");
    });

    it("rejects inconsistent sector features: arena doors, terminal, airlock, oxygen, survivors, escape (B4)", () => {
        const runOf = (sector) => V7_RUNS.find((run) => run.sector === sector);
        const broken = (sector, mutate) => {
            const world = planToWorld(runOf(sector).plan, LEVEL_CONFIGS[sector - 1]);
            mutate(world);
            return validateWorldData(world).errors;
        };
        expect(broken(8, () => {})).toEqual([]);
        expect(broken(9, () => {})).toEqual([]);
        // Arena doors: a missing one, an open one.
        expect(broken(8, (w) => {
            w.features.arena.doorIds = w.features.arena.doorIds.slice(1);
        })).toContain("v7: features.arena.doorIds must be exactly the doors of the arena");
        expect(broken(8, (w) => {
            w.doors.find((door) => door.id === w.features.arena.doorIds[0]).kind = "open";
        }).some((e) => /must be lockable/.test(e))).toBe(true);
        // Terminal in the arena / out of reach.
        expect(broken(8, (w) => {
            w.features.objective.roomId = w.bossRoomId;
        })).toContain("v7: the objective terminal must not stand in the start room or the arena");
        expect(broken(8, (w) => {
            w.features.objective.terminal = { ...w.features.objective.terminal, x: w.features.objective.interact.x + 3 };
        }).some((e) => /terminal interaction point is .* from the terminal/.test(e))).toBe(true);
        // Airlock: panel moved into the airlock room, position not the panel, diagonal vent.
        expect(broken(8, (w) => {
            const room = w.rooms.find((item) => item.id === w.features.airlock.roomId);
            w.features.airlock.panel = { ...w.features.airlock.panel, x: room.anchor.x, z: room.anchor.z };
        })).toContain("v7: the airlock panel must stand on the corridor side of the airlock door");
        expect(broken(8, (w) => {
            w.airlockPosition = { x: w.airlockPosition.x + 1, y: 0, z: w.airlockPosition.z };
        })).toContain("v7: airlockPosition must be the airlock panel");
        expect(broken(8, (w) => {
            w.features.airlock.ventDirection = { x: 0.6, z: 0.8 };
        })).toContain("v7: features.airlock.ventDirection must be an axis unit vector");
        // Oxygen: zone in another room, world zone out of sync.
        expect(broken(8, (w) => {
            w.features.oxygenZone.roomId = w.startRoomId;
        })).toContain("v7: features.oxygenZone.roomId must be a room tagged noOxygen");
        expect(broken(8, (w) => {
            w.oxygenZone = { ...w.oxygenZone, maxX: w.oxygenZone.maxX + 1 };
        })).toContain("v7: oxygenZone must equal features.oxygenZone");
        // Survivors: two in one room, one in the arena, survivorPoints out of sync.
        expect(broken(8, (w) => {
            w.features.survivors[1] = { ...w.features.survivors[0] };
            w.survivorPoints[1] = { ...w.survivorPoints[0] };
        }).some((e) => /two survivors wait in/.test(e))).toBe(true);
        expect(broken(8, (w) => {
            const arena = w.rooms.find((room) => room.id === w.bossRoomId);
            w.features.survivors[0] = { roomId: arena.id, x: arena.anchor.x, z: arena.anchor.z };
        }).some((e) => /survivors\[0\] must not wait in the arena/.test(e))).toBe(true);
        expect(broken(8, (w) => {
            w.survivorPoints[0] = { x: w.survivorPoints[0].x + 0.5, y: 0.9, z: w.survivorPoints[0].z };
        })).toContain("v7: survivorPoints[0] must be features.survivors[0]");
        // Escape: point out of sync, step missing, escape without the feature.
        expect(broken(9, (w) => {
            w.escapePoint = { x: w.escapePoint.x + 1, y: 0, z: w.escapePoint.z };
        })).toContain("v7: escapePoint must be features.escape");
        expect(broken(9, (w) => {
            w.objectives = w.objectives.filter((step) => step.id !== "escape");
        }).some((e) => /objective steps must be terminal, arena, boss, clear, escape/.test(e))).toBe(true);
        expect(broken(8, (w) => {
            w.objectives = [...w.objectives, { id: "escape", label: "Uteč", roomId: null, target: null }];
        }).some((e) => /objective steps must be terminal, arena, boss, clear \(got/.test(e))).toBe(true);
        expect(broken(8, (w) => {
            w.escapePoint = { x: 0, y: 0, z: 0 };
        })).toContain("v7: escapePoint without features.escape");
    });
});
