// [INT] Player and legacy system callbacks → HUD, plus the feedback and radar
// systems of the game loop (moved from main.js, 05 §1.1). The callbacks stay
// direct; the EventBus is only for new cross-stream flows (05 §3.5).
import { FEATURES } from "../config.js";
import { EVENTS } from "../core/events.js";
import { MESSAGE_PRIORITY } from "../hud.js";
import { keyLabel } from "../settings.js";
import { SYSTEM_ORDER } from "../game/loop.js";
import { placeTurret, useInteraction } from "../game/interactions.js";
import { registerKill } from "../game/scoring.js";
import { completeLevel, finishRun } from "../game/session.js";
import { TOTAL_SURVIVORS } from "../game/state.js";
import { OBJECTIVE_TEXT } from "../world/objectives.js";
import { bossLocation, czPlural, pickupMessage } from "./text.js";

/** Prefix of the objective messages ("CÍL: …") of world/objectives.js. */
const OBJECTIVE_MESSAGE_PREFIX = OBJECTIVE_TEXT.objective("");

/**
 * objective:changed → HUD (B, GAME-6, UI-1): the objective line, queued "CÍL: …" messages of
 * an older objective are dropped, the "VETŘELCI" row stands out in the clear step.
 * @param {object} hud hud.js#Hud (setObjective, dropMessages, setRemainingHighlight)
 * @param {{ id?: string, label?: string }|null} event
 */
export function applyObjectiveChange(hud, event) {
    const label = event?.label ?? "";
    hud.setObjective(label);
    const current = OBJECTIVE_TEXT.objective(label);
    hud.dropMessages?.((text) => typeof text === "string" && text.startsWith(OBJECTIVE_MESSAGE_PREFIX) && text !== current);
    hud.setRemainingHighlight?.(event?.id === "clear");
}

/** Angle of a world point relative to the view direction (0 = ahead, +π/2 = right). */
export function damageAngle(ctx, position) {
    const { camera, player } = ctx;
    const dx = position.x - camera.position.x;
    const dz = position.z - camera.position.z;
    const world = Math.atan2(dx, -dz);
    let relative = world + player.yaw;
    while (relative > Math.PI) relative -= Math.PI * 2;
    while (relative < -Math.PI) relative += Math.PI * 2;
    return relative;
}

export function showTip(ctx, key) {
    if (ctx.flags.test) return;
    const text = ctx.tips.take(key);
    if (text) ctx.hud.showTip(text);
}

const NO_PAYLOAD = Object.freeze({});
const ALARM_MESSAGE = "POPLACH V SEKTORU";

export function createPlayerCallbacks(ctx) {
    const { hud, run } = ctx;
    // Reused payload of player:damaged (R-INT2): camera effects and the hit vignette of stream D.
    const damaged = { amount: 0, sourceX: NaN, sourceZ: NaN };
    return {
        onHealth: (hp, maxHp) => hud.setHealth(hp, maxHp),
        onScore: (score) => hud.setScore(score),
        onDamage: (amount, source) => {
            run.sectorStats.damageTaken += amount;
            hud.flashDamage();
            if (source?.position) hud.showDamageDirection(damageAngle(ctx, source.position));
            damaged.amount = amount;
            damaged.sourceX = source?.position?.x ?? NaN;
            damaged.sourceZ = source?.position?.z ?? NaN;
            ctx.bus.emit(EVENTS.playerDamaged, damaged);
        },
        onHeal: () => hud.flashHeal(),
        onDeath: (source) => {
            if (source?.label) run.gameOverReason = `Zabil tě ${source.label.toLowerCase()}. ORION-9 zůstává v karanténě.`;
            finishRun(ctx, false);
        },
        onWeapon: (label, ammo, type, weaponLoadout) => {
            hud.setWeapon(label, ammo, type, weaponLoadout);
            if (weaponLoadout?.unlocked.length >= 2) showTip(ctx, "weapon");
        },
        onEmptyWeapon: () => hud.showMessage("MUNICE VYČERPÁNA", 850, MESSAGE_PRIORITY.warning),
        onAutoSwitch: (label) => hud.showMessage(`${label}: MUNICE DOŠLA · PULZNÍ PUŠKA`, 1400, MESSAGE_PRIORITY.warning),
        onShot: (projectiles) => { run.sectorStats.shots += projectiles; },
        onHeat: (heat, overheated) => hud.setHeat(heat, overheated),
        onOverheat: () => {
            hud.showMessage("PULZNÍ PUŠKA PŘEHŘÁTA", 900, MESSAGE_PRIORITY.warning);
            showTip(ctx, "overheat");
        },
        onInteract: () => useInteraction(ctx),
        onTurret: () => placeTurret(ctx),
        // New actions (05 §3.7): no consumer in F0; D listens to input:flashlight, B to input:map.
        onFlashlight: () => ctx.bus.emit(EVENTS.inputFlashlight, NO_PAYLOAD),
        onMap: () => ctx.bus.emit(EVENTS.inputMap, NO_PAYLOAD),
        // Gunshots go to ctx.noise (05 §4.3); level-runtime's F0 consumer alerts the enemies.
    };
}

export function createEnemyCallbacks(ctx) {
    const { hud, run } = ctx;
    return {
        onCount: (count) => hud.setRemaining(count),
        onBoss: (name) => hud.showBoss(name, bossLocation(ctx.level?.world)),
        onComplete: () => completeLevel(ctx),
        onHit: (killed) => {
            run.sectorStats.hits += 1;
            hud.hitMarker(killed);
        },
        onKill: (info) => registerKill(ctx, info),
        onDrop: (position) => {
            ctx.level?.pickups?.addDrop(position, ctx.player);
            hud.showMessage("ELITA UPUSTILA ZÁSOBY", 1100);
        },
        onBossEnraged: (label) => hud.showMessage(`${label.toUpperCase()} ZUŘÍ!`, 2200, MESSAGE_PRIORITY.critical),
        onReinforcements: () => hud.showMessage("HLUK PŘILÁKAL POSILY", 1800, MESSAGE_PRIORITY.warning),
    };
}

export function createPickupCallbacks(ctx) {
    const { hud } = ctx;
    return {
        onOxygenPickup: (amount) => ctx.level?.oxygen?.refill(amount),
        onTurretKit: () => {
            ctx.level?.turret?.addKit();
            showTip(ctx, "turret");
        },
        // Health already shows "+25 HP" via hud.flashHeal; do not overwrite it.
        onCollected: (kind, subtype) => {
            if (kind !== "health") hud.showMessage(pickupMessage(kind, subtype), 1100);
        },
    };
}

export function createAirlockCallbacks(ctx) {
    return {
        onActivated: (killed) => ctx.hud.showMessage(
            `PŘECHODOVÁ KOMORA · ${killed} ${czPlural(killed, "VETŘELEC", "VETŘELCI", "VETŘELCŮ")}`,
            1800,
        ),
    };
}

export function createOxygenCallbacks(ctx) {
    return {
        onChange: (value, visible) => ctx.hud.setOxygen(value, FEATURES.oxygen.max, visible),
    };
}

export function createSurvivorCallbacks(ctx) {
    const { hud, run } = ctx;
    return {
        onRescued: () => {
            run.rescuedSurvivors += 1;
            hud.setSurvivors(run.rescuedSurvivors, TOTAL_SURVIVORS);
            hud.showMessage("+250 · PŘEŽIVŠÍ ZACHRÁNĚN", 1200);
        },
    };
}

export function createTurretCallbacks(ctx) {
    const { hud } = ctx;
    return {
        onHint: (message) => hud.setContextHint(message),
        onLifetime: (seconds) => hud.setTurret(seconds),
    };
}

export function createSelfDestructCallbacks(ctx) {
    const { hud, run } = ctx;
    return {
        onStart: (seconds) => {
            run.selfDestructActive = true;
            document.body.classList.add("self-destruct-active");
            hud.setSelfDestruct(seconds);
            hud.showMessage("UTEČ K ÚNIKOVÉMU MODULU!", 3000, MESSAGE_PRIORITY.critical);
        },
        onTick: (seconds) => hud.setSelfDestruct(seconds),
        onEscaped: (bonus) => {
            run.lastTimeBonus = bonus;
            run.selfDestructActive = false;
            document.body.classList.remove("self-destruct-active");
            finishRun(ctx, true);
        },
        onExploded: () => {
            run.gameOverReason = "Stanice explodovala.";
            run.selfDestructActive = false;
            document.body.classList.remove("self-destruct-active");
        },
    };
}

// Local UI state of the feedback system (05 §1.2); it outlives sectors as it did in main.js.
let heartbeatTimer = 0;
let tipTimer = 0;

function updateHeartbeat(ctx, delta) {
    const { player } = ctx;
    if (!player || player.hp <= 0 || player.hp / player.maxHp > 0.25) {
        heartbeatTimer = 0;
        return;
    }
    heartbeatTimer -= delta;
    if (heartbeatTimer <= 0) {
        ctx.audio.heartbeat?.();
        heartbeatTimer = 1.1;
    }
}

function updateTips(ctx, delta) {
    const { player, level } = ctx;
    tipTimer -= delta;
    if (tipTimer > 0 || !player) return;
    tipTimer = 0.5;
    const position = player.camera.position;
    const nearPickup = (level?.pickups?.pickups || []).some((pickup) => (
        !pickup.collected
        && Math.hypot(pickup.group.position.x - position.x, pickup.group.position.z - position.z) < 6
    ));
    if (nearPickup) showTip(ctx, "pickup");
    if (level?.airlock?.isNear(player) && !level.airlock.used) showTip(ctx, "airlock");
    if (level?.oxygen?.inZone) showTip(ctx, "oxygen");
}

function updateContextHint(ctx) {
    const { hud, level, player, settings } = ctx;
    const position = player?.camera?.position;
    if (level?.airlock?.isNear(player) && !level.airlock.used) {
        hud.setContextHint(`[${keyLabel(settings.bindings.interact[0])}] OTEVŘÍT PŘECHODOVOU KOMORU`);
    } else if (position && level?.world?.worldHooks?.objectives?.canInteract?.(position.x, position.z)) {
        // Objective terminal of the v7 world (02 §16 #1).
        hud.setContextHint(`[${keyLabel(settings.bindings.interact[0])}] AKTIVUJ TERMINÁL`);
    } else if (level?.turret?.kits > 0 && !level.turret.active) {
        hud.setContextHint(`[${keyLabel(settings.bindings.turret[0])}] POLOŽIT VĚŽIČKU (${level.turret.kits})`);
    } else {
        hud.setContextHint("");
    }
}

/**
 * Session-long HUD listeners of the cross-stream events (F2): the objective line of the
 * v7 world (B), the shrieker's alarm and the dimmer's glare (C). Stream C reports these
 * through hud.showMessage itself only while nobody listens (listenerCount).
 * @returns {() => void} unsubscribe
 */
export function wireHudEvents(ctx) {
    const { bus, hud } = ctx;
    let lastAlarmAt = -Infinity;
    const offs = [
        bus.on(EVENTS.objectiveChanged, (event) => applyObjectiveChange(hud, event)),
        bus.on(EVENTS.levelDisposed, () => {
            hud.setObjective("");
            hud.setRemainingHighlight?.(false);
        }),
        bus.on(EVENTS.enemyAlarm, () => {
            const now = globalThis.performance?.now?.() ?? Date.now();
            if (now - lastAlarmAt < 4000) return;
            lastAlarmAt = now;
            hud.showMessage(ALARM_MESSAGE, 2200, MESSAGE_PRIORITY.warning);
        }),
        bus.on(EVENTS.enemyFlash, (event) => hud.flashAlert(event?.strength ?? 1)),
    ];
    return () => offs.forEach((off) => off());
}

/** Sector time, combo expiry, low-HP heartbeat, tips and the context hint (order 1100). */
export function createFeedbackSystem(ctx) {
    return {
        id: "feedback",
        order: SYSTEM_ORDER.feedback,
        update(dt, t) {
            ctx.run.sectorStats.seconds += dt;
            if (ctx.combo.expire(t)) ctx.hud.setCombo(0, 1);
            updateHeartbeat(ctx, dt);
            updateTips(ctx, dt);
            updateContextHint(ctx);
        },
    };
}

/**
 * Motion tracker in the HUD (order 1200); DOM only, so tickGame skips it. MAP-1: the
 * minimap's sensorMask keeps contacts off the rooms that are not revealed yet, the ones
 * known only from the terminal's plan included (null without a minimap: the standalone
 * disc shows every contact in range).
 */
export function createRadarSystem(ctx) {
    return {
        id: "hudRadar",
        order: SYSTEM_ORDER.hudRadar,
        realFrameOnly: true,
        update(dt, t) {
            const { level } = ctx;
            ctx.hud.updateRadar(
                ctx.player,
                level?.enemies?.getRadarEntities() || [],
                level?.pickups?.getRadarEntities() || [],
                level?.survivors?.getRadarEntities() || [],
                t,
                level?.minimap?.sensorMask ?? null,
            );
        },
    };
}
