// [D] Light occupancy of the bake (04 §6.2, §20.1): walk grid → occupancy, 2D DDA
// line of sight (free ray, ray through a wall, diagonal along a corner).
import { describe, expect, it } from "vitest";
import { fromWalkGrid, OccupancyGrid } from "../../app/static/js/visuals/bake/occupancy.js";

/** Walk grid from rows of text: "." floor (1), "p" prop (2), "#" empty (0), digits = floor of room n. */
function gridFrom(rows, { originX = 0, originZ = 0 } = {}) {
    const cols = rows[0].length;
    const cells = new Uint8Array(cols * rows.length);
    const roomIndex = new Uint16Array(cols * rows.length);
    rows.forEach((line, row) => {
        [...line].forEach((char, col) => {
            const k = row * cols + col;
            if (char === "#") return;
            cells[k] = char === "p" ? 2 : 1;
            if (/\d/.test(char)) roomIndex[k] = Number(char) + 1;
        });
    });
    return { cellSize: 0.5, originX, originZ, cols, rows: rows.length, cells, roomIndex };
}

/** World centre of cell (col, row) of a 0.5 m grid at the origin. */
const c = (index) => (index + 0.5) * 0.5;

describe("occupancy from the walk grid", () => {
    it("blocks only empty cells and keeps the grid geometry", () => {
        const walk = gridFrom([
            "..#",
            "p.#",
        ], { originX: -3, originZ: 2 });
        const before = walk.cells.slice();
        const grid = fromWalkGrid(walk);
        expect(grid).toBeInstanceOf(OccupancyGrid);
        expect([grid.cols, grid.rows, grid.originX, grid.originZ, grid.cell]).toEqual([3, 2, -3, 2, 0.5]);
        expect([...grid.solid]).toEqual([0, 0, 1, 0, 0, 1]);
        expect(walk.cells).toEqual(before); // the shared walk grid is only read
        expect(grid.roomIndex).toBe(walk.roomIndex);
        expect(grid.blocked(2, 0)).toBe(true);
        expect(grid.blocked(0, 1)).toBe(false); // props let light through
        expect(grid.blocked(-1, 0)).toBe(true); // outside the grid
        expect(grid.blocked(0, 2)).toBe(true);
        expect(grid.cellAt(-3 + 0.75, 2.25)).toBe(1);
        expect(grid.cellAt(-3.01, 2.25)).toBe(-1);
    });

    it("finds rooms and the nearest open start cell", () => {
        const grid = fromWalkGrid(gridFrom([
            "000#11",
            "000#11",
        ]));
        expect(grid.roomAt(c(1), c(0))).toBe(0);
        expect(grid.roomAt(c(5), c(1))).toBe(1);
        expect(grid.roomAt(c(3), c(0))).toBe(-1);
        // A floor vertex on the room edge that rounds into the wall cell starts next to it.
        expect(grid.openCellNear(1.51, c(0))).toBe(0 * 6 + 2); // nearer to the left room
        expect(grid.openCellNear(1.99, c(1))).toBe(1 * 6 + 4); // nearer to the right room
        expect(grid.openCellNear(c(1), c(1))).toBe(1 * 6 + 1);
    });
});

describe("occupancy line of sight (DDA)", () => {
    const grid = fromWalkGrid(gridFrom([
        "..........",
        "..........",
        "....#.....",
        "....#.....",
        "....#..p..",
        "..........",
    ]));

    it("sees along a free ray and through props", () => {
        expect(grid.lineOfSight(c(0), c(0), c(9), c(0))).toBe(true);
        expect(grid.lineOfSight(c(0), c(5), c(9), c(5))).toBe(true);
        expect(grid.lineOfSight(c(5), c(4), c(9), c(4))).toBe(true); // over the prop cell
        expect(grid.lineOfSight(c(2), c(2), c(2), c(2) + 0.1)).toBe(true); // same cell
    });

    it("is stopped by a wall", () => {
        expect(grid.lineOfSight(c(1), c(3), c(8), c(3))).toBe(false);
        expect(grid.lineOfSight(c(8), c(3), c(1), c(3))).toBe(false);
        expect(grid.lineOfSight(c(2), c(2), c(7), c(4))).toBe(false);
        // Around the end of the wall (row 1 is open).
        expect(grid.lineOfSight(c(1), c(1), c(8), c(1))).toBe(true);
    });

    it("never blocks the start and end cells (surface and wall-mounted fixture)", () => {
        // From inside the wall cell into the free room, and to a fixture inside the wall.
        expect(grid.lineOfSight(c(4), c(3), c(8), c(3))).toBe(true);
        expect(grid.lineOfSight(c(8), c(3), c(4), c(3))).toBe(true);
        expect(grid.lineOfSight(c(4), c(2), c(4), c(4))).toBe(false); // the middle wall cell blocks
    });

    it("lets a diagonal graze a single corner but not pass a diagonal seam", () => {
        // Diagonal through exact lattice corners.
        const seam = fromWalkGrid(gridFrom([
            "...",
            ".#.",
            "#..",
        ]));
        // From cell (0,0) to (2,2) the ray runs through the lattice corners into the blocked (1,1).
        expect(seam.lineOfSight(c(0), c(0), c(2), c(2))).toBe(false);
        const graze = fromWalkGrid(gridFrom([
            ".#.",
            "...",
            "...",
        ]));
        // Corner between (0,0)/(1,1): side cells (1,0) blocked, (0,1) open → visible.
        expect(graze.lineOfSight(c(0), c(0), c(2), c(2))).toBe(true);
        const diagonalWall = fromWalkGrid(gridFrom([
            ".#.",
            "#..",
            "...",
        ]));
        // Both side cells of the first corner block: no leak through the seam.
        expect(diagonalWall.lineOfSight(c(0), c(0), c(2), c(2))).toBe(false);
        expect(diagonalWall.lineOfSight(c(2), c(2), c(0), c(0))).toBe(false);
        // A diagonal ray along the corner that does not touch a lattice point.
        expect(diagonalWall.lineOfSight(c(1) + 0.1, c(1), c(2), c(2) - 0.05)).toBe(true);
    });

    it("is symmetric and counts its work", () => {
        const before = grid.rays;
        let pairs = 0;
        for (let a = 0; a < 60; a += 7) {
            for (let b = 0; b < 60; b += 11) {
                const [ac, ar] = [a % 10, Math.floor(a / 10)];
                const [bc, br] = [b % 10, Math.floor(b / 10)];
                expect(grid.lineOfSight(c(ac), c(ar), c(bc), c(br))).toBe(grid.lineOfSight(c(bc), c(br), c(ac), c(ar)));
                pairs += 1;
            }
        }
        expect(grid.rays - before).toBe(pairs * 2);
    });
});
