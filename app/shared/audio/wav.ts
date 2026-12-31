const FOURCC_RIFF = 0x52494646
const FOURCC_WAVE = 0x57415645
const FOURCC_FMT = 0x666d7420
const FOURCC_DATA = 0x64617461
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

const align = (n: number): number => (n + 1) & ~1

export interface WavEncodeOptions {
  readonly sampleRate?: number
  readonly channels?: number
}

export interface WavInspectOptions {
  readonly maxBytes?: number
  readonly maxSeconds?: number
}

export interface WavInfo {
  readonly sampleRate: number
  readonly channels: 1 | 2
  readonly bitsPerSample: 16
  readonly sampleCount: number
  readonly dataOffset: number
  readonly dataLength: number
}

export interface DecodedWav extends WavInfo {
  readonly samples: Int16Array
}

type WavError = Error & { code: string }

function wavError(message: string, code: string): WavError {
  return Object.assign(new Error(message), { code })
}

export function readPcm16Le(bytes: Uint8Array, offset: number, byteLength: number): Int16Array {
  if (byteLength === 0) return new Int16Array(0)
  if (LITTLE_ENDIAN && bytes.buffer instanceof ArrayBuffer) {
    const start = bytes.byteOffset + offset
    return new Int16Array(bytes.buffer.slice(start, start + byteLength))
  }
  const sampleCount = byteLength / 2
  const samples = new Int16Array(sampleCount)
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, byteLength)
  for (let i = 0; i < sampleCount; i++) samples[i] = view.getInt16(i * 2, true)
  return samples
}

export function encodePcm16Wav(
  samples: Int16Array,
  { sampleRate = 16000, channels = 1 }: WavEncodeOptions = {},
): Uint8Array {
  if (
    !(samples instanceof Int16Array)
    || !Number.isInteger(sampleRate)
    || sampleRate < 8000
    || sampleRate > 192000
    || !Number.isInteger(channels)
    || channels < 1
    || channels > 2
    || samples.length % channels
  ) {
    throw new TypeError('Invalid PCM16 WAV input')
  }
  const dataBytes = samples.byteLength
  const alignedDataBytes = align(dataBytes)
  const buffer = new ArrayBuffer(44 + alignedDataBytes)
  const view = new DataView(buffer)
  view.setUint32(0, FOURCC_RIFF, false)
  view.setUint32(4, 36 + alignedDataBytes, true)
  view.setUint32(8, FOURCC_WAVE, false)
  view.setUint32(12, FOURCC_FMT, false)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * 2, true)
  view.setUint16(32, channels * 2, true)
  view.setUint16(34, 16, true)
  view.setUint32(36, FOURCC_DATA, false)
  view.setUint32(40, dataBytes, true)
  new Int16Array(buffer, 44, samples.length).set(samples)
  return new Uint8Array(buffer)
}

export function inspectPcm16Wav(
  input: Uint8Array | ArrayBuffer,
  { maxBytes = 2 * 1024 * 1024, maxSeconds = 30 }: WavInspectOptions = {},
): WavInfo {
  const bytes = input instanceof Uint8Array
    ? input
    : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : null
  if (!bytes || bytes.byteLength < 44 || bytes.byteLength > maxBytes) {
    throw wavError('WAV size is invalid', 'VOICE_WAV_SIZE')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    view.getUint32(0, false) !== FOURCC_RIFF
    || view.getUint32(8, false) !== FOURCC_WAVE
    || view.getUint32(4, true) !== bytes.byteLength - 8
  ) {
    throw wavError('Invalid RIFF/WAVE header', 'VOICE_WAV_HEADER')
  }
  let format: number | null = null
  let channels: number | null = null
  let sampleRate: number | null = null
  let bits: number | null = null
  let blockAlign: number | null = null
  let byteRate: number | null = null
  let dataOffset = -1
  let dataLength = -1
  for (let p = 12; p + 8 <= bytes.length;) {
    const id = view.getUint32(p, false)
    const length = view.getUint32(p + 4, true)
    const start = p + 8
    if (start + length > bytes.length) {
      throw wavError('Truncated WAV chunk', 'VOICE_WAV_TRUNCATED')
    }
    if (id === FOURCC_FMT) {
      if (length < 16 || format !== null) {
        throw wavError('WAV fmt chunk is truncated or duplicated', 'VOICE_WAV_FORMAT')
      }
      format = view.getUint16(start, true)
      channels = view.getUint16(start + 2, true)
      sampleRate = view.getUint32(start + 4, true)
      byteRate = view.getUint32(start + 8, true)
      blockAlign = view.getUint16(start + 12, true)
      bits = view.getUint16(start + 14, true)
    } else if (id === FOURCC_DATA) {
      if (dataOffset >= 0) {
        throw wavError('WAV contains multiple data chunks', 'VOICE_WAV_FORMAT')
      }
      dataOffset = start
      dataLength = length
    }
    p = start + length + (length & 1)
  }
  if (
    format !== 1
    || bits !== 16
    || (channels !== 1 && channels !== 2)
    || !sampleRate
    || blockAlign !== channels * 2
    || byteRate !== sampleRate * blockAlign
    || dataOffset < 0
    || dataLength % (channels * 2)
    || dataLength / (channels * 2) / sampleRate > maxSeconds
  ) {
    throw wavError('Unsupported or invalid PCM WAV', 'VOICE_WAV_FORMAT')
  }
  return {
    sampleRate,
    channels,
    bitsPerSample: 16,
    sampleCount: dataLength / (channels * 2),
    dataOffset,
    dataLength,
  }
}

export function decodePcm16Wav(
  input: Uint8Array | ArrayBuffer,
  options?: WavInspectOptions,
): DecodedWav {
  const wav = input instanceof Uint8Array
    ? input
    : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : null
  if (!wav) throw wavError('WAV size is invalid', 'VOICE_WAV_SIZE')
  const info = inspectPcm16Wav(wav, options)
  const samples = readPcm16Le(wav, info.dataOffset, info.dataLength)
  return { ...info, samples }
}
