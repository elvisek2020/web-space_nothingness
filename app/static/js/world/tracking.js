// [B] Player room tracking (02 §14.4, 05 §3.3): system "worldTracking" (order 150).
//
// Every step reads the player's room in O(1) through walkGrid.roomIndex (or
// collision.roomAt for worlds without a walk grid). When it changes, the bus gets
// EVENTS.roomEntered { roomId, previousRoomId, firstVisit, roomIndex } (roomIndex is
// additive). Door passages and cells outside every room keep the current room, so
// walking through a doorway emits exactly one event.
//
// Pure: no three, no DOM. The payload is a new small object per room change (a few
// per minute), never per frame.
import { EVENTS } from "../core/events.js";
import { walkCellIndex } from "./contract.js";

/**
 * @param {object} world WorldData (rooms, walkGrid, collision)
 * @param {{ bus?: { emit(type: string, payload: object): void } | null }} [options]
 */
export function createWorldTracking(world, { bus = null } = {}) {
    const rooms = Array.isArray(world?.rooms) ? world.rooms : [];
    const grid = world?.walkGrid?.roomIndex ? world.walkGrid : null;
    const indexById = grid ? null : new Map(rooms.map((room, index) => [room.id, index]));
    const visited = new Uint8Array(rooms.length);

    const tracker = {
        /** Index of the player's room, −1 before the first known room. */
        roomIndex: -1,
        roomId: null,
        previousRoomId: null,
        visited,
        visitedCount: 0,
        /** Room changes since the sector started (the first known room counts). */
        changes: 0,

        /** Room index at a world point (−1 outside every room or in a door passage). */
        roomIndexAt(x, z) {
            if (grid) {
                const cell = walkCellIndex(grid, x, z);
                return cell < 0 ? -1 : grid.roomIndex[cell] - 1;
            }
            const id = world?.collision?.roomAt?.(x, z) ?? null;
            return id === null ? -1 : indexById.get(id) ?? -1;
        },

        /**
         * Updates the room of the point (x, z); emits room:entered on a change.
         * @returns {boolean} true when the room changed
         */
        update(x, z) {
            const index = tracker.roomIndexAt(x, z);
            if (index < 0 || index === tracker.roomIndex || index >= rooms.length) return false;
            const previousRoomId = tracker.roomId;
            const firstVisit = visited[index] === 0;
            if (firstVisit) {
                visited[index] = 1;
                tracker.visitedCount += 1;
            }
            tracker.previousRoomId = previousRoomId;
            tracker.roomIndex = index;
            tracker.roomId = rooms[index].id;
            tracker.changes += 1;
            bus?.emit(EVENTS.roomEntered, {
                roomId: tracker.roomId,
                previousRoomId,
                firstVisit,
                roomIndex: index,
            });
            return true;
        },

        /** Ids of the visited rooms in room order (test API, minimap). */
        visitedIds() {
            const ids = [];
            for (let index = 0; index < visited.length; index += 1) if (visited[index]) ids.push(rooms[index].id);
            return ids;
        },
    };
    return tracker;
}
