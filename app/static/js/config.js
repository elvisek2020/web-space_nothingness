// Barrel of re-exports (05 §3.6). New constants belong in the owning stream's
// config/*.js file; `export *` picks them up without touching this file.
export * from "./config/core.js";
export * from "./config/weapons.js";
export * from "./config/features.js";
export * from "./config/enemies.js";
export * from "./config/noise.js";
export * from "./config/world.js";
export * from "./config/visuals.js";
export * from "./config/render-budget.js";
export * from "./config/limits.js";
export { LEVEL_CONFIGS } from "./config/levels.js";
