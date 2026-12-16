import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
    DEFAULT_LIGHT_BUDGETS,
    FixedLightPool,
    LIGHT_POOL_TUNING,
    isVisibleChain,
    MAX_LIGHTS_PER_FRAGMENT,
    anchorPhase,
    countSceneLights,
    envelope,
    flicker,
    hash2,
    lightsPerFragment,
    selectAnchors,
    validateLightBudget,
} from "../../app/static/js/render/light-pool.js";
import { RENDER_BUDGET } from "../../app/static/js/config/render-budget.js";

const HIGH = DEFAULT_LIGHT_BUDGETS.high;
const LOW = DEFAULT_LIGHT_BUDGETS.low;

function countLights(scene) {
    const counts = { point: 0, spot: 0, ambient: 0, hemisphere: 0, shadow: 0, total: 0 };
    scene.traverse((object) => {
        if (!object.isLight) {
            return;
        }
        counts.total += 1;
        if (object.isPointLight) counts.point += 1;
        if (object.isSpotLight) counts.spot += 1;
        if (object.isAmbientLight) counts.ambient += 1;
        if (object.isHemisphereLight) counts.hemisphere += 1;
        if (object.castShadow) counts.shadow += 1;
    });
    return counts;
}

function anchor(id, x, z, extra = {}) {
    return {
        id,
        x,
        y: 3,
        z,
        roomId: extra.roomId ?? "room-0",
        kind: "ceiling",
        color: 0xffeedd,
        intensity: 2,
        range: 8,
        decay: 2,
        flicker: "none",
        castShadow: false,
        fixtureId: null,
        ...extra,
    };
}

function makeObject(scene, x = 0, y = 1, z = 0) {
    const object = new THREE.Object3D();
    object.position.set(x, y, z);
    scene.add(object);
    return object;
}

/** Runs the pool for `seconds` in 1/60 s steps. */
function run(pool, seconds, viewer = { x: 0, z: 0 }, start = 0) {
    const dt = 1 / 60;
    const steps = Math.round(seconds / dt);
    let elapsed = start;
    for (let index = 0; index < steps; index += 1) {
        elapsed += dt;
        pool.update(dt, viewer, elapsed);
    }
    return elapsed;
}

describe("FixedLightPool construction", () => {
    it("adds exactly the budgeted lights to the scene (high)", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const counts = countLights(scene);
        expect(counts.point).toBe(HIGH.pointStatic + HIGH.pointTransient);
        expect(counts.spot).toBe(HIGH.spot);
        expect(counts.ambient).toBe(1);
        expect(counts.hemisphere).toBe(1);
        expect(counts.total).toBe(HIGH.pointStatic + HIGH.pointTransient + HIGH.spot + 2);
        expect(pool.lights).toHaveLength(counts.total);
        pool.lights.forEach((light) => expect(light.parent).toBe(scene));
    });

    it("adds exactly the budgeted lights to the scene (low)", () => {
        const scene = new THREE.Scene();
        new FixedLightPool(scene, LOW);
        const counts = countLights(scene);
        expect(counts.point).toBe(LOW.pointStatic + LOW.pointTransient);
        expect(counts.spot).toBe(1);
        expect(counts.shadow).toBe(0);
    });

    it("keeps inactive lights visible with zero intensity", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        [...pool.staticLights, ...pool.transientLights, ...pool.spotLights].forEach((light) => {
            expect(light.visible).toBe(true);
            expect(light.intensity).toBe(0);
        });
        pool.setAnchors([anchor("a", 1, 0)]);
        run(pool, 1);
        pool.staticLights.slice(1).forEach((light) => {
            expect(light.visible).toBe(true);
            expect(light.intensity).toBe(0);
        });
    });

    it("casts shadows only from spot 0 when shadowSpot = 1", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, { ...HIGH, spot: 2 });
        expect(pool.getSpot(0).castShadow).toBe(true);
        expect(pool.getSpot(1).castShadow).toBe(false);
        expect(pool.getSpot(2)).toBeNull();
        expect(pool.getSpot(0).shadow.mapSize.x).toBe(HIGH.shadowMapSize);
        expect(pool.getSpot(0).shadow.camera.near).toBeCloseTo(LIGHT_POOL_TUNING.spotShadowNear);
        expect(pool.getSpot(0).shadow.camera.far).toBe(LIGHT_POOL_TUNING.spotShadowFar);
        [...pool.staticLights, ...pool.transientLights].forEach((light) => {
            expect(light.castShadow).toBe(false);
        });
        expect(pool.stats().shadowCasting).toBe(1);
        expect(countLights(scene).shadow).toBe(1);
    });

    it("has no shadow casters on low", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        expect(pool.getSpot(0).castShadow).toBe(false);
        expect(pool.stats().shadowCasting).toBe(0);
    });

    it("enables all layers on pool lights (viewmodel layer is lit)", () => {
        const pool = new FixedLightPool(new THREE.Scene(), HIGH);
        pool.lights.forEach((light) => expect(light.layers.mask).toBe(0xffffffff | 0));
    });

    it("rejects invalid budgets", () => {
        const scene = new THREE.Scene();
        expect(() => new FixedLightPool(scene, { ...HIGH, shadowSpot: 2 })).toThrow(RangeError);
        expect(() => new FixedLightPool(scene, { ...HIGH, pointStatic: -1 })).toThrow(RangeError);
        expect(() => new FixedLightPool(scene, { ...HIGH, pointStatic: 10 }, { maxPerFragment: 9 }))
            .toThrow(RangeError);
        expect(() => new FixedLightPool(null, HIGH)).toThrow(TypeError);
    });
});

describe("light budgets", () => {
    it("default budgets respect the per-fragment caps and have no point shadows", () => {
        for (const [profile, budget] of Object.entries(DEFAULT_LIGHT_BUDGETS)) {
            expect(validateLightBudget(budget, MAX_LIGHTS_PER_FRAGMENT[profile])).toEqual([]);
            expect(budget.shadowPoint).toBe(0);
        }
        expect(lightsPerFragment(HIGH)).toBeLessThanOrEqual(9);
        expect(lightsPerFragment(LOW)).toBeLessThanOrEqual(5);
    });

    it("reports budget errors", () => {
        expect(validateLightBudget(null)).toHaveLength(1);
        expect(validateLightBudget({ ...HIGH, spot: 1.5 })).toContain("spot must be a non-negative integer");
        expect(validateLightBudget({ ...HIGH, shadowPoint: 7 })).toContain("shadowPoint must not exceed pointStatic");
    });
});

describe("FixedLightPool never adds or removes scene objects after construction", () => {
    it("setAnchors, attachTransient, detach, update and setRoomFilter do not touch the scene graph", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const projectile = makeObject(scene, 2, 1, 0);
        const muzzle = makeObject(scene, 0, 1, 0);
        const lightsBefore = pool.lights.map((light) => light.parent);
        const addSpy = vi.spyOn(scene, "add");
        const removeSpy = vi.spyOn(scene, "remove");
        const objectAddSpy = vi.spyOn(THREE.Object3D.prototype, "add");
        const objectRemoveSpy = vi.spyOn(THREE.Object3D.prototype, "remove");
        try {
            pool.setAnchors(Array.from({ length: 20 }, (_, i) => anchor(`a${i}`, i * 3, 0, { roomId: `room-${i % 4}` })));
            pool.setRoomFilter(new Set(["room-0", "room-1"]));
            pool.attachTransient(muzzle, { color: 0xffaa00, intensity: 12, range: 5, priority: 3, life: 0.06 });
            pool.attachTransient(projectile, { color: 0x66ccff, intensity: 4, range: 3, priority: 1 });
            pool.attachTransientAt({ x: 4, y: 1, z: 4 }, { color: 0xff5a24, intensity: 22, range: 13, priority: 3, life: 1.2 });
            run(pool, 2, { x: 10, z: 0 });
            pool.detach(projectile);
            pool.setRoomFilter(null);
            pool.setAmbient(0x223344, 0.4);
            pool.setHemisphere(0x99aabb, 0x111111, 0.2);
            pool.setAnchors([anchor("b", 0, 0)]);
            run(pool, 1);
            expect(addSpy).not.toHaveBeenCalled();
            expect(removeSpy).not.toHaveBeenCalled();
            expect(objectAddSpy).not.toHaveBeenCalled();
            expect(objectRemoveSpy).not.toHaveBeenCalled();
        } finally {
            addSpy.mockRestore();
            removeSpy.mockRestore();
            objectAddSpy.mockRestore();
            objectRemoveSpy.mockRestore();
        }
        expect(pool.lights.map((light) => light.parent)).toEqual(lightsBefore);
        expect(countLights(scene).total).toBe(pool.lights.length);
        pool.lights.forEach((light) => expect(light.visible).toBe(true));
    });

    it("dispose removes every pool light", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        pool.dispose();
        expect(countLights(scene).total).toBe(0);
        expect(scene.children).toHaveLength(0);
        expect(() => pool.update(0.016, { x: 0, z: 0 }, 1)).not.toThrow();
        expect(pool.attachTransient(new THREE.Object3D(), { color: 0, intensity: 1, range: 1, priority: 3 })).toBe(-1);
    });
});

describe("selectAnchors", () => {
    it("returns the k smallest finite scores in order", () => {
        const scores = new Float32Array([5, 1, Infinity, 3, 2, 8]);
        const out = new Int32Array(3);
        expect(selectAnchors(scores, scores.length, 3, out)).toBe(3);
        expect(Array.from(out)).toEqual([1, 4, 3]);
    });

    it("fills the tail with -1 when there are fewer candidates", () => {
        const scores = new Float32Array([Infinity, 4, Infinity]);
        const out = new Int32Array(3);
        expect(selectAnchors(scores, scores.length, 3, out)).toBe(1);
        expect(Array.from(out)).toEqual([1, -1, -1]);
    });

    it("keeps the lower index on ties", () => {
        const scores = new Float32Array([2, 2, 2]);
        const out = new Int32Array(2);
        selectAnchors(scores, 3, 2, out);
        expect(Array.from(out)).toEqual([0, 1]);
    });
});

describe("anchor assignment", () => {
    it("lights the nearest anchors, positions and colours the slots", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors([
            anchor("far", 30, 0),
            anchor("near", 2, 0, { color: 0xff0000, range: 6 }),
            anchor("mid", 6, 0),
            anchor("close", 4, 0),
        ]);
        run(pool, 0.5);
        const ids = pool.getAssignedAnchorIds();
        expect(new Set(ids)).toEqual(new Set(["near", "close", "mid"]));
        const slot = ids.indexOf("near");
        const light = pool.staticLights[slot];
        expect(light.position.x).toBe(2);
        expect(light.position.y).toBe(3);
        expect(light.color.getHex()).toBe(0xff0000);
        expect(light.distance).toBe(6);
        expect(light.intensity).toBeCloseTo(2);
        expect(pool.stats()).toMatchObject({ anchors: 4, assigned: 3, point: 4, spot: 1 });
    });

    it("assigns immediately after setAnchors and fades in over 0.2 s", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors([anchor("a", 1, 0)]);
        pool.update(0.05, { x: 0, z: 0 }, 0.05);
        expect(pool.getAssignedAnchorIds()[0]).toBe("a");
        const early = pool.staticLights[0].intensity;
        expect(early).toBeLessThan(2);
        run(pool, 0.25, { x: 0, z: 0 }, 0.05);
        expect(pool.staticLights[0].intensity).toBeCloseTo(2);
    });

    it("ignores anchors beyond range + 25 m and anchors without power", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors([
            anchor("too-far", 40, 0, { range: 8 }),
            anchor("dead", 1, 0, { powerScale: 0 }),
            anchor("ok", 32, 0, { range: 8 }),
        ]);
        run(pool, 0.5);
        expect(pool.getAssignedAnchorIds().filter(Boolean)).toEqual(["ok"]);
    });

    it("keeps an assigned anchor unless another one is more than 2 m closer (hysteresis)", () => {
        const budget = { ...LOW, pointStatic: 1 };
        const anchors = [anchor("held", 5, 0), anchor("rival", 0, 30)];
        const pool = new FixedLightPool(new THREE.Scene(), budget);
        pool.setAnchors(anchors);
        run(pool, 0.5);
        expect(pool.getAssignedAnchorIds()[0]).toBe("held");

        // rival 1.9 m closer than the held anchor → no takeover
        anchors[1].x = 0;
        anchors[1].z = 3.1;
        run(pool, 1);
        expect(pool.getAssignedAnchorIds()[0]).toBe("held");

        // rival 2.1 m closer → takeover after fade-out
        anchors[1].z = 2.9;
        run(pool, 1);
        expect(pool.getAssignedAnchorIds()[0]).toBe("rival");
    });

    it("fades the old anchor out in 0.2 s before switching", () => {
        const budget = { ...LOW, pointStatic: 1 };
        const anchors = [anchor("a", 5, 0), anchor("b", 40, 0)];
        const pool = new FixedLightPool(new THREE.Scene(), budget);
        const changes = [];
        pool.onAnchorAssigned = (id, assigned) => changes.push([id, assigned]);
        pool.setAnchors(anchors);
        let elapsed = run(pool, 0.5);
        expect(changes).toEqual([["a", true]]);
        anchors[1].x = 0.5;
        // let the 4 Hz assignment tick pick up the change
        let ticks = 0;
        while (pool.staticLights[0].intensity >= 1.999 && ticks < 30) {
            elapsed += 1 / 60;
            pool.update(1 / 60, { x: 0, z: 0 }, elapsed);
            ticks += 1;
        }
        expect(ticks).toBeLessThanOrEqual(16);
        // fading out: still anchor a, intensity going down
        expect(pool.getAssignedAnchorIds()[0]).toBe("a");
        elapsed = run(pool, 0.1, { x: 0, z: 0 }, elapsed);
        expect(pool.getAssignedAnchorIds()[0]).toBe("a");
        expect(pool.staticLights[0].intensity).toBeLessThan(1.2);
        elapsed = run(pool, 0.15, { x: 0, z: 0 }, elapsed);
        expect(pool.getAssignedAnchorIds()[0]).toBe("b");
        expect(pool.staticLights[0].position.x).toBeCloseTo(0.5);
        expect(changes).toEqual([["a", true], ["a", false], ["b", true]]);
        run(pool, 0.3, { x: 0, z: 0 }, elapsed);
        expect(pool.staticLights[0].intensity).toBeCloseTo(2);
    });

    it("prefers emergency and alarm anchors by 3 m and anchor.priority by 3 m per level", () => {
        const budget = { ...LOW, pointStatic: 1 };
        const pool = new FixedLightPool(new THREE.Scene(), budget);
        pool.setAnchors([anchor("ceiling", 2, 0), anchor("emergency", 4.5, 0, { kind: "emergency" })]);
        run(pool, 0.5);
        expect(pool.getAssignedAnchorIds()[0]).toBe("emergency");

        pool.setAnchors([anchor("ceiling", 2, 0), anchor("alarm", 4.5, 0, { flicker: "alarm" })]);
        run(pool, 0.5);
        expect(pool.getAssignedAnchorIds()[0]).toBe("alarm");

        pool.setAnchors([anchor("ceiling", 2, 0), anchor("core", 7.5, 0, { priority: 2 })]);
        run(pool, 0.5);
        expect(pool.getAssignedAnchorIds()[0]).toBe("core");
    });

    // VIS-6: the wall beacons of an arena (negative priority) yield to its high bays
    // (flood priority), so the lamps that light the room hold the slots from any corner.
    it("a negative anchor.priority pushes an anchor away by 3 m per level", () => {
        const budget = { ...LOW, pointStatic: 1 };
        const pool = new FixedLightPool(new THREE.Scene(), budget);
        pool.setAnchors([anchor("near-beacon", 2, 0, { kind: "emergency", priority: -4 }), anchor("ceiling", 9, 0)]);
        run(pool, 0.5);
        // 2 − 3 (emergency) + 12 = 11 m effective, further than the plain fixture 9 m away.
        expect(pool.getAssignedAnchorIds()[0]).toBe("ceiling");

        const high = new FixedLightPool(new THREE.Scene(), HIGH);
        const bays = [[2, 2], [26, 2], [2, 24], [26, 24]].map(([x, z], i) => anchor(`bay-${i}`, x, z, { kind: i ? "emergency" : "spot", priority: 6, range: 45, intensity: 200 }));
        const beacons = Array.from({ length: 12 }, (_, i) => anchor(`beacon-${i}`, 0.2, 2 + i * 2, { kind: "emergency", priority: -4, range: 6, intensity: 2.4 }));
        high.setAnchors([...beacons, ...bays]);
        for (const viewer of [{ x: 1.5, z: 13 }, { x: 26.5, z: 24.5 }, { x: 1, z: 1 }, { x: 14, z: 13 }]) {
            run(high, 1.5, viewer);
            const assigned = high.getAssignedAnchorIds().filter(Boolean);
            expect(assigned.filter((id) => id.startsWith("bay-")).sort()).toEqual(["bay-0", "bay-1", "bay-2", "bay-3"]);
            expect(assigned.filter((id) => id.startsWith("beacon-"))).toHaveLength(HIGH.pointStatic - 4);
        }
    });

    it("room filter excludes anchors outside active rooms", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        const anchors = [
            anchor("behind-wall", 1, 0, { roomId: "room-9" }),
            anchor("here", 5, 0, { roomId: "room-1" }),
        ];
        pool.setAnchors(anchors);
        const active = new Set(["room-1"]);
        pool.setRoomFilter(active);
        run(pool, 0.5);
        expect(pool.getAssignedAnchorIds().filter(Boolean)).toEqual(["here"]);
        active.add("room-9"); // the set is referenced, not copied
        run(pool, 0.5);
        expect(new Set(pool.getAssignedAnchorIds().filter(Boolean))).toEqual(new Set(["here", "behind-wall"]));
        pool.setRoomFilter(null);
        expect(pool.stats().assigned).toBe(2);
    });

    it("treats an empty room filter as not computed yet and reports the lit rooms (A5)", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors([
            anchor("behind-wall", 1, 0, { roomId: "room-9" }),
            anchor("here", 5, 0, { roomId: "room-1" }),
            { ...anchor("corridor", 7, 0), roomId: null },
        ]);
        // B hands over its reused activeRooms set when the sector is built; it stays empty
        // until the first visibility update (real frames only): no filter until then.
        const active = new Set();
        pool.setRoomFilter(active);
        expect(pool.roomFilter).toBeNull();
        run(pool, 0.5);
        expect(new Set(pool.getAssignedAnchorIds().filter(Boolean))).toEqual(new Set(["behind-wall", "here", "corridor"]));
        expect(new Set(pool.getAssignedRoomIds().filter(Boolean))).toEqual(new Set(["room-9", "room-1"]));
        expect(pool.getAssignedRoomIds()).toHaveLength(pool.staticLights.length);
        // The first update fills the set: the filter applies from then on.
        active.add("room-1");
        expect(pool.roomFilter).toBe(active);
        run(pool, 0.5);
        expect(pool.getAssignedAnchorIds().filter(Boolean)).toEqual(["here"]);
        expect(pool.getAssignedRoomIds().filter(Boolean)).toEqual(["room-1"]);
        pool.setRoomFilter(null);
        expect(pool.roomFilter).toBeNull();
    });

    it("reads intensity × powerScale live and applies flicker", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        const anchors = [anchor("a", 1, 0, { intensity: 4 })];
        pool.setAnchors(anchors);
        let elapsed = run(pool, 0.5);
        expect(pool.staticLights[0].intensity).toBeCloseTo(4);
        anchors[0].powerScale = 0.5;
        elapsed = run(pool, 1 / 60, { x: 0, z: 0 }, elapsed);
        expect(pool.staticLights[0].intensity).toBeCloseTo(2);
        anchors[0].powerScale = 1;
        anchors[0].flicker = "pulse";
        pool.update(1 / 60, { x: 0, z: 0 }, 0.5); // sin(π/2) → factor 1
        expect(pool.staticLights[0].intensity).toBeCloseTo(4);
        pool.update(1 / 60, { x: 0, z: 0 }, 1.5); // sin(3π/2) → factor 0.5
        expect(pool.staticLights[0].intensity).toBeCloseTo(2);
    });

    it("accepts injected flicker functions (D's visuals/flicker.js)", () => {
        // "alarm": a slow pattern. The hard ones (faulty, strobe) get a floor where they are
        // the only light (REN-1, see "a faulty fixture never takes the whole picture with it").
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        const flickerFactor = vi.fn(() => 0.25);
        const phase = vi.fn(() => 0.5);
        pool.setAnchors([anchor("a", 1, 0, { flicker: "alarm" })]);
        pool.setFlickerFunctions({ flickerFactor, anchorPhase: phase });
        run(pool, 0.5);
        expect(phase).toHaveBeenCalledWith("a");
        expect(flickerFactor).toHaveBeenCalledWith("alarm", expect.any(Number), 0.5);
        expect(pool.staticLights[0].intensity).toBeCloseTo(0.5);
    });

    it("prefers a shadow-capable slot for anchors that request shadows", () => {
        const budget = { pointStatic: 3, pointTransient: 1, spot: 1, shadowPoint: 1, shadowSpot: 0 };
        const pool = new FixedLightPool(new THREE.Scene(), budget);
        pool.setAnchors([anchor("plain", 1, 0), anchor("shadowed", 2, 0, { castShadow: true })]);
        run(pool, 0.5);
        const ids = pool.getAssignedAnchorIds();
        expect(ids[0]).toBe("shadowed");
        expect(pool.staticLights[0].castShadow).toBe(true);
    });

    it("handles more anchors than the initial capacity", () => {
        const pool = new FixedLightPool(new THREE.Scene(), HIGH);
        const anchors = Array.from({ length: 700 }, (_, i) => anchor(`a${i}`, 100 + i, 0));
        anchors.push(anchor("near", 1, 0));
        pool.setAnchors(anchors);
        run(pool, 0.5);
        expect(pool.getAssignedAnchorIds()).toContain("near");
        expect(pool.stats().anchors).toBe(701);
    });
});

// REN-1 (hotfix v7.1): "when I walk, the picture blinks dark now and then, as if all the lights
// went out at once". Running into another room moved most slots to new anchors together: every
// slot faded out, jumped and faded in, so the sum of the static lights fell to a fifth for
// ≈ 0.3 s and the lights of the room came on only after the player was inside.
describe("anchors lead a moving viewer and slots move one group at a time (REN-1)", () => {
    /** Two rooms along x: room A around x = 0, room B around x = 14 (three anchors each). */
    function twoRooms() {
        return [
            anchor("a1", -3, 0, { roomId: "A" }), anchor("a2", 0, 0, { roomId: "A" }), anchor("a3", 3, 0, { roomId: "A" }),
            anchor("b1", 11, 0, { roomId: "B" }), anchor("b2", 14, 0, { roomId: "B" }), anchor("b3", 17, 0, { roomId: "B" }),
        ];
    }
    const sum = (pool) => pool.staticLights.reduce((total, light) => total + light.intensity, 0);
    /** Runs from x0 to x1 at `speed` m/s; returns the lowest sum of the static lights and when "b1" was lit. */
    function runThrough(pool, x0, x1, speed, elapsed) {
        const dt = 1 / 60;
        let lowest = Infinity;
        let b1LitAt = null;
        let x = x0;
        let t = elapsed;
        while (x < x1) {
            x += speed * dt;
            t += dt;
            pool.update(dt, { x, z: 0 }, t);
            lowest = Math.min(lowest, sum(pool));
            if (b1LitAt === null && pool.getAssignedAnchorIds().includes("b1")) b1LitAt = x;
        }
        return { lowest, b1LitAt, elapsed: t, x };
    }

    it("never lets more than one slot per group of three fade out at the same time", () => {
        expect(LIGHT_POOL_TUNING.switchGroup).toBe(3);
        for (const [budget, limit] of [[LOW, 1], [HIGH, 2]]) {
            const anchors = [];
            for (let index = 0; index < budget.pointStatic; index += 1) anchors.push(anchor(`a${index}`, index - 2, 0, { roomId: "A" }));
            for (let index = 0; index < budget.pointStatic; index += 1) anchors.push(anchor(`b${index}`, 18 + index, 0, { roomId: "B" }));
            const pool = new FixedLightPool(new THREE.Scene(), budget);
            pool.setAnchors(anchors);
            let elapsed = run(pool, 1, { x: 0, z: 0 });
            const full = sum(pool);
            expect(full).toBeCloseTo(budget.pointStatic * 2);
            // The viewer is suddenly at room B (a jump: no look-ahead): every slot has to move,
            // and room A is still in sight (within range, no room filter).
            let lowest = Infinity;
            let fading = 0;
            for (let frame = 0; frame < 60 * 6; frame += 1) {
                elapsed += 1 / 60;
                pool.update(1 / 60, { x: 20, z: 0 }, elapsed);
                lowest = Math.min(lowest, sum(pool));
                const down = pool.staticLights.filter((light, index) => {
                    const id = pool.getAssignedAnchorIds()[index];
                    return id !== null && id.startsWith("a") && light.intensity < 2 - 1e-6;
                }).length;
                fading = Math.max(fading, down);
            }
            expect(fading, `slots fading out at once (${budget.pointStatic} slots)`).toBeLessThanOrEqual(limit);
            // The sum never drops by more than the group that is on its way.
            expect(lowest).toBeGreaterThanOrEqual(full - limit * 2 - 1e-6);
            expect(pool.getAssignedAnchorIds().every((id) => id.startsWith("b"))).toBe(true);
            expect(sum(pool)).toBeCloseTo(full);
        }
    });

    it("the nearest new anchor gets its slot first", () => {
        const anchors = [anchor("a1", 0, 0), anchor("a2", 1, 0), anchor("a3", 2, 0), anchor("far", 26, 0), anchor("mid", 23, 0), anchor("near", 20.5, 0)];
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        const lit = [];
        pool.setAnchors(anchors);
        const elapsed = run(pool, 1, { x: 0, z: 0 });
        pool.onAnchorAssigned = (id, assigned) => { if (assigned) lit.push(id); };
        run(pool, 3, { x: 20, z: 0 }, elapsed);
        expect(lit).toEqual(["near", "mid", "far"]);
    });

    it("a slot on a switched-off anchor does not wait for its turn", () => {
        const anchors = [anchor("a1", 0, 0), anchor("a2", 1, 0), anchor("a3", 2, 0), anchor("b1", 5, 0), anchor("b2", 6, 0), anchor("b3", 7, 0)];
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(anchors);
        const elapsed = run(pool, 1, { x: 0, z: 0 });
        anchors.slice(0, 3).forEach((item) => { item.powerScale = 0; });
        // All three emit nothing: they leave together (0.25 s assignment + 0.2 s fade + margin).
        run(pool, 0.6, { x: 0, z: 0 }, elapsed);
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["b1", "b2", "b3"]);
    });

    it("slots on a room outside the room filter keep their light until their turn, then leave fast (second pass)", () => {
        // First pass: such slots left together, at once. On low all three static lights were
        // then dark for 0.1–0.2 s while their replacements faded in: a fixture outside the
        // filter still lights the corridor next to its room (no pool light casts a shadow).
        for (const [budget, limit] of [[LOW, 1], [HIGH, 2]]) {
            const anchors = [];
            for (let index = 0; index < budget.pointStatic; index += 1) anchors.push(anchor(`a${index}`, index * 0.5, 0, { roomId: "A" }));
            for (let index = 0; index < budget.pointStatic; index += 1) anchors.push(anchor(`b${index}`, 5 + index * 0.5, 0, { roomId: "B" }));
            const pool = new FixedLightPool(new THREE.Scene(), budget);
            const filter = new Set(["A", "B"]);
            pool.setRoomFilter(filter);
            pool.setAnchors(anchors);
            let elapsed = run(pool, 1.01, { x: 0, z: 0 });
            expect(pool.getAssignedRoomIds().every((id) => id === "A")).toBe(true);
            const full = sum(pool);
            // Room A is no longer active (the viewer stepped into a room that does not see it).
            filter.delete("A");
            const dt = 1 / 60;
            let lowest = Infinity;
            let mostAway = 0;
            let doneAt = null;
            for (let frame = 0; frame < 120; frame += 1) {
                elapsed += dt;
                pool.update(dt, { x: 0, z: 0 }, elapsed);
                lowest = Math.min(lowest, sum(pool));
                mostAway = Math.max(mostAway, pool.getSlotFades().filter((fade) => fade < LIGHT_POOL_TUNING.transitSettledFade).length);
                if (frame === 0) {
                    // The assignment ran in this very update (no wait for the 4 Hz tick) and the first group is on its way …
                    expect(pool.staticLights.filter((light) => light.intensity < 2).length).toBe(limit);
                }
                if (doneAt === null && pool.getAssignedRoomIds().every((id) => id === "B")) doneAt = (frame + 1) * dt;
            }
            // … never more than one group away, so most of the light is there all the time …
            expect(mostAway, `${budget.pointStatic} slots`).toBeLessThanOrEqual(limit);
            expect(lowest).toBeGreaterThanOrEqual(full - 2 * limit - 1e-6);
            // … and the last slot has left room A within three turns of keyFadeOutS + ¾ of a fade-in.
            const turn = LIGHT_POOL_TUNING.keyFadeOutS + LIGHT_POOL_TUNING.transitSettledFade * LIGHT_POOL_TUNING.fadeS;
            expect(doneAt).not.toBeNull();
            expect(doneAt).toBeLessThanOrEqual(3 * turn + 4 * dt);
            expect(sum(pool)).toBeCloseTo(full);
        }
    });

    it("scores anchors from where a moving viewer will be; a standing or teleported viewer has no look-ahead", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(twoRooms());
        let elapsed = run(pool, 1, { x: 0, z: 0 });
        expect(pool.lookAhead()).toMatchObject({ x: 0, z: 0, share: 0 });
        // Walking at 7.2 m/s along x: the point is lookAheadS ahead, capped at lookAheadMaxM.
        const dt = 1 / 60;
        let x = 0;
        for (let frame = 0; frame < 30; frame += 1) {
            x += 7.2 * dt;
            elapsed += dt;
            pool.update(dt, { x, z: 0 }, elapsed);
        }
        const ahead = pool.lookAhead();
        const expected = Math.min(LIGHT_POOL_TUNING.lookAheadMaxM, 7.2 * LIGHT_POOL_TUNING.lookAheadS);
        expect(ahead.x - x).toBeGreaterThan(expected * 0.9);
        expect(ahead.x - x).toBeLessThanOrEqual(expected + 1e-6);
        expect(ahead.z).toBeCloseTo(0, 6);
        expect(ahead.share).toBeGreaterThan(0.8);
        // Standing still: back at the viewer within a few frames.
        elapsed = run(pool, 1, { x, z: 0 }, elapsed);
        expect(pool.lookAhead().x).toBeCloseTo(x, 3);
        expect(pool.lookAhead().share).toBeLessThan(0.01);
        // A jump (new sector, respawn, test teleport) is not movement.
        pool.update(dt, { x: x + 30, z: 0 }, elapsed + dt);
        expect(pool.lookAhead()).toMatchObject({ x: x + 30, share: 0 });
    });

    it("lights the first anchor of the next room before a running viewer gets there, without a dark gap", () => {
        // Low profile: three slots. The door between the rooms would be at x ≈ 7.
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(twoRooms());
        const elapsed = run(pool, 1, { x: 0, z: 0 });
        const full = sum(pool);
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["a1", "a2", "a3"]);
        const result = runThrough(pool, 0, 14, 7.2, elapsed);
        // "b1" (x = 11) is assigned while the viewer is still on the near side of the door.
        expect(result.b1LitAt).not.toBeNull();
        expect(result.b1LitAt).toBeLessThan(8);
        // Never fewer than two of the three lights' worth on the way.
        expect(result.lowest).toBeGreaterThanOrEqual(full - 2 - 1e-6);
        run(pool, 2, { x: 14, z: 0 }, result.elapsed);
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["b1", "b2", "b3"]);
        expect(sum(pool)).toBeCloseTo(full);
    });
});

// REN-1, second pass (hotfix v7.1). The verification of the first pass still found rooms that
// stayed dark for 0.2–0.5 s after the player had walked in: on low the one slot that moved in
// time went to the weak emergency lamp of the next room (3 m bonus), the ceiling fixture came
// on 0.3 s after the player was inside. Key lights: the fixture that gives the most light in
// the viewer's room and behind the door the viewer walks to always holds a slot, and gets it
// fast.
describe("key lights: the viewer's room and the room behind the next door are lit (REN-1)", () => {
    const sum = (pool) => pool.staticLights.reduce((total, light) => total + light.intensity, 0);
    const litBy = (pool, id) => {
        const index = pool.getAssignedAnchorIds().indexOf(id);
        return index < 0 ? 0 : pool.getSlotFades()[index];
    };
    /**
     * Corridor A (x ≤ 10, three ceiling fixtures) and room B behind a door at x = 10: a strong
     * ceiling fixture 4 m in and a weak emergency lamp near the door.
     */
    function corridorAndRoom() {
        return [
            anchor("a1", 0, 0, { roomId: "A", intensity: 12 }), anchor("a2", 3.5, 0, { roomId: "A", intensity: 12 }),
            anchor("a3", 7, 0, { roomId: "A", intensity: 12 }),
            anchor("b-main", 14, 0, { roomId: "B", intensity: 12, range: 14, y: 4.5 }),
            anchor("b-exit", 11.5, 1.5, { roomId: "B", kind: "emergency", intensity: 2.4, range: 6, flicker: "pulse" }),
        ];
    }
    const DOOR = Object.freeze({ roomId: "B", x: 10, z: 0, open: false });
    /** Walks along x at `speed`, with the focus of room A and its door, until x1. */
    function walk(pool, x0, x1, speed, elapsed, each = () => {}) {
        const dt = 1 / 60;
        let x = x0;
        let t = elapsed;
        while (x < x1) {
            x += speed * dt;
            t += dt;
            pool.setFocus(x < DOOR.x ? "A" : "B", x < DOOR.x ? [DOOR] : [{ roomId: "A", x: DOOR.x, z: 0, open: true }]);
            pool.update(dt, { x, z: 0 }, t);
            each(x, t);
        }
        return t;
    }

    it("keeps the strongest fixture of the viewer's room lit although weaker lamps are nearer", () => {
        // Low: three slots. Three lamps with the emergency bonus stand nearer than the ceiling fixture.
        const anchors = [
            anchor("e1", 1, 0, { roomId: "R", kind: "emergency", intensity: 2.4, range: 6 }),
            anchor("e2", -1, 0, { roomId: "R", kind: "emergency", intensity: 2.4, range: 6 }),
            anchor("e3", 0, 1, { roomId: "R", kind: "emergency", intensity: 2.4, range: 6 }),
            anchor("main", 5, 0, { roomId: "R", intensity: 12, range: 14, y: 4.5 }),
        ];
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(anchors);
        run(pool, 1);
        // By distance alone the ceiling fixture has no slot …
        expect(pool.getAssignedAnchorIds()).not.toContain("main");
        // … with the viewer's room known it is the first of its two key lights.
        pool.setFocus("R", []);
        run(pool, 1, { x: 0, z: 0 }, 1);
        expect(LIGHT_POOL_TUNING.roomKeys).toBe(2);
        expect(pool.focusState()).toMatchObject({ roomId: "R", roomKey: "main", entryRooms: [], entryKeys: [] });
        expect(pool.focusState().roomKeys).toHaveLength(2);
        expect(pool.getKeyAnchorIds()[0]).toBe("main");
        expect(litBy(pool, "main")).toBe(1);
        expect(pool.stats().keys).toBe(2);
    });

    it("the main lights of the viewer's room come before the entry, the entry before the accents (low)", () => {
        // Room R: two ceiling fixtures and an emergency lamp (3 m bonus) right next to the viewer;
        // a door 6 m ahead leads to room N with its own ceiling fixture.
        const anchors = [
            anchor("r-near", 1, 2, { roomId: "R", intensity: 12, range: 14, y: 4.5 }),
            anchor("r-ahead", 5, 2, { roomId: "R", intensity: 12, range: 14, y: 4.5 }),
            anchor("r-exit", 0.5, -1, { roomId: "R", kind: "emergency", intensity: 2.4, range: 6, flicker: "pulse" }),
            anchor("n-main", 11, 0, { roomId: "N", intensity: 12, range: 14, y: 4.5 }),
        ];
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(anchors);
        pool.setFocus("R", [{ roomId: "N", x: 8, z: 0, open: false }]);
        let elapsed = run(pool, 1, { x: 0, z: 0 });
        // Standing: both ceiling fixtures and the emergency lamp.
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["r-ahead", "r-exit", "r-near"]);
        // Running to the door: the key light of room N takes the slot of the emergency lamp,
        // not that of the ceiling fixture ahead (which a score by distance alone gave up).
        const dt = 1 / 60;
        let x = 0;
        let darkest = 1;
        while (x < 4) {
            x += 7.2 * dt;
            elapsed += dt;
            pool.setFocus("R", [{ roomId: "N", x: 8, z: 0, open: false }]);
            pool.update(dt, { x, z: 0 }, elapsed);
            darkest = Math.min(darkest, litBy(pool, "r-near"), litBy(pool, "r-ahead"));
        }
        expect(pool.focusState()).toMatchObject({ roomKeys: expect.arrayContaining(["r-near", "r-ahead"]), entryRooms: ["N"], entryKeys: ["n-main"] });
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["n-main", "r-ahead", "r-near"]);
        expect(darkest).toBe(1);
        expect(litBy(pool, "n-main")).toBe(1);
    });

    it("the ceiling fixture of the next room is fully lit before a running viewer reaches the door (low)", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(corridorAndRoom());
        pool.setFocus("A", [DOOR]);
        let elapsed = run(pool, 1, { x: 0, z: 0 });
        // Standing 10 m away: no entry, the corridor has all three slots.
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["a1", "a2", "a3"]);
        expect(pool.focusState().entryRooms).toEqual([]);
        expect(sum(pool)).toBeCloseTo(36);
        let litAt = null;
        let atDoor = null;
        let first = null;
        let mostMoving = 0;
        elapsed = walk(pool, 0, 13, 7.2, elapsed, (x) => {
            if (first === null && pool.getAssignedRoomIds().includes("B")) first = pool.getAssignedAnchorIds()[pool.getAssignedRoomIds().indexOf("B")];
            if (litAt === null && litBy(pool, "b-main") >= 1) litAt = x;
            if (atDoor === null && x >= DOOR.x) atDoor = litBy(pool, "b-main");
            mostMoving = Math.max(mostMoving, pool.getSlotFades().filter((fade) => fade < 1).length);
        });
        // Asked for at entryRadiusM before the door, lit keyFadeOutS + fadeS later: well before the door.
        expect(litAt).not.toBeNull();
        expect(litAt).toBeLessThan(DOOR.x - 2.6); // the trigger radius of a door (hatch 2.2 m)
        expect(atDoor).toBe(1);
        // The first slot of room B went to its ceiling fixture, not to the emergency lamp
        // (3 m bonus, nearer to the door), and it is the key light of the room once inside.
        expect(first).toBe("b-main");
        expect(pool.focusState()).toMatchObject({ roomId: "B", roomKey: "b-main" });
        // One slot at a time made room: two of the three were fully lit in every frame.
        expect(mostMoving).toBe(1);
    });

    it("the same on high, with the corridor still lit behind the viewer", () => {
        const pool = new FixedLightPool(new THREE.Scene(), HIGH);
        pool.setAnchors(corridorAndRoom());
        pool.setFocus("A", [DOOR]);
        let elapsed = run(pool, 1, { x: 0, z: 0 });
        let atDoor = null;
        elapsed = walk(pool, 0, 10.5, 7.2, elapsed, (x) => {
            if (atDoor === null && x >= DOOR.x) atDoor = litBy(pool, "b-main");
        });
        expect(atDoor).toBe(1);
        expect(pool.getAssignedAnchorIds()).toEqual(expect.arrayContaining(["a2", "a3", "b-main"]));
    });

    it("a key light is lit keyFadeOutS + fadeS after it was asked for, without waiting for its group's turn", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(corridorAndRoom());
        pool.setFocus("A", []);
        let elapsed = run(pool, 1.01, { x: 4, z: 0 }); // just after an assignment tick
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["a1", "a2", "a3"]);
        // The viewer starts to run towards the door, 6 m ahead: an entry, at once.
        const dt = 1 / 60;
        let x = 4;
        let frames = 0;
        while (litBy(pool, "b-main") < 1 && frames < 120) {
            x += 7.2 * dt;
            elapsed += dt;
            frames += 1;
            pool.setFocus("A", [DOOR]);
            pool.update(dt, { x, z: 0 }, elapsed);
        }
        // Two frames until the smoothed velocity counts as walking, then 0.08 s out and 0.2 s in.
        const budget = LIGHT_POOL_TUNING.keyFadeOutS + LIGHT_POOL_TUNING.fadeS + 4 * dt;
        expect(frames * dt).toBeLessThanOrEqual(budget + 1e-9);
        expect(LIGHT_POOL_TUNING.keyFadeOutS).toBeLessThan(LIGHT_POOL_TUNING.fadeS);
        expect(x).toBeLessThan(DOOR.x - 2.2);
    });

    it("a key light starts while another slot is on its way, but one slot always stays settled (low)", () => {
        // Third round of measurements: behind an ordinary move (0.2 s out, 0.15 s in) the key
        // light of the junction came on 0.2 s after the player was through its door.
        const anchors = [
            anchor("a1", 0, 0, { roomId: "A", intensity: 12 }), anchor("a2", 2, 0, { roomId: "A", intensity: 12 }),
            anchor("old", 4, 3, { roomId: "A", intensity: 12 }), anchor("new", 1.5, -1, { roomId: "A", intensity: 0 }),
            anchor("b-main", 12, 0, { roomId: "B", intensity: 12, range: 14, y: 4.5 }),
        ];
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(anchors);
        const door = { roomId: "B", x: 8, z: 0, open: false };
        let elapsed = run(pool, 1.01, { x: 1, z: 0 });
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["a1", "a2", "old"]);
        // An ordinary move starts: "new" comes on nearer than "old" …
        anchors[3].intensity = 12;
        const dt = 1 / 60;
        for (let frame = 0; frame < 30 && litBy(pool, "old") === 1; frame += 1) {
            elapsed += dt;
            pool.update(dt, { x: 1, z: 0 }, elapsed);
        }
        expect(litBy(pool, "old")).toBeLessThan(1);
        // … and right then the viewer runs for the door: the key light of room B does not wait.
        let x = 1;
        let frames = 0;
        let fewestSettled = 3;
        while (litBy(pool, "b-main") < 1 && frames < 120) {
            x += 7.2 * dt;
            elapsed += dt;
            frames += 1;
            pool.setFocus("A", [door]);
            pool.update(dt, { x, z: 0 }, elapsed);
            fewestSettled = Math.min(fewestSettled, pool.getSlotFades().filter((fade) => fade >= LIGHT_POOL_TUNING.transitSettledFade).length);
        }
        expect(frames * dt).toBeLessThanOrEqual(LIGHT_POOL_TUNING.keyFadeOutS + LIGHT_POOL_TUNING.fadeS + 4 * dt + 1e-9);
        expect(x).toBeLessThan(door.x - 2.6);
        expect(fewestSettled).toBeGreaterThanOrEqual(1);
    });

    it("an entry needs a viewer who walks towards the door; an open door keeps it, walking away ends it", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(corridorAndRoom());
        const open = { ...DOOR, open: true };
        // Standing 3 m from the door, closed or open: no entry (rooms compete by distance).
        pool.setFocus("A", [DOOR]);
        let elapsed = run(pool, 0.5, { x: 7, z: 0 });
        expect(pool.focusState().entryRooms).toEqual([]);
        pool.setFocus("A", [open]);
        elapsed = run(pool, 0.5, { x: 7, z: 0 }, elapsed);
        expect(pool.focusState().entryRooms).toEqual([]);
        // Walking towards it: an entry.
        const dt = 1 / 60;
        let x = 7;
        for (let frame = 0; frame < 12; frame += 1) {
            x += 3 * dt;
            elapsed += dt;
            pool.setFocus("A", [open]);
            pool.update(dt, { x, z: 0 }, elapsed);
        }
        expect(pool.focusState()).toMatchObject({ entryRooms: ["B"], entryKeys: ["b-main"] });
        // Stopping in front of the open door keeps it …
        pool.setFocus("A", [open]);
        elapsed = run(pool, 1, { x, z: 0 }, elapsed);
        expect(pool.focusState().entryRooms).toEqual(["B"]);
        // … a door that closed again does not …
        pool.setFocus("A", [DOOR]);
        elapsed = run(pool, 0.3, { x, z: 0 }, elapsed);
        expect(pool.focusState().entryRooms).toEqual([]);
        // … and neither does walking away from an open one.
        for (let frame = 0; frame < 12; frame += 1) {
            x += 3 * dt;
            elapsed += dt;
            pool.setFocus("A", [open]);
            pool.update(dt, { x, z: 0 }, elapsed);
        }
        expect(pool.focusState().entryRooms).toEqual(["B"]);
        for (let frame = 0; frame < 30; frame += 1) {
            x -= 3 * dt;
            elapsed += dt;
            pool.setFocus("A", [open]);
            pool.update(dt, { x, z: 0 }, elapsed);
        }
        expect(pool.focusState().entryRooms).toEqual([]);
        // Doors farther than entryRadiusM are not entries, whatever the speed.
        expect(LIGHT_POOL_TUNING.entryRadiusM).toBe(7);
        const far = new FixedLightPool(new THREE.Scene(), LOW);
        far.setAnchors(corridorAndRoom());
        let fx = -6;
        let ft = 0;
        for (let frame = 0; frame < 30; frame += 1) {
            fx += 7.2 * dt;
            ft += dt;
            far.setFocus("A", [DOOR]);
            far.update(dt, { x: fx, z: 0 }, ft);
        }
        expect(DOOR.x - fx).toBeGreaterThan(LIGHT_POOL_TUNING.entryRadiusM + 1);
        expect(far.focusState().entryRooms).toEqual([]);
    });

    it("takes one entry per three static slots, the door nearest to where the viewer is heading", () => {
        const anchors = [
            anchor("a1", 0, 0, { roomId: "A" }), anchor("a2", 3, 0, { roomId: "A" }),
            anchor("b1", 6, -6, { roomId: "B" }), anchor("c1", 7, 4, { roomId: "C" }), anchor("d1", 6, 0, { roomId: "D" }),
            anchor("e1", -2, 4, { roomId: "E" }),
        ];
        // D straight ahead, C and B ahead to the sides, E beside and behind the viewer at the end.
        const doors = [
            { roomId: "B", x: 5.5, z: -3.5, open: false }, { roomId: "C", x: 6, z: 2, open: false },
            { roomId: "D", x: 4, z: 0, open: false }, { roomId: "E", x: -1, z: 2, open: false },
        ];
        const heading = (budget) => {
            const pool = new FixedLightPool(new THREE.Scene(), budget);
            pool.setAnchors(anchors);
            const dt = 1 / 60;
            let x = -3.6;
            let t = 0;
            for (let frame = 0; frame < 30; frame += 1) {
                x += 7.2 * dt;
                t += dt;
                pool.setFocus("A", doors);
                pool.update(dt, { x, z: 0 }, t);
            }
            expect(x).toBeCloseTo(0, 6);
            expect(pool.lookAhead().x).toBeGreaterThan(3.5); // ≈ (3.96, 0)
            return pool.focusState();
        };
        // From the look-ahead point: D 0 m, C 2.9 m, B 3.8 m; E is not ahead (cosine < 0.3).
        expect(heading(LOW).entryRooms).toEqual(["D"]);
        expect(heading(HIGH).entryRooms).toEqual(["D", "C"]);
        expect(heading(HIGH).entryKeys).toEqual(["d1", "c1"]);
        expect(LIGHT_POOL_TUNING.entryPerSlots).toBe(3);
    });

    it("keeps a key light until another fixture gives a quarter more light (no flapping)", () => {
        const anchors = [
            anchor("left", -4, 0, { roomId: "R", intensity: 10 }), anchor("mid", 0, 0, { roomId: "R", intensity: 10 }),
            anchor("right", 4, 0, { roomId: "R", intensity: 10 }), anchor("far", 20, 0, { roomId: "R", intensity: 10, range: 30 }),
        ];
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(anchors);
        pool.setFocus("R", []);
        const keys = () => pool.focusState().roomKeys.slice().sort();
        let elapsed = run(pool, 0.6, { x: -2, z: 0 });
        expect(keys()).toEqual(["left", "mid"]);
        // "right" is now nearer than "left", but not by a quarter of the light: the pair stays.
        elapsed = run(pool, 0.6, { x: 0.3, z: 0 }, elapsed);
        expect(keys()).toEqual(["left", "mid"]);
        elapsed = run(pool, 0.6, { x: 1.2, z: 0 }, elapsed);
        expect(keys()).toEqual(["mid", "right"]);
        // … and back only as far on the other side.
        elapsed = run(pool, 0.6, { x: -0.3, z: 0 }, elapsed);
        expect(keys()).toEqual(["mid", "right"]);
        expect(LIGHT_POOL_TUNING.keyHysteresis).toBeGreaterThan(1);
    });

    it("a room without a usable fixture has no key light; without setFocus nothing changes", () => {
        const anchors = [
            anchor("a1", 0, 0, { roomId: "A" }),
            anchor("dead", 12, 0, { roomId: "B", intensity: 0 }),
            anchor("far-console", 30, 0, { roomId: "B", kind: "console", intensity: 0.3, range: 3 }),
        ];
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(anchors);
        run(pool, 0.5);
        expect(pool.focusState()).toMatchObject({ roomId: null, roomKey: null, entryRooms: [] });
        pool.setFocus("B", []);
        run(pool, 0.5, { x: 12, z: 0 }, 0.5);
        expect(pool.focusState()).toMatchObject({ roomId: "B", roomKey: null });
        expect(pool.getKeyAnchorIds()).toEqual([]);
    });

    it("key lights respect the room filter and setFocus copies its arguments without allocating per frame", () => {
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        pool.setAnchors(corridorAndRoom());
        pool.setRoomFilter(new Set(["A"])); // room B is neither visible nor next door
        const entries = [{ ...DOOR }];
        const dt = 1 / 60;
        let x = 4;
        let t = 0;
        for (let frame = 0; frame < 30; frame += 1) {
            x += 7.2 * dt;
            t += dt;
            pool.setFocus("A", entries, 1);
            pool.update(dt, { x, z: 0 }, t);
        }
        expect(pool.focusState()).toMatchObject({ entryRooms: ["B"], entryKeys: [null] });
        expect(pool.getAssignedRoomIds().every((id) => id === "A")).toBe(true);
        // The caller's record is reused: changing it later does not change the pool until the next call.
        entries[0].roomId = "X";
        pool.update(dt, { x: x + 7.2 * dt, z: 0 }, t + dt);
        expect(pool.focusState().entryRooms).toEqual(["B"]);
        // More entries than the pool keeps are ignored, not an error.
        pool.setFocus("A", Array.from({ length: 20 }, (_, index) => ({ roomId: `r${index}`, x: 40 + index, z: 0, open: true })));
        pool.setFocus(null, null);
        pool.update(dt, { x, z: 0 }, t + 2 * dt);
        expect(pool.focusState().roomId).toBeNull();
    });
});

describe("slots move without wasted fades (REN-1, second pass)", () => {
    const fadeOf = (pool, id) => {
        const index = pool.getAssignedAnchorIds().indexOf(id);
        return index < 0 ? null : pool.getSlotFades()[index];
    };

    it("a slot whose room left the room filter fades out in keyFadeOutS, not in one frame and not in fadeS", () => {
        const anchors = [anchor("a1", 0, 0, { roomId: "A" }), anchor("b1", 5, 0, { roomId: "B" })];
        const pool = new FixedLightPool(new THREE.Scene(), DEFAULT_LIGHT_BUDGETS.low);
        const filter = new Set(["A", "B"]);
        pool.setRoomFilter(filter);
        pool.setAnchors([anchors[0], anchors[1], anchor("c1", 6, 0, { roomId: "C" }), anchor("c2", 7, 0, { roomId: "C" }), anchor("c3", 8, 0, { roomId: "C" })]);
        let elapsed = run(pool, 1.01, { x: 0, z: 0 });
        expect(fadeOf(pool, "a1")).toBe(1);
        filter.delete("A");
        filter.add("C");
        const dt = 1 / 60;
        elapsed += dt;
        pool.update(dt, { x: 0, z: 0 }, elapsed);
        const first = fadeOf(pool, "a1");
        expect(first).toBeGreaterThan(0.5); // not gone in one frame
        expect(first).toBeLessThan(1 - dt / LIGHT_POOL_TUNING.fadeS); // faster than an ordinary fade
        elapsed = run(pool, LIGHT_POOL_TUNING.keyFadeOutS + dt, { x: 0, z: 0 }, elapsed);
        expect(pool.getAssignedAnchorIds()).not.toContain("a1");
    });

    it("assigns at once when the room filter grows (a door opened), not at the next 4 Hz tick", () => {
        const pool = new FixedLightPool(new THREE.Scene(), DEFAULT_LIGHT_BUDGETS.low);
        const filter = new Set(["A"]);
        pool.setRoomFilter(filter);
        pool.setAnchors([anchor("a1", 0, 0, { roomId: "A" }), anchor("b1", 2, 0, { roomId: "B" })]);
        let elapsed = run(pool, 1.01, { x: 0, z: 0 });
        expect(pool.getAssignedAnchorIds().filter(Boolean)).toEqual(["a1"]);
        filter.add("B");
        elapsed += 1 / 60;
        pool.update(1 / 60, { x: 0, z: 0 }, elapsed);
        // A free slot: the anchor is in it in the very same update.
        expect(pool.getAssignedAnchorIds()).toContain("b1");
    });

    it("a move that is already fading out goes on to the better anchor when the selection changes", () => {
        // Low: slots on n1, n2 and "far"; "new" (better than "far") appears, "far" starts to fade
        // out; then n2 switches off, which makes "far" one of the best three again.
        const anchors = [
            anchor("n1", 0, 0), anchor("n2", 1, 0), anchor("far", 9, 0),
            anchor("new", 4, 0, { intensity: 0 }),
        ];
        const pool = new FixedLightPool(new THREE.Scene(), DEFAULT_LIGHT_BUDGETS.low);
        const filter = new Set(["room-0"]);
        pool.setRoomFilter(filter);
        pool.setAnchors(anchors);
        const dt = 1 / 60;
        let elapsed = run(pool, 1.01, { x: 0, z: 0 });
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["far", "n1", "n2"]);
        const slotIndex = pool.getAssignedAnchorIds().indexOf("far");
        anchors[3].intensity = 2;
        // Until the slot of "far" is half way out (assignment tick, then the fade).
        for (let frame = 0; frame < 60 && fadeOf(pool, "far") > 0.6; frame += 1) {
            elapsed += dt;
            pool.update(dt, { x: 0, z: 0 }, elapsed);
        }
        const half = fadeOf(pool, "far");
        expect(half).toBeGreaterThan(0.3);
        expect(half).toBeLessThanOrEqual(0.6);
        // n2 switches off and the assignment runs at once (the room filter changed):
        // the best three are now n1, new and far.
        anchors[1].intensity = 0;
        filter.add("elsewhere");
        let previous = half;
        let switchedAt = null;
        for (let frame = 0; frame < 12 && switchedAt === null; frame += 1) {
            elapsed += dt;
            pool.update(dt, { x: 0, z: 0 }, elapsed);
            if (pool.getAssignedAnchorIds()[slotIndex] === "new") {
                switchedAt = frame;
            } else {
                // The slot keeps fading out: no turn back to full on "far" first.
                expect(pool.getAssignedAnchorIds()[slotIndex]).toBe("far");
                expect(pool.getSlotFades()[slotIndex]).toBeLessThan(previous);
                previous = pool.getSlotFades()[slotIndex];
            }
        }
        expect(switchedAt).not.toBeNull();
        // "far" is lit again by the slot n2 gave up.
        elapsed = run(pool, 1, { x: 0, z: 0 }, elapsed);
        expect(pool.getAssignedAnchorIds().sort()).toEqual(["far", "n1", "new"]);
        expect(pool.staticLights.filter((light) => light.intensity === 2)).toHaveLength(3);
    });
});

// REN-1, second pass: "now and then the screen blinks to black, as if all lights went out at
// once". A faulty fixture drops to zero for 83–250 ms. Where it was the only lit fixture (small
// rooms, dark sectors, three slots on low) the whole picture went black with it.
describe("a faulty fixture never takes the whole picture with it (REN-1)", () => {
    const KEEP = LIGHT_POOL_TUNING.flickerKeepShare;
    /** Light the lit slots give at the viewer (0, 0): Σ intensity / distance², as the pool estimates it. */
    function lightAt(pool, anchors) {
        const ids = pool.getAssignedAnchorIds();
        let total = 0;
        pool.staticLights.forEach((light, index) => {
            const item = anchors.find((entry) => entry.id === ids[index]);
            if (!item) return;
            const d2 = item.x * item.x + item.z * item.z + (item.y - LIGHT_POOL_TUNING.viewerEyeM) ** 2;
            total += light.intensity / Math.max(d2, LIGHT_POOL_TUNING.keyNearM ** 2);
        });
        return total;
    }
    /** A pool whose faulty fixtures are fully out (factor 0) or fully on (factor 1) on demand. */
    function poolWith(anchors, budget = LOW) {
        const state = { factor: 1 };
        const pool = new FixedLightPool(new THREE.Scene(), budget, { flickerFactor: (kind) => (kind === "none" ? 1 : state.factor) });
        pool.setAnchors(anchors);
        return { pool, state };
    }

    it("the only fixture of a room dips to flickerKeepShare of its light, not to zero", () => {
        const anchors = [anchor("f", 2, 0, { flicker: "faulty", intensity: 10 })];
        const { pool, state } = poolWith(anchors);
        let elapsed = run(pool, 1);
        expect(pool.staticLights[0].intensity).toBeCloseTo(10);
        expect(pool.flickerFloor).toBeCloseTo(KEEP);
        state.factor = 0; // the outage of the pattern
        elapsed = run(pool, 0.3, { x: 0, z: 0 }, elapsed);
        expect(pool.staticLights[0].intensity).toBeCloseTo(10 * KEEP);
        state.factor = 0.5;
        run(pool, 1 / 60, { x: 0, z: 0 }, elapsed);
        expect(pool.staticLights[0].intensity).toBeCloseTo(10 * (KEEP + (1 - KEEP) * 0.5));
        expect(pool.stats().flickerFloor).toBeCloseTo(KEEP);
        expect(KEEP).toBeGreaterThanOrEqual(0.7);
    });

    it("two faulty fixtures that are the only light keep that share together, even when both are out", () => {
        const anchors = [anchor("f1", 2, 0, { flicker: "faulty", intensity: 10 }), anchor("f2", -3, 0, { flicker: "faulty", intensity: 10 })];
        const { pool, state } = poolWith(anchors);
        let elapsed = run(pool, 1);
        const full = lightAt(pool, anchors);
        state.factor = 0;
        run(pool, 0.3, { x: 0, z: 0 }, elapsed);
        expect(lightAt(pool, anchors) / full).toBeCloseTo(KEEP, 2);
    });

    it("among steady fixtures a faulty one still goes fully dark (the flicker stays local)", () => {
        // The faulty fixture gives less than 1 − keep of the light at the viewer.
        const anchors = [
            anchor("s1", 1, 0, { intensity: 10 }), anchor("s2", -1, 0, { intensity: 10 }),
            anchor("f", 6, 0, { flicker: "faulty", intensity: 10 }),
        ];
        const { pool, state } = poolWith(anchors);
        let elapsed = run(pool, 1);
        const full = lightAt(pool, anchors);
        expect(pool.flickerFloor).toBe(0);
        state.factor = 0;
        run(pool, 0.3, { x: 0, z: 0 }, elapsed);
        const faulty = pool.staticLights[pool.getAssignedAnchorIds().indexOf("f")];
        expect(faulty.intensity).toBe(0);
        expect(lightAt(pool, anchors) / full).toBeGreaterThan(KEEP);
    });

    it("in between the floor is just high enough to keep the share: never below it for any mix", () => {
        for (const [steadyPower, faultyX] of [[10, 1.5], [4, 1.5], [10, 3], [1, 2], [20, 5]]) {
            const anchors = [
                anchor("s", -2, 0, { intensity: steadyPower }),
                anchor("f", faultyX, 0, { flicker: "faulty", intensity: 10 }),
            ];
            const { pool, state } = poolWith(anchors);
            let elapsed = run(pool, 1);
            const full = lightAt(pool, anchors);
            state.factor = 0;
            run(pool, 0.5, { x: 0, z: 0 }, elapsed);
            const kept = lightAt(pool, anchors) / full;
            expect(kept, `steady ${steadyPower}, faulty at ${faultyX} m`).toBeGreaterThanOrEqual(KEEP - 0.01);
            // … and no shallower than needed: either full depth or exactly the share.
            if (pool.flickerFloor > 0) expect(kept).toBeCloseTo(KEEP, 2);
        }
    });

    it("slow patterns (pulse, alarm) keep their designed depth; a steady fixture out of range does not count", () => {
        const pulse = [anchor("p", 2, 0, { flicker: "pulse", intensity: 10 })];
        const a = poolWith(pulse);
        let elapsed = run(a.pool, 1);
        a.state.factor = 0.25;
        run(a.pool, 0.1, { x: 0, z: 0 }, elapsed);
        expect(a.pool.staticLights[0].intensity).toBeCloseTo(2.5);
        expect(a.pool.flickerFloor).toBe(0);
        // A steady fixture 20 m away with a range of 8 m gives the viewer nothing.
        const anchors = [anchor("f", 2, 0, { flicker: "faulty", intensity: 10 }), anchor("s-far", 20, 0, { intensity: 50, range: 8 })];
        const b = poolWith(anchors);
        elapsed = run(b.pool, 1);
        expect(b.pool.flickerFloor).toBeCloseTo(KEEP);
    });

    it("rises fast and falls slowly: it is there before the next outage on the way into a faulty room", () => {
        expect(LIGHT_POOL_TUNING.flickerFloorRateUp).toBeGreaterThan(LIGHT_POOL_TUNING.flickerFloorRateDown * 4);
        // A strong steady fixture near x = 0, a faulty one at x = 12, each out of the other's reach.
        const anchors = [anchor("s", 0, 0, { intensity: 40, range: 7 }), anchor("f", 12, 0, { flicker: "faulty", intensity: 10, range: 7 })];
        const { pool, state } = poolWith(anchors);
        let elapsed = run(pool, 1, { x: 5, z: 0 });
        expect(pool.flickerFloor).toBe(0);
        // Running at 7.2 m/s into the reach of the faulty one only.
        const dt = 1 / 60;
        let x = 5;
        while (x < 9) {
            x += 7.2 * dt;
            elapsed += dt;
            pool.update(dt, { x, z: 0 }, elapsed);
        }
        // 0.1 s after the steady fixture fell out of reach (x = 7) the floor is nearly up.
        expect(pool.flickerFloor).toBeGreaterThan(KEEP * 0.9);
        state.factor = 0;
        pool.update(dt, { x, z: 0 }, elapsed + dt);
        expect(pool.staticLights[pool.getAssignedAnchorIds().indexOf("f")].intensity).toBeGreaterThan(10 * KEEP * 0.9);
    });

    it("a steady fixture of another room than the viewer's counts only a third (it lights its own room)", () => {
        // In a doorway: the steady lamp of the room behind, the faulty one of the room ahead.
        const anchors = [anchor("behind", -2, 0, { roomId: "A", intensity: 10 }), anchor("ahead", 2, 0, { roomId: "B", flicker: "faulty", intensity: 10 })];
        const plain = poolWith(anchors);
        run(plain.pool, 1);
        // Without a focus both count alike: share 0.5 → floor 1 − 0.28 / 0.5.
        expect(plain.pool.flickerFloor).toBeCloseTo(1 - (1 - KEEP) / 0.5, 5);
        const focused = poolWith(anchors);
        focused.pool.setFocus("B", []);
        run(focused.pool, 1);
        const share = 1 / (1 + LIGHT_POOL_TUNING.otherRoomShare);
        expect(focused.pool.flickerFloor).toBeCloseTo(1 - (1 - KEEP) / share, 5);
        expect(focused.pool.flickerFloor).toBeGreaterThan(plain.pool.flickerFloor);
    });

    it("the floor follows the viewer smoothly (no step when a steady light comes into reach)", () => {
        const anchors = [anchor("f", 0, 0, { flicker: "faulty", intensity: 10 }), anchor("s", 12, 0, { intensity: 40, range: 9 })];
        const { pool } = poolWith(anchors);
        let elapsed = run(pool, 1, { x: 0, z: 0 });
        expect(pool.flickerFloor).toBeCloseTo(KEEP);
        // One step to a place where the steady fixture dominates: the floor moves, but not at once.
        elapsed += 1 / 60;
        pool.update(1 / 60, { x: 2, z: 0 }, elapsed);
        pool.update(1 / 60, { x: 4, z: 0 }, elapsed + 1 / 60);
        pool.update(1 / 60, { x: 6, z: 0 }, elapsed + 2 / 60);
        const during = pool.flickerFloor;
        expect(during).toBeLessThan(KEEP);
        expect(during).toBeGreaterThan(0.3);
        run(pool, 1.5, { x: 10, z: 0 }, elapsed + 2 / 60);
        expect(pool.flickerFloor).toBeLessThan(0.02);
    });
});

describe("transient lights", () => {
    const MUZZLE = { color: 0xffcc66, intensity: 12, range: 5, priority: 3, life: 0.06 };
    const PROJECTILE = { color: 0x66ccff, intensity: 4, range: 3, priority: 1 };
    const TELEPORT = { color: 0x48aaff, intensity: 14, range: 8, priority: 2, life: 0.35 };

    it("slot 0 only takes priority 3", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH); // 2 transient slots
        const first = makeObject(scene, 1, 1, 0);
        const second = makeObject(scene, 2, 1, 0);
        const firstHandle = pool.attachTransient(first, PROJECTILE);
        const secondHandle = pool.attachTransient(second, PROJECTILE);
        expect(firstHandle).toBeGreaterThan(0);
        expect(secondHandle).toBeGreaterThan(0); // bound, but waiting: slot 0 stays reserved
        expect(pool.isTransientLit(firstHandle)).toBe(true);
        expect(pool.isTransientLit(secondHandle)).toBe(false);
        expect(pool.transientLights[0].intensity).toBe(0);
        expect(pool.transientLights[1].intensity).toBeCloseTo(4);
        const muzzle = makeObject(scene, 0, 1, 0);
        expect(pool.attachTransient(muzzle, MUZZLE)).toBeGreaterThan(0);
        expect(pool.transientLights[0].intensity).toBeCloseTo(12);
        expect(pool.stats().activeTransient).toBe(2);
    });

    it("low budget (1 transient slot) only lights priority 3", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, LOW);
        const teleport = pool.attachTransient(makeObject(scene), TELEPORT);
        const muzzle = pool.attachTransient(makeObject(scene), MUZZLE);
        expect(pool.isTransientLit(teleport)).toBe(false);
        expect(pool.isTransientLit(muzzle)).toBe(true);
        expect(pool.stats().activeTransient).toBe(1);
    });

    it("takes over by priority, then by distance", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, { ...HIGH, pointTransient: 3 });
        pool.update(0, { x: 0, z: 0 }, 0);
        const far = makeObject(scene, 10, 1, 0);
        const near = makeObject(scene, 3, 1, 0);
        expect(pool.isTransientLit(pool.attachTransient(far, PROJECTILE))).toBe(true);
        expect(pool.isTransientLit(pool.attachTransient(near, PROJECTILE))).toBe(true);
        // full (slot 0 reserved): same priority, farther than the farthest → waits unlit
        expect(pool.isTransientLit(pool.attachTransient(makeObject(scene, 12, 1, 0), PROJECTILE))).toBe(false);
        // same priority, closer than the farthest → replaces the farthest
        const closer = makeObject(scene, 1, 1, 0);
        expect(pool.isTransientLit(pool.attachTransient(closer, PROJECTILE))).toBe(true);
        pool.update(1 / 60, { x: 0, z: 0 }, 0.02);
        expect(pool.stats().activeTransient).toBe(2);
        const positions = pool.transientLights.slice(1).map((light) => light.position.x).sort((a, b) => a - b);
        expect(positions).toEqual([1, 3]);
        // higher priority replaces the lowest priority even if farther away
        const teleport = makeObject(scene, 20, 1, 0);
        expect(pool.isTransientLit(pool.attachTransient(teleport, TELEPORT))).toBe(true);
        // lower priority than everything left → waits unlit
        const projectile = makeObject(scene, 0.5, 1, 0);
        pool.attachTransient(makeObject(scene, 25, 1, 0), TELEPORT);
        expect(pool.isTransientLit(pool.attachTransient(projectile, PROJECTILE))).toBe(false);
    });

    it("priority 3 prefers slot 0 and may take other slots when slot 0 is busy", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const muzzle = makeObject(scene);
        const barrel = makeObject(scene, 5, 1, 0);
        pool.attachTransient(muzzle, { ...MUZZLE, life: undefined });
        expect(pool.transientLights[0].intensity).toBeCloseTo(12);
        expect(pool.attachTransient(barrel, { color: 0xff5a24, intensity: 22, range: 13, priority: 3, life: 1.2 }))
            .toBeGreaterThan(0);
        expect(pool.transientLights[1].intensity).toBeCloseTo(22);
    });

    it("follows the object's world position every frame", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const parent = makeObject(scene, 10, 0, 0);
        const child = new THREE.Object3D();
        child.position.set(0, 2, 1);
        parent.add(child);
        pool.attachTransient(child, PROJECTILE);
        pool.update(1 / 60, { x: 0, z: 0 }, 0.016);
        expect(pool.transientLights[1].position.toArray()).toEqual([10, 2, 1]);
        parent.position.x = 12;
        pool.update(1 / 60, { x: 0, z: 0 }, 0.033);
        expect(pool.transientLights[1].position.x).toBeCloseTo(12);
    });

    it("detaches automatically when the object leaves the scene, hides or its life ends", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, { ...HIGH, pointTransient: 4 });
        const removed = makeObject(scene, 1, 1, 0);
        const hidden = makeObject(scene, 2, 1, 0);
        const detachedGroup = makeObject(scene, 3, 1, 0);
        const nested = new THREE.Object3D();
        detachedGroup.add(nested);
        pool.attachTransient(removed, PROJECTILE);
        pool.attachTransient(hidden, PROJECTILE);
        pool.attachTransient(nested, PROJECTILE);
        const flash = pool.attachTransient(makeObject(scene), MUZZLE);
        expect(flash).toBeGreaterThan(0);
        expect(pool.stats().activeTransient).toBe(4);
        scene.remove(removed);
        hidden.visible = false;
        scene.remove(detachedGroup); // nested.parent is not null, but it left the scene
        pool.update(1 / 60, { x: 0, z: 0 }, 0.016);
        expect(pool.stats().activeTransient).toBe(1);
        run(pool, 0.1);
        expect(pool.stats().activeTransient).toBe(0);
        pool.transientLights.forEach((light) => expect(light.intensity).toBe(0));
    });

    it("detach releases the slot; re-attach restarts the same slot", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const muzzle = makeObject(scene);
        const first = pool.attachTransient(muzzle, MUZZLE);
        run(pool, 0.03);
        const second = pool.attachTransient(muzzle, MUZZLE);
        expect(second).not.toBe(first);
        expect(pool.transientLights[0].intensity).toBeCloseTo(12);
        expect(pool.stats().activeTransient).toBe(1);
        pool.detach(muzzle);
        expect(pool.stats().activeTransient).toBe(0);
        expect(pool.transientLights[0].intensity).toBe(0);
        expect(() => pool.detach(new THREE.Object3D())).not.toThrow();
    });

    it("stationary flashes decay and expire", () => {
        const pool = new FixedLightPool(new THREE.Scene(), HIGH);
        const handle = pool.attachTransientAt({ x: 3, y: 1, z: -2 },
            { color: 0xff5a24, intensity: 22, range: 13, priority: 3, life: 1.2 });
        expect(handle).toBeGreaterThan(0);
        expect(pool.transientLights[0].position.toArray()).toEqual([3, 1, -2]);
        run(pool, 0.6);
        const half = pool.transientLights[0].intensity;
        expect(half).toBeGreaterThan(0);
        expect(half).toBeLessThan(22 * 0.5);
        run(pool, 0.7);
        expect(pool.transientLights[0].intensity).toBe(0);
        expect(pool.stats().activeTransient).toBe(0);
    });

    it("updateTransient patches live handles and ignores stale ones", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const object = makeObject(scene);
        const handle = pool.attachTransient(object, PROJECTILE);
        expect(pool.updateTransient(handle, { intensity: 8, color: 0x00ff00, range: 4 })).toBe(true);
        pool.update(1 / 60, { x: 0, z: 0 }, 0.016);
        expect(pool.transientLights[1].intensity).toBeCloseTo(8);
        expect(pool.transientLights[1].color.getHex()).toBe(0x00ff00);
        expect(pool.transientLights[1].distance).toBe(4);
        pool.detach(object);
        expect(pool.updateTransient(handle, { intensity: 1 })).toBe(false);
        expect(pool.updateTransient(-1, { intensity: 1 })).toBe(false);
    });
});

describe("transient bindings (A1)", () => {
    const MUZZLE_IDLE = { color: 0xffcc66, intensity: 0, range: 5, priority: 3 };
    const PROJECTILE = { color: 0x66ccff, intensity: 4, range: 3, priority: 1 };
    const PICKUP = { color: 0x44ff88, intensity: 3.5, range: 5, priority: 0 };
    const BARREL = { color: 0xff5a24, intensity: 22, range: 13, priority: 2 };

    it("a pooled object keeps its binding off-scene and lights up again when it returns", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const mesh = new THREE.Object3D(); // created off-scene, like a pooled projectile
        const handle = pool.attachTransient(mesh, PROJECTILE);
        expect(handle).toBeGreaterThan(0);
        expect(pool.isTransientLit(handle)).toBe(false);
        scene.add(mesh);
        mesh.position.set(3, 1, 0);
        pool.update(1 / 60, { x: 0, z: 0 }, 0.016);
        expect(pool.isTransientLit(handle)).toBe(true);
        expect(pool.transientLights[1].position.x).toBe(3);
        expect(pool.transientLights[1].intensity).toBeCloseTo(4);
        mesh.removeFromParent(); // back to the projectile pool
        pool.update(1 / 60, { x: 0, z: 0 }, 0.033);
        expect(pool.stats()).toMatchObject({ activeTransient: 0, transientBindings: 1 });
        scene.add(mesh); // fired again
        pool.update(1 / 60, { x: 0, z: 0 }, 0.05);
        expect(pool.isTransientLit(handle)).toBe(true);
        expect(pool.updateTransient(handle, { intensity: 5 })).toBe(true);
    });

    it("an idle binding (intensity 0) holds no slot until updateTransient raises it", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, LOW); // 1 transient slot, priority 3 only
        const muzzle = makeObject(scene, 0, 1, 0);
        const handle = pool.attachTransient(muzzle, MUZZLE_IDLE);
        expect(pool.isTransientLit(handle)).toBe(false);
        const flash = pool.attachTransientAt({ x: 6, y: 1, z: 0 }, { ...BARREL, priority: 3, life: 1.2 });
        expect(pool.isTransientLit(flash)).toBe(true); // the idle muzzle does not block slot 0
        pool.update(1 / 60, { x: 0, z: 0 }, 0.016);
        expect(pool.updateTransient(handle, { intensity: 12 })).toBe(true);
        // same priority, closer to the viewer: the shot takes the slot back immediately
        expect(pool.isTransientLit(handle)).toBe(true);
        expect(pool.isTransientLit(flash)).toBe(false);
        expect(pool.transientLights[0].intensity).toBeCloseTo(12);
        expect(pool.transientLights[0].color.getHex()).toBe(0xffcc66);
        pool.updateTransient(handle, { intensity: 0 });
        pool.update(1 / 60, { x: 0, z: 0 }, 0.033);
        // the muzzle went idle: the flash (still within its life) takes the slot again
        expect(pool.isTransientLit(handle)).toBe(false);
        expect(pool.isTransientLit(flash)).toBe(true);
    });

    it("waiting bindings take a freed slot best first; equal priorities swap only with hysteresis", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH); // slot 1 is the only non-muzzle slot
        const farPickup = makeObject(scene, 9, 1, 0);
        const nearPickup = makeObject(scene, 4, 1, 0);
        const far = pool.attachTransient(farPickup, PICKUP);
        expect(pool.isTransientLit(far)).toBe(true);
        // explicit attach of a closer equal-priority request takes the slot
        const near = pool.attachTransient(nearPickup, PICKUP);
        expect(pool.isTransientLit(near)).toBe(true);
        expect(pool.isTransientLit(far)).toBe(false);
        // Halfway between the two (2.5 m each): no swap, nothing flickers.
        run(pool, 1, { x: 6.5, z: 0 });
        expect(pool.isTransientLit(near)).toBe(true);
        expect(pool.stats().transientTakeovers).toBe(0);
        // PERF-3: the viewer walks to the far pickup (0 m vs 5 m: ≤ 70 % and ≥ 3 m closer).
        run(pool, 1, { x: 9, z: 0 });
        expect(pool.isTransientLit(far)).toBe(true);
        expect(pool.isTransientLit(near)).toBe(false);
        expect(pool.stats().transientTakeovers).toBe(1);
        // Back to the middle: the swap does not reverse (no ping-pong).
        run(pool, 2, { x: 6.5, z: 0 });
        expect(pool.isTransientLit(far)).toBe(true);
        expect(pool.stats().transientTakeovers).toBe(1);
        // a projectile (higher priority) takes the slot, both pickups wait
        const projectile = makeObject(scene, 2, 1, 0);
        const shot = pool.attachTransient(projectile, PROJECTILE);
        expect(pool.isTransientLit(shot)).toBe(true);
        expect(pool.isTransientLit(far)).toBe(false);
        // the projectile hits a wall: the nearest waiting pickup (to the viewer at x = 9) relights
        projectile.removeFromParent();
        pool.update(1 / 60, { x: 9, z: 0 }, 2);
        expect(pool.isTransientLit(far)).toBe(true);
        expect(pool.isTransientLit(near)).toBe(false);
        expect(pool.transientLights[1].position.x).toBe(9);
    });

    // PERF-3: room culling hides the room group, not the pickup's light point.
    it("a binding whose ancestor is hidden is not live and frees its slot", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const room = new THREE.Group();
        scene.add(room);
        const pickupRoot = new THREE.Group();
        room.add(pickupRoot);
        const lightPoint = new THREE.Object3D();
        lightPoint.position.set(3, 1, 0);
        pickupRoot.add(lightPoint);
        const handle = pool.attachTransient(lightPoint, PICKUP);
        expect(pool.isTransientLit(handle)).toBe(true);
        room.visible = false; // the room is culled
        pool.update(1 / 60, { x: 0, z: 0 }, 0.016);
        expect(pool.isTransientLit(handle)).toBe(false);
        expect(pool.stats().activeTransient).toBe(0);
        // A visible pickup nearby gets the slot instead.
        const visible = pool.attachTransient(makeObject(scene, 1.6, 1, 0), PICKUP);
        expect(pool.isTransientLit(visible)).toBe(true);
        room.visible = true;
        run(pool, 1, { x: 0, z: 0 });
        expect(pool.isTransientLit(visible)).toBe(true); // 1.6 m vs 3 m: no takeover
        expect(isVisibleChain(lightPoint, scene)).toBe(true);
        room.visible = false;
        expect(isVisibleChain(lightPoint, scene)).toBe(false);
        expect(isVisibleChain(new THREE.Object3D(), scene)).toBe(false); // detached
    });

    it("ignores bindings beyond range + margin from the camera (PERF-3)", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const distant = pool.attachTransient(makeObject(scene, 40, 1, 0), PICKUP); // range 5 + 8 < 40
        pool.update(1 / 60, { x: 0, z: 0 }, 0.016);
        expect(pool.isTransientLit(distant)).toBe(false);
        expect(pool.stats().activeTransient).toBe(0);
        run(pool, 1, { x: 30, z: 0 }); // 10 m away: within 5 + 8
        expect(pool.isTransientLit(distant)).toBe(true);
        run(pool, 1, { x: 21, z: 0 }); // 19 m > range 5 + release margin 12: released
        expect(pool.isTransientLit(distant)).toBe(false);
    });

    it("a waiting binding of higher priority takes a lower priority slot on its own", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const pickup = pool.attachTransient(makeObject(scene, 2, 1, 0), PICKUP);
        const barrelFlash = new THREE.Object3D();
        barrelFlash.position.set(8, 1, 0);
        const barrel = pool.attachTransient(barrelFlash, BARREL); // not in the scene yet
        expect(pool.isTransientLit(barrel)).toBe(false);
        scene.add(barrelFlash);
        pool.update(1 / 60, { x: 0, z: 0 }, 0.016);
        expect(pool.isTransientLit(barrel)).toBe(true);
        expect(pool.isTransientLit(pickup)).toBe(false);
        // the explosion fades out (updateTransient to 0): the pickup gets its light back
        pool.updateTransient(barrel, { intensity: 0 });
        pool.update(1 / 60, { x: 0, z: 0 }, 0.033);
        expect(pool.isTransientLit(pickup)).toBe(true);
        expect(pool.stats().transientBindings).toBe(2);
    });

    it("life ends the binding and its handle; recycled records are reused", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const flash = makeObject(scene, 3, 1, 0);
        const handle = pool.attachTransient(flash, { color: 0x48aaff, intensity: 14, range: 8, priority: 2, life: 0.35 });
        expect(pool.isTransientLit(handle)).toBe(true);
        run(pool, 0.4);
        expect(pool.stats()).toMatchObject({ activeTransient: 0, transientBindings: 0 });
        expect(pool.updateTransient(handle, { intensity: 1 })).toBe(false);
        expect(() => pool.detach(flash)).not.toThrow();
        const recycled = pool._bindingPool.length;
        expect(recycled).toBe(1);
        pool.attachTransient(makeObject(scene), PROJECTILE);
        expect(pool._bindingPool.length).toBe(recycled - 1);
    });

    it("keeps at most maxBindings: evicts the oldest unlit off-scene binding, else refuses", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const max = LIGHT_POOL_TUNING.maxBindings;
        const offScene = [];
        for (let index = 0; index < max; index += 1) {
            const object = new THREE.Object3D();
            offScene.push(object);
            expect(pool.attachTransient(object, PROJECTILE)).toBeGreaterThan(0);
        }
        expect(pool.stats().transientBindings).toBe(max);
        expect(pool.attachTransient(makeObject(scene), PROJECTILE)).toBeGreaterThan(0);
        expect(pool.stats().transientBindings).toBe(max);
        offScene.forEach((object) => pool.detach(object));
        const live = Array.from({ length: max }, (_, index) => makeObject(scene, index, 1, 0));
        live.forEach((object) => pool.attachTransient(object, PICKUP));
        expect(pool.attachTransient(makeObject(scene), PICKUP)).toBe(-1);
    });

    it("never changes the scene light set while bindings come and go", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, LOW);
        const before = countSceneLights(scene, {});
        const objects = Array.from({ length: 12 }, (_, index) => makeObject(scene, index, 1, 0));
        objects.forEach((object, index) => pool.attachTransient(object, index % 2 ? PROJECTILE : MUZZLE_IDLE));
        run(pool, 0.5);
        objects.slice(0, 6).forEach((object) => object.removeFromParent());
        pool.attachTransientAt({ x: 1, y: 1, z: 1 }, { ...BARREL, priority: 3, life: 0.2 });
        run(pool, 0.5);
        objects.forEach((object) => pool.detach(object));
        run(pool, 0.2);
        expect(countSceneLights(scene, {})).toEqual(before);
        expect(before).toMatchObject({ point: 4, spot: 1, ambient: 1, hemisphere: 1, shadowCasting: 0, invisible: 0 });
    });

    it("dispose also removes a spot that stream D re-parented to the camera", () => {
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera();
        scene.add(camera);
        const pool = new FixedLightPool(scene, HIGH);
        const spot = pool.getSpot(0);
        camera.add(spot);
        camera.add(spot.target);
        pool.dispose();
        expect(countLights(scene).total).toBe(0);
        expect(camera.children).toHaveLength(0);
    });
});

describe("flashlight spot (stream D, getSpot(0))", () => {
    it("is ready before D touches it: dark, in the scene, target in the scene, shadow per budget", () => {
        const scene = new THREE.Scene();
        const high = new FixedLightPool(scene, HIGH);
        const spot = high.getSpot(0);
        expect(spot.isSpotLight).toBe(true);
        expect(spot.intensity).toBe(0);
        expect(spot.visible).toBe(true);
        expect(spot.parent).toBe(scene);
        expect(spot.target.parent).toBe(scene);
        expect(spot.target.position.toArray()).toEqual([0, 0, -1]);
        expect(spot.castShadow).toBe(true);
        expect(spot.shadow.mapSize.x).toBe(HIGH.shadowMapSize);
        expect(spot.shadow.camera.far).toBe(LIGHT_POOL_TUNING.spotShadowFar);
        expect(high.getSpot(1)).toBeNull();
        const low = new FixedLightPool(new THREE.Scene(), LOW);
        expect(low.getSpot(0).castShadow).toBe(false);
    });
});

describe("budgets from config/render-budget.js", () => {
    it("DEFAULT_LIGHT_BUDGETS are RENDER_BUDGET.lights with the shadow map size", () => {
        expect(DEFAULT_LIGHT_BUDGETS.high).toEqual({ ...RENDER_BUDGET.lights.high, shadowMapSize: 1024 });
        expect(DEFAULT_LIGHT_BUDGETS.low).toEqual({ ...RENDER_BUDGET.lights.low, shadowMapSize: 0 });
        expect(DEFAULT_LIGHT_BUDGETS.integrated).toEqual({
            ...RENDER_BUDGET.tierOverrides.integrated.lights,
            shadowMapSize: RENDER_BUDGET.tierOverrides.integrated.shadowMapSize,
        });
    });
});

describe("ambient and hemisphere", () => {
    it("are owned by the pool and changed only through uniforms", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH, {
            ambient: { color: 0xc7d7dd, intensity: 1.55 },
            hemisphere: { sky: 0xc9ecff, ground: 0x343e45, intensity: 1.3 },
        });
        expect(pool.ambient.intensity).toBeCloseTo(1.55);
        expect(pool.hemisphere.groundColor.getHex()).toBe(0x343e45);
        pool.setAnchors([], { ambient: { color: 0x101010, intensity: 0.2 }, hemisphere: { sky: 0x202020, ground: 0x010101, intensity: 0 } });
        expect(pool.ambient.color.getHex()).toBe(0x101010);
        expect(pool.ambient.intensity).toBeCloseTo(0.2);
        expect(pool.hemisphere.intensity).toBe(0);
        expect(pool.hemisphere.visible).toBe(true);
        pool.setAmbient(undefined, -3);
        expect(pool.ambient.intensity).toBe(0);
        expect(countLights(scene).ambient).toBe(1);
        expect(countLights(scene).hemisphere).toBe(1);
    });
});

describe("pure helpers", () => {
    it("countSceneLights counts lights by type, including invisible ones", () => {
        const scene = new THREE.Scene();
        const pool = new FixedLightPool(scene, HIGH);
        const stray = new THREE.PointLight();
        stray.visible = false;
        scene.add(stray);
        const counts = countSceneLights(scene);
        expect(counts).toMatchObject({
            point: HIGH.pointStatic + HIGH.pointTransient + 1,
            spot: 1,
            ambient: 1,
            hemisphere: 1,
            directional: 0,
            shadowCasting: 1,
            invisible: 1,
            total: pool.lights.length + 1,
        });
    });

    it("flicker follows the documented curves", () => {
        expect(flicker("none", 1.234, 0.3)).toBe(1);
        expect(flicker("unknown", 1, 0)).toBe(1);
        expect(flicker("pulse", 0.5, 0)).toBeCloseTo(1);
        expect(flicker("pulse", 1.5, 0)).toBeCloseTo(0.5);
        expect(flicker("alarm", 1 / 4.8, 0)).toBeCloseTo(1);
        expect(flicker("alarm", 0.6, 0)).toBeCloseTo(0.2);
        const values = new Set();
        for (let i = 0; i < 1200; i += 1) {
            values.add(flicker("faulty", i / 12, 0.42));
        }
        expect([...values].sort()).toEqual([0.15, 1]);
        // deterministic per phase
        expect(flicker("faulty", 7.3, 0.42)).toBe(flicker("faulty", 7.3, 0.42));
    });

    it("faulty anchors are dark roughly 7 % of the time", () => {
        let dark = 0;
        const samples = 12000;
        for (let i = 0; i < samples; i += 1) {
            if (flicker("faulty", i / 12, 0.77) < 1) dark += 1;
        }
        expect(dark / samples).toBeGreaterThan(0.04);
        expect(dark / samples).toBeLessThan(0.1);
    });

    it("envelope shapes", () => {
        expect(envelope(0, undefined)).toBe(1);
        expect(envelope(5, Infinity)).toBe(1);
        expect(envelope(0.03, 0.06)).toBeCloseTo(0.25);           // (1 - 0.5)²
        expect(envelope(0.6, 1.2)).toBeCloseTo(Math.pow(0.5, 1.5));
        expect(envelope(0.6, 1.2, "linear")).toBeCloseTo(0.5);
        expect(envelope(0.4, 1.2, "exp", 0.4)).toBeCloseTo(Math.exp(-1));
        expect(envelope(1.2, 1.2)).toBe(0);
        expect(envelope(2, 1.2, "exp", 0.4)).toBe(0);
    });

    it("hash2 and anchorPhase are deterministic and in [0, 1)", () => {
        for (let i = 0; i < 100; i += 1) {
            const value = hash2(i, i * 7);
            expect(value).toBeGreaterThanOrEqual(0);
            expect(value).toBeLessThan(1);
        }
        expect(anchorPhase("light-12")).toBe(anchorPhase("light-12"));
        expect(anchorPhase("light-12")).not.toBe(anchorPhase("light-13"));
        expect(anchorPhase("")).toBeGreaterThanOrEqual(0);
    });
});
