// [C] Spitter family (doc 03, 10.1): keeps 8–14 m, sidesteps away under 6 m, spits a
// ballistic acid glob (windup 0.6 s: rears up, the throat sac swells and glows) with a
// partial lead (0.6); 12 damage on a direct hit and a 2 m puddle (5 damage/s for 3 s).
import { rangedEngage } from "./common.js";

export const spitterFamily = Object.freeze({ engage: rangedEngage() });
