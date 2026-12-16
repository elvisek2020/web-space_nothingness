// [B] Motion sensor as a layer of the corner minimap (GAME-4, PERF-4, R8): hud.js#updateRadar
// draws enemies north up at the minimap's scale (the pixel of ui/minimap-model.js#toMinimap),
// boss / ceiling / standing contacts by class, pickups and survivors only on the minimap,
// no new DOM, class names or pixel strings once the dots exist. Fake DOM (no jsdom).
// MAP-1: with the minimap's sensor mask a contact is drawn only in a revealed room (the
// terminal's plan alone shows none).
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GAME_CONFIG } from "../../app/static/js/config.js";
import {
    buildRoomRaster,
    cornerScaleFor,
    createSensorMask,
    ExplorationModel,
    MINIMAP_RULES,
    SENSOR_FLAG,
    SENSOR_RULES,
    sensorClassName,
    sensorFlags,
    sensorPixel,
    toMinimap,
} from "../../app/static/js/ui/minimap-model.js";

/** Element stand-in: classList, style with write counters, children, hidden. */
class FakeElement {
    constructor(id = "") {
        this.id = id;
        this.children = [];
        this.dataset = {};
        this.textContent = "";
        this.hidden = false;
        this.clientWidth = 216;
        this.offsetWidth = 216;
        this.writes = { className: 0, left: 0, top: 0 };
        this._className = "";
        const element = this;
        const classes = new Set();
        this.classList = {
            add: (...names) => names.forEach((name) => classes.add(name)),
            remove: (...names) => names.forEach((name) => classes.delete(name)),
            contains: (name) => classes.has(name),
            toggle: (name, force) => {
                const on = force === undefined ? !classes.has(name) : Boolean(force);
                if (on) classes.add(name);
                else classes.delete(name);
                return on;
            },
        };
        const style = {};
        let left = "";
        let top = "";
        Object.defineProperty(style, "left", { get: () => left, set: (value) => { element.writes.left += 1; left = value; } });
        Object.defineProperty(style, "top", { get: () => top, set: (value) => { element.writes.top += 1; top = value; } });
        this.style = style;
    }

    get className() {
        return this._className;
    }

    set className(value) {
        this.writes.className += 1;
        this._className = value;
    }

    appendChild(child) {
        this.children.push(child);
        return child;
    }

    append(...children) {
        this.children.push(...children);
    }

    replaceChildren(...children) {
        this.children = children;
    }
}

const elements = new Map();
let savedDocument;
let Hud;

beforeAll(async () => {
    savedDocument = globalThis.document;
    globalThis.document = {
        body: new FakeElement("body"),
        getElementById: (id) => {
            if (!elements.has(id)) elements.set(id, new FakeElement(id));
            return elements.get(id);
        },
        createElement: () => new FakeElement(),
    };
    ({ Hud } = await import("../../app/static/js/hud.js"));
});

afterAll(() => {
    globalThis.document = savedDocument;
});

beforeEach(() => elements.clear());

const RANGE = GAME_CONFIG.radar.range;

function setup({ yaw = 0, scale = 2.5, size = 216 } = {}) {
    const beeps = [];
    const hud = new Hud({ trackerBeep: (proximity) => beeps.push(proximity) });
    hud.setSensorView(true, scale, size);
    const player = { yaw, camera: { position: { x: 10, y: 1.7, z: -4 } } };
    const radar = elements.get("radar");
    const visibleDots = () => radar.children.filter((dot) => !dot.hidden);
    return { hud, player, radar, beeps, visibleDots, scale, half: Math.round(size / 2) };
}

const enemy = (x, z, extra = {}) => ({ position: { x, z }, boss: false, ceiling: false, inVent: false, speed: 2, family: "crawler", ...extra });

describe("sensor pixel = minimap pixel (GAME-4)", () => {
    it.each([0, Math.PI / 2, Math.PI])("north up regardless of the view: yaw %f", (yaw) => {
        const { hud, player, visibleDots, scale, half } = setup({ yaw });
        const list = [enemy(18, -4), enemy(10, 9.3), enemy(-3.2, -20.6)];
        hud.updateRadar(player, list, [], [], 1);
        const dots = visibleDots();
        expect(dots).toHaveLength(3);
        const rel = { px: 0, py: 0 };
        list.forEach((item, index) => {
            toMinimap(item.position.x, item.position.z, player.camera.position.x, player.camera.position.z, scale, rel);
            const expected = sensorPixel(item.position.x - 10, item.position.z + 4, scale, half);
            expect(expected).toEqual({ left: half + Math.round(rel.px), top: half + Math.round(rel.py) });
            expect(dots[index].style.left).toBe(`${expected.left}px`);
            expect(dots[index].style.top).toBe(`${expected.top}px`);
        });
        // East of the player is right of the centre, north (−z) above it, at any yaw.
        expect(Number.parseInt(dots[0].style.left, 10)).toBeGreaterThan(half);
        expect(Number.parseInt(dots[2].style.top, 10)).toBeLessThan(half);
    });

    it("uses the minimap's fitted scale: the radar range always fits the corner", () => {
        expect(cornerScaleFor(216, RANGE)).toBe(MINIMAP_RULES.cornerScale);
        for (const css of [166, 136, 108, 92]) {
            const scale = cornerScaleFor(css, RANGE);
            expect(scale).toBeLessThanOrEqual(MINIMAP_RULES.cornerScale);
            expect(RANGE * scale).toBeLessThanOrEqual(css / 2 - SENSOR_RULES.rangeMargin + 1e-9);
        }
    });
});

describe("hud.updateRadar classes and filters (R8)", () => {
    it("boss ring, blinking ceiling stalker, dimmed standing contacts; out of range hidden", () => {
        const { hud, player, visibleDots } = setup();
        hud.updateRadar(player, [
            enemy(12, -4, { speed: 3 }),
            enemy(8, -4, { boss: true, speed: 0.5 }),
            enemy(10, 0, { ceiling: true, speed: 0 }),
            enemy(10, -8, { speed: 0.3 }),
            enemy(10 + RANGE + 1, -4),
        ], [], [], 2);
        const classes = visibleDots().map((dot) => dot.className);
        expect(classes).toEqual([
            "radar-dot radar-enemy",
            "radar-dot radar-enemy radar-boss",
            "radar-dot radar-enemy radar-ceiling radar-still",
            "radar-dot radar-enemy radar-still",
        ]);
    });

    it("pickups and survivors are only on the minimap (the arguments are ignored)", () => {
        const { hud, player, visibleDots } = setup();
        const item = { position: { x: 11, z: -4 } };
        hud.updateRadar(player, [], [item, item], [item], 3);
        expect(visibleDots()).toHaveLength(0);
    });

    it("the class table covers all 8 combinations of the flags", () => {
        expect(sensorFlags(true, true, 0)).toBe(SENSOR_FLAG.BOSS | SENSOR_FLAG.CEILING | SENSOR_FLAG.STILL);
        expect(sensorFlags(false, false, 1)).toBe(0);
        expect(sensorFlags(false, false, undefined)).toBe(SENSOR_FLAG.STILL);
        const names = new Set(Array.from({ length: 8 }, (_, flags) => sensorClassName(flags)));
        expect(names.size).toBe(8);
        names.forEach((name) => expect(name.startsWith("radar-dot radar-enemy")).toBe(true));
    });

    it("reuses dots, class names and pixel strings: writes only on change (PERF-4)", () => {
        const { hud, player, radar } = setup();
        const list = [enemy(12, -4), enemy(10, 6, { ceiling: true })];
        hud.updateRadar(player, list, [], [], 1);
        const dots = radar.children.slice();
        const writes = dots.map((dot) => ({ ...dot.writes }));
        const leftString = dots[0].style.left;
        for (let frame = 0; frame < 30; frame += 1) hud.updateRadar(player, list, [], [], 1 + frame / 60);
        expect(radar.children).toHaveLength(2);
        dots.forEach((dot, index) => expect(dot.writes).toEqual(writes[index]));
        // A move of less than half a pixel changes nothing; a real move writes only `left`.
        list[0].position.x += 0.1;
        hud.updateRadar(player, list, [], [], 2);
        expect(dots[0].writes).toEqual(writes[0]);
        list[0].position.x += 1;
        hud.updateRadar(player, list, [], [], 2.1);
        expect(dots[0].writes.left).toBe(writes[0].left + 1);
        expect(dots[0].writes.top).toBe(writes[0].top);
        expect(dots[0].writes.className).toBe(writes[0].className);
        // Back to the old pixel: the cached string object is reused.
        list[0].position.x -= 1;
        hud.updateRadar(player, list, [], [], 2.2);
        expect(dots[0].style.left).toBe(leftString);
        // Fewer contacts: the spare dot is hidden, not removed.
        hud.updateRadar(player, list.slice(0, 1), [], [], 2.3);
        expect(radar.children).toHaveLength(2);
        expect(dots[1].hidden).toBe(true);
    });

    it("sensor modes: hidden while the station map is open, standalone disc without a minimap", () => {
        const { hud, player, radar, beeps, visibleDots } = setup();
        hud.setSensorView(false);
        expect(radar.classList.contains("hidden")).toBe(true);
        hud.updateRadar(player, [enemy(12, -4)], [], [], 5);
        expect(visibleDots()).toHaveLength(0);
        expect(beeps).toHaveLength(1); // the tracker keeps beeping
        hud.setSensorView(null);
        expect(radar.classList.contains("hidden")).toBe(false);
        expect(radar.classList.contains("radar-standalone")).toBe(true);
        hud.updateRadar(player, [enemy(12, -4)], [], [], 10);
        expect(visibleDots()).toHaveLength(1);
        hud.setSensorView(true, 2.5, 216);
        expect(radar.classList.contains("radar-standalone")).toBe(false);
    });
});

describe("MAP-1: no contact in a room that is not revealed", () => {
    // Two rooms of 4 × 4 m side by side (cells of 1 m), a wall column between them:
    // room 0 spans x 0–4, room 1 spans x 5–9, both z 0–4.
    function twoRooms() {
        const cols = 9;
        const rows = 4;
        const cells = new Uint8Array(cols * rows);
        const roomIndex = new Uint16Array(cols * rows);
        for (let row = 0; row < rows; row += 1) {
            for (let col = 0; col < cols; col += 1) {
                if (col === 4) continue;
                cells[row * cols + col] = 1;
                roomIndex[row * cols + col] = col < 4 ? 1 : 2;
            }
        }
        const raster = buildRoomRaster({ cols, rows, cellSize: 1, originX: 0, originZ: 0, cells, roomIndex }, 2);
        const model = new ExplorationModel([{ area: raster.area[0] }, { area: raster.area[1] }], raster.totalArea);
        return { model, mask: createSensorMask(raster, model) };
    }

    function setupInRoom() {
        const context = setup();
        context.player.camera.position.x = 2;
        context.player.camera.position.z = 2;
        return context;
    }

    it("hides the enemy in the unrevealed room and shows it once the room is revealed", () => {
        const { hud, player, visibleDots, beeps } = setupInRoom();
        const { model, mask } = twoRooms();
        model.visit(0);
        const here = enemy(1.5, 1.5);
        const next = enemy(7.5, 2.5, { boss: true });
        hud.updateRadar(player, [here, next], [], [], 1, mask);
        expect(visibleDots().map((dot) => dot.className)).toEqual(["radar-dot radar-enemy"]);
        // The tracker still hears the nearest enemy, drawn or not.
        expect(beeps).toHaveLength(1);

        model.reveal(1);
        hud.updateRadar(player, [here, next], [], [], 1.01, mask);
        expect(visibleDots().map((dot) => dot.className)).toEqual(["radar-dot radar-enemy", "radar-dot radar-enemy radar-boss"]);
    });

    it("with nothing revealed around the enemies no dot is drawn, but the beep follows the nearest", () => {
        const { hud, player, visibleDots, beeps } = setupInRoom();
        const { mask } = twoRooms();
        hud.updateRadar(player, [enemy(7.5, 2.5), enemy(6.5, 0.5)], [], [], 4, mask);
        expect(visibleDots()).toHaveLength(0);
        expect(beeps).toHaveLength(1);
        expect(beeps[0]).toBeGreaterThan(0.8); // ≈ 4.7 m of 34 m
    });

    it("the terminal's plan (known outlines) shows no contact in a room that is not revealed", () => {
        const { hud, player, visibleDots, beeps } = setupInRoom();
        const { model, mask } = twoRooms();
        model.knowAll();
        const list = [enemy(7.5, 2.5), enemy(1.5, 1.5)];
        // Nothing revealed yet (the plan alone): no dot at all, the beep still warns.
        hud.updateRadar(player, list, [], [], 1, mask);
        expect(visibleDots()).toHaveLength(0);
        expect(beeps).toHaveLength(1);
        // The player's room is revealed: its contact shows, the outlined neighbour's does not.
        model.visit(0);
        hud.updateRadar(player, list, [], [], 1.01, mask);
        expect(visibleDots()).toHaveLength(1);
        expect(visibleDots()[0].style.left).toBe(`${108 + Math.floor((1.5 - 2) * 2.5 + 0.5)}px`);
        // … until the neighbour is revealed as well.
        model.reveal(1);
        hud.updateRadar(player, list, [], [], 1.02, mask);
        expect(visibleDots()).toHaveLength(2);
    });

    it("an enemy in a duct or off the floor is never a contact of the masked sensor", () => {
        const { hud, player, visibleDots } = setupInRoom();
        const { model, mask } = twoRooms();
        model.visit(0);
        model.reveal(1);
        hud.updateRadar(player, [
            enemy(1.5, 1.5, { inVent: true }), // crawling under a revealed room
            enemy(4.5, 2.5), // inside the wall between the rooms
            enemy(-3, 2), // outside the station
            enemy(3.5, 3.5),
        ], [], [], 1, mask);
        expect(visibleDots()).toHaveLength(1);
        expect(visibleDots()[0].style.left).toBe(`${108 + Math.round((3.5 - 2) * 2.5)}px`);
    });

    it("hidden contacts free their dots: a reveal reuses the pool, nothing is created per frame", () => {
        const { hud, player, radar, visibleDots } = setupInRoom();
        const { model, mask } = twoRooms();
        model.visit(0);
        const list = [enemy(7.5, 2.5), enemy(1.5, 1.5), enemy(6.5, 1.5)];
        for (let frame = 0; frame < 20; frame += 1) hud.updateRadar(player, list, [], [], 1 + frame / 60, mask);
        expect(radar.children).toHaveLength(1);
        model.reveal(1);
        for (let frame = 0; frame < 20; frame += 1) hud.updateRadar(player, list, [], [], 2 + frame / 60, mask);
        expect(radar.children).toHaveLength(3);
        expect(visibleDots()).toHaveLength(3);
    });

    it("hands the mask the entity's position object (no number crosses the call, PERF-4)", () => {
        const { hud, player } = setupInRoom();
        const seen = [];
        const mask = { shows: (...args) => { seen.push(args); return true; } };
        const list = [enemy(1.5, 1.5), enemy(40, 40), enemy(2.5, 1.5, { inVent: true })];
        hud.updateRadar(player, list, [], [], 1, mask);
        // In range and not in a duct: exactly one question, with the live position object.
        expect(seen).toHaveLength(1);
        expect(seen[0]).toHaveLength(1);
        expect(seen[0][0]).toBe(list[0].position);
    });

    it("without a mask (no minimap: standalone disc) every contact in range is drawn as before", () => {
        const { hud, player, visibleDots } = setupInRoom();
        hud.setSensorView(null);
        hud.updateRadar(player, [enemy(7.5, 2.5), enemy(1.5, 1.5, { inVent: true })], [], [], 1);
        expect(visibleDots()).toHaveLength(2);
        hud.updateRadar(player, [enemy(7.5, 2.5)], [], [], 1.1, null);
        expect(visibleDots()).toHaveLength(1);
    });

    it("the radar system passes the minimap's mask of the current sector every frame", () => {
        const source = readFileSync(new URL("../../app/static/js/ui/hud-bindings.js", import.meta.url), "utf8");
        expect(source).toMatch(/ctx\.hud\.updateRadar\([\s\S]*?level\?\.minimap\?\.sensorMask \?\? null,\s*\);/);
    });
});
