// [A] GPU tier detection (01 §4.7, A4). Pure module: no three.js; the DOM is used
// only by probeGpuTier(). render/install.js loads it with a dynamic import() and hands
// detectGpuTier to render/pipeline.js; game/context.js#initialQuality uses probeGpuTier.
//
//   software   SwiftShader, llvmpipe, "Software" renderers, Microsoft Basic Render Driver
//              → default quality low, render scale starts at 0.7
//   integrated Intel (not Arc), Mali, Adreno, PowerVR → high with the integrated override
//   discrete   everything else (Apple M*, NVIDIA, AMD, unknown)
//
// The tier only changes defaults; the player's stored choice (orion_quality) wins.

/** @typedef {"software"|"integrated"|"discrete"} GpuTier */

export const GPU_TIERS = Object.freeze(["software", "integrated", "discrete"]);

const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render driver/i;
const INTEL = /intel/i;
const INTEL_ARC = /\barc\b/i;
const MOBILE_INTEGRATED = /\bmali\b|adreno|powervr/i;

/**
 * Tier of an unmasked renderer string (WEBGL_debug_renderer_info), e.g.
 * "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)".
 * @param {string|null|undefined} renderer
 * @returns {GpuTier}
 */
export function tierFromRenderer(renderer) {
    const text = String(renderer ?? "");
    if (!text) return "discrete";
    if (SOFTWARE.test(text)) return "software";
    if (INTEL.test(text) && !INTEL_ARC.test(text)) return "integrated";
    if (MOBILE_INTEGRATED.test(text)) return "integrated";
    return "discrete";
}

/**
 * Reads the renderer string of a WebGL context (unmasked when the browser allows it).
 * @param {WebGLRenderingContext|WebGL2RenderingContext|null} gl
 * @returns {{ tier: GpuTier, renderer: string, vendor: string, unmasked: boolean }}
 */
export function detectGpuTier(gl) {
    if (!gl || typeof gl.getParameter !== "function") {
        return { tier: "discrete", renderer: "", vendor: "", unmasked: false };
    }
    let renderer = "";
    let vendor = "";
    let unmasked = false;
    try {
        const info = gl.getExtension?.("WEBGL_debug_renderer_info");
        if (info) {
            renderer = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) ?? "");
            vendor = String(gl.getParameter(info.UNMASKED_VENDOR_WEBGL) ?? "");
            unmasked = Boolean(renderer);
        }
        if (!renderer) renderer = String(gl.getParameter(gl.RENDERER) ?? "");
        if (!vendor) vendor = String(gl.getParameter(gl.VENDOR) ?? "");
    } catch {
        // Some privacy modes throw on getParameter; keep the defaults.
    }
    return { tier: tierFromRenderer(`${renderer} ${unmasked ? "" : vendor}`.trim()), renderer, vendor, unmasked };
}

/**
 * Default quality without a stored choice (01 §4.7): low on software renderers, high elsewhere.
 * @param {GpuTier} tier
 * @returns {"high"|"low"}
 */
export function defaultQuality(tier) {
    return tier === "software" ? "low" : "high";
}

/**
 * Detects the tier with a throwaway WebGL context (before the game's renderer exists),
 * then releases the context. Returns the discrete tier without WebGL or a document.
 * @param {Document} [doc]
 * @returns {{ tier: GpuTier, renderer: string, vendor: string, unmasked: boolean }}
 */
export function probeGpuTier(doc = globalThis.document) {
    if (!doc?.createElement) return detectGpuTier(null);
    const canvas = doc.createElement("canvas");
    const gl = canvas.getContext?.("webgl2") ?? canvas.getContext?.("webgl") ?? null;
    const result = detectGpuTier(gl);
    gl?.getExtension?.("WEBGL_lose_context")?.loseContext?.();
    return result;
}
