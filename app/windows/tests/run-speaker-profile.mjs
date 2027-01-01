import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const native = path.join(root, 'app/windows/native')
const [profile, voice, workspace, worker, session] = await Promise.all([
  readFile(path.join(native, 'SpeakerProfile.cs'), 'utf8'),
  readFile(path.join(native, 'CompanionVoice.cs'), 'utf8'),
  readFile(path.join(native, 'WorkConnections.cs'), 'utf8'),
  readFile(path.join(root, 'app/desktop/speaker/speaker-worker.ts'), 'utf8'),
  readFile(path.join(root, 'app/desktop/speaker/speaker-session.ts'), 'utf8'),
])

assert.match(profile, /CredReadW/)
assert.match(profile, /CredWriteW/)
assert.match(profile, /CredDeleteW/)
assert.match(profile, /Persist = 2/)
assert.match(profile, /SHA256\.HashData/)
assert.match(profile, /new NativeProcess\(home, "app\/desktop\/speaker\/speaker-worker\.ts"\)/)
assert.match(profile, /SamplesPerSec = 16000/)
assert.match(profile, /BufferLength = \(uint\)buffers\[i\]\.Length/)
assert.match(profile, /using System\.Linq;/)
assert.match(profile, /Task\.Run\(\(\) => RecordOnBackgroundAsync/)
assert.match(profile, /Audio capture queue overflow/)
assert.match(profile, /BufferCount = 80, QueueLimit = 79/)
assert.match(profile, /HeaderDone = 0x00000001/)
assert.match(profile, /header\.Flags &= ~HeaderDone/)
assert.match(profile, /recordInProgress = true;[\s\S]*?token = enrollmentCancellation!\.Token/)
assert.match(profile, /enrollmentId != sessionId \|\| !recordInProgress \|\| token\.IsCancellationRequested/)
assert.match(profile, /CryptographicOperations\.ZeroMemory\(segment\.Array\.AsSpan\(\)\)/)
assert.match(profile, /TryReadTemplate\(out _\);\s*if \(!oldTemplateReadable && CredentialLastError != 1168\)/)
assert.match(profile, /position is int value[\s\S]*?new \{ status, enrolled, available, code \}/)
assert.match(profile, /private Task<object> RecordAsync[\s\S]*?lock \(sync\)[\s\S]*?recordInProgress = true;[\s\S]*?return Task\.Run/)
assert.match(profile, /await worker!\.EnsureAsync\("enroll"[\s\S]*?token\.ThrowIfCancellationRequested\(\);[\s\S]*?capture\.Start\(\)/)
assert.match(profile, /using \(var capture = new WaveInput\(\)\)[\s\S]*?\n            }\n            token\.ThrowIfCancellationRequested\(\);\n            byte\[\] data = pcm\.ToArray\(\);[\s\S]*?worker\.SendAsync/)
assert.match(profile, /ActiveCallInvalidated\?\.Invoke\(\)/)
assert.match(profile, /private async Task VerifyLoopAsync[\s\S]*?SpeakerWorker\? worker = null;\s*try\s*\{\s*worker = new SpeakerWorker\(home\)/)
assert.match(profile, /catch \(OperationCanceledException\) when \(token\.IsCancellationRequested\)/)
assert.match(profile, /CancelAfter\(TimeSpan\.FromSeconds\(30\)\)[\s\S]*?WriteLineAsync\(line\.AsMemory\(\), timeout\.Token\)[\s\S]*?FlushAsync\(timeout\.Token\)[\s\S]*?ReadBoundedLineAsync\(child\.Process\.StandardOutput, timeout\.Token\)/)
assert.match(profile, /public bool TryStartUnprotectedCall\(\)[\s\S]*?lock \(sync\)[\s\S]*?TryReadTemplate\(out _\)[\s\S]*?CredentialLastError != 1168/)
assert.match(profile, /state is "reject" or "uncertain".*prefix\.Clear\(\)/)
assert.match(profile, /if \(!IsCallCurrent\(callId, token\)\) return;\s*string part = await transcribe/)
assert.match(profile, /if \(state == "part"\) continue;\s*if \(!IsCallCurrent\(callId, token\)\) return;\s*if \(!incomplete\) post\(callId, prefix\.ToString\(\)\)/)
assert.match(voice, /TranscribeVerifiedAsync[\s\S]*?engine\.SpeechRecognized[\s\S]*?engine\.RecognizeAsync\(RecognizeMode.Multiple\)/)
assert.match(workspace, /action == "speakerProfile"/)
assert.match(workspace, /CanPromptSettings && \(IsActive \|\| overlayMode\) && Window\.GetWindow\(this\)\?\.IsActive == true && voiceEnabled/)
assert.match(voice, /speakerProtected = true/)
assert.match(voice, /speakerProtected = false/)
assert.match(voice, /speakerVerified = true/)
assert.match(voice, /SetInputToAudioStream/)
assert.match(worker, /item\.op === 'chunk'/)
assert.match(session, /status: 'match'/)
assert.doesNotMatch(profile, /File\.Write(AllText|AllBytes)|FileStream\([^\n]*FileMode\.Create/)

// Synthetic binary round trips exercise the fixed Credential Manager payload layout.
const MODEL = 'ecapa-700b63064ee98981'
const DIMENSIONS = 192
function encode(model, embedding) {
  const name = Buffer.from(model, 'utf8')
  if (!name.length || name.length > 128 || embedding.length !== DIMENSIONS || !embedding.some(x => x !== 0) || embedding.some(x => !Number.isFinite(x))) throw new Error('invalid')
  const bytes = Buffer.alloc(2 + name.length + DIMENSIONS * 8)
  bytes.writeUInt16LE(name.length, 0)
  name.copy(bytes, 2)
  embedding.forEach((value, i) => bytes.writeDoubleLE(value, 2 + name.length + i * 8))
  return bytes
}
function decode(bytes) {
  const nameLength = bytes.readUInt16LE(0)
  assert.ok(nameLength > 0 && nameLength <= 128)
  assert.equal(bytes.length, 2 + nameLength + DIMENSIONS * 8)
  const model = bytes.subarray(2, 2 + nameLength).toString('utf8')
  const embedding = Array.from({ length: DIMENSIONS }, (_, i) => bytes.readDoubleLE(2 + nameLength + i * 8))
  if (model !== MODEL || embedding.some(x => !Number.isFinite(x)) || !embedding.some(x => x !== 0)) throw new Error('invalid')
  return { modelId: model, embedding }
}

let seed = 0x5eed1234
function random() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return (seed / 0x1_0000_0000) * 2 - 1
}
for (let sample = 0; sample < 500; sample++) {
  const vector = Array.from({ length: DIMENSIONS }, random)
  const restored = decode(encode(MODEL, vector))
  assert.deepEqual(restored.embedding, vector)
}
assert.throws(() => encode(MODEL, Array(DIMENSIONS).fill(0)))
assert.throws(() => encode(MODEL, [...Array(DIMENSIONS - 1).fill(0), Number.NaN]))
assert.throws(() => decode(Buffer.alloc(100)))

console.log('speaker profile native contract and synthetic credential payload properties passed')
