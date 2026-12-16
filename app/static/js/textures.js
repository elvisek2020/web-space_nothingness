// [D] Session texture helpers of visual-utils.js (getVisuals().textures): the radial
// glow and smoke sprites of the effects, projectiles and sprites (canvas, 128²).
// F2 removed the line-drawn v6 panel textures (getMaps); the station, creature and
// prop surfaces come from the v7 TextureLibrary (visuals/textures/texture-library.js).
import * as THREE from "three";

const SPRITE_SIZE = 128;

function createCanvas(size) {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    return { canvas, context: canvas.getContext("2d") };
}

export class TextureLibrary {
    /**
     * @param {THREE.WebGLRenderer|object|null} renderer kept for the visual context
     * @param {"high"|"low"} quality kept for the visual context
     */
    constructor(renderer, quality) {
        this.renderer = renderer;
        this.quality = quality;
        this.base = new Map();
    }

    /** Shared radial sprite texture: "glow" (white, additive) or "smoke" (grey, alpha). */
    getRadialSprite(kind = "glow") {
        const cacheKey = `sprite:${kind}`;
        if (this.base.has(cacheKey)) return this.base.get(cacheKey);
        const { canvas, context } = createCanvas(SPRITE_SIZE);
        const half = SPRITE_SIZE / 2;
        const gradient = context.createRadialGradient(half, half, 0, half, half, half);
        if (kind === "smoke") {
            gradient.addColorStop(0, "rgba(190,205,210,0.55)");
            gradient.addColorStop(0.45, "rgba(100,115,120,0.28)");
            gradient.addColorStop(1, "rgba(30,35,38,0)");
        } else {
            gradient.addColorStop(0, "rgba(255,255,255,1)");
            gradient.addColorStop(0.2, "rgba(255,255,255,0.85)");
            gradient.addColorStop(1, "rgba(255,255,255,0)");
        }
        context.fillStyle = gradient;
        context.fillRect(0, 0, SPRITE_SIZE, SPRITE_SIZE);
        const texture = new THREE.CanvasTexture(canvas);
        texture.name = cacheKey;
        texture.colorSpace = THREE.SRGBColorSpace;
        this.base.set(cacheKey, texture);
        return texture;
    }

    dispose() {
        this.base.forEach((texture) => texture.dispose());
        this.base.clear();
    }
}
