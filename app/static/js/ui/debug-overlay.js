// [A after F0] ?debug=1 overlay (#render-stats) and the top-down camera on key 0
// (moved from main.js, 05 §1.1). Line format is fixed by 05 §3.8; A2 adds
// `PROG n (+compileEvents)` and the line `SCALE s · ROOMS n` (01 §4.4); A4 appends
// the GPU tier and the fps cap to that line (`· TIER integrated · CAP 60`).
import { getFrameAllocations, perf } from "../core/perf.js";

/**
 * `PROG 42` or `PROG 43 (+1)` when programs compiled after the prewarm (01 §4.4).
 * @param {number} programs renderer.info.programs.length
 * @param {number} compileEvents runtime compiles since the last reset
 */
export function programToken(programs, compileEvents) {
    return compileEvents > 0 ? `PROG ${programs} (+${compileEvents})` : `PROG ${programs}`;
}

/**
 * `SCALE 1.00 · ROOMS 7`; ROOMS shows "-" while room visibility is off.
 * With stream A's pipeline (A4) the GPU tier and the fps cap follow:
 * `SCALE 0.85 · ROOMS 7 · TIER discrete · CAP 60` (`CAP off` = uncapped or 60 Hz display).
 * @param {number} renderScale
 * @param {number} visibleRooms
 * @param {{ tier?: string|null, capFps?: number|null, capMeasured?: boolean }} [extra]
 */
export function scaleLine(renderScale, visibleRooms, extra = null) {
    const scale = Number.isFinite(renderScale) ? renderScale : 1;
    let line = `SCALE ${scale.toFixed(2)} · ROOMS ${visibleRooms > 0 ? visibleRooms : "-"}`;
    if (extra?.tier) line += ` · TIER ${extra.tier}`;
    if (extra && extra.capMeasured !== undefined) {
        line += ` · CAP ${!extra.capMeasured ? "…" : extra.capFps ? extra.capFps : "off"}`;
    }
    return line;
}

export class DebugOverlay {
    constructor(ctx) {
        this.ctx = ctx;
        this.frames = 0;
        this.elapsed = 0;
        this.topDownCamera = false;
        this.perspectiveBackup = null;
        /** restore() functions of the room visibility while the top-down view shows everything. */
        this.restoreRooms = null;
    }

    /** Called by GameLoop.frame() after rendering. */
    update(delta) {
        const { ctx } = this;
        if (!ctx.flags.debug || !ctx.rendering) return;
        this.frames += 1;
        this.elapsed += delta;
        if (this.elapsed < 0.5) return;
        const fps = Math.round(this.frames / this.elapsed);
        const stats = ctx.rendering.getStats();
        const input = ctx.player?.getInputDebug?.() || {};
        const programs = ctx.renderer?.info?.programs?.length ?? 0;
        const visibility = ctx.level?.world?.visibility;
        const visibleRooms = visibility?.visibleCount ?? visibility?.visibleRooms?.size ?? 0;
        const cap = ctx.loop?.frameCap ?? null;
        const extra = stats.pipeline === "v7"
            ? { tier: stats.tier, capFps: cap?.limitFps ?? null, capMeasured: cap ? cap.measured : true }
            : null;
        document.getElementById("render-stats").textContent = [
            `FPS ${String(fps).padStart(3, " ")} · ALLOC ${getFrameAllocations()}`,
            `${stats.quality.toUpperCase()} · ${stats.composer ? "COMPOSER" : "DIRECT"}`,
            `CALLS ${stats.calls} · TRI ${stats.triangles}`,
            `GEO ${stats.geometries} · TEX ${stats.textures} · ${programToken(programs, perf.compileEvents)}`,
            scaleLine(ctx.rendering.renderScale ?? 1, visibleRooms, extra),
            `SSAO ${stats.ssao ? "ON" : "OFF"} · SHADOW ${stats.shadows ? "ON" : "OFF"}`,
            `KEYS ${(input.keys || []).join(",") || "-"} · INSIDE ${input.insideCollider ? "YES" : "no"}`,
            `POS ${input.position ? `${input.position.x.toFixed(1)},${input.position.z.toFixed(1)}` : "-"}`,
            `TOPDOWN ${this.topDownCamera ? "ON (0)" : "off (0)"}`,
        ].join("\n");
        this.frames = 0;
        this.elapsed = 0;
    }

    toggleTopDownCamera() {
        const { camera } = this.ctx;
        const world = this.ctx.level?.world;
        if (!camera || !world) return;
        this.topDownCamera = !this.topDownCamera;
        if (this.topDownCamera) {
            this.perspectiveBackup = {
                fov: camera.fov,
                near: camera.near,
                far: camera.far,
                position: camera.position.clone(),
                rotation: camera.rotation.clone(),
                autoFar: this.ctx.rendering?.autoFar ?? false,
            };
            const extent = Math.max(
                world.bounds.maxX - world.bounds.minX,
                world.bounds.maxZ - world.bounds.minZ,
            );
            camera.position.set(0, Math.max(40, extent), 0);
            camera.rotation.set(-Math.PI / 2, 0, 0, "YXZ");
            camera.fov = 50;
            // A4: the far plane follows the fog; the overview needs the whole station.
            if (this.ctx.rendering) this.ctx.rendering.autoFar = false;
            camera.far = Math.max(camera.far, Math.max(40, extent) * 2);
            camera.updateProjectionMatrix();
            // A5: room visibility (B) and room culling (A) would cull the overview from a
            // camera above the station: show every room until the view is switched back.
            this.restoreRooms = [world.visibility?.showAll?.() ?? null, this.ctx.visibility?.showAll?.() ?? null];
        } else if (this.perspectiveBackup) {
            (this.restoreRooms ?? []).forEach((restore) => restore?.());
            this.restoreRooms = null;
            const backup = this.perspectiveBackup;
            camera.fov = backup.fov;
            camera.near = backup.near;
            camera.far = backup.far;
            camera.position.copy(backup.position);
            camera.rotation.copy(backup.rotation);
            camera.updateProjectionMatrix();
            if (this.ctx.rendering) this.ctx.rendering.autoFar = backup.autoFar;
            this.perspectiveBackup = null;
        }
    }
}

/** In debug mode: shows #render-stats, binds key 0 and hooks the overlay into the loop. */
export function installDebugOverlay(ctx) {
    if (!ctx.flags.debug) return null;
    const overlay = new DebugOverlay(ctx);
    document.getElementById("render-stats").classList.remove("hidden");
    window.addEventListener("keydown", (event) => {
        if (event.code === "Digit0" && !event.repeat) overlay.toggleTopDownCamera();
    });
    ctx.loop.overlay = overlay;
    return overlay;
}
