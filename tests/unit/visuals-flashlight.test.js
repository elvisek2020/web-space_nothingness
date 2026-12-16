// [D] Flashlight (04 §5.6, D5): spot 0 of the FixedLightPool, cookie, shadow
// parameters, toggle through the bus, fade and start-up flicker, lag behind the
// camera, state across sectors, constant light count (N9 in Node).
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { FLASHLIGHT } from "../../app/static/js/config/visuals.js";
import { EventBus, EVENTS } from "../../app/static/js/core/events.js";
import { countSceneLights, DEFAULT_LIGHT_BUDGETS, FixedLightPool } from "../../app/static/js/render/light-pool.js";
import { createFlashlightController, flashlightWhiteK, STARTUP_SECONDS, TARGET_DISTANCE } from "../../app/static/js/render/flashlight.js";
import { candelaToThree, kelvinToHex } from "../../app/static/js/visuals/photometry.js";

function makeCtx({ budget = DEFAULT_LIGHT_BUDGETS.high, noPool = false, shadows = true, levelIndex = 0 } = {}) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 180);
    camera.rotation.order = "YXZ";
    camera.position.set(0, 1.6, 0);
    scene.add(camera);
    const lights = noPool ? { getSpot: () => null } : new FixedLightPool(scene, budget);
    const dirty = { count: 0 };
    const renderer = { shadowMap: { enabled: shadows, needsUpdate: false } };
    return {
        scene,
        camera,
        lights,
        renderer,
        rendering: { markShadowsDirty: () => { dirty.count += 1; renderer.shadowMap.needsUpdate = true; } },
        bus: new EventBus({ rethrow: true }),
        level: { index: levelIndex },
        run: { levelIndex },
        dirty,
    };
}

const cookie = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(255), 4, 4);

function controllerFor(ctx, quality = "high") {
    return createFlashlightController(ctx, { cookie: () => cookie, quality: () => quality, test: () => false });
}

function run(system, frames, dt = 1 / 60) {
    for (let i = 0; i < frames; i += 1) system.update(dt, i * dt, { frameIndex: i });
}

describe("flashlight", () => {
    it("configures spot 0 of the pool once", () => {
        const ctx = makeCtx();
        const controller = controllerFor(ctx);
        const system = controller.createSectorSystem(ctx);
        const spot = ctx.lights.getSpot(0);
        expect(system.id).toBe("flashlight");
        expect(system.order).toBe(250);
        expect(spot.angle).toBeCloseTo(THREE.MathUtils.degToRad(FLASHLIGHT.angleDeg), 10);
        expect(spot.penumbra).toBe(FLASHLIGHT.penumbra);
        expect(spot.distance).toBe(FLASHLIGHT.range);
        expect(spot.decay).toBe(FLASHLIGHT.decay);
        // Balanced to the sector's white point, followed only part of the way (round 2).
        expect(spot.color.getHex()).toBe(new THREE.Color(kelvinToHex(FLASHLIGHT.kelvin, flashlightWhiteK(1))).getHex());
        expect(flashlightWhiteK(9)).toBeLessThan(flashlightWhiteK(1));
        expect(flashlightWhiteK(9)).toBeGreaterThan(4500);
        expect(flashlightWhiteK(null)).toBe(5500);
        expect(spot.map).toBe(cookie);
        expect(spot.castShadow).toBe(true); // set by the pool (high), untouched
        expect(spot.shadow.camera.near).toBe(FLASHLIGHT.shadow.near);
        expect(spot.shadow.bias).toBe(FLASHLIGHT.shadow.bias);
        expect(spot.shadow.normalBias).toBe(FLASHLIGHT.shadow.normalBias);
        expect(spot.shadow.radius).toBe(FLASHLIGHT.shadow.radiusHigh);
        expect(spot.shadow.mapSize.x).toBe(1024);
        expect(spot.shadow.autoUpdate).toBe(false);
        expect(controller.state()).toMatchObject({ available: true, on: true, castShadow: true });
        expect(spot.intensity).toBeCloseTo(candelaToThree(FLASHLIGHT.candela), 10);
    });

    it("toggles through the bus without changing the light count", () => {
        const ctx = makeCtx();
        const before = countSceneLights(ctx.scene, {});
        const controller = controllerFor(ctx);
        const system = controller.createSectorSystem(ctx);
        const events = [];
        ctx.bus.on(EVENTS.flashlightToggled, (payload) => events.push(payload.on));
        const spot = ctx.lights.getSpot(0);

        ctx.bus.emit(EVENTS.inputFlashlight, {});
        expect(controller.on).toBe(false);
        run(system, 3); // 0.05 s
        expect(spot.intensity).toBeGreaterThan(0);
        run(system, 2);
        expect(spot.intensity).toBe(0);
        expect(countSceneLights(ctx.scene, {})).toEqual(before);

        ctx.bus.emit(EVENTS.inputFlashlight, {});
        expect(controller.on).toBe(true);
        // Start-up flicker for 0.25 s, then full intensity.
        const levels = [];
        for (let i = 0; i < 20; i += 1) {
            system.update(1 / 60, i / 60, { frameIndex: i });
            levels.push(spot.intensity);
        }
        expect(Math.min(...levels.slice(4, 14))).toBeLessThan(candelaToThree(FLASHLIGHT.candela) * 0.5);
        expect(spot.intensity).toBeCloseTo(candelaToThree(FLASHLIGHT.candela), 6);
        expect(events).toEqual([false, true]);
        expect(countSceneLights(ctx.scene, {})).toEqual(before);
        expect(STARTUP_SECONDS).toBe(0.25);
    });

    it("lags behind fast camera turns and follows the camera position at once", () => {
        const ctx = makeCtx();
        const controller = controllerFor(ctx);
        const system = controller.createSectorSystem(ctx);
        const spot = ctx.lights.getSpot(0);
        // Toe-in (round 2): the cone axis meets the view axis, so the target lies on the line of
        // sight of the camera (not on a parallel line through the lamp).
        const direction = () => spot.target.position.clone().sub(ctx.camera.position).normalize();
        expect(direction().z).toBeCloseTo(-1, 6);
        const offset = new THREE.Vector3(...FLASHLIGHT.offset);
        expect(spot.position.distanceTo(ctx.camera.position.clone().add(offset))).toBeLessThan(1e-9);
        // Nothing in front: the axes meet at the far end of the toe-in range.
        expect(spot.target.position.distanceTo(ctx.camera.position)).toBeCloseTo(TARGET_DISTANCE, 6);
        expect(TARGET_DISTANCE).toBe(FLASHLIGHT.converge.max);
        expect(Math.hypot(FLASHLIGHT.offset[0], FLASHLIGHT.offset[1])).toBeLessThan(0.2); // close to the view axis

        ctx.camera.rotation.y = Math.PI / 2; // looks along −X now
        ctx.camera.position.set(4, 1.6, -2);
        system.update(1 / 60, 0, { frameIndex: 0 });
        const lagging = direction();
        expect(lagging.x).toBeGreaterThan(-0.6); // still mostly the old heading after one frame
        const expected = offset.clone().applyQuaternion(ctx.camera.quaternion).add(ctx.camera.position);
        expect(spot.position.distanceTo(expected)).toBeLessThan(1e-9);
        run(system, 30);
        expect(direction().x).toBeCloseTo(-1, 3);
    });

    it("keeps its state across sectors and starts a new run switched on", () => {
        const ctx = makeCtx();
        const controller = controllerFor(ctx);
        controller.createSectorSystem(ctx);
        controller.setOn(false);
        ctx.level = { index: 1 };
        controller.createSectorSystem(ctx);
        expect(controller.on).toBe(false);
        expect(ctx.lights.getSpot(0).intensity).toBe(0);
        ctx.level = { index: 0 };
        controller.createSectorSystem(ctx);
        expect(controller.on).toBe(true);
        // Subscribed once per session.
        const events = [];
        ctx.bus.on(EVENTS.flashlightToggled, (payload) => events.push(payload.on));
        ctx.bus.emit(EVENTS.inputFlashlight, {});
        expect(events).toEqual([false]);
    });

    it("refreshes the shadow every frame on high and every second frame on medium", () => {
        const high = makeCtx();
        const system = controllerFor(high, "high").createSectorSystem(high);
        run(system, 10);
        expect(high.dirty.count).toBe(10);
        expect(high.lights.getSpot(0).shadow.needsUpdate).toBe(true);

        const medium = makeCtx();
        const mediumSystem = controllerFor(medium, "medium").createSectorSystem(medium);
        expect(medium.lights.getSpot(0).shadow.mapSize.x).toBe(512);
        expect(medium.lights.getSpot(0).shadow.radius).toBe(FLASHLIGHT.shadow.radiusMedium);
        run(mediumSystem, 10);
        expect(medium.dirty.count).toBe(5);

        // Switched off: no shadow refresh.
        const off = makeCtx();
        const offController = controllerFor(off, "high");
        const offSystem = offController.createSectorSystem(off);
        offController.setOn(false, { fade: false });
        run(offSystem, 10);
        expect(off.dirty.count).toBe(0);
    });

    it("has no shadow on low and works without a shadow map", () => {
        const ctx = makeCtx({ budget: DEFAULT_LIGHT_BUDGETS.low, shadows: false });
        const controller = controllerFor(ctx, "low");
        const system = controller.createSectorSystem(ctx);
        expect(controller.state()).toMatchObject({ available: true, on: true, castShadow: false });
        expect(ctx.lights.getSpot(0).map).toBe(cookie);
        run(system, 5);
        expect(ctx.dirty.count).toBe(0);
    });

    it("prepares spot 0 before the session warm-up, the sector system keeps it (F2)", () => {
        const ctx = makeCtx();
        const controller = controllerFor(ctx);
        const spot = ctx.lights.getSpot(0);
        expect(spot.map).toBeNull();
        expect(controller.prepare(ctx)).toBe(true);
        // The cookie and the shadow size are in place before any program compiles.
        expect(spot.map).toBe(cookie);
        expect(spot.shadow.mapSize.x).toBe(1024);
        expect(spot.intensity).toBe(0);
        controller.createSectorSystem(ctx);
        expect(spot.map).toBe(cookie);
        expect(controller.prepare(makeCtx({ noPool: true }))).toBe(false);
    });

    it("is unavailable without a pool spot", () => {
        const ctx = makeCtx({ noPool: true });
        const controller = controllerFor(ctx);
        expect(controller.createSectorSystem(ctx)).toBeNull();
        expect(controller.setOn(true)).toBe(false);
        expect(controller.state()).toMatchObject({ available: false, on: true, castShadow: false });
    });

    it("dims near surfaces along the beam and recovers in the open (D6)", () => {
        const ctx = makeCtx();
        // A wall 1.2 m in front (−z) of the camera: line of sight ends there.
        const wallZ = -1.2;
        ctx.level.world = {
            collision: { hasLineOfSight: (ax, az, bx, bz) => !(bz < wallZ && az > wallZ) },
        };
        const controller = controllerFor(ctx);
        const system = controller.createSectorSystem(ctx);
        const spot = ctx.lights.getSpot(0);
        const full = candelaToThree(FLASHLIGHT.candela);
        run(system, 90);
        const near = FLASHLIGHT.near;
        // VIS-5: the bisection between the last free (1.0) and the first blocked step (1.5)
        // finds the wall at ≈ 1.2 m instead of reporting 1.5.
        expect(Math.abs(controller.nearDistance - 1.2)).toBeLessThan(0.04);
        expect(controller.nearScale).toBeCloseTo(Math.max(near.min, (controller.nearDistance / near.range) ** 2), 3);
        expect(spot.intensity).toBeCloseTo(full * controller.nearScale, 6);
        // Looking down: the floor is nearer than the wall.
        ctx.camera.rotation.x = -Math.PI / 2 + 0.01;
        run(system, 90);
        expect(controller.nearDistance).toBeLessThan(near.range);
        expect(controller.nearScale).toBeLessThan(1);
        // Open space: full intensity again.
        ctx.camera.rotation.x = 0;
        ctx.level.world.collision.hasLineOfSight = () => true;
        run(system, 120);
        expect(controller.nearDistance).toBe(Infinity);
        expect(controller.nearScale).toBe(1);
        expect(spot.intensity).toBeCloseTo(full, 6);
    });

    // VIS-5: exact distance from raycastCircle (low props and closed doors count), a lower
    // candela and a soft edge, and only a weak coupling to the auto exposure.
    it("measures the beam distance with raycastCircle, including low props (VIS-5)", () => {
        const ctx = makeCtx();
        const calls = [];
        // A console 2.6 m in front (top 1.1 m, blocksSight false: hasLineOfSight ignores it).
        ctx.level.world = {
            collision: {
                hasLineOfSight: () => true,
                raycastCircle(ax, az, bx, bz, radius, out) {
                    calls.push([ax, az, bx, bz]);
                    const length = Math.hypot(bx - ax, bz - az);
                    if (length < 2.6) return false;
                    out.t = 2.6 / length;
                    out.colliderType = "static";
                    return true;
                },
            },
        };
        const controller = controllerFor(ctx);
        const system = controller.createSectorSystem(ctx);
        run(system, 90);
        expect(calls.length).toBeGreaterThan(0);
        expect(controller.nearDistance).toBeCloseTo(2.6, 5);
        expect(controller.nearScale).toBeLessThan(1);
        expect(controller.nearScale).toBeCloseTo((2.6 / FLASHLIGHT.near.range) ** FLASHLIGHT.decay, 3);
        // Round 2: the cone axis meets the view axis at the lit surface …
        const spot = ctx.lights.getSpot(0);
        expect(controller.surfaceDistance).toBeCloseTo(2.6, 5);
        expect(spot.target.position.distanceTo(ctx.camera.position)).toBeCloseTo(2.6, 2);
        // … and the surface throws light back: the pool's hemisphere carries the bounce
        // (uniforms only, the light count stays what the pool created).
        const lightsBefore = countSceneLights(ctx.scene);
        expect(controller.bounce).toBeGreaterThan(0.01);
        expect(controller.bounce).toBeLessThanOrEqual(FLASHLIGHT.bounce.max + 1e-9);
        expect(ctx.lights.hemisphere.intensity).toBeCloseTo(controller.bounce, 10);
        controller.setOn(false, { fade: false });
        run(system, 240);
        expect(ctx.lights.hemisphere.intensity).toBeLessThan(1e-3);
        controller.setOn(true, { fade: false });
        // Nothing within range: full intensity, no bounce.
        ctx.level.world.collision.raycastCircle = () => false;
        run(system, 240);
        expect(controller.nearDistance).toBe(Infinity);
        expect(controller.nearScale).toBe(1);
        expect(controller.bounce).toBeLessThan(1e-3);
        expect(countSceneLights(ctx.scene)).toEqual(lightsBefore);
    });

    // REN-1 (hotfix v7.1): running through a door flashed and then left the room behind it
    // dark for a moment. The collision calls a door closed below openness 0.6, whatever the beam
    // meets: the beam was dimmed while it already shone through the gap of a sliding door, went
    // to full power onto the leaf of a hatch still in front of the lamp, and took a quarter of
    // a second to recover.
    describe("near-surface dimming at doors (REN-1)", () => {
        /**
         * A door 1.5 m in front (−z) of the camera, a wall 9 m behind it. The collision reports
         * the door until its openness reaches 0.6 (world/doors.js DOOR_RULES.closedBelow).
         */
        function doorWorld({ variant = "standard", openness = 0, hooks = true } = {}) {
            const state = { openness };
            const door = { id: "door-1", x: 0, z: -1.5, width: 2, height: 2.4, axis: "x", kind: "bulkhead", variant };
            return {
                state,
                doors: [door],
                worldHooks: hooks ? { doors: { getOpenness: (id) => (id === door.id ? state.openness : 1), isLocked: () => false } } : null,
                collision: {
                    hasLineOfSight: () => true,
                    raycastCircle(ax, az, bx, bz, radius, out) {
                        const length = Math.hypot(bx - ax, bz - az);
                        const closed = state.openness < 0.6;
                        const hit = closed ? 1.5 : 9;
                        if (length < hit) return false;
                        out.t = hit / length;
                        out.colliderType = closed ? "door" : "static";
                        return true;
                    },
                },
            };
        }
        const settled = (world, setup = () => {}) => {
            const ctx = makeCtx();
            ctx.level.world = world;
            setup(ctx);
            const controller = controllerFor(ctx);
            const system = controller.createSectorSystem(ctx);
            run(system, 120);
            return { ctx, controller, system };
        };
        const dimmedAt = (distance) => Math.max(FLASHLIGHT.near.min, (distance / FLASHLIGHT.near.range) ** FLASHLIGHT.decay);

        it("a closed door dims the beam like a wall", () => {
            expect(FLASHLIGHT.near.doorLeaves).toBe(true);
            const { controller } = settled(doorWorld({ openness: 0 }));
            expect(controller.surfaceDistance).toBeCloseTo(1.5, 5);
            expect(controller.dimDistance).toBeCloseTo(1.5, 5);
            expect(controller.nearScale).toBeCloseTo(dimmedAt(1.5), 3);
            expect(controller.state().dimDistance).toBeCloseTo(1.5, 5);
        });

        it("a sliding door stops dimming as soon as the beam passes between its leaves", () => {
            // Openness 0.3: the collision still calls it closed, the gap is 2 × 0.28 m wide.
            const { controller, ctx, system } = settled(doorWorld({ openness: 0.3 }));
            expect(controller.surfaceDistance).toBeCloseTo(1.5, 5); // toe-in and bounce keep the collision's view
            expect(controller.dimDistance).toBe(Infinity);
            expect(controller.nearScale).toBe(1);
            // Aimed 0.5 m beside the middle of the door the beam still lands on a leaf …
            ctx.camera.position.x = 0.5;
            run(system, 120);
            expect(controller.dimDistance).toBeCloseTo(1.5, 5);
            expect(controller.nearScale).toBeCloseTo(dimmedAt(1.5), 3);
            // … until the leaves have moved that far apart (gap = openness × 1.06 − 0.04).
            ctx.level.world.state.openness = 0.55;
            run(system, 120);
            expect(controller.dimDistance).toBe(Infinity);
            expect(controller.nearScale).toBe(1);
        });

        it("a hatch keeps dimming until its rising leaf has left the beam, whatever the collision says", () => {
            // Openness 0.65: the collision calls the door open, but the lower edge of the leaf is
            // at 0.65 × 0.98 × 2.4 = 1.53 m, below the beam (eye height 1.6 m).
            const { controller, ctx, system } = settled(doorWorld({ variant: "hatch", openness: 0.65 }));
            expect(controller.surfaceDistance).toBeCloseTo(9, 5);
            expect(controller.dimDistance).toBeCloseTo(1.5, 5);
            expect(controller.nearScale).toBeCloseTo(dimmedAt(1.5), 3);
            ctx.level.world.state.openness = 0.75; // lower edge at 1.76 m: the beam passes under it
            run(system, 120);
            expect(controller.dimDistance).toBeCloseTo(9, 5); // the wall behind the door, out of the dimming range
            expect(controller.nearDistance).toBe(Infinity);
            expect(controller.nearScale).toBe(1);
        });

        it("measures the leaf along the beam: beside the opening, behind the camera and out of reach it is not hit", () => {
            const world = doorWorld({ openness: 0 });
            const { controller, ctx } = settled(world);
            const hooks = world.worldHooks.doors;
            const reach = FLASHLIGHT.near.range;
            expect(controller.leafDistance(world.doors, hooks, reach)).toBeCloseTo(1.5, 5);
            ctx.camera.position.x = 1.4; // the wall beside the opening (the collision ray's business)
            expect(controller.leafDistance(world.doors, hooks, reach)).toBe(Infinity);
            ctx.camera.position.set(0, 1.6, -3); // the door is behind the camera
            expect(controller.leafDistance(world.doors, hooks, reach)).toBe(Infinity);
            ctx.camera.position.set(0, 1.6, 3); // 4.5 m away: beyond the dimming range
            expect(controller.leafDistance(world.doors, hooks, reach)).toBe(Infinity);
            // A door of kind "open" has no leaf; a door along z is met by a beam along x.
            ctx.camera.position.set(0, 1.6, 0);
            expect(controller.leafDistance([{ ...world.doors[0], kind: "open" }], hooks, reach)).toBe(Infinity);
            expect(controller.leafDistance([{ ...world.doors[0], axis: "z", x: 0, z: -1.5 }], hooks, reach)).toBe(Infinity);
        });

        it("without door hooks the collision's door hit dims the beam as before", () => {
            const { controller } = settled(doorWorld({ openness: 0.3, hooks: false }));
            expect(controller.dimDistance).toBeCloseTo(1.5, 5);
            expect(controller.nearScale).toBeCloseTo(dimmedAt(1.5), 3);
        });

        it("recovers faster than it dims", () => {
            expect(FLASHLIGHT.near.rateUp).toBeGreaterThanOrEqual(FLASHLIGHT.near.rate * 2);
            const world = doorWorld({ openness: 1 });
            const { controller, system } = settled(world);
            expect(controller.nearScale).toBe(1);
            const dt = 1 / 60;
            const target = dimmedAt(1.5);
            // The door closes in front of the lamp: 0.1 s after the probe saw it the beam has
            // gone about half of the way down.
            world.state.openness = 0;
            run(system, FLASHLIGHT.near.probeFrames, dt); // at most one probe interval until it is seen
            const startDim = controller.nearScale;
            run(system, 6, dt);
            const dimmed = (startDim - controller.nearScale) / (startDim - target);
            expect(dimmed).toBeGreaterThan(0.4);
            expect(dimmed).toBeLessThan(0.7);
            run(system, 120, dt);
            expect(controller.nearScale).toBeCloseTo(target, 3);
            // It opens: 0.1 s after the probe saw the gap the beam is back above 85 % of the way.
            world.state.openness = 1;
            run(system, FLASHLIGHT.near.probeFrames, dt);
            const startUp = controller.nearScale;
            run(system, 6, dt);
            const recovered = (controller.nearScale - startUp) / (1 - startUp);
            expect(recovered).toBeGreaterThan(0.85);
            run(system, 60, dt);
            expect(controller.nearScale).toBe(1);
        });
    });

    it("caps the near spot, softens its edge and follows the exposure only weakly (VIS-5)", () => {
        // Round 2: the cookie carries the falloff (hot core, wide spill), the cone only fades its rim.
        expect(FLASHLIGHT.angleDeg).toBeGreaterThanOrEqual(34);
        expect(FLASHLIGHT.penumbra).toBeGreaterThan(0);
        const full = candelaToThree(FLASHLIGHT.candela);
        // The hot spot never gets brighter than at near.range: E = I / range^decay.
        expect(full / FLASHLIGHT.near.range ** FLASHLIGHT.decay).toBeLessThan(12);
        // A wall in 12 m stays readable (E ≥ 1 scene unit in the hot spot).
        expect(full / 12 ** FLASHLIGHT.decay).toBeGreaterThan(1);
        expect(FLASHLIGHT.near.min).toBeGreaterThanOrEqual(0.15);
        const ctx = makeCtx();
        ctx.level.lighting = { exposure: 1.8 };
        const controller = controllerFor(ctx);
        const system = controller.createSectorSystem(ctx);
        run(system, 30);
        const spot = ctx.lights.getSpot(0);
        const power = FLASHLIGHT.exposurePower;
        expect(controller.exposureScale).toBeCloseTo((1 / 1.8) ** power, 5);
        expect(spot.intensity).toBeCloseTo(full * (1 / 1.8) ** power, 5);
        ctx.level.lighting.exposure = 0.8;
        run(system, 2);
        expect(spot.intensity).toBeCloseTo(full * (1 / 0.8) ** power, 5);
        // Displayed brightness (intensity × exposure) grows with exposure^(1 − power) only.
        expect(power).toBeGreaterThanOrEqual(0.5);
        expect(power).toBeLessThan(1);
    });
});
