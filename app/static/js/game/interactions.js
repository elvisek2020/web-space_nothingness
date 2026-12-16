// [INT] Player actions on the sector's systems (moved from main.js, 05 §1.1).

export function useInteraction(ctx) {
    const level = ctx.level;
    if (level?.airlock?.interact(ctx.player, level.enemies)) return;
    // Objective terminal of the v7 world (02 §16 #1): unlocks the arena, +150.
    if (level?.world?.worldHooks?.objectives?.tryInteract?.(ctx.player)) return;
    ctx.hud.showMessage("ŽÁDNÁ INTERAKCE V DOSAHU", 650);
}

export function placeTurret(ctx) {
    if (!ctx.level?.turret?.place(ctx.player)) ctx.hud.showMessage("VĚŽIČKU NELZE POLOŽIT", 700);
}
