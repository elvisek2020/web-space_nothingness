// [D] Stream D install (05 §3.4, §5.2): providers.lighting, providers.flashlight,
// providers.postChain, the material overrides and stream D's warmup specimens.
// render/materials.js keeps the plain factories that the game modules import statically;
// the v7 look (materials-v7.js, lighting-rig-v7.js, post-chain-v7.js, visuals/**) is loaded
// here with a dynamic import() (main.js wires the UI first; a failing install is rolled
// back by game/providers.js#installStreams, the material overrides are reset here).
import { EVENTS } from "../core/events.js";
import { setMaterialOverrides } from "./materials.js";
import { getVisuals, setEffectsBackend } from "../visual-utils.js";

/** @param {object} ctx GameContext (ctx.providers = slots) */
export async function installVisuals(ctx) {
    try {
        const [
            { createMaterialsV7 },
            { runtimeQuality },
            { createLightingV7, prepareLightingSession, restoreLightingSession },
            { createFlashlightController },
            { createLensWarmupSpecimen },
            { FLASHLIGHT, visualProfile },
            { BakeClient },
            { createBackdropWarmupSpecimen },
            { createFx },
            { CameraFX },
            { createViewmodel },
            { SessionBridge },
            { Atmosphere },
            { buildPostChainV7 },
        ] = await Promise.all([
            import("./materials-v7.js"),
            import("../game/context.js"),
            import("./lighting-rig-v7.js"),
            import("./flashlight.js"),
            import("../visuals/fixture-lenses.js"),
            import("../config/visuals.js"),
            import("../visuals/bake/bake-client.js"),
            import("../visuals/env/space-backdrop.js"),
            import("../visuals/fx/impact-fx.js"),
            import("../visuals/view/camera-fx.js"),
            import("../visuals/view/viewmodel.js"),
            import("../visuals/view/session-bridge.js"),
            import("../visuals/audio/atmosphere.js"),
            import("./post-chain-v7.js"),
        ]);
        // TEST-1: the lean test profile (?test=1 without ?render=full) gets LOOK_TEST_OVERRIDES
        // (128² textures generated synchronously, no bake, no dressing, no camera effects);
        // ?render=full draws the production content like game/context.js#leanTestRender.
        const leanOf = (gameCtx) => Boolean(gameCtx?.flags?.test && !gameCtx?.flags?.fullRender);
        const isTest = () => leanOf(ctx);
        // D3: shared v7 materials over the TextureLibrary v2 (04 §7, §12, §13).
        // PERF-5 (V6): the generated textures keep ≈ 115 MB of CPU copies on high. They are
        // freed after their upload only when the core offers the context restore slot: the
        // hook regenerates them (same seeds) before the game resumes after a lost context.
        const restoreHooks = ctx.providers.contextRestoreHooks;
        const cpuRelease = Array.isArray(restoreHooks) && !isTest();
        const materials = createMaterialsV7({
            quality: () => runtimeQuality(ctx),
            test: isTest,
            renderer: () => ctx.renderer ?? null,
            cpuRelease: () => cpuRelease,
        });
        if (cpuRelease) restoreHooks.push(() => materials.restoreTextures());
        // CORR-8: the PMREM environment map exists on the GPU only; a restored context leaves
        // it black (no image-based ambient or reflections) until it is rendered again.
        if (Array.isArray(restoreHooks)) restoreHooks.push((gameCtx) => restoreLightingSession(gameCtx ?? ctx));
        setMaterialOverrides(materials);
        ctx.providers.warmupSpecimens.push(() => materials.createWarmupSpecimen());

        // D7: one bake client per session. Production (and ?render=full) starts its module
        // worker in the menu (the first sector's loading screen then only bakes); lean test
        // runs start it with the first bake.
        const bakeClient = new BakeClient();
        if (!isTest()) bakeClient.prestart();
        // D4: v7 lighting rig over the anchors (04 §5): themes, enriched anchors to
        // the pool, lenses, fog, environment, ambient tracking, room power, bake (D7).
        // D9/D10: one effects facade, camera effects and viewmodel per session (04 §10, §11),
        // created with the first sector (the scene and the radial sprites of textures.js exist then).
        const cameraFX = new CameraFX({ settings: () => ctx.settings ?? null, enabled: !isTest() });
        let fx = null;
        let viewmodel = null;
        let bridge = null;
        const ensureFx = (gameCtx = ctx) => {
            if (fx) return fx;
            if (!gameCtx.scene) return null;
            let radial = null;
            try {
                radial = getVisuals().textures;
            } catch {
                radial = null;
            }
            fx = createFx(gameCtx, {
                profile: visualProfile(runtimeQuality(gameCtx), { visuals: "v7", test: isTest() }),
                test: isTest(),
                glowTexture: radial?.getRadialSprite?.("glow") ?? null,
                smokeTexture: radial?.getRadialSprite?.("smoke") ?? null,
            });
            fx.cameraFX = cameraFX;
            fx.attach(gameCtx.scene);
            // visual-utils.js helpers (createParticleBurst …) draw into the pools from now on.
            setEffectsBackend(fx.legacyBackend);
            ctx.visuals.fx = fx;
            return fx;
        };
        const ensureViewmodel = (gameCtx = ctx) => {
            if (viewmodel) return viewmodel;
            const effects = ensureFx(gameCtx);
            // VIS-4: the darkMetal detail set (normal + ORM) of the session library on the weapon bodies.
            let detail = null;
            try {
                const set = materials.getLibrary().getTiledSet("darkMetal", 1, 1);
                detail = { normal: set.normal, orm: set.orm };
            } catch {
                detail = null;
            }
            viewmodel = createViewmodel(gameCtx, { flashMaterial: effects?.glow.material ?? null, detail });
            ctx.visuals.viewmodel = viewmodel;
            return viewmodel;
        };
        const ensureBridge = () => {
            bridge ??= new SessionBridge(ctx, { cameraFX, viewmodel: () => viewmodel });
            ctx.visuals.bridge = bridge;
            return bridge;
        };

        ctx.providers.lighting = (gameCtx, world, config) => {
            ensureFx(gameCtx);
            return createLightingV7(gameCtx, world, config, {
                quality: runtimeQuality(gameCtx),
                test: leanOf(gameCtx),
                materials,
                bakeClient,
            });
        };
        ctx.providers.warmupSpecimens.push(() => createLensWarmupSpecimen());
        // D8: the space backdrop behind the windows (two shader programs).
        ctx.providers.warmupSpecimens.push(() => createBackdropWarmupSpecimen());

        // D5: flashlight over spot 0 of the pool; one controller per session keeps the
        // state across sectors (04 §5.6). The cookie comes from the texture library.
        const flashlight = createFlashlightController(ctx, {
            cookie: () => materials.getLibrary().getCookie(FLASHLIGHT.cookieSize),
            quality: () => runtimeQuality(ctx),
            test: isTest,
        });
        // prepareScene: fog, background and environment of the look before the first
        // sector (game/session.js#prepareRenderer, before the session warm-up).
        const prepareScene = (gameCtx = ctx) => prepareLightingSession(gameCtx, {
            quality: runtimeQuality(gameCtx),
            test: leanOf(gameCtx),
        });
        ctx.visuals = { ...(ctx.visuals ?? {}), flashlight, prepareScene, bake: bakeClient, cameraFX };
        ctx.providers.flashlight = (gameCtx) => flashlight.createSectorSystem(gameCtx);
        // Test API / visual checks: the procedural viewmodel in place of the player's weapon (F1 only).
        ctx.visuals.setViewmodel = (on) => {
            ensureViewmodel(ctx);
            return ensureBridge().setViewmodel(on);
        };
        ctx.visuals.ensureViewmodel = ensureViewmodel;

        // D9: effects pools (particles, decals, dust, cones, emitters) and the session bridge
        // of the camera effects; system "fx" after every gameplay system (01 §4.6: 1150).
        ctx.providers.levelSystems.push({
            id: "fx",
            order: 1150,
            create(gameCtx, level) {
                const effects = ensureFx(gameCtx);
                if (!effects) return null;
                effects.beginLevel(level);
                const sessionBridge = ensureBridge();
                return {
                    id: "fx",
                    order: 1150,
                    update(dt, t, frame) {
                        effects.update(dt, t, frame);
                        sessionBridge.update(dt, frame);
                    },
                };
            },
        });
        // Prewarm specimens (04 §16.2 items 2–3): every pool and, when created, the three weapons.
        const fxSpecimens = (gameCtx) => ensureFx(gameCtx)?.createWarmupSpecimens() ?? null;
        fxSpecimens.specimenName = "v7-fx";
        // The weapons only when the session uses them (F2: player.js creates the viewmodel in
        // _createWeapon, before the first prewarm; F1: setViewmodelForTest before prewarm()).
        const viewmodelSpecimens = () => viewmodel?.createWarmupSpecimen() ?? null;
        viewmodelSpecimens.specimenName = "v7-viewmodel";
        ctx.providers.warmupSpecimens.push(fxSpecimens, viewmodelSpecimens);

        // D12: procedural sound atmosphere (04 §15): reverb by room class, ventilation, hum,
        // creaks, sector layer, positional loops and footsteps from the camera bob. It starts
        // once GameAudio has its context (production after unlock); test runs never unlock
        // the audio, so there it stays idle (update returns at once, no allocation).
        let atmosphere = null;
        // F2 (R-C3, R-C4): once the atmosphere runs, the one-shot sounds of audio.js get its
        // room reverb through GameAudio's send and the legacy 47 Hz drone stops.
        let linkedContext = null;
        const linkAudio = (audio) => {
            if (!atmosphere?.started || linkedContext === audio.context) return;
            linkedContext = audio.context;
            audio.connectReverb?.(atmosphere.reverbInput);
            audio.suppressAmbient?.(true);
        };
        ctx.providers.levelSystems.push({
            id: "atmosphere",
            order: 1160,
            create(gameCtx, level) {
                const audio = gameCtx.audio;
                if (!audio) return null;
                atmosphere ??= new Atmosphere(audio, { cameraFX: () => cameraFX });
                ctx.visuals.atmosphere = atmosphere;
                atmosphere.start();
                linkAudio(audio);
                atmosphere.beginLevel(level, { emitters: ctx.visuals.fx?.emitters ?? null });
                if (gameCtx.flags?.debug && atmosphere.started) {
                    const { reverb, sectorLayer, candidates, candidateKinds, nodes } = atmosphere.getStats();
                    console.info("[ORION-9] atmosphere", { reverb, sectorLayer, candidates, candidateKinds, nodes });
                }
                const unsubscribe = gameCtx.bus?.on?.(EVENTS.roomEntered, (event) => atmosphere.onRoomEntered(event)) ?? null;
                const camera = gameCtx.camera ?? null;
                return {
                    id: "atmosphere",
                    order: 1160,
                    update(dt, t) {
                        if (!atmosphere.started && !atmosphere.start()) return;
                        linkAudio(audio);
                        atmosphere.update(dt, t, camera?.position ?? null);
                    },
                    dispose() {
                        unsubscribe?.();
                        atmosphere.endLevel();
                    },
                };
            },
        });

        // Baked meshes the rig did not fill (meshes outside world.staticMeshes such as door
        // leaves): the constant bounce of the room each vertex faces (04 §6.3).
        ctx.providers.levelSystems.push({
            id: "visuals-baked-fallback",
            order: 250,
            create(gameCtx, level) {
                level.lighting?.fillBakedConstants?.(gameCtx.scene);
                return null;
            },
        });
        // Production and ?render=full: start the texture workers while the menu is open
        // (R-INT5); the lean test profile generates the 128² sets synchronously on first use.
        if (!isTest()) {
            materials.prefetch().catch((error) => console.warn("[ORION-9] texture prefetch failed", error));
        }
        // D6: post chain (04 §9): scene pass with GTAO, bloom, AgX tone mapping with the
        // rig's exposure, FXAA/SMAA, final pass. The pipeline calls it once when it builds
        // its composer (lean test rendering has none). A's budget keys (msaaSamples, ssao)
        // come from the pipeline's profile, the look keys from the v7 profile.
        ctx.providers.postChain = (pipeline, profile) => {
            const look = visualProfile(pipeline.quality ?? runtimeQuality(ctx), { visuals: "v7", test: isTest() });
            return buildPostChainV7(pipeline, {
                ...look,
                msaaSamples: profile?.msaaSamples ?? 0,
                // A's profile may switch AO off (GPU tier, 01 §4.7): then no GTAO is built at all.
                ssao: Boolean(look.ssao && profile?.ssao !== false),
            }, { ctx });
        };
    } catch (error) {
        setMaterialOverrides(null);
        setEffectsBackend(null);
        throw error;
    }
}
