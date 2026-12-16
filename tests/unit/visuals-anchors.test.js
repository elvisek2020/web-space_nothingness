import { describe, expect, it } from "vitest";
import { ENRICHED_ANCHOR_SEED, HIGH_BAY, LARGE_EMERGENCY, LARGE_ROOM, enrichAnchors, inwardWallNormal, mixHex } from "../../app/static/js/visuals/anchor-content.js";
import { ANCHOR_LIGHTING, VISUAL_THEMES } from "../../app/static/js/config/visuals.js";
import { candelaToThree, kelvinToHex, mountIntensity } from "../../app/static/js/visuals/photometry.js";
import { themeForLevel } from "../../app/static/js/visuals/themes.js";
import { mulberry32 } from "../../app/static/js/visuals/textures/noise.js";
import { createRng } from "../../app/static/js/core/rng.js";

// Same stream as in the game: createRng(world.seed ^ 0x0D15EA5E).fork("lights").
function rng(seed) {
    return createRng((seed ^ ENRICHED_ANCHOR_SEED) >>> 0).fork("lights");
}

const MAIN = new Set(["ceiling", "wall", "spot"]);

function makeRoom(index, overrides = {}) {
    const x = index * 30;
    const width = 8 + (index % 4) * 4;
    const depth = 6 + (index % 3) * 4;
    const rect = { minX: x, maxX: x + width, minZ: 0, maxZ: depth };
    return {
        id: `room-${index}`,
        index,
        kind: "storage",
        label: `MÍSTNOST ${index}`,
        rects: [rect],
        bounds: { ...rect },
        center: { x: x + width / 2, z: depth / 2 },
        anchor: { x: x + width / 2, z: depth / 2 },
        floorY: 0,
        ceilingY: 3.4,
        doors: [],
        tags: [],
        lightProfile: "normal",
        ...overrides,
    };
}

function anchorsFor(room, { ceilings = 6, walls = 2, emergency = 1, consoles = 1, spots = 0 } = {}) {
    const anchors = [];
    const b = room.bounds;
    const add = (kind, x, z, y) => anchors.push({
        id: `${room.id}-${kind}-${anchors.length}`,
        x, y, z,
        roomId: room.id,
        kind,
        color: 0xffffff,
        intensity: 1,
        range: 8,
        decay: 2,
        flicker: "none",
        castShadow: false,
        fixtureId: null,
    });
    for (let i = 0; i < ceilings; i += 1) {
        add("ceiling", b.minX + ((i + 0.5) * (b.maxX - b.minX)) / ceilings, (b.minZ + b.maxZ) / 2, room.ceilingY - 0.05);
    }
    for (let i = 0; i < walls; i += 1) {
        add("wall", b.minX + 0.05, b.minZ + 1 + i, 2.2);
    }
    for (let i = 0; i < emergency; i += 1) {
        add("emergency", b.maxX - 0.05, b.minZ + 1 + i, 2.6);
    }
    for (let i = 0; i < consoles; i += 1) {
        add("console", (b.minX + b.maxX) / 2, b.maxZ - 0.3, 1.1);
    }
    for (let i = 0; i < spots; i += 1) {
        add("spot", b.minX + 2, b.minZ + 2, room.ceilingY - 0.3);
    }
    return anchors;
}

function fixture() {
    const rooms = [];
    const anchors = [];
    for (let i = 0; i < 14; i += 1) {
        const room = makeRoom(i, { kind: i % 5 === 0 ? "hall" : "storage" });
        rooms.push(room);
        anchors.push(...anchorsFor(room, { ceilings: 3 + (i % 6), walls: i % 3, emergency: i % 2, consoles: i % 2, spots: i % 4 === 0 ? 1 : 0 }));
    }
    return { rooms, anchors };
}

function groupByRoom(list) {
    const map = new Map();
    for (const anchor of list) {
        if (!map.has(anchor.roomId)) {
            map.set(anchor.roomId, []);
        }
        map.get(anchor.roomId).push(anchor);
    }
    return map;
}

describe("visuals anchor content", () => {
    it("is deterministic for the seed and keeps order and ids", () => {
        const { rooms, anchors } = fixture();
        const theme = themeForLevel({ number: 2 });
        const a = enrichAnchors(anchors, rooms, theme, rng(42));
        const b = enrichAnchors(anchors, rooms, theme, rng(42));
        expect(a).toEqual(b);
        expect(a.map((x) => x.id)).toEqual(anchors.map((x) => x.id));
        const c = enrichAnchors(anchors, rooms, theme, rng(43));
        expect(c).not.toEqual(a);
    });

    it("does not modify the input from B", () => {
        const { rooms, anchors } = fixture();
        const before = structuredClone({ rooms, anchors });
        const out = enrichAnchors(anchors, rooms, themeForLevel(9), rng(7));
        expect({ rooms, anchors }).toEqual(before);
        out.forEach((enriched, i) => expect(enriched).not.toBe(anchors[i]));
    });

    it("keeps dead and faulty shares within one anchor per room", () => {
        const { rooms, anchors } = fixture();
        for (const theme of VISUAL_THEMES) {
            for (let seed = 1; seed <= 6; seed += 1) {
                const out = enrichAnchors(anchors, rooms, theme, rng(seed * 7919));
                for (const [roomId, list] of groupByRoom(out)) {
                    const main = list.filter((a) => MAIN.has(a.kind));
                    if (main.length === 0) {
                        continue;
                    }
                    const dead = main.filter((a) => a.dead).length;
                    const faulty = main.filter((a) => a.flicker === "faulty").length;
                    expect(Math.abs(dead - theme.deadRatio * main.length), `${theme.key} ${roomId}`).toBeLessThanOrEqual(1);
                    expect(Math.abs(faulty - theme.faultyRatio * main.length), `${theme.key} ${roomId}`).toBeLessThanOrEqual(1);
                }
            }
        }
    });

    it("leaves at least one lit anchor in every room except dark ones", () => {
        const { rooms, anchors } = fixture();
        const brutal = { ...VISUAL_THEMES[8], deadRatio: 1, faultyRatio: 0 };
        for (let seed = 1; seed <= 8; seed += 1) {
            const out = enrichAnchors(anchors, rooms, brutal, rng(seed));
            for (const list of groupByRoom(out).values()) {
                const lit = list.filter((a) => !a.dead && a.intensity > 0 && a.kind !== "console");
                expect(lit.length).toBeGreaterThanOrEqual(1);
            }
        }
    });

    it("hangs ceiling fixtures 0.22 m below the ceiling with theme photometry", () => {
        const room = makeRoom(0, { ceilingY: 3.6 });
        const anchors = anchorsFor(room, { ceilings: 4, walls: 0, emergency: 0, consoles: 0 });
        const theme = { ...themeForLevel(3), deadRatio: 0, faultyRatio: 0, accentRatio: 0 };
        const out = enrichAnchors(anchors, [room], theme, rng(1));
        for (const anchor of out) {
            expect(anchor.y).toBeCloseTo(room.ceilingY - 0.22, 10);
            expect(anchor.intensity).toBeCloseTo(mountIntensity(theme.floorE, 3.6 - 0.22), 10);
            // Balanced to the sector's white point (partial chromatic adaptation, round 2).
            expect(anchor.color).toBe(kelvinToHex(theme.mainK, theme.whiteK));
            expect(anchor.fixture).toBe("strip");
            expect(anchor.direction).toEqual({ x: 0, y: -1, z: 0 });
            expect(anchor.flicker).toBe("none");
            expect(anchor.bake).toBe(true);
            expect(anchor.powerScale).toBe(1);
            expect(anchor.decay).toBe(2);
        }
    });

    it("derives wall, console, emergency and spot content", () => {
        const room = makeRoom(1);
        const anchors = anchorsFor(room, { ceilings: 1, walls: 1, emergency: 1, consoles: 1, spots: 1 });
        const theme = { ...themeForLevel(1), deadRatio: 0, faultyRatio: 0 };
        const out = enrichAnchors(anchors, [room], theme, rng(3));
        const byKind = Object.fromEntries(out.map((a) => [a.kind, a]));

        expect(byKind.wall.intensity).toBeCloseTo(4.8, 10);
        expect(byKind.wall.range).toBe(7);
        expect(byKind.wall.color).toBe(kelvinToHex(3500, theme.whiteK));
        expect(byKind.wall.fixture).toBe("bulkhead");
        expect(byKind.wall.direction.x).toBeGreaterThan(0.8); // wall at minX faces +X
        expect(byKind.wall.direction.y).toBeCloseTo(-0.5, 10);

        expect(byKind.emergency.intensity).toBeCloseTo(candelaToThree(theme.emergency.cd), 10);
        expect(byKind.emergency.color).toBe(theme.emergency.color);
        expect(byKind.emergency.flicker).toBe("pulse");
        expect(byKind.emergency.bake).toBe(false);
        expect(byKind.emergency.fixture).toBe("beacon");

        expect(byKind.console.intensity).toBeCloseTo(0.32, 10);
        expect(byKind.console.color).toBe(0x5fd8ff);
        expect(byKind.console.bake).toBe(true);
        expect(byKind.console.direction).toEqual({ x: 0, y: 0, z: -1 }); // wall at maxZ faces -Z

        expect(byKind.spot.intensity).toBeCloseTo(24, 10);
        expect(byKind.spot.range).toBe(14);
        expect(byKind.spot.priority).toBe(1);
    });

    it("applies dark and emergency room profiles", () => {
        const dark = makeRoom(0, { lightProfile: "dark" });
        const emergency = makeRoom(1, { lightProfile: "emergency" });
        const bare = makeRoom(2, { lightProfile: "dark" });
        const anchors = [
            ...anchorsFor(dark, { ceilings: 5, walls: 1, emergency: 3, consoles: 0 }),
            ...anchorsFor(emergency, { ceilings: 4, walls: 1, emergency: 2, consoles: 0 }),
            ...anchorsFor(bare, { ceilings: 3, walls: 0, emergency: 0, consoles: 0 }),
        ];
        const out = groupByRoom(enrichAnchors(anchors, [dark, emergency, bare], themeForLevel(5), rng(11)));

        const darkList = out.get(dark.id);
        expect(darkList.filter((a) => MAIN.has(a.kind)).every((a) => a.dead && a.intensity === 0)).toBe(true);
        expect(darkList.filter((a) => a.kind === "emergency" && !a.dead)).toHaveLength(1);

        const emergencyList = out.get(emergency.id);
        expect(emergencyList.filter((a) => MAIN.has(a.kind)).every((a) => a.dead)).toBe(true);
        expect(emergencyList.filter((a) => a.kind === "emergency" && !a.dead)).toHaveLength(2);

        // A dark room without emergency anchors converts one fixture.
        const bareList = out.get(bare.id);
        const converted = bareList.filter((a) => a.kind === "emergency");
        expect(converted).toHaveLength(1);
        expect(converted[0].dead).toBe(false);
        expect(converted[0].fixture).toBe("beacon");
    });

    // VIS-6: a large room on emergency power keeps one dimmed faulty fixture and turns the
    // other main fixtures into emergency lamps; small rooms stay as before.
    it("keeps large emergency rooms readable (VIS-6)", () => {
        const rect = { minX: 0, maxX: 28, minZ: 0, maxZ: 24 };
        const hall = {
            id: "hall", index: 0, kind: "hangar", label: "ÚNIKOVÉ MODULY", rects: [rect], bounds: { ...rect },
            center: { x: 14, z: 12 }, area: 672, floorY: 0, ceilingY: 6, lightProfile: "emergency", tags: [],
        };
        const anchors = [
            { id: "c0", roomId: "hall", kind: "ceiling", x: 7, y: 5.8, z: 6, intensity: 4, range: 12, color: 0xffffff, flicker: "none" },
            { id: "c1", roomId: "hall", kind: "ceiling", x: 21, y: 5.8, z: 6, intensity: 4, range: 12, color: 0xffffff, flicker: "none" },
            { id: "c2", roomId: "hall", kind: "ceiling", x: 14, y: 5.8, z: 12.5, intensity: 4, range: 12, color: 0xffffff, flicker: "none" },
            { id: "e0", roomId: "hall", kind: "emergency", x: 27.9, y: 2.6, z: 3, intensity: 1, range: 6, color: 0xff0000, flicker: "none" },
        ];
        const theme = themeForLevel(1);
        const list = enrichAnchors(anchors, [hall], theme, rng(3));
        const lit = list.filter((a) => !a.dead && a.intensity > 0);
        expect(lit).toHaveLength(4); // nothing goes dark
        const kept = list.filter((a) => MAIN.has(a.kind));
        expect(kept).toHaveLength(1);
        expect(kept[0].id).toBe("c2"); // the fixture nearest to the centre
        expect(kept[0].flicker).toBe("faulty");
        expect(kept[0].color).toBe(kelvinToHex(theme.mainK, theme.whiteK)); // the kept fixture stays white
        // Low ceilings: emergencyFloorE below the lamp, the kept fixture at keepPower of it.
        const lampPower = mountIntensity(LARGE_EMERGENCY.emergencyFloorE, 6 - ANCHOR_LIGHTING.ceilingInset);
        expect(kept[0].intensity).toBeCloseTo(lampPower * LARGE_EMERGENCY.keepPower, 6);
        const lamps = list.filter((a) => a.kind === "emergency");
        expect(lamps).toHaveLength(3);
        const converted = lamps.filter((a) => a.id !== "e0");
        for (const lamp of converted) {
            expect(lamp.color).toBe(mixHex(theme.emergency.color, kelvinToHex(theme.mainK, theme.whiteK), LARGE_EMERGENCY.whiteMix));
            // Emergency-coloured lamps are the accent (round 2): emergencyPower of the lamp intensity.
            expect(lamp.intensity).toBeCloseTo(Math.max(candelaToThree(60), lampPower * LARGE_EMERGENCY.emergencyPower), 6);
            expect(lamp.intensity).toBeGreaterThanOrEqual(candelaToThree(60) - 1e-9);
            expect(lamp.fixture).toBe("strip"); // the fixture keeps its housing
            // Steady, so the bake adds their bounce light.
            expect(lamp.flicker).toBe("none");
            expect(lamp.bake).toBe(true);
        }
        // The wall beacon of the room keeps its pulse and, without high bays, its pool priority.
        const beacon = lamps.find((a) => a.id === "e0");
        expect(beacon.flicker).toBe(theme.emergency.flicker);
        expect(beacon.priority).toBe(0);
        // A small emergency room is unchanged: main fixtures off.
        const small = { ...hall, id: "small", area: 60, rects: [{ minX: 0, maxX: 10, minZ: 0, maxZ: 6 }], bounds: { minX: 0, maxX: 10, minZ: 0, maxZ: 6 }, center: { x: 5, z: 3 } };
        const smallList = enrichAnchors(anchors.map((a) => ({ ...a, roomId: "small", x: Math.min(a.x, 9), z: Math.min(a.z, 5) })), [small], theme, rng(3));
        expect(smallList.filter((a) => MAIN.has(a.kind)).every((a) => a.dead)).toBe(true);
    });

    // VIS-6: a boss arena = four high bay spots in the corners 9–12 m up plus wall beacons.
    // Its lamps carry the light of the whole room and hold the pool slots.
    function arenaFixture(lightProfile, ceilingY = 12) {
        const rect = { minX: 0, maxX: 28, minZ: 0, maxZ: 26 };
        const arena = {
            id: "arena", index: 0, kind: "boss", label: "ARÉNA", rects: [rect], bounds: { ...rect },
            center: { x: 14, z: 13 }, area: 728, floorY: 0, ceilingY, lightProfile, tags: [],
        };
        const anchors = [];
        [[2, 2], [26, 2], [2, 24], [26, 24]].forEach(([x, z], i) => anchors.push({
            id: `s${i}`, roomId: "arena", kind: "spot", x, y: ceilingY - 0.5, z, intensity: 4, range: 14, color: 0xffffff, flicker: "none",
        }));
        for (let i = 0; i < 12; i += 1) {
            anchors.push({ id: `e${i}`, roomId: "arena", kind: "emergency", x: 0.2, y: 3, z: 2 + i * 2, intensity: 1, range: 6, color: 0xff0000, flicker: "none" });
        }
        return { arena, anchors };
    }

    it("floods an emergency arena from its high bays (VIS-6)", () => {
        const { arena, anchors } = arenaFixture("emergency");
        const theme = themeForLevel(5);
        const list = enrichAnchors(anchors, [arena], theme, rng(7));
        expect(list.every((a) => !a.dead && a.intensity > 0)).toBe(true);
        const bays = list.filter((a) => a.id.startsWith("s"));
        // Round 2: keepShare of the high bays (2 of 4) keep their white light, one of them
        // flickers; the emergency-coloured lamps are the accent.
        const kept = bays.filter((a) => a.kind === "spot");
        expect(kept).toHaveLength(Math.max(1, Math.round(LARGE_EMERGENCY.keepShare * 4)));
        expect(kept).toHaveLength(2);
        expect(kept.filter((a) => a.flicker === "faulty")).toHaveLength(1);
        expect(kept.filter((a) => a.flicker === "none")).toHaveLength(1);
        // floodE × area / 4 lamps, not above maxFloorE × h².
        const lampPower = Math.min(LARGE_EMERGENCY.floodE * 728 / 4, mountIntensity(LARGE_EMERGENCY.maxFloorE, 11.5));
        expect(lampPower).toBeGreaterThan(150);
        for (const lamp of kept) {
            expect(lamp.intensity).toBeCloseTo(lampPower * LARGE_EMERGENCY.keepPower, 6);
            expect(lamp.color).toBe(kelvinToHex(theme.mainK, theme.whiteK));
        }
        const lamps = bays.filter((a) => a.kind === "emergency");
        expect(lamps).toHaveLength(2);
        // White light carries at least as much as the emergency colour.
        expect(kept[0].intensity).toBeGreaterThan(lamps[0].intensity);
        const diagonal = Math.hypot(28, 26);
        for (const lamp of bays) {
            // Every high bay reaches across the room and outranks the wall beacons in the pool.
            expect(lamp.range).toBeCloseTo(Math.min(HIGH_BAY.maxRange, LARGE_ROOM.rangeDiagonal * diagonal), 6);
            expect(lamp.priority).toBeGreaterThanOrEqual(LARGE_ROOM.floodPriority);
            expect(lamp.fixture).toBe("highbay");
        }
        for (const lamp of lamps) {
            expect(lamp.intensity).toBeCloseTo(lampPower * LARGE_EMERGENCY.emergencyPower, 6);
            expect(lamp.color).toBe(mixHex(theme.emergency.color, kelvinToHex(theme.mainK, theme.whiteK), LARGE_EMERGENCY.whiteMix));
            expect(lamp.flicker).toBe("none");
            expect(lamp.bake).toBe(true);
        }
        const beacons = list.filter((a) => a.id.startsWith("e"));
        expect(beacons).toHaveLength(12);
        for (const beacon of beacons) {
            expect(beacon.priority).toBe(LARGE_ROOM.beaconPriority);
            expect(beacon.intensity).toBeCloseTo(candelaToThree(theme.emergency.cd), 10);
            expect(beacon.flicker).toBe(theme.emergency.flicker);
        }
        // Works without the wall beacons too (V2).
        const bare = enrichAnchors(anchors.filter((a) => a.kind === "spot"), [arena], theme, rng(7));
        expect(bare.filter((a) => a.kind === "emergency")).toHaveLength(2);
        expect(bare.every((a) => a.intensity > 0)).toBe(true);
    });

    it("sizes the high bays of a large room by its area (VIS-6)", () => {
        const { arena, anchors } = arenaFixture("normal");
        const theme = { ...themeForLevel(9), deadRatio: 0, faultyRatio: 0 };
        const list = enrichAnchors(anchors, [arena], theme, rng(7));
        const bays = list.filter((a) => a.kind === "spot");
        expect(bays).toHaveLength(4);
        const flood = LARGE_ROOM.spotAreaGain * theme.floorE * 728 / 4;
        expect(flood).toBeGreaterThan(mountIntensity(theme.floorE, 11.5) * HIGH_BAY.mountShare);
        for (const bay of bays) {
            expect(bay.intensity).toBeCloseTo(flood, 6);
            expect(bay.priority).toBeGreaterThanOrEqual(LARGE_ROOM.floodPriority);
        }
        expect(list.filter((a) => a.kind === "emergency").every((a) => a.priority === LARGE_ROOM.beaconPriority)).toBe(true);
        // A small room keeps the per-fixture photometry and the plain priorities.
        const room = makeRoom(1);
        const small = enrichAnchors(anchorsFor(room, { ceilings: 0, walls: 0, emergency: 1, consoles: 0, spots: 1 }), [room], theme, rng(7));
        expect(small.find((a) => a.kind === "spot").priority).toBe(1);
        expect(small.find((a) => a.kind === "emergency").priority).toBe(0);
    });

    it("mixes sRGB hex colours per channel", () => {
        expect(mixHex(0xff0000, 0x0000ff, 0)).toBe(0xff0000);
        expect(mixHex(0xff0000, 0x0000ff, 1)).toBe(0x0000ff);
        expect(mixHex(0xff8a2a, 0xffffff, 0.4)).toBe(0xffb97f);
    });

    it("raises the faulty share for flicker rooms and damaged tags", () => {
        const flicker = makeRoom(0, { lightProfile: "flicker" });
        const damaged = makeRoom(1, { tags: ["damaged"] });
        const anchors = [
            ...anchorsFor(flicker, { ceilings: 10, walls: 0, emergency: 0, consoles: 0 }),
            ...anchorsFor(damaged, { ceilings: 10, walls: 0, emergency: 0, consoles: 0 }),
        ];
        const theme = { ...themeForLevel(3), deadRatio: 0 };
        const out = groupByRoom(enrichAnchors(anchors, [flicker, damaged], theme, rng(5)));
        expect(out.get(flicker.id).filter((a) => a.flicker === "faulty")).toHaveLength(7);
        const damagedFaulty = out.get(damaged.id).filter((a) => a.flicker === "faulty").length;
        expect(Math.abs(damagedFaulty - (theme.faultyRatio + 0.3) * 10)).toBeLessThanOrEqual(1);
    });

    it("lights the reactor core and the boss room centre with priority 2", () => {
        const reactor = makeRoom(0, { kind: "reactor" });
        const boss = makeRoom(1, { kind: "boss" });
        const anchors = [
            ...anchorsFor(reactor, { ceilings: 5, walls: 1, emergency: 1, consoles: 0 }),
            ...anchorsFor(boss, { ceilings: 5, walls: 0, emergency: 0, consoles: 0 }),
        ];
        const theme = { ...themeForLevel(9), deadRatio: 0, faultyRatio: 0 };
        const out = groupByRoom(enrichAnchors(anchors, [reactor, boss], theme, rng(9)));
        const cores = out.get(reactor.id).filter((a) => a.fixture === "core");
        expect(cores).toHaveLength(1);
        expect(cores[0]).toMatchObject({ priority: 2, range: 18, color: ANCHOR_LIGHTING.core.color, dead: false });
        expect(cores[0].intensity).toBeCloseTo(36, 10);
        const bossTop = out.get(boss.id).filter((a) => a.priority === 2);
        expect(bossTop).toHaveLength(1);
        const nearest = Math.min(...out.get(boss.id).map((a) => Math.abs(a.x - boss.center.x)));
        expect(Math.abs(bossTop[0].x - boss.center.x)).toBe(nearest);
    });

    it("uses theme room overrides (greenhouse grow light, hangar high bays)", () => {
        const greenhouse = makeRoom(0, { kind: "greenhouse" });
        const ghAnchors = anchorsFor(greenhouse, { ceilings: 8, walls: 0, emergency: 0, consoles: 0 });
        const gh = enrichAnchors(ghAnchors, [greenhouse], { ...themeForLevel(4), deadRatio: 0, faultyRatio: 0 }, rng(2));
        // VIS-9: ratio 0.3 (was 0.5) → round(0.3 × 8) = 2 grow lights, the rest stays work white.
        expect(gh.filter((a) => a.color === 0xff4fd8)).toHaveLength(2);

        const hangar = makeRoom(1, { kind: "hangar", ceilingY: 10 });
        const hAnchors = anchorsFor(hangar, { ceilings: 3, walls: 0, emergency: 0, consoles: 0 });
        const theme = { ...themeForLevel(7), deadRatio: 0, faultyRatio: 0, accentRatio: 0 };
        const h = enrichAnchors(hAnchors, [hangar], theme, rng(2));
        for (const anchor of h) {
            expect(anchor.fixture).toBe("highbay");
            // Round 2: sodium high bays at 3000 K against the sector's white point (was 2200 K).
            expect(anchor.color).toBe(kelvinToHex(3000, theme.whiteK));
            expect(anchor.intensity).toBeCloseTo(mountIntensity(0.8, 10 - 0.22), 10);
        }
    });

    it("burns a share of the working ceiling fixtures at the accent temperature (round 2)", () => {
        const room = makeRoom(0, { ceilingY: 4.8 });
        const anchors = anchorsFor(room, { ceilings: 40, walls: 0, emergency: 0, consoles: 0 });
        const theme = { ...themeForLevel(9), deadRatio: 0, faultyRatio: 0 };
        expect(theme.accentK).toBeGreaterThan(theme.mainK);
        expect(theme.whiteK).toBeGreaterThan(theme.mainK); // partial adaptation: 2700 K reads as warm white
        expect(theme.whiteK).toBeLessThan(5500);
        const out = enrichAnchors(anchors, [room], theme, rng(4));
        const main = kelvinToHex(theme.mainK, theme.whiteK);
        const accent = kelvinToHex(theme.accentK, theme.whiteK);
        expect(accent).not.toBe(main);
        const accents = out.filter((a) => a.color === accent);
        expect(out.filter((a) => a.color === main).length + accents.length).toBe(40);
        // A hash share around accentRatio (0.3), the same for every rng seed.
        expect(accents.length).toBeGreaterThanOrEqual(5);
        expect(accents.length).toBeLessThanOrEqual(20);
        const again = enrichAnchors(anchors, [room], theme, rng(99));
        expect(again.filter((a) => a.color === accent).map((a) => a.id)).toEqual(accents.map((a) => a.id));
        // The warm main light is no longer a saturated orange: red / blue of its sRGB colour ≤ 2.
        expect(((main >> 16) & 255) / Math.max(1, main & 255)).toBeLessThanOrEqual(2);
    });

    it("marks only steady, living anchors for baking", () => {
        const { rooms, anchors } = fixture();
        const out = enrichAnchors(anchors, rooms, themeForLevel(9), rng(77));
        for (const anchor of out) {
            expect(anchor.bake).toBe(anchor.flicker === "none" && !anchor.dead);
            if (anchor.dead) {
                expect(anchor.intensity).toBe(0);
            }
            expect(anchor.phase).toBeGreaterThanOrEqual(0);
            expect(anchor.phase).toBeLessThan(1);
        }
    });

    it("accepts anchors without a known room and a plain random function", () => {
        const anchors = anchorsFor(makeRoom(3), { ceilings: 2, walls: 1, emergency: 0, consoles: 0 })
            .map((a) => ({ ...a, roomId: "missing-room" }));
        const out = enrichAnchors(anchors, [], themeForLevel(1), mulberry32(4));
        expect(out).toHaveLength(3);
        expect(out.every((a) => Number.isFinite(a.intensity))).toBe(true);
        expect(enrichAnchors([], [], themeForLevel(1), mulberry32(4))).toEqual([]);
        expect(() => enrichAnchors(anchors, [], themeForLevel(1), {})).toThrow();
    });

    it("ignores internal edges of L-shaped rooms when finding the wall normal", () => {
        const room = {
            id: "l",
            rects: [
                { minX: 0, maxX: 10, minZ: 0, maxZ: 4 },
                { minX: 0, maxX: 4, minZ: 4, maxZ: 10 },
            ],
        };
        // Close to z = 4, which is internal for x < 4: the wall at x = 0 wins.
        expect(inwardWallNormal(room, 0.3, 3.8)).toEqual({ x: 1, z: 0 });
        // For x > 4 the edge z = 4 is a real wall facing -Z.
        expect(inwardWallNormal(room, 7, 3.9)).toEqual({ x: 0, z: -1 });
        expect(inwardWallNormal({ id: "empty" }, 0, 0)).toBeNull();
    });
});
