// [A] render/quality-detect.js (01 §4.7, A4): GPU tier from the renderer string.
import { describe, expect, it, vi } from "vitest";
import {
    GPU_TIERS,
    defaultQuality,
    detectGpuTier,
    probeGpuTier,
    tierFromRenderer,
} from "../../app/static/js/render/quality-detect.js";

const DEBUG_INFO = { UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246 };

function fakeGl(renderer, { unmasked = true, vendor = "Google Inc." } = {}) {
    return {
        RENDERER: 0x1f01,
        VENDOR: 0x1f00,
        getExtension: vi.fn((name) => (unmasked && name === "WEBGL_debug_renderer_info" ? DEBUG_INFO : null)),
        getParameter: vi.fn((parameter) => {
            if (parameter === DEBUG_INFO.UNMASKED_RENDERER_WEBGL) return renderer;
            if (parameter === DEBUG_INFO.UNMASKED_VENDOR_WEBGL) return vendor;
            if (parameter === 0x1f01) return unmasked ? "WebKit WebGL" : renderer;
            if (parameter === 0x1f00) return "WebKit";
            return null;
        }),
    };
}

describe("tierFromRenderer", () => {
    it.each([
        ["ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)", "software"],
        ["Google SwiftShader", "software"],
        ["llvmpipe (LLVM 15.0.7, 256 bits)", "software"],
        ["ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)", "software"],
        ["ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)", "integrated"],
        ["ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)", "integrated"],
        ["Mali-G78", "integrated"],
        ["Adreno (TM) 660", "integrated"],
        ["PowerVR Rogue GE8320", "integrated"],
        ["ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)", "discrete"],
        ["ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)", "discrete"],
        ["ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)", "discrete"],
        ["ANGLE (AMD, AMD Radeon(TM) 680M Direct3D11 vs_5_0 ps_5_0, D3D11)", "discrete"],
        ["Apple GPU", "discrete"],
        ["", "discrete"],
        [null, "discrete"],
    ])("%s → %s", (renderer, tier) => {
        expect(tierFromRenderer(renderer)).toBe(tier);
        expect(GPU_TIERS).toContain(tier);
    });
});

describe("detectGpuTier", () => {
    it("reads the unmasked renderer through WEBGL_debug_renderer_info", () => {
        const result = detectGpuTier(fakeGl("ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11)"));
        expect(result).toEqual({
            tier: "integrated",
            renderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11)",
            vendor: "Google Inc.",
            unmasked: true,
        });
    });

    it("falls back to the masked RENDERER and VENDOR strings", () => {
        const result = detectGpuTier(fakeGl("Intel(R) HD Graphics", { unmasked: false }));
        expect(result.unmasked).toBe(false);
        expect(result.renderer).toBe("Intel(R) HD Graphics");
        expect(result.tier).toBe("integrated");
    });

    it("is discrete without a context or when getParameter throws", () => {
        expect(detectGpuTier(null).tier).toBe("discrete");
        const broken = { getExtension: () => DEBUG_INFO, getParameter: () => { throw new Error("blocked"); } };
        expect(detectGpuTier(broken)).toEqual({ tier: "discrete", renderer: "", vendor: "", unmasked: false });
    });
});

describe("defaultQuality and probeGpuTier", () => {
    it("defaults to low only on software renderers", () => {
        expect(defaultQuality("software")).toBe("low");
        expect(defaultQuality("integrated")).toBe("high");
        expect(defaultQuality("discrete")).toBe("high");
    });

    it("probes a throwaway context and releases it", () => {
        const loseContext = vi.fn();
        const gl = fakeGl("Google SwiftShader");
        const getExtension = gl.getExtension;
        gl.getExtension = vi.fn((name) => (name === "WEBGL_lose_context" ? { loseContext } : getExtension(name)));
        const canvas = { getContext: vi.fn((type) => (type === "webgl2" ? gl : null)) };
        const doc = { createElement: vi.fn(() => canvas) };
        expect(probeGpuTier(doc).tier).toBe("software");
        expect(doc.createElement).toHaveBeenCalledWith("canvas");
        expect(loseContext).toHaveBeenCalledTimes(1);
        expect(probeGpuTier(null).tier).toBe("discrete");
        expect(probeGpuTier({ createElement: () => ({ getContext: () => null }) }).tier).toBe("discrete");
    });
});
