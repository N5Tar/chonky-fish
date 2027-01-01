import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSpeakerModel } from '../prepare-speaker-model.mjs';
import { SPEAKER_MODEL } from '../../../app/shared/audio/speaker/model.ts';

const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'chonkyfish-speaker-installer-'));
try {
  const target = join(root, 'app/shared/audio/speaker/ecapa-any-length.onnx');
  const directory = join(root, 'app/shared/audio/speaker');
  mkdirSync(directory, { recursive: true });
  const damagedSource = join(root, 'damaged.onnx');
  const oldBytes = Buffer.from('previous valid local model placeholder');
  writeFileSync(target, oldBytes);
  writeFileSync(damagedSource, Buffer.from('damaged model'));
  assert.throws(() => installSpeakerModel(join(root, 'missing.onnx'), root), /ENOENT/);
  assert.deepEqual(readFileSync(target), oldBytes, 'missing source must not replace the previous target');
  assert.throws(() => installSpeakerModel(damagedSource, root), /length mismatch/);
  assert.deepEqual(readFileSync(target), oldBytes, 'invalid source must not replace the previous target');
  truncateSync(damagedSource, SPEAKER_MODEL.bytes);
  assert.throws(() => installSpeakerModel(damagedSource, root), /SHA-256 mismatch/);
  assert.deepEqual(readFileSync(target), oldBytes, 'checksum mismatch must not replace the previous target');

  const outside = join(root, 'outside.onnx');
  writeFileSync(outside, Buffer.from('outside sentinel'));
  rmSync(target);
  symlinkSync(outside, target);
  assert.throws(() => installSpeakerModel(damagedSource, root), /destination must not be a symlink/);
  assert.deepEqual(readFileSync(outside), Buffer.from('outside sentinel'), 'symlink destination must not alter its referent');
  assert.equal(lstatSync(target).isSymbolicLink(), true);
  assert.equal(realpathSync(target), realpathSync(outside));
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('speaker model installer rejection checks passed');
