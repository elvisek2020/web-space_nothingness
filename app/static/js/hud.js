import { GAME_CONFIG, LEVEL_COUNT } from "./config.js";

export const MESSAGE_PRIORITY = Object.freeze({
    info: 1,
    warning: 2,
    critical: 3,
});

const WEAPON_SLOTS = [
    ["pulse", "PULZ"],
    ["shotgun", "BROK"],
    ["flamethrower", "PLAM"],
];

/**
 * One visible HUD message at a time; higher priority interrupts, equal or lower
 * priority waits in a short queue instead of silently overwriting (e.g. "+25 HP").
 */
export class MessageQueue {
    constructor(show, hide, schedule = (fn, ms) => window.setTimeout(fn, ms), cancel = (id) => window.clearTimeout(id)) {
        this.show = show;
        this.hide = hide;
        this.schedule = schedule;
        this.cancel = cancel;
        this.current = null;
        this.queue = [];
        this.timer = null;
        this.maxQueue = 4;
    }

    push(text, duration = 1800, priority = MESSAGE_PRIORITY.info) {
        const message = { text, duration, priority };
        if (this.current?.text === text) return;
        if (!this.current || priority > this.current.priority) {
            this._display(message);
            return;
        }
        if (this.queue.some((item) => item.text === text)) return;
        this.queue.push(message);
        this.queue.sort((a, b) => b.priority - a.priority);
        this.queue.length = Math.min(this.queue.length, this.maxQueue);
    }

    _display(message) {
        this.cancel(this.timer);
        this.current = message;
        this.show(message.text, message.priority);
        this.timer = this.schedule(() => this._next(), message.duration);
    }

    _next() {
        this.current = null;
        const next = this.queue.shift();
        if (next) this._display({ ...next, duration: Math.min(next.duration, 1400) });
        else this.hide();
    }

    clear() {
        this.cancel(this.timer);
        this.current = null;
        this.queue = [];
        this.hide();
    }
}

export class Hud {
    constructor(audio) {
        this.audio = audio;
        this.healthValue = document.getElementById("health-value");
        this.healthBar = document.getElementById("health-bar");
        this.scoreValue = document.getElementById("score-value");
        this.levelValue = document.getElementById("level-value");
        this.remainingValue = document.getElementById("remaining-value");
        this.survivorsValue = document.getElementById("survivors-value");
        this.weaponValue = document.getElementById("weapon-value");
        this.ammoValue = document.getElementById("ammo-value");
        this.weaponSlots = document.getElementById("weapon-slots");
        this.heatTrack = document.getElementById("heat-track");
        this.heatBar = document.getElementById("heat-bar");
        this.oxygenPanel = document.getElementById("oxygen-panel");
        this.oxygenValue = document.getElementById("oxygen-value");
        this.oxygenBar = document.getElementById("oxygen-bar");
        this.turretPanel = document.getElementById("turret-panel");
        this.turretValue = document.getElementById("turret-value");
        this.selfDestructPanel = document.getElementById("self-destruct-panel");
        this.selfDestructValue = document.getElementById("self-destruct-value");
        this.contextHint = document.getElementById("context-hint");
        this.radar = document.getElementById("radar");
        this.bossWarning = document.getElementById("boss-warning");
        this.sectionMessage = document.getElementById("section-message");
        this.damageVignette = document.getElementById("damage-vignette");
        this.damageIndicator = document.getElementById("damage-indicator");
        this.healFlash = document.getElementById("heal-flash");
        this.crosshair = document.getElementById("crosshair");
        this.comboPanel = document.getElementById("combo-panel");
        this.comboValue = document.getElementById("combo-value");
        this.tipPanel = document.getElementById("tip-panel");
        this.lastBeep = 0;
        this._lastScore = null;
        this._lastRemaining = null;
        this._lastLevelLabel = null;
        this._lastHint = null;
        this._lastHeat = -1;
        this._radarDots = [];
        this._weaponKeys = { pulse: "1", shotgun: "2", flamethrower: "3" };
        this._timers = {};
        this.messages = new MessageQueue(
            (text, priority) => {
                this.sectionMessage.textContent = text;
                this.sectionMessage.classList.toggle("message-warning", priority >= MESSAGE_PRIORITY.warning);
                this.sectionMessage.classList.remove("hidden");
            },
            () => this.sectionMessage.classList.add("hidden"),
        );
        this._buildWeaponSlots();
    }

    _later(key, fn, ms) {
        window.clearTimeout(this._timers[key]);
        this._timers[key] = window.setTimeout(fn, ms);
    }

    _buildWeaponSlots() {
        if (!this.weaponSlots) return;
        this.weaponSlots.replaceChildren();
        this._slotElements = {};
        WEAPON_SLOTS.forEach(([type, short]) => {
            const slot = document.createElement("span");
            slot.className = "weapon-slot locked";
            slot.dataset.weapon = type;
            const key = document.createElement("kbd");
            const name = document.createElement("span");
            name.textContent = short;
            const ammo = document.createElement("b");
            slot.append(key, name, ammo);
            this.weaponSlots.append(slot);
            this._slotElements[type] = { slot, key, ammo };
        });
        this.setWeaponKeys(this._weaponKeys);
    }

    setWeaponKeys(keys) {
        this._weaponKeys = { ...this._weaponKeys, ...keys };
        Object.entries(this._slotElements || {}).forEach(([type, parts]) => {
            parts.key.textContent = this._weaponKeys[type] || "?";
        });
    }

    setHealth(hp, maxHp = GAME_CONFIG.player.maxHp) {
        const max = Math.max(1, maxHp);
        const value = Math.max(0, Math.min(max, hp));
        const ratio = value / max;
        const label = `${Math.ceil(value)}/${max}`;
        if (this.healthValue.textContent !== label) this.healthValue.textContent = label;
        this.healthBar.style.width = `${ratio * 100}%`;
        this.healthBar.style.backgroundColor = ratio > 0.55 ? "#43ff81" : ratio > 0.25 ? "#ffad32" : "#ff4057";
        document.body.classList.toggle("low-hp", value > 0 && ratio <= 0.25);
    }

    setScore(score) {
        const label = String(score).padStart(6, "0");
        if (this._lastScore === label) return;
        this._lastScore = label;
        this.scoreValue.textContent = label;
    }

    setLevel(number, name) {
        const label = `${number}/${LEVEL_COUNT} · ${name}`;
        if (this._lastLevelLabel === label) return;
        this._lastLevelLabel = label;
        this.levelValue.textContent = label;
    }

    setRemaining(count) {
        const label = String(count);
        if (this._lastRemaining === label) return;
        this._lastRemaining = label;
        this.remainingValue.textContent = label;
    }

    setWeapon(label, ammo, type = null, loadout = null) {
        this.weaponValue.textContent = label;
        this.ammoValue.textContent = Number.isFinite(ammo) ? String(Math.max(0, Math.floor(ammo))) : "∞";
        if (!loadout || !this._slotElements) return;
        WEAPON_SLOTS.forEach(([slotType]) => {
            const parts = this._slotElements[slotType];
            const unlocked = loadout.unlocked.includes(slotType);
            const slotAmmo = loadout.ammo[slotType];
            parts.slot.classList.toggle("locked", !unlocked);
            parts.slot.classList.toggle("active", slotType === type);
            parts.slot.classList.toggle("empty", unlocked && Number.isFinite(slotAmmo) && slotAmmo <= 0);
            parts.ammo.textContent = !unlocked ? "—" : Number.isFinite(slotAmmo) ? String(Math.max(0, Math.floor(slotAmmo))) : "∞";
        });
        this.heatTrack?.classList.toggle("hidden", type !== "pulse");
    }

    setHeat(heat, overheated) {
        if (!this.heatBar) return;
        const rounded = Math.round(heat * 100);
        if (rounded === this._lastHeat && !overheated) return;
        this._lastHeat = rounded;
        this.heatBar.style.width = `${rounded}%`;
        this.heatTrack.classList.toggle("overheated", overheated);
    }

    setSurvivors(rescued, total) {
        this.survivorsValue.textContent = `${rescued}/${total}`;
    }

    setOxygen(value, maximum, visible) {
        this.oxygenPanel.classList.toggle("hidden", !visible);
        const ratio = Math.max(0, Math.min(1, value / maximum));
        this.oxygenValue.textContent = `${value.toFixed(1)} s`;
        this.oxygenBar.style.width = `${ratio * 100}%`;
        this.oxygenBar.style.background = ratio < 0.3 ? "#ff4057" : "#48b8ff";
    }

    setTurret(seconds) {
        const visible = seconds > 0;
        this.turretPanel.classList.toggle("hidden", !visible);
        this.turretValue.textContent = `${Math.ceil(seconds)} s`;
    }

    setSelfDestruct(seconds) {
        const visible = seconds !== null;
        this.selfDestructPanel.classList.toggle("hidden", !visible);
        if (visible) this.selfDestructValue.textContent = String(Math.max(0, Math.ceil(seconds)));
    }

    setContextHint(message = "") {
        if (this._lastHint === message) return;
        this._lastHint = message;
        this.contextHint.textContent = message;
        this.contextHint.classList.toggle("hidden", !message);
    }

    showBoss(name, location = "") {
        this.bossWarning.textContent = `⚠ BOSS · ${name.toUpperCase()}${location ? ` · ${location}` : ""}`;
        this.bossWarning.classList.remove("hidden");
        this._later("boss", () => this.bossWarning.classList.add("hidden"), 3600);
    }

    showMessage(message, duration = 1800, priority = MESSAGE_PRIORITY.info) {
        this.messages.push(message, duration, priority);
    }

    showTip(text) {
        if (!this.tipPanel || !text) return;
        this.tipPanel.textContent = text;
        this.tipPanel.classList.remove("hidden");
        this._later("tip", () => this.tipPanel.classList.add("hidden"), 6500);
    }

    setCombo(count, multiplier) {
        if (!this.comboPanel) return;
        const visible = count >= 2;
        this.comboPanel.classList.toggle("hidden", !visible);
        if (visible) this.comboValue.textContent = `×${multiplier.toFixed(1).replace(".", ",")} · ${count}`;
    }

    hitMarker(killed = false) {
        if (!this.crosshair) return;
        this.crosshair.classList.remove("hit", "kill");
        // Force reflow so the animation restarts on rapid hits.
        void this.crosshair.offsetWidth;
        this.crosshair.classList.add(killed ? "kill" : "hit");
        this._later("hit", () => this.crosshair.classList.remove("hit", "kill"), killed ? 260 : 140);
    }

    /** Show where damage came from. `angle` = radians relative to view (0 = ahead, +π/2 = right). */
    showDamageDirection(angle) {
        if (!this.damageIndicator || !Number.isFinite(angle)) return;
        this.damageIndicator.style.transform = `translate(-50%, -50%) rotate(${angle}rad)`;
        this.damageIndicator.classList.remove("hidden");
        this.damageIndicator.classList.remove("flash");
        void this.damageIndicator.offsetWidth;
        this.damageIndicator.classList.add("flash");
        this._later("damage-dir", () => this.damageIndicator.classList.add("hidden"), 900);
    }

    flashDamage() {
        this._flash(this.damageVignette, 180);
    }

    flashHeal() {
        this._flash(this.healFlash, 260);
        this.showMessage("+25 HP", 900);
    }

    _flash(element, duration) {
        element.classList.add("flash");
        window.setTimeout(() => element.classList.remove("flash"), duration);
    }

    updateRadar(player, enemies, pickups, survivors, elapsed) {
        const range = GAME_CONFIG.radar.range;
        const playerPosition = player.camera.position;
        const cos = Math.cos(-player.yaw);
        const sin = Math.sin(-player.yaw);
        let nearest = Infinity;
        let used = 0;
        const place = (dx, dz, className) => {
            if (Math.hypot(dx, dz) > range) return;
            const localX = dx * cos - dz * sin;
            const localZ = dx * sin + dz * cos;
            this._radarDot(used, localX, localZ, range, className);
            used += 1;
        };

        enemies.forEach((enemy) => {
            const dx = enemy.position.x - playerPosition.x;
            const dz = enemy.position.z - playerPosition.z;
            nearest = Math.min(nearest, Math.hypot(dx, dz));
            place(dx, dz, `radar-enemy${enemy.boss ? " radar-boss" : ""}${enemy.ceiling ? " radar-ceiling" : ""}`);
        });
        pickups.forEach((pickup) => {
            place(pickup.position.x - playerPosition.x, pickup.position.z - playerPosition.z, "radar-pickup");
        });
        survivors.forEach((survivor) => {
            place(survivor.position.x - playerPosition.x, survivor.position.z - playerPosition.z, "radar-survivor");
        });
        // Pool: hide unused dots instead of removing/creating DOM every frame.
        for (let index = used; index < this._radarDots.length; index += 1) {
            this._radarDots[index].hidden = true;
        }

        if (Number.isFinite(nearest)) {
            const proximity = 1 - Math.min(nearest, range) / range;
            const interval = GAME_CONFIG.radar.beepFar
                - proximity * (GAME_CONFIG.radar.beepFar - GAME_CONFIG.radar.beepNear);
            if (elapsed - this.lastBeep >= interval) {
                this.lastBeep = elapsed;
                this.audio?.trackerBeep(proximity);
            }
        }
    }

    _radarDot(index, x, z, range, className) {
        let dot = this._radarDots[index];
        if (!dot) {
            dot = document.createElement("span");
            this.radar.appendChild(dot);
            this._radarDots[index] = dot;
        }
        const fullClass = `radar-dot ${className}`;
        if (dot.className !== fullClass) dot.className = fullClass;
        dot.hidden = false;
        dot.style.left = `${50 + (x / range) * 47}%`;
        dot.style.top = `${50 + (z / range) * 47}%`;
    }

    reset() {
        this.setHealth(GAME_CONFIG.player.maxHp, GAME_CONFIG.player.maxHp);
        this.setScore(0);
        this.setRemaining(0);
        this.setWeapon("PULZNÍ PUŠKA M41", Infinity, "pulse", { unlocked: ["pulse"], ammo: { pulse: Infinity } });
        this.setHeat(0, false);
        this.setSurvivors(0, 0);
        this.setOxygen(20, 20, false);
        this.setTurret(0);
        this.setSelfDestruct(null);
        this.setContextHint("");
        this.setCombo(0, 1);
        this.bossWarning.classList.add("hidden");
        this.messages.clear();
        this.tipPanel?.classList.add("hidden");
        this.damageIndicator?.classList.add("hidden");
        this._radarDots.forEach((dot) => { dot.hidden = true; });
        document.body.classList.remove("low-hp");
        this.lastBeep = 0;
    }
}
