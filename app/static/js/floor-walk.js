/**
 * Analytical walkable footprint + integrity probes for v5.1 octagon + hub station.
 */

import { buildStationLayout } from "./station-layout.js";
import { worldToLocal } from "./collision.js";

export function pointInOrientedBox(x, z, cx, cz, halfW, halfD, yaw) {
    const dx = x - cx;
    const dz = z - cz;
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const localX = dx * cos - dz * sin;
    const localZ = dx * sin + dz * cos;
    return Math.abs(localX) <= halfW && Math.abs(localZ) <= halfD;
}

export function isOnWalkableFloor(x, z, layout) {
    const graph = layout?.ring && layout?.modules && layout?.tunnels
        ? layout
        : buildStationLayout(layout || {});

    for (const seg of graph.ring.segments) {
        const local = worldToLocal(x, z, { x: seg.cx, z: seg.cz, yaw: seg.yaw });
        if (
            Math.abs(local.x) <= seg.length / 2 + 0.12
            && Math.abs(local.z) <= seg.width / 2 + 0.12
        ) {
            return true;
        }
    }

    for (const corner of graph.ring.corners || []) {
        const local = worldToLocal(x, z, { x: corner.cx, z: corner.cz, yaw: corner.yaw });
        if (
            Math.abs(local.x) <= corner.length / 2 + 0.15
            && Math.abs(local.z) <= corner.width / 2 + 0.15
        ) {
            return true;
        }
    }

    for (const tunnel of graph.tunnels) {
        if (pointInOrientedBox(
            x,
            z,
            tunnel.cx,
            tunnel.cz,
            tunnel.width / 2 + 0.2,
            tunnel.length / 2 + 0.35,
            tunnel.yaw,
        )) {
            return true;
        }
    }

    for (const tunnel of graph.hubTunnels || []) {
        if (pointInOrientedBox(
            x,
            z,
            tunnel.cx,
            tunnel.cz,
            tunnel.width / 2 + 0.2,
            tunnel.length / 2 + 0.35,
            tunnel.yaw,
        )) {
            return true;
        }
    }

    if (graph.hub) {
        if (
            Math.abs(x - graph.hub.cx) <= graph.hub.radius + 0.25
            && Math.abs(z - graph.hub.cz) <= graph.hub.radius + 0.25
        ) {
            return true;
        }
    }

    for (const mod of graph.modules) {
        if (pointInOrientedBox(
            x,
            z,
            mod.center.x,
            mod.center.z,
            mod.radius + 0.25,
            mod.length / 2 + 0.4,
            mod.angle,
        )) {
            return true;
        }
    }

    return false;
}

export function sampleWalkableGrid(graph, step, margin) {
    const samples = [];
    const extent = graph.ring.hullRadius + 8;
    for (let x = -extent; x <= extent; x += step) {
        for (let z = -extent; z <= extent; z += step) {
            if (isOnWalkableFloor(x, z, graph)) {
                samples.push({ x, z });
            }
        }
    }
    graph.navNodes.forEach((node) => {
        if (isOnWalkableFloor(node.x, node.z, graph)) {
            samples.push({ x: node.x, z: node.z });
        }
    });
    return samples;
}

export function findFloorHoles(layout, options = {}) {
    const graph = layout?.ring ? layout : buildStationLayout(layout || {});
    const step = options.step ?? 1.1;
    const margin = options.margin ?? 0.35;
    const samples = sampleWalkableGrid(graph, step, margin);
    const holes = [];
    graph.navNodes.forEach((node) => {
        if (node.kind === "start") return;
        if (!isOnWalkableFloor(node.x, node.z, graph)) {
            holes.push({ x: node.x, z: node.z, reason: "nav-not-walkable" });
        }
    });
    return { samples: samples.length, holes };
}

function nearOutwardDock(graph, point) {
    return graph.tunnels.some((tunnel) => {
        let delta = Math.abs(Math.atan2(point.x, point.z) - tunnel.angle);
        if (delta > Math.PI) delta = Math.PI * 2 - delta;
        return delta < graph.ring.thetaStep * 0.55;
    });
}

/**
 * From walkable ring points cast outward. Dock wedges are excluded (tunnel continues).
 * Non-dock samples must hit the outer wall band before the hull.
 */
export function findWallBreaches(layout, options = {}) {
    const graph = layout?.ring ? layout : buildStationLayout(layout || {});
    const step = options.step ?? 1.6;
    const samples = sampleWalkableGrid(graph, step, 0.45);
    const breaches = [];
    const hull = graph.ring.hullRadius;

    samples.forEach((point) => {
        const r0 = Math.hypot(point.x, point.z) || 1;
        if (r0 < graph.ring.inner - 0.3 || r0 > graph.ring.outer + 0.3) return;
        if (nearOutwardDock(graph, point)) return;

        const dirX = point.x / r0;
        const dirZ = point.z / r0;
        let escaped = true;
        for (let distance = 0.4; distance <= hull + 1; distance += 0.35) {
            const x = point.x + dirX * distance;
            const z = point.z + dirZ * distance;
            const rr = Math.hypot(x, z);
            if (rr >= graph.ring.outer - 0.25 && rr <= graph.ring.outer + 1.1) {
                escaped = false;
                break;
            }
            // Corner outer plugs extend past the nominal outer radius.
            if (hitsCornerOuterSeal(graph, x, z)) {
                escaped = false;
                break;
            }
            if (rr > hull) break;
        }
        if (escaped) breaches.push(point);
    });

    return { samples: samples.length, breaches };
}

function hitsCornerOuterSeal(graph, x, z) {
    for (const corner of graph.ring.corners || []) {
        const local = worldToLocal(x, z, { x: corner.cx, z: corner.cz, yaw: corner.yaw });
        const halfAlong = (corner.outerWallLength || corner.length) / 2 + 0.2;
        const outerFace = corner.width / 2;
        const plugDepth = corner.cornerOuterPlug?.depth ?? 0;
        if (
            Math.abs(local.x) <= halfAlong
            && local.z >= outerFace - 0.15
            && local.z <= outerFace + 0.55 + plugDepth + 0.2
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Dense outward probes focused on ring corners (where v5 left gaps).
 * Casts from just inside the corridor through the outer corner joint.
 */
export function findCornerBreaches(layout, options = {}) {
    const graph = layout?.ring ? layout : buildStationLayout(layout || {});
    const density = options.density ?? 7;
    const breaches = [];
    const hull = graph.ring.hullRadius;
    const corners = graph.ring.corners || [];

    corners.forEach((corner) => {
        for (let i = 0; i < density; i += 1) {
            const t = (i / (density - 1) - 0.5) * corner.length * 0.85;
            const localStart = { x: t, z: 0 };
            const cos = Math.cos(corner.yaw);
            const sin = Math.sin(corner.yaw);
            const startX = corner.cx + localStart.x * cos + localStart.z * sin;
            const startZ = corner.cz - localStart.x * sin + localStart.z * cos;
            const dirX = Math.sin(corner.yaw);
            const dirZ = Math.cos(corner.yaw);

            let sealed = false;
            for (let distance = 0.2; distance <= hull + 1.5; distance += 0.2) {
                const x = startX + dirX * distance;
                const z = startZ + dirZ * distance;
                const rr = Math.hypot(x, z);
                if (hitsCornerOuterSeal(graph, x, z)) {
                    sealed = true;
                    break;
                }
                if (rr >= graph.ring.outer - 0.2 && rr <= graph.ring.outer + 1.4) {
                    sealed = true;
                    break;
                }
                if (rr > hull + 0.5) break;
            }
            if (!sealed) {
                breaches.push({
                    x: startX,
                    z: startZ,
                    cornerId: corner.id,
                    reason: "corner-escape",
                });
            }
        }
    });

    return { corners: corners.length, probes: corners.length * density, breaches };
}
