/**
 * Batch 10 audio group permanent property & regression tests.
 * Fixed-seed deterministic generator + independent oracles; zero dependency on .ai/.
 *
 *   node app/shared/audio/tests/run-b10-audio-properties.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'
import { ROUTES, LIMITS } from '../../../../core/contracts/spec.ts'
import { VOICE_LIMITS } from '../../../../core/modules/voice/limits.ts'
import { registerVoiceRoutes } from '../../adapters/voice/http.ts'
import { createMemoryAudioStore } from '../clips.ts'
import { encodePcm16Wav, inspectPcm16Wav, decodePcm16Wav } from '../wav.ts'
import { createLinearResampler, floatToPcm16 } from '../resample.ts'
import { createWebPlayback } from '../playback.ts'
import { createWebCapture } from '../web/capture.ts'
import { createSileroVad } from '../web/vad.ts'

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))
const pick = (rng, items) => items[Math.floor(rng() * items.length)]
const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

async function fetchDeliveredWorkerAssets() {
  const assetRoot = fileURLToPath(new URL('../web/assets/', import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../web/assets/manifest.json', import.meta.url), 'utf8'))
  const handlers = new Map()
  const routes = registerVoiceRoutes(
    {
      connection: { requestRejection: (req) => req.headers?.authorization === 'b10-test' ? undefined : 401 },
      webServer: { register({ path, handler }) { handlers.set(path, handler); return () => handlers.delete(path) } },
    },
    {
      resources: {
        routes: ROUTES,
        limits: LIMITS,
        home: 'b10-offline',
        paths: {},
        getConfig: () => ({}),
        async updateConfig() {},
      },
      ready: Promise.resolve(),
      assetRoot,
      tts: { inspect: () => ({ supported: false }), async listVoices() { return [] }, async synthesize() { throw new Error('unused') }, close() {} },
    },
  )
  async function requestAsset(key, method = 'GET') {
    let status = null
    let headers = null
    let bytes = Buffer.alloc(0)
    const req = { method, url: `${ROUTES.voiceAssets}?key=${encodeURIComponent(key)}`, headers: { authorization: 'b10-test' }, async *iterator() {} }
    const res = {
      writeHead(code, value) { status = code; headers = value },
      end(value) { bytes = value === undefined ? Buffer.alloc(0) : Buffer.from(value) },
    }
    await handlers.get(ROUTES.voiceAssets)(req, res)
    return { status, headers, bytes }
  }
  try {
    const out = {}
    for (const logical of ['captureWorklet', 'vadWorker']) {
      const entry = manifest.files[logical]
      const res = await requestAsset(entry.key, 'GET')
      const head = await requestAsset(entry.key, 'HEAD')
      out[logical] = { entry, res, head, text: res.bytes.toString('utf8') }
    }
    return out
  } finally {
    routes.close()
  }
}

test('b10 property: resampler and floatToPcm16 match independent oracle across rates, chunking, and extremes', () => {
  const rng = mulberry32(0xB10A0D10)
  for (const [inRate, outRate] of [
    [NaN, 16000], [Infinity, 16000], [7999, 16000], [192001, 16000],
    [16000, 7999], [16000, 48001], [16000, 16000.5], [16000, NaN],
  ]) {
    assert.throws(() => createLinearResampler(inRate, outRate), RangeError)
  }
  assert.throws(() => createLinearResampler(16000).process([0, 1]), TypeError)

  function oracleResample(fullInput, inputRate, outputRate) {
    const step = inputRate / outputRate
    const outLen = Math.max(0, Math.floor((fullInput.length - 1) / step))
    const out = new Float32Array(outLen)
    let pos = 0
    let count = 0
    while (pos + 1 < fullInput.length && count < outLen) {
      const left = Math.floor(pos)
      const frac = pos - left
      out[count++] = fullInput[left] * (1 - frac) + fullInput[left + 1] * frac
      pos += step
    }
    const consumed = Math.floor(pos)
    const pending = fullInput.slice(consumed)
    const phase = pos - consumed
    const flushed = pending.length ? new Float32Array([pending[Math.min(Math.floor(phase), pending.length - 1)]]) : new Float32Array(0)
    return { output: out.slice(0, count), flushed, phase }
  }

  const rates = [8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000, 96000, 192000]
  const outRates = [8000, 16000, 24000, 44100, 48000]
  for (let trial = 0; trial < 40; trial++) {
    const inputRate = trial % 7 === 0 ? 8000 + rng() * 184000 : pick(rng, rates)
    const outputRate = pick(rng, outRates)
    const totalLen = trial === 0 ? 0 : trial === 1 ? 1 : randInt(rng, 2, 1200)
    const source = Float32Array.from({ length: totalLen }, (_, i) =>
      trial % 11 === 0 && i % 97 === 0
        ? pick(rng, [-2, -1, -0, 0, 1, 2, Infinity, -Infinity, NaN])
        : (rng() * 2 - 1),
    )

    const single = createLinearResampler(inputRate, outputRate)
    const singleOut = single.process(source)
    const singlePhase = single.phase
    const singleFlush = single.flush()
    assert.equal(single.phase, 0)

    const chunked = createLinearResampler(inputRate, outputRate)
    const pieces = []
    let cursor = 0
    while (cursor < source.length) {
      const size = pick(rng, [0, 1, 2, 3, 7, 13, 64, 128, randInt(rng, 1, 250)])
      const slice = source.subarray(cursor, Math.min(source.length, cursor + size))
      const chunkOut = chunked.process(slice)
      assert.ok(chunked.phase >= 0 && chunked.phase < 1, `trial ${trial} phase out of [0, 1): ${chunked.phase}`)
      pieces.push(chunkOut)
      cursor += size
      if (size === 0 && cursor === source.length) break
    }
    const totalOutLen = pieces.reduce((sum, part) => sum + part.length, 0)
    const combined = new Float32Array(totalOutLen)
    let writeAt = 0
    for (const part of pieces) { combined.set(part, writeAt); writeAt += part.length }
    const chunkedFlush = chunked.flush()

    const oracle = oracleResample(source, inputRate, outputRate)
    assert.equal(singleOut.length, oracle.output.length, `trial ${trial} single length`)
    assert.deepEqual([...singleOut], [...oracle.output], `trial ${trial} single samples`)
    assert.equal(singlePhase, oracle.phase)
    assert.deepEqual([...singleFlush], [...oracle.flushed])

    // Chunking resets consumed integer indices so floating-point phase drift can differ by at most 1 sample / ~1e-5.
    assert.ok(Math.abs(combined.length - oracle.output.length) <= 1, `trial ${trial} chunked length drift`)
    const compareLen = Math.min(combined.length, oracle.output.length)
    for (let i = 0; i < compareLen; i++) {
      if (Number.isNaN(oracle.output[i])) assert.ok(Number.isNaN(combined[i]))
      else if (!Number.isFinite(oracle.output[i])) assert.equal(combined[i], oracle.output[i])
      else assert.ok(Math.abs(combined[i] - oracle.output[i]) <= 1e-4, `trial ${trial} sample ${i}: ${combined[i]} vs ${oracle.output[i]}`)
    }
    assert.equal(chunkedFlush.length, oracle.flushed.length)

    // For exact integer ratios, chunked output must be bit-identical to single-shot.
    if (Number.isInteger(inputRate / outputRate)) {
      assert.deepEqual([...combined], [...oracle.output], `trial ${trial} exact ratio chunk parity`)
      assert.deepEqual([...chunkedFlush], [...oracle.flushed])
    }

    chunked.process(new Float32Array([0.1, 0.2, 0.3, 0.4]))
    chunked.reset()
    assert.equal(chunked.phase, 0)
    assert.equal(chunked.flush().length, 0)
  }

  // floatToPcm16 oracle including clamping, NaN, infinities, signed zero, and tie rounding.
  const specials = [-Infinity, -1.5, -1, -0.5, -0.0001, -0, 0, 0.0001, 0.5, 1, 1.5, Infinity, NaN]
  const expectedPcm = specials.map((raw) => {
    const x = Math.max(-1, Math.min(1, raw))
    const rounded = x < 0 ? Math.round(x * 32768) : Math.round(x * 32767)
    return new Int16Array([rounded])[0]
  })
  assert.deepEqual([...floatToPcm16(Float32Array.from(specials))], expectedPcm)
  assert.deepEqual([...floatToPcm16(specials)], expectedPcm)
})

test('b10 property: WAV encode/inspect/decode handle alignment, extra chunks, chunk order, and malformed inputs', () => {
  const rng = mulberry32(0xB107A701)
  function buildCustomWav({ chunks, riffSizeDelta = 0, byteOffset = 0, magic = 'RIFF', form = 'WAVE' }) {
    let bodyBytes = 4
    for (const chunk of chunks) bodyBytes += 8 + chunk.data.length + (chunk.data.length & 1)
    const backing = new Uint8Array(byteOffset + 8 + bodyBytes)
    const view = new DataView(backing.buffer, byteOffset, 8 + bodyBytes)
    for (let i = 0; i < 4; i++) backing[byteOffset + i] = magic.charCodeAt(i)
    view.setUint32(4, bodyBytes + riffSizeDelta, true)
    for (let i = 0; i < 4; i++) backing[byteOffset + 8 + i] = form.charCodeAt(i)
    let p = 12
    for (const chunk of chunks) {
      for (let i = 0; i < 4; i++) backing[byteOffset + p + i] = chunk.id.charCodeAt(i)
      view.setUint32(p + 4, chunk.data.length, true)
      backing.set(chunk.data, byteOffset + p + 8)
      p += 8 + chunk.data.length + (chunk.data.length & 1)
    }
    return backing.subarray(byteOffset)
  }
  function fmtChunk({ format = 1, channels = 1, sampleRate = 16000, bits = 16, extra = 0, blockAlign = channels * 2, byteRate = sampleRate * blockAlign } = {}) {
    const out = new Uint8Array(16 + extra)
    const view = new DataView(out.buffer)
    view.setUint16(0, format, true)
    view.setUint16(2, channels, true)
    view.setUint32(4, sampleRate, true)
    view.setUint32(8, byteRate, true)
    view.setUint16(12, blockAlign, true)
    view.setUint16(14, bits, true)
    return { id: 'fmt ', data: out }
  }

  for (let i = 0; i < 50; i++) {
    const channels = pick(rng, [1, 2])
    const sampleRate = pick(rng, [8000, 16000, 22050, 24000, 44100, 48000, 192000])
    const frames = i === 0 ? 0 : randInt(rng, 1, 512)
    const samples = Int16Array.from({ length: frames * channels }, (_, idx) => {
      if (idx < 5) return [-32768, -1, 0, 1, 32767][idx]
      return randInt(rng, -32768, 32767)
    })
    const wav = encodePcm16Wav(samples, { sampleRate, channels })
    assert.equal(wav.byteLength, 44 + samples.byteLength)

    // Unaligned byteOffset view must decode bit-identically.
    const offset = pick(rng, [0, 1, 2, 3, 5])
    const unalignedBacking = new Uint8Array(wav.byteLength + offset)
    unalignedBacking.set(wav, offset)
    const unaligned = unalignedBacking.subarray(offset)
    const decoded = decodePcm16Wav(unaligned)
    assert.equal(decoded.sampleRate, sampleRate)
    assert.equal(decoded.channels, channels)
    assert.equal(decoded.sampleCount, frames)
    assert.equal(decoded.bitsPerSample, 16)
    assert.deepEqual([...decoded.samples], [...samples])

    // ArrayBuffer input also round-trips identically.
    const decodedAb = decodePcm16Wav(wav.buffer)
    assert.deepEqual([...decodedAb.samples], [...samples])

    // Extra odd-sized chunk and reversed data-before-fmt ordering still decode identically.
    const rawPcm = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
    const custom = buildCustomWav({
      byteOffset: offset,
      chunks: i % 2 === 0
        ? [{ id: 'JUNK', data: new Uint8Array([1, 2, 3]) }, fmtChunk({ channels, sampleRate, extra: 2 }), { id: 'data', data: rawPcm }]
        : [{ id: 'data', data: rawPcm }, { id: 'LIST', data: new Uint8Array([7]) }, fmtChunk({ channels, sampleRate })],
    })
    const customDecoded = decodePcm16Wav(custom)
    assert.deepEqual([...customDecoded.samples], [...samples])
  }

  // Malformed rejection cases.
  const validFmt = fmtChunk()
  const validData = { id: 'data', data: new Uint8Array(4) }
  assert.throws(() => encodePcm16Wav(new Int16Array(3), { channels: 2 }), TypeError)
  assert.throws(() => encodePcm16Wav(new Int16Array(4), { sampleRate: 7999 }), TypeError)
  assert.throws(() => encodePcm16Wav(new Int16Array(4), { channels: 3 }), TypeError)
  assert.throws(() => inspectPcm16Wav(new Uint8Array(43)), { code: 'VOICE_WAV_SIZE' })
  assert.throws(() => inspectPcm16Wav(null), { code: 'VOICE_WAV_SIZE' })
  assert.throws(() => decodePcm16Wav(null), { code: 'VOICE_WAV_SIZE' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [validFmt, validData], magic: 'RIFX' })), { code: 'VOICE_WAV_HEADER' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [validFmt, validData], form: 'AVI ' })), { code: 'VOICE_WAV_HEADER' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [validFmt, validData], riffSizeDelta: 2 })), { code: 'VOICE_WAV_HEADER' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [validFmt, validFmt, validData] })), { code: 'VOICE_WAV_FORMAT' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [validFmt, validData, validData] })), { code: 'VOICE_WAV_FORMAT' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [validFmt, { id: 'JUNK', data: new Uint8Array(16) }] })), { code: 'VOICE_WAV_FORMAT' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [fmtChunk({ format: 3 }), validData] })), { code: 'VOICE_WAV_FORMAT' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [fmtChunk({ bits: 8 }), validData] })), { code: 'VOICE_WAV_FORMAT' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [fmtChunk({ channels: 3 }), { id: 'data', data: new Uint8Array(6) }] })), { code: 'VOICE_WAV_FORMAT' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [fmtChunk({ sampleRate: 0 }), validData] })), { code: 'VOICE_WAV_FORMAT' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [fmtChunk({ blockAlign: 4 }), validData] })), { code: 'VOICE_WAV_FORMAT' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [fmtChunk({ byteRate: 123 }), validData] })), { code: 'VOICE_WAV_FORMAT' })
  assert.throws(() => inspectPcm16Wav(buildCustomWav({ chunks: [validFmt, { id: 'data', data: new Uint8Array(3) }] })), { code: 'VOICE_WAV_FORMAT' })
  const truncated = buildCustomWav({ chunks: [validFmt, { id: 'data', data: new Uint8Array(8) }] }).slice(0, 48)
  const truncView = new DataView(truncated.buffer)
  truncView.setUint32(4, truncated.byteLength - 8, true)
  assert.throws(() => inspectPcm16Wav(truncated), { code: 'VOICE_WAV_TRUNCATED' })
  assert.throws(() => inspectPcm16Wav(encodePcm16Wav(new Int16Array(16001)), { maxSeconds: 1 }), { code: 'VOICE_WAV_FORMAT' })
})

test('b10 property: memory audio store matches refcount/budget oracle and isolates mutations', () => {
  const rng = mulberry32(0xB10C11F5)
  const maxBytes = 640
  const maxInputBytes = 400
  const maxRawSamples = 180
  const maxClips = 6
  const store = createMemoryAudioStore({ scopeId: 's-b10', maxBytes, maxInputBytes, maxRawSamples, maxClips })
  const other = createMemoryAudioStore({ scopeId: 's-other' })
  const oracleClips = new Map()
  const reservations = []
  let oBytes = 0
  let oInput = 0
  let oRaw = 0

  function checkStats() {
    assert.deepEqual(store.stats, {
      clips: oracleClips.size,
      bytes: oBytes,
      inputBytes: oInput,
      rawSamples: oRaw,
      maxBytes,
      maxInputBytes,
      maxRawSamples,
    })
  }

  for (let step = 0; step < 300; step++) {
    const op = pick(rng, ['put', 'put', 'retain', 'release', 'read', 'reserve', 'releaseRes', 'clear'])
    if (op === 'put') {
      const len = randInt(rng, 0, 120)
      const pcm = Int16Array.from({ length: len }, () => randInt(rng, -32768, 32767))
      const expectedCode = oracleClips.size >= maxClips
        ? 'VOICE_AUDIO_CLIPS_BUDGET'
        : oInput + pcm.byteLength > maxInputBytes
          ? 'VOICE_INPUT_AUDIO_BUDGET'
          : oRaw + len > maxRawSamples
            ? 'VOICE_RAW_AUDIO_BUDGET'
            : oBytes + pcm.byteLength > maxBytes
              ? 'VOICE_AUDIO_BUDGET'
              : null
      if (expectedCode) {
        assert.throws(() => store.putClip(pcm), { code: expectedCode })
      } else {
        const snapshot = new Int16Array(pcm)
        const ref = store.putClip(pcm)
        assert.ok(Object.isFrozen(ref))
        pcm.fill(1234) // Must not mutate stored clip.
        oracleClips.set(ref.clipId, { ref, data: snapshot, refs: 1 })
        oBytes += snapshot.byteLength
        oInput += snapshot.byteLength
        oRaw += snapshot.length
      }
    } else if (op === 'retain' && oracleClips.size) {
      const entry = pick(rng, [...oracleClips.values()])
      assert.equal(store.retain(entry.ref), entry.ref)
      entry.refs++
    } else if (op === 'release' && oracleClips.size) {
      const entry = pick(rng, [...oracleClips.values()])
      store.release(entry.ref)
      entry.refs--
      if (entry.refs === 0) {
        oracleClips.delete(entry.ref.clipId)
        oBytes -= entry.data.byteLength
        oInput -= entry.data.byteLength
        oRaw -= entry.data.length
        assert.throws(() => store.read(entry.ref), { code: 'VOICE_AUDIO_REF_MISSING' })
      }
    } else if (op === 'read' && oracleClips.size) {
      const entry = pick(rng, [...oracleClips.values()])
      const read = store.read(entry.ref)
      assert.deepEqual([...read], [...entry.data])
      read.fill(-999) // Must not mutate stored clip.
      assert.deepEqual([...store.read(entry.ref)], [...entry.data])
    } else if (op === 'reserve') {
      const size = pick(rng, [-1, 1.5, 0, randInt(rng, 1, 200)])
      if (!Number.isSafeInteger(size) || size < 0) {
        assert.throws(() => store.reserve(size), TypeError)
      } else if (oBytes + size > maxBytes) {
        assert.throws(() => store.reserve(size), { code: 'VOICE_AUDIO_BUDGET' })
      } else {
        const res = store.reserve(size)
        oBytes += size
        reservations.push({ res, size, released: false })
      }
    } else if (op === 'releaseRes' && reservations.length) {
      const item = pick(rng, reservations)
      item.res.release()
      if (!item.released) {
        item.released = true
        oBytes -= item.size
      }
    } else if (op === 'clear') {
      store.clear()
      oracleClips.clear()
      oBytes = 0
      oInput = 0
      oRaw = 0
      for (const item of reservations) item.released = true
      reservations.length = 0
    }
    checkStats()
  }

  // Prototype-key safety and cross-scope / tampered ref rejections.
  const foreign = other.putClip(new Int16Array([1, 2, 3]))
  assert.throws(() => store.read(foreign), { code: 'VOICE_AUDIO_REF_INVALID' })
  assert.throws(() => store.read('not-a-ref'), { code: 'VOICE_AUDIO_REF_INVALID' })
  assert.throws(() => store.read({ scopeId: 's-b10', clipId: '__proto__', sampleCount: 0, byteLength: 0 }), { code: 'VOICE_AUDIO_REF_MISSING' })
  assert.throws(() => store.read({ scopeId: 's-b10', clipId: 'constructor', sampleCount: 0, byteLength: 0 }), { code: 'VOICE_AUDIO_REF_MISSING' })
  const valid = store.putClip(new Int16Array([4, 5]))
  assert.throws(() => store.read({ ...valid, sampleCount: 3 }), { code: 'VOICE_AUDIO_REF_MISSING' })
  assert.throws(() => store.read({ ...valid, byteLength: 2 }), { code: 'VOICE_AUDIO_REF_MISSING' })
  assert.throws(() => store.putClip(new Int16Array([1]), { sampleRate: 8000 }), TypeError)
  assert.throws(() => store.putClip(new Int16Array([1]), { channels: 2 }), TypeError)
  assert.throws(() => store.putClip(new Int16Array([1]), { sampleCount: 2 }), TypeError)
  assert.throws(() => store.putClip(new Float32Array([1])), TypeError)
  store.clear()
  other.clear()
})

test('b10 property: playback enforces backpressure, exact scaling, ordering, WAV rules, and cancellation', async () => {
  class FakeBuffer {
    constructor(channels, frames, sampleRate) {
      this.numberOfChannels = channels
      this.length = frames
      this.sampleRate = sampleRate
      this.channels = Array.from({ length: channels }, () => new Float32Array(frames))
    }
    copyToChannel(data, channel) { this.channels[channel].set(data) }
  }
  class FakeSource {
    constructor(context) { this.context = context; this.connected = false; this.stopped = false; this.buffer = null; this.onended = null }
    connect() { this.connected = true }
    disconnect() { this.connected = false }
    start(at) { this.startedAt = at; this.context.sources.push(this) }
    stop() { this.stopped = true; this.onended?.() }
    finish() {
      this.context.currentTime = Math.max(this.context.currentTime, this.startedAt + this.buffer.length / this.buffer.sampleRate)
      this.onended?.()
    }
  }
  class FakeAudioContext {
    static latest = null
    state = 'running'
    currentTime = 0
    destination = {}
    sources = []
    buffers = []
    constructor() { FakeAudioContext.latest = this }
    async resume() { this.state = 'running' }
    createBuffer(channels, frames, sampleRate) {
      const buffer = new FakeBuffer(channels, frames, sampleRate)
      this.buffers.push(buffer)
      return buffer
    }
    createBufferSource() { return new FakeSource(this) }
    async close() { this.state = 'closed' }
  }

  const rng = mulberry32(0xB1017A7E)
  const store = createMemoryAudioStore()
  // A large producer chunk must fit an empty queue after splitting.
  for (const frames of [1, 3, 64, 97, 201]) {
    const sampleRate = pick(rng, [8000, 16000, 24000])
    const player = createWebPlayback({
      audioStore: store, AudioContextCtor: FakeAudioContext,
      maxBufferedSeconds: frames / sampleRate, maxChunkSeconds: 1,
    })
    await player.unlock()
    const stream = player.openStream({ format: { codec: 'pcm_s16le', sampleRate, channels: 1 } })
    const sources = FakeAudioContext.latest.sources
    const total = frames * 3 + 1
    const pending = stream.append(new Uint8Array(total * 2))
    let played = 0
    while (played < total) {
      await delay(0)
      const live = sources.filter(source => source.connected)
      assert.ok(live.length, 'empty queue must make progress')
      assert.ok(live.reduce((n, source) => n + source.buffer.length, 0) <= frames)
      played += live[0].buffer.length
      live[0].finish()
    }
    await pending
    stream.endInput()
    assert.equal(played, total)
    assert.deepEqual(await stream.finished, { ended: true })
    await player.release()
  }
  for (const maxBufferedSeconds of [0, NaN, 1 / 16001]) {
    const player = createWebPlayback({ audioStore: store, AudioContextCtor: FakeAudioContext, maxBufferedSeconds })
    await player.unlock()
    const stream = player.openStream({ format: { codec: 'pcm_s16le', sampleRate: 16000, channels: 1 } })
    await Promise.all([stream.append(new Uint8Array(2)), stream.finished].map(result =>
      assert.rejects(result, { code: 'VOICE_AUDIO_FRAME' })))
    await player.release()
  }
  const playback = createWebPlayback({
    audioStore: store,
    AudioContextCtor: FakeAudioContext,
    maxBufferedSeconds: 1.5,
    maxChunkSeconds: 0.25,
  })
  assert.throws(() => playback.openStream({ format: { codec: 'pcm_s16le', sampleRate: 16000, channels: 1 } }), { code: 'VOICE_PLAYBACK_LOCKED' })
  assert.deepEqual(await playback.unlock(), { ready: true, sampleRate: undefined })

  for (let round = 0; round < 12; round++) {
    const sampleRate = pick(rng, [8000, 16000, 24000, 48000])
    const channels = pick(rng, [1, 2])
    const totalFrames = randInt(rng, 100, Math.floor(sampleRate * 2.1))
    const samples = Int16Array.from({ length: totalFrames * channels }, (_, idx) => {
      if (idx < 5) return [-32768, -1, 0, 1, 32767][idx]
      return randInt(rng, -32768, 32767)
    })
    let startedCount = 0
    const stream = playback.openStream({
      format: { codec: 'pcm_s16le', sampleRate, channels },
      onStarted: () => { startedCount++; throw new Error('observer error ignored') },
    })
    const ctx = FakeAudioContext.latest
    const beforeBuffers = ctx.buffers.length
    const startSourceIdx = ctx.sources.length
    let appendDone = false
    const append = stream.append(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)).then(() => { appendDone = true })
    await delay(0)
    assert.equal(startedCount, 1)
    while (!appendDone || ctx.sources.slice(startSourceIdx).some((s) => s.connected)) {
      const next = ctx.sources.slice(startSourceIdx).find((s) => s.connected)
      if (!next) { await delay(0); continue }
      next.finish()
      await delay(0)
      if (appendDone && !ctx.sources.slice(startSourceIdx).some((s) => s.connected)) stream.endInput()
    }
    await append
    stream.endInput()
    assert.deepEqual(await stream.finished, { ended: true })

    // Verify monotonic non-overlapping schedule and exact float32 scaling against oracle.
    const roundSources = ctx.sources.slice(startSourceIdx)
    for (let i = 1; i < roundSources.length; i++) {
      const prevEnd = roundSources[i - 1].startedAt + roundSources[i - 1].buffer.length / sampleRate
      assert.ok(Math.abs(roundSources[i].startedAt - prevEnd) < 1e-9)
    }
    let decodedFrame = 0
    for (const buffer of ctx.buffers.slice(beforeBuffers)) {
      for (let f = 0; f < buffer.length; f++) {
        for (let c = 0; c < channels; c++) {
          const s = samples[(decodedFrame + f) * channels + c]
          const expected = Math.fround(s < 0 ? s / 32768 : s / 32767)
          assert.equal(buffer.channels[c][f], expected)
        }
      }
      decodedFrame += buffer.length
    }
    assert.equal(decodedFrame, totalFrames)
  }

  // Error contracts & pre-aborted signal & WAV rules.
  const preAbort = new AbortController()
  preAbort.abort()
  const abortedStream = playback.openStream({
    format: { codec: 'pcm_s16le', sampleRate: 16000, channels: 1 },
    operation: { signal: preAbort.signal },
  })
  assert.deepEqual(await abortedStream.finished, { stopped: true })
  await assert.rejects(() => abortedStream.append(new Uint8Array(4)), { code: 'VOICE_PLAYBACK_STOPPED' })

  const emptyWav = playback.openStream({ format: { codec: 'wav' } })
  emptyWav.endInput()
  await assert.rejects(() => emptyWav.finished, { code: 'VOICE_AUDIO_FRAME' })

  const wavStream = playback.openStream({ format: { codec: 'wav', sampleRate: 16000, channels: 1 } })
  const wavBytes = encodePcm16Wav(new Int16Array([10, -10]), { sampleRate: 16000, channels: 1 })
  await wavStream.append(wavBytes)
  await assert.rejects(() => wavStream.append(wavBytes), { code: 'VOICE_AUDIO_FRAME' })
  await assert.rejects(() => wavStream.finished, { code: 'VOICE_AUDIO_FRAME' })

  const oddPcm = playback.openStream({ format: { codec: 'pcm_s16le', sampleRate: 16000, channels: 1 } })
  await assert.rejects(() => oddPcm.append(new Uint8Array(3)), { code: 'VOICE_AUDIO_FRAME' })
  await assert.rejects(() => oddPcm.finished, { code: 'VOICE_AUDIO_FRAME' })

  const midChannel = playback.openStream({ format: { codec: 'pcm_s16le', sampleRate: 16000, channels: 2 } })
  await assert.rejects(() => midChannel.append(new Uint8Array(2)), { code: 'VOICE_AUDIO_FRAME' })
  await assert.rejects(() => midChannel.finished, { code: 'VOICE_AUDIO_FRAME' })

  // play() supersedes an active stream cleanly.
  const superseded = playback.openStream({ format: { codec: 'pcm_s16le', sampleRate: 16000, channels: 1 } })
  await superseded.append(new Uint8Array(320))
  const clip = store.putClip(new Int16Array([-32768, 0, 32767]))
  let endedCalled = 0
  const clipPromise = playback.play(clip, { onEnded: () => { endedCalled++ } })
  assert.deepEqual(await superseded.finished, { stopped: true })
  const clipSource = FakeAudioContext.latest.sources.at(-1)
  clipSource.finish()
  assert.deepEqual(await clipPromise, { ended: true })
  assert.equal(endedCalled, 1)

  await playback.release()
  assert.equal(playback.inspect().unlocked, false)
})

test('b10 property: capture ring pruning, O(1) bufferedSamples, cut overlap, gate, and duplex abort', async () => {
  const rng = mulberry32(0xB10CA971)
  let worklet = null
  let track = null
  let deviceChange = null
  let watchdog = null
  let now = 0
  const events = []
  const origWorklet = globalThis.AudioWorkletNode
  globalThis.AudioWorkletNode = class {
    constructor() {
      this.port = { postMessage() {}, onmessage: null }
      this.disconnect = () => {}
    }
  }
  class FakeContext {
    sampleRate = 16000
    state = 'running'
    audioWorklet = { addModule: async () => {} }
    createMediaStreamSource() {
      return { connect(node) { worklet = node }, disconnect() {} }
    }
    async close() { this.state = 'closed' }
  }
  function makeStream(echoCancellation = true) {
    track = {
      stopped: false,
      stop() { this.stopped = true },
      getSettings() { return { echoCancellation } },
      addEventListener() {},
    }
    return { getTracks: () => [track], getAudioTracks: () => [track] }
  }

  try {
    const store = createMemoryAudioStore({ maxBytes: 128 * 1024 * 1024, maxInputBytes: 128 * 1024 * 1024, maxRawSamples: 64 * 1024 * 1024 })
    const capture = createWebCapture({
      audioStore: store,
      modelUrl: 'm',
      ortModuleUrl: 'ort',
      wasmPaths: { mjs: 'mjs', wasm: 'wasm' },
      workletUrl: 'worklet',
      vadWorkerUrl: 'worker',
      mediaDevices: {
        getUserMedia: async () => makeStream('all'),
        addEventListener: (type, fn) => { if (type === 'devicechange') deviceChange = fn },
        removeEventListener: (type, fn) => { if (type === 'devicechange' && deviceChange === fn) deviceChange = null },
      },
      AudioContextCtor: FakeContext,
      monoNow: () => now,
      setIntervalFn: (fn) => { watchdog = fn; return 7 },
      clearIntervalFn: () => { watchdog = null },
      requireEchoCancellation: true,
      createVad: () => ({ async start() {}, async push() {}, reset() {}, close() {} }),
    })

    const started = await capture.start({ onEvent: (e) => events.push(e) })
    assert.equal(started.duplex.echoCancellationEnabled, true)

    // Independent shadow oracle tracking chunk array, nextSample, turnActive, and gated.
    const refResampler = createLinearResampler(16000, 16000)
    let oChunks = []
    let oNext = 0
    let oTurn = false
    let oGated = false
    const oPrune = (before) => { oChunks = oChunks.filter((c) => c.end > before) }
    const oBuffered = () => oChunks.reduce((sum, c) => sum + c.pcm.length, 0)

    for (let step = 0; step < 250; step++) {
      const action = pick(rng, ['pcm', 'pcm', 'pcm', 'turnOn', 'turnOff', 'cut', 'gateToggle', 'watchdog'])
      if (action === 'pcm') {
        now += 20
        const len = pick(rng, [0, 64, 128, 256, 512])
        const samples = Float32Array.from({ length: len }, () => rng() * 2 - 1)
        worklet.port.onmessage({ data: { type: 'pcm', samples } })
        if (!oGated) {
          const out = refResampler.process(samples)
          if (out.length) {
            const pcm = floatToPcm16(out)
            oChunks.push({ start: oNext, end: oNext + pcm.length, pcm })
            oNext += pcm.length
            if (!oTurn) oPrune(Math.max(0, oNext - 32000))
          }
        }
      } else if (action === 'turnOn') {
        capture.setTurnActive(true)
        oTurn = true
      } else if (action === 'turnOff') {
        capture.setTurnActive(false)
        oTurn = false
        oPrune(Math.max(0, oNext - 32000))
      } else if (action === 'gateToggle') {
        oGated = !oGated
        capture.gate(oGated)
        oTurn = false
        oChunks = []
        oNext = 0
        refResampler.reset()
      } else if (action === 'cut' && oChunks.length) {
        const minStart = oChunks[0].start
        const maxLen = Math.min(VOICE_LIMITS.clipSeconds * 16000, oNext - minStart)
        if (maxLen > 0) {
          const startSample = randInt(rng, minStart, oNext - 1)
          const endSample = randInt(rng, startSample + 1, Math.min(oNext, startSample + maxLen))
          const ref = capture.cut({ startSample, endSample })
          const got = store.read(ref)
          const expected = new Int16Array(endSample - startSample)
          for (const c of oChunks) {
            const from = Math.max(startSample, c.start)
            const to = Math.min(endSample, c.end)
            if (to > from) expected.set(c.pcm.subarray(from - c.start, to - c.start), from - startSample)
          }
          assert.deepEqual([...got], [...expected])
          store.release(ref)
          oPrune(endSample - 4800)
        }
      } else if (action === 'watchdog') {
        watchdog?.()
      }
      assert.equal(capture.status.sampleCount, oNext)
      assert.equal(capture.status.bufferedSamples, oBuffered())
      if (!oTurn) assert.ok(capture.status.bufferedSamples <= 32000)
    }

    assert.throws(() => capture.cut({ startSample: 0, endSample: VOICE_LIMITS.clipSeconds * 16000 + 1 }), { code: 'VOICE_CAPTURE_RANGE' })
    assert.ok(deviceChange)
    deviceChange()
    await delay(0)
    assert.ok(events.some((e) => e.type === 'error' && e.error?.code === 'VOICE_DEVICE_CHANGED'))
    assert.equal(track.stopped, true)
    assert.equal(deviceChange, null)
    assert.throws(() => capture.cut({ startSample: 0, endSample: 1 }), { code: 'VOICE_CAPTURE_STOPPED' })
  } finally {
    if (origWorklet === undefined) delete globalThis.AudioWorkletNode
    else globalThis.AudioWorkletNode = origWorklet
  }
})

test('b10 property: delivered HTTP worker/worklet bytes are classic JS and match VM generative oracles', async () => {
  const delivered = await fetchDeliveredWorkerAssets()
  for (const [logical, item] of Object.entries(delivered)) {
    assert.equal(item.res.status, 200)
    assert.equal(item.head.status, 200)
    assert.equal(item.res.headers['content-type'], 'text/javascript; charset=utf-8')
    assert.match(item.res.headers['cache-control'], /immutable/)
    assert.equal(item.res.headers['x-content-type-options'], 'nosniff')
    assert.equal(item.head.headers['content-length'], item.entry.bytes)
    assert.equal(item.head.bytes.length, 0)
    assert.equal(item.res.bytes.length, item.entry.bytes)
    assert.equal(createHash('sha256').update(item.res.bytes).digest('hex'), item.entry.sha256)
    assert.ok(!item.text.includes('sourceURL'), `${logical} must not emit sourceURL`)
    assert.ok(!/\/Users\/|\/tmp\/|[A-Za-z]:\\/.test(item.text), `${logical} must not contain local paths`)
    assert.ok(!/\b(?:require\s*\(|process\.|Buffer\b|node:)/.test(item.text), `${logical} must not contain Node syntax`)
    assert.ok(!/\b(?:import|export)\b/.test(item.text), `${logical} must not contain module syntax`)
    // Must parse as a classic script in V8.
    new vm.Script(item.text, { filename: item.entry.file })
  }

  // Generative AudioWorklet test executing the exact delivered capture.worklet.js bytes.
  const rng = mulberry32(0xB1090241)
  const processors = new Map()
  class FakeAudioWorkletProcessor {
    constructor() {
      this.posted = []
      this.port = {
        onmessage: null,
        postMessage: (message, transfer) => this.posted.push({ message, transfer }),
      }
    }
  }
  const workletCtx = vm.createContext({
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (name, ctor) => processors.set(name, ctor),
    Float32Array,
  })
  vm.runInContext(delivered.captureWorklet.text, workletCtx)
  const ProcessorCtor = processors.get('chonkyfish-voice-capture')
  assert.ok(ProcessorCtor)
  const proc = new ProcessorCtor()
  let expectedSeq = 0
  for (let i = 0; i < 60; i++) {
    const channelCount = pick(rng, [0, 1, 2, 3, 4, 6])
    const length = channelCount === 0 ? 0 : pick(rng, [0, 1, 37, 128, 512])
    const channels = Array.from({ length: channelCount }, () =>
      Float32Array.from({ length }, () => rng() * 2 - 1),
    )
    const before = proc.posted.length
    assert.equal(proc.process([channels]), true)
    if (channelCount === 0 || length === 0) {
      assert.equal(proc.posted.length, before)
    } else {
      assert.equal(proc.posted.length, before + 1)
      const { message, transfer } = proc.posted.at(-1)
      assert.equal(message.type, 'pcm')
      assert.equal(message.sequence, expectedSeq)
      assert.equal(transfer[0], message.samples.buffer)
      const oracle = new Float32Array(length)
      for (let c = 0; c < channelCount; c++) {
        for (let s = 0; s < length; s++) oracle[s] += channels[c][s] / channelCount
      }
      for (let s = 0; s < length; s++) {
        assert.ok(Math.abs(message.samples[s] - oracle[s]) <= 1e-6)
      }
      expectedSeq += length
    }
  }
  proc.port.onmessage({ data: { type: 'close' } })
  assert.equal(proc.process([[new Float32Array(128)]]), false)

  // Generative VAD Worker test executing the exact delivered vad.worker.js bytes.
  const workerMessages = []
  let closed = false
  let released = 0
  let scoreIdx = 0
  const probs = []
  const seenFrames = []
  const fakeOrt = {
    env: { wasm: {} },
    Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims } },
    InferenceSession: {
      async create() {
        return {
          inputNames: ['input', 'state', 'sr'],
          outputNames: ['output', 'stateN'],
          async run(feeds) {
            seenFrames.push({ input: new Float32Array(feeds.input.data), sr: feeds.sr.data[0] })
            const p = probs[scoreIdx++] ?? 0
            return { output: { data: new Float32Array([p]) }, stateN: new fakeOrt.Tensor('float32', new Float32Array(256), [2, 1, 128]) }
          },
          release() { released++ },
        }
      },
    },
  }
  const workerSelf = {
    postMessage: (m) => workerMessages.push(m),
    importScripts() { workerSelf.ort = fakeOrt },
  }
  const workerCtx = vm.createContext({
    self: workerSelf,
    importScripts: workerSelf.importScripts.bind(workerSelf),
    close() { closed = true },
    BigInt64Array, Float32Array, Uint8Array, Math, Number, String, TypeError, Error, Promise,
    setTimeout, clearTimeout,
  })
  vm.runInContext(delivered.vadWorker.text, workerCtx)
  await workerSelf.onmessage({ data: { type: 'init', modelUrl: 'm', ortModuleUrl: 'ort', threshold: 0.6 } })
  assert.ok(workerMessages.some((m) => m.type === 'ready'))

  // Feed 20 frames across random chunk sizes with exact speech-start / speech-end oracle.
  const rawProbSeq = [0.1, 0.7, 0.8, 0.9, ...Array(11).fill(0.2), 0.1, NaN, Infinity, 0.65, 0.75]
  probs.push(...rawProbSeq)
  const totalSamples = rawProbSeq.length * 512 + 123
  const signal = Float32Array.from({ length: totalSamples }, (_, i) => Math.sin(i / 17))
  let offset = 0
  while (offset < totalSamples) {
    const size = Math.min(totalSamples - offset, pick(rng, [0, 1, 100, 256, 512, 700, 1024]))
    const slice = signal.slice(offset, offset + size)
    await workerSelf.onmessage({ data: { type: 'pcm', samples: slice.buffer } })
    offset += size
    await delay(1)
  }
  await delay(20)

  // Verify framing (context 64 + window 512) and state-machine oracle.
  assert.equal(seenFrames.length, rawProbSeq.length)
  for (let f = 0; f < rawProbSeq.length; f++) {
    assert.equal(seenFrames[f].sr, 16000n)
    assert.equal(seenFrames[f].input.length, 576)
    for (let k = 0; k < 512; k++) assert.equal(seenFrames[f].input[64 + k], signal[f * 512 + k])
    if (f > 0) {
      for (let k = 0; k < 64; k++) assert.equal(seenFrames[f].input[k], signal[f * 512 - 64 + k])
    } else {
      for (let k = 0; k < 64; k++) assert.equal(seenFrames[f].input[k], 0)
    }
  }
  const expectedEvents = []
  let oActive = false
  let oActiveFrames = 0
  let oSilentFrames = 0
  for (let f = 0; f < rawProbSeq.length; f++) {
    const p = Number.isFinite(rawProbSeq[f]) ? rawProbSeq[f] : 0
    const frameStart = f * 512
    if (p >= 0.6) {
      oActiveFrames++; oSilentFrames = 0
      if (!oActive && oActiveFrames >= 2) { oActive = true; expectedEvents.push(['speech-start', frameStart - 512]) }
    } else {
      oActiveFrames = 0; oSilentFrames++
      if (oActive && oSilentFrames >= 12) { oActive = false; expectedEvents.push(['speech-end', frameStart - (oSilentFrames - 1) * 512]) }
    }
  }
  const gotTransitions = workerMessages
    .filter((m) => m.type === 'speech-start' || m.type === 'speech-end')
    .map((m) => [m.type, m.sampleIndex])
  assert.deepEqual(gotTransitions, expectedEvents)

  // Reset must recover from backlog overflow and clear stale queued generation.
  await workerSelf.onmessage({ data: { type: 'pcm', samples: new Float32Array(5000).buffer } })
  await workerSelf.onmessage({ data: { type: 'pcm', samples: new Float32Array(4000).buffer } })
  assert.ok(workerMessages.some((m) => m.type === 'error' && m.code === 'VOICE_VAD_BACKLOG'))
  await workerSelf.onmessage({ data: { type: 'reset' } })
  assert.ok(workerMessages.some((m) => m.type === 'reset'))
  await delay(10)
  // After reset, full 8000-sample budget is available again (proves queuedSamples drained cleanly).
  const beforeBacklog = workerMessages.filter((m) => m.code === 'VOICE_VAD_BACKLOG').length
  await workerSelf.onmessage({ data: { type: 'pcm', samples: new Float32Array(4096).buffer } })
  assert.equal(workerMessages.filter((m) => m.code === 'VOICE_VAD_BACKLOG').length, beforeBacklog)
  await delay(10)
  await workerSelf.onmessage({ data: { type: 'close' } })
  assert.equal(released, 1)
  assert.equal(closed, true)
})

test('b10 property: SileroVad wrapper transfers PCM copy, enforces guards, and closes cleanly', async () => {
  const origWorker = globalThis.Worker
  const posted = []
  let terminated = 0
  let lastWorker = null
  globalThis.Worker = class FakeWorker {
    constructor(url, options) {
      this.url = url
      this.options = options
      lastWorker = this
    }
    postMessage(data, transfer) { posted.push({ data, transfer }) }
    terminate() { terminated++ }
  }
  try {
    assert.throws(() => createSileroVad({}), TypeError)
    const starts = []
    const ends = []
    const errs = []
    const vad = createSileroVad({
      modelUrl: 'model.onnx',
      ortModuleUrl: 'ort.js',
      onSpeechStart: (i) => starts.push(i),
      onSpeechEnd: (i) => ends.push(i),
      onError: (e) => errs.push(e),
    })
    assert.equal(posted.length, 0)
    const readyPromise = vad.start()
    assert.equal(vad.start(), readyPromise)
    assert.equal(lastWorker.options.name, 'chonkyfish-silero-vad')
    assert.equal(posted[0].data.type, 'init')
    lastWorker.onmessage({ data: { type: 'ready' } })
    await readyPromise

    await assert.rejects(() => vad.push(new Int16Array(4)), TypeError)
    const pcm = Float32Array.from([0.25, -0.5, 0.75])
    await vad.push(pcm)
    pcm.fill(0) // Must not affect transferred copy.
    const sent = new Float32Array(posted.at(-1).data.samples)
    assert.deepEqual([...sent], [0.25, -0.5, 0.75])
    assert.equal(posted.at(-1).transfer[0], posted.at(-1).data.samples)

    lastWorker.onmessage({ data: { type: 'speech-start', sampleIndex: 512 } })
    lastWorker.onmessage({ data: { type: 'speech-end', sampleIndex: 1024 } })
    lastWorker.onmessage({ data: { type: 'error', message: 'boom', code: 'VOICE_VAD_FAILED' } })
    assert.deepEqual(starts, [512])
    assert.deepEqual(ends, [1024])
    assert.equal(errs[0].code, 'VOICE_VAD_FAILED')

    vad.reset()
    assert.equal(posted.at(-1).data.type, 'reset')
    vad.close()
    vad.close()
    assert.equal(terminated, 1)
    await vad.push(new Float32Array(4))
    assert.equal(posted.at(-1).data.type, 'close')
  } finally {
    if (origWorker === undefined) delete globalThis.Worker
    else globalThis.Worker = origWorker
  }
})
