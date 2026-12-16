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
        const pool = new FixedLightPool(new THREE.Scene(), LOW);
        const flickerFactor = vi.fn(() => 0.25);
        const phase = vi.fn(() => 0.5);
        pool.setAnchors([anchor("a", 1, 0, { flicker: "strobe" })]);
        pool.setFlickerFunctions({ flickerFactor, anchorPhase: phase });
        run(pool, 0.5);
        expect(phase).toHaveBeenCalledWith("a");
        expect(flickerFactor).toHaveBeenCalledWith("strobe", expect.any(Number), 0.5);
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
