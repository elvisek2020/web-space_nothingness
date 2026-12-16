// [C] Kill score inputs of the score ceiling (doc 03, 12.4; doc 05, 8.3): the most kill
// points and enemies one sector can yield with the v7 population. INT's score-ceiling.js
// adds the environment bonus, combo, survivors and no-damage bonuses and the × 1.5 margin.
// Counted per sector: the wave and the elites (elite score × ELITE_MULTIPLIERS.score), the
// boss or the composite boss group, the boss escort, the real composition of what bosses
// summon (mother: 3 ceiling stalkers; queen: 10 crawlers + 1 swarm), the reinforcement
// waves and the final self-destruct crawlers (last sector). A swarm is one enemy (count,
// environment bonus) worth 12 members × 3 points. Pure module: no three.js, no DOM.
import { ELITE_MULTIPLIERS, FEATURES } from "../config.js";
import { BOSS_GROUPS, BOSS_SUMMONS } from "../config/level-threats.js";

/** Score of one enemy of `type` in the v7 game (the `v7` balance overrides win). */
export function v7Score(types, type) {
    const definition = types[type];
    if (!definition) throw new Error(`score-inputs: unknown enemy type ${type}`);
    return definition.v7?.score ?? definition.score;
}

function addCounts(out, types, counts, multiplier = 1) {
    Object.entries(counts ?? {}).forEach(([type, count]) => {
        if (!(count > 0)) return;
        out.kills += v7Score(types, type) * multiplier * count;
        out.count += count;
    });
}

/**
 * @param {ReadonlyArray<{ enemies, elite, boss, bossEscort? }>} threats LEVEL_THREATS_V7
 * @param {Record<string, object>} types ENEMY_TYPES
 * @param {object} [options] { eliteScore, reinforcements: { maxWaves, crawlers }, finalCrawlers,
 *   finalSector (index of the self-destruct sector, default the last), groups, summons }
 * @returns {Array<{ kills: number, count: number }>} one entry per sector
 */
export function maxKillsPerSector(threats, types, options = {}) {
    const eliteScore = options.eliteScore ?? ELITE_MULTIPLIERS.score;
    const reinforcements = options.reinforcements ?? FEATURES.reinforcements;
    const finalCrawlers = options.finalCrawlers ?? FEATURES.selfDestruct.finalCrawlers;
    const finalSector = options.finalSector ?? threats.length - 1;
    const groups = options.groups ?? BOSS_GROUPS;
    const summons = options.summons ?? BOSS_SUMMONS;
    return threats.map((threat, index) => {
        const out = { kills: 0, count: 0 };
        addCounts(out, types, threat.enemies);
        addCounts(out, types, threat.elite, eliteScore);
        const group = groups[threat.boss];
        if (group) {
            group.members.forEach((member) => addCounts(out, types, { [member.type]: member.count }));
        } else if (threat.boss) {
            addCounts(out, types, { [threat.boss]: 1 });
            addCounts(out, types, summons[threat.boss]);
        }
        addCounts(out, types, threat.bossEscort);
        addCounts(out, types, { crawler: reinforcements.maxWaves * reinforcements.crawlers });
        if (index === finalSector) addCounts(out, types, { crawler: finalCrawlers });
        out.kills = Math.round(out.kills * 1000) / 1000;
        return out;
    });
}
