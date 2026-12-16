// [INT] Scene, camera, rendering pipeline and the player; created once on the
// first start and kept across sectors (moved from main.js, 05 §1.1).
import * as THREE from "three";
import { POST } from "../config.js";
import { seededRandom } from "../core/rng.js";
import { Player } from "../player.js";
import { RenderingPipeline } from "../render/pipeline.js";
import { initializeVisuals } from "../visual-utils.js";
import { createPlayerCallbacks } from "../ui/hud-bindings.js";
import { leanTestRender, runtimeQuality } from "./context.js";

export function initRenderer(ctx) {
    if (ctx.renderer) return;
    ctx.scene = new THREE.Scene();
    ctx.camera = new THREE.PerspectiveCamera(ctx.settings.fov, window.innerWidth / window.innerHeight, 0.05, 180);
    ctx.camera.rotation.order = "YXZ";
    ctx.scene.add(ctx.camera);
    // Test runs render lean (no composer, no shadows) unless ?render=full (05 §3.2).
    ctx.rendering = new RenderingPipeline(
        ctx.canvas,
        ctx.scene,
        ctx.camera,
        runtimeQuality(ctx),
        leanTestRender(ctx),
        { postChain: ctx.providers.postChain },
    );
    ctx.renderer = ctx.rendering.renderer;
    // Without a composer (low, lean tests; 04 R-A12): the rig's auto exposure and the camera
    // effects of stream D around the direct frame. The composer path has its own.
    if (ctx.rendering.directLook) {
        ctx.rendering.cameraFX = ctx.visuals?.cameraFX ?? null;
        ctx.rendering.exposureSource = () => {
            const exposure = ctx.level?.lighting?.exposure;
            return (Number.isFinite(exposure) && exposure > 0 ? exposure : 1) * POST.exposureBias;
        };
    }
    initializeVisuals(ctx.renderer, runtimeQuality(ctx));
    applyBrightness(ctx);
    // One light pool per renderer, outlives sectors (05 §3.2, §4.4): a fixed set of lights
    // created once, because adding or removing a light makes three.js recompile every lit
    // shader. The player's muzzle flash and the sector systems only borrow its slots.
    ctx.lights = ctx.providers.lightPool(ctx);

    // visuals (stream D): the procedural weapons and effects (R-A6);
    // bus: player:shot, player:weaponChanged and projectile:impact for D's effects.
    ctx.player = new Player(ctx.camera, ctx.scene, ctx.canvas, ctx.audio, createPlayerCallbacks(ctx), {
        lights: ctx.lights,
        noise: ctx.noise,
        visuals: ctx.visuals ?? null,
        bus: ctx.bus,
    });
    ctx.player.settings = ctx.settings;
    if (ctx.flags.test) ctx.player.random = seededRandom(42);
    window.addEventListener("resize", () => resizeRenderer(ctx));
}

export function applyBrightness(ctx) {
    const scale = ctx.brightness / 100;
    ctx.rendering?.setExposure(scale);
    ctx.level?.lighting?.setBrightness?.(scale);
    document.querySelectorAll("[data-brightness-value]").forEach((label) => {
        label.textContent = `${ctx.brightness} %`;
    });
}

export function resizeRenderer(ctx) {
    if (!ctx.renderer || !ctx.camera) return;
    ctx.rendering.resize();
}
