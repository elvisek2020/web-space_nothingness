// [B] Per-sector layout parameters; LEVEL_CONFIGS[i].layout === LEVEL_LAYOUTS[i].
// Pure data (no three, no DOM): the v7 generator imports it directly.
//
// Each entry holds the v7 generator keys (width, depth, targetArea, minRooms, maxRooms,
// loops, arena, majors, objective, vents, damage, resin, darkRooms, escape, themeWeights).

const freezeDeep = (value) => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.values(value).forEach(freezeDeep);
        Object.freeze(value);
    }
    return value;
};

/**
 * v7 generator keys (02 §5.3), index = sector − 1. minRooms/maxRooms count only
 * zones "room" and were recomputed from the v7 generator (progress/b.md, B0 #10).
 * majors: [{ type, shape: "1x1" | "2x1", perimeter, label }]
 */
const V7_LAYOUTS = [
    {
        width: 76, depth: 62, targetArea: 3400, minRooms: 12, maxRooms: 25, loops: 1,
        arena: { w: 20, d: 20, ceilingY: 10, label: "NÁKLADOVÝ DOK", theme: "cargo" },
        majors: [{ type: "docking", shape: "2x1", perimeter: true, label: null }],
        objective: { type: "control", label: "ŘÍZENÍ DOKU", action: "Aktivuj terminál" },
        vents: 4, damage: 0.1, resin: 0, darkRooms: 0, escape: false,
        themeWeights: { storage: 3, quarters: 2, maintenance: 2, control: 1, mess: 1, medbay: 1, engineering: 1 },
    },
    {
        width: 80, depth: 64, targetArea: 3750, minRooms: 14, maxRooms: 27, loops: 2,
        arena: { w: 20, d: 20, ceilingY: 10, label: "AUTOMATIZOVANÝ SKLAD", theme: "storage" },
        majors: [{ type: "storage", shape: "2x1", perimeter: false, label: "HLAVNÍ SKLAD" }],
        objective: { type: "control", label: "SKLADOVÝ TERMINÁL", action: "Aktivuj terminál" },
        vents: 5, damage: 0.15, resin: 0, darkRooms: 0, escape: false,
        themeWeights: { storage: 5, maintenance: 2, quarters: 1, control: 1, engineering: 1, medbay: 1 },
    },
    {
        width: 84, depth: 68, targetArea: 4100, minRooms: 17, maxRooms: 33, loops: 2,
        arena: { w: 22, d: 20, ceilingY: 10, label: "IZOLAČNÍ KOMORA", theme: "containment" },
        majors: [{ type: "lab", shape: "1x1", perimeter: false, label: "BIOLAB" }],
        objective: { type: "server", label: "ARCHIV VZORKŮ", action: "Aktivuj terminál" },
        vents: 6, damage: 0.2, resin: 0.05, darkRooms: 0.05, escape: false,
        themeWeights: { lab: 5, server: 2, medbay: 2, storage: 1, cryo: 1, quarters: 1 },
    },
    {
        width: 86, depth: 71, targetArea: 4450, minRooms: 17, maxRooms: 31, loops: 2,
        arena: { w: 22, d: 22, ceilingY: 11, label: "CENTRÁLNÍ SKLENÍK", theme: "greenhouse" },
        majors: [{ type: "greenhouse", shape: "2x1", perimeter: false, label: null }],
        objective: { type: "control", label: "ŘÍZENÍ KLIMATU", action: "Aktivuj terminál" },
        vents: 7, damage: 0.25, resin: 0.1, darkRooms: 0.05, escape: false,
        themeWeights: { greenhouse: 4, lab: 2, storage: 2, mess: 1, maintenance: 1, quarters: 1 },
    },
    {
        width: 90, depth: 73, targetArea: 4800, minRooms: 17, maxRooms: 39, loops: 3,
        arena: { w: 24, d: 22, ceilingY: 12, label: "ÚDRŽBOVÝ HANGÁR", theme: "service" },
        majors: [{ type: "engineering", shape: "2x1", perimeter: false, label: "STROJOVNA" }],
        objective: { type: "engineering", label: "ROZVODNA", action: "Aktivuj terminál" },
        vents: 8, damage: 0.3, resin: 0.15, darkRooms: 0.1, escape: false,
        themeWeights: { engineering: 4, maintenance: 3, storage: 2, server: 1, control: 1 },
    },
    {
        width: 94, depth: 74, targetArea: 5150, minRooms: 19, maxRooms: 40, loops: 3,
        arena: { w: 24, d: 22, ceilingY: 12, label: "KOPULE", theme: "dome" },
        majors: [{ type: "observation", shape: "2x1", perimeter: true, label: "VYHLÍDKOVÁ GALERIE" }],
        objective: { type: "control", label: "NAVIGACE", action: "Aktivuj terminál" },
        vents: 9, damage: 0.3, resin: 0.2, darkRooms: 0.1, escape: false,
        themeWeights: { observation: 3, quarters: 3, mess: 2, medbay: 1, lab: 1, control: 1 },
    },
    {
        width: 96, depth: 77, targetArea: 5500, minRooms: 20, maxRooms: 42, loops: 4,
        arena: { w: 26, d: 22, ceilingY: 14, label: "HLAVNÍ HANGÁR", theme: "hangar" },
        majors: [{ type: "hangar", shape: "2x1", perimeter: true, label: "HANGÁR B" }],
        objective: { type: "control", label: "ŘÍZENÍ LETOVÉHO PROVOZU", action: "Aktivuj terminál" },
        vents: 10, damage: 0.35, resin: 0.3, darkRooms: 0.15, escape: false,
        themeWeights: { storage: 3, engineering: 2, maintenance: 2, quarters: 1, control: 1, medbay: 1 },
    },
    {
        width: 98, depth: 81, targetArea: 5850, minRooms: 24, maxRooms: 47, loops: 4,
        arena: { w: 26, d: 24, ceilingY: 10, label: "VELITELSKÝ MŮSTEK", theme: "bridge" },
        majors: [
            { type: "mess", shape: "1x1", perimeter: false, label: null },
            { type: "cryo", shape: "1x1", perimeter: false, label: null },
        ],
        objective: { type: "server", label: "BEZPEČNOSTNÍ CENTRÁLA", action: "Aktivuj terminál" },
        vents: 11, damage: 0.4, resin: 0.4, darkRooms: 0.15, escape: false,
        themeWeights: { control: 3, server: 3, quarters: 2, mess: 1, medbay: 1, cryo: 1 },
    },
    {
        width: 102, depth: 82, targetArea: 6200, minRooms: 23, maxRooms: 48, loops: 5,
        arena: { w: 28, d: 24, ceilingY: 14, label: "REAKTOROVÉ JÁDRO", theme: "reactor" },
        majors: [{ type: "engineering", shape: "2x1", perimeter: false, label: "CHLADICÍ OKRUH" }],
        objective: { type: "control", label: "ŘÍZENÍ REAKTORU", action: "Aktivuj terminál" },
        vents: 12, damage: 0.45, resin: 0.6, darkRooms: 0.2, escape: true,
        themeWeights: { engineering: 4, server: 2, maintenance: 2, control: 1, storage: 1, medbay: 1 },
    },
];

export const LEVEL_LAYOUTS = freezeDeep(V7_LAYOUTS.map((layout) => ({ ...layout })));
