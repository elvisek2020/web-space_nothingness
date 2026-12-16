// [C] Family registry (doc 03, 3 and 10): family → brain handler overrides. Every family
// overrides ENGAGE; the shrieker and the dimmer also replace the states that would move
// them. registerFamilies(brain) installs them on a Brain.
import { bossFamily } from "./bosses.js";
import { crawlerFamily } from "./crawler.js";
import { dimmerFamily } from "./dimmer.js";
import { eelFamily } from "./eel.js";
import { hunterFamily } from "./hunter.js";
import { ramFamily } from "./ram.js";
import { shriekerFamily } from "./shrieker.js";
import { spitterFamily } from "./spitter.js";
import { stalkerFamily } from "./stalker.js";
import { swarmFamily } from "./swarm.js";

export const FAMILY_HANDLERS = Object.freeze({
    crawler: crawlerFamily,
    stalker: stalkerFamily,
    hunter: hunterFamily,
    spitter: spitterFamily,
    swarm: swarmFamily,
    shrieker: shriekerFamily,
    ram: ramFamily,
    eel: eelFamily,
    dimmer: dimmerFamily,
    boss: bossFamily,
});

/** Installs every family's handlers on `brain` (a ai/brain.js Brain). */
export function registerFamilies(brain) {
    Object.entries(FAMILY_HANDLERS).forEach(([family, handlers]) => brain.registerFamily(family, handlers));
    return brain;
}
