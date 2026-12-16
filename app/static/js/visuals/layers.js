// Render layers of stream D (04 §3.1, §9). No `three` import: works on any
// Object3D-like tree with `layers.set()` and `children`.
//
// WORLD      static and dynamic world geometry (rendered with GTAO)
// VFX        transparent effects drawn after ambient occlusion
// VIEWMODEL  first person weapon, drawn last with its own camera

export const LAYERS = Object.freeze({ WORLD: 0, VFX: 1, VIEWMODEL: 2 });

export function setLayerRecursive(object, layer) {
    if (!object) {
        return object;
    }
    object.layers?.set(layer);
    const children = object.children;
    if (children) {
        for (let i = 0; i < children.length; i += 1) {
            setLayerRecursive(children[i], layer);
        }
    }
    return object;
}

// Bit mask with the given layers enabled (THREE.Layers.mask compatible).
export function layerMask(...layers) {
    let mask = 0;
    for (const layer of layers) {
        mask |= (1 << layer) >>> 0;
    }
    return mask >>> 0;
}
