// [C] Procedural enemy voices (doc 03, 10 and 14): per family and event a list of layers
// played by GameAudio.enemyVoice(). A layer: { src: "noise" | "tone" | "saw" | "square",
// f0, f1 (Hz; a noise layer sweeps its band-pass centre), q, dur (s), vol, pulses, gap (s),
// delay (s), filter ("bandpass" | "lowpass" | "highpass" for noise; a tone's low-pass in Hz) }.
// Events: idle, alert, windup, attack, hurt, death, step, vent. Pure data.

/** Voice priorities (doc 03, 14): windup/alert 3 > attack/death/hurt 2 > step/idle/vent 1. */
export const VOICE_PRIORITY = Object.freeze({ windup: 3, alert: 3, attack: 2, death: 2, hurt: 2, step: 1, idle: 1, vent: 1 });

/** Voice limits: max simultaneous voices, low-pass and gain of a voice inside a vent. */
export const VOICE_LIMITS = Object.freeze({ maxVoices: 16, ventLowpass: 900, ventGain: 0.7, maxDistance: 40 });

const L = (layer) => Object.freeze(layer);

export const ENEMY_VOICE_PROFILES = Object.freeze({
    crawler: Object.freeze({
        // dry clicking: 3 band-passed noise pulses at 2.8 kHz, 40 ms each
        idle: [L({ src: "noise", f0: 2800, q: 6, dur: 0.04, vol: 0.05, pulses: 3, gap: 0.07 })],
        step: [L({ src: "noise", f0: 3200, q: 4, dur: 0.018, vol: 0.025 })],
        // sharp squeal: saw 900 → 400 Hz, 0.25 s
        alert: [L({ src: "saw", f0: 900, f1: 400, dur: 0.25, vol: 0.07, filter: 3000 })],
        windup: [L({ src: "noise", f0: 2400, f1: 3600, q: 3, dur: 0.22, vol: 0.06 })],
        attack: [L({ src: "noise", f0: 2800, q: 5, dur: 0.03, vol: 0.09, pulses: 2, gap: 0.04 })],
        hurt: [L({ src: "saw", f0: 1200, f1: 700, dur: 0.12, vol: 0.06, filter: 3500 })],
        death: [L({ src: "saw", f0: 620, f1: 120, dur: 0.35, vol: 0.08, filter: 2000 }), L({ src: "noise", f0: 900, q: 2, dur: 0.3, vol: 0.05 })],
        // C4: claws scraping sheet metal in a duct (the fallback of every family without its own)
        vent: [L({ src: "noise", f0: 2200, q: 3, dur: 0.025, vol: 0.05, pulses: 5, gap: 0.08 }), L({ src: "noise", f0: 600, q: 1.5, dur: 0.12, vol: 0.03 })],
    }),
    stalker: Object.freeze({
        idle: [L({ src: "noise", f0: 2300, q: 7, dur: 0.16, vol: 0.045 }), L({ src: "noise", f0: 3200, q: 5, dur: 0.08, vol: 0.025, delay: 0.095 })],
        step: [L({ src: "noise", f0: 2600, q: 6, dur: 0.04, vol: 0.03 })],
        alert: [L({ src: "noise", f0: 1450, q: 5.5, dur: 0.42, vol: 0.12 }), L({ src: "saw", f0: 620, f1: 155, dur: 0.4, vol: 0.07 })],
        windup: [L({ src: "noise", f0: 1450, q: 5.5, dur: 0.42, vol: 0.12 }), L({ src: "saw", f0: 620, f1: 155, dur: 0.4, vol: 0.07 })],
        attack: [L({ src: "noise", f0: 1800, q: 2, dur: 0.12, vol: 0.09 })],
        hurt: [L({ src: "saw", f0: 900, f1: 500, dur: 0.15, vol: 0.06 })],
        death: [L({ src: "saw", f0: 500, f1: 90, dur: 0.5, vol: 0.09, filter: 1800 })],
    }),
    hunter: Object.freeze({
        idle: [L({ src: "noise", f0: 500, q: 0.8, dur: 0.5, vol: 0.03, filter: "lowpass" })],
        // quiet, muffled footfalls
        step: [L({ src: "noise", f0: 220, q: 1, dur: 0.035, vol: 0.03, filter: "lowpass" })],
        alert: [L({ src: "noise", f0: 400, f1: 900, q: 1.2, dur: 0.35, vol: 0.06 })],
        // hissing inhale before the pounce: low-passed noise rising over 0.4 s
        windup: [L({ src: "noise", f0: 300, f1: 600, q: 0.7, dur: 0.4, vol: 0.08, filter: "lowpass", rise: true })],
        attack: [L({ src: "noise", f0: 1600, q: 2.5, dur: 0.06, vol: 0.09, pulses: 2, gap: 0.08 })],
        hurt: [L({ src: "saw", f0: 380, f1: 200, dur: 0.18, vol: 0.06, filter: 1200 })],
        death: [L({ src: "saw", f0: 300, f1: 70, dur: 0.6, vol: 0.08, filter: 900 })],
    }),
    spitter: Object.freeze({
        // bubbling: a 90 → 60 Hz tone with a tremolo (short pulses)
        idle: [L({ src: "tone", f0: 90, f1: 60, dur: 0.08, vol: 0.06, pulses: 5, gap: 0.1, filter: 400 })],
        step: [L({ src: "noise", f0: 300, q: 1.5, dur: 0.04, vol: 0.025, filter: "lowpass" })],
        alert: [L({ src: "tone", f0: 140, f1: 70, dur: 0.3, vol: 0.06, filter: 600 })],
        windup: [L({ src: "tone", f0: 110, f1: 70, dur: 0.09, vol: 0.08, pulses: 6, gap: 0.1, filter: 500 })],
        // the wet smack of the spit
        attack: [L({ src: "noise", f0: 900, q: 2, dur: 0.07, vol: 0.1 }), L({ src: "tone", f0: 220, f1: 80, dur: 0.1, vol: 0.06 })],
        hurt: [L({ src: "tone", f0: 160, f1: 90, dur: 0.15, vol: 0.06 })],
        death: [L({ src: "noise", f0: 600, q: 1, dur: 0.45, vol: 0.08 }), L({ src: "tone", f0: 120, f1: 40, dur: 0.5, vol: 0.07 })],
    }),
    swarm: Object.freeze({
        // rustling chirps at 5 kHz (Q 3), louder with more moving members (intensity)
        idle: [L({ src: "noise", f0: 5000, q: 3, dur: 0.03, vol: 0.03, pulses: 4, gap: 0.035 })],
        step: [L({ src: "noise", f0: 5000, q: 3, dur: 0.05, vol: 0.035, pulses: 3, gap: 0.03 })],
        alert: [L({ src: "noise", f0: 4500, f1: 6000, q: 3, dur: 0.25, vol: 0.06 })],
        attack: [L({ src: "noise", f0: 5500, q: 4, dur: 0.02, vol: 0.05, pulses: 3, gap: 0.03 })],
        hurt: [L({ src: "noise", f0: 6000, q: 4, dur: 0.05, vol: 0.04 })],
        death: [L({ src: "noise", f0: 4000, f1: 1500, q: 2, dur: 0.4, vol: 0.06 })],
    }),
    shrieker: Object.freeze({
        // quiet, wet breathing at rest
        idle: [L({ src: "noise", f0: 380, q: 1.2, dur: 0.55, vol: 0.025, filter: "lowpass" })],
        // the inhale of the windup: rising low-passed noise for 1.2 s
        windup: [L({ src: "noise", f0: 300, f1: 1200, q: 0.8, dur: 1.15, vol: 0.07, filter: "lowpass", rise: true })],
        alert: [L({ src: "noise", f0: 300, f1: 1200, q: 0.8, dur: 0.6, vol: 0.05, filter: "lowpass", rise: true })],
        // the shriek: tone 1.8 → 3.2 kHz + noise around 2 kHz, 1.1 s, heard across half the sector
        attack: [L({ src: "saw", f0: 1800, f1: 3200, dur: 1.1, vol: 0.13, filter: 6000 }), L({ src: "noise", f0: 2000, q: 2, dur: 1.1, vol: 0.09 })],
        hurt: [L({ src: "saw", f0: 1400, f1: 2200, dur: 0.2, vol: 0.08, filter: 5000 })],
        death: [L({ src: "saw", f0: 1600, f1: 300, dur: 0.6, vol: 0.09, filter: 4000 })],
    }),
    ram: Object.freeze({
        // grinding plates (300 Hz, Q 2)
        idle: [L({ src: "noise", f0: 300, q: 2, dur: 0.35, vol: 0.05 })],
        // booming footfalls: a 55 Hz tone, 0.12 s per foot
        step: [L({ src: "tone", f0: 55, f1: 45, dur: 0.12, vol: 0.12, filter: 200 })],
        alert: [L({ src: "saw", f0: 140, f1: 90, dur: 0.45, vol: 0.09, filter: 600 })],
        // the snort before the charge (700 Hz, 0.3 s) and hoof scraping
        windup: [L({ src: "noise", f0: 700, q: 1.5, dur: 0.3, vol: 0.1 }), L({ src: "noise", f0: 1800, q: 3, dur: 0.08, vol: 0.06, pulses: 3, gap: 0.16, delay: 0.3 })],
        attack: [L({ src: "noise", f0: 160, q: 0.7, dur: 0.35, vol: 0.14 }), L({ src: "tone", f0: 70, f1: 40, dur: 0.3, vol: 0.1 })],
        hurt: [L({ src: "saw", f0: 120, f1: 80, dur: 0.25, vol: 0.09, filter: 500 }), L({ src: "noise", f0: 900, q: 1, dur: 0.2, vol: 0.07 })],
        death: [L({ src: "saw", f0: 110, f1: 40, dur: 0.9, vol: 0.11, filter: 400 }), L({ src: "noise", f0: 250, q: 1, dur: 0.7, vol: 0.08 })],
    }),
    eel: Object.freeze({
        // fast dry clicking (pulses of 4 kHz, 18/s)
        idle: [L({ src: "noise", f0: 4000, q: 5, dur: 0.012, vol: 0.035, pulses: 6, gap: 0.055 })],
        step: [L({ src: "noise", f0: 4000, q: 5, dur: 0.012, vol: 0.025, pulses: 2, gap: 0.055 })],
        vent: [L({ src: "noise", f0: 4000, q: 5, dur: 0.012, vol: 0.04, pulses: 9, gap: 0.055 })],
        alert: [L({ src: "noise", f0: 4000, q: 5, dur: 0.012, vol: 0.05, pulses: 12, gap: 0.05 })],
        // the rattle of the coil
        windup: [L({ src: "noise", f0: 3500, q: 4, dur: 0.015, vol: 0.06, pulses: 8, gap: 0.04 })],
        // electric crackle of the strike (6 kHz, 0.15 s)
        attack: [L({ src: "noise", f0: 6000, q: 1.5, dur: 0.15, vol: 0.09 })],
        hurt: [L({ src: "noise", f0: 5000, q: 2, dur: 0.08, vol: 0.06 })],
        death: [L({ src: "noise", f0: 6000, f1: 1500, q: 1.5, dur: 0.45, vol: 0.07 })],
    }),
    dimmer: Object.freeze({
        // low hum while feeding: 50 Hz + 100 Hz, and crackling tubes (8 kHz pulses)
        idle: [L({ src: "tone", f0: 50, dur: 0.9, vol: 0.06, filter: 300 }), L({ src: "tone", f0: 100, dur: 0.9, vol: 0.03, filter: 300 }), L({ src: "noise", f0: 8000, q: 3, dur: 0.01, vol: 0.03, pulses: 3, gap: 0.21 })],
        step: [L({ src: "noise", f0: 1800, q: 4, dur: 0.03, vol: 0.02 })],
        alert: [L({ src: "tone", f0: 300, f1: 900, dur: 0.4, vol: 0.05 })],
        // rising whine before the flash: sine 400 → 2400 Hz, 1.2 s
        windup: [L({ src: "tone", f0: 400, f1: 2400, dur: 1.2, vol: 0.08, rise: true })],
        attack: [L({ src: "noise", f0: 8000, q: 2, dur: 0.02, vol: 0.09, pulses: 4, gap: 0.03 })],
        hurt: [L({ src: "tone", f0: 700, f1: 300, dur: 0.2, vol: 0.05 })],
        death: [L({ src: "tone", f0: 900, f1: 60, dur: 0.8, vol: 0.07 }), L({ src: "noise", f0: 8000, q: 2, dur: 0.01, vol: 0.06, pulses: 6, gap: 0.08 })],
    }),
    boss: Object.freeze({
        idle: [L({ src: "noise", f0: 180, q: 2, dur: 0.6, vol: 0.06 })],
        step: [L({ src: "tone", f0: 48, f1: 38, dur: 0.14, vol: 0.12, filter: 180 })],
        alert: [L({ src: "noise", f0: 180, q: 5, dur: 0.5, vol: 0.14 }), L({ src: "saw", f0: 160, f1: 70, dur: 0.6, vol: 0.1, filter: 700 })],
        windup: [L({ src: "noise", f0: 220, f1: 420, q: 2, dur: 0.4, vol: 0.12, rise: true })],
        attack: [L({ src: "noise", f0: 260, q: 1, dur: 0.25, vol: 0.14 })],
        hurt: [L({ src: "saw", f0: 200, f1: 110, dur: 0.25, vol: 0.09, filter: 900 })],
        death: [L({ src: "noise", f0: 260, q: 2, dur: 0.75, vol: 0.2 }), L({ src: "saw", f0: 180, f1: 42, dur: 0.8, vol: 0.22 })],
    }),
});

/** Profile of (family, event); unknown families fall back to the crawler. */
export function voiceProfile(family, event) {
    return (ENEMY_VOICE_PROFILES[family] ?? ENEMY_VOICE_PROFILES.crawler)[event] ?? ENEMY_VOICE_PROFILES.crawler[event] ?? null;
}

/** Length of a voice (s): the latest end of its layers. */
export function voiceDuration(layers) {
    let end = 0;
    (layers ?? []).forEach((layer) => {
        const pulses = Math.max(1, layer.pulses ?? 1);
        end = Math.max(end, (layer.delay ?? 0) + (pulses - 1) * (layer.gap ?? 0) + layer.dur);
    });
    return end;
}
