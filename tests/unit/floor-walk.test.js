import { describe, expect, it } from "vitest";
import { LEVEL_CONFIGS } from "../../app/static/js/config.js";
import {
    findCornerBreaches,
    findFloorHoles,
    findWallBreaches,
    isOnWalkableFloor,
    sampleWalkableGrid,
} from "../../app/static/js/floor-walk.js";
import { buildStationLayout } from "../../app/static/js/station-layout.js";

describe("floor walkability v5.1", () => {
    it("marks ring corridor and central hub walkable", () => {
        const layout = buildStationLayout({ modules: [{ angle: 0, type: "lab" }] });
        expect(isOnWalkableFloor(0, layout.ring.radius, layout)).toBe(true);
        expect(isOnWalkableFloor(0, 0, layout)).toBe(true);
        // Void between hub and ring (off tunnel axis) stays non-walkable.
        expect(isOnWalkableFloor(8, 8, layout)).toBe(false);
    });

    it("finds dense walkable samples with zero analytical holes on all 9 layouts", () => {
        LEVEL_CONFIGS.forEach((config) => {
            const layout = buildStationLayout(config.layout || {});
            const result = findFloorHoles(layout, { step: 1.0, margin: 0.35 });
            expect(result.samples).toBeGreaterThan(80);
            expect(result.holes).toEqual([]);
        });
    });

    it("includes dock tunnels connected to modules and hub tunnels", () => {
        const layout = buildStationLayout({
            modules: [{ angle: 0, type: "hangar" }],
        });
        const samples = sampleWalkableGrid(layout, 1.2, 0.2);
        const tunnelish = samples.filter((point) => {
            const r = Math.hypot(point.x, point.z);
            return r > layout.ring.radius + layout.params.corridorWidth / 2 + 1;
        });
        expect(tunnelish.length).toBeGreaterThan(5);
        const hubTunnelish = samples.filter((point) => {
            const r = Math.hypot(point.x, point.z);
            return r > 2 && r < layout.ring.inner - 0.5 && Math.abs(point.x) < 2;
        });
        expect(hubTunnelish.length).toBeGreaterThan(2);
    });

    it("reports no radial wall breaches and sealed corners on all levels", () => {
        LEVEL_CONFIGS.forEach((config) => {
            const layout = buildStationLayout(config.layout || {});
            const result = findWallBreaches(layout, { step: 1.6 });
            expect(result.breaches, config.name).toEqual([]);
            const corners = findCornerBreaches(layout, { density: 9 });
            expect(corners.breaches, config.name).toEqual([]);
        });
    });
});
