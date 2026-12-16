// Incremental string pulling + pure pursuit with corner rounding and arrival
// (doc 03, 5.3). Pure module: line tests come in as a callback.

import { clamp, len2 } from "./math.js";
import { PATH_FOLLOW } from "./defaults.js";

/**
 * From waypoint `from` scans forward over at most `maxAhead` waypoints
 * (from, from+1, …) and returns the farthest one reachable by consecutive clear
 * thick lines from (px, pz). Stops at the first blocked waypoint, so it never
 * skips a waypoint hidden behind an obstacle. `clear(ax, az, bx, bz, r)` → bool.
 * out.index = chosen waypoint, out.rays = line tests used.
 */
export function stringPull(px, pz, xs, zs, from, count, radius, clear, maxAhead = PATH_FOLLOW.maxPullWaypoints, out = { index: 0, rays: 0 }) {
    out.index = from;
    out.rays = 0;
    if (from >= count - 1) return out;
    const last = Math.min(count - 1, from + maxAhead - 1);
    for (let index = from + 1; index <= last; index += 1) {
        out.rays += 1;
        if (!clear(px, pz, xs[index], zs[index], radius)) break;
        out.index = index;
    }
    return out;
}

/** Lookahead distance L = clamp(0.5·speed, 1.2, 3.5). */
export function lookaheadDistance(speed) {
    return clamp(PATH_FOLLOW.lookaheadPerSpeed * speed, PATH_FOLLOW.lookaheadMin, PATH_FOLLOW.lookaheadMax);
}

/** Corner rounding radius max(0.8, 0.35·speed), never above the lookahead. */
export function cornerRadius(speed) {
    return Math.min(Math.max(PATH_FOLLOW.cornerMin, PATH_FOLLOW.cornerPerSpeed * speed), lookaheadDistance(speed));
}

/** Braking radius speed²/(2·decel) + 0.3. */
export function arrivalRadius(speed, decel) {
    return (speed * speed) / (2 * Math.max(1e-6, decel)) + PATH_FOLLOW.arrivalPadding;
}

/** Direct chase without the graph: player in LOS and the graph route is not much longer. */
export function canChaseDirectly(flowDistance, euclid, hasLos) {
    return Boolean(hasLos) && flowDistance <= PATH_FOLLOW.directChaseFactor * euclid + PATH_FOLLOW.directChaseSlack;
}

/** Predicted chase point player + v·0.25 s. */
export function predictTarget(px, pz, vx, vz, out, seconds = PATH_FOLLOW.predictSeconds) {
    out.x = px + vx * seconds;
    out.z = pz + vz * seconds;
    return out;
}

export class PathFollower {
    constructor(capacity = 32) {
        this.xs = new Float32Array(capacity);
        this.zs = new Float32Array(capacity);
        this.cum = new Float32Array(capacity); // path length from waypoint 0 to i
        this.count = 0;
        this.target = 0; // index of the waypoint the agent steers to (after string pulling)
        this.needsRepull = false;
        this.repullTimer = 0;
        this.done = true;
        // Largest corner-rounding radius of this route. Infinity = the speed rule (graph routes
        // through open floor); routes with legs planned on the walk grid hug the corners of
        // props and set a small one, or the waypoint behind a shelf end would count as passed
        // from 2 m away and the agent would head through the shelf (hotfix AI-2).
        this.maxCorner = Infinity;
        // Extra clearance of the caller's string pulling on this route (m). 0 = graph routes;
        // Infinity = no pulling at all: a route with walk-grid legs is already pulled by its
        // planner and hugs jambs and prop corners (enemy-manager._gridRoute).
        this.pullMargin = 0;
        this._pull = { index: 0, rays: 0 };
    }

    _ensure(capacity) {
        if (capacity <= this.xs.length) return;
        let size = this.xs.length;
        while (size < capacity) size *= 2;
        const xs = new Float32Array(size);
        const zs = new Float32Array(size);
        const cum = new Float32Array(size);
        xs.set(this.xs);
        zs.set(this.zs);
        cum.set(this.cum);
        this.xs = xs;
        this.zs = zs;
        this.cum = cum;
    }

    clear() {
        this.count = 0;
        this.target = 0;
        this.needsRepull = false;
        this.done = true;
    }

    _finishSet() {
        this.cum[0] = 0;
        for (let index = 1; index < this.count; index += 1) {
            this.cum[index] =
                this.cum[index - 1] + len2(this.xs[index] - this.xs[index - 1], this.zs[index] - this.zs[index - 1]);
        }
        this.target = 0;
        this.repullTimer = 0;
        this.needsRepull = this.count > 1;
        this.done = this.count === 0;
        this.maxCorner = Infinity;
        this.pullMargin = 0;
    }

    /** Copies `count` points from array-likes xs / zs. */
    setPoints(xs, zs, count = xs.length) {
        this._ensure(count + 1);
        for (let index = 0; index < count; index += 1) {
            this.xs[index] = xs[index];
            this.zs[index] = zs[index];
        }
        this.count = count;
        this._finishSet();
        return this;
    }

    /** Copies node positions nodes[from .. from+count) of a NavGraph. */
    setFromNodes(graph, nodes, count = nodes.length, from = 0) {
        const total = Math.max(0, Math.min(count, nodes.length - from));
        this._ensure(total + 1);
        for (let index = 0; index < total; index += 1) {
            const node = nodes[from + index];
            this.xs[index] = graph.x[node];
            this.zs[index] = graph.z[node];
        }
        this.count = total;
        this._finishSet();
        return this;
    }

    /** Rolling path from a flow field: startNode + up to `hops` next hops towards the player. */
    fillFromFlow(graph, pathService, sizeClass, startNode, hops = PATH_FOLLOW.flowHops) {
        this._ensure(hops + 2);
        let count = 0;
        let node = startNode;
        while (node >= 0 && count <= hops) {
            this.xs[count] = graph.x[node];
            this.zs[count] = graph.z[node];
            count += 1;
            node = pathService.flowNextHop(sizeClass, node);
        }
        this.count = count;
        this._finishSet();
        return this;
    }

    /** Appends an exact end point (e.g. the last known player position off the graph). */
    appendPoint(x, z) {
        this._ensure(this.count + 1);
        const index = this.count;
        this.xs[index] = x;
        this.zs[index] = z;
        this.cum[index] = index > 0 ? this.cum[index - 1] + len2(x - this.xs[index - 1], z - this.zs[index - 1]) : 0;
        this.count += 1;
        this.done = false;
        return this;
    }

    /** Advances the repull timer; true when a string-pull test is due. */
    repullDue(dt, interval) {
        this.repullTimer += dt;
        return this.count > 1 && (this.needsRepull || this.repullTimer >= interval);
    }

    /** String pulls from the current target. Returns the number of line tests used. */
    repull(px, pz, radius, clear, maxAhead = PATH_FOLLOW.maxPullWaypoints) {
        this.repullTimer = 0;
        this.needsRepull = false;
        if (this.count === 0 || this.pullMargin === Infinity) return 0;
        const result = stringPull(px, pz, this.xs, this.zs, this.target, this.count, radius + this.pullMargin, clear, maxAhead, this._pull);
        this.target = result.index;
        return result.rays;
    }

    /** Remaining path length from (px, pz) via the target waypoint to the end. */
    remaining(px, pz) {
        if (this.count === 0) return 0;
        const t = this.target;
        return len2(this.xs[t] - px, this.zs[t] - pz) + (this.cum[this.count - 1] - this.cum[t]);
    }

    /**
     * Steering point for an agent at (px, pz) moving at `speed` with braking `decel`.
     * out: { x, z, speedScale (0..1), done, remaining }.
     */
    steer(px, pz, speed, decel, out, reachRadius = 0.35) {
        out.x = px;
        out.z = pz;
        out.speedScale = 0;
        out.remaining = 0;
        if (this.count === 0) {
            out.done = true;
            this.done = true;
            return out;
        }
        const lookahead = lookaheadDistance(speed);
        const corner = Math.min(cornerRadius(speed), this.maxCorner);
        const last = this.count - 1;

        // Waypoint advance: reached, or past the corner towards the next segment.
        let tx = this.xs[this.target];
        let tz = this.zs[this.target];
        let d = len2(tx - px, tz - pz);
        while (this.target < last) {
            const nx = this.xs[this.target + 1];
            const nz = this.zs[this.target + 1];
            const passed = d < corner && (px - tx) * (nx - tx) + (pz - tz) * (nz - tz) > 0;
            if (!(d <= reachRadius || passed)) break;
            this.target += 1;
            this.needsRepull = true;
            tx = nx;
            tz = nz;
            d = len2(tx - px, tz - pz);
        }

        const remaining = d + (this.cum[last] - this.cum[this.target]);
        out.remaining = remaining;
        if (this.target === last && d <= PATH_FOLLOW.arriveEpsilon) {
            out.x = tx;
            out.z = tz;
            out.done = true;
            this.done = true;
            return out;
        }
        out.done = false;
        this.done = false;

        if (this.target === last || d >= corner) {
            const reach = this.target === last ? d : Math.min(lookahead, d);
            const k = d > 1e-9 ? reach / d : 0;
            out.x = px + (tx - px) * k;
            out.z = pz + (tz - pz) * k;
        } else {
            // Inside the corner radius: slide the point along the next segments.
            let carry = corner - d;
            let ax = tx;
            let az = tz;
            let index = this.target;
            out.x = ax;
            out.z = az;
            while (carry > 0 && index < last) {
                const bx = this.xs[index + 1];
                const bz = this.zs[index + 1];
                const segment = len2(bx - ax, bz - az);
                if (segment >= carry) {
                    const k = segment > 1e-9 ? carry / segment : 0;
                    out.x = ax + (bx - ax) * k;
                    out.z = az + (bz - az) * k;
                    carry = 0;
                    break;
                }
                carry -= segment;
                ax = bx;
                az = bz;
                out.x = ax;
                out.z = az;
                index += 1;
            }
        }

        const brake = arrivalRadius(speed, decel);
        out.speedScale = remaining < brake ? remaining / brake : 1;
        return out;
    }
}
