// [C] Ceiling stalker family (doc 03, 10.1). The ceiling cycle (warning 0.7 s → jump →
// ground → return) stays the legacy one in the runtime; on the floor it slashes with a
// 0.3 s windup (14 damage). This handler serves a stalker driven by the brain.
import { meleeEngage } from "./common.js";

export const stalkerFamily = Object.freeze({ engage: meleeEngage() });
