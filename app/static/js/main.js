// [INT] Bootstrap: test/debug mode, game context, UI wiring, stream installs,
// game loop (05 §3.1, §5.2). Game logic lives in game/*, UI in ui/*, the test API in test-api/*.
import { createGameContext } from "./game/context.js";
import { installStreams } from "./game/providers.js";
import { wireUi } from "./ui/menu.js";
import { installAi } from "./ai/install.js";
import { installRender } from "./render/install.js";
import { installVisuals } from "./render/visuals-install.js";
import { installWorld } from "./world/install.js";

const parameters = new URLSearchParams(window.location.search);
// Test API (godmode, level skip, …) only when the server allows it (ENABLE_TEST_API).
const TEST_MODE = parameters.get("test") === "1" && document.body.dataset.testApi === "1";
const DEBUG_MODE = parameters.get("debug") === "1";

// ?render=full (test only) is parsed by createGameContext (05 §3.2).
const ctx = createGameContext({ test: TEST_MODE, debug: DEBUG_MODE, search: parameters });

// The UI is wired first (R-INT8): login, leaderboard and settings work while the streams
// still load their modules. Starting a run waits for ctx.streamsReady (game/session.js).
wireUi(ctx);
// Each stream fills only its own provider slots and imports its modules dynamically.
ctx.streamsReady = installStreams(ctx, [
    ["render", installRender], //   [A] lightPool, prewarm
    ["world", installWorld], //     [B] world, minimap
    ["ai", installAi], //           [C] enemies
    ["visuals", installVisuals], // [D] lighting, flashlight, postChain
]);
if (TEST_MODE) {
    // Production never downloads the test API; tests wait for window.__game (tests/e2e/helpers.js),
    // which appears only after every stream is installed.
    ctx.streamsReady
        .then(() => import("./test-api/index.js"))
        .then((module) => module.exposeTestApi(ctx))
        .catch((error) => console.error("[ORION-9] test API failed to load", error));
}
ctx.loop.start();
