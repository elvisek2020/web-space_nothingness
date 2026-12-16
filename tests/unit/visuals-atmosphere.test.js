// [D] Procedural sound atmosphere (04 §15, D12): impulse responses and noise loops (pure),
// reverb classes, and the Atmosphere graph over a recording fake AudioContext (Node has
// no Web Audio): built once, only automated while playing, room cross-fade, nearest
// positional sources, footsteps from the camera bob, sector layers.
import { describe, expect, it } from "vitest";
import { ATMOSPHERE } from "../../app/static/js/config/visuals.js";
import {
    Atmosphere,
    brownNoiseData,
    impulseResponseData,
    isGratedRoom,
    reverbClassFor,
    whiteNoiseData,
} from "../../app/static/js/visuals/audio/atmosphere.js";

const RATE = 8000;

function rms(data, from, to) {
    let sum = 0;
    for (let index = from; index < to; index += 1) sum += data[index] * data[index];
    return Math.sqrt(sum / Math.max(1, to - from));
}

class FakeParam {
    constructor(value = 0) {
        this.value = value;
        this.events = [];
    }

    setValueAtTime(value, time) {
        this.events.push(["set", value, time]);
        this.value = value;
    }

    linearRampToValueAtTime(value, time) {
        this.events.push(["linear", value, time]);
        this.value = value;
    }

    exponentialRampToValueAtTime(value, time) {
        if (!(value > 0)) throw new Error("exponential ramp to a non-positive value");
        this.events.push(["exp", value, time]);
        this.value = value;
    }

    setTargetAtTime(value, time, constant) {
        this.events.push(["target", value, time, constant]);
        this.value = value;
    }

    cancelScheduledValues(time) {
        this.events.push(["cancel", time]);
    }
}

class FakeNode {
    constructor(context, type) {
        this.context = context;
        this.type = type;
        this.outputs = new Set();
        this.started = false;
        this.stopped = false;
    }

    connect(destination) {
        this.outputs.add(destination);
        return destination;
    }

    disconnect(destination) {
        if (destination) this.outputs.delete(destination);
        else this.outputs.clear();
    }

    start() {
        this.started = true;
    }

    stop() {
        this.stopped = true;
    }
}

class FakeAudioContext {
    constructor() {
        this.sampleRate = RATE;
        this.currentTime = 0;
        this.created = 0;
        this.destination = new FakeNode(this, "destination");
        this.listener = {};
    }

    _node(type, params = {}) {
        this.created += 1;
        const node = new FakeNode(this, type);
        Object.entries(params).forEach(([key, value]) => {
            node[key] = new FakeParam(value);
        });
        return node;
    }

    createGain() {
        return this._node("gain", { gain: 1 });
    }

    createBiquadFilter() {
        const node = this._node("biquad", { frequency: 350, Q: 1, gain: 0 });
        node.type = "lowpass";
        return node;
    }

    createOscillator() {
        const node = this._node("oscillator", { frequency: 440, detune: 0 });
        node.type = "sine";
        return node;
    }

    createBufferSource() {
        return this._node("buffer-source", { playbackRate: 1 });
    }

    createConvolver() {
        return this._node("convolver");
    }

    createStereoPanner() {
        return this._node("stereo-panner", { pan: 0 });
    }

    createPanner() {
        return this._node("panner", { positionX: 0, positionY: 0, positionZ: 0 });
    }

    createBuffer(channels, length, sampleRate) {
        this.created += 1;
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return {
            numberOfChannels: channels,
            length,
            sampleRate,
            getChannelData: (channel) => data[channel],
            copyToChannel: (source, channel) => data[channel].set(source),
        };
    }
}

function fakeAudio() {
    const context = new FakeAudioContext();
    const master = context.createGain();
    return { context, master, enabled: true };
}

function connected(from, to) {
    return from.outputs.has(to);
}

describe("visuals-atmosphere: impulse responses and noise loops", () => {
    it("decays by the room's rt60 and is deterministic", () => {
        const options = { ...ATMOSPHERE.reverb.hall, seed: 5 };
        const [left, right] = impulseResponseData(RATE, options);
        expect(left.length).toBe(Math.floor(options.preDelay * RATE) + Math.ceil(options.rt60 * 1.1 * RATE));
        expect(right.length).toBe(left.length);
        // Nothing before the pre-delay.
        expect(rms(left, 0, Math.floor(options.preDelay * RATE))).toBe(0);
        // −60 dB per rt60: windows 0.6 s apart differ by 6.9 · 0.6 / rt60 nepers (±3 dB).
        const start = Math.floor(options.preDelay * RATE);
        const window = Math.round(0.08 * RATE);
        const a = start + Math.round(0.2 * RATE);
        const b = a + Math.round(0.6 * RATE);
        const measured = 20 * Math.log10(rms(left, b, b + window) / rms(left, a, a + window));
        const expected = 20 * Math.log10(Math.exp((-6.9 * 0.6) / options.rt60));
        expect(Math.abs(measured - expected)).toBeLessThan(3);
        const [again] = impulseResponseData(RATE, options);
        expect(again).toEqual(left);
        expect(impulseResponseData(RATE, { ...options, seed: 6 })[0]).not.toEqual(left);
        // Stereo width: the channels are decorrelated.
        let dot = 0;
        for (let index = 0; index < left.length; index += 1) dot += left[index] * right[index];
        const correlation = dot / (rms(left, 0, left.length) * rms(right, 0, right.length) * left.length);
        expect(Math.abs(correlation)).toBeLessThan(0.5);
    });

    it("adds early reflections only for corridors and darkens the tail", () => {
        const corridor = impulseResponseData(RATE, { ...ATMOSPHERE.reverb.corridor, seed: 3 })[0];
        const plain = impulseResponseData(RATE, { ...ATMOSPHERE.reverb.corridor, early: false, seed: 3 })[0];
        const start = Math.floor(ATMOSPHERE.reverb.corridor.preDelay * RATE);
        const first = start + Math.floor(ATMOSPHERE.earlyReflections[0] * RATE);
        expect(corridor[first] - plain[first]).toBeCloseTo(0.9, 5);
        expect(corridor.slice(start + Math.round(0.03 * RATE))).toEqual(plain.slice(start + Math.round(0.03 * RATE)));
        // Damping grows with time: sample-to-sample differences shrink relative to the level.
        const roughness = (from, to) => {
            let diff = 0;
            for (let index = from + 1; index < to; index += 1) diff += Math.abs(plain[index] - plain[index - 1]);
            return diff / (to - from) / rms(plain, from, to);
        };
        const n = plain.length;
        expect(roughness(Math.round(n * 0.7), n)).toBeLessThan(roughness(start, start + Math.round(n * 0.2)));
    });

    it("loops noise without a seam", () => {
        const brown = brownNoiseData(RATE, 1, 9);
        expect(brown.length).toBe(RATE);
        expect(Math.max(...brown.map(Math.abs))).toBeCloseTo(0.9, 5);
        // The step across the loop point is no larger than typical steps inside.
        let steps = 0;
        for (let index = 1; index < brown.length; index += 1) steps += Math.abs(brown[index] - brown[index - 1]);
        const typical = steps / (brown.length - 1);
        expect(Math.abs(brown[0] - brown[brown.length - 1])).toBeLessThan(typical * 6);
        // Brown noise is low-frequency heavy: much smoother than white noise.
        const white = whiteNoiseData(RATE, 1, 9);
        let whiteSteps = 0;
        for (let index = 1; index < white.length; index += 1) whiteSteps += Math.abs(white[index] - white[index - 1]);
        expect(typical).toBeLessThan((whiteSteps / (white.length - 1)) * 0.2);
        expect(brownNoiseData(RATE, 1, 9)).toEqual(brown);
    });

    it("maps room kinds to the four reverb classes", () => {
        expect(reverbClassFor("lab")).toBe("small");
        expect(reverbClassFor("airlock")).toBe("small");
        expect(reverbClassFor("corridor")).toBe("corridor");
        expect(reverbClassFor("junction")).toBe("corridor");
        expect(reverbClassFor("storage")).toBe("hall");
        expect(reverbClassFor("cupola")).toBe("hall");
        expect(reverbClassFor("hangar")).toBe("huge");
        expect(reverbClassFor("reactor")).toBe("huge");
        expect(reverbClassFor("unknown")).toBe("hall");
        expect(reverbClassFor(undefined)).toBe("hall");
        expect(isGratedRoom({ kind: "corridor" })).toBe(true);
        expect(isGratedRoom({ kind: "hall", zone: "shaft" })).toBe(true);
        expect(isGratedRoom({ kind: "lab" })).toBe(false);
        expect(isGratedRoom(null)).toBe(false);
    });
});

function stationLevel(themeKey = "dock") {
    return {
        world: {
            startRoomId: "start",
            rooms: [
                { id: "start", kind: "start" },
                { id: "c1", kind: "corridor", zone: "corridor" },
                { id: "hangar", kind: "hangar" },
            ],
        },
        lighting: {
            theme: { key: themeKey },
            anchors: [
                { id: "a1", x: 2, y: 3, z: 0, intensity: 8, flicker: "faulty", phase: 0.2, powerScale: 1, fixture: "strip" },
                { id: "a2", x: 30, y: 3, z: 0, intensity: 8, flicker: "faulty", phase: 0.4, powerScale: 1, fixture: "strip" },
                { id: "a3", x: 3, y: 1, z: 2, intensity: 1, flicker: "none", phase: 0, fixture: "console" },
                { id: "a4", x: 1, y: 3, z: 1, intensity: 0, dead: true, flicker: "none", fixture: "strip" },
            ],
            dressing: null,
        },
    };
}

function fakeEmitters(list) {
    return {
        count: list.length,
        kind: Uint8Array.from(list.map((item) => (item.kind === "sparks" ? 1 : 0))),
        position: Float32Array.from(list.flatMap((item) => [item.x, item.y, item.z])),
    };
}

describe("visuals-atmosphere: Atmosphere graph", () => {
    it("stays idle without an audio context and starts once there is one", () => {
        const audio = { context: null, master: null, enabled: true };
        const atmosphere = new Atmosphere(audio);
        expect(atmosphere.start()).toBe(false);
        atmosphere.beginLevel(stationLevel());
        atmosphere.update(0.016, 0, { x: 0, z: 0 });
        expect(atmosphere.getStats()).toMatchObject({ started: false, candidates: 3 }); // 2 buzzing tubes, 1 console
        const live = fakeAudio();
        audio.context = live.context;
        audio.master = live.master;
        expect(atmosphere.start()).toBe(true);
        expect(atmosphere.start()).toBe(true);
        expect(atmosphere.stats.starts).toBe(1);
        expect(connected(atmosphere.bus, audio.master)).toBe(true);
        // Every source runs from the start; the starting room is the start room (small).
        expect(atmosphere.reverbClass).toBe("small");
        expect(connected(atmosphere.reverb.input, atmosphere.reverb.classes.small.convolver)).toBe(true);
        expect(connected(atmosphere.reverb.input, atmosphere.reverb.classes.hall.convolver)).toBe(false);
        atmosphere.dispose();
        expect(atmosphere.started).toBe(false);
    });

    it("creates no node while playing: rooms, sources, steps and creaks are automation only", () => {
        const audio = fakeAudio();
        const cameraFX = { bobPhase: 0, bobAmplitude: 0 };
        const atmosphere = new Atmosphere(audio, { cameraFX: () => cameraFX, seed: 3 });
        atmosphere.beginLevel(stationLevel("reactor"), {
            emitters: fakeEmitters([{ kind: "steam", x: -2, y: 2, z: 0 }, { kind: "sparks", x: 0, y: 2, z: -3 }]),
        });
        atmosphere.start();
        const created = audio.context.created;
        let t = 0;
        for (let frame = 0; frame < 2400; frame += 1) {
            t += 1 / 60;
            audio.context.currentTime = t;
            cameraFX.bobPhase += 0.12;
            cameraFX.bobAmplitude = 0.8;
            if (frame === 600) atmosphere.onRoomEntered({ roomId: "c1" });
            if (frame === 1200) atmosphere.onRoomEntered({ roomId: "hangar" });
            atmosphere.update(1 / 60, t, { x: 0, z: 0 });
        }
        expect(audio.context.created).toBe(created);
        const stats = atmosphere.getStats();
        expect(stats.creaks).toBeGreaterThanOrEqual(1);
        expect(stats.steps).toBeGreaterThan(50);
        expect(stats.grateSteps).toBeGreaterThan(0); // the corridor has a grated floor
        expect(stats.grateSteps).toBeLessThan(stats.steps);
        expect(stats.reverbChanges).toBe(3); // hall → start room (small) → corridor → hangar
        expect(stats.reverb).toBe("huge");
        // Faded-out classes release their convolver input after the cross-fade.
        expect(connected(atmosphere.reverb.input, atmosphere.reverb.classes.huge.convolver)).toBe(true);
        expect(connected(atmosphere.reverb.input, atmosphere.reverb.classes.corridor.convolver)).toBe(false);
        expect(connected(atmosphere.reverb.input, atmosphere.reverb.classes.small.convolver)).toBe(false);
        // Reactor sector: the 32 Hz hum layer is on, wind and drips are off.
        expect(stats.sectorLayer).toBe("hum");
        expect(atmosphere.layers.hum.gain.gain.value).toBeGreaterThan(0);
        expect(atmosphere.layers.wind.gain.gain.value).toBe(0);
        atmosphere.dispose();
    });

    it("gives the positional slots to the nearest sources within range", () => {
        const audio = fakeAudio();
        const atmosphere = new Atmosphere(audio, { seed: 4 });
        const emitters = Array.from({ length: 10 }, (_, index) => ({ kind: index % 2 ? "sparks" : "steam", x: index + 1, y: 2, z: 0 }));
        atmosphere.beginLevel(stationLevel(), { emitters: fakeEmitters(emitters) });
        atmosphere.start();
        audio.context.currentTime = 0.1;
        atmosphere.update(0.1, 0.1, { x: 0, z: 0 });
        const stats = atmosphere.getStats();
        expect(stats.candidates).toBe(13); // 1 buzz in range + 1 far, 1 console, 10 emitters
        expect(stats.candidateKinds).toEqual({ buzz: 2, steam: 5, sparks: 5, terminal: 1 });
        expect(stats.activeSlots).toBe(ATMOSPHERE.positional.slots);
        // The far buzzing tube (30 m) never gets a slot; the six nearest do.
        const distances = atmosphere.slots.map((slot) => {
            const x = atmosphere._position[slot.candidate * 3];
            const z = atmosphere._position[slot.candidate * 3 + 2];
            return Math.hypot(x, z);
        }).sort((a, b) => a - b);
        expect(distances[distances.length - 1]).toBeLessThanOrEqual(4.5);
        // Walking away frees the slots (fade out), coming back reassigns them.
        audio.context.currentTime = 1;
        atmosphere.update(0.6, 1, { x: 100, z: 100 });
        expect(atmosphere.getStats().activeSlots).toBe(0);
        atmosphere.update(0.6, 1.6, { x: 0, z: 0 });
        expect(atmosphere.getStats().activeSlots).toBe(ATMOSPHERE.positional.slots);
        // A buzzing slot follows the anchor's flicker (dead anchors are silent).
        atmosphere.endLevel();
        expect(atmosphere.getStats()).toMatchObject({ candidates: 0, activeSlots: 0 });
        atmosphere.dispose();
    });

    it("plays drips in the greenhouse and wind in the hangar; steps need walking", () => {
        const audio = fakeAudio();
        const cameraFX = { bobPhase: 0, bobAmplitude: 0.1 };
        const atmosphere = new Atmosphere(audio, { cameraFX: () => cameraFX, seed: 8 });
        atmosphere.start();
        atmosphere.beginLevel(stationLevel("greenhouse"));
        let t = 0;
        for (let frame = 0; frame < 600; frame += 1) {
            t += 1 / 60;
            audio.context.currentTime = t;
            cameraFX.bobPhase += 0.2; // phase advances, but the amplitude says standing
            atmosphere.update(1 / 60, t, { x: 0, z: 0 });
        }
        expect(atmosphere.getStats().drips).toBeGreaterThan(3);
        expect(atmosphere.getStats().steps).toBe(0);
        atmosphere.beginLevel(stationLevel("hangar"));
        expect(atmosphere.getStats().sectorLayer).toBe("wind");
        expect(atmosphere.layers.wind.gain.gain.value).toBeCloseTo(ATMOSPHERE.sector.hangar.gain, 6);
        expect(atmosphere.layers.hum.gain.gain.value).toBe(0);
        // A disabled GameAudio silences the bus; a new context rebuilds the graph.
        audio.enabled = false;
        atmosphere.update(1 / 60, t, null);
        expect(atmosphere.bus.gain.value).toBe(0);
        const next = fakeAudio();
        audio.context = next.context;
        audio.master = next.master;
        atmosphere.update(1 / 60, t, null);
        expect(atmosphere.started).toBe(false);
        expect(atmosphere.start()).toBe(true);
        expect(atmosphere.stats.starts).toBe(2);
        atmosphere.dispose();
    });
});
