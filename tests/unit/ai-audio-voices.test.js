// [C] Enemy voices (doc 03, 14; step C3): every family has the core events, voices are
// positional, the limit is 16, a more important voice steals the least important and
// farthest one, a voice in a vent goes through a 900 Hz low-pass at 0.7 × gain.
import { describe, expect, it } from "vitest";
import { ENEMY_TYPES } from "../../app/static/js/config.js";
import { ENEMY_VOICE_PROFILES, VOICE_LIMITS, VOICE_PRIORITY, voiceDuration, voiceProfile } from "../../app/static/js/ai/models/audio-profiles.js";
import { GameAudio } from "../../app/static/js/audio.js";

function param(value = 0) {
    return {
        value,
        setValueAtTime() {},
        linearRampToValueAtTime() {},
        exponentialRampToValueAtTime() {},
    };
}

function node(extra = {}) {
    return {
        connected: [],
        connect(target) {
            this.connected.push(target);
            return target;
        },
        disconnect() {
            this.connected.length = 0;
        },
        ...extra,
    };
}

/** Minimal Web Audio stand-in: records sources and filters. */
function fakeContext() {
    const context = {
        currentTime: 0,
        sampleRate: 8000,
        destination: node(),
        sources: [],
        filters: [],
        createGain: () => node({ gain: param(1) }),
        createBiquadFilter: () => {
            const filter = node({ type: "lowpass", frequency: param(350), Q: param(1) });
            context.filters.push(filter);
            return filter;
        },
        createOscillator: () => {
            const source = node({ type: "sine", frequency: param(440), stopped: false, start() {}, stop() { this.stopped = true; } });
            context.sources.push(source);
            return source;
        },
        createBufferSource: () => {
            const source = node({ buffer: null, loop: false, stopped: false, start() {}, stop() { this.stopped = true; } });
            context.sources.push(source);
            return source;
        },
        createBuffer: (channels, frames) => ({ getChannelData: () => new Float32Array(frames) }),
        createPanner: () => node({ positionX: param(), positionY: param(), positionZ: param() }),
    };
    return context;
}

function audioWithContext() {
    const audio = new GameAudio();
    audio.context = fakeContext();
    audio.master = audio.context.createGain();
    return audio;
}

describe("enemy voices", () => {
    it("every family has idle, alert, windup (or attack), attack, hurt, death and step layers", () => {
        const families = new Set(Object.values(ENEMY_TYPES).map((type) => type.family));
        families.forEach((family) => {
            ["idle", "alert", "attack", "hurt", "death"].forEach((event) => {
                const layers = voiceProfile(family, event);
                expect(layers?.length, `${family} ${event}`).toBeGreaterThan(0);
                expect(voiceDuration(layers)).toBeGreaterThan(0);
                expect(voiceDuration(layers)).toBeLessThan(2);
            });
            expect(ENEMY_VOICE_PROFILES[family], family).toBeTruthy();
        });
        // the signatures of doc 03 10.2
        expect(ENEMY_VOICE_PROFILES.shrieker.attack[0]).toMatchObject({ f0: 1800, f1: 3200, dur: 1.1 });
        expect(ENEMY_VOICE_PROFILES.dimmer.windup[0]).toMatchObject({ f0: 400, f1: 2400, dur: 1.2 });
        expect(ENEMY_VOICE_PROFILES.ram.step[0]).toMatchObject({ f0: 55, dur: 0.12 });
        expect(ENEMY_VOICE_PROFILES.swarm.idle[0]).toMatchObject({ f0: 5000, q: 3 });
        expect(VOICE_PRIORITY.windup).toBeGreaterThan(VOICE_PRIORITY.attack);
        expect(VOICE_PRIORITY.attack).toBeGreaterThan(VOICE_PRIORITY.step);
    });

    it("plays positionally, limits to 16 voices and steals the least important, farthest one", () => {
        const audio = audioWithContext();
        expect(audio.maxVoices).toBe(16);
        for (let i = 0; i < 16; i += 1) {
            expect(audio.enemyVoice("crawler", "step", { x: i, y: 0, z: 0 })).toBe(true);
        }
        expect(audio.activeVoices).toBe(16);
        // another step that is farther than all: no slot
        expect(audio.enemyVoice("crawler", "step", { x: 30, y: 0, z: 0 })).toBe(false);
        // a windup steals the farthest step (x = 15)
        const farthest = audio.voices.find((voice) => voice.distance === 15);
        expect(audio.enemyVoice("hunter", "windup", { x: 2, y: 0, z: 0 })).toBe(true);
        expect(farthest.ended).toBe(true);
        expect(farthest.sources.every((source) => source.stopped)).toBe(true);
        expect(audio.activeVoices).toBe(16);
        // beyond the hearing distance nothing plays
        expect(audio.enemyVoice("ram", "alert", { x: VOICE_LIMITS.maxDistance + 1, y: 0, z: 0 })).toBe(false);
    });

    it("a voice in a vent is muffled (900 Hz low-pass, 0.7 × gain); finished voices free their slot", () => {
        const audio = audioWithContext();
        audio.enemyVoice("eel", "vent", { x: 1, y: 0, z: 0 }, 1, true);
        const voice = audio.voices[0];
        expect(voice.out.gain.value).toBeCloseTo(VOICE_LIMITS.ventGain, 9);
        expect(audio.context.filters.some((filter) => filter.type === "lowpass" && filter.frequency.value === VOICE_LIMITS.ventLowpass)).toBe(true);
        voice.sources.forEach((source) => source.onended());
        expect(voice.ended).toBe(true);
        expect(audio.activeVoices).toBe(0);
        expect(audio.voices).toHaveLength(0);
        // no context: silent, no error
        expect(new GameAudio().enemyVoice("crawler", "idle", { x: 0, y: 0, z: 0 })).toBe(false);
    });
});
