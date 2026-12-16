// [C] Crawler family (doc 03, 10.1): bite — windup 0.25 s (crouch, mandibles open),
// 0.6 m lunge, 8 damage, recovery 0.45 s. The sprint–freeze run is the CHASE dash
// (brain.applyDash with profile.dash).
import { meleeEngage } from "./common.js";

export const crawlerFamily = Object.freeze({ engage: meleeEngage() });
