// Deterministic synthetic, non-human, speech-shaped signal. No microphone or recording is used.
export function syntheticSignal(seconds) {
  const pcm = new Float32Array(16_000 * seconds);
  let phase = 0;
  for (let i = 0; i < pcm.length; i++) {
    const time = i / 16_000;
    const syllable = Math.max(0, Math.sin(2 * Math.PI * 2.2 * time)) ** 1.3;
    const envelope = 0.22 + 0.78 * syllable;
    const fundamental = 112 + 28 * Math.sin(2 * Math.PI * 2.2 * time);
    phase += 2 * Math.PI * fundamental / 16_000;
    let formants = 0;
    for (let harmonic = 1; harmonic <= 65; harmonic++) {
      const frequency = harmonic * fundamental;
      const vowel = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.42 * time);
      const firstFormant = 420 + 180 * vowel;
      const secondFormant = 2_300 - 800 * vowel;
      const resonance = (center, width, gain) => gain * Math.exp(-0.5 * ((frequency - center) / width) ** 2);
      const amplitude = resonance(firstFormant, 110, 1) + resonance(secondFormant, 180, 0.8)
        + resonance(2_500, 250, 0.45) + resonance(3_500, 350, 0.2);
      formants += amplitude * Math.sin(harmonic * phase) / harmonic;
    }
    pcm[i] = 0.8 * envelope * formants;
  }
  return pcm;
}
