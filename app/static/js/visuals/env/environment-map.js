// Procedural station environment for reflections (04 §5.7): a small scene with
// no lights at all (emission only): a dark 12 × 4 × 12 m room, 6 emissive
// ceiling strips in the sector's main colour, 2 emergency beacons and an accent
// strip on the floor. PMREMGenerator.fromScene turns it into the scene's
// environment once per sector, always at the same size (LOOK.envMapSize), so the
// program keys of the lit materials never change during the session.
// RoomEnvironment from the addons is not used by the v7 look (04 §16.3).
//
// D11 (program budget, 01 §5): the generator and the emission-only materials are
// released after every build, so their five programs (blur, GGX convolution,
// background box, walls, strips) exist only while a sector is built (loading
// screen), never during play. The next sector compiles them again before its
// prewarm; nothing compiles during the game.
import * as THREE from "three";
import { hexToLinearRGB, kelvinToLinearRGB } from "../photometry.js";

export const ENVIRONMENT_ROOM = Object.freeze({
    width: 12,
    height: 4,
    depth: 12,
    wallRadiance: 0.03, //  dark room (albedo 0.04, lit by its own strips)
    stripRadiance: 6,
    emergencyRadiance: 3,
    accentRadiance: 0.8,
    sigma: 0.04,
});

function basic(name) {
    const material = new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false, toneMapped: false });
    material.name = name;
    return material;
}

/**
 * The emission-only scene (created once per session, recoloured per sector).
 * @returns {{ scene: THREE.Scene, setTheme(theme: object, accent?: number): void, dispose(): void }}
 */
export function createEnvironmentScene() {
    const room = ENVIRONMENT_ROOM;
    const scene = new THREE.Scene();
    scene.name = "v7-environment";
    const geometries = [];
    const box = (w, h, d) => {
        const geometry = new THREE.BoxGeometry(w, h, d);
        geometries.push(geometry);
        return geometry;
    };
    const walls = basic("v7-env-walls");
    walls.side = THREE.BackSide;
    const strips = basic("v7-env-strips");
    const emergency = basic("v7-env-emergency");
    const accent = basic("v7-env-accent");

    scene.add(new THREE.Mesh(box(room.width, room.height, room.depth), walls));
    const stripGeometry = box(2.6, 0.06, 0.32);
    for (let row = 0; row < 2; row += 1) {
        for (let column = 0; column < 3; column += 1) {
            const strip = new THREE.Mesh(stripGeometry, strips);
            strip.position.set((column - 1) * 3.6, room.height / 2 - 0.05, (row - 0.5) * 4.8);
            scene.add(strip);
        }
    }
    const beaconGeometry = box(0.22, 0.22, 0.22);
    [-1, 1].forEach((side) => {
        const beacon = new THREE.Mesh(beaconGeometry, emergency);
        beacon.position.set(side * (room.width / 2 - 0.2), 0.6, side * 2.5);
        scene.add(beacon);
    });
    const floorStrip = new THREE.Mesh(box(room.width - 1, 0.02, 0.16), accent);
    floorStrip.position.set(0, -room.height / 2 + 0.02, 0);
    scene.add(floorStrip);

    const linear = { r: 0, g: 0, b: 0 };
    const paint = (material, rgb, scale) => material.color.setRGB(rgb.r * scale, rgb.g * scale, rgb.b * scale);
    return {
        scene,
        setTheme(theme, accentHex = 0x3fd0ff) {
            walls.color.setRGB(room.wallRadiance, room.wallRadiance, room.wallRadiance);
            paint(strips, kelvinToLinearRGB(theme?.mainK ?? 4300, theme?.whiteK, linear), room.stripRadiance);
            paint(emergency, hexToLinearRGB(theme?.emergency?.color ?? 0xff2a1a, linear), room.emergencyRadiance);
            paint(accent, hexToLinearRGB(accentHex, linear), room.accentRadiance);
        },
        /** Frees the programs of the materials; they stay usable (the next render compiles again). */
        releasePrograms() {
            [walls, strips, emergency, accent].forEach((material) => material.dispose());
        },
        dispose() {
            geometries.forEach((geometry) => geometry.dispose());
            [walls, strips, emergency, accent].forEach((material) => material.dispose());
        },
    };
}

/**
 * One PMREM environment per sector. By default (`releasePrograms`, D11) the PMREM
 * generator lives only for one build and the scene's materials free their programs
 * afterwards, so the session keeps none of the five environment programs alive.
 */
export class EnvironmentMaps {
    /**
     * @param {THREE.WebGLRenderer} renderer
     * @param {{ size?: number, releasePrograms?: boolean, createGenerator?: (renderer) => THREE.PMREMGenerator }} [options]
     *   size = cube size (LOOK.envMapSize), fixed for the session; releasePrograms = false keeps the
     *   generator for the session; createGenerator for tests (Node has no WebGL)
     */
    constructor(renderer, { size = 256, releasePrograms = true, createGenerator = null } = {}) {
        this.renderer = renderer;
        this.size = size;
        this.releasePrograms = releasePrograms;
        this.createGenerator = createGenerator ?? ((target) => new THREE.PMREMGenerator(target));
        this.generator = null;
        this.environment = createEnvironmentScene();
        this.target = null;
        this.key = null;
        this.theme = null;
        this.accent = undefined;
        this.builds = 0;
        this.lastMs = 0;
    }

    /** Current environment texture (null before the first update). */
    get texture() {
        return this.target?.texture ?? null;
    }

    /**
     * PMREM for a sector theme; the same theme and accent reuse the current map.
     * The previous render target is disposed after the new one exists.
     * @returns {THREE.Texture}
     */
    update(theme, accent) {
        const key = `${theme?.key ?? "?"}|${theme?.mainK ?? 0}|${theme?.emergency?.color ?? 0}|${accent ?? 0}`;
        if (this.target && key === this.key) return this.target.texture;
        const started = globalThis.performance?.now?.() ?? Date.now();
        this.theme = theme;
        this.accent = accent;
        this.environment.setTheme(theme, accent);
        this.generator ??= this.createGenerator(this.renderer);
        const target = this.generator.fromScene(this.environment.scene, ENVIRONMENT_ROOM.sigma, 0.1, 100, {
            size: this.size,
        });
        target.texture.name = "v7-environment";
        if (this.releasePrograms) {
            this.generator.dispose();
            this.generator = null;
            this.environment.releasePrograms();
        }
        const previous = this.target;
        this.target = target;
        this.key = key;
        previous?.dispose();
        this.builds += 1;
        this.lastMs = (globalThis.performance?.now?.() ?? Date.now()) - started;
        return target.texture;
    }

    /**
     * Renders the current map again (CORR-8): the PMREM target is the only texture of the
     * look that exists on the GPU alone, so a restored WebGL context leaves it black (no
     * image-based ambient or reflections) until it is rebuilt for the same theme.
     * @returns {THREE.Texture|null} the new texture; null before the first update
     */
    rebuild() {
        if (!this.target || !this.theme) return this.texture;
        this.key = null;
        return this.update(this.theme, this.accent);
    }

    dispose() {
        this.target?.dispose();
        this.target = null;
        this.key = null;
        this.theme = null;
        this.environment.dispose();
        this.generator?.dispose();
        this.generator = null;
    }
}
