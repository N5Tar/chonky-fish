import assert from 'node:assert/strict';
import {
  frameCount,
  hasEnoughVoice,
  MAX_UTTERANCE_SAMPLES,
  MIN_VOICED_SAMPLES,
  SILERO_FRAME_SAMPLES,
  validatePcm,
  voicedSamplesForFrame,
} from '../algorithms/voice-activity.ts';
import { createSpeakerInference } from '../../../voice/speaker-inference.ts';

assert.equal(frameCount(1), 1);
assert.equal(frameCount(SILERO_FRAME_SAMPLES), 1);
assert.equal(frameCount(SILERO_FRAME_SAMPLES + 1), 2);
assert.equal(frameCount(MAX_UTTERANCE_SAMPLES), Math.ceil(MAX_UTTERANCE_SAMPLES / SILERO_FRAME_SAMPLES));
assert.equal(voicedSamplesForFrame(0.499999, 512), 0);
assert.equal(voicedSamplesForFrame(0.5, 512), 512);
assert.equal(voicedSamplesForFrame(Number.NaN, 512), 0);
assert.equal(hasEnoughVoice(MIN_VOICED_SAMPLES - 1), false);
assert.equal(hasEnoughVoice(MIN_VOICED_SAMPLES), true);

let seed = 0x13579bdf;
function random() {
  seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
  return (seed >>> 0) / 0x1_0000_0000;
}
for (let sampleCount = 1; sampleCount <= 257; sampleCount++) {
  const samples = Float32Array.from({ length: sampleCount }, () => (random() * 1.98) - 0.99);
  const checked = validatePcm(samples);
  assert.equal(checked.samples, samples);
  const clippedCount = samples.filter((value) => Math.abs(value) >= 0.999).length;
  assert.equal(checked.clippedRatio, clippedCount / sampleCount);
  assert.equal(frameCount(sampleCount), Math.ceil(sampleCount / SILERO_FRAME_SAMPLES));
}
assert.equal(validatePcm(new Float32Array([0, 0.999, -0.999, 1])).clippedRatio, 0.75);
for (const invalid of [new Float32Array(), new Float32Array([Number.NaN]), new Float32Array([Infinity]), new Float32Array([1.001]), new Float32Array([-1.001])]) {
  assert.throws(() => validatePcm(invalid));
}
assert.throws(() => validatePcm(new Float32Array(MAX_UTTERANCE_SAMPLES + 1)), /30 seconds/);
await assert.rejects(createSpeakerInference(new Uint8Array(0)), /length mismatch/);

console.log('speaker inference properties passed');
