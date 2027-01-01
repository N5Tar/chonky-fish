import { syntheticSignal } from './synthetic-signal.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { createSpeakerInference } from '../../../voice/speaker-inference.ts';

const modelPath = process.argv[2];
if (!modelPath) throw new Error('Pass the verified local speaker.onnx path as the first argument');
const modelBytes = new Uint8Array(await readFile(modelPath));
modelBytes[0] ^= 1;
await assert.rejects(createSpeakerInference(modelBytes), /SHA-256 mismatch/);
modelBytes[0] ^= 1;
const inference = await createSpeakerInference(modelBytes);

const pcm = syntheticSignal(8);
const startedAt = performance.now();
const result = await inference.analyze(pcm);
const elapsedMs = performance.now() - startedAt;
assert.ok(result, 'synthetic utterance should pass local VAD');
assert.equal(result.embedding.length, 192);
assert.ok(result.embedding.every(Number.isFinite));
assert.ok(result.voicedMs >= 750 && result.voicedMs <= 8_000);
assert.equal(result.clippedRatio, 0);
const pendingSilent = inference.analyze(new Float32Array(16_000));
await new Promise((resolve) => setImmediate(resolve));
const releasing = Promise.all([inference.release(), inference.release()]);
assert.equal(await pendingSilent, null, 'silence must not reach the speaker embedding output');
await releasing;
await assert.rejects(inference.analyze(pcm), /released/);

console.log(`speaker ONNX smoke passed (synthetic signal, ${elapsedMs.toFixed(1)} ms)`);
