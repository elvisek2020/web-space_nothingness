import { describe, expect, it } from "vitest";
import { AI_SUBSTATES, ROLE, TACTICS } from "../../app/static/js/ai/behavior-defaults.js";
import { NODE_TAG } from "../../app/static/js/ai/defaults.js";
import { headingTowards, wrapAngle } from "../../app/static/js/ai/math.js";
import { PathService } from "../../app/static/js/ai/path-service.js";
import { createMemory, markVisited } from "../../app/static/js/ai/senses.js";
import { PLAYER_TARGET, SquadBoard, TOKEN_KIND } from "../../app/static/js/ai/squad.js";
import { Tactics, assignSlots, surroundSlots } from "../../app/static/js/ai/tactics.js";
import { createRng } from "../../app/static/js/core/rng.js";
import { mulberry32 } from "./ai-helpers.js";
import { ringStation, roomGrid } from "./ai-station-helpers.js";

const DEG = Math.PI / 180;

describe("attack tokens (doc 03, 8.6)", () => {
    it("never hands out more than N tokens, over a long random fight", () => {
        const board = new SquadBoard();
        const rng = mulberry32(11);
        const agents = Array.from({ length: 10 }, (_, id) => ({ id, wants: false, attackUntil: -1 }));
        let granted = 0;
        for (let step = 0; step < 4000; step += 1) {
            const now = step * 0.05;
            agents.forEach((agent) => {
                if (agent.attackUntil > now) return;
                if (agent.attackUntil >= 0 && agent.attackUntil <= now) {
                    board.releaseToken(PLAYER_TARGET, agent.id, now);
                    agent.attackUntil = -1;
                    agent.wants = false;
                }
                if (!agent.wants && rng() < 0.05) agent.wants = true;
                if (agent.wants && board.requestToken(PLAYER_TARGET, agent.id, TOKEN_KIND.MELEE, now)) {
                    granted += 1;
                    agent.wants = false;
                    agent.attackUntil = now + 0.4 + rng() * 0.8;
                }
            });
            const holding = agents.filter((agent) => board.holdsToken(PLAYER_TARGET, agent.id)).length;
            expect(holding).toBeLessThanOrEqual(2);
            expect(board.activeTokens(PLAYER_TARGET, TOKEN_KIND.MELEE, now)).toBeLessThanOrEqual(2);
        }
        expect(granted).toBeGreaterThan(100);
    });

    it("a freed token goes to whoever waited longest, after a 0.6 s hold", () => {
        const board = new SquadBoard();
        const melee = TOKEN_KIND.MELEE;
        expect(board.requestToken(PLAYER_TARGET, 1, melee, 0)).toBe(true);
        expect(board.requestToken(PLAYER_TARGET, 2, melee, 0)).toBe(true);
        let now = 0;
        // 3 queues first, 4 second; both keep asking every 0.1 s.
        for (; now < 1; now += 0.1) {
            expect(board.requestToken(PLAYER_TARGET, 3, melee, now)).toBe(false);
            expect(board.requestToken(PLAYER_TARGET, 4, melee, now + 0.01)).toBe(false);
        }
        board.releaseToken(PLAYER_TARGET, 1, 1);
        expect(board.requestToken(PLAYER_TARGET, 4, melee, 1.5)).toBe(false); // still blocked (hold)
        expect(board.activeTokens(PLAYER_TARGET, melee, 1.5)).toBe(2);
        expect(board.requestToken(PLAYER_TARGET, 3, melee, 1.5)).toBe(false);
        // Free at 1.6: 4 asks first but 3 has waited longer.
        expect(board.requestToken(PLAYER_TARGET, 4, melee, 1.65)).toBe(false);
        expect(board.requestToken(PLAYER_TARGET, 3, melee, 1.66)).toBe(true);
        board.releaseToken(PLAYER_TARGET, 2, 1.7);
        expect(board.requestToken(PLAYER_TARGET, 4, melee, 2.31)).toBe(true);
        expect(board.holdsToken(PLAYER_TARGET, 3)).toBe(true);
        expect(board.holdsToken(PLAYER_TARGET, 1)).toBe(false);
    });

    it("a waiter that stops asking leaves the queue after 1 s", () => {
        const board = new SquadBoard();
        board.requestToken(PLAYER_TARGET, 1, TOKEN_KIND.MELEE, 0);
        board.requestToken(PLAYER_TARGET, 2, TOKEN_KIND.MELEE, 0);
        board.requestToken(PLAYER_TARGET, 3, TOKEN_KIND.MELEE, 0); // queues, then wanders off
        board.requestToken(PLAYER_TARGET, 4, TOKEN_KIND.MELEE, 0.5);
        board.releaseToken(PLAYER_TARGET, 1, 0.5);
        expect(board.requestToken(PLAYER_TARGET, 4, TOKEN_KIND.MELEE, 1.2)).toBe(true);
    });

    it("sectors 5–9 allow 3 melee tokens, ranged tokens are a separate pool of 2, remove() frees at once", () => {
        const board = new SquadBoard();
        board.setSector(5);
        expect([1, 2, 3, 4].map((id) => board.requestToken(PLAYER_TARGET, id, TOKEN_KIND.MELEE, 0))).toEqual([
            true,
            true,
            true,
            false,
        ]);
        expect([5, 6, 7].map((id) => board.requestToken(PLAYER_TARGET, id, TOKEN_KIND.RANGED, 0))).toEqual([true, true, false]);
        board.remove(1);
        expect(board.requestToken(PLAYER_TARGET, 4, TOKEN_KIND.MELEE, 0.1)).toBe(true);
        board.setSector(2);
        expect(board.meleeTokens).toBe(2);
    });
});

describe("squads: roles, shared target, search split", () => {
    function agent(id, x, overrides = {}) {
        return {
            id,
            dead: false,
            pos: { x, z: 0 },
            aiSub: AI_SUBSTATES.CHASE,
            role: ROLE.NONE,
            profile: { attackKind: "melee", preferredRole: "presser" },
            ...overrides,
        };
    }

    it("names one flanker per 3 pursuers (preferred flanker first), the closest pursuer presses", () => {
        const board = new SquadBoard();
        const agents = [
            agent(0, 3),
            agent(1, 6),
            agent(2, 9, { profile: { attackKind: "melee", preferredRole: "flanker" } }),
            agent(3, 12),
            agent(4, 5, { profile: { attackKind: "ranged", preferredRole: "ranged" } }),
            agent(5, 7, { profile: { attackKind: "none", preferredRole: "support" } }),
            agent(6, 20, { aiSub: AI_SUBSTATES.PATROL }),
        ];
        const squad = board.create(agents.map((a) => a.id));
        const ctx = { getAgent: (id) => agents[id], player: { x: 0, z: 0 }, playerRoomDoors: 2, now: 0 };
        board.assignRoles(squad, ctx);
        expect(agents.map((a) => a.role)).toEqual([
            ROLE.PRESSER,
            ROLE.PRESSER,
            ROLE.FLANKER,
            ROLE.PRESSER,
            ROLE.RANGED,
            ROLE.SUPPORT,
            ROLE.NONE,
        ]);
        expect(board.presserOf(squad)).toBe(0);
        // One door into the player's room: nobody flanks.
        board.assignRoles(squad, { ...ctx, playerRoomDoors: 1 });
        expect(agents.filter((a) => a.role === ROLE.FLANKER)).toHaveLength(0);
        // A failed flank keeps the agent out of the role for 5 s.
        board.assignRoles(squad, ctx);
        board.reportFlankFailed(2, 0);
        board.assignRoles(squad, { ...ctx, now: 1 });
        expect(agents[2].role).toBe(ROLE.PRESSER);
        expect(agents.filter((a) => a.role === ROLE.FLANKER)).toHaveLength(1);
        // The new flanker keeps its role (sticky, no flapping); once it stops
        // pursuing, the preferred flanker is eligible again after the cooldown.
        const sticky = agents.find((a) => a.role === ROLE.FLANKER);
        board.assignRoles(squad, { ...ctx, now: 6 });
        expect(sticky.role).toBe(ROLE.FLANKER);
        sticky.aiSub = AI_SUBSTATES.SEARCH;
        board.assignRoles(squad, { ...ctx, now: 6.2 });
        expect(agents[2].role).toBe(ROLE.FLANKER);
    });

    it("membership, shared target, nearest squad by graph and split search claims", () => {
        const { graph, roomNodes } = roomGrid(3, 1);
        const board = new SquadBoard();
        const a = board.create([1, 2]);
        const b = board.create([3]);
        expect(board.squadOf(2)).toBe(a);
        board.shareTarget(a, 5, 6, 7, 1.5);
        expect(board.target(a)).toMatchObject({ valid: true, x: 5, z: 6, node: 7, t: 1.5 });
        const nodeOf = { 1: roomNodes[0][4], 2: roomNodes[0][4], 3: roomNodes[2][4] };
        expect(board.nearestSquad(graph, roomNodes[0][0], (id) => nodeOf[id])).toBe(a);
        expect(board.nearestSquad(graph, roomNodes[2][0], (id) => nodeOf[id])).toBe(b);
        expect(board.nearestSquad(graph, roomNodes[1][4], (id) => nodeOf[id], 5)).toBe(-1);
        expect(board.claimSearch(a, 1, 42)).toBe(true);
        expect(board.claimSearch(a, 2, 42)).toBe(false);
        expect(board.claimSearch(a, 2, 43)).toBe(true);
        expect(board.searchClaimedBy(a, 42)).toBe(1);
        board.releaseSearch(1);
        expect(board.claimSearch(a, 2, 42)).toBe(true);
        board.leave(1);
        board.leave(2);
        expect(board.squads[a].active).toBe(false);
    });
});

describe("surround slots (doc 03, 8.6)", () => {
    it("are uniform, unique and valid in the open", () => {
        for (let n = 1; n <= 8; n += 1) {
            const out = new Float64Array(16);
            const valid = new Uint8Array(8);
            const theta0 = 0.3;
            expect(surroundSlots(10, 5, n, theta0, 2.6, out, valid)).toBe(n);
            for (let k = 0; k < n; k += 1) {
                const angle = headingTowards(out[2 * k] - 10, out[2 * k + 1] - 5);
                expect(Math.abs(wrapAngle(angle - (theta0 + (k * 2 * Math.PI) / n)))).toBeLessThan(1e-9);
                expect(Math.hypot(out[2 * k] - 10, out[2 * k + 1] - 5)).toBeCloseTo(2.6, 9);
            }
        }
    });

    it("slide in 15° steps away from walls, never onto another slot", () => {
        // A wall blocks everything with x > 1.5 (east side of the player at the origin).
        const query = {
            isWalkable: (x) => x < 1.5,
            thickClear: (ax, az, bx) => bx < 1.5,
        };
        const out = new Float64Array(16);
        const valid = new Uint8Array(8);
        const count = surroundSlots(0, 0, 4, 0, 2.6, out, valid, query);
        expect(count).toBe(4);
        const angles = [];
        for (let k = 0; k < 4; k += 1) {
            expect(valid[k]).toBe(1);
            expect(out[2 * k]).toBeLessThan(1.5);
            angles.push(headingTowards(out[2 * k], out[2 * k + 1]));
        }
        // Slot 1 (90°, east) moved by a multiple of 15° to a free angle.
        const shift = Math.abs(wrapAngle(angles[1] - Math.PI / 2)) / (15 * DEG);
        expect(Math.abs(shift - Math.round(shift))).toBeLessThan(1e-9);
        for (let i = 0; i < 4; i += 1) {
            for (let j = i + 1; j < 4; j += 1) expect(Math.abs(wrapAngle(angles[i] - angles[j]))).toBeGreaterThan(7 * DEG);
        }
    });

    it("an impossible slot is reported invalid", () => {
        const out = new Float64Array(4);
        const valid = new Uint8Array(2);
        const count = surroundSlots(0, 0, 2, 0, 2.6, out, valid, { isWalkable: () => false, thickClear: () => true });
        expect(count).toBe(0);
        expect(Array.from(valid)).toEqual([0, 0]);
    });

    it("greedy assignment gives each agent its angularly closest free slot", () => {
        const slots = new Float64Array(8);
        const valid = new Uint8Array(4);
        surroundSlots(0, 0, 4, 0, 3, slots, valid); // N, E, S, W
        const xs = [0.2, -5, 4, 0];
        const zs = [5, 0.1, -0.5, -6];
        const assign = new Int32Array(4);
        assignSlots(0, 0, slots, valid, 4, xs, zs, 4, assign);
        expect(Array.from(assign)).toEqual([0, 3, 1, 2]);
        expect(new Set(assign).size).toBe(4);
    });

    it("SquadBoard.updateSlots fills slotFor() per ring (melee 2.6 m, ranged 9 m)", () => {
        const board = new SquadBoard();
        board.updateSlots(0, 0, [10, 11, 12], [2, -3, 0], [0, 0, 8], [0, 0, 1], 3);
        const a = board.slotFor(10);
        const b = board.slotFor(11);
        const c = board.slotFor(12);
        expect(Math.hypot(a.x, a.z)).toBeCloseTo(TACTICS.slotRadiusMelee, 9);
        expect(Math.hypot(b.x, b.z)).toBeCloseTo(TACTICS.slotRadiusMelee, 9);
        expect(Math.hypot(c.x, c.z)).toBeCloseTo(TACTICS.slotRadiusRanged, 9);
        expect(Math.abs(wrapAngle(headingTowards(a.x, a.z) - headingTowards(b.x, b.z)))).toBeCloseTo(Math.PI, 9);
        board.updateSlots(0, 0, [10], [2], [0], [0], 1);
        expect(board.slotFor(11)).toBe(null);
    });
});

describe("flank route (doc 03, 8.6)", () => {
    it("takes the other corridor into the player's room and shares ≤ 30 % with the presser route", () => {
        const { graph, roomNodes, doorNodes } = ringStation();
        const paths = new PathService(graph);
        const tactics = new Tactics(graph, paths);
        const agentNode = roomNodes[0][4];
        const playerNode = roomNodes[1][4];
        paths.updateFlowFields(0.2, playerNode);
        const length = tactics.flankRoute(agentNode, playerNode, { sizeClass: 0, presserNode: roomNodes[0][7] });
        expect(length).toBeGreaterThan(0);
        const route = Array.from(tactics.flankPath.slice(0, length));
        expect(route[0]).toBe(agentNode);
        expect(route[length - 1]).toBe(playerNode);
        // Main (shortest) route goes north (z > 0), the flank comes from the south door.
        const southDoor = doorNodes.find((index) => graph.x[index] === 40 && graph.z[index] < 0);
        expect(route).toContain(southDoor);
        expect(tactics.sharedWithMain(tactics.flankPath, length)).toBeLessThanOrEqual(TACTICS.flankMaxShared);
        expect(tactics.flankRealLength).toBeLessThanOrEqual(TACTICS.flankMaxRatio * tactics.directLength + TACTICS.flankSlack);
        // Works without a PathService too (own Dijkstra from the player).
        expect(new Tactics(graph).flankRoute(agentNode, playerNode, { presserNode: agentNode })).toBeGreaterThan(0);
    });

    it("falls back to presser (0) when the player's room has a single entrance", () => {
        const { graph, roomNodes } = roomGrid(3, 1);
        const tactics = new Tactics(graph);
        expect(tactics.flankRoute(roomNodes[0][4], roomNodes[2][4], {})).toBe(0);
        expect(tactics.flankRoute(roomNodes[2][4], roomNodes[2][4], {})).toBe(0);
    });

    it("rejects a detour longer than 1.8 × direct + 10 m", () => {
        const { graph, roomNodes } = ringStation();
        const tactics = new Tactics(graph);
        // Agent right at the north door of room 1: the south detour is far too long.
        const nearDoor = graph.nearestNode(40, 10);
        expect(tactics.flankRoute(nearDoor, roomNodes[1][4], { presserNode: roomNodes[0][4] })).toBe(0);
    });
});

describe("retreat target (doc 03, 8.7)", () => {
    it("moves away from the player and never routes past him", () => {
        const { graph, roomNodes } = roomGrid(3, 3);
        const tactics = new Tactics(graph);
        const playerNode = roomNodes[0][4];
        const agentNode = roomNodes[1][4];
        const result = tactics.retreatTarget(agentNode, { playerNode, sizeClass: 0 });
        expect(result.node).toBeGreaterThanOrEqual(0);
        expect(result.cornered).toBe(false);
        expect(result.improvement).toBeGreaterThanOrEqual(8);
        expect(tactics.playerDistance(result.node)).toBeGreaterThan(tactics.playerDistance(agentNode));
        const path = Array.from(tactics.retreatPath.slice(0, tactics.retreatLength));
        expect(path[0]).toBe(agentNode);
        expect(path[path.length - 1]).toBe(result.node);
        path.forEach((node) => {
            expect(graph.room[node]).not.toBe(0);
            expect(tactics.playerDistance(node)).toBeGreaterThanOrEqual(TACTICS.retreatNearPlayer);
        });
    });

    it("prefers nests and far rooms (score bonuses)", () => {
        const plain = roomGrid(3, 3);
        const agentNode = plain.roomNodes[1][4];
        const a = new Tactics(plain.graph).retreatTarget(agentNode, { playerNode: plain.roomNodes[0][4] });
        expect(plain.graph.hops(plain.graph.room[a.node], 0)).toBeGreaterThan(TACTICS.retreatHopsMin);
        // Same layout, the chosen node tagged as a nest: +10.
        const room = plain.graph.room[a.node];
        const local = plain.roomNodes[room].indexOf(a.node);
        const nest = roomGrid(3, 3, { tags: (r, l) => (r === room && l === local ? NODE_TAG.NEST : 0) });
        const b = new Tactics(nest.graph).retreatTarget(agentNode, { playerNode: nest.roomNodes[0][4] });
        expect(b.node).toBe(a.node);
        expect(b.score).toBeCloseTo(a.score + TACTICS.retreatNestBonus, 9);
    });

    it("cornered in a dead end → berserk signal", () => {
        const { graph, roomNodes, doorNodes } = roomGrid(2, 1);
        const tactics = new Tactics(graph);
        const playerNode = doorNodes[1]; // door of room 1
        const agentNode = roomNodes[1][5]; // back wall of the dead-end room
        const result = tactics.retreatTarget(agentNode, { playerNode });
        expect(result.cornered).toBe(true);
        // The same dead end with the player far away is not "cornered": no berserk, no retreat target.
        const far = roomGrid(4, 1);
        const farTactics = new Tactics(far.graph);
        const calm = farTactics.retreatTarget(far.roomNodes[3][5], { playerNode: far.roomNodes[0][4] });
        expect(calm.cornered).toBe(false);
        expect(calm.node).toBe(-1);
    });
});

describe("search points, patrol, wander, ambush", () => {
    it("search points: different rooms, unsearched first, towards the player's heading", () => {
        const { graph, roomNodes } = roomGrid(3, 3);
        const tactics = new Tactics(graph);
        const memory = createMemory(graph.roomCount);
        const out = new Int32Array(4);
        const lkp = roomNodes[4][4];
        // local: 0 = the rooms around only (the nodes of the LKP room itself are tested below)
        let count = tactics.searchPoints(lkp, { memory, now: 0, radius: 30, dirX: 1, dirZ: 0, local: 0 }, out);
        expect(count).toBe(4);
        const rooms = Array.from(out.slice(0, count)).map((node) => graph.room[node]);
        expect(new Set(rooms).size).toBe(count);
        expect(rooms[0]).toBe(4); // the LKP room itself (distance 0)
        expect(rooms.indexOf(5)).toBeLessThan(rooms.indexOf(3) < 0 ? 99 : rooms.indexOf(3)); // east before west
        markVisited(memory, 4, 0);
        markVisited(memory, 5, 0);
        count = tactics.searchPoints(lkp, { memory, now: 10, radius: 30, local: 0 }, out);
        const later = Array.from(out.slice(0, count)).map((node) => graph.room[node]);
        expect(later.slice(0, 3)).not.toContain(4);
        expect(later.slice(0, 3)).not.toContain(5);
        // Rooms visited more than 60 s ago count as unsearched again.
        count = tactics.searchPoints(lkp, { memory, now: 100, radius: 30, local: 0 }, out);
        expect(graph.room[out[0]]).toBe(4);
    });

    it("search points start with nodes of the room where the player was lost (hotfix AI-2)", () => {
        const { graph, roomNodes } = roomGrid(3, 3);
        const tactics = new Tactics(graph);
        const memory = createMemory(graph.roomCount);
        const out = new Int32Array(TACTICS.searchMax);
        const lkp = roomNodes[4][4];
        markVisited(memory, 4, 0); // SEARCH marks the room it starts in: the local nodes still come first
        const count = tactics.searchPoints(lkp, { memory, now: 1, radius: 30 }, out);
        const nodes = Array.from(out.slice(0, count));
        expect(count).toBeGreaterThanOrEqual(TACTICS.searchLocal + 1);
        const local = nodes.slice(0, TACTICS.searchLocal);
        local.forEach((node) => {
            expect(graph.room[node]).toBe(4);
            expect(node).not.toBe(lkp);
            const away = Math.hypot(graph.x[node] - graph.x[lkp], graph.z[node] - graph.z[lkp]);
            expect(away).toBeGreaterThanOrEqual(TACTICS.searchLocalMin);
            expect(away).toBeLessThanOrEqual(TACTICS.searchLocalMax);
        });
        // spread apart, nearest first, and no node twice in the list
        expect(Math.hypot(graph.x[local[0]] - graph.x[local[1]], graph.z[local[0]] - graph.z[local[1]])).toBeGreaterThanOrEqual(TACTICS.searchLocalSpread);
        expect(new Set(nodes).size).toBe(nodes.length);
        // the rest are other rooms, at most searchRooms of them
        const others = nodes.slice(TACTICS.searchLocal).map((node) => graph.room[node]);
        expect(others.length).toBeLessThanOrEqual(TACTICS.searchRooms);
        expect(new Set(others).size).toBe(others.length);
    });

    it("patrol loop: 3–6 adjacent rooms within 45 m, no immediate return, deterministic", () => {
        const { graph, roomNodes } = roomGrid(3, 3);
        const tactics = new Tactics(graph);
        const anchors = tactics.roomAnchors();
        expect(anchors[4]).toBe(roomNodes[4][4]);
        for (let seed = 1; seed <= 20; seed += 1) {
            const out = new Int32Array(6);
            const count = tactics.patrolRoute(roomNodes[0][4], createRng(seed), {}, out);
            expect(count).toBeGreaterThanOrEqual(3);
            expect(count).toBeLessThanOrEqual(6);
            const rooms = Array.from(out.slice(0, count)).map((node) => graph.room[node]);
            expect(rooms[0]).toBe(0);
            for (let i = 1; i < count; i += 1) {
                expect(graph.hops(rooms[i - 1], rooms[i])).toBe(1);
                if (i >= 2) expect(rooms[i]).not.toBe(rooms[i - 2]);
            }
            const again = new Int32Array(6);
            tactics.patrolRoute(roomNodes[0][4], createRng(seed), {}, again);
            expect(Array.from(again)).toEqual(Array.from(out));
            graph.dijkstraBounded(roomNodes[0][4], Infinity);
            rooms.forEach((room) => expect(graph.search.dist(anchors[room])).toBeLessThanOrEqual(45));
        }
    });

    it("C4: world patrol routes come first (one stop per room run, corridors skipped, loop from the nearest stop)", () => {
        const { graph, roomNodes } = roomGrid(3, 1);
        const tactics = new Tactics(graph);
        const anchors = tactics.roomAnchors();
        // a route through all three rooms (every node of each room, in order), room 1 marked as a corridor
        const nodes = [...roomNodes[0], ...roomNodes[1], ...roomNodes[2]];
        tactics.setPatrolRoutes([{ nodes: Int32Array.from(nodes), loop: true }], ["storage", "corridor", "lab"]);
        expect(tactics.worldRoutes).toHaveLength(1);
        expect(Array.from(tactics.worldRoutes[0].stops)).toEqual([anchors[0], anchors[2]]);
        const out = new Int32Array(8);
        const count = tactics.patrolRoute(roomNodes[2][4], createRng(3), {}, out);
        expect(count).toBe(2);
        expect(out[0]).toBe(anchors[2]); // the loop starts at the stop nearest to home
        // an open route goes there and back
        tactics.setPatrolRoutes([{ nodes: Int32Array.from(nodes), loop: false }], null);
        const back = new Int32Array(8);
        const n = tactics.patrolRoute(roomNodes[0][4], createRng(3), {}, back);
        expect(Array.from(back.slice(0, n))).toEqual([anchors[0], anchors[1], anchors[2], anchors[1]]);
        // no route near home → the random walk of doc 03, 8.4
        tactics.setPatrolRoutes([], null);
        expect(tactics.patrolRoute(roomNodes[0][4], createRng(3), {}, new Int32Array(8))).toBeGreaterThanOrEqual(2);
    });

    it("wander target: within 20 m by graph, never NO_SPAWN, never home", () => {
        const { graph, roomNodes } = roomGrid(2, 1, { tags: (room, local) => (local === 0 ? NODE_TAG.NO_SPAWN : 0) });
        const tactics = new Tactics(graph);
        const home = roomNodes[0][4];
        const rng = createRng(5);
        for (let trial = 0; trial < 100; trial += 1) {
            const node = tactics.wanderTarget(home, rng, { radius: 20 });
            expect(node).toBeGreaterThanOrEqual(0);
            expect(node).not.toBe(home);
            expect(graph.tags[node] & NODE_TAG.NO_SPAWN).toBe(0);
            graph.dijkstraBounded(home, Infinity);
            expect(graph.search.dist(node)).toBeLessThanOrEqual(20);
        }
    });

    it("ambush spot: nearest AMBUSH / COVER node, −1 when none", () => {
        const tagged = roomGrid(3, 1, { tags: (room, local) => (room === 1 && local === 8 ? NODE_TAG.COVER : 0) });
        const tactics = new Tactics(tagged.graph);
        expect(tactics.ambushSpot(tagged.roomNodes[1][0])).toBe(tagged.roomNodes[1][8]);
        expect(tactics.ambushSpot(tagged.roomNodes[0][0], { radius: 5 })).toBe(-1);
    });
});
