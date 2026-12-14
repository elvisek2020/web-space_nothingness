/**
 * v5.1 station layout — octagonal ring (8 AABB segments + corner joints),
 * outer docks/modules, central hub with inward radial tunnels, nav graph.
 * Single source of truth for geometry, navigation, and boss anchors.
 */

import { GAME_CONFIG, MIN_CEILING, STATION_DEFAULTS } from "./config.js";

const OPENING_WIDTH_RATIO = 0.72;
const OPENING_HEIGHT_RATIO = 0.78;
const HULL_OFFSET = 2.5;
const RING_SEGMENTS = 8;

function pointAt(angle, radius) {
    return {
        x: Math.sin(angle) * radius,
        z: Math.cos(angle) * radius,
    };
}

function dist2(a, b) {
    const dx = a.x - b.x;
    const dz = a.z - b.z;
    return dx * dx + dz * dz;
}

function snapAngleToOctant(angle) {
    const step = Math.PI / 4;
    return Math.round(angle / step) * step;
}

/**
 * @param {object} levelLayout - config.layout from LEVEL_CONFIGS
 */
export function buildStationLayout(levelLayout = {}) {
    const params = {
        ...STATION_DEFAULTS,
        ...levelLayout,
        ringSegments: RING_SEGMENTS,
        hubTunnelAngles: levelLayout.hubTunnelAngles || STATION_DEFAULTS.hubTunnelAngles,
    };
    const modulesSpec = levelLayout.modules || [];
    const {
        ringRadius,
        corridorWidth,
        tunnelLength,
        tunnelWidth,
        moduleLength,
        moduleRadius,
        partitionDepth,
        hubRadius,
    } = params;

    const thetaStep = (Math.PI * 2) / RING_SEGMENTS;
    // Chord length of regular octagon with apothem ringRadius.
    const segmentLength = 2 * ringRadius * Math.tan(Math.PI / RING_SEGMENTS);
    // Corner joint bridges the open ends; slightly shorter than corridor width (square turn).
    const cornerLength = corridorWidth * 0.92;
    // Outer wall must cover the wider exterior angle gap between segment chords.
    const outerChord = 2 * (ringRadius + corridorWidth / 2) * Math.tan(Math.PI / RING_SEGMENTS);
    const cornerOuterWallLength = Math.max(cornerLength, outerChord - segmentLength + cornerLength);
    const openingWidth = tunnelWidth * OPENING_WIDTH_RATIO;
    const openingHeight = MIN_CEILING * OPENING_HEIGHT_RATIO;
    const inner = ringRadius - corridorWidth / 2;
    const outer = ringRadius + corridorWidth / 2;

    const dockAngles = new Set(
        modulesSpec.map((spec) => snapAngleToOctant(spec.angle ?? 0)),
    );
    const hubTunnelAngles = [...params.hubTunnelAngles].map(snapAngleToOctant);
    const hubDockAngles = new Set(hubTunnelAngles);

    const segments = [];
    for (let index = 0; index < RING_SEGMENTS; index += 1) {
        const midAngle = index * thetaStep;
        const mid = pointAt(midAngle, ringRadius);
        const dockedOuter = [...dockAngles].some((angle) => angleNear(angle, midAngle));
        const dockedInner = [...hubDockAngles].some((angle) => angleNear(angle, midAngle));
        segments.push({
            id: `ring-seg-${index}`,
            kind: "ring",
            index,
            midAngle,
            yaw: midAngle,
            cx: mid.x,
            cz: mid.z,
            length: segmentLength,
            width: corridorWidth,
            openEnds: true,
            openOuter: dockedOuter,
            openInner: dockedInner,
            openingWidth: dockedOuter || dockedInner ? openingWidth : 0,
            hasWindow: index % 2 === 1 && !dockedOuter,
        });
    }

    const corners = [];
    for (let index = 0; index < RING_SEGMENTS; index += 1) {
        const cornerAngle = (index + 0.5) * thetaStep;
        const mid = pointAt(cornerAngle, ringRadius);
        corners.push({
            id: `ring-corner-${index}`,
            kind: "corner",
            index,
            midAngle: cornerAngle,
            yaw: cornerAngle,
            cx: mid.x,
            cz: mid.z,
            length: cornerLength,
            width: corridorWidth,
            openEnds: true,
            openOuter: false,
            openInner: false,
            openingWidth: 0,
            outerWallLength: cornerOuterWallLength,
            innerWallLength: cornerLength,
            cornerOuterPlug: {
                width: Math.max(2.4, cornerOuterWallLength * 0.55),
                depth: 1.35,
            },
            cornerInnerPlug: {
                width: Math.max(1.8, cornerLength * 0.7),
                depth: 0.85,
            },
            prevSegmentId: `ring-seg-${index}`,
            nextSegmentId: `ring-seg-${(index + 1) % RING_SEGMENTS}`,
        });
    }

    const tunnels = [];
    const modules = [];
    modulesSpec.forEach((spec, index) => {
        const angle = snapAngleToOctant(spec.angle ?? 0);
        const startR = outer - 0.15;
        const endR = startR + tunnelLength;
        const midR = (startR + endR) / 2;
        const tunnelMid = pointAt(angle, midR);
        const portalR = startR + partitionDepth;
        const portal = pointAt(angle, portalR);
        const centerR = outer + tunnelLength + moduleLength / 2 + 0.5;
        const center = pointAt(angle, centerR);

        const tunnel = {
            id: `tunnel-${index}`,
            kind: "tunnel",
            moduleId: `module-${index}`,
            angle,
            yaw: angle,
            cx: tunnelMid.x,
            cz: tunnelMid.z,
            length: tunnelLength,
            width: tunnelWidth,
            startR,
            endR,
            midR,
            openEnds: true,
            openOuter: false,
            direction: "outward",
            opening: {
                x: portal.x,
                z: portal.z,
                yaw: angle,
                width: openingWidth,
                height: openingHeight,
                depth: 0.55,
                radius: portalR,
            },
        };
        tunnels.push(tunnel);

        modules.push({
            id: `module-${index}`,
            kind: "module",
            type: spec.type || "cargo",
            angle,
            yaw: angle,
            cx: center.x,
            cz: center.z,
            center: { x: center.x, y: GAME_CONFIG.player.height, z: center.z },
            centerR,
            length: moduleLength,
            width: moduleRadius * 2,
            radius: moduleRadius,
            portal: tunnel.opening,
            tunnelId: tunnel.id,
            isBoss: false,
            openEnds: false,
            openOuter: false,
            openInnerEnd: true,
        });
    });

    const hubTunnelLength = Math.max(2.5, inner - hubRadius - 0.35);
    const hubTunnels = [];
    hubTunnelAngles.forEach((angle, index) => {
        const startR = hubRadius + 0.08;
        const endR = startR + hubTunnelLength;
        const midR = (startR + endR) / 2;
        const tunnelMid = pointAt(angle, midR);
        const ringPortalR = inner - partitionDepth;
        const hubPortalR = hubRadius + partitionDepth * 0.5;
        const ringPortal = pointAt(angle, ringPortalR);
        const hubPortal = pointAt(angle, hubPortalR);

        hubTunnels.push({
            id: `hub-tunnel-${index}`,
            kind: "hub-tunnel",
            moduleId: "hub-core",
            angle,
            yaw: angle,
            cx: tunnelMid.x,
            cz: tunnelMid.z,
            length: hubTunnelLength,
            width: tunnelWidth,
            startR,
            endR,
            midR,
            openEnds: true,
            direction: "inward",
            opening: {
                x: ringPortal.x,
                z: ringPortal.z,
                yaw: angle,
                width: openingWidth,
                height: openingHeight,
                depth: 0.55,
                radius: ringPortalR,
            },
            hubOpening: {
                x: hubPortal.x,
                z: hubPortal.z,
                yaw: angle,
                width: openingWidth,
                height: openingHeight,
                depth: 0.55,
                radius: hubPortalR,
            },
        });
    });

    const hubSize = hubRadius * 2;
    const hub = {
        id: "hub-core",
        kind: "hub",
        type: "core",
        cx: 0,
        cz: 0,
        center: { x: 0, y: GAME_CONFIG.player.height, z: 0 },
        length: hubSize,
        width: hubSize,
        radius: hubRadius,
        yaw: 0,
        angle: 0,
        isBoss: Boolean(levelLayout.bossArena),
        // Tunnels at 0 and π open the ±Z faces of the yaw=0 radial segment.
        openInnerEnd: true,
        openOuterEnd: true,
        openingWidth,
        tunnelIds: hubTunnels.map((tunnel) => tunnel.id),
    };

    const startAngle = (modulesSpec[0] ? snapAngleToOctant(modulesSpec[0].angle ?? 0) : 0) + Math.PI;
    const startR = ringRadius - corridorWidth * 0.1;
    const playerStart = {
        x: Math.sin(startAngle) * startR,
        y: GAME_CONFIG.player.height,
        z: Math.cos(startAngle) * startR,
    };

    const navNodes = [];
    const pushNode = (id, kind, x, z, meta = {}) => {
        navNodes.push({ id, kind, x, z, ...meta });
    };

    segments.forEach((seg) => {
        pushNode(`nav-ring-${seg.index}`, "ring", seg.cx, seg.cz, { segmentId: seg.id });
    });
    corners.forEach((corner) => {
        pushNode(`nav-${corner.id}`, "corner", corner.cx, corner.cz, { cornerId: corner.id });
    });
    pushNode("nav-start", "start", playerStart.x, playerStart.z);
    pushNode("nav-hub", "hub", hub.center.x, hub.center.z, { moduleId: hub.id, isBoss: hub.isBoss });

    tunnels.forEach((tunnel) => {
        pushNode(`nav-${tunnel.id}-mid`, "tunnel", tunnel.cx, tunnel.cz, {
            tunnelId: tunnel.id,
            moduleId: tunnel.moduleId,
        });
        pushNode(`nav-${tunnel.id}-portal`, "portal", tunnel.opening.x, tunnel.opening.z, {
            tunnelId: tunnel.id,
            moduleId: tunnel.moduleId,
        });
    });

    hubTunnels.forEach((tunnel) => {
        pushNode(`nav-${tunnel.id}-mid`, "hub-tunnel", tunnel.cx, tunnel.cz, {
            tunnelId: tunnel.id,
            moduleId: tunnel.moduleId,
        });
        pushNode(`nav-${tunnel.id}-portal`, "portal", tunnel.opening.x, tunnel.opening.z, {
            tunnelId: tunnel.id,
            moduleId: tunnel.moduleId,
        });
        pushNode(`nav-${tunnel.id}-hub-portal`, "hub-portal", tunnel.hubOpening.x, tunnel.hubOpening.z, {
            tunnelId: tunnel.id,
            moduleId: tunnel.moduleId,
        });
    });

    modules.forEach((mod) => {
        pushNode(`nav-${mod.id}`, "module", mod.center.x, mod.center.z, {
            moduleId: mod.id,
            isBoss: mod.isBoss,
        });
    });

    const navEdges = [];
    const link = (a, b) => {
        navEdges.push([a, b]);
        navEdges.push([b, a]);
    };

    for (let index = 0; index < RING_SEGMENTS; index += 1) {
        const next = (index + 1) % RING_SEGMENTS;
        link(`nav-ring-${index}`, `nav-ring-corner-${index}`);
        link(`nav-ring-corner-${index}`, `nav-ring-${next}`);
    }
    // corner nav ids are nav-ring-corner-N from corners[].id = ring-corner-N
    // Fix: corners use id ring-corner-N → nav node is nav-ring-corner-N via `nav-${corner.id}`
    // Wait I used pushNode(`nav-${corner.id}`) so id is `nav-ring-corner-${index}` — good.
    // But link above uses `nav-ring-corner-${index}` which matches.

    link("nav-start", nearestRingNodeId(navNodes, playerStart));

    tunnels.forEach((tunnel) => {
        const ringNode = nearestRingNodeId(navNodes, { x: tunnel.cx, z: tunnel.cz });
        link(ringNode, `nav-${tunnel.id}-mid`);
        link(`nav-${tunnel.id}-mid`, `nav-${tunnel.id}-portal`);
        link(`nav-${tunnel.id}-portal`, `nav-${tunnel.moduleId}`);
    });

    hubTunnels.forEach((tunnel) => {
        const ringNode = nearestRingNodeId(navNodes, { x: tunnel.opening.x, z: tunnel.opening.z });
        link(ringNode, `nav-${tunnel.id}-portal`);
        link(`nav-${tunnel.id}-portal`, `nav-${tunnel.id}-mid`);
        link(`nav-${tunnel.id}-mid`, `nav-${tunnel.id}-hub-portal`);
        link(`nav-${tunnel.id}-hub-portal`, "nav-hub");
    });

    const bossAnchor = hub.isBoss
        ? { x: hub.center.x, y: 0, z: hub.center.z, moduleId: hub.id }
        : null;

    const graph = {
        params,
        architecture: "v5.1-octagon-hub",
        ring: {
            radius: ringRadius,
            inner,
            outer,
            corridorWidth,
            segments,
            corners,
            thetaStep,
            segmentLength,
            cornerLength,
            hullRadius: outer + HULL_OFFSET,
            ringSegments: RING_SEGMENTS,
        },
        tunnels,
        hubTunnels,
        hub,
        modules,
        playerStart,
        navNodes,
        navEdges,
        bossAnchor,
        hasBossArena: Boolean(levelLayout.bossArena),
        openingWidth,
        openingHeight,
        hullOffset: HULL_OFFSET,
    };

    graph.validate = () => validateStationLayout(graph);
    graph.reachableFrom = (nodeId) => bfsReachable(graph, nodeId);
    graph.nearestNavNode = (x, z, filter = null) => nearestNavNode(graph, x, z, filter);
    return Object.freeze(graph);
}

function angleNear(a, b, eps = 0.01) {
    let delta = Math.abs(a - b);
    if (delta > Math.PI) delta = Math.PI * 2 - delta;
    return delta < eps;
}

function nearestRingNodeId(navNodes, point) {
    let best = null;
    let bestDist = Infinity;
    navNodes.forEach((node) => {
        if (node.kind !== "ring") return;
        const d = dist2(node, point);
        if (d < bestDist) {
            bestDist = d;
            best = node.id;
        }
    });
    return best || "nav-ring-0";
}

export function nearestNavNode(graph, x, z, filter = null) {
    let best = null;
    let bestDist = Infinity;
    graph.navNodes.forEach((node) => {
        if (filter && !filter(node)) return;
        const d = dist2(node, { x, z });
        if (d < bestDist) {
            bestDist = d;
            best = node;
        }
    });
    return best;
}

export function bfsReachable(graph, startId) {
    const adj = new Map();
    graph.navEdges.forEach(([a, b]) => {
        if (!adj.has(a)) adj.set(a, []);
        adj.get(a).push(b);
    });
    const seen = new Set([startId]);
    const queue = [startId];
    while (queue.length) {
        const current = queue.shift();
        (adj.get(current) || []).forEach((next) => {
            if (seen.has(next)) return;
            seen.add(next);
            queue.push(next);
        });
    }
    return seen;
}

export function validateStationLayout(graph) {
    const errors = [];
    if (graph.ring.segments.length !== 8) errors.push("v5 ring must have 8 segments");
    if ((graph.ring.corners || []).length !== 8) errors.push("v5.1 ring must have 8 corner joints");
    if (graph.ring.outer <= graph.ring.inner) errors.push("invalid ring radii");
    if (graph.ring.segmentLength <= 0) errors.push("non-positive segment length");
    if (!graph.hub) errors.push("missing central hub");
    if ((graph.hubTunnels || []).length < 2) errors.push("hub needs at least 2 radial tunnels");

    graph.modules.forEach((mod) => {
        if (!mod.portal || mod.portal.width <= 0 || mod.portal.height <= 0) {
            errors.push(`module ${mod.id} missing valid portal opening`);
        }
        const step = Math.PI / 4;
        const snapped = Math.round(mod.angle / step) * step;
        if (Math.abs(mod.angle - snapped) > 1e-6) {
            errors.push(`module ${mod.id} angle not a multiple of π/4`);
        }
    });

    graph.tunnels.forEach((tunnel) => {
        if (tunnel.length <= 0 || tunnel.width <= 0) {
            errors.push(`tunnel ${tunnel.id} has non-positive size`);
        }
    });

    graph.hubTunnels.forEach((tunnel) => {
        if (tunnel.length <= 0 || tunnel.width <= 0) {
            errors.push(`hub tunnel ${tunnel.id} has non-positive size`);
        }
    });

    const startId = "nav-start";
    const reachable = bfsReachable(graph, startId);
    graph.modules.forEach((mod) => {
        if (!reachable.has(`nav-${mod.id}`)) {
            errors.push(`module ${mod.id} not reachable from player start`);
        }
    });

    if (!reachable.has("nav-hub")) {
        errors.push("central hub not reachable from player start");
    }
    graph.hubTunnels.forEach((tunnel) => {
        if (!reachable.has(`nav-${tunnel.id}-mid`)) {
            errors.push(`hub tunnel ${tunnel.id} not reachable from player start`);
        }
    });

    if (graph.hasBossArena) {
        if (!graph.bossAnchor) errors.push("bossArena requested but no bossAnchor");
        else if (graph.bossAnchor.moduleId !== "hub-core") {
            errors.push("bossAnchor must be central hub in v5.1");
        } else if (!reachable.has("nav-hub")) {
            errors.push("boss hub not reachable from player start");
        }
    }

    return {
        ok: errors.length === 0,
        errors,
        reachableCount: reachable.size,
        moduleCount: graph.modules.length,
        hubTunnelCount: graph.hubTunnels.length,
    };
}

export function isInsideModuleBounds(x, z, mod) {
    if (mod.kind === "hub") {
        return Math.abs(x) <= mod.radius + 0.25 && Math.abs(z) <= mod.radius + 0.25;
    }
    const dx = x - mod.center.x;
    const dz = z - mod.center.z;
    const cos = Math.cos(mod.angle);
    const sin = Math.sin(mod.angle);
    const localX = dx * cos - dz * sin;
    const localZ = dx * sin + dz * cos;
    return Math.abs(localX) <= mod.radius + 0.2 && Math.abs(localZ) <= mod.length / 2 + 0.4;
}

export { HULL_OFFSET, OPENING_WIDTH_RATIO, OPENING_HEIGHT_RATIO, RING_SEGMENTS };
