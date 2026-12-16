// [C] Area effects and the allocation-free queries of the enemy manager (review v7):
// CORR-6 killInRadius / damageInRadius with { requireSight, sightFrom, skipVent, filter }
// (contract A1), getNearestVisible without filter/sort (A2), countsForClear on the
// minimap contacts (A3) and the reused radar entries (A4).
import * as THREE from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AIRLOCK_BOSS_DAMAGE_RATIO, EnemyManager } from "../../app/static/js/enemies.js";
import { STALKER_STATES } from "../../app/static/js/stalker-physics.js";
import { mulberry32 } from "./ai-helpers.js";
import { createRuntime, installDomStub, removeDomStub } from "./ai-runtime-helpers.js";

beforeAll(() => installDomStub());
afterAll(() => removeDomStub());

/** A plain enemy record as the base manager sees it. */
function fakeEnemy(id, x, z, extra = {}) {
    return {
        id,
        hp: 100,
        maxHp: 100,
        dead: false,
        inVent: false,
        group: { position: new THREE.Vector3(x, 0, z) },
        definition: { boss: false, hp: 100, ...(extra.definition ?? {}) },
        ...extra,
    };
}

/** Base manager without a scene: only the state the area effects use. */
function baseManager(enemies, collision = null) {
    const manager = Object.create(EnemyManager.prototype);
    manager.enemies = enemies;
    manager.world = collision ? { collision } : {};
    return manager;
}

/** The pre-CORR-6 damageInRadius (reference for the "no options" path). */
function legacyDamage(enemies, position, radius, damage) {
    const expected = new Map();
    enemies.forEach((enemy) => {
        if (enemy.dead) return;
        const distance = enemy.group.position.distanceTo(position);
        if (distance > radius) return;
        expected.set(enemy.id, enemy.hp - damage * Math.max(0.25, 1 - distance / radius));
    });
    return expected;
}

describe("CORR-6 area effects (contract A1)", () => {
    it("without options the result equals the pre-CORR-6 one (vents and walls included)", () => {
        const enemies = [
            fakeEnemy(1, 1, 0),
            fakeEnemy(2, 4, 0, { inVent: true }),
            fakeEnemy(3, 0, 5.9),
            fakeEnemy(4, 7, 0),
            fakeEnemy(5, 2, 2, { dead: true }),
        ];
        const calls = [];
        const manager = baseManager(enemies, { hasLineOfSight: (...args) => calls.push(args) && false });
        const origin = new THREE.Vector3(0, 0, 0);
        const expected = legacyDamage(enemies, origin, 6, 40);
        const killed = manager.damageInRadius(origin, 6, 40, "barrel");
        expect(killed).toBe(0);
        expect(calls).toEqual([]); // no sight checks without requireSight
        enemies.forEach((enemy) => {
            if (expected.has(enemy.id)) expect(enemy.hp, `#${enemy.id}`).toBeCloseTo(expected.get(enemy.id), 9);
            else if (!enemy.dead) expect(enemy.hp, `#${enemy.id}`).toBe(100);
        });
        expect(enemies[1].lastDamageSource).toBe("barrel");
        // killInRadius without options: everybody in the radius, also in a duct
        const killers = [fakeEnemy(1, 1, 0), fakeEnemy(2, 3, 0, { inVent: true }), fakeEnemy(3, 13, 0)];
        expect(baseManager(killers, { hasLineOfSight: () => false }).killInRadius(origin, 12, "airlock")).toBe(2);
        expect(killers.map((enemy) => enemy.dead)).toEqual([true, true, false]);
    });

    it("requireSight: an enemy behind a wall (no LOS) takes nothing, a duct is skipped, sightFrom is the LOS origin", () => {
        const enemies = [fakeEnemy(1, 2, 0), fakeEnemy(2, -3, 0), fakeEnemy(3, 0, 4, { inVent: true }), fakeEnemy(4, 1, 1)];
        const blocked = new Set([2]);
        const rays = [];
        const collision = {
            hasLineOfSight(ax, az, bx, bz, radius) {
                rays.push({ ax, az, bx, bz, radius });
                const enemy = enemies.find((item) => item.group.position.x === bx && item.group.position.z === bz);
                return !blocked.has(enemy?.id);
            },
        };
        const manager = baseManager(enemies, collision);
        const killed = manager.damageInRadius(new THREE.Vector3(0, 0.5, 0), 6, 200, "barrel", { requireSight: true, sightFrom: { x: 0.25, z: -0.5 } });
        expect(killed).toBe(2);
        expect(enemies.map((enemy) => enemy.dead)).toEqual([true, false, false, true]);
        expect(enemies[1].hp).toBe(100);
        expect(enemies[2].hp).toBe(100);
        // nearest first, one ray per candidate in the radius, from sightFrom, radius 0; the duct gets none
        expect(rays.map((ray) => [ray.bx, ray.bz])).toEqual([[1, 1], [2, 0], [-3, 0]]);
        rays.forEach((ray) => expect(ray).toMatchObject({ ax: 0.25, az: -0.5, radius: 0 }));
    });

    it("requireSight with skipVent: false still checks the duct enemies; filter() === false skips an enemy", () => {
        const enemies = [fakeEnemy(1, 2, 0), fakeEnemy(2, 0, 3, { inVent: true }), fakeEnemy(3, -2, 0)];
        const manager = baseManager(enemies, { hasLineOfSight: () => true });
        const killed = manager.killInRadius(new THREE.Vector3(0, 0, 0), 5, "airlock", {
            requireSight: true,
            skipVent: false,
            filter: (enemy) => enemy.id !== 3,
        });
        expect(killed).toBe(2);
        expect(enemies.map((enemy) => enemy.dead)).toEqual([true, true, false]);
    });

    it("killInRadius with requireSight: bosses still resist, walls protect, the count is the kills", () => {
        const boss = fakeEnemy(1, 1, 0, { definition: { boss: true, hp: 1000 }, hp: 1000 });
        const hidden = fakeEnemy(2, -2, 0);
        const open = fakeEnemy(3, 0, 2);
        const manager = baseManager([boss, hidden, open], { hasLineOfSight: (ax, az, bx) => bx !== -2 });
        expect(manager.killInRadius(new THREE.Vector3(0, 0, 0), 12, "airlock", { requireSight: true })).toBe(1);
        expect(boss.dead).toBe(false);
        expect(boss.hp).toBeCloseTo(1000 - 1000 * AIRLOCK_BOSS_DAMAGE_RATIO, 9);
        expect(hidden.dead).toBe(false);
        expect(open.dead).toBe(true);
        expect(open.lastDamageSource).toBe("airlock");
    });

    it("falls back to the AI grid when world.collision has no hasLineOfSight, else nothing blocks", () => {
        const enemies = [fakeEnemy(1, 2, 0), fakeEnemy(2, -2, 0)];
        const manager = baseManager(enemies, {});
        manager.losGrid = { hasLineOfSight: (ax, az, bx) => bx > 0 };
        expect(manager.damageInRadius(new THREE.Vector3(0, 0, 0), 5, 500, "barrel", { requireSight: true })).toBe(1);
        expect(enemies.map((enemy) => enemy.dead)).toEqual([true, false]);
        const bare = baseManager([fakeEnemy(1, 2, 0)]);
        expect(bare.damageInRadius(new THREE.Vector3(0, 0, 0), 5, 500, "barrel", { requireSight: true })).toBe(1);
    });

    it("a damage callback that sets off another area effect does not disturb the outer one", () => {
        const enemies = [fakeEnemy(1, 1, 0), fakeEnemy(2, 2, 0), fakeEnemy(3, 3, 0)];
        const manager = baseManager(enemies, { hasLineOfSight: () => true });
        let nested = 0;
        const base = manager.damageEnemy.bind(manager);
        manager.damageEnemy = (enemy, damage, source) => {
            if (enemy.id === 1 && nested === 0) {
                nested += 1;
                manager.damageInRadius(new THREE.Vector3(10, 0, 0), 2, 1, "nested", { requireSight: true });
            }
            return base(enemy, damage, source);
        };
        expect(manager.damageInRadius(new THREE.Vector3(0, 0, 0), 5, 1000, "barrel", { requireSight: true })).toBe(3);
        expect(nested).toBe(1);
        expect(enemies.every((enemy) => enemy.dead)).toBe(true);
    });

    it("on a v7 sector: the real collision blocks a crawler behind a wall, the one in the room dies", async () => {
        const runtime = await createRuntime(1, { spawn: false });
        const { manager, world, player } = runtime;
        const px = player.camera.position.x;
        const pz = player.camera.position.z;
        let visible = null;
        let hidden = null;
        for (let step = 0; step < 144 && !(visible && hidden); step += 1) {
            const angle = (step / 144) * Math.PI * 2;
            for (const distance of [3, 4, 5, 6, 7, 8, 9, 10]) {
                const x = px + Math.sin(angle) * distance;
                const z = pz + Math.cos(angle) * distance;
                if (!world.collision.isWalkable(x, z) || world.collision.isBlocked(x, z, 0.8)) continue;
                const clear = world.collision.hasLineOfSight(px, pz, x, z, 0);
                if (clear && !visible) visible = { x, z };
                if (!clear && !hidden) hidden = { x, z };
            }
        }
        expect(visible).toBeTruthy();
        expect(hidden).toBeTruthy();
        const a = manager.spawn("crawler", new THREE.Vector3(visible.x, 0, visible.z), false, { calmMode: "idle" });
        const b = manager.spawn("crawler", new THREE.Vector3(hidden.x, 0, hidden.z), false, { calmMode: "idle" });
        const origin = new THREE.Vector3(px, 0, pz);
        expect(manager.killInRadius(origin, 12, "airlock", { requireSight: true, sightFrom: { x: px, z: pz } })).toBe(1);
        expect(a.dead).toBe(true);
        expect(b.dead).toBe(false);
        manager.dispose();
    });
});

// ---------------------------------------------------------------- A2–A4 on mock data

/** getNearestVisible as it was before PERF-4 (filter, sort, find). */
function legacyNearestVisible(manager, position, range) {
    const candidates = manager.enemies
        .filter((enemy) => !enemy.dead && !enemy.inVent && enemy.group.position.distanceTo(position) <= range)
        .sort((a, b) => a.group.position.distanceTo(position) - b.group.position.distanceTo(position));
    return candidates.find((enemy) => (
        manager.losGrid.hasLineOfSight(position.x, position.z, enemy.group.position.x, enemy.group.position.z, 0.1)
        && (!manager._doorSight || manager.collision.hasLineOfSight(position.x, position.z, enemy.group.position.x, enemy.group.position.z, 0))
    )) ?? null;
}

describe("allocation-free queries of EnemyManagerV7 (A2–A4)", () => {
    let EnemyManagerV7;
    beforeAll(async () => {
        ({ EnemyManagerV7 } = await import("../../app/static/js/ai/runtime/enemy-manager.js"));
    });

    it("A2: getNearestVisible returns what the filter/sort/find version returned", () => {
        const random = mulberry32(7);
        for (let trial = 0; trial < 300; trial += 1) {
            const enemies = [];
            const count = Math.floor(random() * 9);
            for (let i = 0; i < count; i += 1) {
                // a coarse grid makes equal distances (ties) common
                const x = Math.round((random() - 0.5) * 16);
                const z = Math.round((random() - 0.5) * 16);
                enemies.push(fakeEnemy(i, x, z, { dead: random() < 0.15, inVent: random() < 0.15 }));
            }
            const blockedGrid = new Set(enemies.filter(() => random() < 0.3).map((enemy) => `${enemy.group.position.x},${enemy.group.position.z}`));
            const blockedDoor = new Set(enemies.filter(() => random() < 0.3).map((enemy) => `${enemy.group.position.x},${enemy.group.position.z}`));
            const fake = Object.create(EnemyManagerV7.prototype);
            fake.enemies = enemies;
            fake.losGrid = { hasLineOfSight: (ax, az, bx, bz) => !blockedGrid.has(`${bx},${bz}`) };
            fake.collision = { hasLineOfSight: (ax, az, bx, bz) => !blockedDoor.has(`${bx},${bz}`) };
            fake._doorSight = random() < 0.7;
            const position = new THREE.Vector3(Math.round((random() - 0.5) * 6), 0, Math.round((random() - 0.5) * 6));
            const range = 4 + random() * 10;
            expect(fake.getNearestVisible(position, range), `trial ${trial}`).toBe(legacyNearestVisible(fake, position, range));
        }
    });

    it("A4: getRadarEntities reuses one array and its entries and reflects the current state", () => {
        const fake = Object.create(EnemyManagerV7.prototype);
        const stalker = fakeEnemy(1, 1, 2, { definition: { ceilingStalker: true }, stalkerState: STALKER_STATES.PATROL, family: "stalker", speed: 0 });
        const boss = fakeEnemy(2, 5, 5, { definition: { boss: true }, family: "hunter", speed: 2.5 });
        const crawler = fakeEnemy(3, -4, 0, { family: "crawler", speed: 1.2, inVent: true });
        fake.enemies = [stalker, boss, crawler];
        const first = fake.getRadarEntities();
        expect(first).toHaveLength(3);
        expect(first[0]).toEqual({ position: stalker.group.position, boss: false, ceiling: true, inVent: false, speed: 0, family: "stalker" });
        expect(first[1]).toMatchObject({ boss: true, ceiling: false, speed: 2.5, family: "hunter" });
        expect(first[2]).toMatchObject({ inVent: true, family: "crawler" });
        expect(first[0].position).toBe(stalker.group.position);
        const entries = [...first];
        // state changes: the stalker jumps, the boss dies, the crawler leaves the duct and moves
        stalker.stalkerState = STALKER_STATES.JUMP;
        boss.dead = true;
        crawler.inVent = false;
        crawler.group.position.set(-3, 0, 1);
        crawler.speed = 3;
        const second = fake.getRadarEntities();
        expect(second).toBe(first);
        expect(second).toHaveLength(2);
        expect(second[0]).toBe(entries[0]);
        expect(second[1]).toBe(entries[1]);
        expect(second[0].ceiling).toBe(false);
        expect(second[1]).toMatchObject({ position: crawler.group.position, boss: false, inVent: false, speed: 3, family: "crawler" });
        boss.dead = false;
        expect(fake.getRadarEntities()).toHaveLength(3);
    });

    it("A3: minimap contacts carry countsForClear (false for the sessile shriekers) and reuse their entries", () => {
        const fake = Object.create(EnemyManagerV7.prototype);
        const polyp = fakeEnemy(1, 0, 0, { family: "shrieker", countsForClear: false, speed: 0 });
        const swarm = fakeEnemy(2, 3, 0, { family: "swarm", countsForClear: true, speed: 2 });
        const boss = fakeEnemy(3, 6, 0, { definition: { boss: true }, family: "crawler", speed: 0.1 });
        fake.enemies = [polyp, swarm, boss];
        const contacts = fake.getMinimapContacts();
        expect(contacts.map((item) => [item.kind, item.countsForClear, item.moving])).toEqual([
            ["enemy", false, false],
            ["swarm", true, true],
            ["boss", true, false],
        ]);
        contacts.forEach((item) => expect(Object.keys(item).sort()).toEqual(["ageSeconds", "countsForClear", "inVent", "kind", "moving", "x", "z"]));
        swarm.dead = true;
        const again = fake.getMinimapContacts();
        expect(again).toBe(contacts);
        expect(again.map((item) => item.kind)).toEqual(["enemy", "boss"]);
    });

    it("on a v7 sector the radar list matches the living enemies after kills", async () => {
        const runtime = await createRuntime(2);
        runtime.tick(0.5);
        const radar = runtime.manager.getRadarEntities();
        expect(radar.length).toBe(runtime.living().length);
        const victim = runtime.living().find((enemy) => !enemy.definition.boss);
        runtime.manager.damageEnemy(victim, 1e6, "test");
        runtime.tick(0.1);
        const after = runtime.manager.getRadarEntities();
        expect(after).toBe(radar);
        expect(after.length).toBe(runtime.living().length);
        expect(after.some((entry) => entry.position === victim.group.position)).toBe(false);
        const contacts = runtime.manager.getMinimapContacts();
        expect(contacts.length).toBe(runtime.living().length);
        contacts.forEach((contact) => expect(typeof contact.countsForClear).toBe("boolean"));
        runtime.manager.dispose();
    });
});
