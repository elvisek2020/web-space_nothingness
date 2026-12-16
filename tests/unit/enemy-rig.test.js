// [C] Procedural creature rigs (doc 03, 13 and 18.1 `enemy-rig.test.js`): every model
// faces +Z (the head ends up on the target side after _face(), regression of the
// turned legacy models), ≤ 3 draw calls, vertex budgets per LOD, hit spheres, IK that
// keeps the bone lengths and plants the feet, the ceiling flip, shared material
// variants swapped (never cloned), corpses, hit math and the prewarm specimens.
// Runs in Node with three and without a renderer.
import * as THREE from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENEMY_TYPES } from "../../app/static/js/config.js";
import { EnemyManager } from "../../app/static/js/enemies.js";
import { createCreatureRig, creatureModelInfo, getCreatureTemplate, RIG_TYPES, shellTintOf } from "../../app/static/js/ai/models/catalog.js";
import { clearCreatureMaterialCache, getCreatureMaterialSet, materialsOfSet, SAC_EMISSION_SCALE } from "../../app/static/js/ai/models/creature-materials.js";
import { swarmMiteGeometry } from "../../app/static/js/ai/models/creatures/swarm.js";
import { carapace, CARAPACE_KEEL, chitinPaint, COUNTER_TINT, counterTint, limbPaint, mergePlain, paint, paintSaturation, taperedLimb, tintColors } from "../../app/static/js/ai/models/geometry-kit.js";
import { CREATURE_LOOK, desaturated } from "../../app/static/js/render/materials-v7.js";
import { createRigDrive, headFacingDot, templateGeometry } from "../../app/static/js/ai/models/rig.js";
import { CorpseField } from "../../app/static/js/ai/runtime/corpses.js";
import { hitMultiplier, segmentSphereT } from "../../app/static/js/ai/runtime/hits.js";
import { createRuntime, installDomStub, removeDomStub } from "./ai-runtime-helpers.js";

// Rigged types (the swarm is an InstancedMesh body, tested on its own below).
const TYPES = RIG_TYPES;
// LOD0 vertex budgets (doc 03, 13.3); LOD1 ≤ 60 %, LOD2 ≤ 30 % of it.
const BUDGET = { crawler: 3500, CEILING_STALKER: 4500, hunter: 4500, spitter: 4500 };
const budgetOf = (type) => BUDGET[type] ?? (ENEMY_TYPES[type].boss ? 12000 : 4500);

/** Stand-in for render/materials.js#creatureMaterials (doc 03 18.1: stub, no renderer). */
function stubFactory(complete) {
    const made = [];
    const factory = (type, variant) => {
        const material = (name) => {
            const m = new THREE.MeshStandardMaterial({ name: `${type}:${name}` });
            made.push(m);
            return m;
        };
        const set = { shell: material("shell"), dark: material("dark"), eye: material("eye") };
        if (variant.ranged) set.sac = material("sac");
        if (complete) Object.assign(set, { shellHit: material("hit"), shellBurn: material("burnt"), glowCharged: material("charged"), plate: material("plate") });
        return set;
    };
    factory.made = made;
    return factory;
}

function stubMaterials(type) {
    return getCreatureMaterialSet(type, { elite: false }, stubFactory(true));
}

function walk(rig, drive, { vx = 0, vz = 1.2, seconds = 2, heading = null } = {}) {
    const frames = Math.round(seconds * 60);
    for (let i = 0; i < frames; i += 1) {
        rig.root.position.x += vx / 60;
        rig.root.position.z += vz / 60;
        rig.root.rotation.y = heading ?? Math.atan2(vx, vz);
        rig.update(1 / 60, drive);
    }
}

beforeAll(() => installDomStub());
afterAll(() => removeDomStub());

describe("creature models (doc 03, 13.1–13.3)", () => {
    it.each(TYPES)("%s: ≤ 3 draw calls, vertex budget per LOD, hit spheres, valid skin", (type) => {
        for (const elite of [false, true]) {
            const info = creatureModelInfo(type, elite);
            const budget = budgetOf(type);
            expect(info.drawCalls).toBeGreaterThanOrEqual(2);
            expect(info.drawCalls).toBeLessThanOrEqual(3);
            expect(info.vertices[0]).toBeLessThanOrEqual(budget);
            expect(info.vertices[1]).toBeLessThanOrEqual(0.6 * budget);
            expect(info.vertices[2]).toBeLessThanOrEqual(0.3 * budget);
            expect(info.vertices[1]).toBeLessThan(info.vertices[0]);
            expect(info.vertices[2]).toBeLessThanOrEqual(info.vertices[1]);
            expect(info.spheres.length).toBeGreaterThanOrEqual(1);
            expect(info.spheres.length).toBeLessThanOrEqual(5);
            info.spheres.forEach((sphere) => expect(sphere.radius).toBeGreaterThan(0.05));
            const template = getCreatureTemplate(type, elite);
            for (let lod = 0; lod < 3; lod += 1) {
                const set = templateGeometry(template, lod);
                Object.values(set).filter(Boolean).forEach((geometry) => {
                    const index = geometry.attributes.skinIndex;
                    const weight = geometry.attributes.skinWeight;
                    expect(geometry.attributes.color).toBeTruthy();
                    expect(geometry.attributes.uv).toBeTruthy();
                    for (let i = 0; i < index.count; i += 1) {
                        expect(index.getX(i)).toBeLessThan(template.bones.length);
                        expect(index.getY(i)).toBeLessThan(template.bones.length);
                        expect(Math.abs(weight.getX(i) + weight.getY(i) + weight.getZ(i) + weight.getW(i) - 1)).toBeLessThan(1e-5);
                    }
                });
            }
        }
    });

    it.each(TYPES)("%s: the head is on +Z in model space (forward: '+Z')", (type) => {
        const template = getCreatureTemplate(type, false);
        expect(template.head).toBeGreaterThanOrEqual(0);
        expect(template.headAbs[2]).toBeGreaterThan(template.bodyAbs[2] + 0.1);
        // every leg rests on the ground and is reachable
        template.legs.forEach((leg) => {
            expect(Math.abs(leg.rest[1])).toBeLessThan(1e-9);
            expect(leg.L1).toBeGreaterThan(0.05);
            expect(leg.L2).toBeGreaterThan(0.05);
        });
    });

    it.each(TYPES)("%s: after _face() the head is on the target side (regression of turned models)", (type) => {
        const rig = createCreatureRig(type, { materials: stubMaterials(type), rng: () => 0.5 });
        const drive = createRigDrive();
        const enemy = { group: rig.root };
        rig.root.position.set(0, ENEMY_TYPES[type].ceilingStalker ? 0.6 : 0.5, 0);
        rig.reset(drive);
        for (let k = 0; k < 8; k += 1) {
            const angle = (k / 8) * Math.PI * 2 + 0.3;
            const tx = Math.sin(angle) * 10;
            const tz = Math.cos(angle) * 10;
            EnemyManager.prototype._face.call(null, enemy, tx, tz);
            rig.update(1 / 60, drive);
            expect(headFacingDot(rig, tx, tz)).toBeGreaterThan(0.5);
        }
        rig.dispose();
    });

    it("templates are shared per (type, variant); elites add spines", () => {
        expect(getCreatureTemplate("crawler", false)).toBe(getCreatureTemplate("crawler", false));
        expect(getCreatureTemplate("crawler", true)).not.toBe(getCreatureTemplate("crawler", false));
        expect(creatureModelInfo("crawler", true).vertices[0]).toBeGreaterThan(creatureModelInfo("crawler", false).vertices[0]);
        const a = createCreatureRig("hunter", { materials: stubMaterials("hunter") });
        const b = createCreatureRig("hunter", { materials: stubMaterials("hunter") });
        expect(a.shellMesh.geometry).toBe(b.shellMesh.geometry);
        expect(a.shellMesh.geometry.userData.sharedVisual).toBe(true);
        expect(a.skeleton).not.toBe(b.skeleton);
        expect(a.skeleton.boneInverses).toBe(b.skeleton.boneInverses);
        a.dispose();
        b.dispose();
    });
});

// VIS-3 (part C): the creatures are dark, wet chitin with a hint of their type. The shell
// material carries the type colour (stream D: desaturated and lerped towards near-black
// chitin, CREATURE_LOOK) and the vertex paint multiplies it: a near-grey pattern (plates,
// joints, belly) × the type's shell tint. The saturation and the hue that matter are the
// ones of the product on the REAL material colour: a copy of the formula here once hid that
// the tint overshot into the complement of the type after the material was desaturated.
describe("creature paint and segment shapes (VIS-3)", () => {
    const linear = (hex) => new THREE.Color(hex);
    /** Shell colour of the v7 material set (render/materials-v7.js creatureMaterials). */
    const shellColor = (type) => desaturated(linear(ENEMY_TYPES[type].color), CREATURE_LOOK.desaturate)
        .lerp(linear(CREATURE_LOOK.chitin), CREATURE_LOOK.chitinMix);
    const hueOf = (r, g, b) => new THREE.Color(r, g, b).getHSL({}, THREE.LinearSRGBColorSpace).h * 360;
    const hueDistance = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
    const saturation = (r, g, b) => {
        const max = Math.max(r, g, b);
        return max > 1e-9 ? (max - Math.min(r, g, b)) / max : 0;
    };
    /** Average saturation and luminance of the shell paint × a colour. */
    const product = (geometry, color) => {
        const paintColors = geometry.attributes.color;
        let sat = 0;
        let luma = 0;
        for (let i = 0; i < paintColors.count; i += 1) {
            const r = paintColors.getX(i) * color.r;
            const g = paintColors.getY(i) * color.g;
            const b = paintColors.getZ(i) * color.b;
            sat += saturation(r, g, b);
            luma += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        return { saturation: sat / paintColors.count, luma: luma / paintColors.count };
    };
    const shellOf = (type) => (type === "swarm" ? swarmMiteGeometry(0, false) : templateGeometry(getCreatureTemplate(type, false), 0).shell);
    const ALL = [...TYPES, "swarm"];

    it("counterTint caps the luminance; a strength above 0 is the complement of the type hue", () => {
        for (const type of ALL) {
            const color = linear(ENEMY_TYPES[type].color);
            const tint = counterTint(ENEMY_TYPES[type].color);
            const own = 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;
            const lumaOf = (t) => 0.2126 * color.r * t[0] + 0.7152 * color.g * t[1] + 0.0722 * color.b * t[2];
            expect(lumaOf(tint), type).toBeCloseTo(Math.min(own, COUNTER_TINT.lumaCap), 5);
            expect(shellTintOf(type)).toEqual(tint);
            // the default is hue-neutral: the material alone decides hue and saturation
            expect(COUNTER_TINT.strength).toBe(0);
            expect(tint[1], type).toBeCloseTo(tint[0], 9);
            expect(tint[2], type).toBeCloseTo(tint[0], 9);
            // an explicit strength removes saturation from the raw type colour, keeps the
            // luminance rule and the strongest channel
            const half = counterTint(ENEMY_TYPES[type].color, { strength: 0.65 });
            const before = saturation(color.r, color.g, color.b);
            const after = saturation(color.r * half[0], color.g * half[1], color.b * half[2]);
            expect(after, type).toBeLessThan(before);
            expect(lumaOf(half), type).toBeCloseTo(Math.min(own, COUNTER_TINT.lumaCap), 5);
            const channels = [color.r, color.g, color.b];
            const tinted = channels.map((value, i) => value * half[i]);
            expect(tinted.indexOf(Math.max(...tinted)), type).toBe(channels.indexOf(Math.max(...channels)));
        }
        // a grey colour needs no correction (only the luminance cap); strength 1 makes any
        // colour grey; black is left alone
        counterTint(0x808080).forEach((value) => expect(value).toBeCloseTo(1, 5));
        counterTint(0xffffff).forEach((value) => expect(value).toBeCloseTo(COUNTER_TINT.lumaCap, 5));
        const full = counterTint(0x59c45a, { strength: 1, lumaCap: 1 });
        const green = linear(0x59c45a);
        expect(saturation(green.r * full[0], green.g * full[1], green.b * full[2])).toBeLessThan(1e-6);
        expect(counterTint(0x000000)).toEqual([1, 1, 1]);
    });

    it.each(ALL)("%s: the shell paint × the shell colour is dark and only faintly coloured", (type) => {
        const shell = shellOf(type);
        const tint = shellTintOf(type);
        const type_ = linear(ENEMY_TYPES[type].color);
        const material = shellColor(type);
        const typeSaturation = saturation(type_.r, type_.g, type_.b);
        const onMaterial = product(shell, material);
        const onType = product(shell, type_);
        // on the v7 shell material: a hint of the type, never a saturated toy colour
        expect(onMaterial.saturation).toBeLessThan(0.55);
        expect(onMaterial.saturation).toBeLessThan(typeSaturation * 0.65);
        // … and the hint is the type's own hue, not its complement (types with a visible tint)
        const tinted = [material.r * tint[0], material.g * tint[1], material.b * tint[2]];
        if (saturation(...tinted) > 0.15) {
            expect(hueDistance(hueOf(...tinted), hueOf(type_.r, type_.g, type_.b)), `${type} hue`).toBeLessThan(25);
        }
        expect(onMaterial.luma).toBeLessThan(0.03); // dark chitin (albedo)
        // … but not a black hole (the mites of the swarm are the darkest: 0.0019 on the
        // 0x0d0f10 chitin of the round-2 material)
        expect(onMaterial.luma).toBeGreaterThan(0.0015);
        // the near-grey pattern adds next to no saturation to the type colour itself
        expect(onType.saturation).toBeLessThan(typeSaturation + 0.02);
        // the pattern itself (paint without the hue correction) is close to grey
        const pattern = shell.clone();
        tintColors(pattern, tint.map((value) => 1 / value));
        expect(paintSaturation(pattern)).toBeLessThan(0.2);
    });

    it("every LOD of a template carries the same shell tint; glow and extra parts are not tinted", () => {
        for (const type of ["crawler", "spitter", "ram"]) {
            const template = getCreatureTemplate(type, false);
            expect(template.shellTint).toEqual(shellTintOf(type));
            const tint = template.shellTint;
            const hueOf = (geometry) => {
                const c = geometry.attributes.color;
                let r = 0;
                let g = 0;
                let b = 0;
                for (let i = 0; i < c.count; i += 1) {
                    r += c.getX(i);
                    g += c.getY(i);
                    b += c.getZ(i);
                }
                return [r / g, b / g];
            };
            const base = hueOf(templateGeometry(template, 0).shell);
            for (const lod of [1, 2]) {
                const [rg, bg] = hueOf(templateGeometry(template, lod).shell);
                expect(rg).toBeCloseTo(base[0], 0);
                expect(bg).toBeCloseTo(base[1], 0);
            }
            // the shell's average hue is the tint's (the pattern is near grey)
            expect(base[0] / (tint[0] / tint[1])).toBeGreaterThan(0.8);
            expect(base[0] / (tint[0] / tint[1])).toBeLessThan(1.25);
            const set = templateGeometry(template, 0);
            for (const slot of ["glow", "extra"]) {
                if (!set[slot]) continue;
                expect(paintSaturation(set[slot]), `${type} ${slot}`).toBeLessThan(0.05);
            }
        }
    });

    it("joints are dark: the ends of a body segment and of a limb are darker than the middle", () => {
        const out = { r: 0, g: 0, b: 0 };
        const lumaOf = (fn, x, y, z, ny = 0.1) => {
            fn(x, y, z, 1, ny, 0, out);
            return 0.2126 * out.r + 0.7152 * out.g + 0.0722 * out.b;
        };
        const segment = chitinPaint({ seed: 3, mottle: 0, speckle: 0, hue: 0, endFrom: -0.5, endTo: 0.5 });
        const plain = chitinPaint({ seed: 3, mottle: 0, speckle: 0, hue: 0 });
        expect(lumaOf(segment, 0.2, 0, 0)).toBeCloseTo(lumaOf(plain, 0.2, 0, 0), 6);
        expect(lumaOf(segment, 0.2, 0, 0.49)).toBeLessThan(lumaOf(segment, 0.2, 0, 0) * 0.6);
        expect(lumaOf(segment, 0.2, 0, -0.49)).toBeLessThan(lumaOf(segment, 0.2, 0, 0) * 0.6);
        const limb = limbPaint([0, 0, 0], [0, 1, 0], { mottle: 0, hue: 0, base: 0.5, tip: 0.5 });
        expect(lumaOf(limb, 0, 0.01, 0)).toBeLessThan(lumaOf(limb, 0, 0.5, 0) * 0.5);
        expect(lumaOf(limb, 0, 0.99, 0)).toBeLessThan(lumaOf(limb, 0, 0.5, 0) * 0.5);
        // the under side of a limb (normal pointing down) is darker than its top
        expect(lumaOf(limb, 0, 0.5, 0, -0.8)).toBeLessThan(lumaOf(limb, 0, 0.5, 0, 0.5) * 0.8);
    });

    it("segments are keeled, fluted and thorned without leaving the vertex budget", () => {
        // carapace keels: same vertices, a wider shoulder at the keel angle
        const options = { length: 1, width: 0.6, height: 0.4, radial: 16, rings: 10 };
        const smooth = carapace({ ...options, keel: 0 });
        const keeled = carapace(options);
        expect(keeled.attributes.position.count).toBe(smooth.attributes.position.count);
        let moved = 0;
        let highest = 0;
        for (let i = 0; i < smooth.attributes.position.count; i += 1) {
            const dx = Math.abs(keeled.attributes.position.getX(i)) - Math.abs(smooth.attributes.position.getX(i));
            const dy = keeled.attributes.position.getY(i) - smooth.attributes.position.getY(i);
            if (smooth.attributes.position.getY(i) <= 0) {
                expect(Math.abs(dx) + Math.abs(dy)).toBeLessThan(1e-9); // the belly keeps its shape
                continue;
            }
            expect(dx).toBeGreaterThanOrEqual(-1e-9);
            expect(dy).toBeGreaterThanOrEqual(-1e-9);
            const growth = Math.hypot(dx, dy) / Math.max(1e-9, Math.hypot(smooth.attributes.position.getX(i), smooth.attributes.position.getY(i)));
            if (growth > 0.01) moved += 1;
            if (growth > highest) highest = growth;
        }
        expect(moved).toBeGreaterThan(10);
        expect(highest).toBeGreaterThan(CARAPACE_KEEL.amount * 0.7);
        expect(highest).toBeLessThanOrEqual(CARAPACE_KEEL.amount + 1e-6);
        // fluted limbs: same vertices, the cross-section is not a circle any more
        const round = taperedLimb({ length: 1, r0: 0.1, r1: 0.05, radial: 6, rings: 4 });
        const fluted = taperedLimb({ length: 1, r0: 0.1, r1: 0.05, radial: 6, rings: 4, flutes: 3, fluteDepth: 0.14 });
        expect(fluted.attributes.position.count).toBe(round.attributes.position.count);
        const radii = (geometry) => {
            const set = [];
            const position = geometry.attributes.position;
            for (let i = 0; i < position.count; i += 1) {
                if (Math.abs(position.getY(i) - 0.5) < 0.12) set.push(Math.hypot(position.getX(i), position.getZ(i)));
            }
            return Math.max(...set) / Math.min(...set);
        };
        expect(radii(fluted)).toBeGreaterThan(radii(round) * 1.2);
        // plate thorns only at LOD 0 (the LOD budgets of the model test above still hold)
        const crawler = getCreatureTemplate("crawler", false);
        const lod0 = templateGeometry(crawler, 0).shell;
        expect(lod0.attributes.position.count).toBeGreaterThan(templateGeometry(crawler, 1).shell.attributes.position.count * 1.5);
    });

    it("plain merges keep the paint (the swarm mites were drawn black without it)", () => {
        const a = paint(taperedLimb({ length: 1, r0: 0.1, r1: 0.05, radial: 5, rings: 2 }), limbPaint([0, 0, 0], [0, 1, 0]));
        const b = taperedLimb({ length: 1, r0: 0.1, r1: 0.05, radial: 5, rings: 2 });
        const merged = mergePlain([a, b]);
        expect(merged.attributes.color.count).toBe(a.attributes.position.count + b.attributes.position.count);
        expect(merged.attributes.color.getX(a.attributes.position.count)).toBe(1); // unpainted part: white
        expect(mergePlain([b]).attributes.color).toBeUndefined();
        for (const elite of [false, true]) {
            for (const lod of [0, 1, 2]) {
                const mite = swarmMiteGeometry(lod, elite);
                expect(mite.attributes.color.count).toBe(mite.attributes.position.count);
            }
        }
    });
});

describe("rig animation (doc 03, 13.4–13.5)", () => {
    it("IK keeps the bone lengths and puts the toe on the gait foot", () => {
        for (const type of ["crawler", "hunter", "CEILING_STALKER"]) {
            const rig = createCreatureRig(type, { materials: stubMaterials(type), rng: () => 0.5 });
            const drive = createRigDrive();
            rig.root.position.set(0, 0.55, 0);
            rig.reset(drive);
            walk(rig, drive, { seconds: 1.5 });
            rig.root.updateMatrixWorld(true);
            const template = rig.template;
            let checked = 0;
            template.legs.forEach((leg, i) => {
                const hip = rig.bones[leg.femur].getWorldPosition(new THREE.Vector3());
                const knee = rig.bones[leg.tibia].getWorldPosition(new THREE.Vector3());
                expect(Math.abs(hip.distanceTo(knee) - leg.L1)).toBeLessThan(1e-4);
                const tip = leg.meta >= 0
                    ? rig.bones[leg.meta].localToWorld(leg.metaAxis.clone().multiplyScalar(leg.L3))
                    : rig.bones[leg.tibia].localToWorld(leg.tibiaAxis.clone().multiplyScalar(leg.L2));
                const foot = new THREE.Vector3(rig.gait.footX(i), rig.gait.footY(i), rig.gait.footZ(i));
                const reach = leg.L1 + leg.L2 + leg.L3;
                if (hip.distanceTo(foot) < reach * 0.97) {
                    expect(tip.distanceTo(foot)).toBeLessThan(0.02);
                    checked += 1;
                }
            });
            expect(checked).toBeGreaterThanOrEqual(template.legs.length - 1);
            rig.dispose();
        }
    });

    it("feet in stance stay planted in the world while the body walks and turns", () => {
        const rig = createCreatureRig("crawler", { materials: stubMaterials("crawler"), rng: () => 0.5 });
        const drive = createRigDrive();
        rig.root.position.set(0, 0.54, 0);
        rig.reset(drive);
        walk(rig, drive, { seconds: 0.5 });
        const n = rig.template.legs.length;
        let maxSlip = 0;
        let maxSwinging = 0;
        let previous = Float64Array.from(rig.gait.feet);
        let wasSwinging = Uint8Array.from(rig.gait.swinging);
        for (let frame = 0; frame < 180; frame += 1) {
            const heading = 0.6 * Math.sin(frame / 40);
            rig.root.position.x += Math.sin(heading) * 1.5 / 60;
            rig.root.position.z += Math.cos(heading) * 1.5 / 60;
            rig.root.rotation.y = heading;
            rig.update(1 / 60, drive);
            const feet = rig.gait.feet;
            for (let i = 0; i < n; i += 1) {
                if (!wasSwinging[i] && !rig.gait.swinging[i]) {
                    const slip = Math.hypot(feet[3 * i] - previous[3 * i], feet[3 * i + 2] - previous[3 * i + 2]);
                    maxSlip = Math.max(maxSlip, slip);
                }
            }
            maxSwinging = Math.max(maxSwinging, rig.gait.swingCount);
            previous = Float64Array.from(feet);
            wasSwinging = Uint8Array.from(rig.gait.swinging);
        }
        expect(maxSlip).toBeLessThan(1e-9);
        expect(maxSwinging).toBeLessThanOrEqual(n / 2);
        rig.dispose();
    });

    it("on the ceiling (rotation.z = π) the feet stand on the ceiling plane", () => {
        const rig = createCreatureRig("CEILING_STALKER", { materials: stubMaterials("CEILING_STALKER"), rng: () => 0.5 });
        const drive = createRigDrive();
        drive.ceilingY = 6.85;
        rig.surfaceRoot.rotation.z = Math.PI;
        rig.root.position.set(0, ENEMY_TYPES.CEILING_STALKER.ceilingY, 0);
        rig.reset(drive);
        walk(rig, drive, { seconds: 1 });
        rig.root.updateMatrixWorld(true);
        for (let i = 0; i < rig.template.legs.length; i += 1) {
            if (rig.gait.swinging[i]) continue;
            expect(rig.gait.footY(i)).toBeCloseTo(6.85, 6);
        }
        // the body hangs under the ceiling, not 1.9 m below it
        const center = new THREE.Vector3(0, rig.template.baseHeight, 0).applyMatrix4(rig.bodyRoot.matrixWorld);
        expect(center.y).toBeGreaterThan(6.85 - rig.template.baseHeight - 0.2);
        expect(center.y).toBeLessThan(6.85);
        rig.dispose();
    });

    it("T2 uses the cheap cycle without IK and LOD 2 geometry; setLod keeps the skeleton", () => {
        const rig = createCreatureRig("spitter", { materials: stubMaterials("spitter"), rng: () => 0.5 });
        const drive = createRigDrive();
        rig.root.position.set(0, 0.65, 0);
        rig.reset(drive);
        rig.setLod(2);
        expect(rig.lod).toBe(2);
        expect(rig.vertexCount).toBe(rig.template.vertices[2]);
        expect(rig.shellMesh.skeleton).toBe(rig.skeleton);
        drive.full = false;
        walk(rig, drive, { seconds: 1 });
        expect(rig.cheapPhase).toBeGreaterThan(0);
        rig.setLod(0);
        expect(rig.vertexCount).toBe(rig.template.vertices[0]);
        rig.dispose();
    });
});

describe("shared materials (doc 03, 13.2; doc 05, 4.5)", () => {
    it("a complete (v7) set is used as it is; state changes swap materials, never clone", () => {
        const factory = stubFactory(true);
        const set = getCreatureMaterialSet("crawler", { elite: false }, factory);
        expect(set.hit.name).toBe("crawler:hit");
        expect(set.burnt.name).toBe("crawler:burnt");
        const rig = createCreatureRig("crawler", { materials: set });
        const before = factory.made.length;
        rig.setState(true, false, false);
        expect(rig.shellMesh.material).toBe(set.hit);
        rig.setState(false, true, false);
        expect(rig.shellMesh.material).toBe(set.burnt);
        rig.setState(true, true, true);
        expect(rig.shellMesh.material).toBe(set.hit); // hit > burnt
        expect(rig.glowMesh.material).toBe(set.glowCharged);
        rig.setState(false, false, false);
        expect(rig.shellMesh.material).toBe(set.shell);
        expect(rig.glowMesh.material).toBe(set.glow);
        expect(factory.made.length).toBe(before);
        rig.dispose();
    });

    it("the acid sac glows at C's emission: one shared clone per source, same program", () => {
        const raw = stubFactory(true)("spitter", { ranged: true });
        raw.sac.emissive.setHex(0x7dff3a);
        raw.sac.emissiveIntensity = 1.4;
        const cached = () => raw; // D caches the frozen set per variant
        const a = getCreatureMaterialSet("spitter", { elite: false }, cached);
        const b = getCreatureMaterialSet("spitter", { elite: false }, cached);
        expect(a).toBe(b);
        expect(a.sac).not.toBe(raw.sac);
        expect(a.sac.type).toBe(raw.sac.type);
        expect(a.sac.emissiveIntensity).toBeCloseTo(1.4 * SAC_EMISSION_SCALE, 6);
        expect(raw.sac.emissiveIntensity).toBe(1.4); // D's shared material is not touched
        expect(a.sac.userData.sharedVisual).toBe(true);
        expect(materialsOfSet(a)).toContain(a.sac); // prewarm specimens compile it
        // a set without a sac (melee type) falls back to the glow like before
        expect(getCreatureMaterialSet("crawler", { elite: false }, stubFactory(true)).sac.name).toBe("crawler:eye");
    });

    it("a legacy set is completed once per variant with derived shared members", () => {
        clearCreatureMaterialCache();
        const factory = stubFactory(false);
        const a = getCreatureMaterialSet("spitter", { elite: false }, factory);
        expect(a.shell.vertexColors).toBe(true);
        expect(a.hit).not.toBe(a.shell);
        expect(a.hit.type).toBe(a.shell.type); // same program family as the shell
        expect(a.burnt.type).toBe(a.shell.type);
        expect(a.glowCharged.emissiveIntensity).toBeGreaterThan(a.glow.emissiveIntensity);
        expect(a.sac).toBeTruthy();
        materialsOfSet(a).forEach((material) => expect(material.userData.sharedVisual).toBe(true));
        // the default (cached) path returns the same set for the same variant
        const b = getCreatureMaterialSet("hunter", { elite: true });
        expect(getCreatureMaterialSet("hunter", { elite: true })).toBe(b);
        expect(getCreatureMaterialSet("hunter", { elite: false })).not.toBe(b);
    });
});

describe("hits and corpses (doc 03, 11)", () => {
    it("segment–sphere: first contact, inside start, miss", () => {
        expect(segmentSphereT(-2, 0, 0, 2, 0, 0, 0, 0, 0, 1)).toBeCloseTo(0.25, 9);
        expect(segmentSphereT(0, 0, 0, 2, 0, 0, 0, 0, 0, 1)).toBe(0);
        expect(segmentSphereT(-2, 1.5, 0, 2, 1.5, 0, 0, 0, 0, 1)).toBe(-1);
        expect(segmentSphereT(2, 0, 0, 4, 0, 0, 0, 0, 0, 1)).toBe(-1);
    });

    it("armour arcs and weak points scale the damage", () => {
        const praetorian = ENEMY_TYPES.praetorian;
        // heading 0 looks along +Z; a shot travelling −Z hits the front
        expect(hitMultiplier(praetorian, "chest", 0, 0, -1).mult).toBeCloseTo(praetorian.armor.frontMult, 9);
        expect(hitMultiplier(praetorian, "chest", 0, 0, 1).mult).toBeCloseTo(praetorian.armor.backMult ?? 1, 9);
        expect(hitMultiplier(praetorian, "chest", 0, 1, 0).mult).toBe(1);
        const spitter = ENEMY_TYPES.spitter;
        const weak = hitMultiplier(spitter, "sac", 0, 0, -1);
        expect(weak.weak).toBe(true);
        expect(weak.mult).toBeCloseTo(1.5, 9);
        expect(hitMultiplier(spitter, "head", 0, 0, -1).mult).toBe(1);
    });

    it("a corpse falls to the floor, settles, and at most 12 stay (the oldest dissolves)", () => {
        const field = new CorpseField();
        const rigs = [];
        for (let i = 0; i < 14; i += 1) {
            const rig = createCreatureRig("crawler", { materials: stubMaterials("crawler") });
            const scene = new THREE.Scene();
            scene.add(rig.root);
            rig.root.position.set(i, 0.54, 0);
            rig.reset(createRigDrive());
            rig.die({ floorY: 0, roll: 0.3, pitch: 0 });
            field.add(rig, { x: i, z: 0, type: "crawler" });
            rigs.push(rig);
        }
        for (let t = 0; t < 90; t += 1) field.update(1 / 60);
        expect(field.count).toBe(12);
        expect(rigs[0].root.parent).toBe(null); // dissolved and removed
        const last = rigs[13];
        expect(last.settled).toBe(true);
        expect(last.root.position.y).toBeCloseTo(last.template.lieHeight, 6);
        expect(last.root.position.y).toBeLessThan(last.template.baseHeight);
        // lifetime: everything dissolves after 21 s
        for (let t = 0; t < 21 * 30; t += 1) field.update(1 / 30);
        expect(field.count).toBe(0);
    });
});

describe("v7 runtime with rigs (doc 03, 11 and 16.4)", () => {
    it("projectiles hit the hit spheres: flash, flinch, damage; acid never takes a light", async () => {
        const runtime = await createRuntime(1, { spawn: false, perception: false });
        const { manager, player } = runtime;
        const px = player.camera.position.x;
        const pz = player.camera.position.z;
        const enemy = manager.spawn("crawler", new THREE.Vector3(px, 0, pz - 4), false, { calmMode: "idle", heading: 0 });
        runtime.tick(0.1);
        const sphere = enemy.rig.updateHitSpheres()[0];
        const projectile = {
            dead: false,
            damage: 10,
            radius: 0.1,
            weapon: "pulse",
            burnDuration: 0,
            velocity: new THREE.Vector3(0, 0, -40),
            previousPosition: new THREE.Vector3(sphere.x, sphere.y, sphere.z + 2),
            mesh: { position: new THREE.Vector3(sphere.x, sphere.y, sphere.z - 0.2), material: { color: new THREE.Color(0xffffff) } },
        };
        const miss = { ...projectile, previousPosition: new THREE.Vector3(sphere.x + 3, sphere.y + 3, sphere.z + 2), mesh: { position: new THREE.Vector3(sphere.x + 3, sphere.y + 3, sphere.z - 1), material: projectile.mesh.material } };
        player.projectiles = [projectile, miss];
        const hp = enemy.hp;
        runtime.tick(1 / 60);
        expect(projectile.dead).toBe(true);
        expect(miss.dead).toBe(false);
        expect(enemy.hp).toBeCloseTo(hp - 10, 6);
        expect(enemy.hitTimer).toBeGreaterThan(0);
        runtime.tick(1 / 60);
        expect(enemy.rig.shellMesh.material).toBe(enemy.rig.materials.hit);
        runtime.tick(0.2);
        expect(enemy.rig.shellMesh.material).toBe(enemy.rig.materials.shell);
        player.projectiles = [];
        const acid = manager._acquireAcid(false);
        expect(acid.mesh.children.some((child) => child.isLight)).toBe(false);
        manager.dispose();
    });

    // PERF-4: the manager tests the projectile segment against the hit spheres inline (no
    // numbers across a call boundary); it must decide exactly like hits.js#segmentSphereT.
    it("the inline segment–sphere test of the projectile loop equals segmentSphereT", async () => {
        const runtime = await createRuntime(1, { spawn: false, perception: false });
        const { manager, player } = runtime;
        const px = player.camera.position.x;
        const pz = player.camera.position.z;
        const enemy = manager.spawn("hunter", new THREE.Vector3(px, 0, pz - 4), false, { calmMode: "idle", heading: 0 });
        runtime.tick(0.1);
        const center = enemy.group.position;
        let seed = 12345;
        const random = () => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        const material = { color: new THREE.Color(0xffffff) };
        let hits = 0;
        let misses = 0;
        for (let shot = 0; shot < 400; shot += 1) {
            const from = new THREE.Vector3(center.x + (random() - 0.5) * 5, 0.2 + random() * 1.6, center.z + (random() - 0.5) * 5);
            // some segments start inside a sphere, some are points, most cross the body or miss
            const mode = shot % 10;
            const to = mode === 0 ? from.clone() : new THREE.Vector3(center.x + (random() - 0.5) * 3, 0.2 + random() * 1.4, center.z + (random() - 0.5) * 3);
            if (mode === 1) from.set(center.x, enemy.rig.updateHitSpheres()[0].y, center.z);
            const radius = 0.05 + random() * 0.15;
            let expected = 2;
            let expectedSphere = "";
            for (const sphere of enemy.rig.updateHitSpheres()) {
                const t = segmentSphereT(from.x, from.y, from.z, to.x, to.y, to.z, sphere.x, sphere.y, sphere.z, sphere.r + radius);
                if (t >= 0 && t < expected) {
                    expected = t;
                    expectedSphere = sphere.name;
                }
            }
            const projectile = { dead: false, damage: 1e-9, radius, weapon: "pulse", burnDuration: 0, velocity: new THREE.Vector3(to.x - from.x, 0, to.z - from.z), previousPosition: from, mesh: { position: to, material } };
            const before = enemy.frameDamage;
            manager.effects.length = 0;
            manager._refreshAgents?.();
            manager._collidePlayerProjectiles({ projectiles: [projectile] });
            const hit = expected <= 1;
            expect(projectile.dead, `shot ${shot} (${expectedSphere || "miss"}, t = ${expected})`).toBe(hit);
            expect(enemy.frameDamage > before).toBe(hit);
            if (hit) hits += 1;
            else misses += 1;
            enemy.hp = enemy.maxHp;
            enemy.dead = false;
        }
        expect(hits).toBeGreaterThan(60);
        expect(misses).toBeGreaterThan(60);
        manager.dispose();
    });

    it("a kill leaves a corpse instead of disposing the rig; explosive overkill gibs", async () => {
        const runtime = await createRuntime(1, { spawn: false, perception: false });
        const { manager, player } = runtime;
        const px = player.camera.position.x;
        const pz = player.camera.position.z;
        const a = manager.spawn("hunter", new THREE.Vector3(px + 3, 0, pz - 5), false, { calmMode: "idle" });
        const b = manager.spawn("crawler", new THREE.Vector3(px - 3, 0, pz - 5), false, { calmMode: "idle" });
        runtime.tick(0.1);
        manager.damageEnemy(a, 1e4, "test");
        manager.damageEnemy(b, 1e4, "barrel");
        runtime.tick(0.5);
        expect(manager.enemies.includes(a)).toBe(false);
        expect(manager.corpses.count).toBe(1);
        expect(manager.corpses.list[0].rig).toBe(a.rig);
        expect(a.rig.root.parent).toBe(manager.scene);
        expect(b.rig.root.parent).toBe(null);
        manager.dispose();
        expect(manager.corpses.count).toBe(0);
        expect(a.rig.root.parent).toBe(null);
    });

    it("a hit of ≥ 25 % max HP staggers (0.4 s), bosses only from a weak point", async () => {
        const runtime = await createRuntime(1, { spawn: false, perception: false });
        const { manager, player } = runtime;
        const px = player.camera.position.x;
        const pz = player.camera.position.z;
        const crawler = manager.spawn("crawler", new THREE.Vector3(px, 0, pz - 4), false, { calmMode: "idle" });
        const boss = manager.spawn("praetorian", new THREE.Vector3(px + 4, 0, pz - 6), false, { calmMode: "idle" });
        runtime.tick(0.1);
        manager.damageEnemy(crawler, crawler.maxHp * 0.3, "test");
        expect(crawler.timers.stun).toBeCloseTo(0.4, 9);
        manager.damageEnemy(boss, boss.maxHp * 0.3, "test");
        expect(boss.timers.stun).toBe(0);
        manager.dispose();
    });

    it("v7 enemies spawn with rigs facing +Z; drawn with ≤ 3 meshes each", async () => {
        const runtime = await createRuntime(9, { spawn: true, perception: false });
        runtime.tick(1);
        const living = runtime.living();
        expect(living.length).toBeGreaterThan(10);
        let drawCalls = 0;
        living.forEach((enemy) => {
            expect(enemy.rig).toBeTruthy();
            expect(enemy.group.userData.model).toBe(enemy.rig.surfaceRoot);
            expect(enemy.group.userData.model.rotation.y).toBe(0);
            expect(enemy.rig.drawCalls).toBeLessThanOrEqual(3);
            drawCalls += enemy.rig.drawCalls;
        });
        // doc 03 19 (C2): enemy draw calls ≤ 120 in S9
        expect(drawCalls).toBeLessThanOrEqual(120);
        runtime.manager.dispose();
    });
});

describe("prewarm specimens (doc 03, 16.5)", () => {
    it("every type × {normal, elite} with every material variant on a SkinnedMesh, no lights", async () => {
        const { createEnemySpecimens } = await import("../../app/static/js/ai/runtime/specimens.js");
        const group = createEnemySpecimens({ rendering: { quality: "high" } });
        const skinned = [];
        let lights = 0;
        let shadows = 0;
        group.traverse((object) => {
            if (object.isLight) lights += 1;
            if (object.isSkinnedMesh) skinned.push(object);
            if (object.isSkinnedMesh && object.castShadow) shadows += 1;
        });
        expect(lights).toBe(0);
        expect(shadows).toBe(TYPES.length * 2);
        // the instanced swarm: shell, hit and burnt of both variants, never a shadow (program budget)
        const instanced = [];
        group.traverse((object) => {
            if (object.isInstancedMesh) instanced.push(object);
        });
        [false, true].forEach((elite) => {
            const set = getCreatureMaterialSet("swarm", { elite });
            [set.shell, set.hit, set.burnt].forEach((material) => {
                expect(instanced.some((mesh) => mesh.material === material), `swarm ${elite} ${material.name}`).toBe(true);
            });
        });
        expect(instanced.filter((mesh) => mesh.castShadow)).toHaveLength(0);
        expect(group.getObjectByName("acid-puddle")).toBeTruthy();
        TYPES.forEach((type) => {
            [false, true].forEach((elite) => {
                const definition = ENEMY_TYPES[type];
                const set = getCreatureMaterialSet(type, { elite, boss: Boolean(definition.boss), ranged: Boolean(definition.ranged) });
                [set.shell, set.hit, set.burnt, set.glow, set.glowCharged].forEach((material) => {
                    expect(skinned.some((mesh) => mesh.material === material), `${type} ${elite} ${material.name}`).toBe(true);
                });
                if (getCreatureTemplate(type, elite).extraKind === "sac") {
                    expect(skinned.some((mesh) => mesh.material === set.sac), `${type} ${elite} sac`).toBe(true);
                }
                // every LOD is built during the loading prewarm (no geometry build on a tier switch)
                expect(getCreatureTemplate(type, elite).geometries.every(Boolean), `${type} ${elite} LODs`).toBe(true);
            });
        });
        const low = createEnemySpecimens({ rendering: { quality: "low" } });
        let lowShadows = 0;
        low.traverse((object) => {
            if (object.isSkinnedMesh && object.castShadow) lowShadows += 1;
        });
        expect(lowShadows).toBe(0);
    });
});

describe("C3 models (doc 03, 10.2)", () => {
    it("the swarm is one InstancedMesh of 12 mites; each mite is a hit sphere; a hit kills one", async () => {
        const { createSwarmState, killMember } = await import("../../app/static/js/ai/swarm-sim.js");
        const info = creatureModelInfo("swarm", false);
        expect(info.drawCalls).toBe(1);
        expect(info.instanced).toBe(true);
        expect(info.spheres).toHaveLength(12);
        expect(info.vertices[0]).toBeLessThanOrEqual(1200); // one mite
        expect(info.vertices[2]).toBeLessThan(info.vertices[0]);
        const params = { ...ENEMY_TYPES.swarm.swarm };
        const sim = createSwarmState(params, () => 0.5, 2, 3);
        const body = createCreatureRig("swarm", { materials: stubMaterials("swarm"), swarm: sim });
        expect(body.mesh.isInstancedMesh).toBe(true);
        expect(body.drawCalls).toBe(1);
        body.root.position.set(2, 0.3, 3);
        body.reset();
        body.update(1 / 60, createRigDrive());
        expect(body.mesh.count).toBe(12);
        const spheres = body.updateHitSpheres();
        expect(spheres).toHaveLength(12);
        spheres.forEach((sphere) => expect(Math.hypot(sphere.x - 2, sphere.z - 3)).toBeLessThan(1.2));
        expect(body.killSphere(spheres[3].name)).toBe(true);
        expect(killMember(sim, 3)).toBe(false); // already dead
        body.update(1 / 60, createRigDrive());
        expect(body.mesh.count).toBe(11);
        expect(body.updateHitSpheres()).toHaveLength(11);
        body.setState(true, false, false);
        expect(body.mesh.material).toBe(body.materials.hit);
        // no instanced shadow caster: it would add a depth program (C3 program budget)
        body.setShadow(true);
        expect(body.mesh.castShadow).toBe(false);
        body.dispose();
    });

    it("the ram's shield takes × 0.25 from the front, its glowing back × 1.5; the dimmer's lantern × 2.5", () => {
        const ram = ENEMY_TYPES.ram;
        expect(hitMultiplier(ram, "shield", 0, 0, -1).mult).toBeCloseTo(0.25, 9); // shot from the front
        expect(hitMultiplier(ram, "body", 0, 0, 1).mult).toBeCloseTo(1.5, 9); // from behind
        expect(hitMultiplier(ram, "hump", 0, 0, -1).mult).toBeCloseTo(1.5, 9); // weak point
        expect(hitMultiplier(ENEMY_TYPES.dimmer, "lantern", 0, 1, 0).mult).toBeCloseTo(2.5, 9);
        expect(hitMultiplier(ENEMY_TYPES.eel, "head", 0, 1, 0).mult).toBeCloseTo(1.5, 9);
        ["ram", "dimmer", "eel", "shrieker"].forEach((type) => {
            const names = creatureModelInfo(type, false).spheres.map((sphere) => sphere.name);
            (ENEMY_TYPES[type].weakPoints ?? []).forEach((weak) => expect(names, `${type} ${weak.sphere}`).toContain(weak.sphere));
        });
    });

    it("legless rigs (shrieker, eel) animate without a gait; the stilt walker lifts one leg at a time", () => {
        for (const type of ["shrieker", "eel"]) {
            const rig = createCreatureRig(type, { materials: stubMaterials(type), rng: () => 0.5 });
            expect(rig.gait).toBeNull();
            const drive = createRigDrive();
            rig.root.position.set(0, 0.3, 0);
            rig.reset(drive);
            drive.crouch = 1;
            drive.charged = true;
            walk(rig, drive, { vz: type === "eel" ? 2 : 0, seconds: 0.5 });
            rig.bones.forEach((bone) => expect(Number.isFinite(bone.quaternion.x)).toBe(true));
            rig.dispose();
        }
        const dimmer = getCreatureTemplate("dimmer", false);
        expect(dimmer.legs).toHaveLength(3);
        expect(new Set(dimmer.legs.map((leg) => leg.phase)).size).toBe(3); // a wave gait
        expect(dimmer.bodyAbs[1]).toBeGreaterThan(1.8); // the body on stilts at ~2 m
    });
});
