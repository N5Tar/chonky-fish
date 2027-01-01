import assert from 'node:assert/strict'
import { SpeakerSession } from '../speaker/speaker-session.ts'
import { float32ToPcm16le, pcm16leToFloat32, speakerVerificationSliceRanges } from '../speaker/algorithms/speaker-session.ts'

const DIMENSIONS = 192
const zeroEmbedding = () => {
  const result = new Float32Array(DIMENSIONS)
  result[0] = 1
  return result
}
function fakeInference({ analyze = async samples => ({ embedding: zeroEmbedding(), voicedMs: Math.min(1_700, samples.length / 16), clippedRatio: 0.01 }) } = {}) {
  const seen = []
  let released = false
  return {
    seen,
    get released() { return released },
    analyze: async pcm => {
      seen.push(pcm.length)
      return analyze(pcm)
    },
    release: async () => { released = true },
  }
}
function pcm(milliseconds, amplitude = 0.1) {
  const output = new Float32Array(milliseconds * 16)
  output.fill(amplitude)
  return output
}
function silence(milliseconds) { return pcm(milliseconds, 0) }
async function enroll(inference) {
  const session = new SpeakerSession(inference)
  session.initialize({ mode: 'enroll' })
  assert.equal((await session.enroll(1, pcm(1_700))).status, 'next')
  assert.equal((await session.enroll(2, pcm(1_700))).status, 'next')
  const result = await session.enroll(3, pcm(1_700))
  assert.equal(result.status, 'enrolled')
  await session.close()
  return { template: result.template }
}
async function stream(session, amplitude = 0.1, voiceMs = 200, endSilenceMs = 800) {
  let result
  for (let elapsed = 0; elapsed < voiceMs; elapsed += 100) result = await session.chunk(pcm(100, amplitude))
  for (let elapsed = 0; elapsed < endSilenceMs; elapsed += 100) result = await session.chunk(silence(100))
  return result
}

const tests = []
const test = (name, run) => tests.push([name, run])

test('enrollment retains good positions and returns only the bad position', async () => {
  const inference = fakeInference({ analyze: async samples => ({
    embedding: zeroEmbedding(), voicedMs: samples[0] === 0.25 ? 800 : samples.length / 16, clippedRatio: 0.01,
  }) })
  const session = new SpeakerSession(inference)
  session.initialize({ mode: 'enroll' })
  assert.deepEqual(await session.enroll(1, pcm(1_700)), { status: 'next', position: 2 })
  assert.deepEqual(await session.enroll(2, pcm(1_700, 0.25)), { status: 'retake', positions: [2] })
  assert.deepEqual(await session.enroll(2, pcm(1_700)), { status: 'next', position: 3 })
  assert.equal((await session.enroll(3, pcm(1_700))).status, 'enrolled')
  await session.close()
  assert.equal(inference.released, true)
  assert.ok(inference.seen.every(length => length === 27_200))
})

test('enrollment rejects >8 seconds and clears rejected audio', async () => {
  const session = new SpeakerSession(fakeInference())
  session.initialize({ mode: 'enroll' })
  const tooLong = pcm(8_100)
  await assert.rejects(session.enroll(1, tooLong))
  assert.equal(tooLong.every(value => value === 0), true)
  const short = pcm(200)
  assert.deepEqual(await session.enroll(1, short), { status: 'retake', positions: [1] })
  assert.equal(short.every(value => value === 0), true)
  await session.close()
})

test('every signed PCM16 value round-trips exactly and saturation is bounded', () => {
  const source = new Uint8Array(65_536 * 2)
  const sourceView = new DataView(source.buffer)
  for (let value = -32_768; value <= 32_767; value += 1) sourceView.setInt16((value + 32_768) * 2, value, true)
  const decoded = pcm16leToFloat32(source)
  assert.ok(decoded)
  const encoded = float32ToPcm16le(decoded)
  assert.deepEqual(encoded, source)
  assert.deepEqual(float32ToPcm16le(new Float32Array([-2, -1, 0, 1, 2])), new Uint8Array([
    0, 128, 0, 128, 0, 0, 255, 127, 255, 127,
  ]))
})

test('generated long-sentence partitions cover every sample and keep every slice substantial', () => {
  for (let samples = 120_161; samples <= 240_000; samples += 719) {
    const ranges = speakerVerificationSliceRanges(samples)
    assert.ok(ranges.length >= 2)
    assert.equal(ranges[0].start, 0)
    assert.equal(ranges.at(-1).end, samples)
    for (let index = 0; index < ranges.length; index += 1) {
      const range = ranges[index]
      assert.ok(range.end - range.start >= 12_000)
      assert.ok(range.end - range.start <= 80_000)
      if (index > 0) assert.equal(ranges[index - 1].end, range.start)
    }
  }
  const ranges = speakerVerificationSliceRanges(10_100 * 16)
  assert.equal(ranges.length, 3)
  assert.ok(ranges.every(range => range.end - range.start > 50_000))
})

test('match returns only a verified completed phrase and wipes supplied chunk buffers', async () => {
  const { template } = await enroll(fakeInference())
  const inference = fakeInference()
  const session = new SpeakerSession(inference)
  session.initialize({ mode: 'verify', template, endSilenceMs: 800 })
  const voice = pcm(100)
  assert.deepEqual(await session.chunk(voice), { status: 'listening' })
  assert.equal(voice.every(value => value === 0), true)
  const result = await stream(session, 0.1, 1_000)
  assert.equal(result.status, 'match')
  if (result.status === 'match') {
    const bytes = Buffer.from(result.pcm, 'base64')
    assert.ok(bytes.length >= 2_000)
    assert.ok(bytes.length <= 40_000)
  }
  await session.close()
  assert.equal(inference.released, true)
})

test('insufficient inference yields uncertain and never a partial match', async () => {
  const { template } = await enroll(fakeInference())
  const session = new SpeakerSession(fakeInference({ analyze: async () => null }))
  session.initialize({ mode: 'verify', template, endSilenceMs: 800 })
  assert.deepEqual(await stream(session), { status: 'uncertain' })
  await session.close()
})

test('10.1-second utterance checks the tail speaker and accepts evenly split same-speaker slices', async () => {
  const enrollment = await enroll(fakeInference())
  const alienAtTail = fakeInference({ analyze: async samples => {
    const embedding = zeroEmbedding()
    if (samples.length <= 80_000 && samples.some(value => value > 0.3)) embedding.fill(0)
    if (samples.length <= 80_000 && samples.some(value => value > 0.3)) embedding[1] = 1
    return { embedding, voicedMs: Math.min(1_700, samples.length / 16), clippedRatio: 0.01 }
  } })
  const { template } = enrollment
  const session = new SpeakerSession(alienAtTail)
  session.initialize({ mode: 'verify', template, endSilenceMs: 800 })
  let result
  for (let elapsed = 0; elapsed < 10_100; elapsed += 100) result = await session.chunk(pcm(100, elapsed >= 10_000 ? 0.4 : 0.1))
  for (let elapsed = 0; elapsed < 800; elapsed += 100) result = await session.chunk(silence(100))
  assert.equal(result.status, 'reject')
  assert.equal(alienAtTail.seen.length, 4)
  await session.close()

  const sameSpeaker = fakeInference()
  const accepted = new SpeakerSession(sameSpeaker)
  accepted.initialize({ mode: 'verify', template, endSilenceMs: 800 })
  for (let elapsed = 0; elapsed < 10_100; elapsed += 100) result = await accepted.chunk(pcm(100))
  for (let elapsed = 0; elapsed < 800; elapsed += 100) result = await accepted.chunk(silence(100))
  assert.equal(result.status, 'match')
  assert.equal(sameSpeaker.seen.length, 4)
  await accepted.close()
})

test('init rejects a foreign model template and a zero vector', async () => {
  const { template } = await enroll(fakeInference())
  for (const malformed of [
    JSON.stringify({ ...JSON.parse(template), modelId: 'other-model' }),
    JSON.stringify({ ...JSON.parse(template), embedding: Array(192).fill(0) }),
  ]) {
    const session = new SpeakerSession(fakeInference())
    assert.throws(() => session.initialize({ mode: 'verify', template: malformed, endSilenceMs: 800 }))
    await session.close()
  }
})

test('close during enrollment analysis prevents late enrollment and wipes returned vectors', async () => {
  let resolveAnalysis
  const inference = fakeInference({ analyze: () => new Promise(resolve => { resolveAnalysis = resolve }) })
  const session = new SpeakerSession(inference)
  session.initialize({ mode: 'enroll' })
  const input = pcm(1_700)
  const pending = session.enroll(1, input)
  const closing = session.close()
  assert.equal(input.every(value => value === 0), true)
  const embedding = zeroEmbedding()
  resolveAnalysis({ embedding, voicedMs: 1_700, clippedRatio: 0.01 })
  await closing
  await assert.rejects(pending)
  assert.equal(embedding.every(value => value === 0), true)
})

test('close during phrase analysis prevents late match and wipes returned vectors', async () => {
  const { template } = await enroll(fakeInference())
  let resolveAnalysis
  const inference = fakeInference({ analyze: () => new Promise(resolve => { resolveAnalysis = resolve }) })
  const session = new SpeakerSession(inference)
  session.initialize({ mode: 'verify', template, endSilenceMs: 800 })
  for (let elapsed = 0; elapsed < 1_000; elapsed += 100) await session.chunk(pcm(100))
  for (let elapsed = 0; elapsed < 700; elapsed += 100) await session.chunk(silence(100))
  const lastChunk = silence(100)
  const pending = session.chunk(lastChunk)
  await new Promise(resolve => setImmediate(resolve))
  const closing = session.close()
  assert.equal(lastChunk.every(value => value === 0), true)
  const embedding = zeroEmbedding()
  resolveAnalysis({ embedding, voicedMs: 1_000, clippedRatio: 0.01 })
  await closing
  await assert.rejects(pending)
  assert.equal(embedding.every(value => value === 0), true)
})

test('long speech keeps every PCM sample in order, with only one final match after silence', async () => {
  const { template } = await enroll(fakeInference())
  for (const endSilenceMs of [800, 1200, 1800]) {
    for (const duration of [13_800, 13_900, 14_990, 15_000, 15_010, 15_100, 31_000, 61_000]) {
      const session = new SpeakerSession(fakeInference())
      session.initialize({ mode: 'verify', template, endSilenceMs })
      const speech = Float32Array.from({ length: duration * 16 }, (_, i) => 0.12 + (i % 3277) / 32768)
      const input = new Float32Array(speech.length + endSilenceMs * 16)
      input.set(speech)
      const pieces = []
      let finals = 0
      for (let i = 0; i < input.length;) {
        const count = Math.min(input.length - i, 157 + (i * 17 + duration) % 5100)
        const result = await session.chunk(input.slice(i, i + count))
        i += count
        if (result.status === 'listening') continue
        assert.equal(result.status, i < input.length ? 'part' : 'match')
        if (result.status === 'match') finals++
        pieces.push(Buffer.from(result.pcm, 'base64'))
      }
      assert.equal(finals, 1)
      assert.ok(Buffer.concat(pieces).equals(Buffer.from(float32ToPcm16le(speech))), String(duration))
      await session.close()
    }
  }
})

test('failed long speech never authorizes a prefix or contaminates the following turn', async () => {
  const { template } = await enroll(fakeInference())
  for (const foreignAt of [0, 12_000, 28_000]) {
    const session = new SpeakerSession(fakeInference({ analyze: async samples => {
      const embedding = zeroEmbedding()
      if (samples.some(x => x > 0.3)) { embedding[0] = 0; embedding[1] = 1 }
      return { embedding, voicedMs: 2000, clippedRatio: 0 }
    } }))
    session.initialize({ mode: 'verify', template, endSilenceMs: 800 })
    let rejected = false
    for (let start = 0; start < 31_800; start += 100) {
      const result = await session.chunk(start >= 31_000 ? silence(100) : pcm(100, start === foreignAt ? 0.4 : 0.1))
      if (result.status === 'reject') rejected = true
      assert.notEqual(result.status, 'match')
    }
    assert.ok(rejected)
    const next = await stream(session, 0.1, 2000)
    assert.equal(next.status, 'match')
    assert.equal(Buffer.from(next.pcm, 'base64').length, 64000)
    await session.close()
  }
})

test('close releases inference and later requests fail closed', async () => {
  const inference = fakeInference()
  const session = new SpeakerSession(inference)
  session.initialize({ mode: 'enroll' })
  await session.close()
  assert.equal(inference.released, true)
  await assert.rejects(session.enroll(1, pcm(1_700)))
})

let failures = 0
for (const [name, run] of tests) {
  try { await run(); console.log(`ok ${name}`) } catch (error) { failures += 1; console.error(`FAIL ${name}`); console.error(error) }
}
if (failures) { console.error(`speaker session: ${tests.length - failures}/${tests.length} passed`); process.exitCode = 1 }
else console.log(`speaker session: ${tests.length}/${tests.length} passed`)
