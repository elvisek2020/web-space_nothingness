// [C] Noise radii (m) and loudness (0..1) for NoiseBus sources, table 05 §4.3 =
// doc 03 §7.3. Gunshot radii stay in WEAPONS.*.soundRadius (pulse 14, shotgun 28,
// flamethrower 10). The AI hears these samples along the navigation graph
// (ai/hearing.js); AI_SIGNALS are the internal enemy-to-enemy signals.
export const NOISE = Object.freeze({
    gunshotLoudness: Object.freeze({ pulse: 0.6, shotgun: 1.0, flamethrower: 0.4 }),
    flamethrowerMinInterval: 0.3,
    footstepRadius: 4.5,
    footstepLoudness: 0.15,
    footstepDistance: 1.8,
    // Proposed by doc 03 (open question 1) if the player stream adds walk / crouch.
    footstepDistanceWalk: 2.5,
    footstepDistanceCrouch: 1.2,
    impactRadius: 6,
    impactLoudness: 0.25,
    impactMinInterval: 0.2,
    explosionRadius: 32,
    explosionLoudness: 1.0,
    turretRadius: 16,
    turretLoudness: 0.7,
    airlockRadius: 40,
    airlockLoudness: 1.0,
    selfDestructRadius: 999,
    selfDestructLoudness: 1.0,
    doorRadius: 8,
    doorLoudness: 0.3,
    creatureRadius: 18,
    creatureLoudness: 0.5,
});

/**
 * Internal enemy-to-enemy signals (AiSignals, doc 03 7.3). Loudness is not in
 * the doc table; these values are a C0 choice used for the hearing gain.
 */
export const AI_SIGNALS = Object.freeze({
    pack_call: Object.freeze({ radius: 25, loudness: 0.8, cooldown: 1 }),
    shriek_alarm: Object.freeze({ radius: 40, woundedRadius: 20, loudness: 1.0, cooldown: 12 }),
    death: Object.freeze({ radius: 18, loudness: 0.5 }),
    vent_bang: Object.freeze({ radius: 10, loudness: 0.6 }),
    ram_impact: Object.freeze({ radius: 20, loudness: 0.8 }),
});

export const AI_SIGNAL_KINDS = Object.freeze(Object.keys(AI_SIGNALS));
