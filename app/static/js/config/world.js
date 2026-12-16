// [B] World generation constants (02 §5, 05 §3.6). Pure data: no three, no DOM,
// so the v7 generator (world/generator/**) can import it directly (and later
// from a Web Worker).
//
// WORLD_GEN, ROOM_TYPES, ZONE_TYPES, ARENA_THEMES, DECK_LETTERS: the v7 generator
// (moved here from world/generator/params.js in B2). Bump WORLD_GEN.version on
// every change that alters generated stations (daily mission).

const freezeDeep = (value) => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.values(value).forEach(freezeDeep);
        Object.freeze(value);
    }
    return value;
};

export const WORLD_GEN = freezeDeep({
    version: 5, // bump on every algorithm change (changes the daily station); 2: barrels off nav lanes (B3),
    //              3: airlock panel off corridor corners (B4), 4: sealed door passages (VIS-10) and
    //              emergency wall lights around the arena (VIS-6), 5: floor islands in large rooms
    //              (realism review, round 2)
    perimeter: 12, // depth of the perimeter block ring (m)
    span: 22, // target spacing of corridor lines (m)
    lineJitter: 2, // ± jitter of inner lines; outermost lines only move inwards
    mainWidth: 5,
    secondaryWidth: 3,
    shaftWidth: 2,
    shaftShare: 0.4, // share of loop segments that become maintenance shafts
    stubChance: 0.25, // chance of a dead-end corridor towards the hull
    suiteChance: 0.2, // chance of a door between neighbouring rooms
    startSize: 8,
    minRoom: 6,
    maxRoomArea: 170,
    maxAspect: 2.0, // split target
    hardMaxAspect: 2.5, // validation limit (V13)
    maxSplitDepth: 6,
    maxAttempts: 6,
    doors: {
        standard: { width: 2, height: 3.2 },
        wide: { width: 3, height: 3.6 },
        blast: { width: 4, height: 6.0 },
        hatch: { width: 2, height: 2.4 },
        suite: { width: 2, height: 3.2 },
        minSpacing: 8, // cells between door centres of one room
        cornerMargin: 1, // cells between an opening and a room corner
        lintel: 0.4, // min. wall above a door below the lower ceiling (m)
        largeRoomArea: 110, // rooms above this get two doors
        triggerRadius: 2.8,
        blastTriggerRadius: 3.5,
        openSpeed: 2.8, // 1/s
        closeDelay: 1.2,
    },
    ceilings: { corridor: 4.8, mainCorridor: 5.4, shaft: 3.0, minRoom: 4.8, minMajor: 6.0 },
    stalkerAnchorDrop: 1.55,
    stalkerAnchorSpacing: 4,
    stalkerMinCeiling: 4.8,
    spawn: { minPathFromStart: 25, lattice: 2.5, minClearance: 1.0, doorMargin: 1.5, maxPoints: 400 },
    reveal: { distance: 14, hz: 5 },
    selection: {
        objectiveArea: [50, 170],
        objectiveMinDist: 25,
        survivorMinDist: 30,
        airlockArea: [36, 100],
        airlockMinDist: 25,
        escapeMinArea: 60,
        escapeDistArena: [70, 160],
        oxygenArea: [60, 170],
        oxygenMinDist: 30,
    },
    validation: {
        areaTolerance: 0.15, // V5
        minDoorWidth: 1.8, // V7
        minArenaDoorWidth: 3.6, // V7
    },
});

/**
 * Room types (02 §5.2). minSide = [short, long] (m), area = [min, max] (m²).
 * placement: "any" | "perimeter" (must touch the hull) | "start" | "major"
 * (only as a major room) | "special" (only through its own G10 rule).
 * light is a hint for stream D; lightProfile comes from G10.
 */
export const ROOM_TYPES = freezeDeep({
    liftLobby: {
        label: "PŘESTUPNÍ VÝTAH", kind: "start", minSide: [8, 8], area: [64, 64], ceilingY: 4.8,
        doors: [1, 1], placement: "start", spawnWeight: 0, light: "warm",
    },
    control: {
        label: "VELÍN", kind: "command", minSide: [8, 8], area: [64, 170], ceilingY: 5.2,
        doors: [1, 2], placement: "any", spawnWeight: 0.6, light: "screens", objectiveOk: true,
    },
    server: {
        label: "SERVEROVNA", kind: "command", minSide: [6, 6], area: [36, 120], ceilingY: 4.8,
        doors: [1, 1], placement: "any", spawnWeight: 0.8, light: "coldBlue", objectiveOk: true,
    },
    medbay: {
        label: "OŠETŘOVNA", kind: "medbay", minSide: [8, 8], area: [64, 170], ceilingY: 4.8,
        doors: [1, 2], placement: "any", spawnWeight: 0.7, light: "white", survivorPriority: 1,
    },
    cryo: {
        label: "KRYOGENIKA", kind: "medbay", minSide: [8, 10], area: [80, 170], ceilingY: 5.2,
        doors: [1, 2], placement: "any", spawnWeight: 1.0, light: "cyan", survivorPriority: 2,
    },
    quarters: {
        label: "KAJUTY", kind: "quarters", minSide: [6, 6], area: [36, 110], ceilingY: 4.8,
        doors: [1, 1], placement: "any", spawnWeight: 0.9, light: "warmDim", survivorPriority: 3,
    },
    lab: {
        label: "LABORATOŘ", kind: "lab", minSide: [8, 8], area: [64, 170], ceilingY: 5.2,
        doors: [1, 2], placement: "any", spawnWeight: 1.0, light: "greenWhite",
    },
    mess: {
        label: "JÍDELNA", kind: "hall", minSide: [10, 10], area: [100, 170], majorMaxArea: 400, ceilingY: 5.0,
        doors: [2, 2], placement: "any", spawnWeight: 1.0, light: "warm",
    },
    storage: {
        label: "SKLAD", kind: "storage", minSide: [6, 8], area: [48, 170], majorMaxArea: 550, ceilingY: 6.5,
        doors: [1, 2], placement: "any", spawnWeight: 1.4, light: "yellow", lair: true,
    },
    engineering: {
        label: "STROJOVNA", kind: "service", minSide: [8, 10], area: [80, 170], majorMaxArea: 550, ceilingY: 6.5,
        doors: [2, 2], placement: "any", spawnWeight: 1.2, light: "orange", objectiveOk: true, barrels: true,
    },
    maintenance: {
        label: "ÚDRŽBA", kind: "service", minSide: [6, 6], area: [36, 80], ceilingY: 4.8,
        doors: [1, 1], placement: "any", spawnWeight: 1.5, light: "flicker", lair: true, vent: true,
    },
    greenhouse: {
        label: "HYDROPONIE", kind: "greenhouse", minSide: [10, 10], area: [100, 170], majorMaxArea: 550, ceilingY: 7.0,
        doors: [2, 2], placement: "any", spawnWeight: 0.8, light: "grow",
    },
    observation: {
        label: "VYHLÍDKA", kind: "cupola", minSide: [8, 10], area: [80, 170], majorMaxArea: 400, ceilingY: 6.0,
        doors: [1, 2], placement: "perimeter", spawnWeight: 0.6, light: "dimPlanet", hullWindows: true,
    },
    airlock: {
        label: "PŘECHODOVÁ KOMORA", kind: "airlock", minSide: [6, 6], area: [36, 100], ceilingY: 4.8,
        doors: [1, 1], placement: "special", spawnWeight: 0, light: "warningGreen",
    },
    hangar: {
        label: "HANGÁR", kind: "hangar", minSide: [16, 24], area: [384, 384], majorMaxArea: 440, ceilingY: 12.0,
        doors: [2, 3], placement: "major", spawnWeight: 1.0, light: "floods",
    },
    docking: {
        label: "DOKOVACÍ BRÁNA", kind: "hangar", minSide: [12, 16], area: [192, 192], majorMaxArea: 300, ceilingY: 8.0,
        doors: [2, 2], placement: "major", spawnWeight: 0.8, light: "normal",
    },
    escapeBay: {
        label: "ÚNIKOVÉ MODULY", kind: "hangar", minSide: [8, 10], area: [80, 170], ceilingY: 6.0,
        doors: [1, 2], placement: "special", spawnWeight: 0, light: "emergency",
    },
    arena: {
        label: "ARÉNA", kind: "boss", minSide: [20, 20], area: [400, 900], ceilingY: 10.0,
        doors: [2, 2], placement: "special", spawnWeight: 0, light: "theme",
    },
});

/** Corridor zone types (02 §5.2, last paragraph). */
export const ZONE_TYPES = freezeDeep({
    corridor: { label: "CHODBA", kind: "corridor", spawnWeight: 0.5 },
    mainCorridor: { label: "CHODBA", kind: "corridor", spawnWeight: 0.5 },
    junction: { label: "KŘIŽOVATKA", kind: "junction", spawnWeight: 0.3 },
    shaft: { label: "ÚDRŽBOVÁ ŠACHTA", kind: "shaft", spawnWeight: 1.2 },
});

/** Arena themes (02 §5.3). Content (landmarks, light) is consumed in B1/B3. */
export const ARENA_THEMES = freezeDeep({
    cargo: { landmark: "container", light: "coldFloods" },
    storage: { landmark: "rackTowers", light: "yellow" },
    containment: { landmark: "brokenTank", light: "greenFlicker" },
    greenhouse: { landmark: "growTowers", light: "grow" },
    service: { landmark: "shuttleRepair", light: "orange" },
    dome: { landmark: "glassDome", light: "dimPlanet" },
    hangar: { landmark: "shuttle", light: "floods" },
    bridge: { landmark: "commandDesks", light: "blue" },
    reactor: { landmark: "reactorColumn", light: "redPulse" },
});

/** Deck letter per sector (S1 A … S9 I), used in room codes. */
export const DECK_LETTERS = Object.freeze(["A", "B", "C", "D", "E", "F", "G", "H", "I"]);
