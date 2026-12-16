// [C] Shared helpers for the AI runtime unit tests (not a test file): v7 station
// worlds built in Node (world/level-builder.js with a stub material; no DOM while
// building, the station signs need a real canvas), a canvas stub for the visual
// helpers and an EnemyManagerV7 driven by a fake player. F2: the legacy octagon
// worlds of these tests are gone.
import * as THREE from "three";
import { FIXED_TEST_SEED, LEVEL_CONFIGS } from "../../app/static/js/config.js";
import { gameplayColliders, isInsideAnyCollider } from "../../app/static/js/collision.js";
import { EventBus } from "../../app/static/js/core/events.js";
import { NoiseBus } from "../../app/static/js/core/noise-bus.js";
import { initializeVisuals } from "../../app/static/js/visual-utils.js";
import { buildWorldV7 } from "../../app/static/js/world/level-builder.js";

const noop = () => {};
const gradient = { addColorStop: noop };
const context2d = new Proxy({}, {
    get: (target, key) => {
        if (key === "createLinearGradient" || key === "createRadialGradient") return () => gradient;
        return key in target ? target[key] : noop;
    },
    set: (target, key, value) => {
        target[key] = value;
        return true;
    },
});

let installed = false;
let previousDocument;
let hadDocument = false;

/** Installs the canvas stub (call in beforeAll) and initialises the visual helpers. */
export function installDomStub() {
    if (installed) return;
    hadDocument = "document" in globalThis;
    previousDocument = globalThis.document;
    globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: () => context2d }) };
    initializeVisuals({ capabilities: { getMaxAnisotropy: () => 1 } }, "low");
    installed = true;
}

export function removeDomStub() {
    if (!installed) return;
    if (hadDocument) globalThis.document = previousDocument;
    else delete globalThis.document;
    installed = false;
}

const stubMaterial = () => new THREE.MeshBasicMaterial();

/**
 * WorldData v7 of sector `level` (1-based) with the test-mode seed, built in Node.
 * @param {number} level
 * @param {{ seed?: number, noise?: object|null }} [options]
 */
export function stationWorld(level, { seed = FIXED_TEST_SEED + level - 1, noise = null } = {}) {
    const ctx = { flags: { test: true }, scene: null, noise };
    const hadDocument = "document" in globalThis;
    const documentStub = globalThis.document;
    delete globalThis.document;
    try {
        return buildWorldV7(ctx, LEVEL_CONFIGS[level - 1], seed, { quality: "low", materialFactory: stubMaterial });
    } finally {
        if (hadDocument) globalThis.document = documentStub;
    }
}

/**
 * A v7 manager on a v7 sector (options.seed: another station than the test-mode one) with a
 * fake player at the start. tick(seconds, each?)
 * steps it at 60 Hz like GameLoop.step (noise.time follows the clock) and drives the
 * door runtime like the "doors" system.
 */
export async function createRuntime(level, { spawn = true, perception = true, seed = FIXED_TEST_SEED + level - 1 } = {}) {
    const { EnemyManagerV7 } = await import("../../app/static/js/ai/runtime/enemy-manager.js");
    const scene = new THREE.Scene();
    const noise = new NoiseBus();
    const world = stationWorld(level, { noise, seed });
    const ctx = { noise, bus: new EventBus({ rethrow: true }), flags: { test: true }, scene };
    const player = {
        active: true,
        hp: 100,
        score: 0,
        damaged: 0,
        godmode: true,
        projectiles: [],
        camera: { position: new THREE.Vector3(world.playerStart.x, 1.7, world.playerStart.z) },
        damage(amount) {
            this.damaged += amount;
            if (!this.godmode) this.hp -= amount;
        },
        addScore(value) {
            this.score += value;
        },
    };
    const manager = new EnemyManagerV7(scene, LEVEL_CONFIGS[level - 1], world, "low", null, {}, ctx);
    manager.levelSeed = seed;
    manager.setPerceptionEnabled(perception);
    if (spawn) manager.start();
    let time = 0;
    const viewer = { x: 0, z: 0 };
    const tick = (seconds, each = null) => {
        const frames = Math.max(1, Math.ceil(seconds * 60));
        for (let i = 0; i < frames; i += 1) {
            time += 1 / 60;
            noise.time = time;
            viewer.x = player.camera.position.x;
            viewer.z = player.camera.position.z;
            world.runtime.doors.update(1 / 60, viewer, manager.enemies);
            manager.update(1 / 60, time, player);
            each?.();
        }
    };
    const solid = gameplayColliders(world.collision.colliders);
    const living = () => manager.enemies.filter((enemy) => !enemy.dead);
    const insideCollider = (enemy) => isInsideAnyCollider(enemy.group.position, enemy.radius * 0.75, solid);
    return { scene, world, ctx, player, manager, tick, living, insideCollider };
}
