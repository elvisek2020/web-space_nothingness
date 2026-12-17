// Shared settings of the measurement probes in scripts/probes (headless Chromium with the real GPU).
//
// A probe drives a running game server; it never starts one. Start it first (see CLAUDE.md,
// "Ruční server"), with ENABLE_TEST_API=true for the probes that use ?test=1.
//   PROBE_PORT  port of that server (default 4174)
//   PROBE_OUT   folder for results and screenshots (default test-results/probes, ignored by git)
import { fileURLToPath } from "node:url";

export { chromium } from "playwright-core";

export const DEFAULT_PORT = process.env.PROBE_PORT ?? "4174";
export const OUT_ROOT = process.env.PROBE_OUT ?? fileURLToPath(new URL("../../test-results/probes", import.meta.url));

// Without these flags headless Chromium falls back to software rendering or throttles rAF,
// and every timing or brightness number is wrong.
export const GPU_ARGS = [
    "--enable-gpu",
    "--use-angle=metal",
    "--ignore-gpu-blocklist",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
];
