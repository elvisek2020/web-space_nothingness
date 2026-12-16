// [C] Scavenger swarm body (doc 03, 10.2 and 16.4): 12 rust-brown mites (0.22 m) drawn as
// one InstancedMesh (1 draw call per swarm). A mite: a pear-shaped idiosoma with a pale
// rim, a small gnathosoma with palps and eight thin splayed legs; the legs "scuttle" by
// scaling the whole ring (instance scale wobble), not by bones. SwarmBody offers the part
// of the Rig interface the runtime uses (root, setState, setLod, setShadow, update,
// updateHitSpheres, die, dispose, template.boundingSphere), so a swarm goes through the
// same code paths as the rigged creatures; the boids live in ai/swarm-sim.js.
import * as THREE from "three";
import { killMember, placeAround } from "../../swarm-sim.js";
import { ENEMY_TYPES } from "../../../config.js";
import { boxUv, chitinPaint, counterTint, ellipsoid, limbBetween, limbPaint, mergePlain, paint, PAINT_CHROMA, place, solidPaint, tintColors } from "../geometry-kit.js";
import { SHADE } from "./common.js";

const LOD_DETAIL = Object.freeze([1, 0.6, 0.35]);
const geometries = new Map();
const MEMBER_Y = 0.07; // mite centre above the floor (m)

/** One mite (model space: metres, +Z forward, floor y = 0) at LOD `lod`, shared. */
export function swarmMiteGeometry(lod = 0, elite = false) {
    const key = `${lod}|${elite ? 1 : 0}`;
    let geometry = geometries.get(key);
    if (geometry) return geometry;
    const detail = LOD_DETAIL[Math.max(0, Math.min(2, lod))];
    const seg = (n, min = 3) => Math.max(min, Math.round(n * detail));
    const shade = (r, g, b) => [r * SHADE, g * SHADE, b * SHADE];
    const parts = [];
    // idiosoma: pear-shaped, wider at the back, a low dorsal shield
    const body = ellipsoid({ rx: 0.075, ry: 0.05, rz: 0.1, radial: seg(12, 5), rings: seg(8, 4) });
    const position = body.attributes.position;
    for (let i = 0; i < position.count; i += 1) {
        const z = position.getZ(i);
        position.setX(i, position.getX(i) * (1.12 - z * 1.6));
    }
    place(body, { at: [0, 0.075, -0.02] });
    const base = shade(0.62, 0.5, 0.42);
    const belly = shade(1.0, 0.86, 0.7);
    paint(body, chitinPaint({ seed: elite ? 7 : 5, size: 0.25, base, belly, bellyEdge: -0.2, mottle: 0.25, speckle: 0.5, dorsal: 0.3 }));
    parts.push(body);
    // gnathosoma (mouth parts) and two palps
    const head = ellipsoid({ rx: 0.032, ry: 0.026, rz: 0.035, radial: seg(8, 4), rings: seg(6, 3) });
    place(head, { at: [0, 0.07, 0.085] });
    paint(head, solidPaint(...shade(0.3, 0.24, 0.22), PAINT_CHROMA));
    parts.push(head);
    if (detail > 0.5) {
        for (const side of [1, -1]) {
            const palp = limbBetween([side * 0.018, 0.068, 0.105], [side * 0.03, 0.04, 0.145], { r0: 0.007, r1: 0.004, bulge: 0, radial: 4, rings: 1 });
            paint(palp, limbPaint([0, 0.068, 0.105], [0, 0.04, 0.145], { base: 0.45, tip: 0.2, size: 0.3, tint: shade(1, 1, 1) }));
            parts.push(palp);
        }
    }
    // eight legs: femur up and out, tibia down to the floor
    const legZ = [0.05, 0.015, -0.025, -0.065];
    const footZ = [0.12, 0.04, -0.06, -0.14];
    legZ.forEach((z, i) => {
        for (const side of [1, -1]) {
            const hip = [side * 0.055, 0.07, z];
            const knee = [side * 0.12, 0.1, (z + footZ[i]) / 2];
            const foot = [side * 0.17, 0, footZ[i]];
            const femur = limbBetween(hip, knee, { r0: 0.009, r1: 0.007, bulge: 0.1, radial: seg(4, 3), rings: 1 });
            const tibia = limbBetween(knee, foot, { r0: 0.007, r1: 0.003, bulge: 0, radial: seg(4, 3), rings: 1 });
            paint(femur, limbPaint(hip, knee, { base: 0.55, tip: 0.4, joint: 0.4, size: 0.3, tint: shade(1, 1, 1) }));
            paint(tibia, limbPaint(knee, foot, { base: 0.45, tip: 0.15, joint: 0.4, size: 0.3, tint: shade(1, 1, 1) }));
            parts.push(femur, tibia);
        }
    });
    // elites: two pale dorsal spines
    if (elite) {
        for (const side of [1, -1]) {
            const spine = limbBetween([side * 0.025, 0.115, -0.02], [side * 0.04, 0.17, -0.06], { r0: 0.008, r1: 0.001, bulge: 0, radial: 4, rings: 1 });
            paint(spine, solidPaint(...shade(1.1, 1.0, 0.8), PAINT_CHROMA));
            parts.push(spine);
        }
    }
    parts.forEach((part) => boxUv(part, 6));
    geometry = mergePlain(parts);
    // VIS-3: the mites share the swarm's shell material (dark chitin with a rusty hint);
    // same shell tint rule as the rigs (catalog.js shellTintOf, hue-neutral luminance cap)
    tintColors(geometry, counterTint(ENEMY_TYPES.swarm.color));
    geometry.name = `swarm-mite${elite ? "-elite" : ""}:lod${lod}`;
    geometry.userData.sharedVisual = true;
    geometries.set(key, geometry);
    return geometry;
}

const _matrix = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _pos = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _axis = new THREE.Vector3(0, 1, 0);

/**
 * The swarm's render body and hit spheres. sim = createSwarmState(...) (owned by the
 * runtime); the body writes one instance per living member into the InstancedMesh.
 */
export class SwarmBody {
    /**
     * @param {object} sim ai/swarm-sim.js state
     * @param {object} materials creature material set (shell, hit, burnt …)
     * @param {object} [options] { elite, quality, type }
     */
    constructor(sim, materials, options = {}) {
        this.sim = sim;
        this.materials = materials;
        this.quality = options.quality ?? "high";
        this.elite = Boolean(options.elite);
        this.lod = 0;
        this.root = new THREE.Group();
        this.root.name = `swarm${this.elite ? "-elite" : ""}`;
        this.surfaceRoot = new THREE.Group();
        this.root.add(this.surfaceRoot);
        this.root.userData.model = this.surfaceRoot;
        this.root.userData.rig = this;
        this.noCorpse = true;
        const spread = sim.params.spread ?? 1;
        this.template = {
            key: `enemy-swarm${this.elite ? "-elite" : ""}`,
            family: "swarm",
            baseHeight: MEMBER_Y,
            boundingSphere: new THREE.Sphere(new THREE.Vector3(0, 0.1, 0), spread * 2.2 + 0.6),
            spheres: [],
            legs: [],
            bones: [],
        };
        this.mesh = new THREE.InstancedMesh(swarmMiteGeometry(0, this.elite), materials.shell, sim.n);
        this.mesh.name = `${this.template.key}:instances`;
        this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        this.mesh.boundingSphere = this.template.boundingSphere;
        this.mesh.userData.rigSlot = "shell";
        this.mesh.userData.primaryShell = true;
        this.mesh.count = sim.aliveCount;
        this.surfaceRoot.add(this.mesh);
        this.shellMesh = this.mesh;
        this.glowMesh = null;
        this.extraMesh = null;
        this.meshes = [this.mesh];
        this.state = { hit: false, burning: false, charged: false };
        this.shadow = false;
        this.dead = false;
        this.settled = false;
        this.fresh = true;
        this.hitSpheres = [];
        this.memberOfSphere = [];
        const radius = sim.params.memberRadius ?? 0.15;
        for (let i = 0; i < sim.n; i += 1) {
            this.hitSpheres.push({ name: `m${i}`, x: 0, y: 0, z: 0, r: radius });
            this.memberOfSphere.push(i);
        }
        this._sphereCount = sim.n;
        this.time = 0;
    }

    get drawCalls() {
        return 1;
    }

    get vertexCount() {
        return this.mesh.geometry.attributes.position.count * Math.max(1, this.mesh.count);
    }

    setLod(level) {
        const lod = Math.max(0, Math.min(2, level | 0));
        if (lod === this.lod) return;
        this.lod = lod;
        this.mesh.geometry = swarmMiteGeometry(lod, this.elite);
    }

    /**
     * The swarm never casts a shadow (C3 program budget): 0.22 m mites barely show one, and
     * an instanced caster costs its own depth program (MeshDepthMaterial with instancing),
     * with the shadow map's shared depth material even an order-dependent set of variants.
     * The skinned creatures keep their T0 shadow.
     */
    setShadow() {
        this.shadow = false;
        this.mesh.castShadow = false;
    }

    /** Material swap between shared variants (hit > burnt > shell); no glow part. */
    setState(hit, burning, charged) {
        const state = this.state;
        if (state.hit === hit && state.burning === burning && state.charged === charged) return;
        state.hit = hit;
        state.burning = burning;
        state.charged = charged;
        const m = this.materials;
        this.mesh.material = hit ? m.hit ?? m.shell : burning ? m.burnt ?? m.shell : m.shell;
    }

    reset() {
        placeAround(this.sim, this.root.position.x, this.root.position.z);
        this.fresh = false;
        this._write();
    }

    flinch() {}

    /** Writes the instance matrices (root-local: the root carries position and heading). */
    update(dt) {
        if (!(dt > 0) || this.dead) return;
        this.time += dt;
        this._write();
    }

    _write() {
        const sim = this.sim;
        const root = this.root;
        const heading = root.rotation.y;
        const c = Math.cos(-heading);
        const s = Math.sin(-heading);
        const scale = root.scale.x || 1;
        let k = 0;
        for (let i = 0; i < sim.n; i += 1) {
            if (!sim.alive[i]) continue;
            const wx = (sim.x[i] - root.position.x) / scale;
            const wz = (sim.z[i] - root.position.z) / scale;
            // rotate the world offset into the root frame (rotation.y = heading)
            const lx = wx * c + wz * s;
            const lz = -wx * s + wz * c;
            const wobble = Math.sin(sim.phase[i]);
            _pos.set(lx, ((this.floorY ?? 0) - root.position.y) / scale + Math.abs(wobble) * 0.008, lz);
            _quat.setFromAxisAngle(_axis, sim.heading[i] - heading + wobble * 0.08);
            _scale.set(1 + wobble * 0.06, 1 - Math.abs(wobble) * 0.05, 1 - wobble * 0.04);
            _matrix.compose(_pos, _quat, _scale);
            this.mesh.setMatrixAt(k, _matrix);
            k += 1;
        }
        this.mesh.count = k;
        this.mesh.instanceMatrix.needsUpdate = true;
    }

    /** Hit spheres of the living members in world space (doc 03, 11; one sphere per mite). */
    updateHitSpheres() {
        const sim = this.sim;
        const floorY = this.floorY ?? 0;
        let k = 0;
        for (let i = 0; i < sim.n; i += 1) {
            if (!sim.alive[i]) continue;
            const sphere = this.hitSpheres[k];
            sphere.x = sim.x[i];
            sphere.y = floorY + 0.1;
            sphere.z = sim.z[i];
            sphere.r = sim.params.memberRadius ?? 0.15;
            this.memberOfSphere[k] = i;
            k += 1;
        }
        this.hitSpheres.length = Math.max(k, 0);
        return this.hitSpheres;
    }

    /** A projectile hit sphere `name` (m<i>): that mite dies. Returns true when it was alive. */
    killSphere(name) {
        const index = Number(String(name).slice(1));
        return killMember(this.sim, index);
    }

    die() {
        if (this.dead) return;
        this.dead = true;
        this.mesh.count = 0;
    }

    setDissolve() {}

    dispose() {
        this.root.removeFromParent();
        this.mesh.dispose?.();
    }
}

/** Static facts of the swarm model (test API, unit tests). */
export function swarmModelInfo(params, elite = false) {
    const vertices = [0, 1, 2].map((lod) => swarmMiteGeometry(lod, elite).attributes.position.count);
    return {
        type: "swarm",
        family: "swarm",
        bones: 0,
        legs: 8,
        vertices,
        drawCalls: 1,
        members: params.members,
        spheres: Array.from({ length: params.members }, (_, i) => ({ name: `m${i}`, radius: params.memberRadius ?? 0.15 })),
        boundingRadius: (params.spread ?? 1) * 2.2,
        extraKind: null,
        instanced: true,
    };
}
