// [INT] Settings screen and key rebinding (moved from main.js, 05 §1.1).
import {
    ACTIONS,
    ACTION_LABELS,
    bindingLabel,
    bindKey,
    keyLabel,
    saveSettings,
} from "../settings.js";
import { showScreen } from "./screens.js";
import { weaponKeyLabels } from "./text.js";

function updateControlList(ctx) {
    const { settings } = ctx;
    const primary = (action) => keyLabel(settings.bindings[action][0]);
    const labels = {
        move: ["forward", "left", "back", "right"].map(primary).join(""),
        weapons: ["weapon1", "weapon2", "weapon3"].map(primary).join(" / "),
        interact: primary("interact"),
        turret: primary("turret"),
        flashlight: primary("flashlight"),
        map: primary("map"),
        mute: primary("mute"),
        fullscreen: primary("fullscreen"),
    };
    document.querySelectorAll("[data-binding]").forEach((element) => {
        element.textContent = labels[element.dataset.binding] || element.textContent;
    });
    ctx.hud.setWeaponKeys(weaponKeyLabels(settings));
}

function settingValueLabel(name, value) {
    if (name === "sensitivity") return `${Number(value).toFixed(2).replace(".", ",")}×`;
    if (name === "fov") return `${Math.round(value)}°`;
    if (name === "volume" || name === "cameraShake") return `${Math.round(value * 100)} %`;
    return "";
}

export function applySettings(ctx) {
    const { camera, player, settings } = ctx;
    player && (player.settings = settings);
    if (camera && camera.fov !== settings.fov) {
        camera.fov = settings.fov;
        camera.updateProjectionMatrix();
    }
    ctx.audio.setVolume(settings.volume);
    document.querySelectorAll("[data-setting]").forEach((input) => {
        const name = input.dataset.setting;
        if (input.type === "checkbox") input.checked = Boolean(settings[name]);
        else input.value = String(settings[name]);
        const label = document.querySelector(`[data-setting-value="${name}"]`);
        if (label) label.textContent = settingValueLabel(name, settings[name]);
    });
    renderBindingList(ctx);
    updateControlList(ctx);
}

function renderBindingList(ctx) {
    const { session, settings } = ctx;
    const list = document.getElementById("binding-list");
    if (!list) return;
    list.replaceChildren(...ACTIONS.map((action) => {
        const item = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = ACTION_LABELS[action];
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-outline binding-button";
        button.dataset.action = action;
        button.textContent = session.captureAction === action ? "Stiskni klávesu…" : bindingLabel(settings, action);
        button.setAttribute("aria-label", `${ACTION_LABELS[action]}: ${bindingLabel(settings, action)}. Změnit`);
        button.addEventListener("click", () => {
            session.captureAction = action;
            document.getElementById("rebind-hint").textContent =
                `Stiskni novou klávesu pro „${ACTION_LABELS[action]}“. Esc zruší.`;
            renderBindingList(ctx);
            list.querySelector(`[data-action="${action}"]`)?.focus();
        });
        item.append(name, button);
        return item;
    }));
}

export function openSettings(ctx) {
    const { session } = ctx;
    const visible = document.querySelector(".screen:not(.hidden)");
    session.settingsReturnScreen = visible && visible.id !== "settings-screen" ? visible.id : "menu-screen";
    session.captureAction = null;
    applySettings(ctx);
    showScreen("settings-screen");
}

export function closeSettings(ctx) {
    const { session } = ctx;
    session.captureAction = null;
    saveSettings(ctx.settings);
    showScreen(session.settingsReturnScreen);
}

/**
 * Drops a pending key capture (UI-M1: the confirmation dialog opens over the settings
 * screen; its Esc must cancel the question, not be eaten as the "new key").
 * @returns {boolean} true when a capture was pending
 */
export function cancelRebind(ctx) {
    const { session } = ctx;
    if (!session.captureAction) return false;
    session.captureAction = null;
    const hint = document.getElementById("rebind-hint");
    if (hint) hint.textContent = "Změna zrušena.";
    applySettings(ctx);
    return true;
}

/** Capture-phase keydown while a binding waits for a key; true when the key was consumed. */
export function handleRebindKey(ctx, event) {
    const { session, settings } = ctx;
    if (!session.captureAction) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    const hint = document.getElementById("rebind-hint");
    if (event.code === "Escape") {
        hint.textContent = "Změna zrušena.";
    } else if (bindKey(settings, session.captureAction, event.code)) {
        hint.textContent = `${ACTION_LABELS[session.captureAction]}: ${keyLabel(event.code)}`;
        saveSettings(settings);
    } else {
        hint.textContent = "Tuhle klávesu nejde přiřadit.";
    }
    session.captureAction = null;
    applySettings(ctx);
    return true;
}
