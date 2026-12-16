// [D] Procedural sound atmosphere of the v7 look (04 §15, D12): reverb by room class,
// a bed of ventilation noise, mains hum and distant creaks, a sector layer (reactor hum,
// greenhouse drips, hangar wind), positional loops of the nearest sources (flickering
// tubes, steam leaks, sparking boxes, terminals) and footsteps from CameraFX's bob.
//
// No assets: impulse responses and noise loops are generated here (impulseResponseData,
// brownNoiseData and whiteNoiseData are pure and unit tested). The graph is built once in
// start() and only automated afterwards (AudioParam events, connect/disconnect of one
// convolver input on a room change): no node is created while playing.
//
// Routing: own bus into GameAudio.master, so volume, mute (master gain) and pause
// (context.suspend) work unchanged. One-shot sounds of audio.js (C) get the reverb only
// with a send in GameAudio (request R-C3: GameAudio.sfxSend → atmosphere.reverbInput).
// No `three`, no DOM: imports pure modules only (Vitest drives it with a fake AudioContext).
import { ATMOSPHERE } from "../../config/visuals.js";
import { runWorld } from "../dressing/kit-library.js";
import { flickerFactor } from "../flicker.js";
import { mulberry32 } from "../textures/noise.js";

export const REVERB_CLASS_NAMES = Object.freeze(["small", "corridor", "hall", "huge"]);

const KIND_CLASS = new Map();
for (const name of REVERB_CLASS_NAMES) {
    for (const kind of ATMOSPHERE.reverbKinds[name] ?? []) KIND_CLASS.set(kind, name);
}

/** Reverb class of a Room.kind (04 §15); unknown kinds are halls. */
export function reverbClassFor(kind) {
    return KIND_CLASS.get(kind) ?? "hall";
}

/** True for zones with grated floors (B: corridors and shafts, see dressing gratePit). */
export function isGratedRoom(room) {
    if (!room) return false;
    const zone = room.zone ?? (room.kind === "corridor" ? "corridor" : room.kind === "shaft" ? "shaft" : "room");
    return zone === "corridor" || zone === "shaft";
}

/**
 * Stereo impulse response (04 §15): decorrelated noise × exp(−6.9 t / rt60) (−60 dB at
 * rt60), a one-pole low-pass whose damping grows with time (variance compensated, so the
 * broadband envelope keeps the rt60) and, for corridors, 6 early reflections at 7–23 ms.
 * @param {number} sampleRate
 * @param {{ rt60: number, preDelay?: number, damping?: number, width?: number, early?: boolean, seed?: number }} options
 * @returns {[Float32Array, Float32Array]}
 */
export function impulseResponseData(sampleRate, { rt60, preDelay = 0, damping = 0.4, width = 0.8, early = false, seed = 1 } = {}) {
    const decay = Math.max(0.05, Number(rt60) || 0.05);
    const start = Math.max(0, Math.floor(preDelay * sampleRate));
    const length = start + Math.ceil(decay * 1.1 * sampleRate);
    const left = new Float32Array(length);
    const right = new Float32Array(length);
    const random = mulberry32(seed >>> 0);
    const mix = Math.min(1, Math.max(0, width));
    let lowL = 0;
    let lowR = 0;
    for (let index = start; index < length; index += 1) {
        const t = (index - start) / sampleRate;
        const a = random() * 2 - 1;
        const b = random() * 2 - 1;
        const alpha = Math.min(0.92, damping * (0.2 + t / decay));
        // y = (1 − α) x + α y₋₁ has variance (1 − α)/(1 + α) of the input's: compensate.
        const compensation = Math.sqrt((1 + alpha) / (1 - alpha));
        lowL = (1 - alpha) * a + alpha * lowL;
        lowR = (1 - alpha) * (mix * b + (1 - mix) * a) + alpha * lowR;
        const envelope = Math.exp((-6.9 * t) / decay) * compensation;
        left[index] = lowL * envelope;
        right[index] = lowR * envelope;
    }
    if (early) {
        ATMOSPHERE.earlyReflections.forEach((delay, k) => {
            const index = start + Math.floor(delay * sampleRate);
            if (index >= length) return;
            const gain = 0.9 * Math.pow(0.8, k);
            const [near, far] = k % 2 === 0 ? [left, right] : [right, left];
            near[index] += gain;
            far[index] += gain * 0.5;
        });
    }
    return [left, right];
}

/** AudioBuffer of impulseResponseData (needs an AudioContext). */
export function generateImpulseResponse(context, options) {
    const [left, right] = impulseResponseData(context.sampleRate, options);
    const buffer = context.createBuffer(2, left.length, context.sampleRate);
    copyChannel(buffer, left, 0);
    copyChannel(buffer, right, 1);
    return buffer;
}

function copyChannel(buffer, data, channel) {
    if (typeof buffer.copyToChannel === "function") buffer.copyToChannel(data, channel);
    else buffer.getChannelData(channel).set(data);
}

function seamless(raw, length, fade) {
    const out = new Float32Array(length);
    for (let index = 0; index < length; index += 1) out[index] = raw[index];
    // Cross-fade the overshoot into the head: out[length − 1] → out[0] continues raw[length − 1] → raw[length].
    for (let index = 0; index < fade; index += 1) {
        const w = index / fade;
        out[index] = raw[index] * w + raw[length + index] * (1 - w);
    }
    let peak = 0;
    for (let index = 0; index < length; index += 1) peak = Math.max(peak, Math.abs(out[index]));
    if (peak > 0) for (let index = 0; index < length; index += 1) out[index] *= 0.9 / peak;
    return out;
}

/** Loopable brown noise (leaky integrator of white noise), peak 0.9. */
export function brownNoiseData(sampleRate, seconds = 4, seed = 7) {
    const length = Math.max(2, Math.round(seconds * sampleRate));
    const fade = Math.max(1, Math.min(length >> 2, Math.round(0.05 * sampleRate)));
    const random = mulberry32(seed >>> 0);
    const raw = new Float32Array(length + fade);
    let value = 0;
    for (let index = 0; index < raw.length; index += 1) {
        value = (value + 0.02 * (random() * 2 - 1)) / 1.02;
        raw[index] = value;
    }
    return seamless(raw, length, fade);
}

/** Loopable white noise, peak 0.9. */
export function whiteNoiseData(sampleRate, seconds = 2, seed = 11) {
    const length = Math.max(2, Math.round(seconds * sampleRate));
    const fade = Math.max(1, Math.min(length >> 2, Math.round(0.01 * sampleRate)));
    const random = mulberry32(seed >>> 0);
    const raw = new Float32Array(length + fade);
    for (let index = 0; index < raw.length; index += 1) raw[index] = random() * 2 - 1;
    return seamless(raw, length, fade);
}

const SLOT_KINDS = Object.freeze(["buzz", "steam", "sparks", "terminal"]);
const KIND_INDEX = Object.freeze({ buzz: 0, steam: 1, sparks: 2, terminal: 3 });
const MAX_CANDIDATES = 512;
const SILENT = 0.0001;

function setParam(param, value, time) {
    if (!param) return;
    if (typeof param.setValueAtTime === "function") param.setValueAtTime(value, time);
    else param.value = value;
}

function target(param, value, time, constant) {
    if (!param) return;
    if (typeof param.setTargetAtTime === "function") param.setTargetAtTime(value, time, constant);
    else param.value = value;
}

function setPosition(panner, x, y, z, time) {
    if (panner.positionX) {
        setParam(panner.positionX, x, time);
        setParam(panner.positionY, y, time);
        setParam(panner.positionZ, z, time);
    } else if (typeof panner.setPosition === "function") {
        panner.setPosition(x, y, z);
    }
}

/** Envelope of a one-shot on a gain param: 0 → peak (attack) → silent (exponential) → 0. */
function envelope(param, now, peak, attack, seconds) {
    if (typeof param.cancelScheduledValues === "function") param.cancelScheduledValues(now);
    param.setValueAtTime(0, now);
    param.linearRampToValueAtTime(peak, now + attack);
    param.exponentialRampToValueAtTime(SILENT, now + seconds);
    param.setValueAtTime(0, now + seconds + 0.005);
}

/**
 * Session atmosphere (one per GameAudio context). Construct any time; start() builds the
 * graph once the context exists (after GameAudio.unlock, production only).
 */
export class Atmosphere {
    /**
     * @param {object} audio GameAudio ({ context, master, enabled })
     * @param {{ config?: object, seed?: number, cameraFX?: () => object|null }} [options]
     */
    constructor(audio, options = {}) {
        this.audio = audio;
        this.config = options.config ?? ATMOSPHERE;
        this.cameraFX = options.cameraFX ?? (() => null);
        this.random = mulberry32((options.seed ?? 0x5eed) >>> 0);
        this.started = false;
        this._context = null;
        this._nodes = [];
        this._sources = [];
        this.reverbClass = "hall";
        this.onGrate = false;
        this.sectorLayer = null;
        this._rooms = new Map();
        // Positional candidates (typed, no allocation per frame).
        this.candidateCount = 0;
        this._kind = new Uint8Array(MAX_CANDIDATES);
        this._position = new Float32Array(MAX_CANDIDATES * 3);
        this._phase = new Float32Array(MAX_CANDIDATES);
        this._flicker = new Array(MAX_CANDIDATES).fill("none");
        this._anchor = new Array(MAX_CANDIDATES).fill(null);
        this._selected = new Int32Array(this.config.positional.slots);
        this._selectedDistance = new Float32Array(this.config.positional.slots);
        this._reselect = 0;
        this._creakTimer = 0;
        this._dripTimer = 0;
        this._stepIndex = NaN;
        this._stepVoice = 0;
        this._pendingDisconnect = null;
        this._busEnabled = true;
        this.stats = { starts: 0, steps: 0, grateSteps: 0, creaks: 0, drips: 0, reverbChanges: 0, reassignments: 0 };
    }

    /** Reverb input for one-shot sounds of audio.js (R-C3); null before start(). */
    get reverbInput() {
        return this.started ? this.reverb.input : null;
    }

    _node(node) {
        this._nodes.push(node);
        return node;
    }

    _gain(value) {
        const node = this._node(this._context.createGain());
        node.gain.value = value;
        return node;
    }

    _filter(type, frequency, q = 1) {
        const node = this._node(this._context.createBiquadFilter());
        node.type = type;
        node.frequency.value = frequency;
        node.Q.value = q;
        return node;
    }

    _oscillator(type, frequency) {
        const node = this._node(this._context.createOscillator());
        node.type = type;
        node.frequency.value = frequency;
        this._sources.push(node);
        return node;
    }

    _loop(buffer, offset = 0) {
        const node = this._node(this._context.createBufferSource());
        node.buffer = buffer;
        node.loop = true;
        node._offset = offset;
        this._sources.push(node);
        return node;
    }

    _buffer(data) {
        const buffer = this._context.createBuffer(1, data.length, this._context.sampleRate);
        copyChannel(buffer, data, 0);
        return buffer;
    }

    /**
     * Builds and starts the graph (once per AudioContext).
     * @returns {boolean} true when running
     */
    start() {
        const context = this.audio?.context ?? null;
        if (this.started && context === this._context) return true;
        if (this.started) this._teardown();
        if (!context || !this.audio.master) return false;
        this._context = context;
        const c = this.config;
        const rate = context.sampleRate;
        const now = context.currentTime;

        this._busEnabled = this.audio.enabled !== false;
        this.bus = this._gain(this._busEnabled ? c.gain : 0);
        this.bus.connect(this.audio.master);

        // Reverb: one convolver per class, only the active one(s) get input.
        const input = this._gain(1);
        const wet = this._gain(c.reverbReturn);
        wet.connect(this.bus);
        const classes = {};
        REVERB_CLASS_NAMES.forEach((name, index) => {
            const convolver = this._node(context.createConvolver());
            convolver.normalize = true;
            convolver.buffer = generateImpulseResponse(context, { ...c.reverb[name], seed: 0x1e5 + index * 977 });
            const level = this._gain(name === this.reverbClass ? 1 : 0);
            convolver.connect(level);
            level.connect(wet);
            classes[name] = { convolver, level, connected: false };
        });
        this.reverb = { input, wet, classes };
        this._connectReverb(this.reverbClass);

        const white = this._buffer(whiteNoiseData(rate, 2, 0xa11));
        const brown = this._buffer(brownNoiseData(rate, c.vent.seconds, 0xb20));

        // Bed: ventilation, mains hum.
        const vent = this._loop(brown);
        const ventFilter = this._filter("lowpass", c.vent.lowpass, 0.7);
        const ventGain = this._gain(c.vent.gain);
        vent.connect(ventFilter);
        ventFilter.connect(ventGain);
        ventGain.connect(this.bus);
        c.hum.frequencies.forEach((frequency, index) => {
            const oscillator = this._oscillator("sine", frequency);
            const gain = this._gain(c.hum.gain * (c.hum.weights[index] ?? 0.3));
            oscillator.connect(gain);
            gain.connect(this.bus);
        });

        // Distant creaks: one automated voice, mostly into the reverb, random pan.
        const creakSource = this._loop(white, 0.37);
        const creakFilter = this._filter("bandpass", c.creak.from, c.creak.q);
        const creakGain = this._gain(0);
        const creakPan = this._node(context.createStereoPanner());
        const creakDry = this._gain(1 - c.creak.wet);
        const creakWet = this._gain(c.creak.wet);
        creakSource.connect(creakFilter);
        creakFilter.connect(creakGain);
        creakGain.connect(creakPan);
        creakPan.connect(creakDry);
        creakPan.connect(creakWet);
        creakDry.connect(this.bus);
        creakWet.connect(input);
        this.creak = { filter: creakFilter, gain: creakGain, pan: creakPan };

        // Sector layers (built once, the sector's one gets gain).
        const sector = c.sector;
        const humOsc = this._oscillator("sine", sector.reactor.frequency);
        const humGain = this._gain(0);
        const humLfo = this._oscillator("sine", sector.reactor.lfo);
        const humDepth = this._gain(0);
        humOsc.connect(humGain);
        humLfo.connect(humDepth);
        humDepth.connect(humGain.gain);
        humGain.connect(this.bus);
        const dripOsc = this._oscillator("sine", sector.greenhouse.frequency[0]);
        const dripGain = this._gain(0);
        const dripWet = this._gain(sector.greenhouse.wet);
        const dripDry = this._gain(1 - sector.greenhouse.wet);
        dripOsc.connect(dripGain);
        dripGain.connect(dripWet);
        dripGain.connect(dripDry);
        dripWet.connect(input);
        dripDry.connect(this.bus);
        const windSource = this._loop(white, 1.1);
        const windCenter = (sector.hangar.band[0] + sector.hangar.band[1]) / 2;
        const windFilter = this._filter("bandpass", windCenter, sector.hangar.q);
        const windLfo = this._oscillator("sine", sector.hangar.lfo);
        const windSweep = this._gain((sector.hangar.band[1] - sector.hangar.band[0]) / 2);
        const windGain = this._gain(0);
        windSource.connect(windFilter);
        windLfo.connect(windSweep);
        windSweep.connect(windFilter.frequency);
        windFilter.connect(windGain);
        windGain.connect(this.bus);
        this.layers = {
            hum: { gain: humGain, depth: humDepth },
            drips: { oscillator: dripOsc, gain: dripGain },
            wind: { gain: windGain },
        };

        // Positional slots: noise + oscillator → filter → amp → panner (+ reverb send).
        const p = c.positional;
        this.slots = [];
        for (let index = 0; index < p.slots; index += 1) {
            const noise = this._loop(white, (index * 0.29) % 2);
            const noiseGain = this._gain(0);
            const oscillator = this._oscillator("sawtooth", p.buzz.frequency);
            const oscGain = this._gain(0);
            const filter = this._filter("bandpass", p.buzz.band, p.buzz.q);
            const amp = this._gain(0);
            const panner = this._node(context.createPanner());
            panner.panningModel = "equalpower";
            panner.distanceModel = "inverse";
            panner.refDistance = p.refDistance;
            panner.maxDistance = p.range * 2;
            panner.rolloffFactor = p.rolloff;
            const send = this._gain(p.wet);
            noise.connect(noiseGain);
            oscillator.connect(oscGain);
            noiseGain.connect(filter);
            oscGain.connect(filter);
            filter.connect(amp);
            amp.connect(panner);
            panner.connect(this.bus);
            panner.connect(send);
            send.connect(input);
            this.slots.push({ index, noiseGain, oscillator, oscGain, filter, amp, panner, candidate: -1, kind: -1, timer: 0, blipEnd: 0, level: 0 });
        }

        // Footsteps: 2 voices, each noise band + thump + grate resonances, enveloped per step.
        const s = c.steps;
        this.stepVoices = [];
        for (let index = 0; index < s.voices; index += 1) {
            const noise = this._loop(white, 0.6 + index * 0.41);
            const band = this._filter("bandpass", s.noise.band, s.noise.q);
            const noiseGain = this._gain(0);
            noise.connect(band);
            band.connect(noiseGain);
            noiseGain.connect(this.bus);
            const thump = this._oscillator("sine", s.thump.frequency);
            const thumpGain = this._gain(0);
            thump.connect(thumpGain);
            thumpGain.connect(this.bus);
            const grateGain = this._gain(0);
            const resonators = s.grate.bands.map((frequency) => {
                const resonator = this._filter("bandpass", frequency, s.grate.q);
                noise.connect(resonator);
                resonator.connect(grateGain);
                return resonator;
            });
            grateGain.connect(this.bus);
            this.stepVoices.push({ band, noiseGain, thump, thumpGain, grateGain, resonators });
        }

        this._sources.forEach((source) => source.start(now, source._offset ?? 0));
        this._creakTimer = this._between(c.creak.interval);
        this._dripTimer = this._between(sector.greenhouse.interval);
        this.started = true;
        this.stats.starts += 1;
        this._applySectorLayer(now);
        return true;
    }

    _between([min, max]) {
        return min + (max - min) * this.random();
    }

    _connectReverb(name) {
        const entry = this.reverb?.classes[name];
        if (!entry || entry.connected) return;
        this.reverb.input.connect(entry.convolver);
        entry.connected = true;
    }

    _disconnectReverb(name) {
        const entry = this.reverb?.classes[name];
        if (!entry?.connected) return;
        try {
            this.reverb.input.disconnect(entry.convolver);
        } catch {
            // already disconnected
        }
        entry.connected = false;
    }

    /** Reverb class of the room the player entered (B: EVENTS.roomEntered { roomId }). */
    onRoomEntered(payload) {
        const room = this._rooms.get(payload?.roomId) ?? null;
        this.onGrate = isGratedRoom(room);
        this.setReverbClass(reverbClassFor(room?.kind));
    }

    /** Cross-fades the reverb to `name` over ATMOSPHERE.crossfadeSeconds. */
    setReverbClass(name) {
        const next = REVERB_CLASS_NAMES.includes(name) ? name : "hall";
        if (next === this.reverbClass) return false;
        const previous = this.reverbClass;
        this.reverbClass = next;
        this.stats.reverbChanges += 1;
        if (!this.started) return true;
        const now = this._context.currentTime;
        const constant = this.config.crossfadeSeconds / 3;
        this._connectReverb(next);
        target(this.reverb.classes[next].level.gain, 1, now, constant);
        target(this.reverb.classes[previous].level.gain, 0, now, constant);
        // A class faded out releases its convolver input once silent (no CPU for idle tails).
        if (this._pendingDisconnect && this._pendingDisconnect.name !== next) this._disconnectReverb(this._pendingDisconnect.name);
        this._pendingDisconnect = { name: previous, at: now + this.config.crossfadeSeconds * 1.5 };
        return true;
    }

    /**
     * New sector: rooms for the reverb classes, the sector layer and the positional sources
     * (flickering anchors, steam/spark emitters, terminals of the dressing and console anchors).
     * @param {object} level LevelRuntime ({ world, lighting, config })
     * @param {{ emitters?: object }} [sources] fx.emitters (typed candidates of D9)
     */
    beginLevel(level, { emitters = null } = {}) {
        const world = level?.world ?? null;
        const lighting = level?.lighting ?? null;
        this._rooms.clear();
        for (const room of world?.rooms ?? []) this._rooms.set(room.id, room);
        const startRoom = this._rooms.get(world?.startRoomId) ?? null;
        this.onGrate = isGratedRoom(startRoom);
        this.setReverbClass(reverbClassFor(startRoom?.kind ?? "hall"));
        const key = lighting?.theme?.key ?? null;
        const layer = this.config.sector[key] ?? null;
        this.sectorLayer = layer ? layer.kind : null;
        this._collectCandidates(lighting, emitters);
        this._reselect = 0;
        this._stepIndex = NaN;
        if (this.started) this._applySectorLayer(this._context.currentTime);
    }

    /** Sector over: positional loops fade out (the bed keeps playing through the loading screen). */
    endLevel() {
        this.candidateCount = 0;
        this._anchor.fill(null);
        if (!this.started) return;
        const now = this._context.currentTime;
        for (const slot of this.slots) {
            slot.candidate = -1;
            target(slot.amp.gain, 0, now, 0.05);
        }
    }

    _addCandidate(kind, x, y, z, phase = 0, flicker = "none", anchor = null) {
        if (this.candidateCount >= MAX_CANDIDATES) return;
        const index = this.candidateCount;
        this._kind[index] = KIND_INDEX[kind];
        this._position[index * 3] = x;
        this._position[index * 3 + 1] = y;
        this._position[index * 3 + 2] = z;
        this._phase[index] = phase;
        this._flicker[index] = flicker;
        this._anchor[index] = anchor;
        this.candidateCount += 1;
    }

    _collectCandidates(lighting, emitters) {
        this.candidateCount = 0;
        for (const anchor of lighting?.anchors ?? []) {
            if (anchor.dead || !(anchor.intensity > 0)) continue;
            if (anchor.flicker === "faulty" || anchor.flicker === "strobe") {
                this._addCandidate("buzz", anchor.x, anchor.y, anchor.z, anchor.phase ?? 0, anchor.flicker, anchor);
            } else if (anchor.fixture === "console") {
                this._addCandidate("terminal", anchor.x, anchor.y, anchor.z, anchor.phase ?? 0, "none", anchor);
            }
        }
        if (emitters?.count > 0) {
            for (let index = 0; index < emitters.count; index += 1) {
                this._addCandidate(
                    emitters.kind[index] === 1 ? "sparks" : "steam",
                    emitters.position[index * 3], emitters.position[index * 3 + 1], emitters.position[index * 3 + 2],
                );
            }
        }
        const dressing = lighting?.dressing ?? null;
        const runs = dressing?.runs ?? [];
        for (const item of dressing?.plan?.items ?? []) {
            if (item.key !== "wallTerminal") continue;
            const run = runs[item.run];
            if (!run) continue;
            const [x, y, z] = runWorld(run, (item.a0 + item.a1) / 2, (item.y0 + item.y1) / 2, item.d1);
            this._addCandidate("terminal", x, y, z);
        }
        return this.candidateCount;
    }

    _applySectorLayer(now) {
        const sector = this.config.sector;
        const constant = 0.4;
        const hum = sector.reactor;
        const on = (kind) => this.sectorLayer === kind;
        target(this.layers.hum.gain.gain, on("hum") ? hum.gain * (1 - hum.depth / 2) : 0, now, constant);
        target(this.layers.hum.depth.gain, on("hum") ? (hum.gain * hum.depth) / 2 : 0, now, constant);
        target(this.layers.wind.gain.gain, on("wind") ? sector.hangar.gain : 0, now, constant);
        if (!on("drips")) target(this.layers.drips.gain.gain, 0, now, 0.05);
    }

    /**
     * Per frame (level system "atmosphere", after the camera effects).
     * @param {number} dt
     * @param {number} t   session time (s), drives the flicker of buzzing tubes
     * @param {{ x: number, z: number }|null} listener camera position (GameAudio.setListener sets the context listener)
     */
    update(dt, t, listener) {
        if (!(dt > 0)) return;
        if (this.started && this.audio?.context !== this._context) this._teardown();
        if (!this.started) return;
        const context = this._context;
        const now = context.currentTime;
        if (this._pendingDisconnect && now >= this._pendingDisconnect.at) {
            if (this._pendingDisconnect.name !== this.reverbClass) this._disconnectReverb(this._pendingDisconnect.name);
            this._pendingDisconnect = null;
        }
        const enabled = this.audio.enabled !== false;
        if (enabled !== this._busEnabled) {
            this._busEnabled = enabled;
            target(this.bus.gain, enabled ? this.config.gain : 0, now, 0.1);
        }
        this._updateCreak(dt, now);
        if (this.sectorLayer === "drips") this._updateDrips(dt, now);
        if (listener) {
            this._reselect -= dt;
            if (this._reselect <= 0) {
                this._reselect = this.config.positional.reselectSeconds;
                this._assignSlots(listener.x, listener.z, now);
            }
        }
        this._updateSlots(dt, t, now);
        this._updateSteps(now);
    }

    _updateCreak(dt, now) {
        this._creakTimer -= dt;
        if (this._creakTimer > 0) return;
        const c = this.config.creak;
        this._creakTimer = this._between(c.interval);
        const seconds = this._between(c.seconds);
        const { filter, gain, pan } = this.creak;
        filter.frequency.cancelScheduledValues?.(now);
        filter.frequency.setValueAtTime(c.from, now);
        filter.frequency.exponentialRampToValueAtTime(c.to, now + seconds);
        setParam(pan.pan, this.random() * 1.6 - 0.8, now);
        gain.gain.cancelScheduledValues?.(now);
        gain.gain.setValueAtTime(0, now);
        gain.gain.linearRampToValueAtTime(c.gain, now + seconds * 0.3);
        gain.gain.linearRampToValueAtTime(0, now + seconds);
        this.stats.creaks += 1;
    }

    _updateDrips(dt, now) {
        this._dripTimer -= dt;
        if (this._dripTimer > 0) return;
        const d = this.config.sector.greenhouse;
        this._dripTimer = this._between(d.interval);
        const frequency = this._between(d.frequency);
        const oscillator = this.layers.drips.oscillator;
        oscillator.frequency.cancelScheduledValues?.(now);
        oscillator.frequency.setValueAtTime(frequency, now);
        oscillator.frequency.exponentialRampToValueAtTime(frequency * 0.55, now + d.seconds);
        envelope(this.layers.drips.gain.gain, now, d.gain, 0.003, d.seconds);
        this.stats.drips += 1;
    }

    /** The nearest ATMOSPHERE.positional.slots candidates within range get a slot. */
    _assignSlots(x, z, now) {
        const p = this.config.positional;
        const range2 = p.range * p.range;
        const slots = this.slots.length;
        let found = 0;
        for (let index = 0; index < this.candidateCount; index += 1) {
            const dx = this._position[index * 3] - x;
            const dz = this._position[index * 3 + 2] - z;
            const distance = dx * dx + dz * dz;
            if (distance > range2) continue;
            if (found < slots) {
                this._selected[found] = index;
                this._selectedDistance[found] = distance;
                found += 1;
                continue;
            }
            let worst = 0;
            for (let k = 1; k < slots; k += 1) if (this._selectedDistance[k] > this._selectedDistance[worst]) worst = k;
            if (distance < this._selectedDistance[worst]) {
                this._selected[worst] = index;
                this._selectedDistance[worst] = distance;
            }
        }
        // Keep slots whose candidate stays selected, free the others.
        for (const slot of this.slots) {
            if (slot.candidate < 0) continue;
            let kept = false;
            for (let k = 0; k < found; k += 1) {
                if (this._selected[k] === slot.candidate) {
                    this._selected[k] = -1;
                    kept = true;
                    break;
                }
            }
            if (!kept) {
                slot.candidate = -1;
                target(slot.amp.gain, 0, now, p.fadeSeconds / 3);
            }
        }
        let free = 0;
        for (let k = 0; k < found; k += 1) {
            const candidate = this._selected[k];
            if (candidate < 0) continue;
            while (free < slots && this.slots[free].candidate >= 0) free += 1;
            if (free >= slots) break;
            this._configureSlot(this.slots[free], candidate, now);
        }
    }

    _configureSlot(slot, candidate, now) {
        const p = this.config.positional;
        const kind = this._kind[candidate];
        slot.candidate = candidate;
        slot.kind = kind;
        slot.timer = 0;
        slot.level = 0;
        this.stats.reassignments += 1;
        setPosition(slot.panner, this._position[candidate * 3], this._position[candidate * 3 + 1], this._position[candidate * 3 + 2], now);
        const noise = kind === KIND_INDEX.steam || kind === KIND_INDEX.sparks;
        setParam(slot.noiseGain.gain, noise ? 1 : 0, now);
        setParam(slot.oscGain.gain, noise ? 0 : 1, now);
        if (kind === KIND_INDEX.buzz) {
            slot.oscillator.type = "sawtooth";
            setParam(slot.oscillator.frequency, p.buzz.frequency, now);
            slot.filter.type = "bandpass";
            setParam(slot.filter.frequency, p.buzz.band, now);
            setParam(slot.filter.Q, p.buzz.q, now);
        } else if (kind === KIND_INDEX.steam) {
            slot.filter.type = "highpass";
            setParam(slot.filter.frequency, p.steam.highpass, now);
            setParam(slot.filter.Q, 0.7, now);
        } else if (kind === KIND_INDEX.sparks) {
            slot.filter.type = "bandpass";
            setParam(slot.filter.frequency, p.sparks.band, now);
            setParam(slot.filter.Q, p.sparks.q, now);
        } else {
            slot.oscillator.type = "square";
            slot.filter.type = "lowpass";
            setParam(slot.filter.frequency, p.terminal.lowpass, now);
            setParam(slot.filter.Q, 0.7, now);
        }
        setParam(slot.amp.gain, 0, now);
    }

    _updateSlots(dt, t, now) {
        const p = this.config.positional;
        for (const slot of this.slots) {
            const candidate = slot.candidate;
            if (candidate < 0) continue;
            const kind = slot.kind;
            let level = 0;
            if (kind === KIND_INDEX.buzz) {
                const anchor = this._anchor[candidate];
                const power = anchor ? (anchor.powerScale ?? 1) * (anchor.dead ? 0 : 1) : 1;
                level = p.buzz.gain * power * flickerFactor(this._flicker[candidate], t, this._phase[candidate]);
            } else if (kind === KIND_INDEX.steam) {
                const wave = 0.5 + 0.5 * Math.sin(2 * Math.PI * p.steam.lfo * t + candidate);
                level = p.steam.gain * (0.7 + 0.3 * wave);
                target(slot.filter.frequency, p.steam.highpass + p.steam.sweep * wave, now, 0.1);
            } else if (kind === KIND_INDEX.sparks) {
                // Crackle: random spikes at `rate` per second, each decaying within ~40 ms.
                if (this.random() < p.sparks.rate * dt) slot.level = 1;
                slot.level *= Math.exp(-dt / 0.04);
                level = p.sparks.gain * slot.level;
            } else {
                // Terminal chirps: short square blips at random pitches.
                slot.timer -= dt;
                if (slot.timer <= 0) {
                    slot.timer = (0.4 + this.random() * 1.2) / p.terminal.rate;
                    slot.blipEnd = slot.timer - 0.06;
                    setParam(slot.oscillator.frequency, this._between(p.terminal.chirp), now);
                    slot.level = 1;
                } else if (slot.level > 0 && slot.timer < slot.blipEnd) {
                    slot.level = 0;
                }
                level = p.terminal.gain * slot.level;
            }
            target(slot.amp.gain, level, now, kind === KIND_INDEX.buzz || kind === KIND_INDEX.sparks ? 0.008 : 0.03);
        }
    }

    /** One step per π of CameraFX's bob phase while walking (amplitude above minAmplitude). */
    _updateSteps(now) {
        const cameraFX = this.cameraFX?.() ?? null;
        if (!cameraFX) return;
        const s = this.config.steps;
        const index = Math.floor(cameraFX.bobPhase / Math.PI);
        if (!Number.isFinite(this._stepIndex)) {
            this._stepIndex = index;
            return;
        }
        if (index === this._stepIndex) return;
        this._stepIndex = index;
        if (!(cameraFX.bobAmplitude > s.minAmplitude)) return;
        const voice = this.stepVoices[this._stepVoice];
        this._stepVoice = (this._stepVoice + 1) % this.stepVoices.length;
        const detune = 1 + (this.random() * 2 - 1) * s.detune;
        setParam(voice.band.frequency, s.noise.band * detune, now);
        envelope(voice.noiseGain.gain, now, s.noise.gain, 0.003, s.noise.seconds);
        voice.thump.frequency.cancelScheduledValues?.(now);
        voice.thump.frequency.setValueAtTime(s.thump.frequency * detune * 1.3, now);
        voice.thump.frequency.exponentialRampToValueAtTime(s.thump.frequency * detune * 0.7, now + s.thump.seconds);
        envelope(voice.thumpGain.gain, now, s.thump.gain, 0.004, s.thump.seconds);
        if (this.onGrate) {
            voice.resonators.forEach((resonator, k) => setParam(resonator.frequency, s.grate.bands[k] * detune, now));
            envelope(voice.grateGain.gain, now, s.grate.gain, 0.002, s.grate.seconds);
            this.stats.grateSteps += 1;
        }
        this.stats.steps += 1;
    }

    getStats() {
        let active = 0;
        for (const slot of this.slots ?? []) if (slot.candidate >= 0) active += 1;
        const kinds = { buzz: 0, steam: 0, sparks: 0, terminal: 0 };
        for (let index = 0; index < this.candidateCount; index += 1) kinds[SLOT_KINDS[this._kind[index]]] += 1;
        return {
            started: this.started,
            reverb: this.reverbClass,
            onGrate: this.onGrate,
            sectorLayer: this.sectorLayer,
            candidates: this.candidateCount,
            candidateKinds: kinds,
            activeSlots: active,
            nodes: this._nodes.length,
            ...this.stats,
        };
    }

    _teardown() {
        for (const source of this._sources) {
            try {
                source.stop();
            } catch {
                // never started or already stopped
            }
        }
        for (const node of this._nodes) {
            try {
                node.disconnect();
            } catch {
                // already disconnected
            }
        }
        this._nodes = [];
        this._sources = [];
        this.slots = [];
        this.stepVoices = [];
        this.reverb = null;
        this._pendingDisconnect = null;
        this._context = null;
        this.started = false;
    }

    dispose() {
        this._teardown();
        this._rooms.clear();
        this.candidateCount = 0;
        this._anchor.fill(null);
    }
}
