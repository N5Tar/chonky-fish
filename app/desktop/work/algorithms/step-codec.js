import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528
const MAX_ZSTD_BLOCK_BYTES = 131072
const ZSTD_COMPRESS_OPTIONS = Object.freeze({
  params: Object.freeze({ [constants.ZSTD_c_checksumFlag]: 1 }),
})
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function codecError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

function isEligibleKind(kind) {
  return typeof kind === 'string' && kind !== '' && kind !== 'compaction' && kind !== 'agent'
}

// Match SQLite's length(text), which counts Unicode code points rather than UTF-16 units.
export function isLazyStepText(text, inlineStepChars) {
  if (typeof text !== 'string' || text.length <= inlineStepChars) return false
  // A code point occupies at most two UTF-16 units. Skip counting large logs.
  if (text.length > 2 * inlineStepChars) return true
  let count = 0
  for (let i = 0; i < text.length; i += text.codePointAt(i) > 0xffff ? 2 : 1) {
    if (++count > inlineStepChars) return true
  }
  return false
}

// Node 24's zstdDecompressSync silently accepts truncated frames (including a cut checksum)
// and trailing bytes/concatenated frames. Verify the exact RFC 8878 single-frame boundary.
function hasExactSingleZstdFrame(bytes) {
  const len = bytes.byteLength
  if (len < 9) return false
  const magic = (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0
  if (magic !== ZSTD_MAGIC) return false
  const fhd = bytes[4]
  if ((fhd & 0x18) !== 0) return false
  const fcsFlag = fhd >>> 6
  const singleSegment = (fhd >>> 5) & 1
  const checksumSize = (fhd >>> 2) & 1 ? 4 : 0
  const dictIdFlag = fhd & 3
  const dictIdSize = dictIdFlag === 0 ? 0 : 1 << (dictIdFlag - 1)
  const fcsSize = fcsFlag === 0 ? singleSegment : 1 << fcsFlag
  let pos = 5 + (singleSegment ? 0 : 1) + dictIdSize + fcsSize
  if (pos >= len) return false
  for (;;) {
    if (pos + 3 > len) return false
    const hdr = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16)
    pos += 3
    const last = hdr & 1
    const type = (hdr >>> 1) & 3
    const blockSize = hdr >>> 3
    if (type === 3 || blockSize > MAX_ZSTD_BLOCK_BYTES) return false
    pos += type === 1 ? 1 : blockSize
    if (pos > len) return false
    if (last) break
  }
  return pos + checksumSize === len
}

export function encodeStepBody(detail, kind, status, limits) {
  if (typeof status !== 'string' || status === 'running' || !isEligibleKind(kind) ||
      !isLazyStepText(detail, limits.inlineStepChars) || detail.length > limits.maxStepChars || !detail.isWellFormed()) {
    return { text: detail, detailZstd: null }
  }
  const raw = Buffer.from(detail, 'utf8')
  const compressed = zstdCompressSync(raw, ZSTD_COMPRESS_OPTIONS)
  if (compressed.byteLength >= raw.byteLength) return { text: detail, detailZstd: null }
  return { text: '', detailZstd: compressed }
}

export function decodeStepBody({ text, kind, status, detailZstd }, limits) {
  if (detailZstd === null || detailZstd === undefined) return text
  // One UTF-16 unit needs at most three UTF-8 bytes, a surrogate pair needs four.
  const maxChars = limits.maxStepChars
  const maxBytes = maxChars * 3
  const windowLogMax = Math.max(10, Math.ceil(Math.log2(maxBytes)))
  if (text !== '' || status === 'running' || !isEligibleKind(kind)) {
    throw codecError('Invalid compressed step metadata', 'STEP_CODEC_CORRUPT')
  }
  if (!(detailZstd instanceof Uint8Array) || detailZstd.byteLength === 0) {
    throw codecError('Invalid compressed step payload', 'STEP_CODEC_CORRUPT')
  }
  if (detailZstd.byteLength > maxBytes) {
    throw codecError('Compressed step payload exceeds limit', 'STEP_CODEC_TOO_LARGE')
  }
  if (!hasExactSingleZstdFrame(detailZstd)) {
    throw codecError('Invalid or truncated Zstd frame', 'STEP_CODEC_CORRUPT')
  }
  let result
  try {
    result = zstdDecompressSync(detailZstd, {
      info: true,
      maxOutputLength: maxBytes,
      params: { [constants.ZSTD_d_windowLogMax]: windowLogMax },
    })
  } catch (error) {
    const tooLarge = error?.code === 'ERR_BUFFER_TOO_LARGE' || error?.code === 'ZSTD_error_frameParameter_windowTooLarge'
    throw codecError('Failed to decompress step payload', tooLarge ? 'STEP_CODEC_TOO_LARGE' : 'STEP_CODEC_CORRUPT')
  }
  const { buffer, engine } = result
  if (!engine || engine.bytesWritten !== detailZstd.byteLength || buffer.byteLength === 0 || buffer.byteLength > maxBytes) {
    throw codecError('Decompressed step payload failed bounds check', 'STEP_CODEC_CORRUPT')
  }
  let decoded
  try {
    decoded = utf8Decoder.decode(buffer)
  } catch {
    throw codecError('Decompressed step payload is not valid UTF-8', 'STEP_CODEC_CORRUPT')
  }
  if (decoded.length === 0 || decoded.length > maxChars || !decoded.isWellFormed()) {
    throw codecError('Decompressed step text failed bounds check', 'STEP_CODEC_CORRUPT')
  }
  return decoded
}
