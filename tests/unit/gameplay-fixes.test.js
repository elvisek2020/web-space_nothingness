import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
    AIRLOCK_BOSS_DAMAGE_RATIO,
    EnemyManager,
    headingTowards,
    MAX_BOSS_SUMMONS,
    MOVE_RADIUS_RATIO,
    STUCK_PROBE_RATIO,
} from "../../app/static/js/enemies.js";
import { isWithinVisionCone } from "../../app/static/js/perception.js";
import { errorMessageFromPayload, validatePlayerName } from "../../app/static/js/api.js";

const DIRECTIONS_DEG = [0, 45, 90, 135, 180, -135, -90, -45];

describe("enemy facing", () => {
    it.each(DIRECTIONS_DEG)("heading matches lookAt on XZ and keeps the model upright (%i°)", (deg) => {
        const rad = THREE.MathUtils.degToRad(deg);
        const dx = Math.sin(rad);
        const dz = Math.cos(rad);
        const reference = new THREE.Object3D();
        reference.lookAt(dx, 0, dz);
        const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(reference.quaternion);

        const enemy = new THREE.Object3D();
        enemy.rotation.set(0, headingTowards(dx, dz), 0);
        const ours = new THREE.Vector3(0, 0, 1).applyQuaternion(enemy.quaternion);
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(enemy.quaternion);

        expect(ours.x).toBeCloseTo(forward.x, 6);
        expect(ours.z).toBeCloseTo(forward.z, 6);
        expect(up.y).toBeCloseTo(1, 6);
    });

    it.each(DIRECTIONS_DEG)("vision cone sees a target straight ahead (%i°)", (deg) => {
        const rad = THREE.MathUtils.degToRad(deg);
        const target = new THREE.Vector3(Math.sin(rad) * 6, 1.7, Math.cos(rad) * 6);
        const group = new THREE.Object3D();
        group.rotation.set(0, headingTowards(target.x, target.z), 0);
        const enemy = { group, definition: { visionRange: 20, visionAngleDeg: 110 } };
        expect(isWithinVisionCone(enemy, target, group.rotation.y)).toBe(true);
        const behind = target.clone().multiplyScalar(-1);
        expect(isWithinVisionCone(enemy, behind, group.rotation.y)).toBe(false);
    });
});

describe("enemy rules", () => {
    it("stuck probe is strictly smaller than the movement clearance", () => {
        // Otherwise an enemy touching a wall counts as stuck and teleports.
        expect(STUCK_PROBE_RATIO).toBeLessThan(MOVE_RADIUS_RATIO);
    });

    it("boss summons and airlock damage are bounded", () => {
        expect(MAX_BOSS_SUMMONS).toBeGreaterThan(0);
        expect(MAX_BOSS_SUMMONS).toBeLessThanOrEqual(12);
        expect(AIRLOCK_BOSS_DAMAGE_RATIO).toBeGreaterThan(0);
        expect(AIRLOCK_BOSS_DAMAGE_RATIO).toBeLessThan(1);
    });

    function managerWith(enemies) {
        const manager = Object.create(EnemyManager.prototype);
        manager.enemies = enemies;
        return manager;
    }

    function fakeEnemy(type, hp, boss, x = 0) {
        return {
            type,
            dead: false,
            hp,
            definition: { hp, boss },
            group: { position: new THREE.Vector3(x, 0, 0) },
        };
    }

    it("airlock kills normal enemies but only damages bosses", () => {
        const crawler = fakeEnemy("crawler", 40, false, 1);
        const queen = fakeEnemy("queen", 1000, true, 2);
        const far = fakeEnemy("crawler", 40, false, 50);
        const manager = managerWith([crawler, queen, far]);
        const killed = manager.killInRadius(new THREE.Vector3(), 12, "airlock");
        expect(killed).toBe(1);
        expect(crawler.dead).toBe(true);
        expect(far.dead).toBe(false);
        expect(queen.dead).toBe(false);
        expect(queen.hp).toBeCloseTo(1000 * (1 - AIRLOCK_BOSS_DAMAGE_RATIO));
    });

    it("a weakened boss can still be finished by the airlock", () => {
        const queen = fakeEnemy("queen", 1000, true);
        queen.hp = 200;
        const manager = managerWith([queen]);
        expect(manager.killInRadius(new THREE.Vector3(), 12, "airlock")).toBe(1);
        expect(queen.dead).toBe(true);
    });
});

describe("player name and save errors", () => {
    it.each([
        ["", "Zadej"],
        ["   ", "Zadej"],
        ["X".repeat(21), "nejvýše"],
        ["Rip​ley", "nepovolené"],
        ["Rip‮ley", "nepovolené"],
        ["Rip\u0007ley", "nepovolené"],
    ])("rejects %j", (name, fragment) => {
        expect(validatePlayerName(name)).toContain(fragment);
    });

    it.each(["Ripley", "Řehoř Žluťák", "Ψ-7", "O'Brien", "X".repeat(20)])("accepts %j", (name) => {
        expect(validatePlayerName(name)).toBe("");
    });

    it("counts code points like the server (emoji = 1, not 2)", () => {
        expect(validatePlayerName("🚀".repeat(20))).toBe("");
        expect(validatePlayerName("🚀".repeat(21))).toContain("nejvýše");
    });

    it("turns FastAPI errors into one Czech sentence", () => {
        expect(errorMessageFromPayload({ detail: "Skóre překračuje limit." })).toBe("Skóre překračuje limit.");
        expect(errorMessageFromPayload({
            detail: [{ msg: "Value error, Jméno obsahuje nepovolené řídicí znaky." }],
        })).toBe("Jméno obsahuje nepovolené řídicí znaky.");
        expect(errorMessageFromPayload({}, "fallback")).toBe("fallback");
        expect(errorMessageFromPayload(null, "fallback")).toBe("fallback");
    });
});
