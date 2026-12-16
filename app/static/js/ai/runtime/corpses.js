// [C] Corpses (doc 03, 11): a dead creature's rig falls and curls up (ragdoll-lite),
// lies for 20 s and dissolves in 1 s (scale → 0.2, glowing hit material). At most 12
// corpses: a new one makes the oldest dissolve now. Scavengers (C3) read `list`.

export const CORPSES = Object.freeze({ max: 12, lifetime: 20, dissolveSeconds: 1 });

export class CorpseField {
    constructor(options = {}) {
        this.max = options.max ?? CORPSES.max;
        this.lifetime = options.lifetime ?? CORPSES.lifetime;
        this.dissolveSeconds = options.dissolveSeconds ?? CORPSES.dissolveSeconds;
        /** @type {Array<{ rig, x, z, type, age, dissolving: number }>} oldest first */
        this.list = [];
    }

    /** Takes over a dead rig (its root stays in the scene). */
    add(rig, { x, z, type, id = null }) {
        const corpse = { rig, x, z, type, id, age: 0, dissolving: -1 };
        this.list.push(corpse);
        let alive = 0;
        for (let i = this.list.length - 1; i >= 0; i -= 1) {
            const item = this.list[i];
            if (item.dissolving >= 0) continue;
            alive += 1;
            if (alive > this.max) item.dissolving = 0;
        }
        return corpse;
    }

    update(dt) {
        const list = this.list;
        let write = 0;
        for (let read = 0; read < list.length; read += 1) {
            const corpse = list[read];
            corpse.age += dt;
            corpse.rig.update(dt, null);
            if (corpse.dissolving < 0 && corpse.age >= this.lifetime) corpse.dissolving = 0;
            if (corpse.dissolving >= 0) {
                corpse.dissolving += dt / this.dissolveSeconds;
                corpse.rig.setDissolve(corpse.dissolving);
                if (corpse.dissolving >= 1) {
                    corpse.rig.dispose();
                    continue;
                }
            }
            list[write] = corpse;
            write += 1;
        }
        list.length = write;
    }

    get count() {
        return this.list.length;
    }

    dispose() {
        this.list.forEach((corpse) => corpse.rig.dispose());
        this.list.length = 0;
    }
}
