import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { SPEAKER_MODEL } from '../../app/shared/audio/speaker/model.ts';

const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = resolve(dirname(scriptPath), '../..');
const speakerDirectory = 'app/shared/audio/speaker';
const modelPath = join(speakerDirectory, SPEAKER_MODEL.fileName);

function verifiedModel(bytes) {
  return bytes.byteLength === SPEAKER_MODEL.bytes
    && createHash('sha256').update(bytes).digest('hex') === SPEAKER_MODEL.sha256;
}

function pathInfoIfPresent(path) {
  try { return lstatSync(path); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function readSource(sourcePath) {
  const beforeOpen = lstatSync(sourcePath);
  if (beforeOpen.isSymbolicLink() || !beforeOpen.isFile()) throw new Error('Model source must be a regular, non-symlink file');
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const descriptor = openSync(sourcePath, constants.O_RDONLY | noFollow);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size !== SPEAKER_MODEL.bytes) throw new Error('Speaker model length mismatch');
    const bytes = readFileSync(descriptor);
    if (!verifiedModel(bytes)) throw new Error('Speaker model SHA-256 mismatch');
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

export function installSpeakerModel(sourcePath, root = repositoryRoot) {
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') throw new TypeError('Pass a local speaker model file path');
  const target = join(root, modelPath);
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true });
  const directoryInfo = lstatSync(directory);
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) throw new Error('Speaker model destination directory must not be a symlink');
  const oldTargetInfo = pathInfoIfPresent(target);
  if (oldTargetInfo) {
    const targetInfo = oldTargetInfo;
    if (targetInfo.isSymbolicLink()) throw new Error('Speaker model destination must not be a symlink');
    if (!targetInfo.isFile()) throw new Error('Speaker model destination must be a regular file');
    const oldBytes = readFileSync(target);
    if (verifiedModel(oldBytes)) return target;
  }
  const bytes = readSource(resolve(sourcePath));

  const temporary = join(directory, `.${SPEAKER_MODEL.fileName}.${process.pid}.${randomUUID()}.tmp`);
  let descriptor;
  try {
    descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    if (!verifiedModel(readFileSync(temporary))) throw new Error('Temporary speaker model verification failed');
    const currentTargetInfo = pathInfoIfPresent(target);
    if (currentTargetInfo?.isSymbolicLink()) throw new Error('Speaker model destination must not be a symlink');
    if (currentTargetInfo && !currentTargetInfo.isFile()) throw new Error('Speaker model destination must be a regular file');
    renameSync(temporary, target);
    return target;
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const sourcePath = process.argv[2];
  if (!sourcePath || process.argv.length > 3) {
    throw new Error('Usage: node scripts/voice/prepare-speaker-model.mjs <local-model-path>');
  }
  const installed = installSpeakerModel(sourcePath);
  process.stdout.write(`Verified ${SPEAKER_MODEL.fileName} at ${installed}\n`);
}
