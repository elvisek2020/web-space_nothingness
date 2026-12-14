/**
 * Nav-graph routing for enemies: BFS over the station layout graph
 * (navNodes / navEdges from station-layout.js) instead of walking straight
 * into walls when the target is around a corner.
 */

export function buildAdjacency(navEdges = []) {
    const adjacency = new Map();
    navEdges.forEach(([from, to]) => {
        if (!adjacency.has(from)) adjacency.set(from, []);
        adjacency.get(from).push(to);
    });
    return adjacency;
}

/** Shortest path in hops between two node ids; [] when unreachable. */
export function shortestPath(adjacency, startId, goalId) {
    if (startId === goalId) return [startId];
    const previous = new Map([[startId, null]]);
    const queue = [startId];
    while (queue.length) {
        const current = queue.shift();
        for (const next of adjacency.get(current) || []) {
            if (previous.has(next)) continue;
            previous.set(next, current);
            if (next === goalId) {
                const path = [goalId];
                let step = current;
                while (step !== null) {
                    path.unshift(step);
                    step = previous.get(step);
                }
                return path;
            }
            queue.push(next);
        }
    }
    return [];
}

/**
 * Nearest node to (x, z). `isVisible(node)` lets callers prefer nodes with a
 * clear line from the point (falls back to the plain nearest node).
 */
export function nearestNode(nodes, x, z, isVisible = null) {
    let best = null;
    let bestDistance = Infinity;
    let bestVisible = null;
    let bestVisibleDistance = Infinity;
    nodes.forEach((node) => {
        const distance = Math.hypot(node.x - x, node.z - z);
        if (distance < bestDistance) {
            best = node;
            bestDistance = distance;
        }
        if (isVisible && distance < bestVisibleDistance && isVisible(node)) {
            bestVisible = node;
            bestVisibleDistance = distance;
        }
    });
    return bestVisible || best;
}

export class NavRouter {
    constructor(layoutGraph) {
        this.nodes = layoutGraph?.navNodes || [];
        this.byId = new Map(this.nodes.map((node) => [node.id, node]));
        this.adjacency = buildAdjacency(layoutGraph?.navEdges || []);
    }

    get ready() {
        return this.nodes.length > 1 && this.adjacency.size > 0;
    }

    /** Nearest node with a clear line from the point (checks only the `limit` closest). */
    _entryNode(point, isVisibleFrom, limit = 4) {
        const sorted = [...this.nodes].sort(
            (a, b) => Math.hypot(a.x - point.x, a.z - point.z) - Math.hypot(b.x - point.x, b.z - point.z),
        );
        if (!isVisibleFrom) return sorted[0] || null;
        return sorted.slice(0, limit).find((node) => isVisibleFrom(point, node)) || sorted[0] || null;
    }

    /** Waypoints (node positions) from `from` towards `to`, excluding the start node. */
    route(from, to, isVisibleFrom = null) {
        if (!this.ready) return [];
        const start = this._entryNode(from, isVisibleFrom);
        const goal = this._entryNode(to, isVisibleFrom);
        if (!start || !goal) return [];
        const ids = shortestPath(this.adjacency, start.id, goal.id);
        if (!ids.length) return [];
        const waypoints = ids.map((id) => this.byId.get(id)).map((node) => ({ x: node.x, z: node.z }));
        // Skip the start node when we are already next to it.
        if (waypoints.length > 1 && Math.hypot(waypoints[0].x - from.x, waypoints[0].z - from.z) < 1.5) {
            waypoints.shift();
        }
        return waypoints;
    }
}
