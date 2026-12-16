// [B] Space backdrop of the v7 station (02 §12.5): stars (THREE.Points on a sphere,
// fog off) and a planet sprite with a procedural canvas texture in one fixed
// direction per sector. The group follows the camera (visibility system), so the
// sphere (r 150 m) always stays inside the camera far plane (180 m). The station
// walls occlude it; only windows show it.
import * as THREE from "three";
import { createRng } from "../../core/rng.js";

export const STAR_RADIUS = 150;
const PLANET_DISTANCE = 140;
/** Planet direction per sector: east, south, west, north (same order as interior.js PLANET_SIDE). */
const PLANET_DIRECTIONS = Object.freeze([[1, 0], [0, 1], [-1, 0], [0, -1]]);
const PLANET_COLORS = Object.freeze([
    ["#7fb2d9", "#2c4f73", "#0d1a2a"],
    ["#d9a35f", "#7a4a26", "#21130a"],
    ["#a3d98a", "#3f7349", "#0f2014"],
    ["#c98ad9", "#5b3373", "#170c21"],
]);

function planetCanvas(sector) {
    if (typeof document === "undefined" || !document.createElement) return null;
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context) return null;
    const [light, mid, dark] = PLANET_COLORS[(sector - 1) % PLANET_COLORS.length];
    context.clearRect(0, 0, size, size);
    context.save();
    context.beginPath();
    context.arc(size / 2, size / 2, size * 0.46, 0, Math.PI * 2);
    context.clip();
    const body = context.createRadialGradient(size * 0.36, size * 0.34, size * 0.05, size / 2, size / 2, size * 0.5);
    body.addColorStop(0, light);
    body.addColorStop(0.55, mid);
    body.addColorStop(1, dark);
    context.fillStyle = body;
    context.fillRect(0, 0, size, size);
    // Cloud bands.
    const rng = createRng(0x51a7e7 + sector * 977);
    for (let i = 0; i < 9; i += 1) {
        const y = size * (0.12 + rng.float() * 0.76);
        context.fillStyle = `rgba(255,255,255,${(0.05 + rng.float() * 0.08).toFixed(3)})`;
        context.fillRect(0, y, size, 4 + rng.float() * 12);
    }
    // Night side.
    const shade = context.createLinearGradient(size * 0.2, 0, size, size * 0.9);
    shade.addColorStop(0, "rgba(0,0,0,0)");
    shade.addColorStop(0.65, "rgba(0,0,0,0.55)");
    shade.addColorStop(1, "rgba(0,0,0,0.92)");
    context.fillStyle = shade;
    context.fillRect(0, 0, size, size);
    context.restore();
    // Atmosphere rim.
    context.strokeStyle = "rgba(170,210,255,0.35)";
    context.lineWidth = 3;
    context.beginPath();
    context.arc(size / 2, size / 2, size * 0.46, Math.PI * 0.75, Math.PI * 1.6);
    context.stroke();
    return canvas;
}

/**
 * Builds the backdrop group.
 * @param {{ sector: number, seed: number, quality?: string }} options
 * @returns {{ group: THREE.Group, textures: THREE.Texture[], geometries: THREE.BufferGeometry[], materials: THREE.Material[] }}
 */
export function buildBackdrop({ sector, seed, quality = "high" }) {
    const group = new THREE.Group();
    group.name = "station-backdrop";
    const textures = [];
    const geometries = [];
    const materials = [];

    const count = quality === "low" ? 300 : 600;
    const rng = createRng((seed ^ 0x57a25) >>> 0);
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i += 1) {
        // Uniform on the sphere (visual only, Math trig allowed outside the generator).
        const u = rng.float() * 2 - 1;
        const phi = rng.float() * Math.PI * 2;
        const s = Math.sqrt(1 - u * u);
        positions[i * 3] = Math.cos(phi) * s * STAR_RADIUS;
        positions[i * 3 + 1] = u * STAR_RADIUS;
        positions[i * 3 + 2] = Math.sin(phi) * s * STAR_RADIUS;
    }
    const starGeometry = new THREE.BufferGeometry();
    starGeometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    starGeometry.computeBoundingSphere();
    const starMaterial = new THREE.PointsMaterial({
        color: 0xd9f6ff,
        size: 1.6,
        sizeAttenuation: false,
        fog: false,
        depthWrite: false,
    });
    const stars = new THREE.Points(starGeometry, starMaterial);
    stars.name = "station-stars";
    stars.frustumCulled = false;
    stars.renderOrder = -2;
    group.add(stars);
    geometries.push(starGeometry);
    materials.push(starMaterial);

    const canvas = planetCanvas(sector);
    if (canvas) {
        const texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        const material = new THREE.SpriteMaterial({ map: texture, fog: false, depthWrite: false, transparent: true });
        const planet = new THREE.Sprite(material);
        const [dx, dz] = PLANET_DIRECTIONS[(sector - 1) % PLANET_DIRECTIONS.length];
        planet.position.set(dx * PLANET_DISTANCE, 18, dz * PLANET_DISTANCE);
        planet.scale.setScalar(64);
        planet.name = "station-planet";
        planet.renderOrder = -1;
        planet.frustumCulled = false;
        group.add(planet);
        textures.push(texture);
        materials.push(material);
    }
    return { group, textures, geometries, materials };
}
