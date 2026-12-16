// [C] since C3: positional enemy voices (enemyVoice, doc 03 14) with priorities and voice
// stealing; the profiles are data in ai/models/audio-profiles.js.
import { VOICE_LIMITS, VOICE_PRIORITY, voiceProfile } from "./ai/models/audio-profiles.js";

export class GameAudio {
    static MASTER_VOLUME = 0.34;
    /** Length of the shared white-noise buffer in seconds (longer noises loop it). */
    static NOISE_SECONDS = 1;
    /** Most AudioListener updates per second (setListener is called every frame). */
    static LISTENER_RATE = 30;

    constructor() {
        this.context = null;
        this.master = null;
        this.ambient = null;
        this.enabled = true;
        this.muted = false;
        this.volume = 0.8;
        this.paused = false;
        this.activeVoices = 0;
        this.maxVoices = VOICE_LIMITS.maxVoices;
        this.weaponBuffers = {};
        /** Enemy voices in flight (stealable by priority and distance). */
        this.voices = [];
        this.listener = { x: 0, y: 0, z: 0 };
        /** Last pose written to the AudioListener (setListener writes only changes). */
        this._listenerPose = { context: null, time: 0, px: 0, py: 0, pz: 0, fx: 0, fy: 0, fz: 0 };
        /**
         * PERF-4: one second of white noise shared by every noise one-shot and voice layer,
         * filled once per AudioContext in unlock() (not at the first shot of a fight). Every
         * sound plays it through a new AudioBufferSourceNode: a node per sound is the Web Audio
         * contract, a buffer and its Math.random fill per sound were 0.23 MB/s of garbage.
         * @type {AudioBuffer|null}
         */
        this._noiseBuffer = null;
        this._noiseContext = null;
        /**
         * Reverb send of the one-shot sounds (04 §18 R-C3): a GainNode every tone, noise
         * and panner also feeds; connectReverb() routes it into the v7 atmosphere's room
         * reverb (ctx.visuals.atmosphere.reverbInput). Unconnected it is silent.
         */
        this.sfxSend = null;
        this._reverbTarget = null;
        /** The v7 atmosphere has its own ventilation and hum (R-C4): no 47 Hz drone then. */
        this.ambientSuppressed = false;
    }

    static SFX_SEND_LEVEL = 0.32;

    async unlock() {
        if (!this.context) {
            this.context = new (window.AudioContext || window.webkitAudioContext)();
            this.master = this.context.createGain();
            this.master.gain.value = this._targetGain();
            this.master.connect(this.context.destination);
            this.sfxSend = this.context.createGain();
            this.sfxSend.gain.value = GameAudio.SFX_SEND_LEVEL;
            if (this._reverbTarget) this.connectReverb(this._reverbTarget);
            this._sharedNoise();
        }
        if (this.context.state === "suspended" && !this.paused) await this.context.resume();
        this._startAmbient();
    }

    _targetGain() {
        return this.muted ? 0 : GameAudio.MASTER_VOLUME * this.volume;
    }

    _applyGain() {
        if (this.master && this.context) {
            this.master.gain.setTargetAtTime(this._targetGain(), this.context.currentTime, 0.02);
        }
    }

    /** Mute everything (persisted by the caller). Safe before the context exists. */
    setMuted(muted) {
        this.muted = Boolean(muted);
        this._applyGain();
    }

    /** Master volume 0–1 from the settings screen. */
    setVolume(volume) {
        this.volume = Math.max(0, Math.min(1, Number(volume) || 0));
        this._applyGain();
    }

    /** Low-HP heartbeat (two soft thumps). */
    heartbeat() {
        this._tone(62, 0.12, { type: "sine", volume: 0.2, endFrequency: 40, filter: 220 });
        window.setTimeout(() => this._tone(55, 0.14, { type: "sine", volume: 0.16, endFrequency: 36, filter: 200 }), 170);
    }

    /** Suspend the whole graph (ambient drone included) on pause or a hidden tab. */
    setPaused(paused) {
        this.paused = Boolean(paused);
        if (!this.context) return;
        if (this.paused && this.context.state === "running") this.context.suspend().catch(() => {});
        if (!this.paused && this.context.state === "suspended") this.context.resume().catch(() => {});
    }

    /**
     * Routes the reverb send into `input` (the atmosphere's reverb input) or detaches it
     * (null). Safe before unlock: the target is remembered until the context exists.
     */
    connectReverb(input) {
        this._reverbTarget = input ?? null;
        if (!this.sfxSend) return;
        try {
            this.sfxSend.disconnect();
        } catch {
            // Not connected yet.
        }
        if (this._reverbTarget) this.sfxSend.connect(this._reverbTarget);
    }

    /** R-C4: with the v7 atmosphere running, the legacy 47 Hz ambient drone stops. */
    suppressAmbient(suppressed = true) {
        this.ambientSuppressed = Boolean(suppressed);
        if (this.ambientSuppressed && this.ambient) {
            try {
                this.ambient.oscillator.stop();
            } catch {
                // Already stopped.
            }
            this.ambient.oscillator.disconnect();
            this.ambient = null;
        } else if (!this.ambientSuppressed) {
            this._startAmbient();
        }
    }

    /** One-shot output → master and the reverb send. */
    _toOutput(node) {
        node.connect(this.master);
        if (this.sfxSend) node.connect(this.sfxSend);
        return node;
    }

    _startAmbient() {
        if (this.ambient || !this.context || this.ambientSuppressed) return;
        const oscillator = this.context.createOscillator();
        const filter = this.context.createBiquadFilter();
        const gain = this.context.createGain();
        oscillator.type = "sawtooth";
        oscillator.frequency.value = 47;
        filter.type = "lowpass";
        filter.frequency.value = 120;
        gain.gain.value = 0.035;
        oscillator.connect(filter).connect(gain).connect(this.master);
        oscillator.start();
        this.ambient = { oscillator, gain };
    }

    _tone(frequency, duration, options = {}) {
        if (!this.context || !this.enabled || this.activeVoices >= this.maxVoices) return;
        this.activeVoices += 1;
        const now = this.context.currentTime;
        const oscillator = this.context.createOscillator();
        const gain = this.context.createGain();
        const filter = this.context.createBiquadFilter();
        oscillator.type = options.type || "square";
        oscillator.frequency.setValueAtTime(frequency, now);
        oscillator.frequency.exponentialRampToValueAtTime(
            Math.max(20, options.endFrequency || frequency * 0.65),
            now + duration,
        );
        filter.type = "lowpass";
        filter.frequency.value = options.filter || 5000;
        gain.gain.setValueAtTime(options.volume || 0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
        this._toOutput(oscillator.connect(filter).connect(gain));
        oscillator.start(now);
        oscillator.stop(now + duration);
        oscillator.onended = () => {
            this.activeVoices = Math.max(0, this.activeVoices - 1);
        };
    }

    /** The shared white-noise buffer (GameAudio.NOISE_SECONDS long), created once per context. */
    _sharedNoise() {
        if (this._noiseBuffer && this._noiseContext === this.context) return this._noiseBuffer;
        const frames = Math.ceil(this.context.sampleRate * GameAudio.NOISE_SECONDS);
        const buffer = this.context.createBuffer(1, frames, this.context.sampleRate);
        const data = buffer.getChannelData(0);
        for (let index = 0; index < frames; index += 1) data[index] = Math.random() * 2 - 1;
        this._noiseBuffer = buffer;
        this._noiseContext = this.context;
        return buffer;
    }

    _noise(duration, options = {}) {
        if (!this.context || !this.enabled || this.activeVoices >= this.maxVoices) return;
        this.activeVoices += 1;
        const buffer = this._sharedNoise();
        const source = this.context.createBufferSource();
        const filter = this.context.createBiquadFilter();
        const gain = this.context.createGain();
        const now = this.context.currentTime;
        filter.type = options.filterType || "bandpass";
        filter.frequency.value = options.frequency || 1200;
        filter.Q.value = options.q || 1;
        gain.gain.setValueAtTime(options.volume || 0.08, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
        source.buffer = buffer;
        // A sound longer than the shared buffer loops it; `duration` ends the source either way.
        source.loop = duration > GameAudio.NOISE_SECONDS;
        const chain = source.connect(filter).connect(gain);
        if (options.position) chain.connect(this._createPanner(options.position));
        else this._toOutput(chain);
        source.start(now, 0, duration);
        source.onended = () => {
            this.activeVoices = Math.max(0, this.activeVoices - 1);
        };
    }

    _createPanner(position) {
        const panner = this.context.createPanner();
        panner.panningModel = "HRTF";
        panner.distanceModel = "inverse";
        panner.refDistance = 2;
        panner.maxDistance = 35;
        panner.rolloffFactor = 1.1;
        const now = this.context.currentTime;
        if (panner.positionX) {
            panner.positionX.setValueAtTime(position.x, now);
            panner.positionY.setValueAtTime(position.y, now);
            panner.positionZ.setValueAtTime(position.z, now);
        } else {
            panner.setPosition(position.x, position.y, position.z);
        }
        this._toOutput(panner);
        return panner;
    }

    /**
     * Listener pose for the HRTF panners, called every frame. The AudioListener is written
     * only when the pose changed noticeably (2 cm, 0.002 of the unit forward vector) and at
     * most LISTENER_RATE times per second (PERF-4): every AudioParam.setValueAtTime schedules
     * an automation event, nine per frame even while the player stood still. The up vector is
     * set once per context. `this.listener` (voice priorities) is exact every frame.
     */
    setListener(position, forward) {
        this.listener.x = position.x;
        this.listener.y = position.y;
        this.listener.z = position.z;
        const context = this.context;
        if (!context) return;
        const last = this._listenerPose;
        const fresh = last.context !== context;
        const now = context.currentTime;
        if (!fresh && now - last.time < 1 / GameAudio.LISTENER_RATE) return;
        const moved = fresh
            || Math.abs(last.px - position.x) > 0.02
            || Math.abs(last.py - position.y) > 0.02
            || Math.abs(last.pz - position.z) > 0.02;
        const turned = fresh
            || Math.abs(last.fx - forward.x) > 0.002
            || Math.abs(last.fy - forward.y) > 0.002
            || Math.abs(last.fz - forward.z) > 0.002;
        if (!moved && !turned) return;
        last.context = context;
        last.time = now;
        const listener = context.listener;
        const params = Boolean(listener.positionX);
        if (moved) {
            last.px = position.x;
            last.py = position.y;
            last.pz = position.z;
            if (params) {
                listener.positionX.setValueAtTime(position.x, now);
                listener.positionY.setValueAtTime(position.y, now);
                listener.positionZ.setValueAtTime(position.z, now);
            } else {
                listener.setPosition(position.x, position.y, position.z);
            }
        }
        if (turned) {
            last.fx = forward.x;
            last.fy = forward.y;
            last.fz = forward.z;
            if (params) {
                listener.forwardX.setValueAtTime(forward.x, now);
                listener.forwardY.setValueAtTime(forward.y, now);
                listener.forwardZ.setValueAtTime(forward.z, now);
            } else {
                listener.setOrientation(forward.x, forward.y, forward.z, 0, 1, 0);
            }
        }
        if (fresh && params) {
            listener.upX.setValueAtTime(0, now);
            listener.upY.setValueAtTime(1, now);
            listener.upZ.setValueAtTime(0, now);
        }
    }

    shoot() {
        this._tone(210, 0.1, { endFrequency: 70, type: "sawtooth", volume: 0.16 });
        this._noise(0.07, { frequency: 1800, q: 0.5, volume: 0.06 });
    }

    weaponShot(type) {
        if (type === "shotgun") {
            this._noise(0.18, { frequency: 420, q: 0.7, volume: 0.18 });
            this._tone(125, 0.2, { endFrequency: 45, type: "sawtooth", volume: 0.2 });
            return;
        }
        if (type === "flamethrower") {
            this._noise(0.09, { frequency: 780, q: 0.35, volume: 0.075 });
            return;
        }
        this.shoot();
    }

    hit() {
        this._tone(760, 0.055, { endFrequency: 340, type: "square", volume: 0.08 });
    }

    enemyDeath(boss = false) {
        this._noise(boss ? 0.75 : 0.28, {
            frequency: boss ? 260 : 520,
            q: 2,
            volume: boss ? 0.2 : 0.1,
        });
        this._tone(boss ? 180 : 320, boss ? 0.8 : 0.25, {
            endFrequency: 42,
            type: "sawtooth",
            volume: boss ? 0.22 : 0.1,
        });
    }

    playerHurt() {
        this._noise(0.16, { frequency: 180, q: 0.7, volume: 0.18 });
    }

    pickup() {
        this._tone(440, 0.18, { endFrequency: 880, type: "sine", volume: 0.12 });
        window.setTimeout(() => this._tone(660, 0.18, { endFrequency: 1100, type: "sine", volume: 0.08 }), 80);
    }

    trackerBeep(proximity) {
        this._tone(850 + proximity * 380, 0.045, {
            endFrequency: 850 + proximity * 380,
            type: "sine",
            volume: 0.025 + proximity * 0.025,
        });
    }

    alienCry(boss = false) {
        this._noise(boss ? 0.5 : 0.2, {
            frequency: boss ? 180 : 430,
            q: 5,
            volume: boss ? 0.14 : 0.055,
        });
    }

    ceilingScratch(position) {
        this._noise(0.16, {
            position,
            frequency: 2300,
            q: 7,
            volume: 0.045,
        });
        window.setTimeout(() => this._noise(0.08, {
            position,
            frequency: 3200,
            q: 5,
            volume: 0.025,
        }), 95);
    }

    ceilingScreech(position) {
        this._noise(0.42, {
            position,
            frequency: 1450,
            q: 5.5,
            volume: 0.13,
        });
        if (!this.context || !this.enabled) return;
        const now = this.context.currentTime;
        const oscillator = this.context.createOscillator();
        const gain = this.context.createGain();
        oscillator.type = "sawtooth";
        oscillator.frequency.setValueAtTime(620, now);
        oscillator.frequency.exponentialRampToValueAtTime(155, now + 0.38);
        gain.gain.setValueAtTime(0.08, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.4);
        oscillator.connect(gain).connect(this._createPanner(position));
        oscillator.start(now);
        oscillator.stop(now + 0.4);
    }

    bossAlarm() {
        [0, 340, 680].forEach((delay) => {
            window.setTimeout(() => this._tone(130, 0.24, {
                endFrequency: 110,
                type: "square",
                volume: 0.18,
                filter: 600,
            }), delay);
        });
    }

    explosion() {
        this._noise(0.65, { frequency: 160, q: 0.45, volume: 0.24 });
        this._tone(85, 0.7, { endFrequency: 28, type: "sawtooth", volume: 0.2 });
    }

    decompression() {
        this._noise(3, { frequency: 900, q: 0.2, volume: 0.16 });
        this.bossAlarm();
    }

    oxygenWarning() {
        this._tone(1050, 0.11, { endFrequency: 1050, type: "sine", volume: 0.1 });
    }

    turretShot() {
        this._tone(390, 0.055, { endFrequency: 180, type: "square", volume: 0.07 });
    }

    survivorTeleport() {
        this._tone(380, 0.45, { endFrequency: 1200, type: "sine", volume: 0.12 });
        this._noise(0.25, { frequency: 1800, q: 4, volume: 0.05 });
    }

    selfDestructAlarm() {
        [0, 420, 840, 1260].forEach((delay) => {
            window.setTimeout(() => this._tone(95, 0.3, {
                endFrequency: 72,
                type: "square",
                volume: 0.2,
                filter: 500,
            }), delay);
        });
    }

    /**
     * Positional enemy voice (doc 03, 14): the layers of ENEMY_VOICE_PROFILES[family][event].
     * Priorities windup/alert 3 > attack 2 > step/idle 1; with every voice busy the lowest
     * priority, farthest voice is cut for a more important one. A voice in a vent goes
     * through a 900 Hz low-pass at 0.7 × the gain. Returns true when it plays.
     * @param {string} family enemy family (crawler, ram, …)
     * @param {string} event idle | alert | windup | attack | hurt | death | step | vent
     * @param {{x: number, y: number, z: number}} position world position
     * @param {number} [intensity] 0–1.5 gain scale
     * @param {boolean} [inVent]
     */
    enemyVoice(family, event, position, intensity = 1, inVent = false) {
        if (!this.context || !this.enabled || this.paused || !this.master) return false;
        const layers = voiceProfile(family, event);
        if (!layers?.length) return false;
        const priority = VOICE_PRIORITY[event] ?? 1;
        const distance = position
            ? Math.hypot(position.x - this.listener.x, position.y - this.listener.y, position.z - this.listener.z)
            : 0;
        if (distance > VOICE_LIMITS.maxDistance) return false;
        if (this.activeVoices >= this.maxVoices && !this._stealVoice(priority, distance)) return false;
        const context = this.context;
        const now = context.currentTime;
        const voice = { priority, distance, sources: [], pending: 0, ended: false, out: null };
        const out = context.createGain();
        out.gain.value = Math.max(0, Math.min(1.5, intensity)) * (inVent ? VOICE_LIMITS.ventGain : 1);
        let tail = out;
        if (inVent) {
            const muffle = context.createBiquadFilter();
            muffle.type = "lowpass";
            muffle.frequency.value = VOICE_LIMITS.ventLowpass;
            out.connect(muffle);
            tail = muffle;
        }
        if (position) tail.connect(this._createPanner(position));
        else this._toOutput(tail);
        voice.out = out;
        this.activeVoices += 1;
        this.voices.push(voice);
        layers.forEach((layer) => {
            const pulses = Math.max(1, layer.pulses ?? 1);
            for (let pulse = 0; pulse < pulses; pulse += 1) {
                this._voiceLayer(layer, now + (layer.delay ?? 0) + pulse * (layer.gap ?? 0), out, voice);
            }
        });
        return true;
    }

    _noiseSource() {
        const source = this.context.createBufferSource();
        source.buffer = this._sharedNoise();
        source.loop = true;
        return source;
    }

    _voiceLayer(layer, start, out, voice) {
        const context = this.context;
        const duration = Math.max(0.005, layer.dur);
        const end = start + duration;
        const gain = context.createGain();
        const filter = context.createBiquadFilter();
        let source;
        if (layer.src === "noise") {
            source = this._noiseSource();
            filter.type = typeof layer.filter === "string" ? layer.filter : "bandpass";
            filter.Q.value = layer.q ?? 1;
            filter.frequency.setValueAtTime(layer.f0, start);
            if (layer.f1) filter.frequency.exponentialRampToValueAtTime(Math.max(20, layer.f1), end);
        } else {
            source = context.createOscillator();
            source.type = layer.src === "saw" ? "sawtooth" : layer.src === "square" ? "square" : "sine";
            source.frequency.setValueAtTime(layer.f0, start);
            if (layer.f1) source.frequency.exponentialRampToValueAtTime(Math.max(20, layer.f1), end);
            filter.type = "lowpass";
            filter.frequency.value = typeof layer.filter === "number" ? layer.filter : 5000;
        }
        const volume = Math.max(0.0002, layer.vol ?? 0.05);
        gain.gain.setValueAtTime(0.0001, start);
        if (layer.rise) {
            gain.gain.linearRampToValueAtTime(volume, start + duration * 0.85);
        } else {
            gain.gain.linearRampToValueAtTime(volume, start + Math.min(0.012, duration * 0.25));
        }
        gain.gain.exponentialRampToValueAtTime(0.0001, end);
        source.connect(filter).connect(gain).connect(out);
        source.start(start);
        source.stop(end + 0.02);
        voice.sources.push(source);
        voice.pending += 1;
        source.onended = () => {
            voice.pending -= 1;
            if (voice.pending <= 0) this._releaseVoice(voice);
        };
    }

    /** Frees a slot for a voice of `priority` at `distance`: cuts the least important, farthest one. */
    _stealVoice(priority, distance) {
        let victim = null;
        for (let i = 0; i < this.voices.length; i += 1) {
            const voice = this.voices[i];
            if (voice.ended) continue;
            const weaker = voice.priority < priority || (voice.priority === priority && voice.distance > distance);
            if (!weaker) continue;
            if (!victim || voice.priority < victim.priority || (voice.priority === victim.priority && voice.distance > victim.distance)) victim = voice;
        }
        if (!victim) return false;
        victim.sources.forEach((source) => {
            try {
                source.stop();
            } catch {
                // already stopped
            }
        });
        this._releaseVoice(victim);
        return true;
    }

    _releaseVoice(voice) {
        if (voice.ended) return;
        voice.ended = true;
        this.activeVoices = Math.max(0, this.activeVoices - 1);
        const index = this.voices.indexOf(voice);
        if (index >= 0) this.voices.splice(index, 1);
        try {
            voice.out?.disconnect();
        } catch {
            // already disconnected
        }
    }

    dispose() {
        this.voices.length = 0;
        if (this.ambient) this.ambient.oscillator.stop();
        this.ambient = null;
        this.context?.close();
        this.context = null;
    }
}
